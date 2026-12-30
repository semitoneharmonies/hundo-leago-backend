const { existsSync } = require("node:fs");
const { createDailyStore } = require("./createDailyStore");
const { vancouverDate } = require("./vancouverDate");
const { createHundoDailyFeed } = require("../infrastructure/nhl/HundoDailyFeed");
const { createDailyLiveDisplay } = require("./createDailyLiveDisplay");
const { createDailyGameDisplay } = require("./createDailyGameDisplay");
const { auctionStartOptions, parseAuctionStart, validateAuctionFormat, auctionRules, eligibleGames } = require("./dailySchedule");
const { validateDailyAppearance } = require("./dailyProfile");
const { requireActor } = require("./dailyRoom");
const { guestName } = require("./dailyGuest");
const { randomUUID } = require("node:crypto");
const { DEFAULT_DAILY_PREFERENCES, validateDailyPreferences } = require("./dailyNotifications");
const { spectatorChatSetting } = require("./dailyChat");
const { capBonusBasisPoints } = require("./dailyTeamScore");
const { validateLeaderboardQuery, validateHistoryQuery } = require("./dailyHistory");

const MINUTE = 60_000;

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

// Bind a lobby's create button to the same NHL date even when midnight or puck drop passes.
function dateAfter(date, offset) {
  const value = new Date(date + "T12:00:00Z");
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function createDailyService({ filename, clock = Date.now, feed = createHundoDailyFeed({ nowMs: clock }),
  openStore = createDailyStore, push, subscriptions, notify, notificationInbox, publishChatChange = () => {}, backgroundEnabled = false, logger, liveStatistics = null, completedGameCache = null, recordAggregateMetrics = null, roomCreatedRecipients = () => [], usernames = () => new Map(), firstWinAnnouncementAt = () => null } = {}) {
  const liveDisplay = liveStatistics ? createDailyLiveDisplay({ liveStatistics }) : null;
  const gameDisplay = createDailyGameDisplay({ completedGameCache, readCollectedGame: feed.readCollectedGame, clock });
  const displaySchedules = new Map();
  let store, timer, maintenance, notificationDelivery, pushDelivery, stopped = false;
  let nextScoring = 0;
  let nextRejectionLog = 0;
  let nextSlateRefresh = 0;

  const logFailure = (operation) => logger?.error?.("daily.operation_failed", { code: "DAILY_RETRY", operation });

  function existing() {
    if (!store && !stopped && filename !== ":memory:" && existsSync(filename)) {
      store = openStore({ filename, clock, existingOnly: true, recordAggregateMetrics, roomCreatedRecipients, usernames, firstWinAnnouncementAt });
    }
    return store;
  }
  function startTimer() {
    if (!backgroundEnabled || timer || stopped) return;
    timer = setInterval(() => { runMaintenance().catch(() => logFailure("maintenance")); }, 10_000);
    timer.unref?.();
  }
  function writable() {
    if (stopped) fail(503, "DAILY_UNAVAILABLE", "Hundo Daily is restarting.");
    if (!store) store = openStore({ filename, clock, recordAggregateMetrics, roomCreatedRecipients, usernames, firstWinAnnouncementAt });
    startTimer();
    return store;
  }
  function required() {
    if (stopped) fail(503, "DAILY_UNAVAILABLE", "Hundo Daily is restarting.");
    return existing() || fail(404, "DAILY_ROOM_MISSING", "This room could not be found.");
  }
  async function dayOption(date, day) {
    const option = { date, day, status: "no_games", firstGameAt: null, auctionStartsAt: null, auctionStartOptions: [], rapidAuctionStartOptions: [], games: [] };
    try {
      const schedule = await feed.getSchedule(date);
      if (!schedule) return option;
      if (schedule.date !== date || !Number.isSafeInteger(schedule.firstGameAt)) {
        return { ...option, status: "unavailable" };
      }
      displaySchedules.set(date, schedule);
      while (displaySchedules.size > 16) displaySchedules.delete(displaySchedules.keys().next().value);
      const timedGames = schedule.games?.some(game => Number.isSafeInteger(game.startsAtMs));
      const source = timedGames ? schedule : schedule.firstGameAt;
      const choices = auctionStartOptions(date, source, clock());
      const rapidChoices = auctionStartOptions(date, source, clock(), "rapid");
      const firstGameAt = timedGames ? eligibleGames(schedule, clock() + 1, clock())[0]?.startsAtMs ?? schedule.firstGameAt : schedule.firstGameAt;
      return { ...option, status: choices.length || rapidChoices.length ? "open" : "locked", auctionStartOptions: choices,
        rapidAuctionStartOptions: rapidChoices, games: gameDisplay.project(schedule.games),
        firstGameAt, auctionStartsAt: firstGameAt - 30 * MINUTE };
    } catch {
      return { ...option, status: "unavailable" };
    }
  }
  async function roomDates(today) {
    return Promise.all(Array.from({ length: 8 }, (_, offset) =>
      dayOption(dateAfter(today, offset), offset === 0 ? "today" : offset === 1 ? "tomorrow" : "future")));
  }
  async function lobby({ actor, query }) {
    const current = existing();
    const rooms = (current?.listRooms({ actor }) || []).map(room => {
      if (!liveDisplay || !actor?.id || room.phase !== "locked") return room;
      const projected = liveDisplay.project(current.readRoomForDisplay({ actor, roomId: room.id }));
      return { ...room, leaders: projected.leaders };
    });
    let slateOptions = await roomDates(vancouverDate(clock()));
    const creationDates = new Set(slateOptions.map(option => option.date));
    const missingRoomDates = [...new Set(rooms.filter(room => ["waiting", "auction", "locked"].includes(room.phase) &&
      !creationDates.has(room.date)).map(room => room.date))].sort();
    const roomSchedules = await Promise.all(missingRoomDates.map(async date => {
      const option = await dayOption(date, "past");
      return { date, games: option.games };
    }));
    if (query?.compactStarts === "1") {
      const range = (choices, stepMinutes) => choices.length ? { first: choices[0], last: choices.at(-1), stepMinutes } : null;
      slateOptions = slateOptions.map(({ auctionStartOptions, rapidAuctionStartOptions, ...option }) => ({ ...option,
        auctionStartRange: range(auctionStartOptions, 15), rapidAuctionStartRange: range(rapidAuctionStartOptions, 5) }));
    }
    const selected = slateOptions.find(option => option.status === "open");
    const slate = selected ? { date: selected.date, firstGameAt: selected.firstGameAt, auctionStartsAt: selected.auctionStartsAt } : null;
    const today = slateOptions[0];
    const practiceSlate = { date: today.date, firstGameAt: today.firstGameAt,
      status: today.firstGameAt === null ? today.status : "available" };
    const creationDefaults = actor?.id ? existing()?.creationDefaults({ actor }) ?? { date: vancouverDate(clock()), ordinal: 1 } : null;
    return { rooms, slate, slateOptions, roomSchedules, practiceSlate, creationDefaults, slateUnavailable: !slate && slateOptions.some(option => option.status === "unavailable") };
  }
  async function selectRoomDate(requested, legacyStart, format) {
    const today = vancouverDate(clock());
    const tomorrow = dateAfter(today, 1);
    let option;
    if (requested >= today && requested <= dateAfter(today, 7)) {
      option = await dayOption(requested, requested === today ? "today" : requested === tomorrow ? "tomorrow" : "future");
    } else if (!requested) {
      const options = await roomDates(today);
      option = options.find(item => (format === "rapid" ? item.rapidAuctionStartOptions : item.auctionStartOptions).length ||
        (legacyStart && item.firstGameAt > clock()));
      if (!option && options.some(item => item.status === "unavailable")) {
        fail(503, "DAILY_SCHEDULE_UNAVAILABLE", "The NHL schedule is temporarily unavailable. Try again shortly.");
      }
      if (requested && option?.date !== requested) option = null;
    }
    if (option?.status === "unavailable") {
      fail(503, "DAILY_SCHEDULE_UNAVAILABLE", "The NHL schedule is temporarily unavailable. Try again shortly.");
    }
    if (option?.status !== "open" && !(legacyStart && option?.firstGameAt > clock())) {
      fail(409, "DAILY_SLATE_CHANGED", "There is no open NHL slate for that date. Refresh the lobby.");
    }
    return option.date;
  }
  async function create({ actor, input, requestId }) {
    const { name, capacity, slateDate, auctionStartsAt, mode = "scheduled", capBonusRatePercent, nameIsDefault = false } = input || {};
    const auctionFormat = validateAuctionFormat(input?.auctionFormat);
    const allowSpectatorChat = spectatorChatSetting(input?.allowSpectatorChat);
    const capSavingsBonus = input?.capSavingsBonus;
    capBonusBasisPoints(capBonusRatePercent, capSavingsBonus);
    const scheduledStartsAt = parseAuctionStart(auctionStartsAt, auctionFormat);
    if (!["scheduled", "practice"].includes(mode)) fail(400, "DAILY_MODE_INVALID", "Choose a scheduled or practice room.");
    if (typeof name !== "string" || !name.trim() || name.trim().length > 60 || typeof nameIsDefault !== "boolean" || !Number.isSafeInteger(capacity) || capacity < 1 ||
      (slateDate !== undefined && (typeof slateDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(slateDate)))) {
      fail(400, "DAILY_INPUT_INVALID", "Enter a room name (up to 60 characters) and a positive number of seats.");
    }
    if (mode === "practice" && scheduledStartsAt !== undefined) fail(400, "DAILY_START_INVALID", "Practice auctions start immediately.");
    const request = { actor, name, nameIsDefault, capacity, slateDate, requestId, mode, scheduledStartsAt, allowSpectatorChat, capSavingsBonus, auctionFormat, capBonusRatePercent };
    const replay = requestId && existing()?.replayCreate(request);
    if (replay) return { room: replay };
    const practice = mode === "practice";
    const date = practice ? vancouverDate(clock()) : await selectRoomDate(slateDate, scheduledStartsAt === undefined, auctionFormat);
    if (practice && slateDate && slateDate !== date) {
      fail(409, "DAILY_SLATE_CHANGED", "Practice rooms use today's NHL games. Refresh the lobby.");
    }
    const eligibleAfterMs = scheduledStartsAt === undefined ? clock() + 1 : scheduledStartsAt + auctionRules({ auctionFormat }).minutes * MINUTE;
    const slate = await feed.getSlate(date, practice ? undefined : { eligibleAfterMs });
    if (!slate || slate.date !== date || (practice && vancouverDate(clock()) !== date)) {
      fail(409, "DAILY_SLATE_CHANGED", "There is no available NHL slate for that date. Refresh the lobby.");
    }
    if (!practice && slate.firstGameAt <= clock()) fail(409, "DAILY_LOCKED", "The first game has already started.");
    if (!practice && slate.selectionVersion && scheduledStartsAt === undefined) slate.eligibleAfterMs = slate.firstGameAt;
    return { room: writable().createRoom({ ...request, slate }) };
  }

  async function bid({ actor, roomId, input }) {
    const current = required();
    const date = current.getRoomDate(roomId, actor);
    if (date) {
      let schedule;
      try { schedule = await feed.getSchedule(date, { allowRecentOnFailure: true }); }
      catch (error) {
        if (error?.code !== "HUNDO_DAILY_FEED_UNAVAILABLE") throw error;
        fail(503, "DAILY_SCHEDULE_UNAVAILABLE", "The NHL schedule check is temporarily unavailable. Your bid was not placed; try again shortly.");
      }
      if (stopped) fail(503, "DAILY_UNAVAILABLE", "Hundo Daily is restarting.");
      current.syncRoomSchedule(roomId, schedule);
    }
    return { room: current.bid({ roomId, actor, playerId: input?.playerId, amount: input?.amount }) };
  }

  async function sendReminders(current) {
    if (!push?.available) return;
    for (const reminder of current.listDuePushNotifications()) {
      if (stopped) return;
      if (reminder.expiresAtMs <= clock()) continue;
      if (!current.isPushNotificationEnabled(reminder.userId, reminder.category)) continue;
      try {
        const targets = subscriptions(reminder.userId, clock());
        const payload = { title: "Hundo Daily · " + reminder.title, body: reminder.messageData.roomName,
          url: "/daily/rooms/" + encodeURIComponent(reminder.roomId),
          tag: "daily:" + require("node:crypto").createHash("sha256").update(reminder.id).digest("hex") };
        const results = await Promise.allSettled(targets.map(async device => {
          if (current.pushTargetDelivered(reminder, device)) return true;
          if (stopped || !current.isPushNotificationEnabled(reminder.userId, reminder.category)) return false;
          try { await push.send(device, payload, Math.max(0, Math.floor((reminder.expiresAtMs - clock()) / 1000))); }
          catch (error) { if (![404, 410].includes(error?.statusCode)) throw error; }
          if (!stopped) current.markPushTargetDelivered(reminder, device);
          return true;
        }));
        // Gone endpoints are terminal. Other failures are retried under the same browser notification tag.
        if (!stopped && targets.length && results.every(r => r.status === "fulfilled" && r.value === true)) {
          current.markPushNotificationSent(reminder);
        }
      } catch { logFailure("reminder"); }
    }
  }
  async function scoreRooms(current) {
    if (clock() < nextScoring) return;
    nextScoring = clock() + MINUTE;
    const reports = new Map();
    let rejected = false, failed = false;
    for (const room of [...current.listScoringRooms(), ...current.listStatsHydrationRooms()]) {
      if (stopped) return;
      try {
        if (!reports.has(room.slate)) reports.set(room.slate, await feed.getScores(room.slate));
        const report = reports.get(room.slate);
        if (!stopped) {
          current.updateScores({ roomId: room.id, ...report, hydrateStatsOnly: room.hydrateStatsOnly === true });
          if (report.final) publishChatChange(room.id);
        }
      } catch (error) {
        failed = true;
        if (error?.nhlRequestRejected === true) rejected = true;
        else logFailure("scoring");
      }
    }
    // One signal for an ongoing provider rejection, without room data or URLs.
    if (!failed && reports.size && nextRejectionLog) {
      nextRejectionLog = 0;
      logger?.info?.("daily.scoring_feed_recovered", { operation: "scoring" });
    } else if (rejected && clock() >= nextRejectionLog) {
      nextRejectionLog = clock() + 30 * MINUTE;
      logger?.error?.("daily.operation_failed", { code: "DAILY_NHL_REQUEST_REJECTED", operation: "scoring" });
    }
  }
  function sendNotifications(current) {
    if (typeof notify !== "function") return;
    if (notificationDelivery) return notificationDelivery;
    notificationDelivery = (async () => {
      for (const notice of current.listDueNotifications()) {
        if (stopped) return;
        try {
          await notify(notice);
          if (!stopped) current.markNotificationSent(notice);
        } catch { logFailure("notification"); }
      }
    })().finally(() => { notificationDelivery = null; });
    return notificationDelivery;
  }
  async function refreshWaitingDates(current) {
    if (clock() < nextSlateRefresh) return;
    nextSlateRefresh = clock() + MINUTE;
    for (const date of current.listWaitingDates()) {
      if (stopped) return;
      try {
        const slate = await feed.getSlate(date);
        if (stopped) return;
        if (slate) current.refreshWaitingSlate(slate);
        else current.voidWaitingDate(date);
      } catch { logFailure("schedule"); }
    }
    for (const room of current.listWaitingRoomSlates()) {
      if (stopped) return;
      try {
        const slate = await feed.getSlate(room.date, { eligibleAfterMs: room.slate.eligibleAfterMs,
          gameIds: room.slate.selectedGameIds, disqualifiedGameIds: room.slate.disqualifiedGameIds });
        if (!stopped) current.refreshRoomSlate(room.id, slate);
      } catch { logFailure("schedule"); }
    }
    if (stopped) return;
    for (const date of current.listBiddingDates()) {
      if (stopped) return;
      try {
        const schedule = await feed.getSchedule(date);
        if (!stopped) current.syncBiddingSchedule(date, schedule);
      } catch { logFailure("schedule"); }
    }
  }
  async function runMaintenance() {
    if (stopped) return;
    const current = existing();
    if (!current) return;
    // A result needs two managers with signed players. Resolve this locally before
    // alerts or provider work, including when NHL statistics are unavailable.
    current.settleUncontestedRooms?.();
    for (const roomId of current.voidInsufficientParticipationRooms()) publishChatChange(roomId);
    // Only newly created rooms carry lifecycle counter markers; legacy room data is unchanged.
    try { current.captureAnalyticsStarts?.(); } catch { logFailure("aggregate_analytics"); }
    // Persist due notices on every tick, including while NHL/push work is still pending.
    // Delivery is serialized independently so concurrent ticks cannot duplicate a write.
    await sendNotifications(current);
    // Timed alerts must not wait for NHL schedule/stat fetches to complete.
    if (!stopped && !pushDelivery) pushDelivery = sendReminders(current).catch(() => logFailure("push")).finally(() => { pushDelivery = null; });
    if (stopped || maintenance) return maintenance;
    maintenance = (async () => {
      await Promise.all([scoreRooms(current), refreshWaitingDates(current), pushDelivery]);
      if (!stopped) await sendNotifications(current);
    })().finally(() => { maintenance = null; });
    return maintenance;
  }
  // A fresh install opens its sidecar only on an explicit write. Existing rooms
  // resume after a restart even when no manager has the page open.
  return {
    createGuest({ input, sessionTokenDigest, csrfTokenDigest }) {
      const name = guestName(input);
      const id = "daily-guest:" + randomUUID();
      return writable().createGuest({ id, name: name + " (Guest)", sessionTokenDigest, csrfTokenDigest });
    },
    findGuest: digest => existing()?.findGuest(digest) ?? null,
    endGuest: digest => required().endGuest(digest),
    recentWinners: ({ actor }) => {
      requireActor(actor);
      return existing()?.listRecentWinners({ actor }) || { rooms: [] };
    },
    leaderboard: ({ actor, query }) => {
      requireActor(actor); const sorting = validateLeaderboardQuery(query);
      return existing()?.getLeaderboard({ actor, query }) || { entries: [], totalParticipants: 0, ...sorting };
    },
    history: ({ actor, query }) => {
      requireActor(actor); validateHistoryQuery(query);
      return existing()?.listHistory({ actor, query }) || { rooms: [], totalRooms: 0, nextOffset: null };
    },
    historyRoom: ({ actor, roomId }) => {
      requireActor(actor);
      const current = existing();
      if (!current) fail(404, "DAILY_HISTORY_NOT_FOUND", "This completed room could not be found.");
      return { room: current.getHistoryRoom({ actor, roomId }) };
    },
    notifications: input => notificationInbox?.list(input) || { notifications: [], unreadCount: 0 },
    readNotifications: input => notificationInbox?.read(input) || { changedCount: 0 },
    deleteNotifications: input => {
      requireActor(input.actor);
      if (!notificationInbox) fail(503, "DAILY_UNAVAILABLE", "Hundo Daily is temporarily unavailable. Try again shortly.");
      return notificationInbox.delete(input);
    },
    notificationSettings: ({ actor }) => { requireActor(actor); return existing()?.getNotificationSettings({ actor }) || { preferences: { ...DEFAULT_DAILY_PREFERENCES }, configured: false }; },
    updateNotificationSettings: input => { requireActor(input.actor); validateDailyPreferences(input.input); return writable().updateNotificationSettings(input); },
    lobby, create, bid, runMaintenance, orderPlayerPool: feed.orderPlayerPool,
    chat: input => required().getChat(input),
    canReadChat: (roomId, userId) => required().canReadChat(roomId, userId),
    postChat: input => {
      const result = required().postChat(input);
      publishChatChange(input.roomId);
      return result;
    },
    reactToChat: input => {
      const result = required().reactToChat(input);
      publishChatChange(input.roomId);
      return result;
    },
    start() { if (backgroundEnabled && filename !== ":memory:" && existsSync(filename)) startTimer(); },
    room: ({ actor, roomId }) => {
      const current = required();
      const context = current.readRoomForDisplay({ roomId, actor });
      // One cache read keeps the goal log and provisional standings on the same poll.
      const snapshot = ["locked", "finished"].includes(context.room.phase) ? liveDisplay?.readSnapshot() : null;
      const room = liveDisplay ? liveDisplay.project(context, snapshot) : context.room;
      const included = new Set((room.games || []).map(game => String(game.id)));
      const schedule = feed.readSchedule?.(room.date) ?? displaySchedules.get(room.date);
      const games = (context.slate.games || []).filter(game => included.has(String(game.id)));
      return { room: { ...room, games: gameDisplay.project(games, schedule?.games, { room, slate: context.slate, snapshot }) } };
    },
    join: ({ actor, roomId }) => ({ room: required().joinRoom({ roomId, actor }) }),
    closeRoom: ({ actor, roomId }) => ({ room: required().closeRoom({ roomId, actor }) }),
    reminders: ({ actor }) => ({ reminders: existing()?.listReminders({ actor }) || [] }),
    profile: ({ actor }) => { requireActor(actor); return { profile: existing()?.getProfile({ actor }) || { appearance: null } }; },
    updateProfile: ({ actor, input }) => {
      requireActor(actor);
      validateDailyAppearance(input);
      return { profile: writable().updateProfile({ actor, input }) };
    },
    close() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      store?.close();
      store = null;
    },
  };
}

module.exports = { createDailyService };
