const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const CHUNK_BYTES = 64 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;

function fail(message, code = "BACKUP_FILE_TRANSFER_INVALID") {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function expectedBytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("A bounded private backup file size is required.");
  return value;
}

function privateEntry(stat, directory = false) {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) || stat.isSymbolicLink()) {
    fail("Private backup file ownership is invalid.");
  }
  if (process.platform !== "win32" && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n)) {
    fail("Private backup files require private owner permissions.");
  }
}

function ownedPath(filePath, ownedDirectory) {
  if (typeof filePath !== "string" || typeof ownedDirectory !== "string" ||
      !path.isAbsolute(filePath) || !path.isAbsolute(ownedDirectory) ||
      path.resolve(filePath) !== filePath || path.resolve(ownedDirectory) !== ownedDirectory ||
      path.dirname(filePath) !== ownedDirectory || fs.realpathSync(ownedDirectory) !== ownedDirectory) {
    fail("A direct child of the private backup workspace is required.");
  }
  const directory = fs.lstatSync(ownedDirectory, { bigint: true });
  privateEntry(directory, true);
  return directory;
}

function sameIdentity(actual, expected, includeContent = true) {
  const fields = includeContent ? ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "nlink"] : ["dev", "ino"];
  if (fields.some(key => actual[key] !== expected[key])) fail("The private backup file changed.", "BACKUP_FILE_IDENTITY_CHANGED");
}

async function validateOpenFile(handle, filePath, ownedDirectory, directory, expected) {
  const currentDirectory = ownedPath(filePath, ownedDirectory);
  sameIdentity(currentDirectory, directory, false);
  const descriptor = await handle.stat({ bigint: true });
  const named = fs.lstatSync(filePath, { bigint: true });
  privateEntry(descriptor); privateEntry(named);
  if (fs.realpathSync(filePath) !== filePath) fail("The private backup file no longer resolves exactly.");
  sameIdentity(named, descriptor);
  if (expected) sameIdentity(descriptor, expected);
  return descriptor;
}

async function preparePrivateUpload({ filePath, ownedDirectory, byteSize, sha256, signal }) {
  expectedBytes(byteSize);
  if (!DIGEST.test(sha256 || "")) fail("A private backup file checksum is required.");
  signal?.throwIfAborted();
  const directory = ownedPath(filePath, ownedDirectory);
  const named = fs.lstatSync(filePath, { bigint: true }); privateEntry(named);
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let iterator = null, complete = false, closed = false;
  try {
    const original = await validateOpenFile(handle, filePath, ownedDirectory, directory, named);
    if (original.size !== BigInt(byteSize)) fail("The private backup file size differs.");
    // Verify the known signing digest against this same descriptor before any PUT.
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES), beforeHash = crypto.createHash("sha256");
    let offset = 0;
    while (offset < byteSize) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, byteSize - offset), offset);
      if (!bytesRead) fail("The private backup file is truncated.");
      beforeHash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    if (beforeHash.digest("hex") !== sha256) fail("The private backup file checksum differs.");
    await validateOpenFile(handle, filePath, ownedDirectory, directory, original);
    return {
      byteSize, sha256,
      body(requestSignal) {
        if (iterator || closed) fail("The private backup upload cannot be replayed.");
        iterator = (async function* () {
          const hash = crypto.createHash("sha256"); let sent = 0;
          while (sent < byteSize) {
            signal?.throwIfAborted(); requestSignal?.throwIfAborted();
            // Each yielded chunk remains immutable while fetch owns it.
            const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, byteSize - sent));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, sent);
            if (!bytesRead) fail("The private backup upload is truncated.");
            const bytes = chunk.subarray(0, bytesRead); hash.update(bytes); sent += bytesRead;
            yield bytes;
          }
          signal?.throwIfAborted(); requestSignal?.throwIfAborted();
          if (sent !== byteSize || hash.digest("hex") !== sha256) fail("The private backup upload checksum differs.");
          await validateOpenFile(handle, filePath, ownedDirectory, directory, original);
          complete = true;
        })();
        return iterator;
      },
      async assertComplete() {
        if (!complete) fail("The private backup upload did not complete.");
        await validateOpenFile(handle, filePath, ownedDirectory, directory, original);
      },
      async close() {
        if (closed) return;
        closed = true;
        try { await iterator?.return(); } finally { await handle.close(); }
      },
    };
  } catch (error) {
    try { await handle.close(); } catch { error.cleanupErrorCode = "BACKUP_FILE_CLOSE_FAILED"; }
    throw error;
  }
}

