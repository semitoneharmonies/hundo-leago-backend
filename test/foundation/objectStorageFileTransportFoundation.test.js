const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const test = require("node:test");
const { createS3CompatibleClient } = require("../../src/infrastructure/backups/createS3CompatibleClient");
const { createObjectStorageAdapter } = require("../../src/infrastructure/backups/createObjectStorageAdapter");

const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const hmac = (key, value, encoding) => crypto.createHmac("sha256", key).update(value).digest(encoding);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hundo-file-transport-")); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function source(root, size = 131123) {
  const filePath = path.join(root, "source.enc"), fd = fs.openSync(filePath, "wx", 0o600);
  const block = crypto.randomBytes(Math.min(size, 1024 * 1024)), digest = crypto.createHash("sha256");
  try { for (let offset = 0; offset < size; offset += block.length) {
    const bytes = block.subarray(0, Math.min(block.length, size - offset)); fs.writeSync(fd, bytes); digest.update(bytes);
  } } finally { fs.closeSync(fd); }
  return { filePath, ownedDirectory: root, byteSize: size, sha256: digest.digest("hex") };
}
function storage(fetchImplementation, extra = {}) {
  return createObjectStorageAdapter({ client: createS3CompatibleClient({ endpoint: "https://objects.example.test",
    region: "auto", bucket: "private-backups", accessKeyId: "fixture", secretAccessKey: "fixture-secret",
    now: () => new Date("2026-12-07T12:00:00Z"), fetchImplementation, ...extra }) });
}
function upload(file, extra = {}) {
  return { ...file, objectKey: "staging/backups/source.enc", contentType: "application/octet-stream",
    metadata: { sha256: file.sha256 }, ifAbsent: true, ...extra };
}
function download(root, file, extra = {}) {
  return { objectKey: "staging/backups/source.enc", filePath: path.join(root, "download.enc"), ownedDirectory: root,
    expectedByteSize: file.byteSize, expectedSha256: file.sha256, ...extra };
}
function signature(url, headers, digest) {
  const auth = /^AWS4-HMAC-SHA256 Credential=fixture\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(headers.get("authorization"));
  assert(auth);
  const canonicalHeaders = auth[2].split(";").map(name => `${name}:${headers.get(name).replace(/\s+/g, " ").trim()}\n`).join("");
  const canonical = ["PUT", new URL(url).pathname, "", canonicalHeaders, auth[2], digest].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4fixture-secret", auth[1].split("/")[0]), "auto"), "s3"), "aws4_request");
  assert.equal(hmac(key, ["AWS4-HMAC-SHA256", headers.get("x-amz-date"), auth[1], hash(canonical)].join("\n"), "hex"), auth[3]);
  assert(auth[2].split(";").includes("content-length"));
}
async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("file transport uses real HTTP and disk for objects beyond48MiB with unchanged SigV4 and private bytes", async t => {
  const root = fixture(t), file = source(root, 49 * 1024 * 1024 + 17), remote = path.join(root, "remote.enc");
  let puts = 0, gets = 0, bufferedCalls = 0; const errors = [];
  const origin = await listen(t, (req, res) => { void (async () => {
    if (req.method === "PUT") {
      puts++; assert.equal(req.headers["content-length"], String(file.byteSize));
      assert.equal(req.headers["transfer-encoding"], undefined); assert.equal(req.headers["if-none-match"], "*");
      const handle = await fs.promises.open(remote, "wx", 0o600), digest = crypto.createHash("sha256"); let size = 0;
      try { for await (const bytes of req) { digest.update(bytes); size += bytes.length; await handle.writeFile(bytes); } }
      finally { await handle.close(); }
      assert.equal(size, file.byteSize); const actual = digest.digest("hex"); assert.equal(actual, file.sha256);
      signature("https://objects.example.test" + req.url, new Headers(req.headers), actual); res.end();
    } else { gets++; res.writeHead(200, { "content-length": String(file.byteSize) }); fs.createReadStream(remote, { highWaterMark: 65536 }).pipe(res); }
  })().catch(error => { errors.push(error); res.writeHead(500); res.end(); }); });
  const adapter = storage(async () => { bufferedCalls++; throw new Error("Buffered path forbidden for ciphertext"); }, {
    endpoint: origin.replace("http:", "https:"),
    fileFetchImplementation: async (url, options) => {
      const response = await fetch(origin + new URL(url).pathname, options);
      response.arrayBuffer = () => { throw new Error("Whole-ciphertext aggregation forbidden"); };
      return response;
    }, requestTimeoutMs: 10000,
  });
  try { await adapter.putPrivateFile(upload(file)); } catch (error) { throw errors[0] || error; }
  const target = download(root, file), result = await adapter.getPrivateObjectToFile(target);
  assert.equal(result.filePath, target.filePath); assert.equal(result.byteSize, file.byteSize); assert.equal(result.sha256, file.sha256);
  const finalStat = fs.lstatSync(target.filePath, { bigint: true });
  assert.deepEqual(result.fileIdentity, Object.fromEntries(
    ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "nlink"].map(key => [key, finalStat[key].toString()])
  ));
  assert(Object.isFrozen(result)); assert(Object.isFrozen(result.fileIdentity));
  const digest = crypto.createHash("sha256"); for await (const bytes of fs.createReadStream(target.filePath)) digest.update(bytes);
  assert.equal(digest.digest("hex"), file.sha256); assert.equal(bufferedCalls, 0); assert.equal(puts, 1); assert.equal(gets, 1); assert.deepEqual(errors, []);
});

