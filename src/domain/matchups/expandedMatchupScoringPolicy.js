const { EXPANDED_SCORING_VERSION, emptyScoringStats, addScoringStats, calculateExpandedScore } = require("../statistics/expandedScoringPolicy");

// Compact captures share frozen rows between teams. Mutable inputs are always
// reindexed. The index holds row references only and expires with the capture.
const categoryIndexes = new WeakMap();
function categoriesByGame(expandedPlayerGames) {
  const cached = categoryIndexes.get(expandedPlayerGames);
  if (cached) return cached;
  const categories = new Map(expandedPlayerGames.map((row) => [`${row.playerId}\u0000${row.nhlGameId}`, row]));
  if (categories.size !== expandedPlayerGames.length) throw new TypeError("Expanded game evidence repeats a player-game.");
  if (Object.isFrozen(expandedPlayerGames) && expandedPlayerGames.every(Object.isFrozen)) {
    categoryIndexes.set(expandedPlayerGames, categories);
  }
  return categories;
}

function calculateExpandedTeamScore({ lock, lockedPlayers, currentPlayerGames, expandedPlayerGames, excludedPlayerGames, weekStartsAtMs, weekEndsAtMs, scoringRule = null }) {
  if (!lock || ![0, 1].includes(lock.legal) || !Number.isSafeInteger(weekStartsAtMs) || !Number.isSafeInteger(weekEndsAtMs) || weekEndsAtMs <= weekStartsAtMs) throw new TypeError("A valid matchup scoring window and team lock are required.");
  if (lock.legal === 0) return Object.freeze({ teamId: lock.team_id, legal: false, scoreHundredths: 0, scoringRuleVersion: scoringRule?.version || EXPANDED_SCORING_VERSION, ...(scoringRule ? {scoringWeights: scoringRule.weights} : {}), players: Object.freeze([]) });
  const exclusions = new Set(excludedPlayerGames.map((row) => `${row.player_id}\u0000${row.nhl_game_id}`));
  // Sealed whole-game exclusions decide late eligibility from observed state.
  // A game can still be pre-game after its advertised start time.
  const startsAtMs = weekStartsAtMs;
  const totals = new Map();
  for (const player of lockedPlayers) {
    if (totals.has(player.player_id)) throw new TypeError("A locked roster repeats a player.");
    totals.set(player.player_id, { stats: emptyScoringStats(), gamesPlayed: 0 });
  }
  const categories = categoriesByGame(expandedPlayerGames);
  for (const [key, game] of currentPlayerGames) {
    const total = totals.get(game.playerId);
    if (!total || exclusions.has(key) || game.observedGameState !== "final" || game.nhlGameScheduledStartsAtMs < startsAtMs || game.nhlGameScheduledStartsAtMs >= weekEndsAtMs) continue;
    const expanded = categories.get(key);
    if (!expanded) throw new TypeError("A scoring-eligible game is missing expanded statistics.");
    addScoringStats(total.stats, expanded.scoringStats);
    if (![0, 1].includes(expanded.gamesPlayed)) throw new TypeError("Game participation is missing.");
    total.gamesPlayed += expanded.gamesPlayed;
  }
  const players = lockedPlayers.map((player) => {
    const total = totals.get(player.player_id);
    const calculation = calculateExpandedScore(total.stats, player.position_group, scoringRule);
    const goalDelta = total.stats.evenStrengthGoals + total.stats.powerPlayGoals + total.stats.shortHandedGoals;
    const assistDelta = total.stats.primaryAssists + total.stats.secondaryAssists;
    return Object.freeze({ playerId: player.player_id, fullName: player.player_full_name, nhlTeamAbbreviation: player.nhl_team_abbreviation || null, positionGroup: player.position_group, slotNumber: player.slot_number,
      gamesPlayedDelta: total.gamesPlayed, goalDelta, assistDelta, pointDelta: goalDelta + assistDelta,
      scoreHundredths: calculation.fantasyPointsHundredths, dataStatus: "available", scoringRuleVersion: scoringRule?.version || EXPANDED_SCORING_VERSION, ...(scoringRule ? {scoringWeights: scoringRule.weights} : {}),
      scoringStats: calculation.scoringStats, scoringBreakdown: calculation.breakdown });
  });
  players.sort((a, b) => a.positionGroup.localeCompare(b.positionGroup) || a.slotNumber - b.slotNumber || a.playerId.localeCompare(b.playerId));
  return Object.freeze({ teamId: lock.team_id, legal: true, scoreHundredths: players.reduce((sum, player) => sum + player.scoreHundredths, 0), scoringRuleVersion: scoringRule?.version || EXPANDED_SCORING_VERSION, ...(scoringRule ? {scoringWeights: scoringRule.weights} : {}), players: Object.freeze(players) });
}

module.exports = { calculateExpandedTeamScore };
