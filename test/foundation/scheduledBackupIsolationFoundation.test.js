const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");
const { createVerifiedBackupInWorker } = require("../../src/infrastructure/database/createVerifiedBackupInWorker");
const { compressAndEncryptBackup, compressAndEncryptBackupFile,
  decryptAndDecompressBackup, hashDecryptedBackup } = require("../../src/infrastructure/backups/backupArtifactCrypto");
const { createEncryptedOffsiteBackup, MAX_STAGING_ARTIFACT_BYTES,
  calculateExternalManifestChecksum } = require("../../src/operations/backups/createEncryptedOffsiteBackup");
const { restoreEncryptedBackupToCleanPath } = require("../../src/operations/backups/restoreEncryptedBackupToCleanPath");
const { createScheduledBackupJob } = require("../../src/operations/backups/createScheduledBackupJob");
const { loadOccurrenceReceipt, occurrenceReceiptKey, receiptForManifest } = require("../../src/operations/backups/scheduledBackupReceipt");
const { canonicalize } = require("../../src/infrastructure/migration/sourceInventory");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hundo-backup-isolation-"));
  const databasePath = path.join(root, "source.sqlite3");
  const database = new Database(databasePath);
  database.pragma("journal_mode=WAL");
  database.pragma("user_version=1");
  database.exec("CREATE TABLE application_metadata(metadata_key TEXT PRIMARY KEY, metadata_value TEXT);" +
    "CREATE TABLE records(id INTEGER PRIMARY KEY, payload BLOB NOT NULL)");
  const insert = database.prepare("INSERT INTO application_metadata VALUES(?,?)");
  insert.run("database_id", "isolation-database");
  insert.run("environment_id", "isolation-staging");
  insert.run("database_created_at", "2026-12-07T00:00:00.000Z");
  database.transaction(() => {
    for (let index = 0; index < 32; index++) {
      database.prepare("INSERT INTO records(payload) VALUES(?)").run(Buffer.alloc(256 * 1024, index));
    }
  })();
  database.pragma("wal_checkpoint(TRUNCATE)");
  const config = { appEnv: "staging", environmentId: "isolation-staging", databaseId: "isolation-database",
    persistentRoot: root, localDirectory: path.join(root, "backups"), scheduleEnabled: true,
    encryption: { keyVersion: "isolation-v1", key: { value: crypto.randomBytes(32) } },
    objectStorage: { prefix: "staging/backups/" } };
  t.after(() => { if (database.open) database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const objects = path.join(root, "objects"); fs.mkdirSync(objects);
  const file = key => path.join(objects, hash(key));
  const storage = {
    async putPrivateObject({ objectKey, body, ifAbsent }) {
      fs.writeFileSync(file(objectKey), body, { flag: ifAbsent ? "wx" : "w" });
    },
    async headPrivateObject({ objectKey }) {
      const bytes = fs.readFileSync(file(objectKey)); return { byteSize: bytes.length, sha256: hash(bytes) };
    },
    async getPrivateObject({ objectKey }) {
      try { return { body: fs.readFileSync(file(objectKey)) }; }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        throw Object.assign(new Error("Missing private fixture object"), { code: "BACKUP_OBJECT_STORAGE_FAILED", status: 404 });
      }
    },
  };
  const options = { databasePath, config, objectStorage: storage, reason: "pre-deploy", retentionClass: "pre-change",
    requestedByType: "platform_operation", requestedById: "isolation-test", backendBuildId: "isolation-build",
    executionMode: "isolated-streaming" };
  return { root, database, databasePath, config, objects, storage, options };
}

test("real SQLite snapshot and inspection leave the parent timer and concurrent writer responsive", async t => {
  const state = fixture(t);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    if (ticks <= 5) state.database.prepare("INSERT INTO records(payload) VALUES(?)").run(Buffer.from("concurrent"));
  }, 5);
  t.after(() => clearInterval(timer));
  const directory = path.join(state.root, "snapshot");
  await createVerifiedBackupInWorker({ databasePath: state.databasePath, outputDirectory: directory,
    temporaryRoot: state.root, environment: "staging", reason: "pre-deploy", capturedAtMs: Date.now() });
  clearInterval(timer);
  assert(ticks > 1, "parent timer must execute while the real worker is active");
  assert(state.database.prepare("SELECT COUNT(*) n FROM records").get().n > 32);
  const copy = new Database(path.join(directory, "database.sqlite3"), { readonly: true });
  try {
    assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(copy.prepare("SELECT id,hex(substr(payload,1,1)) first,length(payload) length FROM records WHERE id<=32 ORDER BY id").all(),
      state.database.prepare("SELECT id,hex(substr(payload,1,1)) first,length(payload) length FROM records WHERE id<=32 ORDER BY id").all());
  } finally { copy.close(); }
});

