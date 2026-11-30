"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createDailyWinAnnouncementReader } = require("../../src/daily/createDailyWinAnnouncementReader");

const originalAt = Date.parse("2026-11-29T06:31:56.522Z");
const now = Date.parse("2026-11-30T07:31:20.708Z");
const room = { id: "room-id", name: "Saturday's slate", createdAtMs: originalAt - 86_400_000,
  finishedAt: Date.parse("2026-11-29T09:09:48.399Z"), winners: [{ id: "winner-id", points: 35.64 }] };
function fixture(t, result = room) {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE notifications(user_id,event_type,deduplication_key,related_feature,
    related_record_id,league_id,delivery_status,created_at_ms,delivered_at_ms,message_data_json)`);
  t.after(() => database.close());
  const message = winner => ({ roomId: result.id, roomName: result.name, points: winner.points,
    tied: result.winners.length > 1, winnerCount: result.winners.length });
  const add = (changes = {}, winner = result.winners[0]) => {
    const row = { user_id: winner.id, event_type: "daily_room_won", deduplication_key: `daily:won:${result.id}:${winner.id}`,
      related_feature: "daily", related_record_id: result.id, league_id: null, delivery_status: "delivered",
      created_at_ms: originalAt, delivered_at_ms: originalAt, message_data_json: JSON.stringify(message(winner)), ...changes };
    const keys = Object.keys(row);
    database.prepare(`INSERT INTO notifications(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`).run(...keys.map(key => row[key]));
  };
  return { database, add, message, read: createDailyWinAnnouncementReader({ database, clock: () => now }) };
}

test("original same-result win time survives later sidecar finalization without any writes", t => {
  const f = fixture(t); f.add();
  const before = f.database.prepare("SELECT * FROM notifications").all();
  const changes = f.database.prepare("SELECT total_changes() AS n").get().n;
  f.database.exec("PRAGMA query_only=ON");
  assert.equal(f.read(room), originalAt); assert.equal(f.read(room), originalAt);
  assert.deepEqual(f.database.prepare("SELECT * FROM notifications").all(), before);
  assert.equal(f.database.prepare("SELECT total_changes() AS n").get().n, changes);
});

test("ties use the earliest matching winner announcement independently of winner order", t => {
  const tied = { ...room, winners: [...room.winners, { id: "other-id", points: 35.64 }] };
  const f = fixture(t, tied);
  f.add({ created_at_ms: originalAt + 60_000, delivered_at_ms: originalAt + 60_000 });
  assert.equal(f.read(tied), originalAt + 60_000, "One matching first announcement is sufficient evidence");
  f.add({}, tied.winners[1]);
  assert.equal(f.read(tied), originalAt);
  assert.equal(f.read({ ...tied, winners: [...tied.winners].reverse() }), originalAt);
});

test("unrelated recipient, identity, feature, room, league and undelivered notices are ignored", t => {
  for (const changes of [{ user_id: "other" }, { event_type: "daily_auction_ended" },
    { deduplication_key: "wrong" }, { related_feature: "league" }, { related_record_id: "other" },
    { league_id: "league" }, { delivery_status: "pending" }]) {
    const f = fixture(t); f.add(changes); assert.equal(f.read(room), null);
  }
});

test("only an exact current room-result payload is accepted", t => {
  const payload = { roomId: room.id, roomName: room.name, points: 35.64, tied: false, winnerCount: 1 };
  const values = ["broken", "null", "[]", ...[
    { ...payload, roomId: "other" }, { ...payload, roomName: "Renamed" }, { ...payload, points: 35.65 },
    { ...payload, tied: true }, { ...payload, winnerCount: 2 }, { ...payload, extra: true },
    { roomId: room.id, roomName: room.name, points: 35.64, tied: false },
  ].map(value => JSON.stringify(value))];
  for (const message_data_json of values) {
    const f = fixture(t); f.add({ message_data_json }); assert.equal(f.read(room), null);
  }
});

test("invalid, future and pre-room event or delivery times cannot shorten expiry", t => {
  for (const changes of [{ created_at_ms: -1 }, { created_at_ms: String(originalAt) },
    { created_at_ms: Number.MAX_SAFE_INTEGER + 1 }, { created_at_ms: room.createdAtMs - 1 },
    { created_at_ms: room.finishedAt + 1 }, { created_at_ms: now + 1 },
    { delivered_at_ms: originalAt - 1 }, { delivered_at_ms: now + 1 }, { delivered_at_ms: null }]) {
    const f = fixture(t); f.add(changes); assert.equal(f.read(room), null);
  }
  const f = fixture(t); f.add();
  assert.equal(createDailyWinAnnouncementReader({ database: f.database, clock: () => originalAt - 1 })(room), null);
});

test("missing or ambiguous notification evidence returns null", t => {
  const f = fixture(t); assert.equal(f.read(room), null);
  f.add(); f.add(); assert.equal(f.read(room), null);
});

test("malformed room identity and result metadata are rejected", t => {
  const f = fixture(t); f.add();
  for (const value of [null, {}, { ...room, finishedAt: "later" }, { ...room, winners: [] },
    { ...room, winners: [{ id: "winner-id", points: Infinity }] },
    { ...room, winners: [room.winners[0], room.winners[0]] }]) assert.equal(f.read(value), null);
});
