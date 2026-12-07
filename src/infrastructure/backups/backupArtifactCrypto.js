const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable, Transform, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");
const zlib = require("node:zlib");

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function requireBuffer(value, description, length) {
  if (!Buffer.isBuffer(value) || (length !== undefined && value.length !== length)) {
    throw new TypeError(`backup crypto requires ${description}`);
  }
  return value;
}

async function compressAndEncryptBackup({ plaintext, key, aad, randomBytes = crypto.randomBytes } = {}) {
  requireBuffer(plaintext, "a plaintext buffer");
  requireBuffer(key, "a 32-byte key", 32);
  requireBuffer(aad, "canonical additional authenticated data");
  if (typeof randomBytes !== "function") {
    throw new TypeError("backup crypto requires secure randomness");
  }
  const iv = randomBytes(IV_BYTES);
  requireBuffer(iv, "a random 12-byte IV", IV_BYTES);
  const compressed = await gzip(plaintext, { level: zlib.constants.Z_BEST_COMPRESSION });
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  return Object.freeze({
    ciphertext,
    compressedSize: compressed.length,
    iv: Buffer.from(iv),
    tag: cipher.getAuthTag(),
  });
}

async function compressAndEncryptBackupFile({ plaintextPath, encryptedPath, key, aad,
  randomBytes = crypto.randomBytes, signal } = {}) {
  requireBuffer(key, "a 32-byte key", 32);
  requireBuffer(aad, "canonical additional authenticated data");
  if (typeof randomBytes !== "function") throw new TypeError("backup crypto requires secure randomness");
  const iv = randomBytes(IV_BYTES);
  requireBuffer(iv, "a random 12-byte IV", IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const encryptedHash = crypto.createHash("sha256");
  let encryptedBytes = 0;
  // The caller owns a unique workspace and removes partial output on failure.
  // AES-GCM ciphertext has the same length as the compressed plaintext.
  await pipeline(fs.createReadStream(plaintextPath),
    zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }), cipher,
    new Transform({ transform(chunk, encoding, done) {
      encryptedBytes += chunk.length;
      encryptedHash.update(chunk);
      done(null, chunk);
    } }),
    fs.createWriteStream(encryptedPath, { flags: "wx", mode: 0o600 }), { signal });
  if (fs.statSync(encryptedPath).size !== encryptedBytes) throw new Error("Encrypted backup size changed.");
  return Object.freeze({ compressedSize: encryptedBytes, encryptedSha256: encryptedHash.digest("hex"),
    iv: Buffer.from(iv), tag: cipher.getAuthTag() });
}

