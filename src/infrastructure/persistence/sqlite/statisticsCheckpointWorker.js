const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { isMainThread, parentPort, workerData } = require("node:worker_threads");

function checkpoint(binding) {
  const { openExistingCheckpointDatabase } = require("../../database/connection");
  const { inspectStatisticsCheckpointBinding } = require("./createBackgroundStatisticsPersistence");
  const assert = require("node:assert/strict");
  assert(binding && path.isAbsolute(binding.databasePath));
  assert.equal(path.resolve(binding.databasePath), binding.databasePath);
  assert.equal(fs.realpathSync(binding.databasePath), binding.databasePath);
  const stat = fs.lstatSync(binding.databasePath, { bigint: true });
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n);
  assert.equal(stat.dev.toString(), binding.dev); assert.equal(stat.ino.toString(), binding.ino);
  let database;
  try {
    database = openExistingCheckpointDatabase({ databasePath: binding.databasePath });
    database.pragma("busy_timeout = 0");
    database.pragma("foreign_keys = ON");
    database.pragma("synchronous = FULL");
    database.pragma("wal_autocheckpoint = 0");
    database.pragma("cache_size = -2048");
    database.pragma("mmap_size = 0");
    database.pragma("trusted_schema = OFF");
    assert.equal(database.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(database.pragma("synchronous", { simple: true }), 2);
    assert.deepEqual(inspectStatisticsCheckpointBinding(database), binding);
    const started = performance.now();
    const rows = database.pragma("wal_checkpoint(PASSIVE)");
    const elapsedMs = performance.now() - started;
    assert.equal(rows.length, 1);
    const { busy, log, checkpointed } = rows[0];
    assert([busy, log, checkpointed].every(value => Number.isSafeInteger(value) && value >= 0));
    assert(busy <= 1 && checkpointed <= log);
    assert.deepEqual(inspectStatisticsCheckpointBinding(database), binding);
    return { busy, logFrames: log, checkpointedFrames: checkpointed, elapsedMs,
      workerHeapUsedBytes: process.memoryUsage().heapUsed, processRssBytes: process.memoryUsage().rss };
  } finally { database?.close(); }
}

if (!isMainThread && require.main === module) {
  try { parentPort.postMessage({ status: "checkpointed", result: checkpoint(workerData.binding) }); }
  catch { parentPort.postMessage({ status: "failed", code: "STATISTICS_CHECKPOINT_WORKER_FAILED" }); }
}

module.exports = { checkpoint };
