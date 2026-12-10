"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { roomView, scoreRoom, removeNonparticipants } = require("../../src/daily/dailyRoom");

const minute = 60_000, start = Date.parse("2026-12-09T20:00:00Z");
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" };
const idle = { id: "idle", name: "Idle manager" };
const slate = { date: "2026-12-09", firstGameAt: start + 30 * minute,
  players: [{ id: "1", name: "Forward", position: "F", team: "VAN", opponent: "SEA" },
    { id: "2", name: "Defender", position: "D", team: "SEA", opponent: "VAN" }] };

function fixture(t, format = "standard", mode = "scheduled") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-participation-"));
  const filename = path.join(directory, "daily.sqlite");
  let now = mode === "practice" ? start : start - minute;
  const store = createDailyStore({ filename, clock: () => now });
  const room = store.createRoom({ actor: host, name: "Participation", capacity: 3, slate,
    mode, auctionFormat: format, ...(mode === "scheduled" ? { scheduledStartsAt: start } : {}) });
  for (const actor of [guest, idle]) store.joinRoom({ actor, roomId: room.id });
  const db = new DatabaseSync(filename);
  t.after(() => { db.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { store, db, room, end: Date.parse(room.auctionEndsAt),
    at(value) { now = value; },
    bid(actor, playerId, amount = 1) { return store.bid({ actor, roomId: room.id, playerId, amount }); },
    view(actor = host) { return store.getRoom({ actor, roomId: room.id }); },
    rows() { return db.prepare("SELECT * FROM rooms ORDER BY id").all(); },
    saved() { const row = db.prepare("SELECT info,play FROM rooms WHERE id=?").get(room.id); return { ...JSON.parse(row.info), ...JSON.parse(row.play) }; },
  };
}

for (const [format, mode] of [["standard", "scheduled"], ["rapid", "scheduled"], ["standard", "practice"]]) {
  test(`${format} ${mode}: remove $0 members only at close; pure reads and idempotent persistence agree`, t => {
    const f = fixture(t, format, mode); f.at(start);
    f.bid(host, "1", 2); f.bid(idle, "1", 1); f.bid(guest, "2", 1);
    f.at(f.end - 1);
    assert.equal(f.view(idle).joined, true);
    assert.equal(f.view().members.length, 3);
    assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []);
    const before = f.rows();
    f.at(f.end);
    const view = f.view(idle);
    assert.equal(view.phase, "locked"); assert.equal(view.joined, false);
    assert.equal(view.memberCount, 2);
    assert.deepEqual(view.members.map(member => member.id), [host.id, guest.id]);
    assert.equal(Date.parse(view.auctionEndsAt), f.end);
    const lobby = f.store.listRooms({ actor: idle }).find(room => room.id === f.room.id);
    assert.equal(lobby.joined, false); assert.equal(lobby.memberCount, 2);
    assert.deepEqual(lobby.members.map(member => member.id), [host.id, guest.id]);
    assert.deepEqual(f.store.listDueNotifications().filter(notice => notice.category === "end").map(notice => notice.userId).sort(), [guest.id, host.id]);
    assert.deepEqual(f.rows(), before, "GET-like projections must not write");
    assert.deepEqual(f.store.voidInsufficientParticipationRooms(), [f.room.id]);
    assert.deepEqual(f.saved().members, [host, guest]);
    assert.deepEqual(f.saved().nonparticipants, [idle]);
    assert.equal(f.saved().participationClosedAt, f.end);
    const once = f.rows();
    assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []);
    assert.deepEqual(f.rows(), once);
    assert.throws(() => f.store.joinRoom({ actor: idle, roomId: f.room.id }), { code: "DAILY_ROOM_LOCKED" });
  });
}

test("scoring itself removes $0 members so a zero score cannot beat funded negative scores", t => {
  const f = fixture(t); f.at(start); f.bid(host, "1"); f.bid(guest, "2"); f.at(f.end);
  f.store.updateScores({ roomId: f.room.id, final: true, pointsByPlayerId: { "1": -200, "2": -100 } });
  assert.equal(f.view().phase, "finished");
  assert.deepEqual(f.view().winners.map(winner => winner.id), [guest.id]);
  assert.deepEqual(f.view().members.map(member => member.id), [host.id, guest.id]);
  assert.deepEqual(f.store.getHistoryRoom({ actor: idle, roomId: f.room.id }).members.map(member => member.id), [host.id, guest.id]);
  assert.equal(f.store.listHistory({ actor: idle }).rooms[0].memberCount, 2);
  assert.deepEqual(f.store.getLeaderboard({ actor: idle }).entries.map(entry => entry.userId).sort(), [guest.id, host.id]);
  assert.equal(f.store.listDueNotifications().some(notice => notice.userId === idle.id), false);
  assert.deepEqual(f.store.listRecentWinners({ actor: idle }).rooms[0].winners.map(winner => winner.id), [guest.id]);
});