test("streamed encrypted backups restore through the existing format without reading plaintext into the parent", async t => {
  const state = fixture(t);
  const originalRead = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    if (String(file).endsWith(`${path.sep}verified${path.sep}database.sqlite3`)) {
      throw new Error("Full plaintext read is forbidden in the parent");
    }
    return originalRead.call(this, file, ...args);
  };
  let result;
  try { result = await createEncryptedOffsiteBackup(state.options); }
  finally { fs.readFileSync = originalRead; }
  assert.equal(result.status, "verified");
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  const targetDatabasePath = path.join(state.root, "restored.sqlite3");
  const restored = await restoreEncryptedBackupToCleanPath({ manifestObjectKey: result.manifestObjectKey,
    objectStorage: state.storage, keyResolver: async () => state.config.encryption.key.value,
    expectedEnvironment: "staging", expectedEnvironmentId: state.config.environmentId,
    expectedDatabaseId: state.config.databaseId, targetDatabasePath, temporaryRoot: state.root });
  assert.equal(restored.status, "verified");
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 32);
});

test("streaming ciphertext and authenticated digest match the existing crypto format and reject tampering", async t => {
  const state = fixture(t);
  const plaintext = crypto.randomBytes(2 * 1024 * 1024 + 17);
  const plaintextPath = path.join(state.root, "crypto-input"), encryptedPath = path.join(state.root, "crypto-output");
  fs.writeFileSync(plaintextPath, plaintext);
  const options = { key: crypto.randomBytes(32), aad: Buffer.from("bound-backup-identity"), randomBytes: () => Buffer.alloc(12, 9) };
  const old = await compressAndEncryptBackup({ ...options, plaintext });
  const streamed = await compressAndEncryptBackupFile({ ...options, plaintextPath, encryptedPath });
  const ciphertext = fs.readFileSync(encryptedPath);
  assert.deepEqual(ciphertext, old.ciphertext);
  assert.deepEqual(streamed.tag, old.tag);
  const decrypt = { ciphertext, key: options.key, aad: options.aad, iv: streamed.iv, tag: streamed.tag };
  assert.deepEqual(await decryptAndDecompressBackup(decrypt), plaintext);
  assert.equal(await hashDecryptedBackup(decrypt), hash(plaintext));
  for (const wrong of [{ tag: Buffer.alloc(16) }, { aad: Buffer.from("wrong-identity") },
    { ciphertext: Buffer.concat([ciphertext.subarray(0, -1), Buffer.from([ciphertext.at(-1) ^ 1])]) }]) {
    await assert.rejects(hashDecryptedBackup({ ...decrypt, ...wrong }));
  }
  await assert.rejects(compressAndEncryptBackupFile({ ...options, plaintextPath, encryptedPath }), { code: "EEXIST" });
  assert.deepEqual(fs.readFileSync(encryptedPath), ciphertext, "existing encrypted output must never be replaced");
});

test("worker cancellation and verification failure clean only the operation workspace and never claim success", async t => {
  const state = fixture(t);
  const controller = new AbortController();
  const pending = createEncryptedOffsiteBackup({ ...state.options, signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 5);
  try { await assert.rejects(pending, { code: "BACKUP_OFFSITE_OPERATION_FAILED" }); }
  finally { clearTimeout(timer); }
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  assert.deepEqual(fs.readdirSync(state.objects), []);
  assert.equal(state.database.pragma("integrity_check", { simple: true }), "ok");
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 32);
  state.database.close();
  const corrupt = path.join(state.root, "corrupt.sqlite3"); fs.writeFileSync(corrupt, "not a database");
  await assert.rejects(createEncryptedOffsiteBackup({ ...state.options, databasePath: corrupt }), error => {
    assert.equal(error.code, "BACKUP_OFFSITE_OPERATION_FAILED");
    assert(!error.message.includes(state.root));
    return true;
  });
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  assert.equal(fs.readFileSync(corrupt, "utf8"), "not a database");
  assert.deepEqual(fs.readdirSync(state.objects), []);
});

test("failed encrypted upload removes disposable copies and leaves source rows intact", async t => {
  const state = fixture(t);
  const objectStorage = { ...state.storage,
    async putPrivateObject() { throw new Error("private-provider-detail"); } };
  await assert.rejects(createEncryptedOffsiteBackup({ ...state.options, objectStorage }), error => {
    assert.equal(error.code, "BACKUP_OFFSITE_OPERATION_FAILED");
    assert(!error.message.includes("private-provider-detail"));
    return true;
  });
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  assert.deepEqual(fs.readdirSync(state.objects), []);
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 32);
});

