const crypto = require("node:crypto");
const fs = require("node:fs");
const { canonicalize } = require("../../infrastructure/migration/sourceInventory");
const { createEncryptedOffsiteBackup } = require("./createEncryptedOffsiteBackup");
const { readManifest } = require("./restoreEncryptedBackupToCleanPath");
const { occurrenceReceiptKey, loadOccurrenceReceipt, publishOccurrenceReceipt, catalogEvidence } = require("./scheduledBackupReceipt");

const INTERVAL_MS = 60_000;
const MINIMUM_FREE_MARGIN = 64n * 1024n * 1024n;
// Advisory only. Allow 100 MiB for a production release and warn while
// there is still room for another 16 MiB of main + WAL growth.
const RELEASE_BUDGET = 100n * 1024n * 1024n;
const GROWTH_WARNING = 16n * 1024n * 1024n;
const RESERVE_LEVELS = ["normal", "low", "release_approaching", "release_insufficient", "insufficient"];

function backupDiskReserveBytes({ databasePath, fsModule = fs }) {
  const size = fsModule.statSync(databasePath, { bigint: true }).size;
  let walSize = 0n;
  try { walSize = fsModule.statSync(`${databasePath}-wal`, { bigint: true }).size; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return 4n * (size + walSize) + MINIMUM_FREE_MARGIN;
}

function assertBackupDiskSpace({ databasePath, persistentRoot, fsModule = fs }) {
  const reserve = backupDiskReserveBytes({ databasePath, fsModule });
  const { bavail, bsize } = fsModule.statfsSync(persistentRoot, { bigint: true });
  if (bavail * bsize < reserve) {
    const error = new Error("There is insufficient free space for a safe backup.");
    error.code = "BACKUP_DISK_SPACE_INSUFFICIENT";
    throw error;
  }
}

// Report transitions between backups, without acquiring a lease or writing
// job state. This advisory buffer never replaces the actual admission check.
function createReserveObserver({ databasePath, persistentRoot, production, fsModule, logger }) {
  let previous = "normal";
  let pendingRecovery = null;
  let nextSample = 0;
  return function observe(now) {
    if (now < nextSample) return;
    nextSample = now + 60 * 60_000;
    let state, fields;
    try {
      const required = backupDiskReserveBytes({ databasePath, fsModule });
      const { bavail, bsize } = fsModule.statfsSync(persistentRoot, { bigint: true });
      const available = bavail * bsize;
      state = available < required ? "insufficient" : available * 2n < required * 3n ? "low" : "normal";
      fields = { availableBytes: String(available), requiredBytes: String(required) };
      if (production) {
        const headroom = available - required;
        const releaseHeadroom = headroom - RELEASE_BUDGET;
        // Each byte of growth consumes one byte and raises the reserve by four.
        fields.headroomBytes = String(headroom);
        fields.safeMainWalGrowthBytes = String(headroom > 0n ? headroom / 5n : 0n);
        fields.releaseRequiredBytes = String(required + RELEASE_BUDGET);
        fields.releaseHeadroomBytes = String(releaseHeadroom);
        fields.safeReleaseMainWalGrowthBytes = String(releaseHeadroom > 0n ? releaseHeadroom / 5n : 0n);
        if (headroom >= 0n) {
          if (releaseHeadroom < 0n) state = "release_insufficient";
          else if (releaseHeadroom < 5n * GROWTH_WARNING) state = "release_approaching";
        }
      }
    } catch {
      state = "unavailable";
      fields = {};
    }
    // Escalate immediately. A transient improvement during a checkpoint or
    // release must not re-arm the same warning on the very next sample.
    const recovering = state === "normal" || RESERVE_LEVELS.indexOf(state) < RESERVE_LEVELS.indexOf(previous);
    if (production && state !== previous && state !== "unavailable" && recovering) {
      if (pendingRecovery !== state) { pendingRecovery = state; return; }
    } else {
      pendingRecovery = null;
    }
    if (state === previous) return;
    const event = "scheduled_backup.reserve_" + state;
    try {
      if (state === "normal") {
        // Respect an intentional info filter. Recovery is never an error.
        logger.info(event, fields);
        previous = state;
        return;
      }
      if (typeof logger.warn === "function" && logger.warn(event, fields) !== false) {
        previous = state;
        return;
      }
    } catch { /* Fall back without disclosing paths or exception text. */ }
    try {
      if (state !== "normal" && logger.error(event, fields) !== false) previous = state;
    } catch { /* Retry on the next sample. Diagnostics must never affect the backup. */ }
  };
}

// A runtime owns two workers. Each worker accepts at most one pending run,
// including time spent waiting for the other worker's scratch space to clear.
function createBackupQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const next = tail.then(task);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

function createScheduledBackupJob({ databasePath, config, repository, objectStorage, backendBuildId,
  cadence, logger, nowMs = Date.now, createId = crypto.randomUUID, leaseOwner = `backup:${crypto.randomUUID()}`,
  setIntervalFunction = setInterval, clearIntervalFunction = clearInterval,
  fsModule = fs, enqueue = createBackupQueue(), analyticsBackup = null,
} = {}) {
  if (!config || config.scheduleEnabled !== true || !["staging", "production"].includes(config.appEnv) ||
      typeof databasePath !== "string" || typeof backendBuildId !== "string" || !backendBuildId.trim() ||
      typeof cadence !== "function" || typeof nowMs !== "function" || typeof createId !== "function" ||
      typeof setIntervalFunction !== "function" || typeof clearIntervalFunction !== "function" ||
      typeof logger?.error !== "function" || typeof logger?.info !== "function" ||
      ["claim", "complete", "fail", "renew"].some((name) => typeof repository?.[name] !== "function") ||
      ["putPrivateObject", "headPrivateObject", "getPrivateObject"].some((name) => typeof objectStorage?.[name] !== "function")) {
    throw new TypeError("scheduled backups require a configured, controlled runtime");
  }
  let timer = null;
  let inFlight = null;
  let started = null;
  let closed = false;
  const observeReserve = createReserveObserver({ databasePath, persistentRoot: config.persistentRoot,
    production: config.appEnv === "production", fsModule, logger });

  async function execute() {
    let claim = null;
    let heartbeat = null;
    let leaseError = null;
    async function finish(qualified) {
      const completion = repository.complete({ claim, nowMs: nowMs(), evidence: catalogEvidence(qualified) });
      claim = null;
      clearIntervalFunction(heartbeat);
      heartbeat = null;
      logger.info("scheduled_backup.verified", { backupId: completion.backupId });
      if (config.appEnv !== "production" || !analyticsBackup) return completion;

      // A verified main backup stays final. Companion failure must never cause
      // a second main upload or mark the successful main occurrence failed.
      try {
        const analytics = await analyticsBackup({ databasePath: databasePath + ".analytics.sqlite3",
          config, objectStorage, backendBuildId, nowMs, mainManifest: qualified.manifest });
        if (analytics?.status !== "verified" || analytics.parentBackupId !== completion.backupId ||
            !analytics.backupId) throw new Error("Mismatched analytics receipt");
        logger.info("analytics_backup.verified", { backupId: analytics.backupId, parentBackupId: completion.backupId });
        return Object.freeze({ ...completion, analyticsStatus: "verified" });
      } catch {
        logger.error("analytics_backup.failed", { code: "ANALYTICS_BACKUP_FAILED", parentBackupId: completion.backupId });
        return Object.freeze({ ...completion, analyticsStatus: "failed" });
      }
    }
    function renew() {
      if (leaseError) throw leaseError;
      claim = repository.renew({ claim, nowMs: nowMs() });
    }
    try {
      const desiredCadence = cadence();
      if (config.appEnv === "staging" && desiredCadence !== "daily") throw new Error("Invalid staging backup cadence");
      const claimTime = nowMs();
      const claimed = repository.claim({ cadence: desiredCadence, nowMs: claimTime,
        runId: createId(), backupId: createId(), leaseToken: createId(), leaseOwner });
      if (claimed.status !== "claimed") {
        observeReserve(claimTime);
        return claimed;
      }
      claim = claimed.claim;
      heartbeat = setIntervalFunction(() => {
        try { renew(); } catch (error) { leaseError = error; }
      }, INTERVAL_MS);
      heartbeat?.unref?.();
      // Every external boundary rechecks ownership. Attempts retain distinct
      // artifacts; only the immutable occurrence winner enters the catalog.
      const guardedStorage = Object.fromEntries(["putPrivateObject", "headPrivateObject", "getPrivateObject"].map((method) => [method, async (input) => {
        renew();
        const result = await objectStorage[method](input);
        renew();
        return result;
      }]));
      const resumed = await loadOccurrenceReceipt({ config, claim, objectStorage: guardedStorage });
      if (resumed) return await finish(resumed);
      assertBackupDiskSpace({ databasePath, persistentRoot: config.persistentRoot, fsModule });
      const scheduledOccurrence = { jobRunId: claim.runId, occurrenceKey: claim.occurrenceKey,
        supersedesBackupId: claim.supersedesBackupId, completionObjectKey: occurrenceReceiptKey({ config, claim }) };
      const result = await createEncryptedOffsiteBackup({ databasePath, config, objectStorage: guardedStorage,
        reason: `scheduled-${claim.cadence}`, retentionClass: claim.cadence,
        requestedByType: "backup_scheduler", requestedById: claim.runId, backendBuildId,
        createId: () => claim.backupId, nowMs, scheduledOccurrence });
      const remote = await guardedStorage.getPrivateObject({ objectKey: result.manifestObjectKey });
      const manifest = readManifest(remote.body);
      if (manifest.backupId !== claim.backupId || manifest.manifestChecksum !== result.manifestChecksum ||
          manifest.manifestObjectKey !== result.manifestObjectKey || manifest.storageObjectKey !== result.storageObjectKey ||
          manifest.encryptedArtifactSha256 !== result.encryptedArtifactSha256 || manifest.environment !== config.appEnv ||
          manifest.environmentId !== config.environmentId || manifest.databaseId !== config.databaseId ||
          manifest.encryptionKeyVersion !== config.encryption.keyVersion || manifest.backendBuildId !== backendBuildId ||
          manifest.reason !== `scheduled-${claim.cadence}` || manifest.retentionClass !== claim.cadence ||
          canonicalize(manifest.scheduledOccurrence) !== canonicalize({ ...scheduledOccurrence, completionReceiptRequired: true })) {
        throw new Error("Scheduled backup manifest does not match its occurrence");
      }
      const qualified = await publishOccurrenceReceipt({ manifest, config, claim, objectStorage: guardedStorage });
      return await finish(qualified);
    } catch (error) {
      if (claim) {
        try { repository.fail({ claim, nowMs: nowMs() }); } catch { /* An expired owner cannot change the replacement attempt. */ }
      }
      const code = error?.code === "BACKUP_DISK_SPACE_INSUFFICIENT" ? error.code : "SCHEDULED_BACKUP_FAILED";
      logger.error("scheduled_backup.failed", { code });
      return Object.freeze({ status: "failed", code });
    } finally { if (heartbeat !== null) clearIntervalFunction(heartbeat); }
  }

  function run() {
    if (closed) return Promise.resolve(Object.freeze({ status: "skipped", reason: "closed" }));
    if (inFlight) return Promise.resolve(Object.freeze({ status: "skipped", reason: "overlap" }));
    const cycle = enqueue(execute);
    inFlight = cycle;
    cycle.then(() => { if (inFlight === cycle) inFlight = null; }, () => { if (inFlight === cycle) inFlight = null; });
    return cycle;
  }
  return Object.freeze({
    run,
    start() {
      if (closed) throw new Error("Scheduled backup worker is closed");
      if (started) return started;
      timer = setIntervalFunction(() => { void run(); }, INTERVAL_MS);
      timer?.unref?.();
      started = Object.freeze({ status: "running", initialRun: run() });
      return started;
    },
    async close() {
      closed = true;
      if (timer !== null) { clearIntervalFunction(timer); timer = null; }
      if (inFlight) await inFlight;
    },
  });
}

module.exports = { createBackupQueue, INTERVAL_MS, MINIMUM_FREE_MARGIN, assertBackupDiskSpace, createScheduledBackupJob };