test("file upload handles empty and multichunk files, exact signed length, and explicit overwrite semantics", async t => {
  for (const size of [0, 131123]) {
    const root = fixture(t), file = source(root, size); let requests = 0;
    const adapter = storage(async (url, options) => {
      requests++; assert.equal(options.method, "PUT"); assert.equal(options.duplex, "half");
      assert.equal(options.headers["content-length"], String(size)); assert.equal(options.headers["if-none-match"], undefined);
      const digest = crypto.createHash("sha256"); let seen = 0;
      for await (const bytes of options.body) { assert(bytes.length <= 65536); digest.update(bytes); seen += bytes.length; }
      assert.equal(seen, size); assert.equal(digest.digest("hex"), file.sha256);
      signature(url, new Headers(options.headers), file.sha256); return { ok: true };
    });
    assert.equal((await adapter.putPrivateFile(upload(file, { ifAbsent: false }))).stored, true); assert.equal(requests, 1);
  }
});

test("source checksum, size and hardlink failures stop before network and preserve the file", async t => {
  const root = fixture(t), file = source(root); let requests = 0;
  const adapter = storage(async () => { requests++; return { ok: true }; });
  await assert.rejects(adapter.putPrivateFile(upload(file, { sha256: "0".repeat(64) })));
  await assert.rejects(adapter.putPrivateFile(upload(file, { byteSize: file.byteSize + 1 })));
  const alias = path.join(root, "alias.enc"); fs.linkSync(file.filePath, alias);
  await assert.rejects(adapter.putPrivateFile(upload(file))); assert.equal(requests, 0);
  assert.equal(fs.statSync(file.filePath).size, file.byteSize);
});

test("upload detects same-file mutation during streaming and never reports stored", async t => {
  const root = fixture(t), file = source(root); let consumed = 0;
  const adapter = storage(async (url, options) => {
    for await (const bytes of options.body) {
      consumed += bytes.length;
      if (consumed <= 65536) { const fd = fs.openSync(file.filePath, "r+"); try { fs.writeSync(fd, Buffer.from([255]), 0, 1, file.byteSize - 1); } finally { fs.closeSync(fd); } }
    }
    return { ok: true };
  });
  await assert.rejects(adapter.putPrivateFile(upload(file))); assert(consumed > 0); assert(fs.existsSync(file.filePath));
});

test("conditional PUT failure preserves provider code and does not remove source", async t => {
  const root = fixture(t), file = source(root); let requests = 0;
  const adapter = storage(async () => { requests++; return new Response(null, { status: 412 }); });
  await assert.rejects(adapter.putPrivateFile(upload(file)), { code: "BACKUP_OBJECT_STORAGE_FAILED", status: 412 });
  assert.equal(requests, 1); assert.equal(fs.statSync(file.filePath).size, file.byteSize);
});

test("native HTTP early success cannot report an unfinished file upload and closes without hanging", { timeout: 5000 }, async t => {
  const root = fixture(t), file = source(root, 32 * 1024 * 1024); let reached = false;
  const origin = await listen(t, (req, res) => { reached = true; req.on("error", () => {}); res.end("early"); });
  const adapter = storage((url, options) => fetch(origin + new URL(url).pathname, options), { requestTimeoutMs: 2000 });
  await assert.rejects(adapter.putPrivateFile(upload(file)));
  assert(reached); assert.equal(fs.statSync(file.filePath).size, file.byteSize);
});

