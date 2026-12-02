"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { Worker } = require("node:worker_threads");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { WINNER_COMMENTS, createWinnerCommentCycle } = require("../../src/daily/dailyWinnerComments");
const minute = 60_000, day = 86_400_000, start = Date.parse("2026-12-01T19:30:00Z");
const host = { id: "host", name: "Host" }, guest = { id: "guest", name: "Guest" };
const slate = { date: "2026-12-01", firstGameAt: start + 30 * minute,
  players: ["1", "2"].map(id => ({ id, name: "Skater " + id, position: "F", team: "VAN", opponent: "SEA" })) };
function room(id, winners, extra = {}) { return { id, date: "2026-12-01", finishedAt: start, winners, ...extra }; }
function comments(value) { return value.winners.map(winner => winner.comment); }
function assertCycles(values) {
  for (let index = 0; index < values.length; index += 41) {
    const cycle = values.slice(index, index + 41);
    assert.equal(new Set(cycle).size, cycle.length, "No repeat before all 41 lines are used");
    assert.ok(cycle.every(value => WINNER_COMMENTS.includes(value)));
    if (index && cycle.length) assert.notEqual(values[index - 1], values[index], "No immediate boundary repeat");
  }
}
function fixture(t, count = 1) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-comment-cycle-"));
  const filename = path.join(directory, "daily.sqlite3");
  let now = start - day;
  const options = { filename, clock: () => now };
  let store = createDailyStore(options);
  const ids = Array.from({ length: count }, (_, index) => {
    const value = store.createRoom({ actor: host, name: "Room " + index, capacity: 2, slate, scheduledStartsAt: start });
    store.joinRoom({ actor: guest, roomId: value.id });
    return value.id;
  });
  now = start;
  for (const roomId of ids) {
    store.bid({ actor: host, roomId, playerId: "1", amount: 1 });
    store.bid({ actor: guest, roomId, playerId: "2", amount: 1 });
  }
  now = start + 30 * minute;
  const db = new DatabaseSync(filename), otherStores = [];
  const info = id => JSON.parse(db.prepare("SELECT info FROM rooms WHERE id=?").get(id).info);
  t.after(() => {
    for (const other of otherStores) other.close(); db.close(); store.close();
    assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { filename, ids, db, info, get store() { return store; }, at(value) { now = value; },
    finish(id, activeStore = store) { activeStore.updateScores({ roomId: id, final: true, pointsByPlayerId: { "1": 0, "2": 0 } }); return info(id); },
    edit(id, change) {
      const value = info(id); change(value);
      const play = JSON.parse(db.prepare("SELECT play FROM rooms WHERE id=?").get(id).play);
      if (Number.isSafeInteger(value.finishedAt)) for (const lot of play.lots) lot.endsAt = Math.min(lot.endsAt, value.finishedAt);
      db.prepare("UPDATE rooms SET info=?,play=? WHERE id=?").run(JSON.stringify(value), JSON.stringify(play), id);
    },
    reopen() { store.close(); store = createDailyStore({ ...options, existingOnly: true }); },
    another() { const value = createDailyStore({ ...options, existingOnly: true }); otherStores.push(value); return value; },
  };
}

test("random draws use all 41 lines before reset, avoid boundary repeats and keep large ties as distinct as possible", () => {
  const cycle = createWinnerCommentCycle([], { randomIndex: () => 0 });
  const first = cycle.assign(room("first", Array.from({ length: 40 }, (_, id) => ({ id: String(id) }))));
  const tied = cycle.assign(room("tie", Array.from({ length: 8 }, (_, id) => ({ id: String(id) }))));
  assert.equal(first.winnerCommentCycle.firstDraw, 1); assert.equal(tied.winnerCommentCycle.firstDraw, 41);
  assert.equal(new Set(comments(tied)).size, 8);
  const rest = cycle.assign(room("rest", Array.from({ length: 76 }, (_, id) => ({ id: String(id) }))));
  assertCycles([...comments(first), ...comments(tied), ...comments(rest)]);
  assert.equal(new Set(comments(rest).slice(0, 41)).size, 41);
  const enormous = createWinnerCommentCycle([], { randomIndex: () => 0 })
    .assign(room("large", Array.from({ length: 90 }, (_, id) => ({ id: String(id) }))));
  assertCycles(comments(enormous));
});

test("legacy collisions and missing lines share a stable rotation while unique saved lines remain intact", () => {
  const records = [room("a", [{ id: "missing" }]),
    room("b", [{ id: "one", comment: WINNER_COMMENTS[0] }]),
    room("c", [{ id: "duplicate", comment: WINNER_COMMENTS[0] }]),
    room("d", [{ id: "unique", comment: WINNER_COMMENTS[1] }])];
  const before = JSON.stringify(records), cycle = createWinnerCommentCycle(records);
  const mapped = records.flatMap(record => comments(cycle.project(record)));
  assertCycles(mapped); assert.equal(mapped[1], WINNER_COMMENTS[0]); assert.equal(mapped[3], WINNER_COMMENTS[1]);
  const next = room("new", [{ id: "next" }], { finishedAt: start - day });
  Object.assign(next, cycle.assign(next));
  const replay = createWinnerCommentCycle([next, ...records.slice().reverse()]);
  assert.deepEqual(records.flatMap(record => comments(replay.project(record))), mapped);
  assert.deepEqual(comments(replay.project(next)), comments(next));
  assert.equal(JSON.stringify(records), before, "Legacy repair is display-only");
  const complete = [...records, next];
  for (let index = 0; index < 43; index++) {
    const nextCycle = createWinnerCommentCycle(complete, { randomIndex: () => 0 });
    const added = room("next-" + index, [{ id: "a" }, { id: "b" }], { finishedAt: start - index });
    Object.assign(added, nextCycle.assign(added)); complete.push(added);
    const displayed = createWinnerCommentCycle(complete.slice().reverse());
    assert.deepEqual(records.flatMap(record => comments(displayed.project(record))), mapped);
    for (const saved of complete.slice(records.length)) assert.deepEqual(comments(displayed.project(saved)), comments(saved));
  }
});

test("saved custom text stays exact without consuming any approved catalog line", () => {
  const historical = room("custom", [{ id: "winner", comment: "Saved custom text." }]);
  const cycle = createWinnerCommentCycle([historical], { randomIndex: () => 0 });
  assert.deepEqual(comments(cycle.project(historical)), ["Saved custom text."]);
  const next = cycle.assign(room("new", Array.from({ length: 41 }, (_, id) => ({ id: String(id) }))));
  assert.equal(next.winnerCommentCycle.firstDraw, 2);
  assert.deepEqual(new Set(comments(next)), new Set(WINNER_COMMENTS));
});

test("two stores serialize global draws, restart preserves them, and clock reversal cannot reorder new results", t => {
  const f = fixture(t, 43), other = f.another();
  const finished = [];
  for (let index = 0; index < f.ids.length; index++) {
    f.at(start + 60 * minute - index); // Deliberately decreasing timestamps, including tied winners.
    const saved = f.finish(f.ids[index], index % 2 ? other : f.store);
    assert.deepEqual(saved.winnerCommentCycle, { version: 1, firstDraw: 2 * index + 1 });
    assert.notEqual(...comments(saved));
    finished.push(saved);
    if (index === 20) f.reopen();
  }
  assertCycles(finished.flatMap(comments));
  for (const saved of finished) {
    assert.deepEqual(comments(f.store.getRoom({ roomId: saved.id, actor: host })), comments(saved));
    assert.equal(Object.hasOwn(f.store.getRoom({ roomId: saved.id, actor: host }), "winnerCommentCycle"), false);
    assert.deepEqual(f.finish(saved.id), saved, "Finishing again never rerolls or advances the cycle");
  }
});

test("failed finalization consumes no persisted draw and partial/void outcomes consume none", t => {
  const f = fixture(t, 4), first = f.finish(f.ids[0]);
  f.db.exec("CREATE TRIGGER reject_comment BEFORE UPDATE OF info ON rooms BEGIN SELECT RAISE(ABORT,'reject finish'); END");
  const before = f.db.prepare("SELECT * FROM rooms ORDER BY id").all();
  assert.throws(() => f.finish(f.ids[1]), /reject finish/);
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms ORDER BY id").all(), before);
  f.db.exec("DROP TRIGGER reject_comment"); f.reopen();
  f.store.updateScores({ roomId: f.ids[2], final: false, pointsByPlayerId: {} });
  assert.equal(f.info(f.ids[2]).winnerCommentCycle, undefined);
  f.store.updateScores({ roomId: f.ids[3], final: true, voided: true });
  assert.equal(f.info(f.ids[3]).winnerCommentCycle, undefined);
  const second = f.finish(f.ids[1]);
  assert.equal(second.winnerCommentCycle.firstDraw, 3);
  assertCycles([...comments(first), ...comments(second)]);
});

test("simultaneous finalizations read the cycle under the SQLite write lock", { timeout: 20000 }, async t => {
  const f = fixture(t, 21), history = f.ids.slice(0, 19).map(id => f.finish(id));
  const barrier = new SharedArrayBuffer(4), workers = [];
  function contender(roomId) {
    const worker = new Worker(`
      const { parentPort, workerData: p } = require('node:worker_threads');
      const { createDailyStore } = require(p.modulePath);
      const store = createDailyStore({ filename: p.filename, existingOnly: true, clock: () => p.now });
      parentPort.postMessage('ready'); Atomics.wait(new Int32Array(p.barrier),0,0);
      try { store.updateScores({ roomId:p.roomId,final:true,pointsByPlayerId:{"1":0,"2":0} }); parentPort.postMessage('finished'); }
      catch(error) { parentPort.postMessage(error.message); }
      finally { store.close(); }
    `, { eval: true, workerData: { barrier, now: start + 60 * minute, roomId, filename: f.filename,
      modulePath: require.resolve("../../src/daily/createDailyStore") } });
    workers.push(worker);
    return { ready: new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); }),
      done: new Promise((resolve, reject) => { worker.on("message", value => { if (value !== "ready") resolve(value); }); worker.once("error", reject); }),
      exited: new Promise(resolve => worker.once("exit", resolve)) };
  }
  try {
    const contenders = f.ids.slice(19).map(contender);
    await Promise.all(contenders.map(value => value.ready));
    Atomics.store(new Int32Array(barrier), 0, 1); Atomics.notify(new Int32Array(barrier), 0);
    assert.deepEqual(await Promise.all(contenders.map(value => value.done)), ["finished", "finished"]);
    assert.deepEqual(await Promise.all(contenders.map(value => value.exited)), [0, 0]);
    const raced = f.ids.slice(19).map(f.info).sort((a, b) => a.winnerCommentCycle.firstDraw - b.winnerCommentCycle.firstDraw);
    assert.deepEqual(raced.map(value => value.winnerCommentCycle.firstDraw), [39, 41]);
    assertCycles([...history, ...raced].flatMap(comments));
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
});

