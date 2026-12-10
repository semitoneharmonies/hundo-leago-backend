"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Worker } = require("node:worker_threads");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { ROOM_COLOURS, RAPID_ROOM_EMOJIS, CLASSIC_ROOM_EMOJIS, defaultRoomName } = require("../../src/daily/dailyRoomIdentity");
const { auctionEnd, roomView, scoreRoom, settleUncontested, placeBid } = require("../../src/daily/dailyRoom");
const minute = 60000, start = Date.parse("2026-12-02T20:00:00Z");
const host = { id: "host", name: "Graemo" }, guest = { id: "guest", name: "Guest" };
const players = Array.from({ length: 50 }, (_, index) => ({ id: String(index), name: "Player " + index,
  position: index < 25 ? "F" : "D", team: "VAN", opponent: "SEA" }));
const slate = { date: "2026-12-02", firstGameAt: start + 30 * minute, players };
function fixture(t, format = "standard", { file = false } = {}) {
  const dir = file ? fs.mkdtempSync(path.join(os.tmpdir(), "daily-completion-")) : null;
  const filename = dir ? path.join(dir, "daily.sqlite") : ":memory:";
  let now = start - minute;
  const store = createDailyStore({ filename, clock: () => now });
  const closers = [];
  t.after(() => { for (const close of closers) close(); store.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
  const input = { actor: host, name: "Room", capacity: 3, slate, scheduledStartsAt: start, auctionFormat: format };
  const room = store.createRoom(input);
  return { store, room, input, filename, trackClose: close => closers.push(close), at: value => { now = value; },
    join: () => store.joinRoom({ actor: guest, roomId: room.id }),
    bid: (actor, playerId, amount = 1) => store.bid({ actor, roomId: room.id, playerId: String(playerId), amount }),
    view: () => store.getRoom({ actor: host, roomId: room.id }) };
}

test("scheduled solo rooms void at their start; reads preserve storage and a late join cannot revive them", t => {
  const f = fixture(t, "rapid", { file: true });
  const db = new DatabaseSync(f.filename); f.trackClose(() => db.close());
  const rows = () => db.prepare("SELECT * FROM rooms").all();
  const before = rows();
  f.at(start - 1); assert.equal(f.view().phase, "waiting");
  f.at(start); assert.equal(f.view().phase, "void");
  assert.deepEqual(f.view().winners, []); assert.equal(f.view().leaders, undefined);
  assert.deepEqual(rows(), before);
  assert.throws(f.join, { code: "DAILY_ROOM_LOCKED" });
  assert.throws(() => f.bid(host, 0), { code: "DAILY_AUCTION_INACTIVE" });
  assert.deepEqual(f.store.voidInsufficientParticipationRooms(), [f.room.id]);
  assert.equal(JSON.parse(rows()[0].info).voidAt, start);
  assert.deepEqual(f.store.listHistory({ actor: host }).rooms, []);
  assert.deepEqual(f.store.getLeaderboard({ actor: host }).entries, []);
});

for (const [format, duration, interval, seconds] of [["standard", 30, 60000, 120], ["rapid", 10, 30000, 60]]) {
  test(format + " minimum progression and player timers respect the hard room deadline", t => {
    const f = fixture(t, format); f.join(); f.at(start);
    assert.equal(f.view().nominationMinimumIntervalMs, interval);
    assert.equal(f.view().nominationMinimum, 1);
    f.at(start + interval - 1); assert.equal(f.view().nominationMinimum, 1);
    f.at(start + interval); assert.equal(f.view().nominationMinimum, 2);
    assert.equal(f.bid(host, 0, 2).auctions[0].endsAt, new Date(start + interval + seconds * 1000).toISOString());
    const end = start + duration * minute;
    f.at(end - 1);
    const price = f.view().nominationMinimum;
    assert.equal(f.bid(guest, 1, price).auctions[0].endsAt, new Date(end).toISOString());
    f.at(end);
    assert.throws(() => f.bid(host, 2, 40), { code: "DAILY_AUCTION_INACTIVE" });
    assert.equal(f.view().phase, "locked");
    assert.deepEqual(f.view().auctions, []);
    assert.equal(auctionEnd({ scheduledStartsAt: start, plannedAuctionEndsAt: end + minute,
      firstGameAt: end + minute, auctionFormat: format }), end);
  });
}

test("the final roster-covering bid immediately settles all uncontested lots at submitted prices", t => {
  const f = fixture(t); f.join(); f.at(start);
  for (const id of [0, 1, 2, 3, 4, 25, 26]) f.bid(host, id);
  for (const id of [5, 6, 7, 8, 27, 28]) f.bid(guest, id);
  assert.equal(f.view().phase, "auction");
  f.at(start + 1000);
  const closed = f.bid(guest, 9, 4);
  assert.equal(closed.phase, "locked");
  assert.equal(closed.auctionEndsAt, new Date(start + 1000).toISOString());
  assert.deepEqual(closed.members.map(member => [member.roster.length, member.spent]), [[7, 7], [7, 10]]);
  assert.deepEqual(closed.auctions, []);
  assert.equal(closed.members[1].roster.find(player => player.id === "9").price, 4);
});

test("different final positional needs settle immediately once both bids are in", t => {
  const f = fixture(t); f.join(); f.at(start);
  for (const id of [0, 1, 2, 3, 4, 25]) f.bid(host, id);
  for (const id of [5, 6, 27, 28, 29, 30]) f.bid(guest, id);
  f.at(start + 2 * minute);
  assert.equal(f.view().members[0].roster.length, 6);
  assert.equal(f.view().bidLimits.F.maxAmount, 0);
  assert.equal(f.bid(host, 26, 3).phase, "auction");
  const result = f.bid(guest, 7, 3);
  assert.equal(result.phase, "locked");
  assert.deepEqual(result.members.map(member => member.roster.length), [7, 7]);
  assert.equal(result.auctionEndsAt, new Date(start + 2 * minute).toISOString());
});

test("losing bids never masquerade as completed rosters and offline status is irrelevant", t => {
  const f = fixture(t); f.join(); f.at(start);
  for (const id of [0, 1, 2, 3, 25, 26]) f.bid(host, id);
  for (const id of [5, 6, 7, 8, 27, 28]) f.bid(guest, id);
  f.bid(host, 4, 2); f.bid(guest, 4, 1);
  assert.equal(f.view().phase, "auction");
  assert.equal(f.view().auctions.length, 13);
  f.at(start + 2 * minute);
  assert.deepEqual(f.view().members.map(member => member.roster.length), [7, 6]);
  assert.equal(f.bid(guest, 9, 3).phase, "locked");
});

test("losing reservations that expire first cannot hide later competition for an older cheap lot", () => {
  const lot = (playerId, bids, elapsed = 120000) => ({ playerId: String(playerId), endsAt: start + elapsed, minimumBid: 1, bids });
  const bid = (actor, amount) => ({ userId: actor.id, amount });
  const room = { id: "released-cap", name: "Released cap", members: [host, guest], capacity: 2, commissionerId: host.id,
    date: slate.date, firstGameAt: slate.firstGameAt, scheduledStartsAt: start,
    biddingStartsAt: start, biddingVersion: "minute-floor-v1", winners: [], scores: {},
    lots: [lot(0, [bid(host, 93)]), ...[5, 6, 7, 25, 26].map(id => lot(id, [bid(guest, 1)])),
      lot(8, [bid(guest, 3), bid(host, 2)], 150000), lot(9, [bid(guest, 1)], 170000)] };
  const before = structuredClone(room);
  assert.equal(roomView(room, slate, host, start + 140000).bidLimits.F.maxAmount, 1);
  assert.equal(settleUncontested(room, slate, start + 140000), false);
  assert.deepEqual(room, before, "the earlier losing reservation must expire without closing the later lot");
  const released = roomView(room, slate, host, start + 150000);
  assert.equal(released.nominationMinimum, 3); assert.equal(released.bidLimits.F.maxAmount, 2);
  placeBid(room, slate, host, "9", 2, start + 150000);
  assert.equal(room.lots.at(-1).bids.at(-1).amount, 2, "released cap may outbid an old $1 lot despite the $3 nomination floor");
});

test("colors cycle all twelve; names are atomic, per creator/day, retry-safe and persistent", t => {
  const f = fixture(t, "standard", { file: true });
  const views = [f.room];
  for (let index = 1; index < 25; index++) views.push(f.store.createRoom({ ...f.input, name: "Preview ☕", nameIsDefault: true, requestId: "r-" + index }));
  assert.deepEqual(views.slice(0, 12).map(room => room.outlineColour), ROOM_COLOURS);
  assert.deepEqual(views.slice(12, 24).map(room => room.outlineColour), ROOM_COLOURS);
  assert.equal(views[24].outlineColour, ROOM_COLOURS[0]);
  assert.equal(views[1].name, "Graemo's Wednesday 2nd Room ☕");
  assert.equal(views[10].name, "Graemo's Wednesday 11th Room ☕");
  assert.equal(views[21].name, "Graemo's Wednesday 22nd Room ☕");
  const classicReplay = f.store.createRoom({ ...f.input, name: "Stale suggestion 🍺", nameIsDefault: true, requestId: "r-1" });
  assert.equal(classicReplay.id, views[1].id);
  assert.equal(classicReplay.name, views[1].name);
  assert.equal(f.store.creationDefaults({ actor: host }).ordinal, 26);
  assert.equal(f.store.creationDefaults({ actor: guest }).ordinal, 1);
  const rapidInput = { ...f.input, actor: guest, auctionFormat: "rapid", nameIsDefault: true, requestId: "rapid-first" };
  const other = f.store.createRoom({ ...rapidInput, name: "Someone else's 999th Room 🏎️ " });
  assert.equal(other.name, "Guest's Room 🏎️", "only the approved emoji comes from the preview");
  const replay = f.store.createRoom({ ...rapidInput, name: "New preview 🚀" });
  assert.equal(replay.id, other.id);
  assert.equal(replay.name, other.name, "retries retain the saved name even if the preview changes");
  const rapidRooms = RAPID_ROOM_EMOJIS.map((emoji, index) => f.store.createRoom({ ...rapidInput,
    name: "Preview " + emoji + " ", requestId: "rapid-" + index }));
  assert.deepEqual(rapidRooms.map(room => room.name), RAPID_ROOM_EMOJIS.map((emoji, index) => "Guest's " + (index + 2) + ({ 2: "nd", 3: "rd" }[index + 2] || "th") + " Room " + emoji));
  for (const [index, name] of ["Old preview", "Preview 🍔", "Preview 🚀 extra", "Preview🚀"].entries()) {
    const generated = f.store.createRoom({ ...rapidInput, name, requestId: "rapid-fallback-" + index });
    assert.ok(generated.name.startsWith("Guest's "));
    assert.ok(RAPID_ROOM_EMOJIS.some(emoji => generated.name.endsWith(" Room " + emoji)), "invalid preview suffixes fall back to the approved pool");
  }
  const custom = f.store.createRoom({ ...rapidInput, name: "My custom name 🍔", nameIsDefault: false, requestId: "rapid-custom" });
  assert.equal(custom.name, "My custom name 🍔");
  const reopened = createDailyStore({ filename: f.filename, clock: () => start - 1, existingOnly: true });
  try {
    const saved = reopened.getRoom({ actor: guest, roomId: other.id });
    assert.equal(saved.outlineColour, other.outlineColour);
    assert.equal(saved.name, other.name);
    for (const room of rapidRooms) assert.equal(reopened.getRoom({ actor: guest, roomId: room.id }).name, room.name);
    assert.equal(reopened.getRoom({ actor: host, roomId: views[1].id }).name, views[1].name);
    assert.equal(reopened.getRoom({ actor: host, roomId: f.room.id }).name, "Room", "existing room names remain unchanged");
  }
  finally { reopened.close(); }
  f.at(start + 24 * 60 * minute);
  assert.equal(f.store.creationDefaults({ actor: host }).ordinal, 1);
});

test("Classic names preserve approved food emojis and use Vancouver weekdays within the length limit", () => {
  assert.equal(CLASSIC_ROOM_EMOJIS.length, 124);
  assert.equal(new Set(CLASSIC_ROOM_EMOJIS).size, 124);
  for (const emoji of CLASSIC_ROOM_EMOJIS) {
    assert.equal(defaultRoomName("Graemo", 1, "standard", "Preview " + emoji, start), "Graemo's Wednesday Room " + emoji);
  }
  for (const preview of ["Preview", "Preview 🦀", "Preview 🍄", "Preview 🥄", "Preview 🍺 extra", "Preview🍺"]) {
    const name = defaultRoomName("Graemo", 1, "standard", preview, start);
    assert.ok(CLASSIC_ROOM_EMOJIS.some(emoji => name === "Graemo's Wednesday Room " + emoji));
  }
  assert.equal(defaultRoomName("Graemo", 1, "standard", "Preview 🍺", "2026-12-03T06:59:59Z"), "Graemo's Wednesday Room 🍺");
  assert.equal(defaultRoomName("Graemo", 1, "standard", "Preview 🍺", "2026-12-03T07:00:00Z"), "Graemo's Thursday Room 🍺");
  for (const value of [undefined, null, "invalid", NaN, Infinity, 1e20]) {
    assert.equal(defaultRoomName("Graemo", 1, "standard", "Preview 🍺", value), "Graemo's Room 🍺");
  }
  const long = defaultRoomName("A".repeat(100), 22, "standard", "Preview 🍄‍🟫", start);
  assert.equal(long.length, 60);
  assert.ok(long.endsWith("'s Wednesday 22nd Room 🍄‍🟫"));
});

test("Classic creation names use the auction day rather than creation or slate day", t => {
  const f = fixture(t);
  f.at(start - 24 * 60 * minute); // Tuesday creation, Wednesday auction, Thursday slate.
  const thursdaySlate = { ...slate, date: "2026-12-03", firstGameAt: start + 24 * 60 * minute };
  const scheduled = f.store.createRoom({ ...f.input, slate: thursdaySlate, name: "Forged Tuesday Room 🍺", nameIsDefault: true });
  assert.equal(scheduled.name, "Graemo's Wednesday Room 🍺");
  const fallback = f.store.createRoom({ ...f.input, scheduledStartsAt: undefined,
    slate: { ...thursdaySlate, firstGameAt: Date.parse("2026-12-03T07:15:00Z") }, name: "Preview 🌭", nameIsDefault: true });
  assert.equal(fallback.name, "Graemo's Wednesday 2nd Room 🌭", "the default start is Wednesday 23:45, before Thursday's puck drop");
  const practice = f.store.createRoom({ ...f.input, mode: "practice", scheduledStartsAt: undefined,
    slate: { ...slate, date: "2026-12-01" }, name: "Preview 🧋", nameIsDefault: true });
  assert.equal(practice.name, "Graemo's Tuesday 3rd Room 🧋", "practice uses its immediate auction start");
});

test("creation-default reads do not initialize a missing store", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-default-read-")), filename = path.join(dir, "missing.sqlite");
  const service = createDailyService({ filename, clock: () => start - minute, feed: { getSchedule: async () => null } });
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await service.lobby({ actor: host })).creationDefaults.ordinal, 1);
  assert.equal(fs.existsSync(filename), false);
});

