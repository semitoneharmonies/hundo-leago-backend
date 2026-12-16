"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");
const { ANALYTICS_DATABASE_ID } = require("../../analytics/createAggregateAnalyticsStore");
const { TWICE_WEEKLY_CADENCE, latestTwiceWeeklyOccurrence } = require("../../domain/backups/scheduledBackupContract");
const { openReadonlyDatabase } = require("../../infrastructure/database/connection");
const { assertDatabaseIdentity } = require("../../infrastructure/database/databaseIdentity");
const { inspectDatabase } = require("../../infrastructure/database/sqliteBackup");
const { canonicalize } = require("../../infrastructure/migration/sourceInventory");
const { calculateExternalManifestChecksum, minimumRetentionExpiry } = require("./createEncryptedOffsiteBackup");
const { receiptForManifest } = require("./scheduledBackupReceipt");

const MiB = 1024 * 1024;
const MAX_PLAIN = 64 * MiB;
const MAX_ENCRYPTED = 8 * MiB;
const MAX_MANIFEST = 64 * 1024;
const SCRATCH_QUOTA = 2_000_000_000;
const SCRATCH_REQUIRED = 2 * MAX_PLAIN + MAX_ENCRYPTED + 128 * MiB;
const SUFFIX = ".analytics.sqlite3";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const REQUIRED = ["analytics_metadata", "analytics_daily", "analytics_expansion", "analytics_metrics",
  "analytics_time_blocks", "analytics_releases"];
const ALLOWED = new Set([...REQUIRED, "analytics_page_detail", "analytics_league_detail", "analytics_league_daily"]);
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const encode = value => Buffer.from(canonicalize(value) + "\n");
const prefix = config => config.objectStorage.prefix + "companions/hundo-analytics-sidecar_production_";
const artifactKey = (config, id) => prefix(config) + id + ".sqlite3.gz.enc";
const manifestKey = (config, parentId) => prefix(config) + parentId + ".analytics-sidecar.json";

function check(condition) {
  if (!condition) throw new Error("Invalid analytics backup evidence.");
}

function timestamp(clock) {
  const value = clock();
  check(Number.isSafeInteger(value) && value > 0);
  return new Date(value).toISOString();
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function verifyParent({ config, mainManifest: main, backendBuildId, databasePath }) {
  check(config.appEnv === "production" && config.scheduleEnabled === true &&
    /^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}\/$/.test(config.objectStorage.prefix) && !config.objectStorage.prefix.includes("//"));
  check(config.encryption.algorithm === "AES-256-GCM" && Buffer.isBuffer(config.encryption.key.value) &&
    config.encryption.key.value.length === 32 && config.encryption.keyVersion === main.encryptionKeyVersion);
  check(typeof backendBuildId === "string" && backendBuildId.trim() && backendBuildId.length <= 128);
  check(main.formatVersion === 2 && main.manifestChecksum === calculateExternalManifestChecksum(main));
  const { jobRunId, occurrenceKey } = main.scheduledOccurrence;
  const due = Number(occurrenceKey.split(":")[1]);
  check(UUID.test(jobRunId) && Number.isSafeInteger(due) && due === latestTwiceWeeklyOccurrence(due) &&
    due <= Date.parse(main.createdAt) && occurrenceKey === TWICE_WEEKLY_CADENCE + ":" + due);
  receiptForManifest({ config, manifest: main, claim: { runId: jobRunId, occurrenceKey, cadence: TWICE_WEEKLY_CADENCE } });

  const root = config.persistentRoot;
  check(path.isAbsolute(root) && fs.realpathSync(root) === root && databasePath.endsWith(SUFFIX));
  const parent = databasePath.slice(0, -SUFFIX.length);
  for (const file of [parent, databasePath]) {
    const stat = fs.lstatSync(file);
    check(inside(root, file) && fs.realpathSync(file) === file && stat.isFile() && stat.nlink === 1);
  }
  const db = openReadonlyDatabase({ databasePath: parent });
  try { assertDatabaseIdentity(db, config); } finally { db.close(); }
}

