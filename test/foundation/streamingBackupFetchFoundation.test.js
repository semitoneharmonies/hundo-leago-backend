const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const test = require("node:test");
const { createStreamingBackupFetch } = require("../../src/infrastructure/backups/createStreamingBackupFetch");
const { createS3CompatibleClient } = require("../../src/infrastructure/backups/createS3CompatibleClient");
const { createObjectStorageAdapter } = require("../../src/infrastructure/backups/createObjectStorageAdapter");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value, encoding) => crypto.createHmac("sha256", key).update(value).digest(encoding);
function client(fetchImplementation, extra = {}) {
  return createS3CompatibleClient({ endpoint: "https://objects.example.test", region: "auto", bucket: "test-backup",
    accessKeyId: "fixture", secretAccessKey: "fixture-secret", now: () => new Date("2026-12-07T12:00:00.000Z"),
    fetchImplementation, ...extra });
}
function put(body, extra = {}) {
  return { key: "staging/backups/test.enc", body, contentType: "application/octet-stream",
    metadata: { sha256: hash(body) }, visibility: "private", ...extra };
}
async function signed(body, extra = {}) {
  let result;
  await client(async (url, options) => { result = { url, options }; return { ok: true }; }).putObject(put(body, extra));
  return result;
}
function verifySignature(url, headers, payloadHash) {
  const match = /Credential=fixture\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})/.exec(headers.get("authorization"));
  assert(match);
  const canonicalHeaders = match[2].split(";").map(name => `${name}:${headers.get(name).replace(/\s+/g, " ").trim()}\n`).join("");
  const canonical = ["PUT", new URL(url).pathname, "", canonicalHeaders, match[2], payloadHash].join("\n");
  const signingKey = hmac(hmac(hmac(hmac("AWS4fixture-secret", match[1].split("/")[0]), "auto"), "s3"), "aws4_request");
  assert.equal(hmac(signingKey, ["AWS4-HMAC-SHA256", headers.get("x-amz-date"), match[1], hash(canonical)].join("\n"), "hex"), match[3]);
}
async function listen(t, listener) {
  const server = http.createServer(listener);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("backup PUT streams bounded chunks with unchanged signature, headers and signal", async () => {
  const payload = crypto.randomBytes(200003), { url, options } = await signed(payload, { ifNoneMatch: "*" });
  const controller = new AbortController(); options.signal = controller.signal;
  const originalHeaders = { ...options.headers };
  const transport = createStreamingBackupFetch({ fetchImplementation: async (target, streamed) => {
    assert.equal(target, url); assert.equal(streamed.signal, options.signal); assert.equal(streamed.redirect, "error");
    assert.equal(streamed.duplex, "half"); assert.equal(streamed.headers["content-length"], String(payload.length));
    for (const [name, value] of Object.entries(originalHeaders)) assert.equal(streamed.headers[name], value);
    const request = new Request(target, streamed), digest = crypto.createHash("sha256"); let size = 0;
    for await (const chunk of request.body) { assert(chunk.length <= 65536); size += chunk.length; digest.update(chunk); }
    assert.equal(size, payload.length); assert.equal(digest.digest("hex"), hash(payload));
    verifySignature(target, request.headers, hash(payload)); return { ok: true };
  } });
  await transport(url, options); assert.deepEqual(options.headers, originalHeaders); assert.equal(options.body, payload);
});

test("GET request options, unsuccessful responses and HEAD pass through unchanged", async () => {
  for (const method of ["GET", "HEAD"]) {
    const options = { method, headers: { fixture: "value" }, signal: new AbortController().signal };
    const response = { ok: false, status: 404 };
    const transport = createStreamingBackupFetch({ fetchImplementation: async (url, input) => {
      assert.equal(url, "https://objects.example.test/object"); assert.equal(input, options); return response;
    } });
    assert.equal(await transport("https://objects.example.test/object", options), response);
  }
});

test("bounded GET returns exact empty and limit-sized payloads without native arrayBuffer aggregation", async () => {
  for (const size of [0, 5]) {
    const payload = Buffer.alloc(size, 7);
    const response = new Response(payload, { headers: { "content-length": String(size) } });
    response.arrayBuffer = () => { throw new Error("Native aggregate copy must not run"); };
    const transport = createStreamingBackupFetch({ maximumDownloadBytes: 5, fetchImplementation: async () => response });
    const downloaded = await (await transport("https://objects.example.test/object", { method: "GET" })).arrayBuffer();
    assert.equal(downloaded.byteLength, size); assert.deepEqual(Buffer.from(downloaded), payload);
  }
});

test("bounded GET rejects absent, oversized, encoded, truncated and overlong responses", async () => {
  for (const [payload, headers] of [[Buffer.alloc(1), {}], [Buffer.alloc(1), { "content-length": "6" }],
    [Buffer.alloc(1), { "content-length": "1", "content-encoding": "gzip" }],
    [Buffer.alloc(1), { "content-length": "2" }], [Buffer.alloc(2), { "content-length": "1" }]]) {
    const transport = createStreamingBackupFetch({ maximumDownloadBytes: 5,
      fetchImplementation: async () => new Response(payload, { headers }) });
    await assert.rejects((await transport("https://objects.example.test/object", { method: "GET" })).arrayBuffer(), /private object response/);
  }
  const oversized = createStreamingBackupFetch({ fetchImplementation: async () => new Response(null,
    { headers: { "content-length": String(48 * 1024 * 1024 + 1) } }) });
  await assert.rejects((await oversized("https://objects.example.test/object", { method: "GET" })).arrayBuffer(), /bounded byte length/);
});

test("default adapter protects cached buffers while explicitly owned downloads stay fresh across GETs", async () => {
  const cached = Buffer.from("safe");
  const shared = { getObject: async () => ({ body: cached }), putObject() {}, headObject() {} };
  const standard = createObjectStorageAdapter({ client: shared });
  const defensive = await standard.getPrivateObject({ objectKey: "object" });
  assert.notEqual(defensive.body, cached); defensive.body.fill(0); assert.equal(cached.toString(), "safe");
  let requests = 0;
  const transport = createStreamingBackupFetch({ fetchImplementation: async () => {
    requests++; return new Response(Buffer.from("safe"), { headers: { "content-length": "4" } });
  } });
  const adapter = createObjectStorageAdapter({ client: client(transport), clientOwnsDownloadedBuffers: true });
  const first = await adapter.getPrivateObject({ objectKey: "object" }); first.body.fill(0);
  const second = await adapter.getPrivateObject({ objectKey: "object" });
  assert.equal(second.body.toString(), "safe"); assert.notEqual(first.body.buffer, second.body.buffer); assert.equal(requests, 2);
  assert.throws(() => createObjectStorageAdapter({ client: shared, clientOwnsDownloadedBuffers: "true" }), /download ownership/);
});

test("real HTTP bounded GET cancels an incomplete response and retains request timeout", async t => {
  let reached = 0;
  const origin = await listen(t, (req, res) => {
    reached++; req.on("error", () => {}); res.on("error", () => {});
    res.writeHead(200, { "content-length": String(1024 * 1024) }); res.write(Buffer.alloc(65536));
  });
  const transport = createStreamingBackupFetch({ fetchImplementation: (url, options) => fetch(origin + new URL(url).pathname, options) });
  await assert.rejects(client(transport, { requestTimeoutMs: 100 }).getObject({ key: "object" }),
    error => ["AbortError", "TimeoutError"].includes(error.name));
  assert.equal(reached, 1);
});

test("altered signed payload or framing is rejected before any transport request", async () => {
  const { url, options } = await signed(Buffer.from("fixture"), { ifNoneMatch: "*" });
  let requests = 0;
  const transport = createStreamingBackupFetch({ fetchImplementation: () => { requests++; } });
  for (const [name, value] of [["authorization", ""], ["if-none-match", "changed"], ["x-amz-content-sha256", "0".repeat(64)],
    ["content-length", "999"], ["transfer-encoding", "chunked"], ["content-encoding", "aws-chunked"]]) {
    assert.throws(() => transport(url, { ...options, headers: { ...options.headers, [name]: value } }), /unchanged signed payload/);
  }
  options.body[0] ^= 1;
  assert.throws(() => transport(url, options), /unchanged signed payload/);
  assert.equal(requests, 0);
});

test("real HTTP upload preserves ordinary payload signing and conditional winner for empty and multi-chunk objects", async t => {
  const stored = new Map(), observed = [], errors = [];
  const origin = await listen(t, (req, res) => { void (async () => {
    assert.equal(req.headers["transfer-encoding"], undefined);
    assert.equal(req.headers["content-encoding"], undefined);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks), digest = hash(body);
    assert.equal(body.length, Number(req.headers["content-length"]));
    assert.equal(digest, req.headers["x-amz-content-sha256"]);
    verifySignature(`https://objects.example.test${req.url}`, new Headers(req.headers), digest);
    observed.push({ size: body.length, conditional: req.headers["if-none-match"] || null });
    if (req.headers["if-none-match"] === "*" && stored.has(req.url)) { res.writeHead(412); res.end(); return; }
    stored.set(req.url, body); res.writeHead(200); res.end();
  })().catch(error => { errors.push(error); res.writeHead(500); res.end(); }); });
  const transport = createStreamingBackupFetch({ fetchImplementation: (url, options) => fetch(origin + new URL(url).pathname, options) });
  const remote = client(transport, { endpoint: origin.replace("http:", "https:") });
  for (const size of [0, 256003]) {
    const body = crypto.randomBytes(size);
    try { await remote.putObject(put(body, { key: `${size}.enc` })); }
    catch (error) { throw errors[0] || error; }
    await assert.rejects(remote.putObject(put(Buffer.from("replacement"), { key: `${size}.enc`, ifNoneMatch: "*" })),
      { code: "BACKUP_OBJECT_STORAGE_FAILED", status: 412 });
    assert.deepEqual(stored.get(`/test-backup/${size}.enc`), body);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(observed.map(row => row.conditional), [null, "*", null, "*"]);
});

test("real HTTP streaming upload honors cancellation without a successful object", async t => {
  const controller = new AbortController(); let received = false, committed = false;
  const origin = await listen(t, (req, res) => {
    req.on("error", () => {});
    req.once("data", () => { received = true; req.pause(); controller.abort(); });
    req.once("end", () => { committed = true; res.end(); });
  });
  const { url, options } = await signed(Buffer.alloc(8 * 1024 * 1024, 7));
  const transport = createStreamingBackupFetch({ fetchImplementation: (target, input) => fetch(origin + new URL(target).pathname, input) });
  await assert.rejects(transport(url, { ...options, signal: controller.signal }), { name: "AbortError" });
  assert.equal(received, true); assert.equal(committed, false);
});

test("real HTTP streaming retains the signing client's request timeout", async t => {
  let reached = false;
  const origin = await listen(t, req => { reached = true; req.on("error", () => {}); req.resume(); });
  const transport = createStreamingBackupFetch({ fetchImplementation: (url, options) => fetch(origin + new URL(url).pathname, options) });
  await assert.rejects(client(transport, { requestTimeoutMs: 100 }).putObject(put(Buffer.alloc(65537))), { name: "TimeoutError" });
  assert.equal(reached, true);
});
