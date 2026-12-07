const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");
const Database = require("better-sqlite3");
const { createBackgroundStatisticsPersistence, inspectStatisticsCheckpointBinding,
  runStatisticsCheckpointInWorker } = require("../../src/infrastructure/persistence/sqlite/createBackgroundStatisticsPersistence");

function fixture(t, { baseline = 1000 } = {}) {
  const parent = fs.realpathSync(os.tmpdir()), root = fs.mkdtempSync(path.join(parent, "hundo-stat-checkpoint-"));
  const file = path.join(root, "source.sqlite3"), database = new Database(file);
  database.pragma("journal_mode=WAL"); database.pragma("synchronous=FULL"); database.pragma("foreign_keys=ON");
  database.pragma("user_version=87"); database.pragma(`wal_autocheckpoint=${baseline}`);
  database.exec("CREATE TABLE application_metadata(metadata_key TEXT PRIMARY KEY,metadata_value TEXT); CREATE TABLE records(id INTEGER PRIMARY KEY,payload BLOB); CREATE TABLE child(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES records(id) DEFERRABLE INITIALLY DEFERRED)");
  const metadata = database.prepare("INSERT INTO application_metadata VALUES(?,?)");
  metadata.run("database_id", "checkpoint-fixture"); metadata.run("environment_id", "test:checkpoint"); metadata.run("database_created_at", "2026-12-07T00:00:00.000Z");
  database.pragma("wal_checkpoint(TRUNCATE)");
  const results = [], events = [];
  const transaction = database.transaction(command => {
    database.prepare("INSERT INTO records VALUES(?,?)").run(command.id, command.payload || Buffer.from("fixture"));
    if (command.invalidChild) database.prepare("INSERT INTO child VALUES(?,?)").run(command.id, 999999);
    if (command.error) throw command.error;
    const result = { status: "succeeded", id: command.id }; results.push(result); return result;
  });
  const repository = { completeLiveRefresh: command => transaction.immediate(command) };
  const logger = { info: (event, fields) => events.push({ event, ...fields }), warn: (event, fields) => events.push({ event, ...fields }) };
  t.after(() => { if (database.open) database.close(); const actual = fs.realpathSync(root); assert(actual.startsWith(parent + path.sep)); fs.rmSync(actual, { recursive: true }); });
  return { root, file, database, repository, logger, results, events };
}
const complete = Object.freeze({ busy: 0, logFrames: 2, checkpointedFrames: 2, elapsedMs: 1 });
function controller() { const pending = []; return { pending, runCheckpoint: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) }; }
async function waitFor(predicate) { for (let count = 0; count < 20 && !predicate(); count++) await nextTurn(); assert(predicate(), "Expected checkpoint pass was not started"); }

test("commit runs before first await and overlapping completions share one restoring cycle", async t => {
  const state = fixture(t), control = controller(), writes = [];
  const observed = new Proxy(state.database, { get(target, key) { if (key === "pragma") return (sql, options) => { if (/^wal_autocheckpoint\s*=/.test(sql)) writes.push(sql); return target.pragma(sql, options); }; const value = target[key]; return typeof value === "function" ? value.bind(target) : value; } });
  const measuredCalls = [];
  const repository = { completeLiveRefresh(command) { const start = performance.now(); const result = state.repository.completeLiveRefresh(command); measuredCalls.push(performance.now() - start); return result; } };
  const api = createBackgroundStatisticsPersistence({ ...state, database: observed, repository }, control);
  const first = api.completeLiveRefresh({ id: 1 });
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 1);
  const second = api.completeLiveRefresh({ id: 2 });
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 2);
  assert.equal(control.pending.length, 1); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 0);
  control.pending[0].resolve(complete); await waitFor(() => control.pending.length === 2); control.pending[1].resolve(complete);
  const results = await Promise.all([first, second]); assert.equal(results[0], state.results[0]); assert.equal(results[1], state.results[1]);
  assert.deepEqual(writes, ["wal_autocheckpoint = 0", "wal_autocheckpoint = 1000"]);
  assert.equal(state.events.at(-1).committedRefreshes, 2); assert.equal(state.events.at(-1).autoCheckpointRestored, true);
  assert(Number.isFinite(state.events.at(-1).maxSynchronousPersistenceMs));
  assert(state.events.at(-1).maxSynchronousPersistenceMs >= Math.max(...measuredCalls));
  assert(state.events.at(-1).maxSynchronousPersistenceMs <= state.events.at(-1).elapsedMs);
});

