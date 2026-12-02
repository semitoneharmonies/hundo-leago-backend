"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyService } = require("../../src/daily/createDailyService");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { auctionStartOptions, parseAuctionStart, eligibleGames, SLATE_SELECTION_VERSION } = require("../../src/daily/dailySchedule");
const { capBonusBasisPoints, dailyTeamScore, CAP_SAVINGS_VERSION } = require("../../src/daily/dailyTeamScore");

const minute = 60_000, date = "2026-11-30", noon = Date.parse("2026-11-30T19:00:00Z");
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" };
const game = (id, at, state = "FUT") => ({ id, startsAtMs: at, gameState: state, homeTeam: "VAN", awayTeam: "SEA" });
const player = (id, gameId) => ({ id, name: "Skater " + id, position: "F", team: "VAN", opponent: "SEA", gameIds: [gameId] });
function fixture(t, { filename = ":memory:" } = {}) {
  let now = noon, failFeed = false;
  const schedules = new Map([[date, { date, firstGameAt: noon - minute,
    games: [game("1", noon - minute, "LIVE"), game("2", noon + 60 * minute), game("3", noon + 180 * minute), game("4", noon + 240 * minute, "LIVE")] }]]);
  const rosterPlayers = new Map([["1", [player("11", "1")]], ["2", [player("21", "2")]], ["3", [player("31", "3")]], ["4", [player("41", "4")]]]);
  const requests = [];
  const feed = {
    async getSchedule(day) { if (failFeed) throw Error("NHL unavailable"); return structuredClone(schedules.get(day) || null); },
    async getSlate(day, options) {
      requests.push({ day, options });
      const scheduled = await this.getSchedule(day);
      if (!scheduled) return null;
      const games = options ? eligibleGames(scheduled, options.eligibleAfterMs, now).filter(g =>
        (!options.gameIds || options.gameIds.includes(g.id)) && !options.disqualifiedGameIds?.includes(g.id)) : scheduled.games;
      if (!games.length) return null;
      return { date: day, firstGameAt: games[0].startsAtMs, games,
        players: games.flatMap(g => structuredClone(rosterPlayers.get(g.id) || [])),
        ...(options ? { selectionVersion: SLATE_SELECTION_VERSION, eligibleAfterMs: options.eligibleAfterMs,
          selectedGameIds: options.gameIds || games.map(g => g.id),
          disqualifiedGameIds: options.gameIds?.filter(id => !games.some(g => g.id === id)) || [] } : {}) };
    },
    async getScores() { return { final: false, pointsByPlayerId: {} }; },
  };
  const daily = createDailyService({ filename, clock: () => now, feed });
  t.after(() => daily.close());
  return { daily, schedules, rosterPlayers, requests, feed, now: () => now,
    setNow: value => { now = value; }, fail: () => { failFeed = true; },
    create: (input = {}, requestId) => daily.create({ actor: host, requestId, input: { name: "Late room", capacity: 8,
      slateDate: date, auctionStartsAt: new Date(noon + 30 * minute).toISOString(), ...input } }) };
}

test("all eight Pacific dates remain visible, and Rapid keeps a day open after the standard window", async t => {
  const f = fixture(t);
  f.schedules.set(date, { date, firstGameAt: noon + 20 * minute, games: [game("2", noon + 20 * minute)] });
  const last = "2026-12-07";
  f.schedules.set(last, { date: last, firstGameAt: noon + 7 * 86400000, games: [game("2", noon + 7 * 86400000)] });
  const lobby = await f.daily.lobby({ actor: host });
  assert.equal(lobby.slateOptions.length, 8);
  assert.equal(lobby.slateOptions.at(-1).date, last);
  assert.equal(lobby.slateOptions.at(-1).day, "future");
  assert.equal(lobby.slateOptions[0].status, "open");
  assert.deepEqual(lobby.slateOptions[0].auctionStartOptions, []);
  assert.deepEqual(lobby.slateOptions[0].rapidAuctionStartOptions, [noon + 5 * minute, noon + 10 * minute].map(at => new Date(at).toISOString()));
  assert.equal(lobby.slateOptions[0].games[0].gameState, "FUT");
  const result = await f.create({ slateDate: last, auctionStartsAt: new Date(noon + 6 * 86400000).toISOString() });
  assert.equal(result.room.date, last);
  for (const slateDate of ["2026-11-29", "2026-12-08", "2026-12-99"]) {
    await assert.rejects(f.create({ slateDate }), { code: "DAILY_SLATE_CHANGED" });
  }
});

