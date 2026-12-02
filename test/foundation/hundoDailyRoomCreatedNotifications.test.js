"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createDailyStore } = require("../../src/daily/createDailyStore");
const { createDailyService } = require("../../src/daily/createDailyService");
const { DEFAULT_DAILY_PREFERENCES, dailyNotices } = require("../../src/daily/dailyNotifications");

const minute = 60_000, start = Date.parse("2026-11-28T20:30:00Z"), created = start - 60 * minute;
const host = { id: "host", name: "Host" }, observer = { id: "observer", name: "Observer" };
const slate = { date: "2026-11-28", firstGameAt: start + 4 * 60 * minute,
  players: [{ id: "p", name: "Player", position: "F", team: "VAN", opponent: "SEA" }] };
const request = { actor: host, name: "New room", capacity: 3, slate, scheduledStartsAt: start, requestId: "create-once" };
const input = { name: request.name, capacity: 3, slateDate: slate.date, auctionStartsAt: new Date(start).toISOString() };
const createdNotices = store => store.listDueNotifications().filter(notice => notice.category === "roomCreated");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(__dirname, ".daily-created-"));
  const resources = [];
  t.after(() => { for (const resource of resources.reverse()) resource.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { filename: path.join(directory, "daily.sqlite"), keep: resource => { resources.push(resource); return resource; } };
}

test("room-created category defaults on but the Daily master requires opt-in; saved choices survive restart", t => {
  const f = fixture(t);
  let service = f.keep(createDailyService({ filename: f.filename, clock: () => created }));
  assert.equal(service.notificationSettings({ actor: observer }).preferences.roomCreated, true);
  assert.equal(service.notificationSettings({ actor: observer }).preferences.enabled, false);
  assert.equal(fs.existsSync(f.filename), false, "A settings GET cannot create the Daily sidecar");
  const { roomCreated: ignored, ...legacy } = DEFAULT_DAILY_PREFERENCES;
  service.updateNotificationSettings({ actor: observer, input: { preferences: { ...legacy, roomCreated: false } } });
  const changed = service.updateNotificationSettings({ actor: observer, input: { preferences: { ...legacy, idle: false } } });
  assert.equal(changed.preferences.roomCreated, false);
  assert.equal(changed.preferences.idle, false);
  for (const preferences of [{ ...legacy, roomCreated: "true" }, { ...legacy, extra: false }, { enabled: true }]) {
    assert.throws(() => service.updateNotificationSettings({ actor: observer, input: { preferences } }), { code: "DAILY_NOTIFICATION_PREFERENCES" });
  }
  assert.deepEqual(service.notificationSettings({ actor: observer }), changed);
  const oldActor = { id: "legacy", name: "Legacy" };
  const db = f.keep(new DatabaseSync(f.filename));
  db.prepare("INSERT INTO daily_notification_preferences VALUES(?,?)").run(oldActor.id, JSON.stringify(legacy));
  const before = db.prepare("SELECT * FROM daily_notification_preferences ORDER BY user_id").all();
  assert.equal(service.notificationSettings({ actor: oldActor }).preferences.roomCreated, true);
  assert.deepEqual(db.prepare("SELECT * FROM daily_notification_preferences ORDER BY user_id").all(), before,
    "Reading the new default cannot rewrite old saved settings");
  service.close(); service = f.keep(createDailyService({ filename: f.filename, clock: () => created }));
  assert.deepEqual(service.notificationSettings({ actor: observer }), changed);
});

test("new rooms notify other accounts without membership, freeze the audience on creation and keep recipient IDs private", t => {
  const f = fixture(t); let recipients = [host.id, observer.id, observer.id, "another"];
  const store = f.keep(createDailyStore({ filename: f.filename, clock: () => created, roomCreatedRecipients: () => recipients }));
  for (const id of [observer.id, "another"]) store.updateNotificationSettings({ actor: { id, name: id }, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: true } } });
  const room = store.createRoom(request);
  assert.deepEqual(room.members.map(member => member.id), [host.id]);
  assert.deepEqual(createdNotices(store).map(notice => notice.userId), [observer.id, "another"]);
  assert.deepEqual(store.listDuePushNotifications().map(notice => notice.userId), [observer.id, "another"]);
  assert.equal(Object.hasOwn(room, "roomCreatedRecipientIds"), false);
  assert.equal(JSON.stringify(room).includes(observer.id), false);
  recipients = [host.id, "new-account"];
  assert.equal(store.createRoom(request).id, room.id);
  assert.deepEqual(createdNotices(store).map(notice => notice.userId), [observer.id, "another"], "Replayed creation cannot grow the audience");
  store.updateNotificationSettings({ actor: observer, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, roomCreated: false } } });
  assert.deepEqual(store.listDuePushNotifications().map(notice => notice.userId), ["another"]);
  store.updateNotificationSettings({ actor: { id: "another", name: "Another" }, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: false } } });
  assert.deepEqual(store.listDuePushNotifications(), []);
  assert.equal(createdNotices(store).length, 2, "Push opt-out preserves the Daily inbox convention");
  const db = f.keep(new DatabaseSync(f.filename, { readOnly: true }));
  const before = db.prepare("SELECT * FROM rooms").all();
  store.getNotificationSettings({ actor: observer }); store.getRoom({ actor: observer, roomId: room.id }); createdNotices(store);
  assert.deepEqual(db.prepare("SELECT * FROM rooms").all(), before, "Reading alerts and room projections cannot write receipt state");
});

