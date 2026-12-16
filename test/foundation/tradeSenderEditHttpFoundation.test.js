const assert = require("node:assert/strict");
const { describe, test } = require("node:test");

const { createTargetApplication, TARGET_ROUTER_KEYS } = require("../../src/bootstrap/createTargetRuntime");
const { createTradeRouter } = require("../../src/transport/http/createTradeRouter");

const LEAGUE_ID = "00000000-0000-4000-8000-000000000001";
const TRADE_ID = "00000000-0000-4000-8000-000000000002";
const RECEIVING_TEAM_ID = "00000000-0000-4000-8000-000000000003";
const ORIGIN = "https://hundo.example";
const SESSION = Object.freeze({ user: { id: "sender" }, session: { id: "session" } });
const REQUEST_ID = "sender-edit-http-request";
const PROPOSAL = Object.freeze({
  proposingTeamId: "00000000-0000-4000-8000-000000000004",
  receivingTeamId: RECEIVING_TEAM_ID,
  proposingAssets: [],
  receivingAssets: [],
});

// These gates prove that the new route uses the shared request-security
// boundary; the production security policy has its own foundation coverage.
function requestSecurity(calls) {
  function gate(name, valid, status, code) {
    return (request, response, next) => {
      calls.push(name);
      return valid(request) ? next() : response.status(status).json({ error: { code } });
    };
  }
  return {
    assignRequestId(request, response, next) { request.testRequestId = REQUEST_ID; next(); },
    securityHeaders(request, response, next) { response.set("Cache-Control", "no-store"); next(); },
    credentialedCors(request, response, next) { next(); },
    requireAllowedOrigin: gate("origin", request => request.get("origin") === ORIGIN, 403, "ORIGIN_DENIED"),
    requireJson: gate("json", request => request.method === "GET" || request.is("application/json"), 415, "JSON_REQUIRED"),
    requireCompatibleFetchMetadata: gate("fetchMetadata", request => request.get("sec-fetch-site") !== "cross-site", 403, "FETCH_SITE_DENIED"),
    authenticateBootstrap: gate("bootstrap", request => request.get("x-test-session") === "valid", 401, "AUTH_REQUIRED"),
    authenticateUnsafe: gate("unsafe", request => request.get("x-test-session") === "valid" && request.get("x-test-csrf") === "valid", 403, "CSRF_REQUIRED"),
    getRequestId(request) { return request.testRequestId; },
    getSessionBootstrap() { return SESSION; },
    getAuthenticatedSession() { return SESSION; },
  };
}

function services(calls, { edit, accept } = {}) {
  function record(method, code) {
    return input => { calls.push({ method, input }); return { code }; };
  }
  return {
    tradeReadService: { read: record("read", "TRADE_PROPOSAL_FOUND") },
    tradeProposalService: { list: record("list", "TRADE_PROPOSALS_FOUND") },
    tradeCreationService: {
      create: record("create", "TRADE_PROPOSAL_CREATED"),
      counter: record("counter", "TRADE_COUNTER_PROPOSAL_CREATED"),
      preview: record("draftPreview", "TRADE_PROPOSAL_PREVIEWED"),
      edit: edit || record("edit", "TRADE_PROPOSAL_EDITED"),
    },
    tradeLifecycleService: { respond: record("respond", "TRADE_PROPOSAL_UPDATED") },
    tradeAcceptancePreviewService: { preview: record("acceptancePreview", "TRADE_ACCEPTANCE_PREVIEWED") },
    tradeAcceptanceService: {
      accept: accept || record("accept", "TRADE_ACCEPTED"),
      approve: record("approve", "TRADE_APPROVED"),
    },
  };
}