// Host free space need not reflect the service quota. Walk only the scratch
// namespace, never following links. Count even sparse files conservatively.
async function readScratchUsage({ temporaryRoot }) {
  let entries = 0, used = 0;
  async function visit(file, depth) {
    check(++entries <= 100_000 && depth <= 64);
    const stat = await fs.promises.lstat(file);
    used += Math.max(stat.size, (stat.blocks || 0) * 512);
    check(Number.isSafeInteger(used) && used <= SCRATCH_QUOTA - SCRATCH_REQUIRED);
    if (!stat.isDirectory()) return;
    const directory = await fs.promises.opendir(file);
    for await (const entry of directory) {
      try { await visit(path.join(file, entry.name), depth + 1); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  await visit(temporaryRoot, 0);
  return used;
}

async function workspace({ config, temporaryRoot = os.tmpdir(), readScratchUsage: measure = readScratchUsage }) {
  const root = fs.realpathSync(temporaryRoot);
  check(path.isAbsolute(temporaryRoot) && root === path.resolve(temporaryRoot) && fs.lstatSync(root).isDirectory() &&
    root !== config.persistentRoot && !inside(config.persistentRoot, root));
  const used = await measure({ temporaryRoot: root });
  const { bavail, bsize } = fs.statfsSync(root, { bigint: true });
  check(Number.isSafeInteger(used) && used >= 0 && SCRATCH_QUOTA - used >= SCRATCH_REQUIRED &&
    bavail * bsize >= BigInt(SCRATCH_REQUIRED));
  const dir = fs.mkdtempSync(path.join(root, "hundo-analytics-backup-"));
  const identity = fs.lstatSync(dir);
  check(path.dirname(dir) === root && fs.realpathSync(dir) === dir && identity.isDirectory());
  fs.chmodSync(dir, 0o700);
  return {
    snapshot: path.join(dir, "snapshot.sqlite3"), encrypted: path.join(dir, "backup.enc"),
    restored: path.join(dir, "restored.sqlite3"),
    close() {
      const current = fs.lstatSync(dir);
      check(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && fs.realpathSync(dir) === dir);
      for (const name of fs.readdirSync(dir)) {
        check(/^(?:(?:snapshot|restored)\.sqlite3(?:-wal|-shm|-journal)?|backup\.enc)$/.test(name));
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        check(stat.isFile() && stat.nlink === 1);
        fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    },
  };
}

function verifySchema(db) {
  check(db.prepare("PRAGMA application_id").get().application_id === ANALYTICS_DATABASE_ID &&
    db.prepare("PRAGMA user_version").get().user_version === 2);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 10")
    .all().map(row => row.name);
  check(REQUIRED.every(name => tables.includes(name)) && tables.every(name => ALLOWED.has(name)));
}

async function snapshot(databasePath, target) {
  // Match the analytics writer's SQLite library and pin a bounded read snapshot.
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; BEGIN");
    verifySchema(db);
    const size = db.prepare("PRAGMA page_size").get().page_size * db.prepare("PRAGMA page_count").get().page_count;
    check(size > 0 && size <= MAX_PLAIN);
    await backup(db, target);
  } finally { db.close(); }
  fs.chmodSync(target, 0o600);
  const size = fs.statSync(target).size;
  check(size > 0 && size <= MAX_PLAIN);
  return size;
}

function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    verifySchema(db);
    // Reject the first violation before the shared inspector collects all rows.
    check(!db.prepare("PRAGMA foreign_key_check").get());
  } finally { db.close(); }
  return inspectDatabase(file);
}

// Keep the reviewed version-1 analytics sidecar AAD and recovery format.
function sidecarAad(manifest) {
  const keys = ["formatVersion", "backupKind", "backupId", "environment", "environmentId", "parentDatabaseId",
    "parentBackupId", "createdAt", "reason", "backendBuildId", "schemaVersion", "applicationId",
    "encryptionAlgorithm", "encryptionKeyVersion", "storageObjectKey"];
  return Buffer.from(canonicalize(Object.fromEntries(keys.map(key => [key, manifest[key]]))));
}

function bounded(maximum, digest) {
  let size = 0;
  return new Transform({
    transform(chunk, encoding, next) {
      size += chunk.length;
      if (size > maximum) return next(new Error("Backup limit exceeded."));
      digest?.update(chunk);
      next(null, chunk);
    },
  });
}

async function readObject(storage, key, maximum, optional = false) {
  let head;
  try { head = await storage.headPrivateObject({ objectKey: key }); }
  catch (error) {
    if (optional && error.code === "BACKUP_OBJECT_STORAGE_FAILED" && error.status === 404) return null;
    throw error;
  }
  if (optional && head === null) return null;
  check(Number.isSafeInteger(head.byteSize) && head.byteSize > 0 && head.byteSize <= maximum && DIGEST.test(head.sha256));
  const { body } = await storage.getPrivateObject({ objectKey: key, expectedBytes: head.byteSize });
  check(Buffer.isBuffer(body) && body.length === head.byteSize && sha256(body) === head.sha256);
  return body;
}

async function store(storage, key, body, contentType, metadata) {
  await storage.putPrivateObject({ objectKey: key, body, contentType, ifAbsent: true,
    metadata: { ...metadata, sha256: sha256(body) } });
}

async function recover({ config, objectStorage }, manifest, work) {
  const encrypted = await readObject(objectStorage, manifest.storageObjectKey, MAX_ENCRYPTED);
  check(encrypted.length === manifest.encryptedSize && sha256(encrypted) === manifest.encryptedArtifactSha256);
  const aad = sidecarAad(manifest);
  check(sha256(aad) === manifest.aadSha256);
  const decipher = crypto.createDecipheriv("aes-256-gcm", config.encryption.key.value,
    Buffer.from(manifest.encryptionIv, "base64url"));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(manifest.encryptionTag, "base64url"));
  const digest = crypto.createHash("sha256");
  await pipeline([encrypted], decipher, zlib.createGunzip(), bounded(manifest.plainSize, digest),
    fs.createWriteStream(work.restored, { flags: "wx", mode: 0o600 }));
  check(fs.statSync(work.restored).size === manifest.plainSize && digest.digest("hex") === manifest.plainBackupSha256);
  check(canonicalize(inspect(work.restored)) === canonicalize(manifest.databaseInspection));
}