test("a midnight crossing during creation uses one captured Pacific date for the daily ordinal", t => {
  const midnight = Date.parse("2026-12-02T07:00:00Z"); // The shared calendar's permanent Pacific offset.
  let reads = 0;
  const store = createDailyStore({ filename: ":memory:", clock: () => reads++ === 0 ? midnight - 1 : midnight });
  t.after(() => store.close());
  const created = store.createRoom({ actor: host, name: "Preview", nameIsDefault: true, capacity: 2, slate, scheduledStartsAt: start });
  assert.equal(created.creationOrdinal, 1);
  assert.deepEqual(store.creationDefaults({ actor: host }), { date: "2026-12-02", ordinal: 1 });
});

test("an active saved lot cannot run past a hard deadline; reads are pure and finalization preserves clipped results", () => {
  const deadline = start + 10 * minute;
  const room = { id: "saved", name: "Saved", members: [host, guest], capacity: 2, commissionerId: host.id,
    date: slate.date, firstGameAt: deadline + minute, scheduledStartsAt: start, plannedAuctionEndsAt: deadline + minute,
    auctionFormat: "rapid", biddingStartsAt: start, biddingVersion: "minute-floor-v1", winners: [], scores: {},
    lots: [host, guest].map((actor, index) => ({ playerId: String(index), endsAt: deadline + minute,
      bids: [{ userId: actor.id, amount: 20 }] })) };
  const before = structuredClone(room), view = roomView(room, slate, host, deadline);
  assert.equal(view.phase, "locked"); assert.deepEqual(view.auctions, []);
  assert.deepEqual(view.members.map(member => member.roster.length), [1, 1]);
  assert.deepEqual(room, before);
  scoreRoom(room, { "0": 100, "1": 200 }, true, false, deadline);
  assert(room.lots.every(lot => lot.endsAt === deadline));
  assert.equal(auctionEnd(room), deadline, "newly finalized rooms retain their effective hard deadline");
  assert.equal(roomView(room, slate, host, deadline).members[1].roster[0].price, 20);
  assert.equal(room.winners[0].id, guest.id);
  const legacySolo = { ...before, members: [host], lots: [before.lots[0]] };
  const soloView = roomView(legacySolo, slate, host, start + 1);
  assert.equal(soloView.phase, "void"); assert.deepEqual(soloView.auctions, []);
});

