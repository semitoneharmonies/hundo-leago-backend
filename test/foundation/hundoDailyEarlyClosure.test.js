"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { earlyClosureAt, summary } = require("../../src/daily/dailyRoom");

const minute = 60_000, start = Date.parse("2026-11-30T20:00:00Z"), puck = start + 30 * minute;
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" }, newcomer = { id: "new", name: "New" };
const players = Array.from({ length: 28 }, (_, index) => ({ id: String(index), name: "Player " + index,
  position: ["F", "F", "F", "D", "D", "F", "F"][index % 7], team: "VAN", opponent: "SEA" }));
const slate = { date: "2026-11-30", firstGameAt: puck, games: [], players };

function fixture(t, { mode = "scheduled", auctionFormat = "standard", filename = ":memory:", metrics } = {}) {
  let now = mode === "practice" ? start : start - minute;
  const store = createDailyStore({ filename, clock: () => now, recordAggregateMetrics: metrics });
  t.after(() => store.close());
  const room = store.createRoom({ actor: host, name: "Early close", capacity: 4, slate, mode, auctionFormat });
  return { store, room, at: value => { now = value; },
    join: actor => { const joined = store.joinRoom({ roomId: room.id, actor }); now = Math.max(now, start); return joined; },
    bid: (actor, playerId, amount) => store.bid({ roomId: room.id, actor, playerId: String(playerId), amount }),
    view: () => store.getRoom({ roomId: room.id, actor: host }) };
}

test("a full manager and an unaffordable manager close exactly after the last lot settles", t => {
  const f = fixture(t); f.join(guest);
  for (let index = 0; index < 7; index++) f.bid(host, index, 1);
  f.bid(guest, 7, 94);
  f.at(start + 2 * minute - 1);
  assert.equal(f.view().phase, "auction");
  assert.deepEqual(f.store.listScoringRooms(), []);
  f.at(start + 2 * minute);
  const closed = f.view();
  assert.equal(closed.phase, "locked");
  assert.equal(closed.auctionEndsAt, new Date(start + 2 * minute).toISOString());
  assert.deepEqual(closed.members.map(member => member.roster.length), [7, 1]);
  assert.equal(f.store.listScoringRooms()[0].id, f.room.id);
  assert.deepEqual(closed.availablePlayers, []);
  assert.equal(closed.bidLimits.F.maxAmount, 0);
  assert.throws(() => f.join(newcomer), { code: "DAILY_ROOM_LOCKED" });
  assert.equal(f.join(host).id, f.room.id, "an existing membership retry remains idempotent");
});

test("the exact rising-floor crossing ends a settled room and stays fixed across later polls", t => {
  const f = fixture(t);
  f.join(guest); f.bid(guest, 7, 90);
  f.bid(host, 0, 90); // $10 remains; five other empty slots reserve $5, leaving a legal $5 bid.
  f.at(start + 5 * minute - 1);
  assert.equal(f.view().phase, "auction");
  assert.equal(f.view().nominationMinimum, 5);
  assert.equal(f.view().bidLimits.F.maxAmount, 5);
  f.at(start + 5 * minute);
  assert.equal(f.view().phase, "locked");
  const end = new Date(start + 5 * minute).toISOString();
  assert.equal(f.view().auctionEndsAt, end);
  const notice = f.store.listDueNotifications().find(row => row.category === "end");
  assert.equal(notice.createdAtMs, start + 5 * minute);
  f.at(start + 20 * minute);
  assert.equal(f.view().auctionEndsAt, end);
  assert.throws(() => f.bid(host, 1, 21), { code: "DAILY_AUCTION_INACTIVE" });
  assert.throws(() => f.store.getRoomDate(f.room.id, host), { code: "DAILY_AUCTION_INACTIVE" });
  f.store.syncRoomSchedule(f.room.id, { ...slate, firstGameAt: puck + 60 * minute });
  assert.equal(f.view().auctionEndsAt, end, "a schedule change cannot reopen the auction");
});

