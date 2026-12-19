"use strict";
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { randomUUID } = require("node:crypto");
const Database = require("better-sqlite3");
const { configureDatabase } = require("../infrastructure/database/connection");
const { createSqliteProviderResultCorrectionRepository } = require("../infrastructure/persistence/sqlite/SqliteProviderResultCorrectionRepository");
const { createSqliteMatchupScoringRepository } = require("../infrastructure/persistence/sqlite/SqliteMatchupScoringRepository");
const { createSqliteStatisticsRetentionRepository } = require("../infrastructure/persistence/sqlite/SqliteStatisticsRetentionRepository");
const { createMatchupScoringService } = require("../application/services/matchups/createMatchupScoringService");
const { createProviderResultCorrectionService } = require("../application/services/matchups/createProviderResultCorrectionService");

const { setTimeout: sleep, setImmediate: yieldNow } = require("node:timers/promises");

// Give the web process a turn between results on a single core. Account for
// cheap checks together, and bound the pause after a particularly slow read.
// No sleep inside a database transaction, and no limit on the results checked.
function createCorrectionPacer({ now = () => performance.now(), pause = sleep, immediate = yieldNow } = {}) {
  let started, workMs = 0;
  return async function beforeCandidate() {
    if (started !== undefined) workMs += Math.max(0, now() - started);
    if (workMs >= 20) {
      await pause(Math.min(1000, Math.ceil(workMs / 2)));
      workMs = 0;
    } else {
      await immediate();
    }
    started = now();
  };
}

// One queue per runtime/database. Coalesce only requests that have not started:
// a refresh arriving during a sweep always gets a new read of the latest data.
function createPostRefreshQueue() {
  let tail = Promise.resolve();
  const pending = new Map();
  return function schedule(operation, run) {
    if (pending.has(operation)) return pending.get(operation);
    const result = tail.then(() => {
      pending.delete(operation);
      return run();
    });
    pending.set(operation, result);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

async function execute(task) {
  const database = new Database(task.databasePath, { fileMustExist: true });
  try {
    configureDatabase(database);
    if (task.operation === "maintenance") {
      const retention = createSqliteStatisticsRetentionRepository({ database });
      return {
        compactProjectionsPruned: task.prune ? retention.pruneCompactTotals() : 0,
        ...(task.retire ? retention.retire(task.nowMs) : {}),
      };
    }
    if (task.operation !== "corrections") throw new Error("Unknown statistics worker operation");
    const start = Date.now();
    const service = createProviderResultCorrectionService({
      repository: createSqliteProviderResultCorrectionRepository({ database, leagueIds: task.leagueIds }),
      scoringService: createMatchupScoringService({
        expandedScoringEnabled: true,
        repository: createSqliteMatchupScoringRepository({ database }),
      }),
      createId: randomUUID,
      yieldBeforeCandidate: createCorrectionPacer(),
      clock: { nowMs: () => task.nowMs + Date.now() - start },
    });
    return await service.reconcile();
  } finally {
    database.close();
  }
}

function runStatisticsWorker(task) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: task });
    let report;
    worker.once("message", result => { report = result; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code === 0 && report) resolve(report);
      else reject(new Error("Statistics worker exited without completing " + task.operation));
    });
  });
}

if (!isMainThread && require.main === module) {
  execute(workerData).then(report => parentPort.postMessage(report));
}
module.exports = { runStatisticsWorker, createCorrectionPacer, createPostRefreshQueue };