async function race(filename, now, jobs) {
  const barrier = new SharedArrayBuffer(4), workers = jobs.map(job => {
    const worker = new Worker(`
      const { parentPort, workerData: input } = require("node:worker_threads");
      const { createDailyStore } = require(input.modulePath);
      const store = createDailyStore({ filename: input.filename, clock: () => input.now, existingOnly: true });
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(input.barrier), 0, 0);
      try { parentPort.postMessage({ value: store[input.job.method](input.job.input) }); }
      catch (error) { parentPort.postMessage({ error: error.code || error.message }); }
      finally { store.close(); }
    `, { eval: true, workerData: { filename, now, job, barrier, modulePath: require.resolve("../../src/daily/createDailyStore") } });
    return {
      ready: new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); }),
      result: new Promise((resolve, reject) => { worker.on("message", value => { if (value !== "ready") resolve(value); }); worker.once("error", reject); }),
      exited: new Promise(resolve => worker.once("exit", resolve)),
    };
  });
  await Promise.all(workers.map(worker => worker.ready));
  Atomics.store(new Int32Array(barrier), 0, 1); Atomics.notify(new Int32Array(barrier), 0);
  const results = await Promise.all(workers.map(worker => worker.result));
  await Promise.all(workers.map(worker => worker.exited));
  assert(results.every(result => result.value), JSON.stringify(results));
  return results.map(result => result.value);
}