async function hashDecryptedBackupFile({ ciphertextPath, ownedDirectory, expectedByteSize,
  expectedSha256, maximumPlaintextBytes, expectedFileIdentity, key, aad, iv, tag, signal } = {}) {
  requireBuffer(key, "a 32-byte key", 32);
  requireBuffer(aad, "canonical additional authenticated data");
  requireBuffer(iv, "a 12-byte IV", IV_BYTES);
  requireBuffer(tag, "a 16-byte authentication tag", TAG_BYTES);
  if (typeof ciphertextPath !== "string" || !path.isAbsolute(ciphertextPath) ||
      typeof ownedDirectory !== "string" || !path.isAbsolute(ownedDirectory) ||
      path.dirname(path.resolve(ciphertextPath)) !== fs.realpathSync(ownedDirectory) ||
      fs.realpathSync(ciphertextPath) !== path.resolve(ciphertextPath) ||
      !Number.isSafeInteger(expectedByteSize) || expectedByteSize < 1 ||
      !/^[a-f0-9]{64}$/.test(expectedSha256 || "") ||
      !Number.isSafeInteger(maximumPlaintextBytes) || maximumPlaintextBytes < 1) {
    throw new TypeError("backup crypto requires a bounded owned encrypted file");
  }
  signal?.throwIfAborted();
  const entry = fs.lstatSync(ciphertextPath, { bigint: true });
  const identityFields = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "nlink"];
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n || entry.size !== BigInt(expectedByteSize)) {
    throw new Error("The owned encrypted backup file is invalid.");
  }
  if (expectedFileIdentity && identityFields.some(field => entry[field].toString() !== expectedFileIdentity[field])) {
    throw new Error("The transferred encrypted backup file changed.");
  }
  const fd = fs.openSync(ciphertextPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    for (const field of identityFields) {
      if (before[field] !== entry[field]) throw new Error("The owned encrypted backup file changed.");
    }
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad); decipher.setAuthTag(tag);
    const encryptedHash = crypto.createHash("sha256"), plaintextHash = crypto.createHash("sha256");
    let encryptedBytes = 0, plaintextBytes = 0;
    const encryptedChunks = async function* () {
      let position = 0;
      while (position < expectedByteSize) {
        signal?.throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, expectedByteSize - position));
        const bytes = await new Promise((resolve, reject) => fs.read(fd, chunk, 0, chunk.length, position,
          (error, count) => error ? reject(error) : resolve(count)));
        if (bytes === 0) throw new Error("Encrypted backup ended before its byte bound.");
        position += bytes;
        yield chunk.subarray(0, bytes);
      }
    };
    await pipeline(Readable.from(encryptedChunks(), { objectMode: false, highWaterMark: 64 * 1024 }),
      new Transform({ transform(chunk, encoding, done) {
        encryptedBytes += chunk.length;
        if (encryptedBytes > expectedByteSize) return done(new Error("Encrypted backup exceeds its byte bound."));
        encryptedHash.update(chunk); done(null, chunk);
      } }), decipher, zlib.createGunzip(), new Writable({ write(chunk, encoding, done) {
        plaintextBytes += chunk.length;
        if (plaintextBytes > maximumPlaintextBytes) {
          chunk.fill(0);
          return done(new Error("Decrypted backup exceeds its trusted filesystem capacity bound."));
        }
        plaintextHash.update(chunk); chunk.fill(0); done();
      } }), { signal });
    const after = fs.fstatSync(fd, { bigint: true }), current = fs.lstatSync(ciphertextPath, { bigint: true });
    for (const field of identityFields) {
      if (after[field] !== before[field] || current[field] !== before[field]) {
        throw new Error("The owned encrypted backup file changed.");
      }
    }
    if (!current.isFile() || current.nlink !== 1n || encryptedBytes !== expectedByteSize ||
        encryptedHash.digest("hex") !== expectedSha256) throw new Error("Encrypted backup content changed.");
    // Accept only after the complete GCM authentication, gzip trailer, exact
    // ciphertext hash/length and trusted plaintext bound have all passed.
    return plaintextHash.digest("hex");
  } finally { fs.closeSync(fd); }
}

async function decryptAndDecompressBackup({ ciphertext, key, aad, iv, tag } = {}) {
  requireBuffer(ciphertext, "an encrypted payload");
  requireBuffer(key, "a 32-byte key", 32);
  requireBuffer(aad, "canonical additional authenticated data");
  requireBuffer(iv, "a 12-byte IV", IV_BYTES);
  requireBuffer(tag, "a 16-byte authentication tag", TAG_BYTES);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return gunzip(compressed);
}

async function hashDecryptedBackup({ ciphertext, key, aad, iv, tag, signal } = {}) {
  requireBuffer(ciphertext, "an encrypted payload");
  requireBuffer(key, "a 32-byte key", 32);
  requireBuffer(aad, "canonical additional authenticated data");
  requireBuffer(iv, "a 12-byte IV", IV_BYTES);
  requireBuffer(tag, "a 16-byte authentication tag", TAG_BYTES);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const hash = crypto.createHash("sha256");
  const chunks = function* () {
    for (let offset = 0; offset < ciphertext.length; offset += 64 * 1024) {
      yield ciphertext.subarray(offset, offset + 64 * 1024);
    }
  };
  await pipeline(Readable.from(chunks(), { objectMode: false }), decipher, zlib.createGunzip(),
    new Writable({ write(chunk, encoding, done) {
      hash.update(chunk);
      chunk.fill(0);
      done();
    } }), { signal });
  // No digest is accepted before AES-GCM authentication and gzip both finish.
  return hash.digest("hex");
}

module.exports = {
  ALGORITHM,
  IV_BYTES,
  TAG_BYTES,
  compressAndEncryptBackup,
  compressAndEncryptBackupFile,
  decryptAndDecompressBackup,
  hashDecryptedBackup,
  hashDecryptedBackupFile,
};
