const { matchesCompletedGame } = require('../../../domain/statistics/completedGameCachePolicy');
const { emptyScoringStats, addScoringStats, normalizeScoringStats, CATEGORY_KEYS } = require('../../../domain/statistics/expandedScoringPolicy');
const { readPlayerAdvancedStats, advancedCoverage } = require('../../../domain/statistics/playerAdvancedStatisticsPolicy');

// This projection only reads accepted completed-game evidence. It never fetches,
// refreshes, repairs, or writes a cache when a player opens their card.
function createSqlitePlayerGameLogRepository({ database, season, enabled = false }) {
  const league = database.prepare(`SELECT l.timezone, s.nhl_season_key AS season FROM leagues l
    JOIN seasons s ON s.id=l.current_season_id AND s.league_id=l.id WHERE l.id=?`);
  const columns = database.pragma('table_info(nhl_completed_game_cache)').map(row => row.name);
  const supported = enabled && /^\d{8}$/.test(season || '') &&
    ['nhl_season_key', 'nhl_game_id', 'expanded', 'checked_at_ms', 'entry_json'].every(name => columns.includes(name));
  const latest = supported && database.prepare(`SELECT r.id FROM stat_refreshes r JOIN stat_sources s ON s.id=r.stat_source_id
    WHERE s.provider='nhl-completed-games' AND r.nhl_season_key=? AND r.status='succeeded'
    ORDER BY r.completed_at_ms DESC,r.started_at_ms DESC,r.id DESC LIMIT 1`);
  const total = supported && database.prepare(`SELECT t.*, e.stats_json FROM player_stat_totals t
    LEFT JOIN expanded_stat_totals e ON e.total_id=t.id WHERE t.refresh_id=? AND t.player_id=?`);
  const cachedGames = supported && database.prepare(`SELECT nhl_game_id,checked_at_ms,entry_json FROM nhl_completed_game_cache
    WHERE nhl_season_key=? AND expanded=1 ORDER BY nhl_game_id`);
  const cacheRevision = supported && database.prepare(`SELECT count(*) AS count,max(checked_at_ms) AS newest,
    coalesce(sum(checked_at_ms),0) AS checked_sum FROM nhl_completed_game_cache WHERE nhl_season_key=? AND expanded=1`);
  const ownChanges = supported && database.prepare('SELECT total_changes() AS changes');
  let revision = null;
  const accepted = new Map();
  const unavailable = (expectedGames = null, sourceUpdatedAtMs = null) => ({ games: [], sourceUpdatedAtMs,
    advancedCoverage: { ...advancedCoverage([], expectedGames), status: 'unavailable',
      message: 'Five-on-five advanced statistics await the complete season game log.' },
    coverage: { status: 'unavailable', expectedGames, returnedGames: 0,
      message: 'The complete season game log is not available yet. Try again after the next statistics update.' } });
  const validCount = value => Number.isSafeInteger(value) && value >= 0;

  function read({ playerId, externalPlayerId }) {
    if (!supported) return unavailable();
    const refresh = latest.get(season);
    if (!refresh) return unavailable();
    const official = total.all(refresh.id, playerId);
    if (official.length !== 1) return unavailable();
    const row = official[0], sourceAt = row.source_updated_at_ms;
    if (!validCount(row.games_played) || row.games_played > 200 || !validCount(sourceAt)) return unavailable();
    // Normal collector corrections replace the capture timestamp. New accepted
    // refreshes, removed games and changed totals also invalidate this bounded
    // in-memory cache; scoring is deliberately applied afresh by the service.
    // data_version detects commits from other connections; total_changes covers
    // this connection. Conservatively invalidate for any write without parsing
    // every season cache payload merely to detect advanced-only updates.
    const nextRevision = JSON.stringify([refresh.id, cacheRevision.get(season),
      database.pragma('data_version', { simple: true }), ownChanges.get().changes]);
    if (revision !== nextRevision) { accepted.clear(); revision = nextRevision; }
    const playerKey = JSON.stringify([playerId, externalPlayerId, sourceAt, row.games_played, row.goals, row.assists, row.stats_json]);
    if (accepted.has(playerKey)) return accepted.get(playerKey);
    const missing = () => unavailable(row.games_played, sourceAt);
    try {
      const officialStats = normalizeScoringStats(JSON.parse(row.stats_json));
      const aggregate = emptyScoringStats(), games = [], seenGames = new Set();
      let goals = 0, assists = 0;
      for (const stored of cachedGames.all(season)) {
        const entry = JSON.parse(stored.entry_json), identity = JSON.parse(entry.identity);
        if (!Array.isArray(identity) || identity.length !== 4 || identity[0] !== stored.nhl_game_id ||
            !new RegExp(`^${season.slice(0, 4)}02\\d{4}$`).test(stored.nhl_game_id) ||
            seenGames.has(stored.nhl_game_id) || !validCount(identity[1]) || identity[1] > sourceAt ||
            !validCount(stored.checked_at_ms) || stored.checked_at_ms > sourceAt || entry.checkedAtMs !== stored.checked_at_ms) return missing();
        seenGames.add(stored.nhl_game_id);
        const game = { id: identity[0], startsAtMs: identity[1], homeTeamId: identity[2], awayTeamId: identity[3] };
        if (!matchesCompletedGame({ entry, game, season, expanded: true })) return missing();
        const rows = entry.data.rows, categories = new Map(entry.data.categories);
        if (rows.length < 30 || rows.length > 40 || categories.size !== rows.length || entry.data.categories.length !== rows.length ||
            new Set(rows.map(value => String(value.playerId))).size !== rows.length) return missing();
        const appearances = rows.filter(value => String(value.playerId) === externalPlayerId);
        if (!appearances.length) continue;
        const value = appearances[0];
        if (String(value.gameId) !== game.id || value.gamesPlayed !== 1 || !validCount(value.goals) ||
            !validCount(value.assists) || value.points !== value.goals + value.assists ||
            !['H', 'R'].includes(value.homeRoad) || !/^[A-Z]{2,3}$/.test(value.teamAbbrev || '') ||
            !/^[A-Z]{2,3}$/.test(value.opponentTeamAbbrev || '') || value.teamAbbrev === value.opponentTeamAbbrev) return missing();
        const stats = normalizeScoringStats(categories.get(`${game.id}:${externalPlayerId}`));
        if (stats.evenStrengthGoals + stats.powerPlayGoals + stats.shortHandedGoals !== value.goals ||
            stats.primaryAssists + stats.secondaryAssists !== value.assists) return missing();
        addScoringStats(aggregate, stats);
        goals += value.goals; assists += value.assists;
        games.push({ gameId: game.id, startsAtMs: game.startsAtMs, team: value.teamAbbrev,
          opponent: value.opponentTeamAbbrev, homeAway: value.homeRoad === 'H' ? 'home' : 'away',
          goals: value.goals, assists: value.assists, scoringStats: stats,
          advancedStats: readPlayerAdvancedStats({ entry, summary: value, sourceUpdatedAtMs: sourceAt }) });
      }
      if (games.length !== row.games_played || goals !== row.goals || assists !== row.assists ||
          CATEGORY_KEYS.some(key => aggregate[key] !== officialStats[key])) return missing();
      games.sort((a, b) => b.startsAtMs - a.startsAtMs || b.gameId.localeCompare(a.gameId));
      const result = { games, sourceUpdatedAtMs: sourceAt,
        advancedCoverage: advancedCoverage(games, games.length),
        coverage: { status: 'complete', expectedGames: games.length, returnedGames: games.length, message: null } };
      if (accepted.size >= 128) accepted.delete(accepted.keys().next().value);
      accepted.set(playerKey, result);
      return result;
    } catch (error) {
      // Invalid persisted evidence is an explicit unavailable result, not zero FP.
      if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) return missing();
      throw error;
    }
  }
  const readSnapshot = database.transaction(read);
  return Object.freeze({ read: input => readSnapshot.deferred(input), leagueContext: id => league.get(id) || null });
}

module.exports = { createSqlitePlayerGameLogRepository };
