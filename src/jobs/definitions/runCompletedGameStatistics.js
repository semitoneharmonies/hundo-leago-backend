const { createCivilDateTimeFormat } = require('../../domain/time/vancouverTime');
const { randomUUID } = require("node:crypto");
const { createJobRunner } = require("../runJob");
const EVENING_TIMES = Object.freeze([18 * 60, 20 * 60, 22 * 60, 23 * 60 + 45]);
const pacific = createCivilDateTimeFormat("en-CA", { timeZone: "America/Vancouver", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function latestEveningOccurrence(nowMs, times = EVENING_TIMES) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("A safe statistics schedule time is required.");
  // Walk real UTC minutes so historical DST transitions retain their exact slots.
  const minute = nowMs - nowMs % 60_000;
  for (let age = 0; age <= 26 * 60; age += 1) {
    const instant = minute - age * 60_000;
    const parts = Object.fromEntries(pacific.formatToParts(instant).map(({ type, value }) => [type, value]));
    if (times.includes(Number(parts.hour) * 60 + Number(parts.minute))) return instant;
  }
  throw new Error("The previous statistics refresh slot could not be resolved.");
}

function createRunCompletedGameStatisticsJob({ repository, statisticsService, nhlSeasonKey, clock, frequentRefreshEnabled = false, isGameRefreshWindow, hasPendingGames = () => false, afterRefresh = async () => {}, afterMaintenance = async () => {}, logger = console, owner = randomUUID() } = {}) {
  if (!repository?.claim || !repository?.assertLease || !repository?.complete || !statisticsService?.refresh || !clock?.nowMs || !/^\d{8}$/.test(nhlSeasonKey)) throw new TypeError("The completed-game scheduler requires durable storage, statistics and season context.");
  if (frequentRefreshEnabled && (typeof isGameRefreshWindow !== "function" || typeof hasPendingGames !== "function")) throw new TypeError("Frequent statistics require game schedule and pending-statistics readers.");
  return createJobRunner({ name: "statistics:completed_games", logger, async execute() {
    const nowMs = clock.nowMs();
    let scheduledForMs = latestEveningOccurrence(nowMs);
    if (frequentRefreshEnabled) {
      const halfHour = nowMs - nowMs % (30 * 60_000);
      try {
        const pending = await hasPendingGames({ nhlSeasonKey, nowMs });
        if (typeof pending !== "boolean") throw new TypeError("Pending NHL statistics are unknown.");
        const inWindow = pending || await isGameRefreshWindow({ nhlSeasonKey, scheduledForMs: halfHour });
        if (typeof inWindow !== "boolean") throw new TypeError("The NHL refresh window is unknown.");
        scheduledForMs = inWindow ? halfHour : latestEveningOccurrence(nowMs, [8 * 60]);
      } catch {
        // Unknown readiness must not postpone missing Sunday stats until morning.
        scheduledForMs = halfHour;
        logger.warn?.("statistics.schedule_fallback", {});
      }
    }
    const lease = repository.claim({ occurrenceKey: `${nhlSeasonKey}:${scheduledForMs}`, scheduledForMs, nowMs, owner });
    if (!lease) return { status: "skipped", reason: "already_claimed_or_completed" };
    try {
      const result = await statisticsService.refresh({ authorizePersist: () => repository.assertLease(lease, clock.nowMs()) });
      repository.complete({ lease, nowMs: clock.nowMs(), result });
      let lateLocks;
      try { lateLocks = await afterRefresh(); }
      catch { lateLocks = { status: "awaiting_data" }; }
      let maintenance;
      try { maintenance = await afterMaintenance(); }
      catch { maintenance = { status: "failed" }; logger.error("statistics.retention_failed", {}); }
      return { status: "succeeded", refreshId: result.refreshId, scheduledForMs, lateLocks, maintenance };
    } catch (error) {
      repository.complete({ lease, nowMs: clock.nowMs(), errorCode: error.code || "NHL_STATISTICS_REFRESH_FAILED" });
      return { status: "failed", code: error.code || "NHL_STATISTICS_REFRESH_FAILED", scheduledForMs };
    }
  } });
}
module.exports = { EVENING_TIMES, latestEveningOccurrence, createRunCompletedGameStatisticsJob };