test("simultaneous creations allocate different daily ordinals and consecutive colors", async t => {
  const f = fixture(t, "standard", { file: true });
  const results = await race(f.filename, start - minute, ["one", "two"].map(requestId => ({ method: "createRoom",
    input: { ...f.input, requestId, nameIsDefault: true } })));
  assert.deepEqual(results.map(room => room.creationOrdinal).sort(), [2, 3]);
  assert.deepEqual(new Set(results.map(room => room.outlineColour)), new Set(["green", "red"]));
  assert.equal(new Set(results.map(room => room.name)).size, 2);
  assert.equal(f.store.creationDefaults({ actor: host }).ordinal, 4);
});

test("concurrent final bids settle once at their prices and expose post-auction leaders only", async t => {
  const f = fixture(t, "standard", { file: true }); f.join(); f.at(start);
  for (const id of [0, 1, 2, 3, 4, 25]) f.bid(host, id);
  for (const id of [5, 6, 7, 8, 9, 27]) f.bid(guest, id);
  assert.equal(f.store.listRooms({ actor: host })[0].leaders, undefined);
  f.at(start + 1000);
  const results = await race(f.filename, start + 1000, [[host, "26"], [guest, "28"]].map(([actor, playerId]) => ({
    method: "bid", input: { actor, roomId: f.room.id, playerId, amount: 3 } })));
  assert.deepEqual(results.map(room => room.phase).sort(), ["auction", "locked"]);
  assert.deepEqual(f.view().members.map(member => [member.roster.length, member.spent]), [[7, 9], [7, 9]]);
  assert.equal(f.bid(host, 26, 3).phase, "locked", "replayed final bid remains idempotent");
  f.store.updateScores({ roomId: f.room.id, final: false, pointsByPlayerId: { "0": 100, "5": 200 } });
  assert.deepEqual(f.store.listRooms({ actor: host })[0].leaders.map(leader => leader.id), [guest.id]);
});