test("late creation freezes only eligible future games, including a start exactly at auction close", async t => {
  const f = fixture(t);
  const { room } = await f.create();
  f.daily.join({ actor: guest, roomId: room.id });
  assert.equal(room.firstGameAt, new Date(noon + 60 * minute).toISOString());
  assert.equal(room.auctionEndsAt, room.firstGameAt);
  assert.deepEqual(room.games.map(g => g.id), ["2", "3"]);
  assert.deepEqual(room.availablePlayers.map(p => p.id), ["21", "31"]);
  assert.equal(room.auctionFormat, "standard");
  assert.equal(room.auctionDurationMinutes, 30);
  assert.equal(room.playerAuctionSeconds, 120);
  assert.equal(room.capBonusRatePercent, 0.25);
  assert.equal(f.requests[0].options.eligibleAfterMs, noon + 60 * minute);
  f.setNow(noon + 30 * minute);
  await assert.rejects(f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "11", amount: 1 } }), { code: "DAILY_INELIGIBLE_PLAYER" });
  await assert.rejects(f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "41", amount: 1 } }), { code: "DAILY_INELIGIBLE_PLAYER" });
});

test("Rapid uses five-minute starts, sixty-second lots, correct reminders and a fixed ten-minute close", async t => {
  const f = fixture(t);
  const guest = { id: "guest", name: "Guest" };
  const start = noon + 5 * minute;
  const { room } = await f.create({ auctionFormat: "rapid", auctionStartsAt: new Date(start).toISOString() });
  assert.equal(room.auctionDurationMinutes, 10);
  assert.equal(room.playerAuctionSeconds, 60);
  assert.equal(room.rules.lotSeconds, 60);
  assert.equal(room.auctionEndsAt, new Date(start + 10 * minute).toISOString());
  assert.equal(f.daily.reminders({ actor: host }).reminders[0].auctionStartsAt, room.auctionStartsAt);
  f.daily.join({ actor: guest, roomId: room.id });
  f.setNow(start);
  const bid = await f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "21", amount: 1 } });
  assert.equal(bid.room.auctions[0].endsAt, new Date(start + minute).toISOString());
  f.setNow(start + 9 * minute + 59_000);
  const last = await f.daily.bid({ actor: guest, roomId: room.id, input: { playerId: "31", amount: 20 } });
  assert.equal(last.room.auctions[0].endsAt, room.auctionEndsAt);
  f.setNow(start + 10 * minute);
  assert.equal(f.daily.room({ actor: host, roomId: room.id }).room.phase, "locked");
  assert.equal(parseAuctionStart(new Date(start).toISOString(), "rapid"), start);
  assert.throws(() => parseAuctionStart(new Date(start).toISOString()), { code: "DAILY_START_INVALID" });
});

