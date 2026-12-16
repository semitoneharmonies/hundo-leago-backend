"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const zlib = require("node:zlib");
const { createAggregateAnalyticsStore } = require("../../src/analytics/createAggregateAnalyticsStore");
const { latestTwiceWeeklyOccurrence } = require("../../src/domain/backups/scheduledBackupContract");
const { canonicalize } = require("../../src/infrastructure/migration/sourceInventory");
const { createAnalyticsCompanionBackup } = require("../../src/operations/backups/createAnalyticsCompanionBackup");
const { createEncryptedOffsiteBackup, calculateExternalManifestChecksum } = require("../../src/operations/backups/createEncryptedOffsiteBackup");
const { occurrenceReceiptKey } = require("../../src/operations/backups/scheduledBackupReceipt");

const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const now = Date.UTC(2026, 11, 15, 20);
const failed = { code: "ANALYTICS_BACKUP_FAILED", message: "The automatic analytics backup could not be verified." };
const MiB = 1024 * 1024;

function edit(file, sql) {
  const db = new DatabaseSync(file);
  try { db.exec(sql); } finally { db.close(); }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "analytics-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const persistentRoot = path.join(root, "persistent"), temporaryRoot = path.join(root, "scratch");
  const localDirectory = path.join(persistentRoot, "backups");
  fs.mkdirSync(localDirectory, { recursive: true });
  fs.mkdirSync(temporaryRoot);
  const main = path.join(persistentRoot, "league.sqlite3"), databasePath = main + ".analytics.sqlite3";
  edit(main, "PRAGMA user_version=1; CREATE TABLE application_metadata(metadata_key TEXT,metadata_value TEXT);" +
    "INSERT INTO application_metadata VALUES('database_id','analytics-main'),('environment_id','analytics-environment')," +
    "('database_created_at','2026-01-01T00:00:00.000Z');");
  const store = createAggregateAnalyticsStore({ filename: databasePath, clock: () => now, readAccountTotals: () => ({}) });
  try { store.record({ metric: "install.reported", value: 1 }); } finally { store.close(); }
  const config = {
    appEnv: "production", scheduleEnabled: true, persistentRoot, localDirectory,
    environmentId: "analytics-environment", databaseId: "analytics-main",
    objectStorage: { prefix: "production/backups/" }, encryption: {
      algorithm: "AES-256-GCM", keyVersion: "synthetic-v1", key: { value: crypto.randomBytes(32) },
    },
  };
  const objects = new Map(), calls = [];
  let testing = false;
  const objectStorage = {
    async headPrivateObject({ objectKey }) {
      calls.push(["head", objectKey]);
      const data = objects.get(objectKey);
      if (!data) throw Object.assign(new Error("Missing synthetic object"), { code: "BACKUP_OBJECT_STORAGE_FAILED", status: 404 });
      return { byteSize: data.length, sha256: hash(data) };
    },
    async putPrivateObject({ objectKey, body, ifAbsent, metadata }) {
      calls.push(["put", objectKey]);
      if (testing) assert.equal(ifAbsent, true);
      assert.equal(metadata.sha256, hash(body));
      assert.equal(objects.has(objectKey), false);
      objects.set(objectKey, Buffer.from(body));
    },
    async getPrivateObject({ objectKey, expectedBytes }) {
      calls.push(["get", objectKey]);
      const data = objects.get(objectKey);
      assert.equal(expectedBytes, data.length);
      return { body: Buffer.from(data) };
    },
  };
  const runId = crypto.randomUUID(), occurrenceKey = "twice-weekly:" + latestTwiceWeeklyOccurrence(now);
  const occurrence = { jobRunId: runId, occurrenceKey, supersedesBackupId: null,
    completionObjectKey: occurrenceReceiptKey({ config, claim: { runId, occurrenceKey } }) };
  const common = { config, objectStorage, backendBuildId: "analytics-fixture", nowMs: () => now };
  const result = await createEncryptedOffsiteBackup({ ...common, databasePath: main,
    requestedByType: "backup_scheduler", requestedById: runId, reason: "scheduled-twice-weekly",
    retentionClass: "twice-weekly", scheduledOccurrence: occurrence });
  const mainManifest = JSON.parse(objects.get(result.manifestObjectKey));
  objects.clear();
  calls.length = 0;
  testing = true;
  return { input: { ...common, databasePath, temporaryRoot, mainManifest }, main, objects, calls };
}

