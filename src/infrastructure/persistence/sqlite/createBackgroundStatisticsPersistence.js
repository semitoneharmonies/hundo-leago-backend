const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { Worker } = require("node:worker_threads");
const { isDeepStrictEqual } = require("node:util");

const CHECKPOINT_DEADLINE_MS = 15_000;
const coordinators = new WeakMap();
const ownedWorkers = new Map();

function failure(code) {
  return Object.assign(new Error("Statistics checkpoint maintenance could not complete safely."), { code });
}

function inspectStatisticsCheckpointBinding(database) {
  const databasePath = database.name;
  if (!path.isAbsolute(databasePath) || path.resolve(databasePath) !== databasePath ||
      fs.realpathSync(databasePath) !== databasePath) throw failure("STATISTICS_CHECKPOINT_PATH_INVALID");
  const stat = fs.lstatSync(databasePath, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw failure("STATISTICS_CHECKPOINT_PATH_INVALID");
  const metadata = Object.fromEntries(database.prepare(
    "SELECT metadata_key, metadata_value FROM application_metadata WHERE metadata_key IN ('database_id','environment_id','database_created_at') ORDER BY metadata_key"
  ).all().map(row => [row.metadata_key, row.metadata_value]));
  for (const key of ["database_id", "environment_id", "database_created_at"]) {
    if (typeof metadata[key] !== "string" || !metadata[key].length || metadata[key].length > 256) {
      throw failure("STATISTICS_CHECKPOINT_IDENTITY_INVALID");
    }
  }
  const schemaVersion = database.pragma("user_version", { simple: true });
  const applicationId = database.pragma("application_id", { simple: true });
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || !Number.isSafeInteger(applicationId)) {
    throw failure("STATISTICS_CHECKPOINT_IDENTITY_INVALID");
  }
  return Object.freeze({ databasePath, dev: stat.dev.toString(), ino: stat.ino.toString(),
    schemaVersion, applicationId, metadata: Object.freeze(metadata) });
}

function runStatisticsCheckpointInWorker(binding, { deadlineMs = CHECKPOINT_DEADLINE_MS } = {}) {
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > CHECKPOINT_DEADLINE_MS) {
    return Promise.reject(failure("STATISTICS_CHECKPOINT_DEADLINE_INVALID"));
  }
  // A timed-out native SQLite call might not have exited yet. Keep its ownership
  // until actual exit; another maintenance cycle must not spawn an overlapping worker.
  const existing = ownedWorkers.get(binding.databasePath);
  if (existing) return isDeepStrictEqual(existing.binding, binding)
    ? existing.promise : Promise.reject(failure("STATISTICS_CHECKPOINT_IDENTITY_INVALID"));
  const entry = { binding: structuredClone(binding) };
  let recordExit;
  const workerExited = new Promise(resolve => { recordExit = resolve; });
  entry.promise = new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(path.join(__dirname, "statisticsCheckpointWorker.js"), {
        workerData: { binding },
        resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 1 },
      });
    } catch { recordExit(); reject(failure("STATISTICS_CHECKPOINT_WORKER_FAILED")); return; }
    entry.worker = worker;
    let settled = false, result = null, error = null;
    const finish = (problem, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (problem) reject(problem); else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(failure("STATISTICS_CHECKPOINT_DEADLINE_EXCEEDED"));
      // This bounds the parent's wait, not termination of an uninterruptible native call.
      void worker.terminate().catch(() => {});
      worker.unref();
    }, deadlineMs);
    worker.once("message", message => {
      if (message?.status === "checkpointed") result = message.result;
      else error = failure(/^STATISTICS_CHECKPOINT_[A-Z_]+$/.test(message?.code || "")
        ? message.code : "STATISTICS_CHECKPOINT_WORKER_FAILED");
    });
    worker.once("error", () => { error = failure("STATISTICS_CHECKPOINT_WORKER_FAILED"); });
    worker.once("exit", code => {
      if (ownedWorkers.get(binding.databasePath) === entry) ownedWorkers.delete(binding.databasePath);
      recordExit();
      finish(error || (code !== 0 || !result ? failure("STATISTICS_CHECKPOINT_WORKER_FAILED") : null), result);
    });
  });
  // Separate actual thread settlement from the bounded maintenance wait. This
  // exposes no Worker handle and never makes a timed-out caller wait for native I/O.
  Object.defineProperty(entry.promise, "workerExited", { value: workerExited });
  if (entry.worker) ownedWorkers.set(binding.databasePath, entry);
  return entry.promise;
}