test("an older cheap lot accepts a final legal bid, then settles when all bids are binding and uncontested", t => {
  const f = fixture(t); f.join(guest);
  f.bid(host, 0, 93); f.bid(guest, 7, 93);
  f.at(start + 50_000); f.bid(guest, 8, 1);
  f.at(start + 2 * minute + 20_000);
  assert.equal(f.view().nominationMinimum, 3);
  assert.equal(f.view().phase, "auction");
  assert.deepEqual(f.store.listScoringRooms(), []);
  assert.throws(() => f.bid(host, 1, 3), { code: "DAILY_CAP_LIMIT" });
  const accepted = f.bid(host, 8, 1);
  assert.equal(accepted.phase, "locked");
  assert.deepEqual(accepted.auctions, []);
  f.at(start + 170_000);
  const closed = f.view();
  assert.equal(closed.phase, "locked");
  assert.equal(closed.auctionEndsAt, new Date(start + 140_000).toISOString());
  assert.deepEqual(closed.members.map(member => [member.spent, member.roster.length]), [[93, 1], [94, 2]]);
});

test("losing reservations release cap, and one affordable manager keeps the room open", t => {
  const f = fixture(t); f.join(guest);
  f.bid(host, 0, 94); f.bid(guest, 0, 93);
  f.at(start + 2 * minute);
  const open = f.view();
  assert.deepEqual(open.members.map(member => [member.spent, member.roster.length]), [[94, 1], [0, 0]]);
  assert.equal(open.phase, "auction");
  assert.deepEqual(f.store.listScoringRooms(), []);
  assert.doesNotThrow(() => f.bid(guest, 7, 3));
});

test("pool or position exhaustion does not substitute for cap affordability", t => {
  const f = fixture(t); f.join(guest);
  for (const id of [0, 1, 2, 5, 6]) f.bid(host, id, 1);
  f.at(start + 2 * minute);
  assert.equal(f.view().bidLimits.F.maxAmount, 0);
  assert.ok(f.view().bidLimits.D.maxAmount >= 3);
  assert.equal(f.view().phase, "auction");
  const raw = { id: "only-forward-pool", name: "Pool", capacity: 1, commissionerId: host.id, date: slate.date,
    members: [host], winners: [], firstGameAt: puck, biddingVersion: "minute-floor-v1", biddingStartsAt: start,
    lots: [{ playerId: "only-player", endsAt: start + 2 * minute, bids: [{ userId: host.id, amount: 1 }] }], scores: {} };
  assert.equal(earlyClosureAt(raw, start + 29 * minute), null);
});

test("Rapid and practice use their actual start and settle without waiting for the natural deadline", t => {
  const f = fixture(t, { mode: "practice", auctionFormat: "rapid" });
  f.join(guest); f.bid(guest, 7, 92);
  f.bid(host, 0, 92); // $3 is legal after the remaining-slot reserve.
  f.at(start + minute);
  assert.equal(f.view().phase, "auction");
  f.at(start + 1.5 * minute - 1);
  assert.equal(f.view().phase, "auction");
  f.at(start + 1.5 * minute);
  assert.equal(f.view().phase, "locked");
  assert.equal(f.view().auctionEndsAt, new Date(start + 1.5 * minute).toISOString());
  assert.equal(f.store.listScoringRooms()[0].id, f.room.id);
});

test("classic fixed-floor rooms retain affordability and already finished history retains its original end", () => {
  const raw = { id: "old", name: "Old", capacity: 1, commissionerId: host.id, date: slate.date,
    members: [host], winners: [], firstGameAt: puck, lots: [{ playerId: "0", endsAt: start + 2 * minute,
      bids: [{ userId: host.id, amount: 94 }] }], scores: {} };
  assert.equal(earlyClosureAt(raw, start + 10 * minute), null, "$1 remains affordable under the classic floor");
  for (const terminal of [{ finished: true }, { closed: true }, { void: true }]) {
    const legacy = { ...raw, biddingVersion: "minute-floor-v1", ...terminal };
    const before = structuredClone(legacy);
    assert.equal(summary(legacy, host, start + 10 * minute).auctionEndsAt, new Date(puck).toISOString());
    assert.deepEqual(legacy, before);
  }
});