test("uses the default service scratch reader, immutable uploads and independently recoverable analytics format", async t => {
  const { input, objects, calls, main } = await fixture(t);
  delete input.temporaryRoot;
  const before = [main, input.databasePath].map(file => hash(fs.readFileSync(file)));
  const result = await createAnalyticsCompanionBackup(input);
  assert.equal(result.status, "verified");
  assert.equal(result.parentBackupId, input.mainManifest.backupId);
  assert.deepEqual(calls.map(call => call[0]), ["head", "put", "head", "get", "put", "head", "get"]);
  assert.equal(objects.size, 2);
  const m = JSON.parse(objects.get(result.manifestObjectKey));
  assert.equal(m.manifestChecksum, calculateExternalManifestChecksum(m));
  assert.equal(m.manifestChecksum, result.manifestChecksum);
  assert.equal(m.parentManifestChecksum, input.mainManifest.manifestChecksum);
  assert.equal(m.verificationResults.remoteRestoreVerified, true);
  assert.equal(m.applicationId, 1212239444);
  assert.equal(m.schemaVersion, 2);
  assert.equal(m.backupKind, "hundo-analytics-sidecar");
  assert.equal(m.databaseInspection.rowCounts.analytics_metrics, 1);
  assert.equal(m.databaseInspection.foreignKeyViolationCount, 0);
  assert.equal(m.databaseInspection.integrity, "ok");
  assert.equal(Date.parse(m.expiresAt) - Date.parse(m.createdAt), 30 * 86400000);
  assert.match(result.storageObjectKey, /^production\/backups\/companions\/hundo-analytics-sidecar_production_[a-z0-9-]+\.sqlite3\.gz\.enc$/);
  const { formatVersion, backupKind, backupId, environment, environmentId, parentDatabaseId, parentBackupId,
    createdAt, reason, backendBuildId, schemaVersion, applicationId, encryptionAlgorithm, encryptionKeyVersion, storageObjectKey } = m;
  const aad = Buffer.from(canonicalize({ formatVersion, backupKind, backupId, environment, environmentId, parentDatabaseId,
    parentBackupId, createdAt, reason, backendBuildId, schemaVersion, applicationId, encryptionAlgorithm,
    encryptionKeyVersion, storageObjectKey }));
  const decipher = crypto.createDecipheriv("aes-256-gcm", input.config.encryption.key.value, Buffer.from(m.encryptionIv, "base64url"));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(m.encryptionTag, "base64url"));
  const plain = zlib.gunzipSync(Buffer.concat([decipher.update(objects.get(storageObjectKey)), decipher.final()]));
  assert.equal(hash(plain), result.plainBackupSha256);
  assert.equal(plain.subarray(0, 16).toString(), "SQLite format 3\0");
  assert.deepEqual([main, input.databasePath].map(file => hash(fs.readFileSync(file))), before);
  assert.deepEqual(fs.readdirSync(input.config.localDirectory), []);
});

test("a resumed parent rechecks immutable ciphertext and schema without writing another backup", async t => {
  const { input, calls, objects } = await fixture(t);
  const first = await createAnalyticsCompanionBackup(input);
  calls.length = 0;
  const again = await createAnalyticsCompanionBackup(input);
  assert.deepEqual(again, first);
  assert.deepEqual(calls.map(call => call[0]), ["head", "get", "head", "get"]);
  objects.get(first.storageObjectKey)[0] ^= 1;
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
  assert.equal(objects.size, 2);
});

test("fails closed before storage on staging, invalid parent evidence and unsafe paths", async t => {
  const { input, calls, main } = await fixture(t);
  const { config, mainManifest } = input;
  for (const changed of [
    { config: { ...config, appEnv: "staging" } },
    { config: { ...config, scheduleEnabled: false } },
    { mainManifest: { ...mainManifest, verificationResults: { ...mainManifest.verificationResults, remoteSha256Matched: false } } },
    { mainManifest: { ...mainManifest, manifestChecksum: "0".repeat(64) } },
    { databasePath: main }, { databasePath: main + ".missing.analytics.sqlite3" },
    { temporaryRoot: config.localDirectory },
  ]) {
    await assert.rejects(createAnalyticsCompanionBackup({ ...input, ...changed }), failed);
  }
  edit(main, "UPDATE application_metadata SET metadata_value='other-database' WHERE metadata_key='database_id'");
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
});

test("enforces service quota even with ample host space and rejects unknown usage", async t => {
  const { input, calls } = await fixture(t);
  for (const used of [NaN, -1, Number.MAX_SAFE_INTEGER, 2_000_000_000 - 264 * MiB + 1]) {
    await assert.rejects(createAnalyticsCompanionBackup({ ...input, readScratchUsage: () => used }), failed);
  }
  assert.deepEqual(calls, []);
  const sentinel = path.join(input.temporaryRoot, "owned-by-another-job");
  fs.writeFileSync(sentinel, "unrelated");
  await createAnalyticsCompanionBackup({ ...input, readScratchUsage: () => 2_000_000_000 - 264 * MiB });
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), [path.basename(sentinel)]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "unrelated");
});