function identity({ config, mainManifest: main }, backupId) {
  return {
    formatVersion: 1, backupKind: "hundo-analytics-sidecar", backupId, environment: config.appEnv,
    environmentId: config.environmentId, parentDatabaseId: config.databaseId, parentBackupId: main.backupId,
    parentManifestChecksum: main.manifestChecksum, reason: main.reason, requestedByType: "backup_scheduler",
    requestedById: main.scheduledOccurrence.jobRunId, schemaVersion: 2, applicationId: ANALYTICS_DATABASE_ID,
    encryptionAlgorithm: config.encryption.algorithm, encryptionKeyVersion: config.encryption.keyVersion,
    storageObjectKey: artifactKey(config, backupId), manifestObjectKey: manifestKey(config, main.backupId),
    retentionClass: TWICE_WEEKLY_CADENCE, keepIndefinitely: false,
  };
}

const verified = Object.freeze({
  integrity: "ok", foreignKeyViolationCount: 0, remoteByteSizeMatched: true,
  remoteSha256Matched: true, remoteRestoreVerified: true,
});

function validateManifest(bytes, input) {
  const m = JSON.parse(bytes.toString("utf8"));
  check(bytes.equals(encode(m)) && m.manifestChecksum === calculateExternalManifestChecksum(m));
  check(UUID.test(m.backupId) && m.backupId !== input.mainManifest.backupId);
  for (const [name, value] of Object.entries(identity(input, m.backupId))) check(m[name] === value);
  check(typeof m.backendBuildId === "string" && m.backendBuildId.trim() && m.backendBuildId.length <= 128);
  check(Date.parse(m.createdAt) >= Date.parse(input.mainManifest.completedAt) &&
    Date.parse(m.completedAt) >= Date.parse(m.createdAt) &&
    m.expiresAt === minimumRetentionExpiry(Date.parse(m.createdAt), m.retentionClass));
  check(Number.isSafeInteger(m.plainSize) && m.plainSize > 0 && m.plainSize <= MAX_PLAIN &&
    Number.isSafeInteger(m.encryptedSize) && m.encryptedSize > 0 && m.encryptedSize <= MAX_ENCRYPTED &&
    m.compressedSize === m.encryptedSize && /^[A-Za-z0-9_-]{16}$/.test(m.encryptionIv) &&
    /^[A-Za-z0-9_-]{22}$/.test(m.encryptionTag) && canonicalize(m.verificationResults) === canonicalize(verified));
  return m;
}