test("legacy unfinished GETs are read-only; normal finalization persists the exact end across restart", t => {
  const directory = fs.mkdtempSync(path.join(process.env.TEMP, "daily-early-close-"));
  const filename = path.join(directory, "daily.sqlite");
  const f = fixture(t, { filename });
  f.join(guest); f.bid(guest, 7, 90);
  f.bid(host, 0, 90);
  f.at(start + 9 * minute);
  const inspection = new DatabaseSync(filename, { readOnly: true });
  t.after(() => inspection.close());
  let reopened;
  t.after(() => { reopened?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const rows = () => inspection.prepare("SELECT * FROM rooms ORDER BY id").all();
  const before = rows();
  assert.equal(JSON.parse(before[0].info).earlyClosureAt, undefined);
  assert.equal(f.view().auctionEndsAt, new Date(start + 5 * minute).toISOString());
  f.store.listRooms({ actor: host }); f.store.listScoringRooms(); f.store.listDueNotifications();
  assert.deepEqual(rows(), before, "observing the new rule never migrates an unfinished room");
  f.store.updateScores({ roomId: f.room.id, pointsByPlayerId: { "0": 100, "7": 0 }, final: true });
  const finalized = rows();
  assert.equal(JSON.parse(finalized[0].info).earlyClosureAt, start + 5 * minute);
  assert.equal(f.view().phase, "finished");
  assert.equal(f.view().auctionEndsAt, new Date(start + 5 * minute).toISOString());
  f.store.close();
  reopened = createDailyStore({ filename, clock: () => start + 60 * minute, existingOnly: true });
  assert.equal(reopened.getHistoryRoom({ actor: host, roomId: f.room.id }).auctionEndsAt, new Date(start + 5 * minute).toISOString());
  assert.deepEqual(rows(), finalized);
});

test("maintenance sends one early end notice per manager and only final NHL scores complete analytics and winners", async t => {
  let now = start - minute, final = false;
  const notices = [], metrics = [], scoreCalls = [];
  const daily = createDailyService({ filename: ":memory:", clock: () => now,
    notify: notice => notices.push(notice), recordAggregateMetrics: events => metrics.push(...events),
    feed: { getSchedule: async () => slate, getSlate: async () => slate,
      getScores: async original => { scoreCalls.push(original); return { final, pointsByPlayerId: { "0": 100, "7": 0 } }; } } });
  t.after(() => daily.close());
  const { room } = await daily.create({ actor: host, input: { name: "Early maintenance", capacity: 2, slateDate: slate.date } });
  daily.join({ actor: guest, roomId: room.id });
  now = start;
  await daily.bid({ actor: guest, roomId: room.id, input: { playerId: "7", amount: 90 } });
  await daily.bid({ actor: host, roomId: room.id, input: { playerId: "0", amount: 90 } });
  now = start + 5 * minute;
  await daily.runMaintenance(); await daily.runMaintenance();
  const read = () => daily.room({ actor: host, roomId: room.id }).room;
  assert.equal(read().phase, "locked");
  assert.deepEqual(read().winners, []);
  assert.equal(scoreCalls.length, 1);
  assert.equal(notices.filter(notice => notice.category === "end").length, 2);
  assert.equal(notices.find(notice => notice.category === "end").createdAtMs, now);
  assert.equal(metrics.filter(row => row.metric === "room.completed.scheduled").length, 0);
  final = true; now += minute;
  await daily.runMaintenance(); await daily.runMaintenance();
  assert.equal(read().phase, "finished");
  assert.equal(read().auctionEndsAt, new Date(start + 5 * minute).toISOString());
  assert.equal(metrics.filter(row => row.metric === "room.completed.scheduled").length, 1);
  assert.equal(notices.filter(notice => notice.category === "win").length, 1);
});