test("each cap rate is exact, keeps legacy defaults, and rejects invalid values before feed or storage", async () => {
  for (let units = 0; units <= 50; units += 5) {
    assert.equal(capBonusBasisPoints(units / 100), units);
    const score = dailyTeamScore({ scoringVersion: CAP_SAVINGS_VERSION, capBonusBasisPoints: units }, 3000, 63);
    assert.equal(score.capBonusPercent, 37 * units / 100);
    assert.equal(score.capBonusPoints, Math.floor((3000 * 37 * units + 5000) / 10000) / 100);
  }
  assert.equal(capBonusBasisPoints(undefined, false), 0);
  assert.equal(capBonusBasisPoints(undefined, true), 25);
  let reads = 0;
  const service = createDailyService({ filename: ":memory:", feed: { getSchedule() { reads++; }, getSlate() { reads++; } },
    openStore() { throw Error("must not open"); } });
  for (const capBonusRatePercent of [null, "0.25", -0.05, 0.01, 0.55, NaN, Infinity]) {
    await assert.rejects(service.create({ actor: host, input: { name: "Bad", capacity: 2, capBonusRatePercent } }), { code: "DAILY_CAP_BONUS_INVALID" });
  }
  for (const auctionFormat of ["fast", "", null, {}, ["rapid"], 10]) {
    await assert.rejects(service.create({ actor: host, input: { name: "Bad", capacity: 2, auctionFormat } }), { code: "DAILY_FORMAT_INVALID" });
  }
  assert.equal(reads, 0);
  service.close();
});

test("pre-bid refresh updates chosen rosters without adding a new game or changing the original auction close", async t => {
  const f = fixture(t);
  const { room } = await f.create();
  f.daily.join({ actor: guest, roomId: room.id });
  f.rosterPlayers.set("2", [player("22", "2")]);
  f.schedules.get(date).games.push(game("5", noon + 120 * minute));
  f.rosterPlayers.set("5", [player("51", "5")]);
  await f.daily.runMaintenance();
  const updated = f.daily.room({ actor: host, roomId: room.id }).room;
  assert.deepEqual(updated.availablePlayers.map(p => p.id), ["22", "31"]);
  assert.deepEqual(updated.games.map(g => g.id), ["2", "3"]);
  assert.equal(updated.auctionEndsAt, room.auctionEndsAt);
  assert.deepEqual(f.requests.at(-1).options.gameIds, ["2", "3"]);
  f.setNow(noon + 30 * minute);
  await f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "22", amount: 1 } });
  f.rosterPlayers.set("2", [player("23", "2")]);
  f.setNow(noon + 33 * minute);
  await f.daily.runMaintenance();
  const signed = f.daily.room({ actor: host, roomId: room.id }).room;
  assert.equal(signed.members[0].roster[0].id, "22");
  assert.ok(!signed.availablePlayers.some(p => p.id === "23"));
});

test("rescheduled early or newly-live selected games become ineligible while existing bids and other games survive", async t => {
  const f = fixture(t);
  const { room } = await f.create();
  f.daily.join({ actor: guest, roomId: room.id });
  f.setNow(noon + 30 * minute);
  await f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "21", amount: 1 } });
  f.schedules.get(date).games.find(g => g.id === "2").startsAtMs = noon + 45 * minute;
  f.setNow(noon + 33 * minute);
  await f.daily.runMaintenance();
  const view = f.daily.room({ actor: host, roomId: room.id }).room;
  assert.equal(view.members[0].roster[0].id, "21");
  assert.equal(view.members[0].roster[0].price, 1);
  assert.equal(view.auctionEndsAt, room.auctionEndsAt);
  assert.equal(view.phase, "auction");
  f.schedules.get(date).games.find(g => g.id === "3").gameState = "LIVE";
  await assert.rejects(f.daily.bid({ actor: host, roomId: room.id, input: { playerId: "31", amount: 4 } }), { code: "DAILY_AUCTION_INACTIVE" });
  const closed = f.daily.room({ actor: host, roomId: room.id }).room;
  assert.equal(closed.phase, "void");
  assert.deepEqual(closed.winners, []);
});

