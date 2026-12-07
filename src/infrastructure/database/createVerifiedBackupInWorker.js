const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

function failure(code = "BACKUP_WORKER_FAILED") {
  const error = new Error("Isolated backup verification failed safely.");
  error.code = code;
  return error;
}

function createVerifiedBackupInWorker(options, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(failure("BACKUP_ABORTED"));
  // Only snapshot arguments cross the worker boundary; no keys, storage client,
  // repository, SQL connection, or caller-selected executable is transferred.
  const { databasePath, outputDirectory, environment, reason, capturedAtMs, temporaryRoot } = options;
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: { databasePath, outputDirectory, environment, reason, capturedAtMs, temporaryRoot },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    let result;
    let error;
    const abort = () => {
      error = failure("BACKUP_ABORTED");
      void worker.terminate();
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (message) => {
      if (message?.status === "verified") result = message.result;
      else error = failure(/^BACKUP_[A-Z_]+$/.test(message?.code || "") ? message.code : undefined);
    });
    worker.once("error", () => { error ||= failure(); });
    // Wait for termination before the caller removes its owned workspace.
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      if (error || code !== 0 || !result) reject(error || failure());
      else resolve(Object.freeze(result));
    });
    if (signal?.aborted) abort();
  });
}

if (!isMainThread && require.main === module) {
  const { createVerifiedBackup } = require("./sqliteBackup");
  createVerifiedBackup(workerData).then(
    (result) => parentPort.postMessage({ status: "verified", result }),
    (error) => parentPort.postMessage({ status: "failed", code: error?.code })
  );
}

module.exports = { createVerifiedBackupInWorker };
