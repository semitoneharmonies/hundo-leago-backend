"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { before, test } = require("node:test");
const Database = require("better-sqlite3");
const express = require("express");
const { applyMigrations, discoverMigrations } = require("../../src/infrastructure/database/migrate");
const { createSqliteNotificationRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteNotificationRepository");
const { createSqliteNotificationWriter } = require("../../src/infrastructure/persistence/sqlite/SqliteNotificationWriter");
const { createNotificationService } = require("../../src/application/services/activity/createNotificationService");
const { createDailyNotificationInbox } = require("../../src/daily/createDailyNotificationInbox");
const { createDailyService } = require("../../src/daily/createDailyService");
const { createHundoDailyRouter } = require("../../src/transport/http/createHundoDailyRouter");

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOST = { id: uuid(1), name: "Host" }, OTHER = { id: uuid(2), name: "Other" };
const CREATED = 1796500000000, NOW = CREATED + 1000;
const migrations = discoverMigrations({ migrationsDirectory: path.resolve(__dirname, "../../database/migrations") });
let baseline98;
function command(id, userId = HOST.id, daily = false) {
  return { id: uuid(id), userId, leagueId: null, eventType: daily ? "daily_auction_start" : "account_notice",
    messageDataJson: JSON.stringify({ title: "Saved alert", detail: "Immutable delivery history" }),
    relatedFeature: daily ? "daily" : null, relatedRecordId: daily ? uuid(900) : null,
    deliveryStatus: "delivered", createdAtMs: CREATED, deliveredAtMs: CREATED,
    deduplicationKey: `notification-dismissal:${id}` };
}
function rows(database) { return database.prepare("SELECT * FROM notifications ORDER BY id").all(); }
function row(database, id) { return database.prepare("SELECT * FROM notifications WHERE id=?").get(uuid(id)); }
function migrate(database, selected = migrations) {
  return applyMigrations({ database, migrations: selected, applicationBuildId: "notification-dismissal-test", now: () => NOW });
}
before(() => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys=ON");
    migrate(database, migrations.filter(({ id }) => id < 99));
    for (const actor of [HOST, OTHER]) database.prepare(`INSERT INTO users
      (id,email_normalized,email_display,display_name,display_name_normalized,status,created_at_ms,updated_at_ms,version)
      VALUES (?,?,?,?,?,'active',?,?,1)`).run(actor.id, `${actor.name.toLowerCase()}@example.test`,
        `${actor.name.toLowerCase()}@example.test`, actor.name, actor.name.toLowerCase(), CREATED, CREATED);
    const writer = createSqliteNotificationWriter({ database });
    for (const args of [[101], [102], [103, HOST.id, true], [104, HOST.id, true], [201, OTHER.id], [202, OTHER.id, true]]) {
      writer.insert(command(...args));
    }
    database.prepare("UPDATE notifications SET read_at_ms=? WHERE id IN (?,?)").run(CREATED + 50, uuid(102), uuid(104));
    database.prepare("INSERT OR IGNORE INTO application_metadata(metadata_key,metadata_value,updated_at_ms) VALUES ('data_model_version','98',?)").run(CREATED);
    baseline98 = database.serialize();
  } finally { database.close(); }
});
function fixture(t) {
  const database = new Database(baseline98);
  database.pragma("foreign_keys=ON");
  migrate(database);
  t.after(() => database.open && database.close());
  let now = NOW;
  const repository = createSqliteNotificationRepository({ database });
  const inbox = createDailyNotificationInbox({ database, clock: () => now });
  const service = createNotificationService({ repository, clock: { nowMs: () => now },
    leagueAuthorization: { requireActiveUser(authenticated) {
      assert.ok([HOST.id, OTHER.id].includes(authenticated?.id), "Only an authenticated active user may act");
      return { actorUserId: authenticated.id };
    } } });
  return { database, repository, inbox, service, advance: () => { now += 1000; } };
}
function visibleIds(repository, userId = HOST.id) {
  return repository.listPage({ userId, limit: 100 }).rows.map(({ id }) => id).sort();
}