test("transaction and deferred foreign-key errors retain rollback and restore the original positive value", async t => {
  const state = fixture(t, { baseline: 250 }), control = controller(), api = createBackgroundStatisticsPersistence(state, control);
  const original = new Error("transaction fixture failure");
  await assert.rejects(api.completeLiveRefresh({ id: 1, error: original }), error => error === original);
  await assert.rejects(api.completeLiveRefresh({ id: 2, invalidChild: true }), /FOREIGN KEY constraint/);
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 0);
  assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 250); assert.equal(control.pending.length, 0);
  assert.equal(state.database.pragma("foreign_keys", { simple: true }), 1); assert.equal(state.database.pragma("synchronous", { simple: true }), 2);
});

test("worker failure and throwing logger never reject a committed refresh and the next cycle can proceed", async t => {
  const state = fixture(t), control = controller();
  const api = createBackgroundStatisticsPersistence({ ...state, logger: { warn() { throw new Error("log failure"); }, info() { throw new Error("log failure"); } } }, control);
  const first = api.completeLiveRefresh({ id: 1 }), second = api.completeLiveRefresh({ id: 2 });
  control.pending[0].reject(Object.assign(new Error("worker failed"), { code: "STATISTICS_CHECKPOINT_DEADLINE_EXCEEDED" }));
  assert.equal((await first).id, 1); assert.equal((await second).id, 2); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000);
  const third = api.completeLiveRefresh({ id: 3 }); control.pending[1].resolve(complete); assert.equal((await third).id, 3);
});

test("a partial checkpoint gets at most two passes and remains a maintenance outcome", async t => {
  const state = fixture(t); let passes = 0;
  const api = createBackgroundStatisticsPersistence(state, { runCheckpoint: async () => { passes++; return { busy: 0, logFrames: 8, checkpointedFrames: 3, elapsedMs: 1 }; } });
  assert.equal((await api.completeLiveRefresh({ id: 1 })).id, 1); assert.equal(passes, 2);
  assert.equal(state.events.at(-1).code, "STATISTICS_CHECKPOINT_PARTIAL"); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000);
});

test("writes joining the second pass are not falsely reported fully checkpointed", async t => {
  const state = fixture(t), control = controller(), api = createBackgroundStatisticsPersistence(state, control);
  const first = api.completeLiveRefresh({ id: 1 }), second = api.completeLiveRefresh({ id: 2 });
  control.pending[0].resolve(complete); await waitFor(() => control.pending.length === 2);
  const third = api.completeLiveRefresh({ id: 3 }); control.pending[1].resolve(complete);
  await Promise.all([first, second, third]); assert.equal(control.pending.length, 2);
  assert.equal(state.events.at(-1).code, "STATISTICS_CHECKPOINT_PARTIAL"); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000);
});

test("unsupported outer transactions and unknown zero baselines are rejected before a managed write", async t => {
  const state = fixture(t), api = createBackgroundStatisticsPersistence(state, { runCheckpoint: async () => complete });
  state.database.exec("BEGIN IMMEDIATE");
  await assert.rejects(api.completeLiveRefresh({ id: 1 }), { code: "STATISTICS_CHECKPOINT_OUTER_TRANSACTION" });
  assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000); state.database.exec("ROLLBACK");
  state.database.pragma("wal_autocheckpoint=0"); await assert.rejects(api.completeLiveRefresh({ id: 1 }), { code: "STATISTICS_CHECKPOINT_BASELINE_INVALID" });
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 0);
});

test("restoration failure preserves success but blocks another commit until the baseline is restored", async t => {
  const state = fixture(t); let refuse = true;
  const observed = new Proxy(state.database, { get(target, key) { if (key === "pragma") return (sql, options) => { if (refuse && sql === "wal_autocheckpoint = 1000") throw new Error("fixture restore refusal"); return target.pragma(sql, options); }; const value = target[key]; return typeof value === "function" ? value.bind(target) : value; } });
  const api = createBackgroundStatisticsPersistence({ ...state, database: observed }, { runCheckpoint: async () => complete });
  assert.equal((await api.completeLiveRefresh({ id: 1 })).id, 1); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 0);
  await assert.rejects(api.completeLiveRefresh({ id: 2 }), { code: "STATISTICS_CHECKPOINT_BASELINE_INVALID" });
  refuse = false; state.database.pragma("wal_autocheckpoint=1000"); assert.equal((await api.completeLiveRefresh({ id: 2 })).id, 2);
});