async function startApi(t, stubs, securityCalls = []) {
  // Exercise the runtime's method/path dispatch as well as the trade router itself.
  const routers = Object.fromEntries(TARGET_ROUTER_KEYS.map(key => [key, (_req, _res, next) => next()]));
  routers.trade = createTradeRouter({ requestSecurity: requestSecurity(securityCalls), ...stubs });
  const app = createTargetApplication({ routers });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}/api/v1/leagues/${LEAGUE_ID}/trades/${TRADE_ID}`;
}

function headers(extra = {}) {
  return {
    origin: ORIGIN,
    "content-type": "application/json",
    "x-test-session": "valid",
    "x-test-csrf": "valid",
    ...extra,
  };
}

function editRequest(extra = {}, body = PROPOSAL) {
  return {
    method: "PUT",
    headers: headers({ "if-match": '"3"', "idempotency-key": "sender-edit-request", ...extra }),
    body: JSON.stringify(body),
  };
}

describe("sender edit HTTP contract", () => {
  test("uses the shared origin, JSON, fetch-metadata, session, and CSRF gates before editing", async t => {
    const calls = [], securityCalls = [];
    const url = await startApi(t, services(calls), securityCalls);
    for (const [extra, status, code] of [
      [{ origin: "https://elsewhere.example" }, 403, "ORIGIN_DENIED"],
      [{ "content-type": "text/plain" }, 415, "JSON_REQUIRED"],
      [{ "sec-fetch-site": "cross-site" }, 403, "FETCH_SITE_DENIED"],
      [{ "x-test-session": "missing" }, 403, "CSRF_REQUIRED"],
      [{ "x-test-csrf": "missing" }, 403, "CSRF_REQUIRED"],
    ]) {
      const response = await fetch(url, editRequest(extra));
      assert.equal(response.status, status);
      assert.equal((await response.json()).error.code, code);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    assert.deepEqual(calls, []);
    assert.ok(securityCalls.includes("unsafe"));
    assert.ok(!securityCalls.includes("bootstrap"));
  });

  test("passes the proposal, route identity, quoted version, session, and unchanged idempotency key to editing", async t => {
    const calls = [];
    const url = await startApi(t, services(calls, {
      edit: async input => {
        calls.push({ method: "edit", input });
        return { code: "TRADE_PROPOSAL_EDITED", proposal: { id: TRADE_ID, version: 4, senderEdit: { editCount: 1, lastEditedAtMs: 1000 } } };
      },
    }));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(url, editRequest());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        data: { code: "TRADE_PROPOSAL_EDITED", proposal: { id: TRADE_ID, version: 4, senderEdit: { editCount: 1, lastEditedAtMs: 1000 } } },
        meta: { requestId: REQUEST_ID },
      });
    }
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ({
      method: "edit",
      input: { leagueId: LEAGUE_ID, tradeId: TRADE_ID, input: PROPOSAL, expectedVersion: 3, idempotencyKey: "sender-edit-request", authenticated: SESSION },
    })));
  });

  test("requires an edit version and rejects malformed If-Match values before any service call", async t => {
    const calls = [], url = await startApi(t, services(calls));
    const missing = editRequest();
    delete missing.headers["if-match"];
    const response = await fetch(url, missing);
    assert.equal(response.status, 412);
    assert.equal((await response.json()).error.code, "TRADE_PRECONDITION_FAILED");
    for (const value of ["3", '*', 'W/"3"', '"0"', '"03"', '"-1"', '"1.5"', '"9007199254740992"', '"3", "4"']) {
      const invalid = await fetch(url, editRequest({ "if-match": value }));
      assert.equal(invalid.status, 400, value);
      assert.equal((await invalid.json()).error.code, "TRADE_INPUT_INVALID", value);
    }
    assert.deepEqual(calls, []);
  });

  test("rejects malformed JSON before editing and forwards an absent idempotency key for service validation", async t => {
    const calls = [], url = await startApi(t, services(calls));
    const invalid = editRequest();
    invalid.body = '{"proposingTeamId":';
    assert.equal((await fetch(url, invalid)).status, 400);
    assert.deepEqual(calls, []);
    const missingKey = editRequest();
    delete missingKey.headers["idempotency-key"];
    assert.equal((await fetch(url, missingKey)).status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input.idempotencyKey, undefined);
  });

  test("maps edit errors to safe responses without exposing service details", async t => {
    const cases = [
      ["TRADE_SENDER_EDIT_VERSION_CONFLICT", 412, "TRADE_PRECONDITION_FAILED"],
      ["TRADE_SENDER_EDIT_AUTHORIZATION_DENIED", 403, "TRADE_AUTHORIZATION_DENIED"],
      ["TRADE_SENDER_EDIT_NOT_FOUND", 404, "TRADE_NOT_FOUND"],
      ["TRADE_SENDER_EDIT_IDEMPOTENCY_INVALID", 400, "TRADE_INPUT_INVALID"],
      ["TRADE_SENDER_EDIT_ALREADY_ACCEPTED", 409, "TRADE_REQUEST_CONFLICT"],
      ["TRADE_PROPOSAL_FOUNDATION_WINDOW_CLOSED", 409, "TRADE_WINDOW_CLOSED"],
      ["UNEXPECTED_STORAGE_ERROR", 500, "TRADE_REQUEST_FAILED"],
    ];
    let nextCode;
    const url = await startApi(t, services([], {
      edit: async () => { throw Object.assign(new Error("private database path and terms"), { code: nextCode }); },
    }));
    for (const [code, status, publicCode] of cases) {
      nextCode = code;
      const response = await fetch(url, editRequest());
      assert.equal(response.status, status, code);
      const body = await response.json();
      assert.equal(body.error.code, publicCode, code);
      assert.equal(body.error.requestId, REQUEST_ID);
      assert.equal(JSON.stringify(body).includes("private database"), false);
    }
  });

  test("forwards the recipient's viewed version on acceptance and preserves legacy requests without it", async t => {
    const calls = [], url = await startApi(t, services(calls));
    for (const extra of [{ "if-match": '"4"' }, {}]) {
      const response = await fetch(`${url}/accept`, {
        method: "POST", headers: headers({ "idempotency-key": "accept-request", ...extra }),
        body: JSON.stringify({ respondingTeamId: RECEIVING_TEAM_ID }),
      });
      assert.equal(response.status, 200);
    }
    const expected = {
      leagueId: LEAGUE_ID, input: { tradeId: TRADE_ID, respondingTeamId: RECEIVING_TEAM_ID },
      idempotencyKey: "accept-request", authenticated: SESSION,
    };
    assert.deepEqual(calls, [
      { method: "accept", input: { ...expected, expectedVersion: 4 } },
      { method: "accept", input: expected },
    ]);
  });

  test("rejects a malformed acceptance version before acceptance and maps a stale version to a refetch response", async t => {
    const calls = [], url = await startApi(t, services(calls, {
      accept: async input => {
        calls.push({ method: "accept", input });
        throw Object.assign(new Error("private old terms"), { code: "TRADE_ACCEPTANCE_VERSION_CONFLICT" });
      },
    }));
    for (const value of ["4", '*', 'W/"4"', '"0"', '"9007199254740992"']) {
      const response = await fetch(`${url}/accept`, { method: "POST", headers: headers({ "if-match": value }), body: "{}" });
      assert.equal(response.status, 400, value);
      assert.equal((await response.json()).error.code, "TRADE_INPUT_INVALID");
    }
    assert.deepEqual(calls, []);
    const response = await fetch(`${url}/accept`, { method: "POST", headers: headers({ "if-match": '"3"' }), body: "{}" });
    assert.equal(response.status, 412);
    const body = await response.json();
    assert.equal(body.error.code, "TRADE_PRECONDITION_FAILED");
    assert.equal(body.error.requestId, REQUEST_ID);
    assert.equal(JSON.stringify(body).includes("private old terms"), false);
    assert.equal(calls[0].input.expectedVersion, 3);
  });

  test("reading a proposal, its list, or its acceptance preview never delegates a mutation", async t => {
    const calls = [], securityCalls = [];
    const url = await startApi(t, services(calls), securityCalls);
    for (const path of [url, url.slice(0, -TRADE_ID.length - 1), `${url}/acceptance-preview`]) {
      const response = await fetch(path, { headers: headers({ "if-match": '"4"' }) });
      assert.equal(response.status, 200);
    }
    assert.deepEqual(calls.map(call => call.method), ["read", "list", "acceptancePreview"]);
    assert.equal(securityCalls.filter(method => method === "bootstrap").length, 3);
    assert.ok(!securityCalls.includes("unsafe"));
  });
});
