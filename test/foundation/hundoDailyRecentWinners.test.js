"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { WINNER_COMMENTS, createWinnerCommentCycle } = require("../../src/daily/dailyWinnerComments");

const minute = 60_000, day = 86_400_000, start = Date.parse("2026-11-29T20:30:00Z");
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" };
const slate = { date: "2026-11-29", firstGameAt: start + 30 * minute,
  players: ["1", "2"].map(id => ({ id, name: "Skater " + id, position: "F", team: "VAN", opponent: "SEA" })) };

function fixture(t, roomNames = ["Tie"], finalize = true, extraOptions = {}) {
  const directory = fs.mkdtempSync(path.join(__dirname, ".daily-recent-"));
  const filename = path.join(directory, "daily.sqlite");
  let now = start - 60 * minute;
  const names = new Map([[host.id, host.name], [guest.id, guest.name]]);
  const options = { filename, clock: () => now, usernames: () => names, ...extraOptions };
  let store = createDailyStore(options);
  const rooms = roomNames.map(name => {
    const room = store.createRoom({ actor: host, name, capacity: 2, slate, scheduledStartsAt: start });
    store.joinRoom({ actor: guest, roomId: room.id });
    return room;
  });
  now = start;
  for (const room of rooms) {
    store.bid({ actor: host, roomId: room.id, playerId: "1", amount: 1 });
    store.bid({ actor: guest, roomId: room.id, playerId: "2", amount: 1 });
  }
  now = start + 30 * minute;
  if (finalize) for (const room of rooms) store.updateScores({ roomId: room.id, final: true, pointsByPlayerId: { "1": 0, "2": 0 } });
  const db = new DatabaseSync(filename);
  const info = id => JSON.parse(db.prepare("SELECT info FROM rooms WHERE id=?").get(id).info);
  t.after(() => { db.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { filename, rooms, names, db, info, now: () => now, at: value => { now = value; },
    get store() { return store; },
    edit(id, change) {
      const value = info(id); change(value);
      // Date-boundary fixtures retain lots awarded before their moved completion.
      const play = JSON.parse(db.prepare("SELECT play FROM rooms WHERE id=?").get(id).play);
      if (Number.isSafeInteger(value.finishedAt)) for (const lot of play.lots) lot.endsAt = Math.min(lot.endsAt, value.finishedAt);
      db.prepare("UPDATE rooms SET info=?,play=? WHERE id=?").run(JSON.stringify(value), JSON.stringify(play), id);
    },
    reopen() { store.close(); store = createDailyStore({ ...options, existingOnly: true }); },
  };
}

test("each tied winner receives one approved comment in the finalization transaction, stable across views, rename and restart", t => {
  const f = fixture(t), roomId = f.rooms[0].id;
  const saved = f.info(roomId);
  assert.equal(WINNER_COMMENTS.length, 41);
  assert.equal(saved.winners.length, 2);
  assert.ok(saved.winners.every(winner => WINNER_COMMENTS.includes(winner.comment)));
  const comments = saved.winners.map(winner => winner.comment);
  const readComments = () => [
    f.store.getRoom({ actor: host, roomId }).winners.map(winner => winner.comment),
    f.store.listRooms({ actor: host })[0].winners.map(winner => winner.comment),
    f.store.listHistory({ actor: host }).rooms[0].winners.map(winner => winner.comment),
    f.store.getHistoryRoom({ actor: host, roomId }).winners.map(winner => winner.comment),
    f.store.listRecentWinners({ actor: host }).rooms[0].winners.map(winner => winner.comment),
  ];
  for (const value of readComments()) assert.deepEqual(value, comments);
  f.store.updateScores({ roomId, final: true, pointsByPlayerId: { "1": 0, "2": 0 } });
  assert.deepEqual(f.info(roomId), saved, "Finalization retries cannot reroll or rewrite the result");
  f.names.set(host.id, "Renamed winner");
  assert.equal(f.store.listRecentWinners({ actor: host }).rooms[0].winners[0].name, "Renamed winner");
  for (const value of readComments()) assert.deepEqual(value, comments);
  f.reopen();
  for (const value of readComments()) assert.deepEqual(value, comments);
  f.store.closeRoom({ actor: host, roomId });
  assert.equal(f.store.listRecentWinners({ actor: host }).rooms[0].archived, true);
  assert.deepEqual(f.store.getHistoryRoom({ actor: host, roomId }).winners.map(winner => winner.comment), comments);
  const before = f.db.prepare("SELECT * FROM rooms ORDER BY id").all();
  f.at(f.now() + day);
  assert.deepEqual(f.store.listRecentWinners({ actor: host }), { rooms: [] });
  assert.deepEqual(f.store.getHistoryRoom({ actor: host, roomId }).winners.map(winner => winner.comment), comments);
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms ORDER BY id").all(), before, "Banner expiry only changes the read projection");
});

test("failed finalization rolls back winner comments with the rest of the room result", t => {
  const f = fixture(t, ["Atomic"], false), roomId = f.rooms[0].id;
  const before = f.db.prepare("SELECT * FROM rooms WHERE id=?").get(roomId);
  f.db.exec("CREATE TRIGGER reject_result BEFORE UPDATE OF info ON rooms BEGIN SELECT RAISE(ABORT,'test result failure'); END");
  assert.throws(() => f.store.updateScores({ roomId, final: true, pointsByPlayerId: { "1": 0, "2": 0 } }), /test result failure/);
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms WHERE id=?").get(roomId), before);
  f.db.exec("DROP TRIGGER reject_result");
  f.store.updateScores({ roomId, final: true, pointsByPlayerId: { "1": 0, "2": 0 } });
  assert.ok(f.info(roomId).winners.every(winner => WINNER_COMMENTS.includes(winner.comment)));
});

test("legacy winner comments are deterministic across names and restarts without backfilling saved results", t => {
  const f = fixture(t), roomId = f.rooms[0].id;
  f.edit(roomId, room => { delete room.winnerCommentCycle; for (const winner of room.winners) delete winner.comment; });
  const legacy = f.info(roomId), expected = createWinnerCommentCycle([legacy]).project(legacy).winners.map(winner => winner.comment);
  const before = f.db.prepare("SELECT * FROM rooms").all();
  const version = f.db.prepare("PRAGMA data_version").get().data_version;
  const read = () => {
    assert.deepEqual(f.store.getRoom({ actor: host, roomId }).winners.map(winner => winner.comment), expected);
    assert.deepEqual(f.store.listHistory({ actor: host }).rooms[0].winners.map(winner => winner.comment), expected);
    assert.deepEqual(f.store.listRecentWinners({ actor: host }).rooms[0].winners.map(winner => winner.comment), expected);
  };
  read(); f.names.set(host.id, "New name"); read(); f.reopen(); read();
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms").all(), before);
  assert.equal(f.db.prepare("PRAGMA data_version").get().data_version, version);
  f.edit(roomId, room => { room.winners[0].comment = "A previously saved exact comment."; });
  assert.equal(f.store.getHistoryRoom({ actor: host, roomId }).winners[0].comment, "A previously saved exact comment.");
});

test("earlier verified win announcements bound banner expiry without changing final results or history", t => {
  const announced = new Map(), seenRooms = [];
  const f = fixture(t, ["Expired", "Inside", "No receipt", "Future", "Invalid", "Negative", "Later"], true, {
    firstWinAnnouncementAt(room) { seenRooms.push(room); return announced.get(room.id) ?? null; },
  });
  const finishedAt = f.now(); f.at(finishedAt + 2 * 60 * minute);
  announced.set(f.rooms[0].id, f.now() - day); // Exact 24-hour boundary is excluded.
  announced.set(f.rooms[1].id, f.now() - day + 1);
  announced.set(f.rooms[3].id, f.now() + 1);
  announced.set(f.rooms[4].id, String(finishedAt));
  announced.set(f.rooms[5].id, -1);
  announced.set(f.rooms[6].id, finishedAt + minute);
  const before = f.db.prepare("SELECT * FROM rooms ORDER BY id").all();
  const result = f.store.listRecentWinners({ actor: host });
  assert.equal(result.rooms.length, 6); assert.ok(!result.rooms.some(room => room.id === f.rooms[0].id));
  assert.equal(result.rooms.find(room => room.id === f.rooms[1].id).expiresAt, new Date(f.now() + 1).toISOString());
  for (const room of result.rooms.filter(room => room.id !== f.rooms[1].id)) {
    assert.equal(room.expiresAt, new Date(finishedAt + day).toISOString(), "Invalid/later receipts cannot extend a banner");
  }
  assert.ok(seenRooms.every(room => room.winners.length === 2 && room.finishedAt === finishedAt));
  assert.ok(result.rooms.every(room => room.finishedAt === new Date(finishedAt).toISOString()));
  assert.equal(f.store.listHistory({ actor: host }).totalRooms, 7);
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms ORDER BY id").all(), before);
  f.at(f.now() + 1);
  assert.ok(!f.store.listRecentWinners({ actor: host }).rooms.some(room => room.id === f.rooms[1].id));
});

test("recent winners use exactly the past 24 hours of completion, independent of slate date and closure", t => {
  const labels = ["now", "practice", "closed", "inside", "boundary", "old", "future", "unknown", "text", "void", "unfinished"];
  const f = fixture(t, labels), now = f.now();
  const changes = {
    now: room => { room.finishedAt = now; },
    practice: room => { room.finishedAt = now - minute; room.mode = "practice"; },
    closed: room => { room.finishedAt = now - 18 * 60 * minute; room.closed = true; room.date = "2020-01-01"; },
    inside: room => { room.finishedAt = now - day + 1; },
    boundary: room => { room.finishedAt = now - day; },
    old: room => { room.finishedAt = now - day - 1; },
    future: room => { room.finishedAt = now + 1; },
    unknown: room => { delete room.finishedAt; },
    text: room => { room.finishedAt = String(now); },
    void: room => { room.void = true; },
    unfinished: room => { room.finished = false; room.closed = true; },
  };
  for (const room of f.rooms) f.edit(room.id, changes[room.name]);
  const before = f.db.prepare("SELECT * FROM rooms ORDER BY id").all();
  const result = f.store.listRecentWinners({ actor: guest });
  assert.deepEqual(result.rooms.map(room => room.name), ["now", "practice", "closed", "inside"]);
  assert.equal(result.rooms[1].mode, "practice"); assert.equal(result.rooms[2].archived, true);
  assert.ok(result.rooms.every(room => Date.parse(room.expiresAt) === Date.parse(room.finishedAt) + day));
  assert.equal(Date.parse(result.rooms[3].expiresAt), now + 1);
  assert.equal(f.store.listHistory({ actor: guest }).totalRooms, 9, "Expired and unknown-time rooms remain in permanent history");
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms ORDER BY id").all(), before);
});

test("recent-winner service reads require an account and never initialize an absent sidecar", t => {
  const directory = fs.mkdtempSync(path.join(__dirname, ".daily-recent-empty-"));
  const filename = path.join(directory, "missing.sqlite");
  const service = createDailyService({ filename });
  t.after(() => { service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => service.recentWinners({ actor: null }), { code: "DAILY_SIGN_IN_REQUIRED" });
  assert.deepEqual(service.recentWinners({ actor: host }), { rooms: [] });
  assert.equal(fs.existsSync(filename), false);
});
