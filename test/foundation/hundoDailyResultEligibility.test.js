"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { phase, summary, scoreRoom } = require("../../src/daily/dailyRoom");
const { dailyNotices } = require("../../src/daily/dailyNotifications");
const { WINNER_COMMENTS, createWinnerCommentCycle } = require("../../src/daily/dailyWinnerComments");
const minute = 60000, start = Date.parse("2026-12-01T20:00:00Z"), end = start + 30 * minute;
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" }, extra = { id: "extra", name: "Extra" };
const slate = { date: "2026-12-01", firstGameAt: end,
  players: ["1", "2", "3"].map(id => ({ id, name: "Player " + id, team: "VAN", opponent: "SEA", position: "F" })) };
const points = { "1": 100, "2": 100, "3": 100 };
function lot(playerId, userId, amount = 1, endsAt = start + 2 * minute) { return { playerId, endsAt, bids: [{ userId, amount }] }; }
function room(overrides = {}) { return { id: "r", name: "Room", date: slate.date, capacity: 3, commissionerId: host.id,
  members: [host, guest], firstGameAt: end, scheduledStartsAt: start, lots: [], scores: {}, winners: [], ...overrides }; }
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-result-eligibility-")), filename = path.join(directory, "daily.sqlite3");
  let now = start - minute;
  const events = [], store = createDailyStore({ filename, clock: () => now, recordAggregateMetrics: values => events.push(...values) });
  const db = new DatabaseSync(filename);
  const rows = () => db.prepare("SELECT * FROM rooms ORDER BY id").all();
  const raw = id => { const row = db.prepare("SELECT info,play FROM rooms WHERE id=?").get(id); return { ...JSON.parse(row.info), ...JSON.parse(row.play) }; };
  t.after(() => { db.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { store, db, raw, rows, events, at(value) { now = value; },
    create(name, members = [host, guest], mode = "scheduled") {
      const created = store.createRoom({ actor: members[0], name, capacity: 3, slate, scheduledStartsAt: mode === "practice" ? undefined : start, mode });
      for (const actor of members.slice(1)) store.joinRoom({ actor, roomId: created.id });
      return created.id;
    },
    bid(id, actor, playerId, amount = 1) { store.bid({ actor, roomId: id, playerId, amount }); },
    finish(id) { store.updateScores({ roomId: id, final: true, pointsByPlayerId: points }); },
  };
}

test("scheduled solo rooms void at start; other insufficient contests void at the settled boundary", () => {
  for (const mode of ["scheduled", "practice"]) for (const candidate of [
    room(), room({ members: [host], lots: [lot("1", host.id)] }), room({ lots: [lot("1", host.id)] }),
  ]) {
    candidate.mode = mode;
    if (mode === "practice") candidate.practiceEndsAt = end;
    assert.equal(phase(candidate, start - 1), "waiting");
    const voidAt = mode === "scheduled" && candidate.members.length < 2 ? start : end;
    assert.equal(phase(candidate, voidAt - 1), voidAt === start ? "waiting" : "auction");
    assert.equal(phase(candidate, voidAt), "void");
    assert.equal(phase(candidate, end), "void");
    assert.deepEqual(summary(candidate, host, end).winners, []);
    assert.equal(summary(candidate, host, end).voidReason, "insufficient_participation");
    scoreRoom(candidate, {}, false, false, end);
    assert.equal(candidate.void, true); assert.equal(candidate.voidAt, voidAt);
    assert.equal(candidate.finished, undefined); assert.deepEqual(candidate.winners, []);
  }
});

test("eligibility counts distinct settled lot winners, not losing bidders or full rosters", () => {
  const candidate = room({ lots: [lot("1", host.id), lot("2", guest.id, 1, end)] });
  candidate.lots[0].bids.push({ userId: guest.id, amount: 1 });
  assert.equal(phase(candidate, end - 1), "auction");
  assert.equal(phase(candidate, end), "locked");
  scoreRoom(candidate, points, true, false, end);
  assert.equal(candidate.finished, true); assert.equal(candidate.winners.length, 2);
  const losingOnly = room({ lots: [lot("1", host.id)] });
  losingOnly.lots[0].bids.push({ userId: guest.id, amount: 1 });
  assert.equal(phase(losingOnly, end), "void", "Equal bids award the earlier committed bidder only");
  const duplicate = room({ members: [host, host], lots: [lot("1", host.id), lot("2", host.id)] });
  assert.equal(phase(duplicate, end), "void");
});

test("solo rooms void at start while active lots between managers can still establish a contest", () => {
  const solo = room({ members: [host], biddingVersion: "minute-floor-v1", biddingStartsAt: start, lots: [lot("1", host.id, 90)] });
  assert.equal(phase(solo, start - 1), "waiting");
  assert.equal(phase(solo, start), "void");
  assert.equal(phase(solo, start + 5 * minute), "void");
  assert.deepEqual(dailyNotices(solo, start + 5 * minute), []);
  scoreRoom(solo, {}, false, false, start + 10 * minute);
  assert.equal(solo.voidAt, start);
  const active = room({ biddingVersion: "minute-floor-v1", biddingStartsAt: start,
    lots: [lot("1", host.id, 94), lot("2", guest.id, 94, start + 3 * minute)] });
  assert.equal(phase(active, start + 3 * minute - 1), "auction");
  assert.equal(phase(active, start + 3 * minute), "locked");
});

test("derived void GETs and chat guards are read-only before idempotent normal maintenance persists cancellation", t => {
  const f = fixture(t), empty = f.create("Empty"), solo = f.create("Solo", [host]), one = f.create("Only one"), valid = f.create("Valid");
  f.at(start); f.bid(one, host, "1"); f.bid(valid, host, "1"); f.bid(valid, guest, "2");
  const message = f.store.postChat({ actor: host, roomId: empty, input: { text: "Before close" }, requestId: "before" }).messages[0];
  f.at(end); const before = f.rows(), version = f.db.prepare("PRAGMA data_version").get().data_version;
  for (const id of [empty, solo, one]) {
    assert.equal(f.store.getRoom({ actor: host, roomId: id }).phase, "void");
    assert.equal(f.store.getChat({ actor: host, roomId: id }).readOnly, true);
    assert.throws(() => f.store.postChat({ actor: host, roomId: id, input: { text: "After" }, requestId: "after" }), { code: "DAILY_CHAT_READ_ONLY" });
  }
  assert.throws(() => f.store.reactToChat({ actor: guest, roomId: empty, input: { messageId: message.id, reaction: "like" } }), { code: "DAILY_CHAT_READ_ONLY" });
  assert.deepEqual(f.rows(), before); assert.equal(f.db.prepare("PRAGMA data_version").get().data_version, version);
  assert.deepEqual(new Set(f.store.voidInsufficientParticipationRooms()), new Set([empty, solo, one]));
  const persisted = f.rows(); assert.deepEqual(f.store.voidInsufficientParticipationRooms(), []); assert.deepEqual(f.rows(), persisted);
  for (const id of [empty, solo, one]) {
    assert.equal(f.raw(id).voidReason, "insufficient_participation"); assert.equal(f.raw(id).voidAt, id === solo ? start : end);
    assert.equal(f.raw(id).winnerCommentCycle, undefined); assert.deepEqual(f.raw(id).winners, []);
  }
  assert.equal(f.events.filter(event => event.metric === "room.cancelled.scheduled").length, 3);
  assert.equal(f.events.filter(event => event.metric === "room.completed.scheduled").length, 0);
  f.finish(valid); assert.equal(f.raw(valid).winnerCommentCycle.firstDraw, 1);
});

test("historical invalid results are hidden before totals and pagination with no JSON, comment-ledger or receipt rewrite", t => {
  const f = fixture(t), old = f.create("Historical empty"), first = f.create("Valid one"), second = f.create("Valid two"), archived = f.create("Historical solo", [host]);
  f.at(start); for (const id of [first, second]) { f.bid(id, host, "1"); f.bid(id, guest, "2"); }
  f.at(end); f.finish(first); f.at(end + minute); f.finish(second);
  for (const [index, id] of [old, archived].entries()) {
    const raw = f.raw(id), { lots, scores, ...info } = raw;
    Object.assign(info, { finished: true, finishedAt: end + (index + 2) * minute, closed: id === archived,
      winners: [{ ...host, points: 0, comment: WINNER_COMMENTS[10 + index] }], winnerCommentCycle: { version: 1, firstDraw: 5 + index },
      notificationReceipts: ["previously-delivered-win"] });
    f.db.prepare("UPDATE rooms SET info=?,ended=1,closed=? WHERE id=?").run(JSON.stringify(info), Number(info.closed), id);
  }
  f.at(end + 4 * minute);
  const before = f.rows(), schema = f.db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(), version = f.db.prepare("PRAGMA data_version").get().data_version;
  const expected = createWinnerCommentCycle(before.map(row => JSON.parse(row.info))).project(f.raw(first)).winners;
  const page = f.store.listHistory({ actor: host, query: { limit: "1", offset: "0" } });
  assert.equal(page.totalRooms, 2); assert.deepEqual(page.rooms.map(value => value.id), [second]); assert.equal(page.nextOffset, 1);
  assert.deepEqual(f.store.listHistory({ actor: host, query: { limit: "1", offset: "1" } }).rooms.map(value => value.id), [first]);
  assert.deepEqual(f.store.getRoom({ actor: host, roomId: first }).winners, expected);
  assert.deepEqual(f.store.listRecentWinners({ actor: host }).rooms.map(value => value.id), [second, first]);
  assert(f.store.getLeaderboard({ actor: host }).entries.every(entry => entry.participations === 2));
  for (const id of [old, archived]) {
    assert.throws(() => f.store.getHistoryRoom({ actor: host, roomId: id }), { code: "DAILY_HISTORY_NOT_FOUND" });
    assert.deepEqual(dailyNotices(f.raw(id), end + 4 * minute), []);
  }
  assert.equal(f.store.getRoom({ actor: host, roomId: old }).phase, "void");
  assert.deepEqual(f.store.getRoom({ actor: host, roomId: old }).winners, []);
  assert.throws(() => f.store.getRoom({ actor: host, roomId: archived }), { code: "DAILY_ROOM_CLOSED" });
  assert(!f.store.listStatsHydrationRooms().some(value => [old, archived].includes(value.id)));
  assert.deepEqual(f.rows(), before); assert.deepEqual(f.db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(), schema);
  assert.equal(f.db.prepare("PRAGMA data_version").get().data_version, version);
  f.store.voidInsufficientParticipationRooms();
  assert.deepEqual(f.rows(), before, "Maintenance does not migrate historical results");
});

test("maintenance voids an uncontested room without provider scoring or new notices", async t => {
  let now = start - minute, scoreCalls = 0;
  const notices = [], daily = createDailyService({ filename: ":memory:", clock: () => now,
    notify: notice => notices.push(notice), feed: { getSchedule: async () => slate, getSlate: async () => slate,
      getScores: async () => { scoreCalls++; throw Error("Provider unavailable"); } } });
  t.after(() => daily.close());
  const { room: created } = await daily.create({ actor: host, input: { name: "Uncontested", capacity: 2, slateDate: slate.date } });
  now = end; await daily.runMaintenance(); await daily.runMaintenance();
  assert.equal(scoreCalls, 0); assert.deepEqual(notices, []);
  assert.equal(daily.room({ actor: host, roomId: created.id }).room.voidReason, "insufficient_participation");
  assert.deepEqual(daily.history({ actor: host }), { rooms: [], totalRooms: 0, nextOffset: null });
  assert.deepEqual(daily.recentWinners({ actor: host }), { rooms: [] });
});
