"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { leaderboard, validateLeaderboardQuery, validateHistoryQuery } = require("../../src/daily/dailyHistory");

const minute = 60_000, start = Date.parse("2026-11-29T20:30:00Z");
const host = { id: "host", name: "Old Host" }, guest = { id: "guest", name: "Guest" };
const watcher = { id: "watcher", name: "Watcher" }, admin = { id: "admin", name: "Admin", isAdmin: true };
const slate = { date: "2026-11-29", firstGameAt: start + 30 * minute,
  games: [{ id: "game", awayTeam: "VAN", homeTeam: "SEA", startsAtMs: start + 30 * minute }],
  players: [{ id: "1", name: "Forward", position: "F", team: "VAN", opponent: "SEA" },
    { id: "2", name: "Defender", position: "D", team: "SEA", opponent: "VAN" }] };

function fixture(t, disk = false) {
  const directory = disk ? fs.mkdtempSync(path.join(__dirname, ".daily-history-")) : null;
  const filename = directory ? path.join(directory, "daily.sqlite") : ":memory:";
  let now = start - 60 * minute;
  const names = new Map([[host.id, "Current Host"]]);
  const store = createDailyStore({ filename, clock: () => now, usernames: () => names });
  const create = (name, extra = {}) => {
    const room = store.createRoom({ actor: host, name, capacity: 2, slate, scheduledStartsAt: start, requestId: name, ...extra });
    store.joinRoom({ actor: guest, roomId: room.id });
    return room.id;
  };
  const first = create("Bonus final"), second = create("Tied final", { capSavingsBonus: false });
  const voided = create("Voided"), unfinished = create("Unfinished"), closed = create("Cancelled");
  store.closeRoom({ actor: admin, roomId: closed });
  now = start;
  for (const [roomId, hostSalary, guestSalary] of [[first, 30, 20], [second, 10, 30]]) {
    store.bid({ actor: host, roomId, playerId: "1", amount: hostSalary });
    store.bid({ actor: guest, roomId, playerId: "2", amount: guestSalary });
  }
  now = start + 30 * minute;
  store.updateScores({ roomId: first, final: true, pointsByPlayerId: { "1": 100, "2": 200 } });
  store.updateScores({ roomId: voided, final: true, voided: true });
  now += minute;
  store.updateScores({ roomId: second, final: true, pointsByPlayerId: { "1": 100, "2": 100 } });
  store.closeRoom({ actor: host, roomId: first });
  const practice = create("Practice final", { mode: "practice", scheduledStartsAt: undefined });
  store.bid({ actor: host, roomId: practice, playerId: "1", amount: 50 });
  store.bid({ actor: guest, roomId: practice, playerId: "2", amount: 1 });
  now += 30 * minute;
  store.updateScores({ roomId: practice, final: true, pointsByPlayerId: { "1": 100, "2": 0 } });
  t.after(() => { store.close(); if (directory) fs.rmSync(directory, { recursive: true, force: true }); });
  return { store, filename, names, now: () => now, first, second, practice, voided, unfinished, closed };
}

test("leaderboard counts completed scheduled participation, shared wins and signed salaries using current names", t => {
  const f = fixture(t);
  assert.deepEqual(f.store.getLeaderboard({ actor: watcher }), { entries: [
    { userId: guest.id, username: "Guest", wins: 2, participations: 2, winPercentage: 100, averageTeamSalary: 25 },
    { userId: host.id, username: "Current Host", wins: 1, participations: 2, winPercentage: 50, averageTeamSalary: 20 },
  ], totalParticipants: 2, sort: "wins", direction: "desc" });
  f.names.set(guest.id, "Renamed Guest");
  assert.equal(f.store.getLeaderboard({ actor: watcher }).entries[0].username, "Renamed Guest");
  assert.equal(f.store.getLeaderboard({ actor: watcher, query: { sort: "wins", direction: "asc" } }).entries[0].userId, host.id);
});

test("every requested leaderboard sort applies before the top-ten limit with deterministic ties", () => {
  const members = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: "User " + String(i).padStart(2, "0") }));
  const rooms = members.slice(1).map((member, index) => ({ members: [members[0], member],
    winners: [index % 2 === 0 ? member : members[0]],
    lots: [{ bids: [{ userId: "0", amount: index + 1 }] }, { bids: [{ userId: member.id, amount: 99 - index }] }] }));
  const read = (sort, direction) => leaderboard(rooms, new Map(), { sort, direction });
  const names = result => result.entries.map(entry => entry.username);
  assert.deepEqual(names(read("username", "asc")), members.slice(0, 10).map(member => member.name));
  assert.deepEqual(names(read("username", "desc")), members.slice(2).reverse().map(member => member.name));
  assert.equal(read("wins", "desc").entries[0].userId, "0");
  assert.equal(read("wins", "asc").entries[0].userId, "2");
  assert.equal(read("participations", "desc").entries[0].participations, 11);
  assert.ok(read("participations", "asc").entries.every(entry => entry.participations === 1));
  assert.equal(read("winPercentage", "desc").entries[0].winPercentage, 100);
  assert.equal(read("winPercentage", "asc").entries[0].winPercentage, 0);
  assert.equal(read("averageTeamSalary", "desc").entries[0].averageTeamSalary, 99);
  assert.equal(read("averageTeamSalary", "asc").entries[0].averageTeamSalary, 6);
  assert.equal(read("wins", "desc").totalParticipants, 12);
  assert.equal(read("wins", "desc").entries.length, 10);
  assert.deepEqual(read("wins", "desc"), leaderboard([...rooms].reverse(), new Map(), { sort: "wins", direction: "desc" }));
});