test("legacy mapping includes archived/practice history and is identical across pagination, direct rooms and recent winners without writes", t => {
  const f = fixture(t, 24);
  f.ids.forEach((id, index) => {
    f.finish(id);
    f.edit(id, value => {
      delete value.winnerCommentCycle;
      value.finishedAt = start + index;
      if (index === 0) { value.closed = true; value.mode = "practice"; value.finishedAt = start - 2 * day; }
      for (const winner of value.winners) winner.comment = WINNER_COMMENTS[0];
    });
  });
  const before = f.db.prepare("SELECT * FROM rooms ORDER BY id").all();
  const version = f.db.prepare("PRAGMA data_version").get().data_version;
  const recent = new Map(f.store.listRecentWinners({ actor: host }).rooms.map(value => [value.id, comments(value)]));
  assert.equal(recent.has(f.ids[0]), false);
  const full = f.store.listHistory({ actor: host, query: { limit: "50" } }).rooms;
  const pages = Array.from({ length: 24 }, (_, offset) => f.store.listHistory({ actor: host, query: { limit: "1", offset: String(offset) } }).rooms[0]);
  assert.deepEqual(pages.map(comments), full.map(comments));
  const byId = new Map(full.map(value => [value.id, comments(value)]));
  assertCycles(f.ids.flatMap(id => byId.get(id)));
  for (const id of f.ids) {
    assert.deepEqual(comments(f.store.getHistoryRoom({ actor: host, roomId: id })), byId.get(id));
    if (id !== f.ids[0]) {
      assert.deepEqual(comments(f.store.getRoom({ actor: host, roomId: id })), byId.get(id));
      assert.deepEqual(recent.get(id), byId.get(id));
    }
  }
  f.reopen();
  assert.deepEqual(f.store.listHistory({ actor: host, query: { limit: "50" } }).rooms.map(comments), full.map(comments));
  assert.deepEqual(f.db.prepare("SELECT * FROM rooms ORDER BY id").all(), before);
  assert.equal(f.db.prepare("PRAGMA data_version").get().data_version, version);
});
