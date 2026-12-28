"use strict";

const { reject } = require("../../daily/dailyRoom");

const base = "/api/v1/daily/guest";
const sessionPath = base + "/session";
const sessionEndpoints = [["GET", sessionPath], ["POST", sessionPath], ["DELETE", sessionPath]];
// Keep this opt-in. New account routes must never become available to guests by default.
const allowed = new Set(["recentWinners", "leaderboard", "history", "historyRoom", "lobby", "room",
  "chat", "postChat", "reactToChat", "reminders", "create", "join", "bid", "closeRoom"]);

function guestEndpoints(endpoints) {
  return endpoints.filter(([, , action]) => allowed.has(action))
    .map(([method, path, action]) => [method, path.replace("/api/v1/daily", base), action]);
}

function createDailyGuestAccess({ cookie, secrets, rateLimiter, networkSourceResolver, hasAccount }, service) {
  function limit(request, response, action, guestId) {
    const source = networkSourceResolver(request);
    if (typeof source !== "string" || !source || source.length > 128 || source !== source.trim()) {
      throw new Error("Network source unavailable.");
    }
    const ids = [{ action, bucket: "network", canonicalIdentifier: source }];
    if (guestId) ids.push({ action, bucket: "subject", canonicalIdentifier: guestId });
    const blocked = ids.map(id => rateLimiter.check(id)).filter(result => !result.allowed);
    if (blocked.length) {
      response.set("Retry-After", String(Math.max(1, ...blocked.map(result => result.retryAfterSeconds || 0))));
      reject(429, "DAILY_GUEST_LIMIT", "Please wait before trying again.");
    }
    for (const id of ids) rateLimiter.recordAttempt({ ...id, failed: false });
  }

  function read(request) {
    if (hasAccount(request)) reject(409, "DAILY_ACCOUNT_ACTIVE", "You’re signed in. Reload Daily to use your account.");
    let raw;
    try { raw = cookie.read(request.get("cookie")); } catch { return null; }
    if (!raw) return null;
    const digest = secrets.digest(raw);
    const row = service.findGuest(digest);
    return row && { raw, digest, row };
  }

  function authorized(request, current) {
    if (!current) reject(401, "DAILY_GUEST_EXPIRED", "Your guest session has ended. Choose a name to play again.");
    if (request.method !== "GET" && !secrets.verifyCsrf({
      rawSessionToken: current.raw, rawCsrfToken: request.get("x-csrf-token"), storedDigest: current.row.csrfDigest,
    })) reject(403, "DAILY_GUEST_CSRF", "Your guest session changed. Reload Daily to continue.");
    const { id, name } = current.row;
    return { id, name, isAdmin: false };
  }

  function session(request, response) {
    const current = read(request);
    if (request.method === "DELETE") {
      authorized(request, current);
      service.endGuest(current.digest);
      response.set("Set-Cookie", cookie.clear());
      return { user: null };
    }
    if (request.method === "POST") {
      if (current) reject(409, "DAILY_GUEST_ACTIVE", "You already have a guest session. Reload Daily to continue.");
      limit(request, response, "daily_guest_start");
      const bundle = secrets.generate();
      const row = service.createGuest({ input: request.body, sessionTokenDigest: bundle.sessionTokenDigest, csrfTokenDigest: bundle.csrfTokenDigest });
      response.set("Set-Cookie", cookie.serialize(bundle.rawSessionToken));
      return view(row, bundle.rawCsrfToken);
    }
    return current ? view(current.row, secrets.deriveCsrf(current.raw)) : { user: null };
  }

  function view({ id, name, expiresAt }, csrfToken) {
    return { user: { id, displayName: name }, expiresAt, csrfToken };
  }

  function actor(request, response, action) {
    const guest = authorized(request, read(request));
    if (request.method !== "GET") {
      limit(request, response, action === "create" ? "daily_guest_create" : "daily_guest_write", guest.id);
    }
    return guest;
  }

  return { actor, session };
}

module.exports = { createDailyGuestAccess, guestEndpoints, sessionEndpoints };