test("legacy rooms are never backfilled and spectator acknowledgements survive a restart", t => {
  const f = fixture(t);
  let store = f.keep(createDailyStore({ filename: f.filename, clock: () => created, roomCreatedRecipients: () => [observer.id] }));
  const old = store.createRoom({ ...request, requestId: "legacy" });
  const fresh = store.createRoom({ ...request, requestId: "fresh" });
  const db = f.keep(new DatabaseSync(f.filename));
  db.prepare("UPDATE rooms SET info=json_remove(info,'$.createdAtMs','$.roomCreatedRecipientIds') WHERE id=?").run(old.id);
  const notices = createdNotices(store);
  assert.deepEqual(notices.map(notice => notice.roomId), [fresh.id]);
  store.updateNotificationSettings({ actor: observer, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, roomCreated: true } } });
  store.markNotificationSent(notices[0]); store.markPushNotificationSent(notices[0]);
  store.close();
  store = f.keep(createDailyStore({ filename: f.filename, clock: () => created, existingOnly: true, roomCreatedRecipients: () => ["later"] }));
  assert.deepEqual(createdNotices(store), []);
  assert.deepEqual(store.listDuePushNotifications(), []);
  assert.equal(store.getNotificationSettings({ actor: observer }).preferences.roomCreated, true);
});

test("only the captured recipient may acknowledge a room-created notice or device", t => {
  const f = fixture(t);
  const store = f.keep(createDailyStore({ filename: f.filename, clock: () => created, roomCreatedRecipients: () => [observer.id] }));
  store.createRoom(request);
  const notice = createdNotices(store)[0], forged = { ...notice, userId: "outsider", id: notice.id.replace(observer.id, "outsider") };
  store.markNotificationSent(forged); store.markPushNotificationSent(forged); store.markPushTargetDelivered(forged, { endpoint: "device" });
  assert.equal(createdNotices(store).length, 1);
  assert.equal(store.pushTargetDelivered(forged, { endpoint: "device" }), false);
  store.markPushTargetDelivered(notice, { endpoint: "device" });
  assert.equal(store.pushTargetDelivered(notice, { endpoint: "device" }), true);
});