test("rejects the wrong SQLite identity, schema version, unexpected or missing tables, and foreign-key violations", async t => {
  const { input, objects } = await fixture(t);
  const original = fs.readFileSync(input.databasePath);
  for (const sql of [
    "PRAGMA application_id=1212433457",
    "PRAGMA user_version=1",
    "CREATE TABLE unrelated(value TEXT)",
    "DROP TABLE analytics_daily",
    "PRAGMA foreign_keys=OFF; CREATE TABLE analytics_page_detail(id INTEGER REFERENCES analytics_metadata(id));" +
      "INSERT INTO analytics_page_detail VALUES(12345)",
  ]) {
    fs.writeFileSync(input.databasePath, original);
    edit(input.databasePath, sql);
    await assert.rejects(createAnalyticsCompanionBackup(input), failed);
    assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
    assert.equal(objects.size, 0);
  }
});

test("a corrupt offsite read prevents a completion manifest and cleans only the private workspace", async t => {
  const { input, objects } = await fixture(t);
  const realGet = input.objectStorage.getPrivateObject;
  input.objectStorage.getPrivateObject = async options => {
    const { body } = await realGet(options);
    body[0] ^= 1;
    return { body };
  };
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(objects.size, 1);
  assert.match([...objects.keys()][0], /\.sqlite3\.gz\.enc$/);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
});

test("a failed manifest readback cannot signal success or expose provider messages, and the next run verifies the winner", async t => {
  const { input, objects } = await fixture(t);
  const realGet = input.objectStorage.getPrivateObject;
  input.objectStorage.getPrivateObject = async options => {
    if (options.objectKey.endsWith(".json")) throw new Error("synthetic-private-provider-information");
    return realGet(options);
  };
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(objects.size, 2);
  input.objectStorage.getPrivateObject = realGet;
  const result = await createAnalyticsCompanionBackup(input);
  assert.equal(result.status, "verified");
  assert.equal(objects.size, 2);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
});

test("refuses oversized objects before GET and sanitizes transport errors", async t => {
  const { input, objects, calls } = await fixture(t);
  const head = input.objectStorage.headPrivateObject;
  input.objectStorage.headPrivateObject = async ({ objectKey }) => {
    if (objectKey.endsWith(".json")) return head({ objectKey });
    return { byteSize: 8 * MiB + 1, sha256: "f".repeat(64) };
  };
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(calls.some(call => call[0] === "get"), false);
  assert.equal(objects.size, 1);
  input.objectStorage.headPrivateObject = async () => ({ byteSize: 64 * 1024 + 1, sha256: "f".repeat(64) });
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(calls.some(call => call[0] === "get"), false);
  input.objectStorage.headPrivateObject = async () => { throw Object.assign(new Error("private failure"), { status: 403 }); };
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(objects.size, 1);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
});

test("rejects rehashed but unauthenticated manifests, forged parent bindings, inspection mismatches, and decompression overflow", async t => {
  const { input, objects } = await fixture(t);
  const receipt = await createAnalyticsCompanionBackup(input);
  const original = JSON.parse(objects.get(receipt.manifestObjectKey));
  for (const fields of [
    { parentBackupId: crypto.randomUUID() },
    { encryptionTag: (original.encryptionTag[0] === "A" ? "B" : "A") + original.encryptionTag.slice(1) },
    { storageObjectKey: "production/backups/other.enc" },
    { plainSize: original.plainSize - 1 },
    { databaseInspection: { ...original.databaseInspection, rowCounts: {} } },
    { plainBackupSha256: "0".repeat(64) },
    { expiresAt: original.createdAt },
  ]) {
    const manifest = { ...original, ...fields };
    manifest.manifestChecksum = calculateExternalManifestChecksum(manifest);
    objects.set(receipt.manifestObjectKey, Buffer.from(canonicalize(manifest) + "\n"));
    await assert.rejects(createAnalyticsCompanionBackup(input), failed);
    assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
    assert.equal(objects.size, 2);
  }
});

test("oversized compressed analytics never reaches storage and leaves no partial files", async t => {
  const { input, objects } = await fixture(t);
  edit(input.databasePath, "INSERT INTO analytics_releases VALUES('2026-12-15',randomblob(8388608))");
  await assert.rejects(createAnalyticsCompanionBackup(input), failed);
  assert.equal(objects.size, 0);
  assert.deepEqual(fs.readdirSync(input.temporaryRoot), []);
});