test("history paginates final rooms including practice and closed archives but excludes void and unresolved rooms", t => {
  const f = fixture(t);
  const page = f.store.listHistory({ actor: watcher, query: { limit: "2", offset: "0" } });
  assert.equal(page.totalRooms, 3); assert.equal(page.nextOffset, 2);
  assert.deepEqual(page.rooms.map(room => room.id), [f.practice, f.second]);
  assert.equal(page.rooms[0].mode, "practice");
  assert.deepEqual(page.rooms[1].winners.map(winner => winner.name), ["Current Host", "Guest"]);
  const last = f.store.listHistory({ actor: watcher, query: { limit: "2", offset: "2" } });
  assert.equal(last.nextOffset, null); assert.equal(last.rooms[0].id, f.first); assert.equal(last.rooms[0].archived, true);
  assert.deepEqual(f.store.listHistory({ actor: watcher, query: { offset: "100" } }).rooms, []);
  for (const roomId of [f.voided, f.unfinished, f.closed, "missing"]) {
    assert.throws(() => f.store.getHistoryRoom({ actor: watcher, roomId }), { code: "DAILY_HISTORY_NOT_FOUND" });
  }
});

test("archived standings and rosters preserve final scoring, .25% bonus and saved slate without opening gameplay", t => {
  const f = fixture(t), room = f.store.getHistoryRoom({ actor: watcher, roomId: f.first });
  assert.throws(() => f.store.getRoom({ actor: watcher, roomId: f.first }), { code: "DAILY_ROOM_CLOSED" });
  assert.equal(room.phase, "finished"); assert.equal(room.canClose, false); assert.equal(room.canJoin, false); assert.equal(room.joined, false);
  assert.deepEqual(room.availablePlayers, []); assert.deepEqual(room.auctions, []);
  assert.equal(room.capBonusRatePercent, 0.25);
  assert.deepEqual(room.winners.map(({ comment, ...winner }) => winner), [{ id: guest.id, name: "Guest", points: 2.4 }]);
  const team = room.members.find(member => member.id === host.id);
  assert.equal(team.name, "Current Host"); assert.equal(team.spent, 30); assert.equal(team.points, 1.18);
  assert.equal(team.hockeyPoints, 1); assert.equal(team.capBonusPoints, 0.18);
  assert.equal(team.roster[0].price, 30); assert.equal(team.roster[0].scoringStats, null);
  assert.equal(team.roster[0].statsStatus, "unavailable");
  assert.equal(team.reserved, null); assert.equal(team.availableCap, null);
  assert.equal(room.games[0].startsAtMs, slate.firstGameAt);
  assert.equal(JSON.stringify(room).includes('"bids"'), false);
  assert.equal(Object.hasOwn(room, "roomCreatedRecipientIds"), false);
});

test("all history and leaderboard reads preserve stored tables and never fetch live scores", t => {
  const f = fixture(t, true);
  const inspect = new DatabaseSync(f.filename, { readOnly: true });
  const snapshot = () => inspect.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(({ name }) => inspect.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid').all());
  const before = snapshot(), version = inspect.prepare("PRAGMA data_version").get().data_version;
  const service = createDailyService({ filename: f.filename, clock: f.now, usernames: () => f.names,
    feed: { getSchedule() { throw Error("No history provider reads"); }, getScores() { throw Error("No history provider reads"); } },
    liveStatistics: { readSnapshot() { throw Error("No provisional history overlay"); } } });
  try {
    service.leaderboard({ actor: watcher }); service.history({ actor: watcher }); service.historyRoom({ actor: watcher, roomId: f.first });
    assert.deepEqual(snapshot(), before);
    assert.equal(inspect.prepare("PRAGMA data_version").get().data_version, version);
  } finally { service.close(); inspect.close(); }
});

test("empty authenticated reads never initialize the sidecar and invalid queries fail before opening it", t => {
  const directory = fs.mkdtempSync(path.join(__dirname, ".daily-history-empty-"));
  const filename = path.join(directory, "absent.sqlite");
  const service = createDailyService({ filename });
  t.after(() => { service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.deepEqual(service.leaderboard({ actor: watcher }), { entries: [], totalParticipants: 0, sort: "wins", direction: "desc" });
  assert.deepEqual(service.history({ actor: watcher }), { rooms: [], totalRooms: 0, nextOffset: null });
  assert.throws(() => service.historyRoom({ actor: watcher, roomId: "missing" }), { code: "DAILY_HISTORY_NOT_FOUND" });
  for (const method of ["leaderboard", "history", "historyRoom"]) {
    assert.throws(() => service[method]({ actor: null, roomId: "missing" }), { code: "DAILY_SIGN_IN_REQUIRED" });
  }
  for (const query of [{ sort: "salary;drop" }, { direction: "up" }, { sort: ["wins"] }, { other: "1" }]) {
    assert.throws(() => service.leaderboard({ actor: watcher, query }), { code: "DAILY_LEADERBOARD_QUERY" });
  }
  for (const query of [{ limit: "0" }, { limit: "51" }, { offset: "-1" }, { offset: "1.5" }, { limit: ["2"] }, { offset: "9007199254740992" }, { other: "1" }]) {
    assert.throws(() => service.history({ actor: watcher, query }), { code: "DAILY_HISTORY_QUERY" });
  }
  assert.deepEqual(validateLeaderboardQuery(), { sort: "wins", direction: "desc" });
  assert.deepEqual(validateHistoryQuery(), { limit: 20, offset: 0 });
  assert.equal(fs.existsSync(filename), false);
});