test("practice rooms are included, creation IDs survive schedule shifts, and closed, void or expired rooms stop alerting", () => {
  const room = { id: "r", name: "Practice", capacity: 2, commissionerId: host.id, members: [host],
    mode: "practice", date: slate.date, firstGameAt: slate.firstGameAt, practiceEndsAt: created + 30 * minute,
    lots: [], scores: {}, winners: [], createdAtMs: created, roomCreatedRecipientIds: [observer.id] };
  const notices = (at = created) => dailyNotices(room, at).filter(notice => notice.category === "roomCreated");
  const original = notices()[0];
  assert.equal(original.expiresAtMs, room.practiceEndsAt);
  room.practiceEndsAt += minute;
  assert.equal(notices()[0].id, original.id);
  assert.deepEqual(notices()[0].messageData, original.messageData, "A schedule shift cannot change the payload under a stable creation ID");
  assert.deepEqual(notices(room.practiceEndsAt), []);
  room.closed = true; assert.deepEqual(notices(), []);
  room.closed = false; room.void = true; assert.deepEqual(notices(), []);
  room.void = false; room.mode = "scheduled"; delete room.practiceEndsAt;
  room.firstGameAt = created + 48 * 60 * minute;
  assert.deepEqual(notices(created + 24 * 60 * minute), [], "Old invitations expire after a day even for future rooms");
});

test("failed inbox and spectator devices retry after restart without resending successful devices", async t => {
  const f = fixture(t), pushes = [], inbox = [];
  let fail = true;
  const options = { filename: f.filename, clock: () => created, roomCreatedRecipients: () => [host.id, observer.id],
    feed: { getSchedule: async () => slate, getSlate: async () => slate, getScores: async () => ({ final: false, pointsByPlayerId: {} }) },
    notify: notice => { if (fail) throw Error("inbox offline"); inbox.push(notice); },
    subscriptions: () => [{ endpoint: "good" }, { endpoint: "retry" }],
    push: { available: true, send: async (device, payload) => { pushes.push({ endpoint: device.endpoint, payload }); if (fail && device.endpoint === "retry") throw Error("offline"); } },
  };
  let service = f.keep(createDailyService(options));
  service.updateNotificationSettings({ actor: observer, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: true } } });
  const { room } = await service.create({ actor: host, input, requestId: "once" });
  await service.runMaintenance(); service.close(); fail = false;
  service = f.keep(createDailyService(options));
  await service.runMaintenance(); await service.runMaintenance();
  assert.equal((await service.create({ actor: host, input, requestId: "once" })).room.id, room.id);
  await service.runMaintenance();
  assert.deepEqual(pushes.map(entry => entry.endpoint), ["good", "retry", "retry"]);
  assert.equal(new Set(pushes.map(entry => entry.payload.tag)).size, 1);
  assert.ok(pushes.every(entry => entry.payload.url === "/daily/rooms/" + room.id));
  assert.equal(inbox.length, 1); assert.equal(inbox[0].userId, observer.id);
});

test("only explicitly opted-in subscribers receive new-room push; subscription alone never opts Daily in", async t => {
  const pushes = [], recipients = [observer.id, "unsubscribed", "muted", "opted-out", "missing-master"];
  const service = createDailyService({ filename: ":memory:", clock: () => created, roomCreatedRecipients: () => recipients,
    feed: { getSchedule: async () => slate, getSlate: async () => slate, getScores: async () => ({ final: false, pointsByPlayerId: {} }) },
    subscriptions: userId => userId === "unsubscribed" ? [] : [{ endpoint: userId }],
    push: { available: true, send: async device => { pushes.push(device.endpoint); } },
  });
  t.after(() => service.close());
  for (const id of [observer.id, "unsubscribed"]) service.updateNotificationSettings({ actor: { id, name: id }, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: true } } });
  const { roomCreated: ignored, ...legacy } = DEFAULT_DAILY_PREFERENCES;
  service.updateNotificationSettings({ actor: { id: "muted", name: "Muted" }, input: { preferences: { ...legacy, enabled: false } } });
  service.updateNotificationSettings({ actor: { id: "opted-out", name: "Opted out" }, input: { preferences: { ...DEFAULT_DAILY_PREFERENCES, enabled: true, roomCreated: false } } });
  await service.create({ actor: host, input });
  await service.runMaintenance(); await service.runMaintenance();
  assert.deepEqual(pushes, [observer.id]);
});