test("isolated streaming execution cannot be enabled for production", async t => {
  const state = fixture(t);
  await assert.rejects(createEncryptedOffsiteBackup({ ...state.options,
    config: { ...state.config, appEnv: "production" } }), { code: "BACKUP_INPUT_INVALID" });
  assert.equal(fs.existsSync(state.config.localDirectory), false);
  assert.deepEqual(fs.readdirSync(state.objects), []);
});

test("an incompressible staging artifact over the memory ceiling stops before upload and cleans copies", async t => {
  const state = fixture(t);
  state.database.transaction(() => {
    const insert = state.database.prepare("INSERT INTO records(payload) VALUES(?)");
    for (let index = 0; index < 49; index++) insert.run(crypto.randomBytes(1024 * 1024));
  })();
  state.database.pragma("wal_checkpoint(TRUNCATE)");
  await assert.rejects(createEncryptedOffsiteBackup(state.options), { code: "BACKUP_ARTIFACT_TOO_LARGE" });
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  assert.deepEqual(fs.readdirSync(state.objects), []);
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 81);
});

function scheduled(state, { loseLease = false } = {}) {
  const claim = { cadence: "daily", runId: crypto.randomUUID(), backupId: crypto.randomUUID(),
    occurrenceKey: "daily:1", supersedesBackupId: null };
  const counters = { renewals: 0, completed: 0, failed: 0 };
  const repository = { claim: () => ({ status: "claimed", claim }),
    renew: () => {
      if (loseLease && ++counters.renewals >= 4) throw new Error("Lease was replaced");
      if (!loseLease) counters.renewals++;
      return claim;
    },
    complete: ({ evidence }) => { counters.completed++; return { status: "succeeded", backupId: evidence.verifiedBackupId }; },
    fail: () => { counters.failed++; },
  };
  const job = createScheduledBackupJob({ databasePath: state.databasePath, config: state.config,
    objectStorage: state.storage, repository, backendBuildId: "isolation-build", cadence: () => "daily",
    logger: { error() {}, info() {} }, setIntervalFunction: callback => setInterval(callback, 5) });
  return { job, counters, claim };
}

test("staging scheduling renews its lease through worker work and authenticated streaming receipt publication", async t => {
  const state = fixture(t), { job, counters } = scheduled(state);
  t.after(() => job.close());
  assert.equal((await job.run()).status, "succeeded");
  assert(counters.renewals > 4);
  assert.equal(counters.completed, 1);
  assert.equal(counters.failed, 0);
  assert.equal(fs.readdirSync(state.objects).length, 3);
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
});

test("lease loss cancels isolated work before publication and preserves source records", async t => {
  const state = fixture(t), { job, counters } = scheduled(state, { loseLease: true });
  t.after(() => job.close());
  assert.equal((await job.run()).status, "failed");
  assert.equal(counters.completed, 0);
  assert.equal(counters.failed, 1);
  assert.deepEqual(fs.readdirSync(state.objects), []);
  assert.deepEqual(fs.readdirSync(state.config.localDirectory), []);
  assert.equal(state.database.prepare("SELECT COUNT(*) n FROM records").get().n, 32);
});

test("oversized resumed manifest is rejected before any encrypted object download", async t => {
  const state = fixture(t), { job, claim } = scheduled(state);
  t.after(() => job.close());
  assert.equal((await job.run()).status, "succeeded");
  const receiptKey = occurrenceReceiptKey({ config: state.config, claim });
  const receipt = JSON.parse((await state.storage.getPrivateObject({ objectKey: receiptKey })).body);
  const manifest = JSON.parse((await state.storage.getPrivateObject({ objectKey: receipt.manifestObjectKey })).body);
  manifest.encryptedSize = MAX_STAGING_ARTIFACT_BYTES + 1;
  manifest.manifestChecksum = calculateExternalManifestChecksum(manifest);
  const alteredReceipt = receiptForManifest({ manifest, config: state.config, claim });
  for (const [key, value] of [[manifest.manifestObjectKey, manifest], [receiptKey, alteredReceipt]]) {
    await state.storage.putPrivateObject({ objectKey: key, body: Buffer.from(`${canonicalize(value)}\n`) });
  }
  let artifactDownloads = 0;
  const storage = { ...state.storage, async getPrivateObject(input) {
    if (input.objectKey === manifest.storageObjectKey) artifactDownloads++;
    return state.storage.getPrivateObject(input);
  } };
  await assert.rejects(loadOccurrenceReceipt({ config: state.config, claim, objectStorage: storage }),
    { code: "BACKUP_ARTIFACT_TOO_LARGE" });
  assert.equal(artifactDownloads, 0);
});