test("download rejects missing, oversized, encoded, truncated, overlong or corrupt bytes and closes only its partial", async t => {
  const good = Buffer.from("verified");
  for (const [body, headers] of [[good, {}], [good, { "content-length": "9" }], [good, { "content-length": "8", "content-encoding": "gzip" }],
    [good.subarray(0, 7), { "content-length": "8" }], [Buffer.concat([good, Buffer.from("x")]), { "content-length": "8" }],
    [Buffer.from("modified"), { "content-length": "8" }]]) {
    const root = fixture(t), file = { byteSize: 8, sha256: hash(good) }, sentinel = path.join(root, "retained.enc"); fs.writeFileSync(sentinel, "retained");
    const adapter = storage(async () => new Response(body, { headers })), target = download(root, file);
    await assert.rejects(adapter.getPrivateObjectToFile(target)); assert(!fs.existsSync(target.filePath)); assert.equal(fs.readFileSync(sentinel, "utf8"), "retained");
  }
});

test("download refuses existing destinations, outside paths and pre-aborted work before network", async t => {
  const root = fixture(t), file = source(root), target = download(root, file); fs.writeFileSync(target.filePath, "existing");
  let requests = 0; const adapter = storage(async () => { requests++; });
  await assert.rejects(adapter.getPrivateObjectToFile(target), { code: "EEXIST" }); assert.equal(fs.readFileSync(target.filePath, "utf8"), "existing");
  await assert.rejects(adapter.getPrivateObjectToFile({ ...target, filePath: path.join(root, "..", "outside.enc") }));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(adapter.getPrivateObjectToFile({ ...target, filePath: path.join(root, "aborted.enc"), signal: controller.signal }), { name: "AbortError" });
  assert.equal(requests, 0); assert(!fs.existsSync(path.join(root, "aborted.enc")));
});

test("native HTTP incomplete file GET respects timeout and removes only the exclusive partial", async t => {
  const root = fixture(t), target = download(root, { byteSize: 1024 * 1024, sha256: "a".repeat(64) }); let reached = false;
  const origin = await listen(t, (req, res) => { reached = true; req.on("error", () => {}); res.on("error", () => {}); res.writeHead(200, { "content-length": String(target.expectedByteSize) }); res.write(Buffer.alloc(65536)); });
  const adapter = storage((url, options) => fetch(origin + new URL(url).pathname, options), { requestTimeoutMs: 100 });
  await assert.rejects(adapter.getPrivateObjectToFile(target), error => ["AbortError", "TimeoutError"].includes(error.name));
  assert(reached); assert(!fs.existsSync(target.filePath));
});

test("native HTTP file PUT respects caller abort without deleting source or claiming completion", async t => {
  const root = fixture(t), file = source(root, 8 * 1024 * 1024), controller = new AbortController(); let reached = false;
  const origin = await listen(t, req => { req.on("error", () => {}); req.once("data", () => { reached = true; req.pause(); controller.abort(); }); });
  const adapter = storage((url, options) => fetch(origin + new URL(url).pathname, options), { requestTimeoutMs: 5000 });
  await assert.rejects(adapter.putPrivateFile(upload(file, { signal: controller.signal })), error => ["AbortError", "TimeoutError"].includes(error.name));
  assert(reached); assert.equal(fs.statSync(file.filePath).size, file.byteSize);
});

test("download never unlinks a substituted destination and preserves the original failure", async t => {
  const root = fixture(t), data = Buffer.from("verified"), target = download(root, { byteSize: data.length, sha256: hash(data) });
  const protectedFile = path.join(root, "protected.enc"); fs.writeFileSync(protectedFile, "protected", { mode: 0o600 });
  const adapter = storage(async () => {
    fs.unlinkSync(target.filePath); fs.linkSync(protectedFile, target.filePath);
    return new Response(data, { headers: { "content-length": String(data.length) } });
  });
  await assert.rejects(adapter.getPrivateObjectToFile(target), error => error.cleanupErrorCode === "BACKUP_FILE_CLEANUP_FAILED");
  assert.equal(fs.readFileSync(protectedFile, "utf8"), "protected"); assert.equal(fs.readFileSync(target.filePath, "utf8"), "protected");
});

test("download handles exact empty file and transport errors without a buffered fallback", async t => {
  const root = fixture(t), target = download(root, { byteSize: 0, sha256: hash(Buffer.alloc(0)) });
  const adapter = storage(async () => new Response(null, { headers: { "content-length": "0" } }));
  assert.equal((await adapter.getPrivateObjectToFile(target)).byteSize, 0); assert.equal(fs.statSync(target.filePath).size, 0);
  const failed = { ...target, filePath: path.join(root, "failed.enc") };
  await assert.rejects(storage(async () => { throw Object.assign(new Error("synthetic transport failure"), { code: "ECONNRESET" }); }).getPrivateObjectToFile(failed), { code: "ECONNRESET" });
  assert(!fs.existsSync(failed.filePath));
});
