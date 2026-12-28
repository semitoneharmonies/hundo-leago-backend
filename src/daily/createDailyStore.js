"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { MINUTE, MINUTE_FLOOR_VERSION, auctionStart, auctionEnd, earlyClosureAt, insufficientParticipationAt, voidInsufficientParticipation, projectAuctionParticipants, removeNonparticipants, settleUncontested, reject, requireActor, phase, summary, roomView, placeBid, scoreRoom } = require("./dailyRoom");
const { ROOM_COLOURS, defaultRoomName } = require("./dailyRoomIdentity");
const { vancouverDate } = require("./vancouverDate");
const { validatedScoringDetails } = require("./dailyScoring");
const { validateAuctionStart, validateAuctionFormat, auctionRules, eligibleGames, SLATE_SELECTION_VERSION } = require("./dailySchedule");
const { validateDailyAppearance } = require("./dailyProfile");
const { DEFAULT_DAILY_PREFERENCES, validateDailyPreferences, dailyNotices } = require("./dailyNotifications");
const { chatText, spectatorChatSetting, requireChatAccess, chatView } = require("./dailyChat");
const { CAP_SAVINGS_VERSION, CLASSIC_VERSION, capBonusBasisPoints, capBonusRatePercent } = require("./dailyTeamScore");
const history = require("./dailyHistory");
const { dailyGuestStore, isDailyGuest } = require("./dailyGuest");
const { createWinnerCommentCycle } = require("./dailyWinnerComments");

const DAILY_DATABASE_ID = 1212433457;
const MEMBER_PHASES = new Set(["waiting", "auction"]);