test("migration 99 preserves existing notification evidence, indexes, and migration history", () => {
  const database = new Database(baseline98);
  try {
    const original = rows(database);
    const history = database.prepare("SELECT * FROM schema_migrations ORDER BY migration_id").all();
    const schemaObjects = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('index','trigger','view') ORDER BY type,name").all();
    migrate(database);
    assert.deepEqual(rows(database).map(({ dismissed_at_ms, ...old }) => {
      assert.equal(dismissed_at_ms, null); return old;
    }), original);
    assert.deepEqual(database.prepare("SELECT * FROM schema_migrations WHERE migration_id<99 ORDER BY migration_id").all(), history);
    assert.deepEqual(database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('index','trigger','view') ORDER BY type,name").all(), schemaObjects);
    assert.equal(database.pragma("user_version", { simple: true }), 99);
    assert.equal(database.prepare("SELECT metadata_value FROM application_metadata WHERE metadata_key='data_model_version'").get().metadata_value, "99");
    assert.equal(database.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    const applied = database.serialize();
    migrate(database);
    assert.deepEqual(database.serialize(), applied, "Migration replay performs no writes");
    assert.throws(() => database.prepare("UPDATE notifications SET dismissed_at_ms=? WHERE id=?").run(CREATED - 1, uuid(101)), /CHECK constraint/);
  } finally { database.close(); }
});

test("Leago deletion is owner scoped, excludes Daily, remains idempotent, and preserves evidence", t => {
  const { database, repository, service, advance } = fixture(t);
  const original = row(database, 101);
  for (const id of [103, 201, 999]) {
    const before = database.serialize();
    assert.throws(() => service.deleteNotification({ notificationId: uuid(id), authenticated: HOST }), { code: "NOTIFICATION_NOT_FOUND" });
    assert.deepEqual(database.serialize(), before);
  }
  const result = service.deleteNotification({ notificationId: uuid(101), authenticated: HOST });
  assert.deepEqual(result, { code: "NOTIFICATION_DELETED", notificationId: uuid(101), changedCount: 1, dismissedAtMs: NOW });
  const deleted = row(database, 101);
  assert.deepEqual(deleted, { ...original, dismissed_at_ms: NOW, read_at_ms: NOW, version: original.version + 1 });
  advance();
  const beforeReplay = database.serialize();
  assert.deepEqual(service.deleteNotification({ notificationId: uuid(101), authenticated: HOST }), { ...result, changedCount: 0 });
  assert.deepEqual(database.serialize(), beforeReplay);
  assert.deepEqual(visibleIds(repository), [uuid(102)]);
  assert.deepEqual(visibleIds(repository, OTHER.id), [uuid(201)]);
  assert.equal(row(database, 103).dismissed_at_ms, null);
  assert.equal(row(database, 201).dismissed_at_ms, null);
  assert.throws(() => service.deleteNotification({ notificationId: "bad", authenticated: HOST }));
  assert.throws(() => service.deleteAll({ authenticated: null }));
  assert.deepEqual(database.serialize(), beforeReplay);
});

test("Leago delete-all covers its own complete inbox while preserving Daily, other accounts, and read timestamps", t => {
  const { database, repository, inbox, service, advance } = fixture(t);
  const writer = createSqliteNotificationWriter({ database });
  for (let n = 300; n < 405; n++) writer.insert(command(n));
  assert.equal(service.deleteAll({ authenticated: HOST }).changedCount, 107, "Includes alerts beyond the first 100-row page");
  assert.deepEqual(visibleIds(repository), []);
  assert.equal(row(database, 102).read_at_ms, CREATED + 50);
  assert.equal(inbox.list({ actor: HOST }).notifications.length, 2);
  assert.deepEqual(visibleIds(repository, OTHER.id), [uuid(201)]);
  const beforeReplay = database.serialize();
  advance();
  assert.equal(service.deleteAll({ authenticated: HOST }).changedCount, 0);
  assert.deepEqual(database.serialize(), beforeReplay);
});

test("Daily deletion validates whole batches before writes and never crosses owner or Leago boundaries", t => {
  const { database, inbox, repository, advance } = fixture(t);
  for (const invalid of [null, {}, { all: false }, { all: true, ids: [uuid(103)] }, { ids: [] },
    { ids: [uuid(103), uuid(103)] }, { ids: ["bad"] }, { ids: [uuid(103)], unexpected: true },
    { ids: Array.from({ length: 201 }, (_, n) => uuid(n + 500)) }]) {
    const before = database.serialize();
    assert.throws(() => inbox.delete({ actor: HOST, input: invalid }), { code: "DAILY_NOTIFICATION_IDS" });
    assert.deepEqual(database.serialize(), before);
  }
  for (const id of [101, 202, 999]) {
    const before = database.serialize();
    assert.throws(() => inbox.delete({ actor: HOST, input: { ids: [uuid(103), uuid(id)] } }), { code: "DAILY_NOTIFICATION_MISSING" });
    assert.deepEqual(database.serialize(), before, "A valid first item cannot be partially deleted");
  }
  assert.throws(() => inbox.delete({ actor: null, input: { all: true } }), { code: "DAILY_SIGN_IN_REQUIRED" });
  assert.deepEqual(inbox.delete({ actor: HOST, input: { ids: [uuid(103)] } }), { changedCount: 1, dismissedAtMs: NOW });
  assert.equal(inbox.list({ actor: HOST }).unreadCount, 0);
  assert.deepEqual(inbox.list({ actor: HOST }).notifications.map(n => n.id), [uuid(104)]);
  assert.deepEqual(visibleIds(repository), [uuid(101), uuid(102)]);
  advance();
  const beforeReplay = database.serialize();
  assert.equal(inbox.delete({ actor: HOST, input: { ids: [uuid(103)] } }).changedCount, 0);
  assert.deepEqual(database.serialize(), beforeReplay);
  assert.equal(inbox.delete({ actor: HOST, input: { all: true } }).changedCount, 1);
  assert.equal(row(database, 104).read_at_ms, CREATED + 50);
  assert.equal(inbox.list({ actor: HOST }).notifications.length, 0);
  assert.equal(inbox.list({ actor: OTHER }).notifications.length, 1);
  const afterAll = database.serialize();
  assert.equal(inbox.delete({ actor: HOST, input: { all: true } }).changedCount, 0);
  assert.deepEqual(database.serialize(), afterAll);
});

test("Daily unread counts and delete-all cover alerts beyond the 200-item list", t => {
  const { database, inbox, repository } = fixture(t);
  const writer = createSqliteNotificationWriter({ database });
  for (let n = 300; n < 505; n++) writer.insert(command(n, HOST.id, true));
  const listed = inbox.list({ actor: HOST });
  assert.equal(listed.notifications.length, 200);
  assert.equal(listed.unreadCount, 206);
  assert.equal(inbox.delete({ actor: HOST, input: { all: true } }).changedCount, 207);
  assert.deepEqual(inbox.list({ actor: HOST }), { notifications: [], unreadCount: 0 });
  assert.deepEqual(visibleIds(repository), [uuid(101), uuid(102)]);
});

test("notification GET projections remain byte-for-byte read-only before and after dismissal", t => {
  const { database, inbox, service } = fixture(t);
  for (let cycle = 0; cycle < 2; cycle++) {
    const before = database.serialize();
    const changes = database.prepare("SELECT total_changes() AS n").get().n;
    for (const actor of [HOST, OTHER]) {
      for (const readStatus of ["all", "read", "unread"]) service.list({ query: { readStatus }, authenticated: actor });
      inbox.list({ actor });
    }
    assert.deepEqual(database.serialize(), before);
    assert.equal(database.prepare("SELECT total_changes() AS n").get().n, changes);
    if (cycle === 0) {
      service.deleteNotification({ notificationId: uuid(101), authenticated: HOST });
      inbox.delete({ actor: HOST, input: { ids: [uuid(103)] } });
    }
  }
});

test("dismissal persists across reopen and delivery replay cannot recreate or expose the saved alert", t => {
  const { database, service, inbox } = fixture(t);
  service.deleteNotification({ notificationId: uuid(101), authenticated: HOST });
  inbox.delete({ actor: HOST, input: { ids: [uuid(103)] } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hundo-notification-dismissal-"));
  const file = path.join(dir, "inbox.sqlite3");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, database.serialize());
  const reopened = new Database(file);
  try {
    const before = rows(reopened);
    const writer = createSqliteNotificationWriter({ database: reopened });
    for (const args of [[101], [103, HOST.id, true]]) {
      const original = command(...args);
      const replay = writer.insert({ ...original, id: uuid(args[0] + 1000) });
      assert.equal(replay.replayed, true);
      assert.equal(replay.notification.id, original.id);
    }
    assert.deepEqual(rows(reopened), before, "No notification evidence or dismissal changes on delivery replay");
    assert.deepEqual(visibleIds(createSqliteNotificationRepository({ database: reopened })), [uuid(102)]);
    assert.deepEqual(createDailyNotificationInbox({ database: reopened, clock: () => NOW }).list({ actor: HOST }).notifications.map(n => n.id), [uuid(104)]);
  } finally { reopened.close(); }
});

test("Daily delete HTTP route authenticates, enforces CSRF, ignores forged actors, and retains GET read-only behavior", async t => {
  const { database, inbox } = fixture(t);
  const pass = (_req, _res, next) => next();
  const requestSecurity = Object.fromEntries(["assignRequestId", "securityHeaders", "credentialedCors", "requireAllowedOrigin", "requireJson", "requireCompatibleFetchMetadata"].map(key => [key, pass]));
  Object.assign(requestSecurity, {
    authenticateBootstrap(req, res, next) { if (!req.get("x-test-user")) return res.sendStatus(401); next(); },
    authenticateUnsafe(req, res, next) {
      if (!req.get("x-test-user")) return res.sendStatus(401);
      if (req.get("x-csrf-token") !== "valid") return res.sendStatus(403);
      next();
    },
    getSessionBootstrap: req => ({ userId: req.get("x-test-user") }),
    getAuthenticatedSession: req => ({ userId: req.get("x-test-user") }),
    getRequestId: () => uuid(999),
  });
  const service = createDailyService({ filename: ":memory:", clock: () => NOW, notificationInbox: inbox, feed: {} });
  const app = express();
  app.use(createHundoDailyRouter({ requestSecurity, service, nowMs: () => NOW,
    getActor: session => session.userId === HOST.id ? HOST : OTHER }));
  const server = await new Promise(resolve => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/daily/notifications`;
  const post = (body, headers = {}) => fetch(url + "/delete", { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers } });
  const authorized = { "x-test-user": HOST.id, "x-csrf-token": "valid" };
  const before = database.serialize();
  assert.equal((await post({ all: true })).status, 401);
  assert.equal((await post({ all: true }, { "x-test-user": HOST.id })).status, 403);
  assert.equal((await post({ all: true, actor: OTHER }, authorized)).status, 400);
  assert.equal((await post({ ids: [uuid(202)] }, authorized)).status, 404);
  assert.deepEqual(database.serialize(), before);
  const response = await post({ ids: [uuid(103)] }, authorized);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { changedCount: 1, dismissedAtMs: NOW });
  const after = database.serialize();
  const list = await fetch(url, { headers: authorized });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).data.notifications.map(n => n.id), [uuid(104)]);
  assert.deepEqual(database.serialize(), after);
  assert.equal(row(database, 202).dismissed_at_ms, null);
  assert.equal((await post({ all: true }, authorized)).status, 200);
  assert.equal(inbox.list({ actor: HOST }).notifications.length, 0);
});
