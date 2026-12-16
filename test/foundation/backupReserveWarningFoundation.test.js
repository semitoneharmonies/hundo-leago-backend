const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createScheduledBackupJob, assertBackupDiskSpace } = require("../../src/operations/backups/createScheduledBackupJob");

const MiB = 1024n * 1024n;
const sample = 60 * 60_000;

function idleJob() {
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
    databasePath: "/private/main", config: { appEnv: "staging", scheduleEnabled: true, persistentRoot: "/private" },
    backendBuildId: "test", nowMs: () => state.now, cadence: () => "daily", fsModule,
    repository: { claim: () => ({ status: "skipped", reason: "not-due" }), renew: unexpected, complete: unexpected, fail: unexpected },
    objectStorage: { putPrivateObject: unexpected, getPrivateObject: unexpected, headPrivateObject: unexpected,
      putPrivateFile: unexpected, getPrivateObjectToFile: unexpected },
    logger: { error: unexpected, info: (...args) => events.push(args), warn: (...args) => {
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