test("new settings and fixed slates survive restart; retries and GETs preserve rows and reject changed settings", async t => {
  const directory = fs.mkdtempSync(path.join(process.env.TEMP, "daily-options-"));
  const filename = path.join(directory, "daily.sqlite");
  const f = fixture(t, { filename });
  const options = { auctionFormat: "rapid", capBonusRatePercent: 0.4 };
  const { room } = await f.create(options, "request");
  f.daily.close();
  const store = createDailyStore({ filename, clock: f.now, existingOnly: true });
  t.after(() => store.close());
  const inspection = new DatabaseSync(filename, { readOnly: true });
  t.after(() => inspection.close());
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const before = inspection.prepare("SELECT * FROM rooms").all();
  const request = { actor: host, name: "Late room", capacity: 8, requestId: "request", slateDate: date,
    scheduledStartsAt: noon + 30 * minute, ...options };
  assert.equal(store.replayCreate(request).id, room.id);
  assert.equal(store.getRoom({ actor: host, roomId: room.id }).capBonusRatePercent, 0.4);
  for (const change of [{ auctionFormat: "standard" }, { capBonusRatePercent: 0.35 }, { capBonusRatePercent: undefined }, { capSavingsBonus: false, capBonusRatePercent: 0 }]) {
    assert.throws(() => store.replayCreate({ ...request, ...change }), { code: "DAILY_CREATE_CONFLICT" });
  }
  store.listRooms({ actor: host }); store.listWaitingRoomSlates(); store.listReminders({ actor: host });
  assert.deepEqual(inspection.prepare("SELECT * FROM rooms").all(), before);
});

test("practice retains the full original day and starts immediately, with Rapid only when selected", async t => {
  const f = fixture(t);
  const { room } = await f.create({ mode: "practice", auctionStartsAt: undefined, auctionFormat: "rapid", capBonusRatePercent: 0 });
  assert.deepEqual(room.games.map(g => g.id), ["1", "2", "3", "4"]);
  assert.equal(room.auctionStartsAt, new Date(noon).toISOString());
  assert.equal(room.auctionEndsAt, new Date(noon + 10 * minute).toISOString());
  assert.equal(room.capBonusRatePercent, 0);
  assert.deepEqual(f.requests[0].options, undefined);
});

test("future LIVE/FINAL games cannot extend either format's available start window", () => {
  const schedule = { games: [game("1", noon + 20 * minute), game("2", noon + 300 * minute, "LIVE"), game("3", noon + 400 * minute, "FINAL")] };
  assert.deepEqual(auctionStartOptions(date, schedule, noon), []);
  assert.equal(auctionStartOptions(date, schedule, noon, "rapid").at(-1), new Date(noon + 10 * minute).toISOString());
});

test("compact lobby start ranges reproduce legacy arrays exactly without mutating saved rooms or slates", async t => {
  const directory = fs.mkdtempSync(path.join(process.env.TEMP, "daily-compact-starts-"));
  const filename = path.join(directory, "daily.sqlite");
  const f = fixture(t, { filename });
  await f.create();
  const inspection = new DatabaseSync(filename, { readOnly: true });
  t.after(() => inspection.close());
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stored = () => [inspection.prepare("SELECT * FROM rooms ORDER BY id").all(), inspection.prepare("SELECT * FROM slates ORDER BY id").all()];
  const before = stored(), full = await f.daily.lobby({ actor: host });
  const compact = await f.daily.lobby({ actor: host, query: { compactStarts: "1" } });
  const expand = range => {
    if (!range) return [];
    const values = [];
    for (let at = Date.parse(range.first); at <= Date.parse(range.last); at += range.stepMinutes * minute) values.push(new Date(at).toISOString());
    return values;
  };
  for (let index = 0; index < full.slateOptions.length; index++) {
    const expected = full.slateOptions[index], actual = compact.slateOptions[index];
    assert.equal(Object.hasOwn(actual, "auctionStartOptions"), false);
    assert.equal(Object.hasOwn(actual, "rapidAuctionStartOptions"), false);
    const { auctionStartRange, rapidAuctionStartRange, ...rest } = actual;
    assert.deepEqual({ ...rest, auctionStartOptions: expand(auctionStartRange), rapidAuctionStartOptions: expand(rapidAuctionStartRange) }, expected);
  }
  assert.equal(compact.slateOptions[1].auctionStartRange, null);
  assert.equal(compact.slateOptions[1].rapidAuctionStartRange, null);
  assert.deepEqual(compact.slate, full.slate);
  assert.deepEqual(await f.daily.lobby({ actor: host }), full);
  assert.deepEqual(stored(), before);
});
