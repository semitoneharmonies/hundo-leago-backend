"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyGameDisplay } = require("../../src/daily/createDailyGameDisplay");
const { createDailyService } = require("../../src/daily/createDailyService");
const { completedGameEntry } = require("../../src/domain/statistics/completedGameCachePolicy");
const { DEFAULT_DAILY_PREFERENCES } = require("../../src/daily/dailyNotifications");

const puck = Date.parse("2026-12-02T02:00:00Z"), minute = 60000;
const game = { id: "2026020400", season: "20262027", gameType: 2, startsAtMs: puck,
  homeTeam: "VAN", awayTeam: "SEA", homeTeamId: "23", awayTeamId: "55", gameState: "FUT" };
const entry = () => completedGameEntry({ game, season: game.season, expanded: true, checkedAtMs: puck + 3 * 60 * minute,
  data: { rows: [{ gameId: game.id, playerId: "1" }], categories: [[game.id + ":1", { shotsOnGoal: 1 }]] } });
const host = { id: "host", name: "Old Host" }, guest = { id: "guest", name: "Guest" };
const slate = { date: "2026-12-01", firstGameAt: puck, games: [game], players: [
  { id: "1", name: "One", position: "F", team: "VAN", opponent: "SEA" },
  { id: "2", name: "Two", position: "D", team: "SEA", opponent: "VAN" },
] };

test("game display preserves NHL states and only verified complete expanded cache entries prove collection", () => {
  const states = ["FUT", "PRE", "LIVE", "CRIT", "FINAL", "OFF"];
  const noCache = createDailyGameDisplay({ clock: () => puck + 4 * 60 * minute });
  for (const gameState of states) {
    assert.deepEqual(noCache.project([{ ...game, gameState }]).map(row => [row.gameState, row.statsCollected]), [[gameState, false]]);
  }
  let reads = 0;
  const cached = entry(), before = structuredClone(cached);
  const display = createDailyGameDisplay({ clock: () => puck + 4 * 60 * minute, completedGameCache: {
    read(input) { reads++; assert.deepEqual(input, { season: game.season, expanded: true }); return new Map([[game.id, cached]]); },
    save() { assert.fail("game display must never write to the cache"); },
  } });
  assert.deepEqual(display.project([game, { ...game, id: "2026020401" }]).map(row => [row.gameState, row.statsCollected]), [["OFF", true], ["FUT", false]]);
  assert.equal(reads, 1, "each season is read once for a display batch");
  assert.deepEqual(cached, before);
  assert.equal(display.project([game], [{ ...game, startsAtMs: puck + minute }])[0].statsCollected, false);
  assert.equal(display.project([game], [{ ...game, homeTeamId: "99" }])[0].statsCollected, false);
  assert.equal(display.project([game], [])[0].statsCollected, false);
  assert.deepEqual(display.project([{ ...game, excluded: true }]).map(row => [row.gameState, row.statsCollected]), [[null, false]],
    "display preserves an existing legacy game slot without marking an excluded game collected");
});

test("Daily collection evidence requires exact identity and safe capture time before bypassing the main cache", () => {
  const now = puck + 4 * 60 * minute, proof = { ...game, checkedAtMs: puck + 3 * 60 * minute };
  let mainReads = 0;
  const display = createDailyGameDisplay({ clock: () => now, readCollectedGame: () => proof,
    completedGameCache: { readGame() { mainReads++; return null; } } });
  assert.deepEqual(display.project([game]).map(row => [row.gameState, row.statsCollected]), [["OFF", true]]);
  assert.equal(mainReads, 0, "Daily proof avoids a database read");
  const invalid = [null, { collectedGameIds: [game.id] },
    ...["id", "season", "gameType", "startsAtMs", "homeTeamId", "awayTeamId", "homeTeam", "awayTeam"].map(field => ({ ...proof, [field]: null })),
    ...[null, NaN, puck - 1, now + 1, "1"].map(checkedAtMs => ({ ...proof, checkedAtMs }))];
  for (const value of invalid) {
    const fallback = createDailyGameDisplay({ clock: () => now, readCollectedGame: () => value });
    assert.equal(fallback.project([game])[0].statsCollected, false);
  }
  const fallback = createDailyGameDisplay({ clock: () => now,
    readCollectedGame() { throw Error("unavailable"); }, completedGameCache: { readGame: () => entry() } });
  assert.equal(fallback.project([game])[0].statsCollected, true, "a cold or failed Daily proof read retains the verified cache fallback");
});

test("game display reads only requested games when narrow cache access is available", () => {
  const reads = [], proof = entry();
  const display = createDailyGameDisplay({ clock: () => puck + 4 * 60 * minute, completedGameCache: {
    readGame(input) { reads.push(input); return input.gameId === game.id ? proof : null; },
    read() { assert.fail("room polling must not read the entire season cache"); },
    save() { assert.fail("game display must never write to the cache"); },
  } });
  const missing = { ...game, id: "2026020401" };
  assert.deepEqual(display.project([game, game, missing, missing]).map(row => row.statsCollected), [true, true, false, false]);
  assert.deepEqual(reads, [game, missing].map(row => ({ season: row.season, expanded: true, gameId: row.id })));
});

