"use strict";

const { reject } = require("./dailyRoom");
const { SESSION_ABSOLUTE_LIFETIME_MS } = require("../domain/accounts/sessionPolicy");

// Account IDs are UUIDs. This separate namespace survives session expiry and
// lets historical results exclude guests without looking up a deleted session.
const isDailyGuest = id => typeof id === "string" && id.startsWith("daily-guest:");

function guestName(input) {
  const value = typeof input?.name === "string" ? input.name.normalize("NFC").trim().replace(/ +/g, " ") : "";
  if (Object.keys(input || {}).length !== 1 || value.length > 24 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’_-]*$/u.test(value)) {
    reject(400, "DAILY_GUEST_NAME", "Choose a name with 1–24 letters or numbers. Spaces, periods, apostrophes, underscores and hyphens are OK.");
  }
  return value;
}

function dailyGuestStore({ db, transaction, clock }) {
  function findGuest(tokenDigest) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='daily_guest_sessions'").get()) return null;
    return db.prepare(`SELECT guest_id AS id, display_name AS name, csrf_digest AS csrfDigest, expires_at_ms AS expiresAt
      FROM daily_guest_sessions WHERE token_digest=? AND expires_at_ms>?`).get(tokenDigest, clock()) ?? null;
  }

  function createGuest({ id, name, sessionTokenDigest, csrfTokenDigest }) {
    return transaction(() => {
      const now = clock();
      // Like Daily profiles, only an explicit write can add this optional table.
      db.exec(`CREATE TABLE IF NOT EXISTS daily_guest_sessions (
        token_digest TEXT PRIMARY KEY, csrf_digest TEXT NOT NULL, guest_id TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL, expires_at_ms INTEGER NOT NULL
      ) STRICT`);
      db.prepare("DELETE FROM daily_guest_sessions WHERE expires_at_ms<=?").run(now);
      db.prepare("INSERT INTO daily_guest_sessions VALUES(?,?,?,?,?)")
        .run(sessionTokenDigest, csrfTokenDigest, id, name, now + SESSION_ABSOLUTE_LIFETIME_MS);
      return findGuest(sessionTokenDigest);
    });
  }

  function endGuest(tokenDigest) {
    return transaction(() => db.prepare("DELETE FROM daily_guest_sessions WHERE token_digest=?").run(tokenDigest));
  }

  return { findGuest, createGuest, endGuest };
}

module.exports = { dailyGuestStore, guestName, isDailyGuest };
