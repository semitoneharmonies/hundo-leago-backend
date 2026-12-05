const { createHash } = require('node:crypto');

const VERSION = 'nhl-player-on-ice-5v5-v1';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count = value => Number.isSafeInteger(value) && value >= 0;
const percentage = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100);

function validAdvancedValues(value) {
  if (!value || !count(value.corsiFor) || !count(value.corsiAgainst) ||
      !percentage(value.onIceShootingPercentage) || !percentage(value.onIceSavePercentage)) return false;
  const attempts = value.corsiFor + value.corsiAgainst;
  if (!Number.isSafeInteger(attempts) || (attempts === 0 ? value.corsiPercentage !== null :
      value.corsiPercentage === null || !percentage(value.corsiPercentage) || Math.abs(value.corsiPercentage - value.corsiFor / attempts * 100) > 1e-8)) return false;
  if (value.onIceShootingPercentage === null || value.onIceSavePercentage === null) return value.pdo === null;
  return typeof value.pdo === 'number' && Number.isFinite(value.pdo) && value.pdo >= 0 && value.pdo <= 200 &&
    Math.abs(value.pdo - value.onIceShootingPercentage - value.onIceSavePercentage) <= 0.210000001;
}

function advancedGameEntry({ identity, checkedAtMs, rows }) {
  return { version: VERSION, identity, checkedAtMs, rows, sha256: hash(rows) };
}

function validAdvancedEntry(value, identity) {
  return value?.version === VERSION && value.identity === identity && count(value.checkedAtMs) &&
    Array.isArray(value.rows) && value.rows.length >= 30 && value.rows.length <= 40 && value.sha256 === hash(value.rows);
}

function readPlayerAdvancedStats({ entry, summary, sourceUpdatedAtMs }) {
  try {
    const advanced = entry.advanced;
    if (!validAdvancedEntry(advanced, entry.identity) || advanced.checkedAtMs > sourceUpdatedAtMs ||
        advanced.checkedAtMs < JSON.parse(entry.identity)[1]) return null;
    const ids = advanced.rows.map(row => row.playerId);
    if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !/^[1-9]\d{0,12}$/.test(id))) return null;
    const row = advanced.rows.find(value => value.playerId === String(summary.playerId));
    if (!row || row.team !== summary.teamAbbrev || row.opponent !== summary.opponentTeamAbbrev ||
        row.homeAway !== (summary.homeRoad === 'H' ? 'home' : 'away') || !validAdvancedValues(row)) return null;
    return { corsiFor: row.corsiFor, corsiAgainst: row.corsiAgainst, corsiPercentage: row.corsiPercentage,
      onIceShootingPercentage: row.onIceShootingPercentage, onIceSavePercentage: row.onIceSavePercentage,
      pdo: row.pdo, sourceUpdatedAtMs: advanced.checkedAtMs };
  } catch { return null; } // Optional evidence cannot invalidate accepted fantasy statistics.
}

function advancedCoverage(games, expectedGames) {
  const available = games.filter(game => game.advancedStats !== null && game.advancedStats !== undefined);
  const complete = expectedGames !== null && games.length === expectedGames && available.length === expectedGames;
  return { scope: 'player-on-ice', strength: '5v5', status: complete ? 'complete' : available.length ? 'partial' : 'unavailable',
    expectedGames, availableGames: available.length,
    sourceUpdatedAtMs: available.length ? Math.min(...available.map(game => game.advancedStats.sourceUpdatedAtMs)) : null,
    message: complete ? null : available.length
      ? 'Five-on-five advanced statistics are available for only some completed games. Missing values are not zero.'
      : 'Five-on-five advanced statistics are not available yet. Missing values are not zero.' };
}

module.exports = { advancedGameEntry, validAdvancedEntry, validAdvancedValues, readPlayerAdvancedStats, advancedCoverage };