test("incomplete, altered, future and failed completed-cache evidence cannot turn a game green", () => {
  const invalid = [null,
    { ...entry(), expanded: false }, { ...entry(), season: "20252026" }, { ...entry(), sha256: "bad" },
    { ...entry(), checkedAtMs: puck - 1 }, { ...entry(), checkedAtMs: puck + 8 * 60 * minute },
    { ...entry(), data: { rows: [], categories: [] } },
    { collectedGameIds: [game.id], statsStatus: "collected" },
  ];
  for (const cached of invalid) {
    const display = createDailyGameDisplay({ clock: () => puck + 4 * 60 * minute,
      completedGameCache: { read: () => new Map([[game.id, cached]]) } });
    assert.equal(display.project([{ ...game, gameState: "FINAL" }])[0].statsCollected, false);
  }
  const unavailable = createDailyGameDisplay({ clock: () => puck + 4 * 60 * minute,
    completedGameCache: { read() { throw Error("unavailable"); } } });
  assert.equal(unavailable.project([{ ...game, gameState: "FINAL" }])[0].statsCollected, false);
});

test("lobby and room game details expose current members and verified stats without scoring fetches or stored writes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-lobby-details-")), filename = path.join(dir, "daily.sqlite");
  let now = puck - 30 * minute - 1, scoreCalls = 0, scheduleCalls = 0;
  let schedule = structuredClone(slate), proof = null, username = "Current Host";
  const daily = createDailyService({ filename, clock: () => now,
    usernames: ids => new Map(ids.filter(id => id === host.id).map(id => [id, username])),
    completedGameCache: { read: () => new Map(proof ? [[game.id, proof]] : []) },
    feed: {
      async getSchedule(date) { scheduleCalls++; return date === slate.date ? structuredClone(schedule) : null; },
      readSchedule: date => date === slate.date ? structuredClone(schedule) : null,
      getSlate: async () => structuredClone(slate),
      async getScores() { scoreCalls++; throw Error("GET must not fetch scores"); },
    },
  });
  let observer;
  t.after(() => { daily.close(); observer?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const room = (await daily.create({ actor: host, input: { name: "Details", capacity: 2, slateDate: slate.date } })).room;
  daily.join({ actor: guest, roomId: room.id });
  now++;
  for (const [actor, playerId] of [[host, "1"], [guest, "2"]]) await daily.bid({ actor, roomId: room.id, input: { playerId, amount: 5 } });
  now = puck + minute;
  schedule.games[0].gameState = "LIVE";
  observer = new DatabaseSync(filename);
  const before = observer.prepare("SELECT * FROM rooms").all(), slatesBefore = observer.prepare("SELECT * FROM slates").all();
  const version = observer.prepare("PRAGMA data_version").get().data_version;
  const lobby = await daily.lobby({ actor: host });
  assert.deepEqual(lobby.rooms[0].members, [{ id: host.id, name: username }, guest]);
  assert.deepEqual(lobby.slateOptions[0].games.map(row => [row.gameState, row.statsCollected]), [["LIVE", false]]);
  assert.deepEqual(lobby.roomSchedules, []);
  const callsBeforeRoom = scheduleCalls;
  assert.equal(daily.room({ actor: host, roomId: room.id }).room.games[0].gameState, "LIVE");
  assert.equal(scheduleCalls, callsBeforeRoom, "room GET uses cached schedule without fetching it");
  schedule.games[0].gameState = "FINAL";
  assert.equal(daily.room({ actor: host, roomId: room.id }).room.games[0].statsCollected, false);
  now = puck + 24 * 60 * minute;
  proof = entry();
  username = "Renamed Host";
  const tomorrow = await daily.lobby({ actor: host });
  assert.equal(tomorrow.slateOptions.length, 8);
  assert.equal(tomorrow.slateOptions[0].date, "2026-12-02");
  assert.deepEqual(tomorrow.roomSchedules.map(row => row.date), [slate.date]);
  assert.equal(tomorrow.roomSchedules[0].games[0].statsCollected, true);
  assert.equal(tomorrow.roomSchedules[0].games[0].gameState, "FINAL");
  assert.equal(tomorrow.rooms[0].members[0].name, username);
  assert.equal(daily.room({ actor: host, roomId: room.id }).room.games[0].statsCollected, true);
  assert.equal(scoreCalls, 0);
  assert.deepEqual(observer.prepare("SELECT * FROM rooms").all(), before);
  assert.deepEqual(observer.prepare("SELECT * FROM slates").all(), slatesBefore);
  assert.equal(observer.prepare("PRAGMA data_version").get().data_version, version);
});

test("notification configured is false without storage and true for an explicit saved opt-out", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-notification-configured-")), filename = path.join(dir, "daily.sqlite");
  const daily = createDailyService({ filename, feed: {}, clock: () => puck });
  t.after(() => { daily.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(daily.notificationSettings({ actor: host }), { preferences: DEFAULT_DAILY_PREFERENCES, configured: false });
  assert.equal(fs.existsSync(filename), false);
  assert.equal(daily.updateNotificationSettings({ actor: host, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: false } } }).configured, true);
  assert.equal(daily.notificationSettings({ actor: host }).configured, true);
  assert.equal(daily.notificationSettings({ actor: host }).preferences.enabled, false);
  assert.equal(daily.notificationSettings({ actor: guest }).configured, false);
});
