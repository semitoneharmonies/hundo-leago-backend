const crypto = require("node:crypto");
const fs = require("node:fs");
const { Readable, Writable } = require("node:stream");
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
  // The caller owns a unique workspace and removes partial output on failure.
  // AES-GCM ciphertext has the same length as the compressed plaintext.
  await pipeline(fs.createReadStream(plaintextPath),
    zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }), cipher,
    fs.createWriteStream(encryptedPath, { flags: "wx", mode: 0o600 }), { signal });
  return Object.freeze({ compressedSize: fs.statSync(encryptedPath).size,
    iv: Buffer.from(iv), tag: cipher.getAuthTag() });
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
};