async function downloadPrivateFile({ filePath, ownedDirectory, expectedByteSize, expectedSha256, signal, request }) {
  expectedBytes(expectedByteSize);
  if (!DIGEST.test(expectedSha256 || "") || typeof request !== "function") fail("A verified private download destination is required.");
  signal?.throwIfAborted();
  const directory = ownedPath(filePath, ownedDirectory);
  // O_EXCL makes an existing file, symlink or live-store hardlink an error.
  const handle = await fs.promises.open(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  let original = null, response = null, succeeded = false, primary = null;
  try {
    original = await handle.stat({ bigint: true });
    await validateOpenFile(handle, filePath, ownedDirectory, directory, original);
    const result = await request(); response = result.response;
    signal?.throwIfAborted(); result.signal?.throwIfAborted();
    const raw = response.headers.get("content-length"), encoding = response.headers.get("content-encoding");
    if (!/^(0|[1-9][0-9]*)$/.test(raw || "") || Number(raw) !== expectedByteSize ||
        (encoding !== null && encoding !== "identity") || (expectedByteSize > 0 && !response.body)) {
      fail("The private backup download has an invalid byte length or encoding.");
    }
    const hash = crypto.createHash("sha256"); let received = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        signal?.throwIfAborted(); result.signal?.throwIfAborted();
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > expectedByteSize - received) {
          fail("The private backup download exceeds its byte bound.");
        }
        hash.update(chunk);
        let written = 0;
        while (written < chunk.byteLength) {
          signal?.throwIfAborted(); result.signal?.throwIfAborted();
          const size = Math.min(CHUNK_BYTES, chunk.byteLength - written);
          const part = chunk.subarray(written, written + size);
          const { bytesWritten } = await handle.write(part, 0, part.byteLength, received + written);
          if (!bytesWritten) fail("The private backup download could not be persisted.");
          written += bytesWritten;
        }
        received += chunk.byteLength;
      }
    }
    signal?.throwIfAborted(); result.signal?.throwIfAborted();
    if (received !== expectedByteSize || hash.digest("hex") !== expectedSha256) {
      fail("The private backup download size or checksum differs.");
    }
    await handle.sync();
    const final = await validateOpenFile(handle, filePath, ownedDirectory, directory);
    sameIdentity(final, original, false);
    if (final.size !== BigInt(expectedByteSize)) fail("The persisted private backup size differs.");
    // Exact decimal strings retain nanosecond timestamps and inode precision across callers.
    const fileIdentity = Object.freeze(Object.fromEntries(
      ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "nlink"].map(key => [key, final[key].toString()])
    ));
    succeeded = true;
    return Object.freeze({ filePath, byteSize: expectedByteSize, sha256: expectedSha256, fileIdentity });
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    if (!succeeded) { try { await response?.body?.cancel(); } catch { /* Preserve the original failure. */ } }
    let closeError = null;
    try { await handle.close(); } catch (error) { closeError = error; }
    if (!succeeded) {
      try {
        const currentDirectory = ownedPath(filePath, ownedDirectory); sameIdentity(currentDirectory, directory, false);
        const current = fs.lstatSync(filePath, { bigint: true }); privateEntry(current);
        if (!original) fail("The partial download identity is unverified.");
        sameIdentity(current, original, false);
        fs.unlinkSync(filePath);
      } catch (error) {
        if (primary) primary.cleanupErrorCode = "BACKUP_FILE_CLEANUP_FAILED";
        else throw error;
      }
    }
    if (closeError && !primary) throw closeError;
  }
}

module.exports = { preparePrivateUpload, downloadPrivateFile };