function createBackgroundStatisticsPersistence({ database, repository, logger = console },
  { runCheckpoint = runStatisticsCheckpointInWorker } = {}) {
  if (!database?.prepare || typeof repository?.completeLiveRefresh !== "function" || typeof runCheckpoint !== "function") {
    throw new TypeError("Background statistics maintenance requires an existing SQLite connection and synchronous repository.");
  }
  const previous = coordinators.get(database);
  if (previous) {
    if (previous.repository !== repository || previous.runCheckpoint !== runCheckpoint) {
      throw new TypeError("A SQLite connection already has a different statistics checkpoint coordinator.");
    }
    return previous.api;
  }
  const binding = inspectStatisticsCheckpointBinding(database);
  const baseline = database.pragma("wal_autocheckpoint", { simple: true });
  if (!Number.isSafeInteger(baseline) || baseline < 1) throw failure("STATISTICS_CHECKPOINT_BASELINE_INVALID");
  const state = { cycle: null };
  function report(event, fields) { try { logger?.[event.endsWith("completed") ? "info" : "warn"]?.(event, fields); } catch {} }
  function assertConnection() {
    if (database.inTransaction) throw failure("STATISTICS_CHECKPOINT_OUTER_TRANSACTION");
    if (!database.open || database.pragma("foreign_keys", { simple: true }) !== 1 ||
        database.pragma("synchronous", { simple: true }) !== 2 || database.pragma("journal_mode", { simple: true }) !== "wal") {
      throw failure("STATISTICS_CHECKPOINT_DURABILITY_INVALID");
    }
  }
  function restore(cycle) {
    try {
      database.pragma(`wal_autocheckpoint = ${baseline}`);
      if (database.pragma("wal_autocheckpoint", { simple: true }) !== baseline) throw failure("STATISTICS_CHECKPOINT_RESTORE_FAILED");
      cycle.restored = true;
    } catch {
      cycle.code = "STATISTICS_CHECKPOINT_RESTORE_FAILED"; cycle.restored = false;
      report("statistics.checkpoint.restore_failed", { code: cycle.code, priorAutoCheckpoint: baseline });
    }
    // A later managed call must observe the original positive baseline before
    // it may begin another cycle, including after any restoration failure.
  }
  async function maintain(cycle) {
    try {
      for (let pass = 0; pass < 2; pass++) {
        const remaining = Math.floor(CHECKPOINT_DEADLINE_MS - (performance.now() - cycle.started));
        if (remaining < 1) throw failure("STATISTICS_CHECKPOINT_DEADLINE_EXCEEDED");
        const generation = cycle.commits;
        const result = await runCheckpoint(binding, { deadlineMs: remaining });
        if (![result?.busy, result?.logFrames, result?.checkpointedFrames].every(value => Number.isSafeInteger(value) && value >= 0) ||
            result.busy > 1 || result.checkpointedFrames > result.logFrames) throw failure("STATISTICS_CHECKPOINT_RESULT_INVALID");
        cycle.passes.push({ busy: result.busy, logFrames: result.logFrames,
          checkpointedFrames: result.checkpointedFrames, elapsedMs: result.elapsedMs });
        cycle.partial = result.busy !== 0 || result.logFrames !== result.checkpointedFrames || cycle.commits !== generation;
        if (!cycle.partial) break;
      }
      if (cycle.partial) cycle.code = "STATISTICS_CHECKPOINT_PARTIAL";
    } catch (error) {
      cycle.code = /^STATISTICS_CHECKPOINT_[A-Z_]+$/.test(error?.code || "") ? error.code : "STATISTICS_CHECKPOINT_WORKER_FAILED";
    } finally {
      restore(cycle);
      if (state.cycle === cycle) state.cycle = null;
      report(cycle.code ? "statistics.checkpoint.maintenance_failed" : "statistics.checkpoint.completed", {
        code: cycle.code, committedRefreshes: cycle.commits, elapsedMs: performance.now() - cycle.started,
        maxSynchronousPersistenceMs: cycle.maxSynchronousPersistenceMs,
        passes: cycle.passes, priorAutoCheckpoint: baseline, autoCheckpointRestored: cycle.restored,
      });
    }
  }
  const api = Object.freeze({ async completeLiveRefresh(command) {
    assertConnection();
    let cycle = state.cycle;
    const created = !cycle;
    if (cycle && database.pragma("wal_autocheckpoint", { simple: true }) !== 0) throw failure("STATISTICS_CHECKPOINT_BASELINE_INVALID");
    if (created) {
      if (database.pragma("wal_autocheckpoint", { simple: true }) !== baseline) throw failure("STATISTICS_CHECKPOINT_BASELINE_INVALID");
      cycle = { started: performance.now(), commits: 0, maxSynchronousPersistenceMs: 0, passes: [], code: null, partial: false, restored: false, promise: null };
      try {
        database.pragma("wal_autocheckpoint = 0");
        if (database.pragma("wal_autocheckpoint", { simple: true }) !== 0) throw failure("STATISTICS_CHECKPOINT_BASELINE_INVALID");
      } catch (error) { restore(cycle); throw error; }
      state.cycle = cycle;
    }
    let result;
    const persistenceStarted = performance.now();
    try {
      // No queue, worker dispatch or await may precede this synchronous call:
      // the service's existing lease authorization must still cover the commit.
      result = repository.completeLiveRefresh(command);
    } catch (error) {
      if (created) { restore(cycle); state.cycle = null; }
      throw error;
    } finally {
      cycle.maxSynchronousPersistenceMs = Math.max(cycle.maxSynchronousPersistenceMs, performance.now() - persistenceStarted);
    }
    cycle.commits++;
    if (!cycle.promise) cycle.promise = maintain(cycle);
    await cycle.promise;
    // Maintenance failures occur after the transaction committed. Returning the
    // original result prevents the service from rejecting/retrying that refresh.
    return result;
  } });
  coordinators.set(database, { repository, runCheckpoint, api });
  return api;
}

module.exports = { createBackgroundStatisticsPersistence, inspectStatisticsCheckpointBinding,
  runStatisticsCheckpointInWorker, CHECKPOINT_DEADLINE_MS };
