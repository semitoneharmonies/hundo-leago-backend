const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createScheduledBackupJob, assertBackupDiskSpace } = require("../../src/operations/backups/createScheduledBackupJob");
const { createStructuredLogger } = require("../../src/infrastructure/logging/createStructuredLogger");

const MiB = 1024n * 1024n;
const sample = 60 * 60_000;

function idleJob({ appEnv = "staging", logger } = {}) {
  const events = [];
  const state = { now: 0, free: 192n * MiB, wal: 4n * MiB, reads: 0, events };
  const fsModule = {
    statSync(file) { return { size: file.endsWith("-wal") ? state.wal : 12n * MiB }; },
    statfsSync() {
      state.reads++;
      if (state.broken) throw new Error("sensitive file path");
      return { bavail: state.free, bsize: 1n };
    },
  };
  function unexpected() { assert.fail("idle monitoring must never publish, renew or finish a job"); }
  const worker = createScheduledBackupJob({
    databasePath: "/private/main", config: { appEnv, scheduleEnabled: true, persistentRoot: "/private" },
    backendBuildId: "test", nowMs: () => state.now, cadence: () => appEnv === "production" ? "twice-weekly" : "daily", fsModule,
    repository: { claim: () => ({ status: "skipped", reason: "not-due" }), renew: unexpected, complete: unexpected, fail: unexpected },
    objectStorage: { putPrivateObject: unexpected, getPrivateObject: unexpected, headPrivateObject: unexpected,
      putPrivateFile: unexpected, getPrivateObjectToFile: unexpected },
    logger: logger ?? { error: unexpected, info: (...args) => events.push(args), warn: (...args) => {
      if (state.loggerBroken) throw new Error("sink offline");
      events.push(args);
    } },
  });
  state.poll = async (elapsed = sample) => {
    state.now += elapsed;
    assert.deepEqual(await worker.run(), { status: "skipped", reason: "not-due" });
  };
  state.guard = () => assertBackupDiskSpace({ databasePath: "/private/main", persistentRoot: "/private", fsModule });
  return state;
}

test("idle checks warn on growth before the backup gate closes and report recovery without repeating alerts", async () => {
  const s = idleJob();
  await s.poll();
  assert.deepEqual(s.events, []);
  s.wal += 1n;
  await s.poll(sample - 1);
  assert.equal(s.reads, 1);
  await s.poll(1);
  assert.equal(s.reads, 2);
  assert.deepEqual(s.events[0], ["scheduled_backup.reserve_low", { availableBytes: String(s.free), requiredBytes: String(128n * MiB + 4n) }]);
  assert.doesNotThrow(s.guard);
  await s.poll();
  s.free = 128n * MiB;
  await s.poll();
  assert.throws(s.guard, { code: "BACKUP_DISK_SPACE_INSUFFICIENT" });
  s.free = 256n * MiB;
  await s.poll();
  assert.deepEqual(s.events.map(row => row[0]), ["scheduled_backup.reserve_low", "scheduled_backup.reserve_insufficient", "scheduled_backup.reserve_normal"]);
});

test("unreadable metrics and broken log sinks never change scheduling or leak paths", async () => {
  const s = idleJob();
  s.broken = true;
  await s.poll();
  await s.poll();
  assert.deepEqual(s.events, [["scheduled_backup.reserve_unavailable", {}]]);
  s.broken = false;
  s.free = 0n;
  s.loggerBroken = true;
  await s.poll();
  s.loggerBroken = false;
  await s.poll();
  assert.equal(s.events.at(-1)[0], "scheduled_backup.reserve_insufficient");
});

test("production warns before the release floor and preserves the independent scheduled backup gate", async () => {
  const s = idleJob({ appEnv: "production" });
  s.wal = 132n * MiB; // 144 MiB main + WAL, scheduled reserve 640 MiB.
  s.free = 820n * MiB;
  await s.poll();
  assert.equal(s.events[0][0], "scheduled_backup.reserve_low");
  assert.equal(s.events[0][1].safeReleaseMainWalGrowthBytes, String(16n * MiB));
  s.free -= 1n;
  await s.poll();
  assert.deepEqual(s.events[1], ["scheduled_backup.reserve_release_approaching", {
    availableBytes: String(s.free), requiredBytes: String(640n * MiB),
    headroomBytes: String(180n * MiB - 1n), safeMainWalGrowthBytes: String(36n * MiB - 1n),
    releaseRequiredBytes: String(740n * MiB), releaseHeadroomBytes: String(80n * MiB - 1n),
    safeReleaseMainWalGrowthBytes: String(16n * MiB - 1n),
  }]);
  s.free = 740n * MiB;
  await s.poll();
  assert.equal(s.events.length, 2);
  s.free -= 1n;
  await s.poll();
  assert.equal(s.events[2][0], "scheduled_backup.reserve_release_insufficient");
  assert.equal(s.events[2][1].releaseHeadroomBytes, "-1");
  assert.equal(s.events[2][1].safeReleaseMainWalGrowthBytes, "0");
  s.free = 640n * MiB;
  await s.poll();
  assert.doesNotThrow(s.guard);
  assert.equal(s.events.length, 3);
  s.wal += 1n;
  await s.poll();
  assert.throws(s.guard, { code: "BACKUP_DISK_SPACE_INSUFFICIENT" });
  assert.equal(s.events[3][0], "scheduled_backup.reserve_insufficient");
  assert.equal(s.events[3][1].headroomBytes, "-4");
  assert.equal(s.events[3][1].safeMainWalGrowthBytes, "0");
});

test("production escalates immediately but needs two stable recovery samples before rearming", async () => {
  const s = idleJob({ appEnv: "production" });
  for (const free of [227n, 228n, 227n, 228n, 228n, 228n, 227n, 400n, 400n, 400n]) {
    s.free = free * MiB;
    await s.poll();
  }
  assert.equal(s.reads, 10);
  assert.deepEqual(s.events.map(([name]) => name), [
    "scheduled_backup.reserve_release_insufficient", "scheduled_backup.reserve_release_approaching",
    "scheduled_backup.reserve_release_insufficient", "scheduled_backup.reserve_normal",
  ]);
});

test("filtered production warnings use a bounded structured fallback without exposing private paths", async () => {
  const records = [];
  const logger = createStructuredLogger({ environment: "production", buildId: "test", logLevel: "error",
    clock: { nowIso: () => "2026-12-18T07:43:02Z" }, sink: line => records.push(JSON.parse(line)) });
  const s = idleJob({ appEnv: "production", logger });
  s.broken = true;
  await s.poll();
  await s.poll();
  s.broken = false;
  s.free = 250n * MiB;
  await s.poll();
  await s.poll();
  s.free = 400n * MiB;
  await s.poll();
  await s.poll();
  assert.deepEqual(records.map(row => row.event), [
    "scheduled_backup.reserve_unavailable", "scheduled_backup.reserve_release_approaching",
  ]);
  assert.equal(records[1].releaseHeadroomBytes, String(22n * MiB));
  assert.doesNotMatch(JSON.stringify(records), /private|sensitive/);
});

test("missing or throwing warning sinks fall back once per sample and retry failed delivery", async () => {
  for (const warn of [undefined, () => { throw new Error("private"); }]) {
    let attempts = 0;
    const s = idleJob({ appEnv: "production", logger: { warn, info() {}, error() {
      if (++attempts === 1) throw new Error("private");
    } } });
    await s.poll();
    assert.equal(attempts, 1);
    await s.poll(sample - 1);
    assert.equal(attempts, 1);
    await s.poll(1);
    await s.poll();
    assert.equal(attempts, 2);
  }
});
