const { PlayerNotFoundError, PlayerReadInputError } = require('./createPlayerReadService');
const { CANONICAL_UUID_PATTERN } = require('../../../domain/players/playerIdentityPolicy');
const { calculateExpandedScore, EXPANDED_SCORING_VERSION } = require('../../../domain/statistics/expandedScoringPolicy');
const { vancouverDate } = require('../../../daily/vancouverDate');
const { advancedCoverage } = require('../../../domain/statistics/playerAdvancedStatisticsPolicy');

function createPlayerInsightsService({ activeUserAuthorization, playerReadService, leaguePlayerReadService,
  playerRepository, gameLogRepository, season, appearanceAdapter = null }) {
  function dailyPlayer({ authenticated, playerId }) {
    activeUserAuthorization.requireActiveUser(authenticated);
    if (typeof playerId !== 'string' || !/^[1-9]\d{0,14}$/.test(playerId)) throw new PlayerReadInputError();
    const identity = playerRepository.findByExternalIdentifier({ provider: 'nhl', externalValue: playerId });
    if (!identity || !CANONICAL_UUID_PATTERN.test(identity.id)) throw new PlayerNotFoundError();
    const player = playerReadService.read({ authenticated, playerId: identity.id });
    const nhlIds = player.externalIds.filter(row => row.provider === 'nhl');
    if (nhlIds.length !== 1 || nhlIds[0].externalValue !== playerId) throw new PlayerNotFoundError();
    return player;
  }

  function gameLog({ authenticated, leagueId, playerId }) {
    const daily = leagueId === undefined;
    const player = daily ? dailyPlayer({ authenticated, playerId })
      : leaguePlayerReadService.read({ authenticated, leagueId, playerId });
    const context = daily ? { timezone: 'America/Vancouver', season } : gameLogRepository.leagueContext(leagueId);
    const position = player.provider?.normalizedPosition;
    if (!['F', 'D'].includes(position)) throw new PlayerNotFoundError();
    const externalIds = player.externalIds.filter(row => row.provider === 'nhl');
    const rule = !daily && player.statistics?.scoringWeights
      ? { weights: player.statistics.scoringWeights, version: player.statistics.scoringRuleVersion } : null;
    const unavailable = { games: [], sourceUpdatedAtMs: null, coverage: { status: 'unavailable', expectedGames: null,
      returnedGames: 0, message: 'The complete season game log is not available yet. Try again after the next statistics update.' } };
    const result = context?.season === season && externalIds.length === 1 && /^[1-9]\d{0,14}$/.test(externalIds[0].externalValue)
      ? gameLogRepository.read({ playerId: player.id, externalPlayerId: externalIds[0].externalValue }) : unavailable;
    const timeZone = context?.timezone || 'America/Vancouver';
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    return { playerId, ...(!daily ? { leagueId } : {}), season, timeZone, sourceUpdatedAtMs: result.sourceUpdatedAtMs,
      scoring: { context: daily ? 'daily' : 'league', label: daily ? 'Hundo Daily scoring' : 'Current league scoring',
        ruleVersion: rule?.version || EXPANDED_SCORING_VERSION, position }, coverage: result.coverage,
      advancedCoverage: result.advancedCoverage || advancedCoverage(result.games, result.coverage.expectedGames),
      games: result.games.map(game => ({ ...game, date: timeZone === 'America/Vancouver'
        ? vancouverDate(game.startsAtMs) : formatter.format(game.startsAtMs),
      fantasyPointsHundredths: calculateExpandedScore(game.scoringStats, position, rule).fantasyPointsHundredths })) };
  }

  async function dailyCard({ authenticated, playerId }) {
    const player = dailyPlayer({ authenticated, playerId });
    const position = player.provider?.normalizedPosition;
    if (!['F', 'D'].includes(position)) throw new PlayerNotFoundError();
    const appearance = appearanceAdapter ? await appearanceAdapter.read({ externalIds: player.externalIds }) : null;
    const stats = player.statistics?.nhlSeasonKey === season ? player.statistics : null;
    // Explicit allowlist: Daily cards never expose league contracts or history.
    return { context: 'daily', playerId, name: player.fullName, birthDate: player.birthDate,
      position, nhlTeam: appearance?.nhlTeam ?? player.provider?.nhlTeamAbbreviation ?? null,
      appearance, injury: player.injury ?? null,
      statistics: stats ? { season, gamesPlayed: stats.gamesPlayed, goals: stats.goals, assists: stats.assists,
        fantasyPointsHundredths: stats.fantasyPointsHundredths, sourceUpdatedAtMs: stats.sourceUpdatedAtMs } : null,
      value: { fantasyPointsPerGame: stats?.gamesPlayed > 0 ? stats.fantasyPointsHundredths / 100 / stats.gamesPlayed : null } };
  }
  return Object.freeze({ gameLog, dailyCard });
}

module.exports = { createPlayerInsightsService };