async function capture(input, work) {
  const { config, databasePath, objectStorage, backendBuildId, nowMs = Date.now } = input;
  const createdAt = timestamp(nowMs);
  check(Date.parse(createdAt) >= Date.parse(input.mainManifest.completedAt));
  const plainSize = await snapshot(databasePath, work.snapshot);
  const base = {
    ...identity(input, crypto.randomUUID()), backendBuildId, createdAt,
    expiresAt: minimumRetentionExpiry(Date.parse(createdAt), TWICE_WEEKLY_CADENCE),
    databaseInspection: inspect(work.snapshot), sourceDatabaseSize: fs.statSync(databasePath).size, plainSize,
  };
  const iv = crypto.randomBytes(12);
  const aad = sidecarAad(base);
  const cipher = crypto.createCipheriv("aes-256-gcm", config.encryption.key.value, iv);
  cipher.setAAD(aad);
  const digest = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(work.snapshot), bounded(plainSize, digest), zlib.createGzip(), cipher,
    bounded(MAX_ENCRYPTED), fs.createWriteStream(work.encrypted, { flags: "wx", mode: 0o600 }));
  check(fs.statSync(work.encrypted).size <= MAX_ENCRYPTED);
  const encrypted = await fs.promises.readFile(work.encrypted);
  const evidence = {
    ...base, plainBackupSha256: digest.digest("hex"), encryptedSize: encrypted.length, compressedSize: encrypted.length,
    encryptedArtifactSha256: sha256(encrypted), encryptionIv: iv.toString("base64url"),
    encryptionTag: cipher.getAuthTag().toString("base64url"), aadSha256: sha256(aad),
  };
  await store(objectStorage, base.storageObjectKey, encrypted, "application/octet-stream",
    { "key-version": base.encryptionKeyVersion });
  // The immutable per-parent manifest doubles as the completion record. Never
  // publish it until the actual remote ciphertext has passed isolated recovery.
  await recover(input, evidence, work);
  const payload = { ...evidence, completedAt: timestamp(nowMs), verificationResults: verified };
  check(Date.parse(payload.completedAt) >= Date.parse(createdAt));
  const bytes = encode({ ...payload, manifestChecksum: calculateExternalManifestChecksum(payload) });
  check(bytes.length <= MAX_MANIFEST);
  await store(objectStorage, base.manifestObjectKey, bytes, "application/json", { "backup-id": base.backupId });
  const remote = await readObject(objectStorage, base.manifestObjectKey, MAX_MANIFEST);
  check(remote.equals(bytes));
  return validateManifest(remote, input);
}

async function createAnalyticsCompanionBackup(input) {
  try {
    verifyParent(input);
    const { config, mainManifest, objectStorage } = input;
    const work = await workspace(input);
    try {
      const key = manifestKey(config, mainManifest.backupId);
      const existing = await readObject(objectStorage, key, MAX_MANIFEST, true);
      const manifest = existing ? validateManifest(existing, input) : await capture(input, work);
      if (existing) await recover(input, manifest, work);
      return Object.freeze({
        status: "verified", backupId: manifest.backupId, parentBackupId: manifest.parentBackupId,
        manifestObjectKey: key, manifestChecksum: manifest.manifestChecksum, storageObjectKey: manifest.storageObjectKey,
        encryptedArtifactSha256: manifest.encryptedArtifactSha256, plainBackupSha256: manifest.plainBackupSha256,
        encryptedSize: manifest.encryptedSize,
      });
    } finally { work.close(); }
  } catch {
    const error = new Error("The automatic analytics backup could not be verified.");
    error.code = "ANALYTICS_BACKUP_FAILED";
    throw error;
  }
}

module.exports = { createAnalyticsCompanionBackup };
