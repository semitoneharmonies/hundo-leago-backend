"use strict";

const PAGE_SIZE = 100;
// The schedule permits up to 32 games a day, with at most 40 skaters each.
const MAX_ROWS = 32 * 40;
const SORT = JSON.stringify(["gameId", "playerId"].map(property => ({ property, direction: "ASC" })));
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

function invalid() {
  throw Object.assign(new Error("Incomplete or inconsistent NHL game report."), { code: "NHL_COMPLETED_SNAPSHOT_INVALID" });
}

function nhlReportDate(startsAtMs) {
  if (!Number.isSafeInteger(startsAtMs) || startsAtMs < 0) invalid();
  return eastern.format(startsAtMs);
}

// Skater reports use NHL's Eastern calendar and canonical filter order. Keep
// official game-state lookups separate. A day's other games can still be live.
async function readNhlGameReports({ resource, games, json, scheduledIds }) {
  const groups = new Map(), seen = new Set();
  for (const game of games) {
    const date = nhlReportDate(game.startsAtMs), type = game.gameType ?? 2;
    if (![1, 2, 3].includes(type) || !/^[1-9]\d{0,12}$/.test(game.id) || seen.has(String(game.id))) invalid();
    seen.add(String(game.id));
    const key = date + ":" + type;
    if (!groups.has(key)) groups.set(key, { date, type, ids: new Set() });
    groups.get(key).ids.add(String(game.id));
  }

  const rows = [];
  for (const { date, type, ids } of groups.values()) {
    const query = new URLSearchParams({ isAggregate: "false", isGame: "true", sort: SORT, limit: String(PAGE_SIZE),
      cayenneExp: 'gameDate<="' + date + ' 23:59:59" and gameDate>="' + date + '" and gameTypeId=' + type });
    let total, start = 0, previous;
    do {
      query.set("start", String(start));
      const page = await json("https://api.nhle.com/stats/rest/en/" + resource + "?" + query);
      if (!Number.isSafeInteger(page?.total) || page.total < 0 || page.total > MAX_ROWS ||
          (total !== undefined && page.total !== total) || !Array.isArray(page.data) ||
          page.data.length !== Math.min(PAGE_SIZE, page.total - start)) invalid();
      total = page.total;
      for (const row of page.data) {
        // Reject ignored dates, duplicated rows or shifted page boundaries.
        if (row?.gameDate !== date || !Number.isSafeInteger(row.gameId) || row.gameId < 1 ||
            !Number.isSafeInteger(row.playerId) || row.playerId < 1 ||
            (scheduledIds && !scheduledIds.has(String(row.gameId))) ||
            (previous && (row.gameId < previous.gameId ||
              (row.gameId === previous.gameId && row.playerId <= previous.playerId)))) invalid();
        previous = row;
        if (ids.has(String(row.gameId))) rows.push(row);
      }
      start += page.data.length;
    } while (start < total);
  }
  return rows;
}

module.exports = { nhlReportDate, readNhlGameReports };