function createDailyStore({ filename, clock = Date.now, existingOnly = false, recordAggregateMetrics = null, roomCreatedRecipients = () => [], usernames = () => new Map(), firstWinAnnouncementAt = () => null } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  if (!filename) throw new TypeError("Daily needs its own SQLite filename.");
  if (existingOnly) {
    // A read that discovers a missing or empty sidecar must never initialize it.
    const probe = new DatabaseSync(filename, { readOnly: true });
    try {
      if (probe.prepare("PRAGMA application_id").get().application_id !== DAILY_DATABASE_ID) {
        throw new Error("Expected an initialized Hundo Daily database.");
      }
    } finally { probe.close(); }
  }
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA busy_timeout = 5000");
  let aggregateEvents = null;
  function transaction(operation) {
    db.exec("BEGIN IMMEDIATE");
    aggregateEvents = [];
    let result, events;
    try {
      result = operation();
      db.exec("COMMIT");
      events = aggregateEvents;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally { aggregateEvents = null; }
    // Gameplay commits first. Aggregate failures can never undo or fail a room action.
    if (typeof recordAggregateMetrics === "function") {
      for (let offset = 0; offset < events.length; offset += 12) {
        try { recordAggregateMetrics(events.slice(offset, offset + 12)); } catch {}
      }
    }
    return result;
  }
  function roomMetric(room, name, value = 1) {
    aggregateEvents?.push({ metric: "room." + name + "." + (room.mode === "practice" ? "practice" : "scheduled"), value });
  }
  function captureRoomAnalytics(room, now, startOnly = false) {
    const markers = room.analytics;
    if (markers?.version !== 1 || typeof recordAggregateMetrics !== "function") return false;
    let changed = false;
    if (!markers.started && !room.closed && !room.void && now >= auctionStart(room)) {
      markers.started = true; changed = true;
      roomMetric(room, "started");
      roomMetric(room, "seats_at_start", room.members.length);
      roomMetric(room, "capacity_at_start", room.capacity);
    }
    if (startOnly) return changed;
    if (room.finished && !room.void && !markers.completed) {
      markers.completed = true; changed = true; roomMetric(room, "completed");
    }
    if ((room.void || (room.closed && !room.finished)) && !markers.cancelled) {
      markers.cancelled = true; changed = true; roomMetric(room, "cancelled");
    }
    return changed;
  }
  try {
    function initialized() {
      const appId = db.prepare("PRAGMA application_id").get().application_id;
      if (appId === DAILY_DATABASE_ID) {
        if (db.prepare("PRAGMA user_version").get().user_version !== 1) throw new Error("Unknown Hundo Daily database version.");
        return true;
      }
      if (existingOnly || appId) throw new Error("Hundo Daily requires a dedicated database.");
      return false;
    }
    if (!initialized()) {
      transaction(() => {
        if (initialized()) return;
        if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw new Error("Hundo Daily requires a dedicated database.");
        db.exec(`
          CREATE TABLE slates (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE rooms (
            id TEXT PRIMARY KEY, slate_id TEXT NOT NULL REFERENCES slates(id),
            date TEXT NOT NULL, first_game_at INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
            closed INTEGER NOT NULL DEFAULT 0, info TEXT NOT NULL, play TEXT NOT NULL,
            creator_id TEXT NOT NULL, request_id TEXT, UNIQUE(creator_id,request_id)
          );
          CREATE INDEX room_lifecycle ON rooms(closed,ended,first_game_at);
          CREATE TABLE sent_reminders (
            room_id TEXT NOT NULL REFERENCES rooms(id), user_id TEXT NOT NULL, starts_at INTEGER NOT NULL,
            PRIMARY KEY(room_id,user_id,starts_at)
          );
          PRAGMA application_id = ${DAILY_DATABASE_ID};
          PRAGMA user_version = 1;
        `);
      });
      db.exec("PRAGMA journal_mode=WAL");
    }
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;");
  } catch (error) {
    db.close();
    throw error;
  }

  const roomRow = db.prepare("SELECT * FROM rooms WHERE id=?");
  const priorCreate = db.prepare("SELECT * FROM rooms WHERE creator_id=? AND request_id=?");
  const slateRow = db.prepare("SELECT payload FROM slates WHERE id=?");
  const visibleRows = db.prepare("SELECT info,play FROM rooms WHERE closed=0 ORDER BY first_game_at DESC, rowid DESC");
  const savePlay = db.prepare("UPDATE rooms SET play=? WHERE id=?");
  const saveInfo = db.prepare("UPDATE rooms SET info=?, first_game_at=?, ended=?, closed=? WHERE id=?");

  function appearance(userId) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='daily_profiles'").get()) return null;
    const row = db.prepare("SELECT appearance FROM daily_profiles WHERE user_id=?").get(userId);
    return row ? JSON.parse(row.appearance) : null;
  }
  function getProfile({ actor }) {
    requireActor(actor);
    return { appearance: appearance(actor.id) };
  }
  function savedNotificationPreferences(userId) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='daily_notification_preferences'").get()) return null;
    return db.prepare("SELECT preferences FROM daily_notification_preferences WHERE user_id=?").get(userId) ?? null;
  }
  function notificationPreferences(userId) {
    const row = savedNotificationPreferences(userId);
    return { ...DEFAULT_DAILY_PREFERENCES, ...(row ? JSON.parse(row.preferences) : {}) };
  }
  function getNotificationSettings({ actor }) {
    requireActor(actor);
    const row = savedNotificationPreferences(actor.id);
    return { preferences: { ...DEFAULT_DAILY_PREFERENCES, ...(row ? JSON.parse(row.preferences) : {}) }, configured: row !== null };
  }
  function updateNotificationSettings({ actor, input }) {
    requireActor(actor);
    const changes = validateDailyPreferences(input);
    return transaction(() => {
      const value = { ...notificationPreferences(actor.id), ...changes };
      db.exec("CREATE TABLE IF NOT EXISTS daily_notification_preferences (user_id TEXT PRIMARY KEY, preferences TEXT NOT NULL)");
      db.prepare("INSERT INTO daily_notification_preferences VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET preferences=excluded.preferences")
        .run(actor.id, JSON.stringify(value));
      return { preferences: value, configured: true };
    });
  }
  function updateProfile({ actor, input }) {
    requireActor(actor);
    const value = validateDailyAppearance(input);
    return transaction(() => {
      // Optional extension of the Daily sidecar; old readers remain compatible.
      // Only an authorized profile write creates it, never a GET or startup read.
      db.exec("CREATE TABLE IF NOT EXISTS daily_profiles (user_id TEXT PRIMARY KEY, appearance TEXT NOT NULL)");
      db.prepare(`INSERT INTO daily_profiles(user_id,appearance) VALUES(?,?)
        ON CONFLICT(user_id) DO UPDATE SET appearance=excluded.appearance
        WHERE daily_profiles.appearance<>excluded.appearance`).run(actor.id, JSON.stringify(value));
      return { appearance: value };
    });
  }
  function presentRoom(room, slate, actor, now) {
    const view = roomView(room.winners?.length ? winnerComments().project(room) : room, slate, actor, now);
    view.members = view.members.map(member => ({ ...member, dailyAppearance: appearance(member.id) }));
    return view;
  }

  function persistSlate(slate) {
    if (!slate || !/^\d{4}-\d{2}-\d{2}$/.test(slate.date) || !Number.isSafeInteger(slate.firstGameAt) ||
        !Array.isArray(slate.players) || !slate.players.length) {
      reject(409, "DAILY_SLATE_UNAVAILABLE", "The day’s NHL player slate is unavailable.");
    }
    const ids = new Set();
    for (const { id, name, team, position, opponent } of slate.players) {
      if (typeof id !== "string" || !id || ids.has(id) || !name || !team || !opponent ||
          !["F", "C", "L", "R", "LW", "RW", "D"].includes(position)) {
        throw new Error("Invalid player in Hundo Daily slate.");
      }
      ids.add(id);
    }
    const json = JSON.stringify(slate);
    const hash = createHash("sha256").update(json).digest("hex");
    db.prepare("INSERT OR IGNORE INTO slates(id,payload) VALUES(?,?)").run(hash, json);
    return hash;
  }

  function fromRow(row) {
    return Object.assign(JSON.parse(row.info), JSON.parse(row.play));
  }
  function save(row, room) {
    const before = fromRow(row);
    // Capture a derived close only as part of an existing authorized write, before
    // finalization/closure flags make this an immutable historical result.
    if (!before.finished && !before.closed && !before.void && !Number.isSafeInteger(room.earlyClosureAt)) {
      const at = earlyClosureAt(before, clock());
      if (at !== null && at < auctionEnd(before)) room.earlyClosureAt = at;
    }
    if (room.analytics?.version === 1 && !room.analytics.started) {
      captureRoomAnalytics(before, clock(), true);
      if (before.analytics?.started) room.analytics.started = true;
    }
    captureRoomAnalytics(room, clock());
    const { lots, scores, scoringDetails, ...info } = room;
    const nextInfo = JSON.stringify(info);
    const nextPlay = JSON.stringify({ lots, scores, ...(scoringDetails ? { scoringDetails } : {}) });
    if (nextInfo !== row.info) saveInfo.run(nextInfo, auctionEnd(info), Number(info.finished || info.void), Number(info.closed), info.id);
    if (nextPlay !== row.play) savePlay.run(nextPlay, info.id);
  }
  function getSlate(row) {
    return JSON.parse(slateRow.get(row.slate_id).payload);
  }
  function findRoom(roomId) {
    const row = roomRow.get(roomId);
    if (!row) reject(404, "DAILY_ROOM_NOT_FOUND", "This room could not be found.");
    return row;
  }
  function readRoomForDisplay({ roomId, actor }) {
    requireActor(actor);
    const row = findRoom(roomId);
    const info = JSON.parse(row.info);
    if (info.closed) reject(410, "DAILY_ROOM_CLOSED", "This room has been closed.");
    const slate = getSlate(row);
    return { room: presentRoom(fromRow(row), slate, actor, clock()), slate };
  }
  function getRoom(input) { return readRoomForDisplay(input).room; }
  const completedWhere = "json_extract(info,'$.finished')=1 AND COALESCE(json_extract(info,'$.void'),0)<>1";
  const completedOrder = "json_extract(info,'$.finishedAt') DESC,date DESC,id DESC";
  function winnerComments() {
    // All completed rooms participate, including archived and practice rooms.
    // Keep historical assignments even when their results are now ineligible:
    // removing draws would reshuffle valid comments and the remaining cycle.
    // This query also runs under updateScores' write lock before allocating draws.
    const rows = db.prepare(`SELECT id,date,json_extract(info,'$.finishedAt') AS finishedAt,
      json_extract(info,'$.winners') AS winners,json_extract(info,'$.winnerCommentCycle') AS cycle
      FROM rooms WHERE ${completedWhere}`).all();
    return createWinnerCommentCycle(rows.map(row => ({ id: row.id, date: row.date, finishedAt: row.finishedAt,
      winners: JSON.parse(row.winners || "[]"), winnerCommentCycle: row.cycle ? JSON.parse(row.cycle) : null })));
  }
  function namesFor(rooms) {
    return usernames([...new Set(rooms.flatMap(room => room.members.map(member => member.id)))].filter(id => !isDailyGuest(id)));
  }
  function eligibleCompletedRows() {
    return db.prepare(`SELECT * FROM rooms WHERE ${completedWhere} ORDER BY ${completedOrder}`).all()
      .filter(row => insufficientParticipationAt(fromRow(row), clock()) === null);
  }
  function getLeaderboard({ actor, query }) {
    requireActor(actor);
    const sorting = history.validateLeaderboardQuery(query);
    const rooms = eligibleCompletedRows().map(fromRow).filter(room => room.mode !== "practice");
    return history.leaderboard(rooms, namesFor(rooms), sorting);
  }
  function listHistory({ actor, query }) {
    requireActor(actor);
    const { limit, offset } = history.validateHistoryQuery(query);
    const eligible = eligibleCompletedRows(), totalRooms = eligible.length;
    const rooms = eligible.slice(offset, offset + limit).map(fromRow);
    const names = namesFor(rooms), comments = winnerComments();
    return { rooms: rooms.map(room => history.historySummary(comments.project(room), names)), totalRooms,
      nextOffset: offset + rooms.length < totalRooms ? offset + rooms.length : null };
  }
  function getHistoryRoom({ actor, roomId }) {
    requireActor(actor);
    const row = db.prepare(`SELECT * FROM rooms WHERE id=? AND ${completedWhere}`).get(roomId);
    if (!row || insufficientParticipationAt(fromRow(row), clock()) !== null) reject(404, "DAILY_HISTORY_NOT_FOUND", "This completed room could not be found.");
    const room = winnerComments().project(fromRow(row));
    const view = history.historyRoom(room, getSlate(row), namesFor([room]), clock());
    view.members = view.members.map(member => ({ ...member, dailyAppearance: appearance(member.id) }));
    return view;
  }
  function listRecentWinners({ actor }) {
    requireActor(actor);
    const now = clock(), day = 24 * 60 * MINUTE;
    const rooms = db.prepare(`SELECT info,play FROM rooms WHERE ${completedWhere}
      AND json_type(info,'$.finishedAt')='integer'
      AND json_extract(info,'$.finishedAt')>? AND json_extract(info,'$.finishedAt')<=?
      ORDER BY ${completedOrder}`).all(now - day, now).map(fromRow)
      .filter(room => insufficientParticipationAt(room, now) === null);
    const names = namesFor(rooms), comments = winnerComments();
    return { rooms: rooms.flatMap(room => {
      const announcedAt = firstWinAnnouncementAt(room);
      const startsAt = Number.isSafeInteger(announcedAt) && announcedAt >= 0 && announcedAt <= now
        ? Math.min(room.finishedAt, announcedAt) : room.finishedAt;
      const expiresAt = startsAt + day;
      if (expiresAt <= now) return [];
      const { id, name, mode, finishedAt, archived, winners } = history.historySummary(comments.project(room), names);
      return [{ id, name, mode, finishedAt, expiresAt: new Date(expiresAt).toISOString(), archived, winners }];
    }) };
  }
  function canReadChat(roomId, userId) {
    requireChatAccess(JSON.parse(findRoom(roomId).info), userId);
    return true;
  }
  function getChat({ roomId, actor }) {
    requireActor(actor);
    const room = fromRow(findRoom(roomId));
    requireChatAccess(room, actor.id);
    return chatView({ ...room, void: phase(room, clock()) === "void" }, appearance);
  }
  function postChat({ roomId, actor, input, requestId }) {
    requireActor(actor);
    const text = chatText(input?.text);
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(requestId)) {
      reject(400, "DAILY_CHAT_REQUEST", "Use a valid message request identifier.");
    }
    return transaction(() => {
      const row = findRoom(roomId), room = fromRow(row);
      requireChatAccess(room, actor.id);
      if (["finished", "void", "closed"].includes(phase(room, clock()))) reject(409, "DAILY_CHAT_READ_ONLY", "This room's chat is now read-only.");
      const messages = room.chat || [];
      const prior = messages.find(message => message.userId === actor.id && message.requestId === requestId);
      if (prior) {
        if (prior.text !== text) reject(409, "DAILY_CHAT_CONFLICT", "That request already belongs to another message.");
        return chatView(room, appearance);
      }
      const now = clock();
      const previous = messages.findLast(message => message.userId === actor.id);
      if (previous && now - previous.createdAtMs < 1000) reject(429, "DAILY_CHAT_RATE_LIMIT", "Wait a moment before sending another message.");
      room.chat = [...messages, { id: randomUUID(), userId: actor.id, username: actor.name, text, createdAtMs: now, requestId }];
      save(row, room);
      return chatView(room, appearance);
    });
  }
  function reactToChat({ roomId, actor, input }) {
    requireActor(actor);
    if (typeof input?.messageId !== "string" || !input.messageId ||
        !["like", "dislike", null].includes(input.reaction)) {
      reject(400, "DAILY_CHAT_REACTION", "Choose like or dislike, or remove your reaction.");
    }
    return transaction(() => {
      const row = findRoom(roomId), room = fromRow(row);
      requireChatAccess(room, actor.id);
      if (["finished", "void", "closed"].includes(phase(room, clock()))) reject(409, "DAILY_CHAT_READ_ONLY", "This room's chat is now read-only.");
      const message = (room.chat || []).find(item => item.id === input.messageId);
      if (!message) reject(404, "DAILY_CHAT_MESSAGE_NOT_FOUND", "This message could not be found.");
      if (message.userId === actor.id) reject(400, "DAILY_CHAT_OWN_REACTION", "You can react to other people's messages.");
      message.reactions = (message.reactions || []).filter(item => item.userId !== actor.id);
      if (input.reaction) message.reactions.push({ userId: actor.id, username: actor.name, reaction: input.reaction });
      save(row, room);
      return chatView(room, appearance);
    });
  }
  function getRoomDate(roomId, actor) {
    requireActor(actor);
    const row = db.prepare("SELECT info,play FROM rooms WHERE id=?").get(roomId);
    if (!row) reject(404, "DAILY_ROOM_NOT_FOUND", "This room could not be found.");
    const room = fromRow(row);
    if (!room.members.some(({ id }) => id === actor.id)) reject(403, "DAILY_MEMBERSHIP_REQUIRED", "Join this room before bidding.");
    if (!MEMBER_PHASES.has(phase(room, clock()))) reject(409, "DAILY_AUCTION_INACTIVE", "Bidding is closed.");
    return room.mode === "practice" ? null : room.date;
  }
  function mutate({ roomId, actor }, fn) {
    requireActor(actor);
    return transaction(() => {
      const row = findRoom(roomId);
      const room = fromRow(row);
      const slate = getSlate(row);
      const now = clock();
      captureRoomAnalytics(room, now, true);
      fn(room, slate, now);
      save(row, room);
      return presentRoom(room, slate, actor, now);
    });
  }
  function checkSetup(actor, name, capacity, requestId) {
    requireActor(actor);
    if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(name)) {
      reject(400, "DAILY_ROOM_NAME", "Enter a room name from 1 to 60 characters.");
    }
    if (!Number.isSafeInteger(capacity) || capacity < 1) reject(400, "DAILY_CAPACITY", "Choose a positive whole number of seats.");
    if (requestId != null && (typeof requestId !== "string" || !requestId || requestId.length > 128)) {
      reject(400, "DAILY_REQUEST_ID", "Use a valid request identifier.");
    }
  }
  function creationDefaults({ actor }, now = clock()) {
    requireActor(actor);
    const date = vancouverDate(now);
    const count = db.prepare("SELECT info FROM rooms WHERE creator_id=?").all(actor.id).filter(row => {
      const room = JSON.parse(row.info);
      return room.creationDate === date || (Number.isSafeInteger(room.createdAtMs) && vancouverDate(room.createdAtMs) === date);
    }).length;
    return { date, ordinal: count + 1 };
  }
  function replayCreate({ actor, name, capacity, requestId, slateDate, scheduledStartsAt, mode = "scheduled", allowSpectatorChat = false, capSavingsBonus, auctionFormat = "standard", capBonusRatePercent: requestedRate, nameIsDefault = false }) {
    checkSetup(actor, name, capacity, requestId);
    if (typeof nameIsDefault !== "boolean") reject(400, "DAILY_ROOM_NAME", "Choose a default or custom room name.");
    spectatorChatSetting(allowSpectatorChat);
    const rate = capBonusBasisPoints(requestedRate, capSavingsBonus);
    validateAuctionFormat(auctionFormat);
    if (mode !== "scheduled" && mode !== "practice") reject(400, "DAILY_ROOM_MODE", "Choose a scheduled or practice room.");
    if (requestId == null) return null;
    const row = priorCreate.get(actor.id, requestId);
    if (!row) return null;
    const info = JSON.parse(row.info);
    if ((info.nameIsDefault === true) !== nameIsDefault || (!nameIsDefault && info.name !== name.trim()) || info.capacity !== capacity ||
        (info.mode ?? "scheduled") !== mode || (info.allowSpectatorChat === true) !== allowSpectatorChat ||
        (info.auctionFormat ?? "standard") !== auctionFormat ||
        ((requestedRate !== undefined || info.capBonusBasisPoints !== undefined) && capBonusRatePercent(info) !== rate / 100) ||
        (capSavingsBonus !== undefined && (info.scoringVersion === CAP_SAVINGS_VERSION) !== capSavingsBonus) ||
        (slateDate && info.date !== slateDate) ||
        (info.requestedAuctionStartsAt ?? info.scheduledStartsAt) !== scheduledStartsAt) {
      reject(409, "DAILY_CREATE_CONFLICT", "That request identifier already belongs to a different room.");
    }
    return presentRoom(fromRow(row), getSlate(row), actor, clock());
  }
  function createRoom(input) {
    const { actor, name, capacity, slate, requestId, scheduledStartsAt, mode = "scheduled", allowSpectatorChat = false, capSavingsBonus,
      auctionFormat = "standard", capBonusRatePercent: requestedRate, nameIsDefault = false } = input;
    return transaction(() => {
      const replay = replayCreate(input);
      if (replay) return replay;
      const slateId = persistSlate(slate);
      const now = clock();
      if (mode === "scheduled" && slate.selectionVersion === SLATE_SELECTION_VERSION) {
        const expectedClose = scheduledStartsAt === undefined ? slate.firstGameAt : scheduledStartsAt + auctionRules({ auctionFormat }).minutes * MINUTE;
        if (slate.eligibleAfterMs !== expectedClose || !slate.games?.length ||
            eligibleGames(slate, expectedClose, now).length !== slate.games.length ||
            JSON.stringify(slate.selectedGameIds) !== JSON.stringify(slate.games.map(game => game.id)) ||
            new Set(slate.selectedGameIds).size !== slate.selectedGameIds.length ||
            slate.players.some(player => !player.gameIds?.length || player.gameIds.some(id => !slate.selectedGameIds.includes(id)))) {
          reject(409, "DAILY_SLATE_CHANGED", "The eligible NHL games changed. Refresh the room options.");
        }
      }
      if (mode === "practice" && scheduledStartsAt !== undefined) reject(400, "DAILY_START_INVALID", "Practice auctions start immediately.");
      if (mode === "scheduled") validateAuctionStart(scheduledStartsAt, slate, now, auctionFormat);
      if (mode === "scheduled" && now >= slate.firstGameAt) reject(409, "DAILY_ROOM_LOCKED", "The first game has already started.");
      const member = { id: actor.id, name: actor.name };
      const rate = capBonusBasisPoints(requestedRate, capSavingsBonus);
      const creation = creationDefaults({ actor }, now);
      const colourSequence = db.prepare("SELECT COALESCE(MAX(json_extract(info,'$.colourSequence')),-1)+1 AS next FROM rooms").get().next;
      const namingAuctionAt = mode === "practice" ? now : scheduledStartsAt ?? slate.firstGameAt - auctionRules({ auctionFormat }).minutes * MINUTE;
      const info = { id: randomUUID(), name: nameIsDefault ? defaultRoomName(actor.name, creation.ordinal, auctionFormat, name, namingAuctionAt) : name.trim(),
        nameIsDefault, creationDate: creation.date, creationOrdinal: creation.ordinal, colourSequence,
        outlineColour: ROOM_COLOURS[colourSequence % ROOM_COLOURS.length], capacity, commissionerId: actor.id, date: slate.date,
        biddingVersion: MINUTE_FLOOR_VERSION,
        scoringVersion: rate === 0 ? CLASSIC_VERSION : CAP_SAVINGS_VERSION, capBonusBasisPoints: rate, allowSpectatorChat, auctionFormat,
        mode, firstGameAt: slate.firstGameAt, ...(mode === "practice" ? { practiceEndsAt: now + auctionRules({ auctionFormat }).minutes * MINUTE } : {}),
        ...(mode === "scheduled" && slate.selectionVersion === SLATE_SELECTION_VERSION ?
          { slateSelectionVersion: SLATE_SELECTION_VERSION, plannedAuctionEndsAt: slate.eligibleAfterMs } : {}),
        ...(scheduledStartsAt === undefined ? {} : { scheduledStartsAt, requestedAuctionStartsAt: scheduledStartsAt }),
        members: [member], winners: [], closed: false, finished: false, void: false,
        createdAtMs: now,
        roomCreatedRecipientIds: isDailyGuest(actor.id) ? [] : [...new Set(roomCreatedRecipients())].filter(id => typeof id === "string" && id && id !== actor.id),
        ...(typeof recordAggregateMetrics === "function" ? { analytics: { version: 1, started: false, completed: false, cancelled: false } } : {}),
      };
      if (info.analytics) { roomMetric(info, "created"); captureRoomAnalytics(info, now); }
      const play = { lots: [], scores: {} };
      db.prepare(`INSERT INTO rooms(id,slate_id,date,first_game_at,info,play,creator_id,request_id)
        VALUES(?,?,?,?,?,?,?,?)`).run(info.id, slateId, info.date, auctionEnd(info), JSON.stringify(info),
          JSON.stringify(play), member.id, requestId ?? null);
      return presentRoom({ ...info, ...play }, slate, actor, now);
    });
  }
  function joinRoom(input) {
    const { actor } = input;
    return mutate(input, (room, _slate, now) => {
      if (room.members.some(({ id }) => id === actor.id)) return;
      if (!MEMBER_PHASES.has(phase(room, now))) reject(409, "DAILY_ROOM_LOCKED", "This room is locked.");
      if (room.members.length >= room.capacity) reject(409, "DAILY_ROOM_FULL", "This room is full.");
      room.members.push({ id: actor.id, name: actor.name });
    });
  }
  function bid(input) {
    return mutate(input, (room, slate, now) => placeBid(room, slate, input.actor, input.playerId, input.amount, now));
  }
  function closeRoom(input) {
    return mutate(input, (room, _slate, now) => {
      const admin = input.actor.isAdmin === true;
      const commissioner = input.actor.id === room.commissionerId;
      if (!admin && !(commissioner && ["finished", "void"].includes(phase(room, now)))) {
        reject(403, "DAILY_CLOSE_FORBIDDEN", "Only an admin or the commissioner of a completed room can close it.");
      }
      if (room.closed) return;
      removeNonparticipants(room, now);
      voidInsufficientParticipation(room, now);
      room.closed = true;
      room.closedAt = now;
    });
  }

  // Reminder delivery acknowledgements are distinct from the member's visible in-app reminder.
  function reminders(userId, onlyUnsent) {
    const now = clock();
    return db.prepare("SELECT * FROM rooms WHERE closed=0 AND ended=0 AND first_game_at>?").all(now).flatMap(row => {
      const room = fromRow(row), startsAt = auctionStart(room);
      if (room.mode === "practice" || startsAt <= now || startsAt > now + 10 * MINUTE) return [];
      return room.members.filter(member => (!userId || member.id === userId) && (!onlyUnsent || !isDailyGuest(member.id)) && (!onlyUnsent ||
        !db.prepare("SELECT 1 FROM sent_reminders WHERE room_id=? AND user_id=? AND starts_at=?").get(room.id, member.id, startsAt)))
        .map(member => ({ id: room.id + ":" + startsAt + ":" + member.id, roomId: room.id, roomName: room.name,
          userId: member.id, auctionStartsAt: new Date(startsAt).toISOString() }));
    });
  }
  function markReminderSent({ roomId, userId, auctionStartsAt }) {
    const due = reminders(userId, true).find(item => item.roomId === roomId && (!auctionStartsAt || item.auctionStartsAt === auctionStartsAt));
    if (due) db.prepare("INSERT OR IGNORE INTO sent_reminders(room_id,user_id,starts_at) VALUES(?,?,?)")
      .run(roomId, userId, Date.parse(due.auctionStartsAt));
  }

  function allDueNotices() {
    const now = clock();
    return db.prepare(`SELECT * FROM rooms WHERE (closed=0 AND first_game_at>?)
      OR json_extract(info,'$.finishedAt')>?`).all(now - 30 * MINUTE, now - 24 * 60 * MINUTE)
      .flatMap(row => dailyNotices(fromRow(row), now));
  }
  function listDueNotifications() {
    return allDueNotices().filter(notice => !fromRow(findRoom(notice.roomId)).notificationReceipts?.includes(notice.id));
  }
  function isPushNotificationEnabled(userId, category) {
    const preferences = notificationPreferences(userId);
    return preferences.enabled === true && preferences[category] === true;
  }
  function listDuePushNotifications() {
    return allDueNotices().filter(notice => {
      const room = fromRow(findRoom(notice.roomId));
      if (!isPushNotificationEnabled(notice.userId, notice.category) || room.pushNotificationReceipts?.includes(notice.id)) return false;
      // Preserve delivery receipts from the original reminder implementation.
      return notice.category !== "reminder" || !db.prepare("SELECT 1 FROM sent_reminders WHERE room_id=? AND user_id=? AND starts_at=?")
        .get(notice.roomId, notice.userId, Date.parse(notice.messageData.auctionStartsAt));
    });
  }
  function markPushNotificationSent(notice) {
    return transaction(() => {
      const row = findRoom(notice.roomId), room = fromRow(row);
      if (!canAcknowledgeNotice(room, notice)) return;
      room.pushNotificationReceipts = [...new Set([...(room.pushNotificationReceipts || []), notice.id])];
      save(row, room);
    });
  }
  function canAcknowledgeNotice(room, notice) {
    return dailyNotices(room, notice.createdAtMs).some(candidate => candidate.id === notice.id && candidate.userId === notice.userId);
  }
  function pushTargetKey(notice, device) {
    return createHash("sha256").update(notice.id + ":" + (device.endpoint || JSON.stringify(device))).digest("hex");
  }
  function pushTargetDelivered(notice, device) {
    return fromRow(findRoom(notice.roomId)).pushTargetReceipts?.includes(pushTargetKey(notice, device)) === true;
  }
  function markPushTargetDelivered(notice, device) {
    return transaction(() => {
      const row = findRoom(notice.roomId), room = fromRow(row);
      if (!canAcknowledgeNotice(room, notice)) return;
      room.pushTargetReceipts = [...new Set([...(room.pushTargetReceipts || []), pushTargetKey(notice, device)])];
      save(row, room);
    });
  }
  function markNotificationSent(notice) {
    return transaction(() => {
      if (!listDueNotifications().some(candidate => candidate.id === notice.id && candidate.userId === notice.userId)) return;
      const row = findRoom(notice.roomId), room = fromRow(row);
      room.notificationReceipts = [...(room.notificationReceipts || []), notice.id];
      save(row, room);
    });
  }

  function captureAnalyticsStarts() {
    if (typeof recordAggregateMetrics !== "function") return;
    return transaction(() => {
      const now = clock();
      for (const row of db.prepare(`SELECT * FROM rooms WHERE closed=0 AND ended=0
        AND json_extract(info,'$.analytics.version')=1 AND json_extract(info,'$.analytics.started')=0`).all()) {
        const room = fromRow(row);
        if (captureRoomAnalytics(room, now, true)) save(row, room);
      }
    });
  }

  function listScoringRooms() {
    const now = clock();
    const rows = db.prepare(`SELECT * FROM rooms WHERE closed=0 AND ended=0 AND
      (first_game_at<=? OR json_array_length(play,'$.lots')>0)`).all(now)
      .filter(row => phase(fromRow(row), now) === "locked");
    const slates = new Map();
    return rows.map((row) => {
      if (!slates.has(row.slate_id)) slates.set(row.slate_id, getSlate(row));
      return { id: row.id, date: row.date, slate: slates.get(row.slate_id), playerIds: JSON.parse(row.play).lots.map((lot) => lot.playerId) };
    });
  }
  function voidInsufficientParticipationRooms() {
    return transaction(() => {
      const now = clock(), changed = [];
      for (const row of db.prepare("SELECT * FROM rooms WHERE closed=0 AND ended=0").all()) {
        const room = fromRow(row);
        const removed = removeNonparticipants(room, now);
        const voided = voidInsufficientParticipation(room, now);
        if (removed || voided) { save(row, room); changed.push(room.id); }
      }
      return changed;
    });
  }
  function listStatsHydrationRooms() {
    return db.prepare(`SELECT * FROM rooms WHERE closed=0 AND ended=1
      AND json_extract(info,'$.finished')=1 AND json_extract(info,'$.void')=0
      AND json_type(play,'$.scoringDetails') IS NULL`).all()
      .filter(row => insufficientParticipationAt(fromRow(row), clock()) === null).map(row => ({
      id: row.id, date: row.date, slate: getSlate(row), hydrateStatsOnly: true,
    }));
  }
  function settleUncontestedRooms() {
    return transaction(() => {
      const now = clock(), changed = [];
      for (const row of db.prepare("SELECT * FROM rooms WHERE closed=0 AND ended=0 AND json_array_length(play,'$.lots')>0").all()) {
        const room = fromRow(row);
        if (settleUncontested(room, getSlate(row), now)) { save(row, room); changed.push(room.id); }
      }
      return changed;
    });
  }
  function updateScores({ roomId, pointsByPlayerId, playerStatsById, final, voided, hydrateStatsOnly = false }) {
    return transaction(() => {
      const row = findRoom(roomId);
      const room = fromRow(row);
      if (room.closed || room.void) return;
      removeNonparticipants(room, clock());
      if (voidInsufficientParticipation(room, clock())) { save(row, room); return; }
      if (room.finished || hydrateStatsOnly) {
        if (insufficientParticipationAt(room, clock()) !== null) return;
        if (!room.finished || !final || voided || room.scoringDetails) return;
        // Backfill presentation evidence only when every signed total still agrees.
        const details = validatedScoringDetails(room, getSlate(row), playerStatsById, pointsByPlayerId, true);
        if (details) { room.scoringDetails = details; save(row, room); }
        return;
      }
      if (phase(room, clock()) !== "locked") return;
      const details = voided && final ? null : validatedScoringDetails(room, getSlate(row), playerStatsById, pointsByPlayerId, final === true);
      scoreRoom(room, pointsByPlayerId, final === true, voided === true, clock());
      if (room.finished) Object.assign(room, winnerComments().assign(room));
      if (details) room.scoringDetails = details;
      save(row, room);
    });
  }
  function listWaitingDates() {
    return db.prepare(`SELECT DISTINCT date FROM rooms WHERE closed=0 AND ended=0 AND first_game_at>?
      AND json_extract(info,'$.mode') IS NOT 'practice' AND json_extract(info,'$.slateSelectionVersion') IS NULL
      AND json_array_length(play,'$.lots')=0`).all(clock()).map((row) => row.date);
  }
  function listWaitingRoomSlates() {
    return db.prepare(`SELECT * FROM rooms WHERE closed=0 AND ended=0 AND first_game_at>?
      AND json_extract(info,'$.slateSelectionVersion')=? AND json_array_length(play,'$.lots')=0`)
      .all(clock(), SLATE_SELECTION_VERSION).map(row => ({ id: row.id, date: row.date, slate: getSlate(row) }));
  }
  function refreshRoomSlate(roomId, slate) {
    return transaction(() => {
      const row = findRoom(roomId), room = fromRow(row), prior = getSlate(row);
      if (room.closed || room.finished || room.void || clock() >= auctionEnd(room) || room.lots.length ||
          room.slateSelectionVersion !== SLATE_SELECTION_VERSION) return;
      if (!slate) { room.void = true; room.voidAt = clock(); }
      else {
        if (slate.selectionVersion !== SLATE_SELECTION_VERSION || slate.date !== room.date ||
            slate.eligibleAfterMs !== prior.eligibleAfterMs ||
            JSON.stringify(slate.selectedGameIds) !== JSON.stringify(prior.selectedGameIds) ||
            slate.games.some(game => !prior.selectedGameIds.includes(game.id) || prior.disqualifiedGameIds.includes(game.id))) {
          throw new TypeError("A refreshed Daily slate must preserve the room's selected games.");
        }
        db.prepare("UPDATE rooms SET slate_id=? WHERE id=?").run(persistSlate(slate), room.id);
        room.firstGameAt = slate.firstGameAt;
      }
      save(row, room);
    });
  }
  function listBiddingDates() {
    return db.prepare(`SELECT DISTINCT date FROM rooms WHERE closed=0 AND ended=0 AND first_game_at>?
      AND json_extract(info,'$.mode') IS NOT 'practice' AND json_array_length(play,'$.lots')>0`).all(clock()).map((row) => row.date);
  }
  function revisedTime(date, schedule) {
    if (schedule === null) return null;
    if (schedule?.date !== date || !Number.isSafeInteger(schedule.firstGameAt)) throw new TypeError("Invalid revised Hundo Daily schedule.");
    return schedule.firstGameAt;
  }
  function applyRevisedTime(roomId, firstGameAt) {
    transaction(() => {
      const row = findRoom(roomId);
      const now = clock();
      // Recheck under the write lock. A schedule update cannot reopen a locked room.
      if (row.closed || row.ended || now >= row.first_game_at) return;
      const room = fromRow(row);
      if (firstGameAt === room.firstGameAt) return;
      if (room.mode === "practice" || ["locked", "void"].includes(phase(room, now))) return;
      if (firstGameAt === null) {
        room.void = true;
        room.voidAt = now;
      } else {
        room.firstGameAt = firstGameAt;
        if (room.scheduledStartsAt !== undefined) room.scheduledStartsAt = Math.min(room.scheduledStartsAt, firstGameAt - auctionRules(room).minutes * MINUTE);
        for (const lot of room.lots) {
          if (lot.endsAt > now) lot.endsAt = Math.min(lot.endsAt, auctionEnd(room));
        }
      }
      save(row, room);
    });
  }
  function syncBiddingSchedule(date, schedule) {
    revisedTime(date, schedule);
    const rows = db.prepare(`SELECT id FROM rooms WHERE date=? AND closed=0 AND ended=0 AND first_game_at>?
      AND json_extract(info,'$.mode') IS NOT 'practice'
      AND json_array_length(play,'$.lots')>0`).all(date, clock());
    for (const row of rows) syncRoomSchedule(row.id, schedule);
  }
  function syncFrozenSchedule(roomId, schedule) {
    return transaction(() => {
      const row = findRoom(roomId), room = fromRow(row), slate = getSlate(row), now = clock();
      if (room.closed || room.finished || room.void || ["locked", "void"].includes(phase(room, now))) return;
      const current = new Map((schedule?.games || []).map(game => [game.id, game]));
      const disqualified = new Set(slate.disqualifiedGameIds || []);
      for (const id of slate.selectedGameIds) {
        const game = current.get(id);
        if (!game || game.excluded || !Number.isSafeInteger(game.startsAtMs) || game.startsAtMs < slate.eligibleAfterMs ||
            !["FUT", "PRE"].includes(game.gameState)) disqualified.add(id);
      }
      const games = slate.games.map(game => ({ ...(current.get(game.id) || game), excluded: disqualified.has(game.id) }));
      const available = games.filter(game => !game.excluded);
      const players = slate.players.map(player => ({ ...player,
        ineligible: !available.some(game => player.gameIds?.includes(game.id)) }));
      const revised = { ...slate, games, players, disqualifiedGameIds: [...disqualified].sort() };
      db.prepare("UPDATE rooms SET slate_id=? WHERE id=?").run(persistSlate(revised), room.id);
      if (available.length) room.firstGameAt = Math.min(...available.map(game => game.startsAtMs));
      else { room.void = true; room.voidAt = now; }
      save(row, room);
    });
  }
  function syncRoomSchedule(roomId, schedule) {
    const row = db.prepare(`SELECT date,first_game_at,closed,ended,json_extract(info,'$.mode') AS mode,
      json_extract(info,'$.firstGameAt') AS official_first_game_at,
      json_extract(info,'$.slateSelectionVersion') AS selection_version FROM rooms WHERE id=?`).get(roomId);
    if (!row) reject(404, "DAILY_ROOM_NOT_FOUND", "This room could not be found.");
    if (row.mode === "practice") return;
    if (row.selection_version === SLATE_SELECTION_VERSION) {
      revisedTime(row.date, schedule);
      return syncFrozenSchedule(roomId, schedule);
    }
    const firstGameAt = revisedTime(row.date, schedule);
    if (!row.closed && !row.ended && row.first_game_at > clock() && firstGameAt !== row.official_first_game_at) {
      applyRevisedTime(roomId, firstGameAt);
    }
  }
  function changeWaiting(date, slate) {
    return transaction(() => {
      const rows = db.prepare(`SELECT * FROM rooms WHERE closed=0 AND ended=0 AND date=?
        AND first_game_at>? AND json_extract(info,'$.mode') IS NOT 'practice'
        AND json_extract(info,'$.slateSelectionVersion') IS NULL
        AND json_array_length(play,'$.lots')=0`).all(date, clock());
      if (!rows.length) return;
      const slateId = slate ? persistSlate(slate) : null;
      for (const row of rows) {
        const room = fromRow(row);
        if (slateId && row.slate_id === slateId) continue;
        if (slateId) {
          db.prepare("UPDATE rooms SET slate_id=? WHERE id=?").run(slateId, room.id);
          room.firstGameAt = slate.firstGameAt;
          if (room.scheduledStartsAt !== undefined) room.scheduledStartsAt = Math.min(room.scheduledStartsAt, slate.firstGameAt - auctionRules(room).minutes * MINUTE);
        } else room.void = true;
        save(row, room);
      }
    });
  }

  return {
    ...dailyGuestStore({ db, transaction, clock }),
    getLeaderboard, listHistory, getHistoryRoom, listRecentWinners, creationDefaults, settleUncontestedRooms,
    captureAnalyticsStarts, voidInsufficientParticipationRooms, getNotificationSettings, updateNotificationSettings, isPushNotificationEnabled, listDuePushNotifications, markPushNotificationSent, pushTargetDelivered, markPushTargetDelivered,
    listRooms: ({ actor } = {}) => {
      const comments = winnerComments();
      const rooms = visibleRows.all().map(row => projectAuctionParticipants(fromRow(row), clock())), names = namesFor(rooms);
      return rooms.map(room => ({ ...summary(comments.project(room), actor, clock()),
        members: room.members.map(({ id, name }) => ({ id, name: names.get(id) || name })) }));
    },
    getRoom, readRoomForDisplay, getRoomDate, replayCreate, createRoom, joinRoom, bid, closeRoom, listScoringRooms, listStatsHydrationRooms, updateScores,
    getProfile, updateProfile, getChat, postChat, reactToChat, canReadChat, listDueNotifications, markNotificationSent,
    listReminders: ({ actor }) => actor?.id ? reminders(actor.id, false) : [],
    listDueReminders: () => reminders(null, true), markReminderSent,
    listWaitingDates, listWaitingRoomSlates, refreshRoomSlate, listBiddingDates, syncRoomSchedule, syncBiddingSchedule, refreshWaitingSlate: (slate) => changeWaiting(slate.date, slate),
    voidWaitingDate: (date) => changeWaiting(date, null), close: () => { if (db.isOpen) db.close(); },
  };
}

module.exports = { createDailyStore };