test("real fixed worker keeps parent timers responsive and preserves FULL, foreign keys and records", async t => {
  const state = fixture(t), api = createBackgroundStatisticsPersistence(state); let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5); t.after(() => clearInterval(timer));
  const result = await api.completeLiveRefresh({ id: 1, payload: Buffer.alloc(4 * 1024 * 1024, 7) }); clearInterval(timer);
  assert.equal(result.id, 1); assert(ticks >= 2); assert.equal(state.database.pragma("synchronous", { simple: true }), 2);
  assert.equal(state.database.pragma("foreign_keys", { simple: true }), 1); assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000);
  assert.equal(state.database.pragma("integrity_check", { simple: true }), "ok"); assert.deepEqual(state.database.pragma("foreign_key_check"), []);
  assert.equal(state.events.at(-1).event, "statistics.checkpoint.completed");
});

test("PASSIVE maintenance with a long reader is bounded and never turns commit success into failure", async t => {
  const state = fixture(t); state.database.prepare("INSERT INTO records VALUES(0,?)").run(Buffer.from("baseline"));
  const reader = new Database(state.file, { readonly: true, fileMustExist: true });
  try {
    reader.exec("BEGIN"); reader.prepare("SELECT * FROM records").all();
    const api = createBackgroundStatisticsPersistence(state), start = performance.now();
    assert.equal((await api.completeLiveRefresh({ id: 1, payload: Buffer.alloc(1024 * 1024, 3) })).id, 1);
    assert(performance.now() - start < 5000); assert.equal(state.events.at(-1).code, "STATISTICS_CHECKPOINT_PARTIAL");
    assert.equal(state.database.pragma("wal_autocheckpoint", { simple: true }), 1000); reader.exec("ROLLBACK");
  } finally { reader.close(); }
  const result = await runStatisticsCheckpointInWorker(inspectStatisticsCheckpointBinding(state.database)); assert.equal(result.logFrames, result.checkpointedFrames);
});

test("fixed worker deadline rejects its wait without changing parent durability", async t => {
  const state = fixture(t), binding = inspectStatisticsCheckpointBinding(state.database);
  const pending = runStatisticsCheckpointInWorker(binding, { deadlineMs: 1 });
  await assert.rejects(pending, { code: "STATISTICS_CHECKPOINT_DEADLINE_EXCEEDED" });
  await pending.workerExited;
  assert.equal(state.database.pragma("synchronous", { simple: true }), 2);
});

test("a separate actual worker checkpoints with a concurrent writer without changing its uncommitted data", async t => {
  const state = fixture(t), binding = inspectStatisticsCheckpointBinding(state.database);
  state.database.pragma("wal_autocheckpoint=0");
  state.database.prepare("INSERT INTO records VALUES(0,?)").run(Buffer.alloc(256 * 1024, 9));
  const writer = new Database(state.file); writer.pragma("busy_timeout=0"); writer.exec("BEGIN IMMEDIATE"); writer.prepare("INSERT INTO records VALUES(1,?)").run(Buffer.from("held"));
  const start = performance.now();
  try {
    const result = await runStatisticsCheckpointInWorker(binding, { deadlineMs: 1000 });
    assert.equal(result.busy, 0); assert(result.logFrames > 0); assert(result.checkpointedFrames <= result.logFrames);
    assert.equal(writer.prepare("SELECT COUNT(*) n FROM records").get().n, 2);
  }
  finally { writer.exec("ROLLBACK"); writer.close(); state.database.pragma("wal_autocheckpoint=1000"); }
  assert(performance.now() - start < 3000); assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 1);
  assert.equal(state.database.pragma("synchronous", { simple: true }), 2); assert.deepEqual(state.database.pragma("foreign_key_check"), []);
});

test("fixed worker rejects changed file identity before checkpointing", async t => {
  const state = fixture(t), binding = inspectStatisticsCheckpointBinding(state.database);
  await assert.rejects(runStatisticsCheckpointInWorker({ ...binding, ino: (BigInt(binding.ino) + 1n).toString() }), { code: "STATISTICS_CHECKPOINT_WORKER_FAILED" });
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 0);
});

test("an owned worker cannot be reused by a different same-path database binding", async t => {
  const state = fixture(t), binding = inspectStatisticsCheckpointBinding(state.database);
  const pending = runStatisticsCheckpointInWorker(binding);
  await assert.rejects(runStatisticsCheckpointInWorker({ ...binding, schemaVersion: binding.schemaVersion + 1 }), { code: "STATISTICS_CHECKPOINT_IDENTITY_INVALID" });
  assert.equal(runStatisticsCheckpointInWorker(binding), pending);
  const result = await pending; assert.equal(result.busy, 0);
});