for (const fundedCount of [0, 1]) {
  test(`${fundedCount} funded members: void at auction end with no winner or competition credit`, t => {
    const f = fixture(t, "rapid"); f.at(start);
    if (fundedCount) { f.bid(host, "1", 2); f.bid(guest, "1", 1); }
    f.at(f.end);
    const before = f.rows(), view = f.view();
    assert.equal(view.phase, "void"); assert.deepEqual(view.winners, []);
    assert.equal(view.memberCount, fundedCount);
    assert.deepEqual(f.rows(), before);
    assert.deepEqual(f.store.voidInsufficientParticipationRooms(), [f.room.id]);
    assert.equal(f.saved().void, true); assert.equal(f.saved().voidAt, f.end);
    assert.equal(f.saved().members.length, fundedCount);
    assert.equal(f.saved().nonparticipants.length, 3 - fundedCount);
    assert.deepEqual(f.store.listScoringRooms(), []);
    f.store.updateScores({ roomId: f.room.id, final: true, pointsByPlayerId: { "1": 1000 } });
    assert.equal(f.saved().finished, false); assert.deepEqual(f.saved().winners, []);
    assert.deepEqual(f.store.listHistory({ actor: idle }).rooms, []);
    assert.deepEqual(f.store.listRecentWinners({ actor: idle }).rooms, []);
    assert.deepEqual(f.store.getLeaderboard({ actor: idle }).entries, []);
    assert.deepEqual(f.store.listDueNotifications(), []);
    assert.throws(() => f.store.getHistoryRoom({ actor: idle, roomId: f.room.id }), { code: "DAILY_HISTORY_NOT_FOUND" });
    assert.equal(f.store.listRooms({ actor: idle }).filter(room => !["void", "closed"].includes(room.phase)).length, 0);
    assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []);
  });
}

test("a pending last-second award keeps its member until the hard auction deadline settles it", t => {
  const f = fixture(t, "rapid"); f.at(start); f.bid(host, "1");
  f.at(f.end - 1); f.bid(guest, "2", 20);
  assert.equal(f.view().members.length, 3);
  assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []);
  f.at(f.end);
  assert.equal(f.view().phase, "locked");
  assert.deepEqual(f.view().members.map(member => [member.id, member.spent]), [[host.id, 1], [guest.id, 20]]);
  assert.deepEqual(f.store.voidInsufficientParticipationRooms(), [f.room.id]);
  assert.equal(f.saved().void, false);
});

test("removing an idle commissioner preserves ownership, name and the original close time", () => {
  const end = start + 30 * minute;
  const room = { id: "full", name: "Full", capacity: 3, commissionerId: idle.id, members: [idle, host, guest],
    scheduledStartsAt: start, firstGameAt: end, winners: [], scores: {}, closed: false, void: false, finished: false,
    lots: [host, guest].flatMap(member => Array.from({ length: 7 }, (_, i) => ({ playerId: member.id + i,
      endsAt: start + 2 * minute, bids: [{ userId: member.id, amount: 1 }] }))) };
  const players = room.lots.map(lot => ({ id: lot.playerId, name: lot.playerId, position: "F" }));
  const before = structuredClone(room);
  const view = roomView(room, { ...slate, players }, idle, end);
  assert.equal(view.commissionerName, idle.name); assert.equal(view.joined, false);
  assert.equal(Date.parse(view.auctionEndsAt), end); assert.deepEqual(room, before);
  assert.equal(removeNonparticipants(room, end), true);
  assert.equal(room.commissionerId, idle.id);
  scoreRoom(room, Object.fromEntries(players.map(player => [player.id, 0])), true, false, end);
  assert.equal(Date.parse(roomView(room, { ...slate, players }, idle, end).auctionEndsAt), end);
  assert.equal(roomView(room, { ...slate, players }, idle, end).canClose, true);
});

test("completed historical memberships and winners remain unchanged", t => {
  const f = fixture(t); f.at(start); f.bid(host, "1"); f.bid(guest, "2"); f.at(f.end);
  const saved = f.saved(); saved.finished = true; saved.finishedAt = f.end;
  saved.winners = [{ ...idle, points: 0 }]; saved.scores = { "1": -100, "2": -100 };
  const { lots, scores, ...info } = saved;
  f.db.prepare("UPDATE rooms SET info=?,play=?,ended=1 WHERE id=?").run(JSON.stringify(info), JSON.stringify({ lots, scores }), f.room.id);
  const before = f.rows();
  assert.equal(f.view().members.length, 3);
  assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []);
  assert.deepEqual(f.rows(), before);
});
