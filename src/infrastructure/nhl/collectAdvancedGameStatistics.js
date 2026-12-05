const { performance } = require('node:perf_hooks');
const { advancedGameEntry, validAdvancedEntry, validAdvancedValues } = require('../../domain/statistics/playerAdvancedStatisticsPolicy');

const HOUR = 3_600_000, DAY = 24 * HOUR;
const invalid = () => { throw new TypeError('NHL player five-on-five evidence is inconsistent.'); };
const fraction = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);

function normalizeAdvancedReports({ entry, percentages, shooting, checkedAtMs }) {
  const gameId = JSON.parse(entry.identity)[0], summaries = entry.data.rows;
  if (!Array.isArray(percentages) || !Array.isArray(shooting) || percentages.length !== summaries.length ||
      shooting.length !== summaries.length || summaries.length < 30 || summaries.length > 40) invalid();
  const reportMap = rows => {
    const map = new Map();
    for (const row of rows) {
      const id = String(row.playerId);
      if (!/^[1-9]\d{0,12}$/.test(id) || String(row.gameId) !== gameId || row.gamesPlayed !== 1 || map.has(id)) invalid();
      map.set(id, row);
    }
    return map;
  };
  const p = reportMap(percentages), s = reportMap(shooting);
  const rows = summaries.map(summary => {
    const playerId = String(summary.playerId), percent = p.get(playerId), shots = s.get(playerId);
    if (!percent || !shots || !/^[A-Z]{2,3}$/.test(summary.teamAbbrev || '') ||
        !/^[A-Z]{2,3}$/.test(summary.opponentTeamAbbrev || '') || summary.teamAbbrev === summary.opponentTeamAbbrev ||
        !['H', 'R'].includes(summary.homeRoad)) invalid();
    for (const row of [percent, shots]) {
      if (row.homeRoad !== summary.homeRoad || row.opponentTeamAbbrev !== summary.opponentTeamAbbrev ||
          (row.teamAbbrev !== undefined && row.teamAbbrev !== summary.teamAbbrev) ||
          (summary.gameDate !== undefined && row.gameDate !== summary.gameDate)) invalid();
    }
    // summaryshooting can omit teamAbbrev; percentages must affirm that identity.
    if (percent.teamAbbrev !== summary.teamAbbrev || !fraction(percent.satPercentage) ||
        !fraction(percent.shootingPct5v5) || !fraction(percent.skaterSavePct5v5) ||
        (percent.skaterShootingPlusSavePct5v5 !== null && (typeof percent.skaterShootingPlusSavePct5v5 !== 'number' ||
          !Number.isFinite(percent.skaterShootingPlusSavePct5v5) || percent.skaterShootingPlusSavePct5v5 < 0 || percent.skaterShootingPlusSavePct5v5 > 2)) ||
        !Number.isSafeInteger(shots.satFor) || shots.satFor < 0 || !Number.isSafeInteger(shots.satAgainst) || shots.satAgainst < 0) invalid();
    const attempts = shots.satFor + shots.satAgainst;
    const corsiPercentage = attempts ? shots.satFor / attempts * 100 : null;
    if (attempts && (percent.satPercentage === null || Math.abs(percent.satPercentage - shots.satFor / attempts) > 0.001001)) invalid();
    if (!attempts && percent.satPercentage !== null && percent.satPercentage !== 0) invalid();
    // In percentages these are player-on-ice five-on-five rates. The similarly
    // named shooting field in scoringRates is individual shooting, not PDO input.
    const result = { playerId, team: summary.teamAbbrev, opponent: summary.opponentTeamAbbrev,
      homeAway: summary.homeRoad === 'H' ? 'home' : 'away', corsiFor: shots.satFor, corsiAgainst: shots.satAgainst, corsiPercentage,
      onIceShootingPercentage: percent.shootingPct5v5 === null ? null : percent.shootingPct5v5 * 100,
      onIceSavePercentage: percent.skaterSavePct5v5 === null ? null : percent.skaterSavePct5v5 * 100,
      pdo: percent.skaterShootingPlusSavePct5v5 === null ? null : percent.skaterShootingPlusSavePct5v5 * 100 };
    if (!validAdvancedValues(result)) invalid();
    return result;
  });
  return advancedGameEntry({ identity: entry.identity, checkedAtMs, rows });
}

// Supplementary reports have their own short request and whole-capture budgets.
// They never use the core collector's retries and cannot reject its snapshot.
async function collectAdvancedGameStatistics({ entries, fetchImpl, checkedAtMs, maxGames = 12, timeoutMs = 3000, budgetMs = 8000 }) {
  const deadline = performance.now() + budgetMs;
  const due = [...entries.values()].filter(entry => {
    const start = JSON.parse(entry.identity)[1];
    const valid = validAdvancedEntry(entry.advanced, entry.identity);
    const last = Math.max(valid ? entry.advanced.checkedAtMs : 0, entry.advancedAttemptedAtMs || 0);
    const interval = valid && checkedAtMs - start > 8 * DAY ? 7 * DAY : HOUR;
    return last <= checkedAtMs && checkedAtMs - last >= interval;
  }).sort((a, b) => (a.advancedAttemptedAtMs || 0) - (b.advancedAttemptedAtMs || 0) ||
    JSON.parse(b.identity)[1] - JSON.parse(a.identity)[1]).slice(0, maxGames);
  const updates = [];
  for (const entry of due) {
    if (performance.now() >= deadline) break;
    const updated = { ...entry, advancedAttemptedAtMs: checkedAtMs };
    updates.push(updated);
    const gameId = JSON.parse(entry.identity)[0];
    const read = async report => {
      const query = new URLSearchParams({ isAggregate: 'false', isGame: 'true', start: '0', limit: '100',
        cayenneExp: `gameId=${gameId}`, sort: JSON.stringify([{ property: 'playerId', direction: 'ASC' }]) });
      const response = await fetchImpl(`https://api.nhle.com/stats/rest/en/skater/${report}?${query}`, {
        headers: { 'User-Agent': 'hundo-leago/1.0', Accept: 'application/json' }, redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(timeoutMs, deadline - performance.now())))),
      });
      if (!response.ok) throw new Error('Optional NHL report is temporarily unavailable.');
      const body = await response.json();
      if (!Number.isSafeInteger(body?.total) || body.total < 0 || body.total > 100 ||
          !Array.isArray(body.data) || body.data.length !== body.total) throw new Error('Optional NHL report is incomplete.');
      return body.data;
    };
    const reports = await Promise.allSettled([read('percentages'), read('summaryshooting')]);
    if (reports.some(report => report.status === 'rejected')) break; // Stop on rate limit, timeout, outage or malformed response.
    try { updated.advanced = normalizeAdvancedReports({ entry, percentages: reports[0].value, shooting: reports[1].value, checkedAtMs }); }
    catch { /* Keep previous good evidence; the next due capture may repair this game. */ }
  }
  return updates;
}

module.exports = { collectAdvancedGameStatistics, normalizeAdvancedReports };
