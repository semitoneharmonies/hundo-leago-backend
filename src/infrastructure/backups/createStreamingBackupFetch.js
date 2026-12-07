const crypto = require("node:crypto");

const CHUNK_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BYTES = 48 * 1024 * 1024;

async function readBoundedDownload(response, maximumBytes, signal) {
  let complete = false;
  try {
    signal?.throwIfAborted();
    const rawLength = response.headers.get("content-length");
    const length = Number(rawLength);
    const encoding = response.headers.get("content-encoding");
    if (!/^(0|[1-9][0-9]*)$/.test(rawLength || "") || !Number.isSafeInteger(length) ||
        length > maximumBytes || (encoding !== null && encoding !== "identity") ||
        (length > 0 && !response.body)) {
      throw new Error("The private object response has no bounded byte length.");
    }
    // This exact-size allocation becomes the client's Buffer view; no chunk
    // array or concatenation retains a second copy of the entire ciphertext.
    const bytes = Buffer.allocUnsafeSlow(length);
    let offset = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        signal?.throwIfAborted();
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > length - offset) {
          throw new Error("The private object response exceeds its byte length.");
        }
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    signal?.throwIfAborted();
    if (offset !== length) throw new Error("The private object response is incomplete.");
    complete = true;
    return bytes.buffer;
  } finally {
    if (!complete) {
      try { await response.body?.cancel(); } catch { /* Retain the original failure. */ }
    }
  }
}

function createStreamingBackupFetch({ fetchImplementation = fetch, maximumDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (typeof fetchImplementation !== "function" || !Number.isSafeInteger(maximumDownloadBytes) ||
      maximumDownloadBytes < 1 || maximumDownloadBytes > MAX_DOWNLOAD_BYTES) {
    throw new TypeError("Backup transport requires a fetch implementation");
  }
  return function streamingBackupFetch(url, options) {
    if (options?.method === "GET") {
      return Promise.resolve(fetchImplementation(url, options)).then(response => {
        if (!response?.ok) return response;
        return { ok: response.ok, status: response.status, headers: response.headers,
          arrayBuffer: () => readBoundedDownload(response, maximumDownloadBytes, options.signal) };
      });
    }
    if (options?.method !== "PUT") return fetchImplementation(url, options);
    const payload = options.body;
    const headers = { ...options.headers };
    const authorization = /^AWS4-HMAC-SHA256 Credential=[^,\r\n]+, SignedHeaders=([a-z0-9;-]+), Signature=[a-f0-9]{64}$/.exec(headers.authorization || "");
    const signedHeaders = authorization?.[1].split(";") || [];
    if (!Buffer.isBuffer(payload) || options.redirect !== "error" || !authorization ||
        Object.keys(headers).some(name => name !== name.toLowerCase()) ||
        !signedHeaders.includes("host") || !signedHeaders.includes("x-amz-content-sha256") ||
        signedHeaders.some(name => typeof headers[name] !== "string") ||
        headers["x-amz-content-sha256"] !== crypto.createHash("sha256").update(payload).digest("hex") ||
        Object.hasOwn(headers, "transfer-encoding") || Object.hasOwn(headers, "content-encoding") ||
        (Object.hasOwn(headers, "if-none-match") &&
          (headers["if-none-match"] !== "*" || !signedHeaders.includes("if-none-match"))) ||
        (Object.hasOwn(headers, "content-length")
          ? headers["content-length"] !== String(payload.length)
          : signedHeaders.includes("content-length"))) {
      throw new TypeError("Backup transport requires an unchanged signed payload");
    }
    headers["content-length"] = String(payload.length);
    // The backup operations own these Buffers and await each PUT before any
    // subsequent work; they never mutate or expose the payload while it streams.
    // Keep that ownership contract: copying the whole Buffer would restore the
    // native-fetch allocation this transport avoids. The existing SigV4 hash,
    // signed headers and conditional-create semantics remain unchanged.
    const body = (async function* () {
      for (let offset = 0; offset < payload.length; offset += CHUNK_BYTES) {
        options.signal?.throwIfAborted();
        yield payload.subarray(offset, Math.min(offset + CHUNK_BYTES, payload.length));
      }
    })();
    // Exact length avoids HTTP chunked transfer. This is the ordinary signed
    // payload, not AWS's separate streaming/chunk-signature encoding.
    return fetchImplementation(url, { ...options, headers, body, duplex: "half" });
  };
}

module.exports = { createStreamingBackupFetch };
