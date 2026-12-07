const assert = require("node:assert/strict");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const { persistExpandedStatistics } = require("../../src/infrastructure/persistence/sqlite/expandedStatisticsPersistence");
const { emptyScoringStats, EXPANDED_SCORING_VERSION } = require("../../src/domain/statistics/expandedScoringPolicy");

function fixture(t) {
  const database = new Database(":memory:");
  t.after(() => database.close());
  database.exec(`
    CREATE TABLE player_external_ids (player_id TEXT, provider TEXT, external_value TEXT);
    CREATE TABLE player_stat_totals (id TEXT, refresh_id TEXT, player_id TEXT, stat_source_id TEXT, nhl_season_key TEXT);
    CREATE TABLE player_game_stat_observations (id TEXT, refresh_id TEXT, player_id TEXT, nhl_game_id TEXT);
    CREATE TABLE expanded_stat_refreshes (refresh_id TEXT, scoring_rule_version TEXT, evidence_sha256 TEXT, total_count INTEGER, observation_count INTEGER);
    CREATE TABLE expanded_stat_totals (total_id TEXT, refresh_id TEXT, provider_player_id TEXT, stats_json TEXT, forward_fp_hundredths INTEGER, defence_fp_hundredths INTEGER);
    CREATE TABLE expanded_player_game_stats (observation_id TEXT, refresh_id TEXT, provider_player_id TEXT, stats_json TEXT, forward_fp_hundredths INTEGER, defence_fp_hundredths INTEGER, games_played INTEGER);
    INSERT INTO player_external_ids VALUES ('player-1', 'nhl', '101'), ('player-2', 'nhl', '102'), ('player-1', 'another-provider', '102');
    INSERT INTO player_stat_totals VALUES ('total-1', 'current', 'player-1', 'source', '20262027'), ('prior-total', 'prior', 'player-1', 'source', '20262027');
    INSERT INTO player_game_stat_observations VALUES ('game-1', 'current', 'player-1', '2026020001'), ('game-2', 'current', 'player-1', '2026020002'), ('prior-game', 'prior', 'player-1', '2026020001');
  `);
  const gameIds = ["2026020001", "2026020002"];
  const command = {
    refreshId: "current", nhlSeasonKey: "20262027", playerIdentityProvider: "nhl",
    rows: [{ externalPlayerId: "101", gamesPlayed: 2, goals: 0, assists: 0 }],
    playerGameRows: gameIds.map(nhlGameId => ({ externalPlayerId: "101", nhlGameId, observedGameState: "final", goals: 0, assists: 0 })),
    expandedScoring: {
      scoringRuleVersion: EXPANDED_SCORING_VERSION,
      totalsRows: [{ playerId: "101", scoringStats: emptyScoringStats() }],
      playerGameRows: gameIds.map(nhlGameId => ({ playerId: "101", nhlGameId, gamesPlayed: 1, scoringStats: emptyScoringStats() })),
    },
  };
  return { database, persist: database.transaction(() => persistExpandedStatistics(database, command)) };
}

test("expanded sources preserve provider, refresh and individual game identity", t => {
  const { database, persist } = fixture(t);
  persist();
  assert.deepEqual(database.prepare("SELECT total_id, provider_player_id FROM expanded_stat_totals").all(), [{ total_id: "total-1", provider_player_id: "101" }]);
  assert.deepEqual(database.prepare("SELECT observation_id, games_played FROM expanded_player_game_stats ORDER BY observation_id").all(), [{ observation_id: "game-1", games_played: 1 }, { observation_id: "game-2", games_played: 1 }]);
});

for (const [description, sql] of [
  ["missing total", "DELETE FROM player_stat_totals WHERE refresh_id = 'current'"],
  ["missing game", "DELETE FROM player_game_stat_observations WHERE id = 'game-2'"],
  ["two total parents with different source and season", "INSERT INTO player_stat_totals VALUES ('duplicate-total', 'current', 'player-1', 'other-source', '20252026')"],
  ["three total parents", "INSERT INTO player_stat_totals VALUES ('duplicate-1', 'current', 'player-1', 'other-source', '20252026'), ('duplicate-2', 'current', 'player-1', 'third-source', '20242025')"],
  ["two game parents", "INSERT INTO player_game_stat_observations VALUES ('duplicate-game', 'current', 'player-1', '2026020002')"],
  ["three game parents", "INSERT INTO player_game_stat_observations VALUES ('duplicate-1', 'current', 'player-1', '2026020002'), ('duplicate-2', 'current', 'player-1', '2026020002')"],
]) {
  test(`expanded sources reject ${description} and roll back the complete breakdown`, t => {
    const { database, persist } = fixture(t);
    database.exec(sql);
    assert.throws(persist, /no unique source row/);
    for (const table of ["expanded_stat_refreshes", "expanded_stat_totals", "expanded_player_game_stats"]) {
      assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
    }
  });
}

test("unused ambiguous parents do not invalidate the requested expanded players", t => {
  const { database, persist } = fixture(t);
  database.exec("INSERT INTO player_stat_totals VALUES ('unused-1', 'current', 'player-2', 'source', '20262027'), ('unused-2', 'current', 'player-2', 'other-source', '20252026')");
  persist();
  assert.equal(database.prepare("SELECT count(*) AS count FROM expanded_stat_totals").get().count, 1);
});
