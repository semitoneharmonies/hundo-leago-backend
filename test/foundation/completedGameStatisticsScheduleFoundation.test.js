const assert = require("node:assert/strict");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const { createSqliteStatisticsScheduleRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteStatisticsScheduleRepository");
const { latestEveningOccurrence, createRunCompletedGameStatisticsJob } = require("../../src/jobs/definitions/runCompletedGameStatistics");

function repository(t) {
  const database = new Database(":memory:");
  t.after(() => database.close());
  database.exec(`CREATE TABLE job_runs (id TEXT PRIMARY KEY, league_id TEXT, job_type TEXT, occurrence_key TEXT, scheduled_for_ms INTEGER, status TEXT, attempt_count INTEGER, lease_owner TEXT, lease_expires_at_ms INTEGER, started_at_ms INTEGER, completed_at_ms INTEGER, result_json TEXT, last_error_code TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, version INTEGER); CREATE UNIQUE INDEX global_occurrence ON job_runs(job_type, occurrence_key) WHERE league_id IS NULL;`);
  return { database, repository: createSqliteStatisticsScheduleRepository({ database }) };
}

test("four Vancouver evening refresh slots retain permanent Pacific time", () => {
  for (const [now, expected] of [
    ["2026-10-12T01:01:00Z", "2026-10-12T01:00:00Z"],
    ["2026-10-12T03:00:00Z", "2026-10-12T03:00:00Z"],
    ["2026-10-12T05:30:00Z", "2026-10-12T05:00:00Z"],
    ["2026-10-12T07:00:00Z", "2026-10-12T06:45:00Z"],
    ["2026-11-01T20:00:00Z", "2026-11-01T06:45:00Z"],
    ["2026-11-02T02:01:00Z", "2026-11-02T01:00:00Z"],
  ]) assert.equal(latestEveningOccurrence(Date.parse(now)), Date.parse(expected));
});

test("statistics refresh remains completed after scheduler restart and another worker cannot claim its lease", async (t) => {
  const { database, repository: store } = repository(t);
  let calls = 0;
  const now = Date.parse("2026-10-12T01:01:00Z");
  const options = { repository: store, statisticsService: { async refresh({ authorizePersist }) { authorizePersist(); calls += 1; return { refreshId: "verified-refresh" }; } }, nhlSeasonKey: "20262027", clock: { nowMs: () => now }, logger: { error() {} } };
  const first = createRunCompletedGameStatisticsJob(options);
  assert.equal((await first.run()).status, "succeeded");
  assert.equal((await createRunCompletedGameStatisticsJob(options).run()).status, "skipped");
  assert.equal(calls, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM job_runs").get().count, 1);
  const next = { occurrenceKey: `20262027:${now}`, scheduledForMs: now, nowMs: now, owner: "first" };
  const lease = store.claim(next);
  assert.ok(lease);
  assert.equal(store.claim({ ...next, owner: "second" }), null);
  assert.throws(() => store.assertLease(lease, now + 600_001), { code: "NHL_STATISTICS_LEASE_LOST" });
});

test("failed scheduled refresh is durably retried after fifteen minutes", async (t) => {
  const { repository: store } = repository(t);
  let now = Date.parse("2026-10-12T01:01:00Z"), calls = 0;
  const job = createRunCompletedGameStatisticsJob({ repository: store, statisticsService: { async refresh() { calls += 1; if (calls === 1) throw Object.assign(new Error("offline"), { code: "NHL_OFFLINE" }); return { refreshId: "recovered" }; } }, nhlSeasonKey: "20262027", clock: { nowMs: () => now }, logger: { error() {} } });
  assert.equal((await job.run()).status, "failed");
  now += 14 * 60_000;
  assert.equal((await job.run()).status, "skipped");
  now += 60_000;
  assert.equal((await job.run()).status, "succeeded");
  assert.equal(calls, 2);
});

test("morning corrections remain at eight Vancouver across former DST dates", () => {
  for (const [now, expected] of [
    ["2026-09-30T15:01:00Z", "2026-09-30T15:00:00Z"],
    ["2026-11-01T16:01:00Z", "2026-11-01T15:00:00Z"],
    ["2027-03-14T15:01:00Z", "2027-03-14T15:00:00Z"],
  ]) assert.equal(latestEveningOccurrence(Date.parse(now), [8 * 60]), Date.parse(expected));
});

test("retention failure cannot change a successful refresh into a failed or replayed capture", async t => {
  const { database, repository: store } = repository(t);
  let calls = 0;
  const job = createRunCompletedGameStatisticsJob({ repository: store,
    statisticsService: { async refresh() { calls += 1; return { refreshId: "fresh" }; } },
    nhlSeasonKey: "20262027", clock: { nowMs: () => Date.parse("2026-10-12T01:01:00Z") },
    frequentRefreshEnabled: true, isGameRefreshWindow: async () => true, afterMaintenance: () => { throw new Error("blocked deletion"); }, logger: { error() {} } });
  const result = await job.run();
  assert.equal(result.status, "succeeded"); assert.equal(result.maintenance.status, "failed");
  assert.equal(database.prepare("SELECT status FROM job_runs").get().status, "succeeded");
  assert.equal((await job.run()).status, "skipped"); assert.equal(calls, 1);
});

test("game-aware scheduling uses half-hour slots, one morning correction and half-hour outage retries", async t => {
  const { repository: store } = repository(t);
  let now = Date.parse("2026-11-02T02:10:00Z"), inWindow = true, failed = false, calls = 0;
  const job = createRunCompletedGameStatisticsJob({ repository: store,
    statisticsService: { async refresh() { calls++; return { refreshId: `capture-${calls}` }; } }, nhlSeasonKey: "20262027",
    clock: { nowMs: () => now }, frequentRefreshEnabled: true,
    isGameRefreshWindow: async () => { if (failed) throw new Error("schedule unavailable"); return inWindow; }, logger: { error() {}, warn() {} } });
  assert.equal((await job.run()).scheduledForMs, Date.parse("2026-11-02T02:00:00Z"));
  assert.equal((await job.run()).status, "skipped");
  now += 30 * 60_000;
  assert.equal((await job.run()).scheduledForMs, Date.parse("2026-11-02T02:30:00Z"));
  inWindow = false; now = Date.parse("2026-11-02T17:30:00Z");
  assert.equal((await job.run()).scheduledForMs, Date.parse("2026-11-02T15:00:00Z"));
  now += 30 * 60_000; assert.equal((await job.run()).status, "skipped");
  failed = true; now = Date.parse("2026-11-03T12:31:00Z");
  assert.equal((await job.run()).scheduledForMs, Date.parse("2026-11-03T12:30:00Z"));
  assert.equal(calls, 4);
});

test("pending Sunday statistics keep half-hour slots across midnight, restart and a failed collection", async t => {
  const { repository: store } = repository(t);
  let now = Date.parse("2026-10-19T06:30:00Z"), pending = true, failed = false, calls = 0;
  const options = { repository: store, nhlSeasonKey: "20262027", clock: { nowMs: () => now }, frequentRefreshEnabled: true,
    hasPendingGames: () => pending, isGameRefreshWindow: async () => false, logger: { error() {}, warn() {} },
    statisticsService: { async refresh() { calls++; if (failed) throw new Error("collection failed"); return { refreshId: `capture-${calls}` }; } } };
  for (const instant of ["2026-10-19T06:30:00Z", "2026-10-19T07:00:00Z", "2026-10-19T07:30:00Z", "2026-10-20T14:30:00Z"]) {
    now = Date.parse(instant);
    const result = await createRunCompletedGameStatisticsJob(options).run();
    assert.equal(result.status, "succeeded"); assert.equal(result.scheduledForMs, now);
    assert.equal((await createRunCompletedGameStatisticsJob(options).run()).status, "skipped");
  }
  now += 30 * 60_000; failed = true;
  assert.equal((await createRunCompletedGameStatisticsJob(options).run()).status, "failed");
  now += 30 * 60_000; failed = false;
  assert.equal((await createRunCompletedGameStatisticsJob(options).run()).status, "succeeded");
  pending = false; now += 30 * 60_000;
  assert.equal((await createRunCompletedGameStatisticsJob(options).run()).scheduledForMs, Date.parse("2026-10-20T15:00:00Z"));
  now += 30 * 60_000;
  assert.equal((await createRunCompletedGameStatisticsJob(options).run()).status, "skipped");
});

for (const invalid of [null, undefined, "unavailable"]) test(`unknown pending evidence (${invalid}) retains half-hour collection`, async t => {
  const { repository: store } = repository(t);
  const now = Date.parse("2026-10-19T12:30:00Z");
  const job = createRunCompletedGameStatisticsJob({ repository: store, nhlSeasonKey: "20262027", clock: { nowMs: () => now },
    frequentRefreshEnabled: true, hasPendingGames: () => invalid, isGameRefreshWindow: async () => false,
    statisticsService: { refresh: async () => ({ refreshId: "recovered" }) }, logger: { error() {}, warn() {} } });
  assert.equal((await job.run()).scheduledForMs, now);
});

test("a running refresh prevents another occurrence from claiming the same source", t => {
  const { repository: store } = repository(t), now = Date.parse("2026-10-12T01:30:00Z");
  assert.ok(store.claim({ occurrenceKey: `20262027:${now-1800000}`, scheduledForMs: now-1800000, nowMs: now-1, owner: "worker-a" }));
  assert.equal(store.claim({ occurrenceKey: `20262027:${now}`, scheduledForMs: now, nowMs: now, owner: "worker-b" }), null);
});

test("provider failures are visible without extra attempts or raw errors and a successful job clears the warning", async t => {
  const { repository: store } = repository(t);
  let now = Date.parse("2026-12-18T05:00:00Z"), calls = 0;
  const logs = [], log = (...args) => logs.push(args);
  const job = createRunCompletedGameStatisticsJob({ repository: store, nhlSeasonKey: "20262027",
    clock: { nowMs: () => now }, frequentRefreshEnabled: true, isGameRefreshWindow: () => true,
    logger: { info: log, warn: log, error: log }, statisticsService: { async refresh() {
      if (++calls === 3) return { refreshId: "accepted" };
      throw Object.assign(new Error("private details"), { code: "LIVE_STATISTICS_PROVIDER_FAILED",
        cause: { code: "NHL_COMPLETED_REQUEST_REJECTED" } });
    } } });
  assert.equal((await job.run()).status, "failed");
  assert.equal((await job.run()).status, "skipped");
  now += 15 * 60_000;
  assert.equal((await job.run()).status, "failed");
  now += 15 * 60_000;
  assert.equal((await job.run()).status, "succeeded");
  assert.equal(calls, 3);
  assert.deepEqual(logs, [
    ["statistics.collection_failed", { code: "NHL_COMPLETED_REQUEST_REJECTED", failures: 1 }],
    ["statistics.collection_recovered", { failures: 2 }],
  ]);
});
