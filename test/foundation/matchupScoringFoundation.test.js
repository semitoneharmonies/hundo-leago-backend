const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, test } = require("node:test");

const {
  LIVE_FRESHNESS_WINDOW_MS,
  MATCHUP_SCORING_CODES,
  calculateTeamLiveScore,
  describeLiveSource,
} = require("../../src/domain/matchups/matchupScoringPolicy");
const {
  MATCHUP_SCORING_SERVICE_CODES,
  createMatchupScoringService,
} = require("../../src/application/services/matchups/createMatchupScoringService");
const { openDatabase } = require("../../src/infrastructure/database/connection");
const { migrateDatabase, discoverMigrations, applyMigrations } = require("../../src/infrastructure/database/migrate");
const {
  createSqliteMatchupScoringRepository,
} = require("../../src/infrastructure/persistence/sqlite/SqliteMatchupScoringRepository");
const {
  createPlayerGameCoverageSetEvidence,
} = require("../../src/domain/statistics/playerGameCoveragePolicy");
const {
  createPlayerGameObservationSetEvidence,
} = require("../../src/domain/statistics/playerGameStatisticsPolicy");
const {
  createMatchupLateLockExclusionSetEvidence,
  createNhlGameObservationSnapshotEvidence,
} = require("../../src/domain/matchups/matchupLateLockEvidencePolicy");

const MIGRATIONS_DIRECTORY = path.resolve(__dirname, "..", "..", "database", "migrations");
const HOUR_MS = 60 * 60 * 1000;
const { emptyScoringStats, EXPANDED_SCORING_VERSION } = require("../../src/domain/statistics/expandedScoringPolicy");
const { persistExpandedStatistics } = require("../../src/infrastructure/persistence/sqlite/expandedStatisticsPersistence");
const { createSqliteStatisticsRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteStatisticsRepository");
const { createSqliteSharedStatisticsRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteSharedStatisticsRepository");
const { createSqliteSharedGameEvidenceRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteSharedGameEvidenceRepository");
const { createSqliteStatisticsRetentionRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteStatisticsRetentionRepository");
const { createSqliteProviderResultCorrectionRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteProviderResultCorrectionRepository");
const { createProviderResultCorrectionService } = require("../../src/application/services/matchups/createProviderResultCorrectionService");
const { normalizeStatisticsRows } = require("../../src/domain/statistics/statisticsPolicy");
const NOW_MS = 200 * HOUR_MS;
const IDS = Object.freeze({
  league: uuid(1), otherLeague: uuid(2), season: uuid(3), week: uuid(4),
  home: uuid(5), away: uuid(6), matchup: uuid(7), player: uuid(8),
  source: uuid(9), baselineRefresh: uuid(10), liveRefresh: uuid(11),
  failedRefresh: uuid(12), baselineTotal: uuid(13), liveTotal: uuid(14),
  snapshot: uuid(15), snapshotPlayer: uuid(16), homeLock: uuid(17),
  homeLockPlayer: uuid(18), awayLock: uuid(19),
  baselineGameSet: uuid(20), liveGameSet: uuid(21),
  baselineGameObservation: uuid(22), liveGameObservation: uuid(23),
  gameStateSnapshot: uuid(24), gameStateObservation: uuid(25),
   exclusionSet: uuid(26), exclusion: uuid(27),
   baselineCoverage: uuid(28), liveCoverage: uuid(29),
   extraCoverage: uuid(30), rootlessRefresh: uuid(31),
   rootlessTotal: uuid(32), finalSnapshot: uuid(33),
   finalResult: uuid(34), finalResultVersion: uuid(35),
});

function uuid(value) {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

for (const useSharedWriter of [false, true, "compact"]) {
for (const custom of [false, true]) test(`${custom ? "custom scoring " : ""}${useSharedWriter === "compact" ? "compact" : useSharedWriter ? "shared" : "legacy"} expanded NHL refresh corrects a finalized matchup using its original locked lineup and keeps audit history`, async t => {
  const playerIdentityProvider = useSharedWriter ? "nhl" : "nhl-catalog";
  const providerTeamId = useSharedWriter ? "22" : "team-1";
  const { database, service } = createRuntime(t, { provider: "nhl-completed-games",
    baselineProviderTeamId: providerTeamId, currentProviderTeamId: providerTeamId });
  database.prepare("INSERT INTO player_external_ids (id, player_id, provider, external_value, created_at_ms) VALUES (?, ?, ?, '8', 1)").run(uuid(100), IDS.player, playerIdentityProvider);
  database.prepare("UPDATE leagues SET current_season_id = ? WHERE id = ?").run(IDS.season, IDS.league);
  database.prepare("UPDATE seasons SET fantasy_playoffs_start_at_ms = ?, fantasy_playoffs_end_at_ms = ? WHERE id = ?").run(NOW_MS + 10 * HOUR_MS, NOW_MS + 20 * HOUR_MS, IDS.season);
  let weights;
  if(custom){
    weights=require('../../src/domain/statistics/expandedScoringPolicy').defaultScoringWeights();
    for(const p of ['F','D']){weights[p].evenStrengthGoals=400;weights[p].primaryAssists=100;weights[p].giveaways=-5;}
    database.prepare("INSERT INTO users(id,email_normalized,email_display,display_name,display_name_normalized,status,created_at_ms,updated_at_ms,version) VALUES(?,'scoring@example.test','scoring@example.test','Scoring Commissioner','scoring commissioner','active',1,1,1)").run(uuid(190));
    database.prepare("INSERT INTO league_scoring_rules(id,league_id,season_id,actor_user_id,actor_authority,revision,effective_week_sequence,weights_json,client_key,request_hash,reason,before_json,created_at_ms) VALUES(?,?,?,?,'commissioner',1,1,?,'scoring-live-test',?,'Approved custom values','{}',?)").run(uuid(191),IDS.league,IDS.season,uuid(190),JSON.stringify(weights),'a'.repeat(64),NOW_MS);
  }
  const initialStats = { ...emptyScoringStats(), evenStrengthGoals: 1, primaryAssists: 1 };
  persistExpandedStatistics(database, { refreshId: IDS.liveRefresh, nhlSeasonKey: "20262027", playerIdentityProvider,
    rows: [{ externalPlayerId: "8", gamesPlayed: 12, goals: 2, assists: 3 }],
    playerGameRows: [{ externalPlayerId: "8", nhlGameId: "2026020001", observedGameState: "final", goals: 1, assists: 1 }],
    expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION,
      totalsRows: [{ playerId: "8", scoringStats: { ...initialStats, evenStrengthGoals: 2, primaryAssists: 3 } }],
      playerGameRows: [{ playerId: "8", nhlGameId: "2026020001", gamesPlayed: 1, scoringStats: initialStats }] } });
  const scope = { ...input(), provider: "nhl-completed-games" };
  assert.equal(service.readLive(scope).home.scoreHundredths, custom?500:525);
  if(custom){
    const before=database.serialize();
    assert.equal(service.previewRule(scope,null).home.scoreHundredths,525);
    const {createLeagueScoringService}=require('../../src/application/services/leagues/createLeagueScoringService');
    const {createSqliteLeagueScoringRepository}=require('../../src/infrastructure/persistence/sqlite/SqliteLeagueScoringRepository');
    const controls=createLeagueScoringService({repository:createSqliteLeagueScoringRepository({database}),scoringService:service,
      expandedScoringEnabled:true,clock:{nowMs:()=>NOW_MS},leagueAuthorization:{requireCommissioner:()=>({actorUserId:uuid(190),authority:'commissioner'})}});
    const review=controls.preview({leagueId:IDS.league,input:{weights:require('../../src/domain/statistics/expandedScoringPolicy').defaultScoringWeights(),effectiveWeekSequence:1,comparisonWeekId:null,reason:'Compare before saving'}});
    assert.equal(review.impacts[0].available,true);assert.equal(review.impacts[0].beforeHome,500);assert.equal(review.impacts[0].afterHome,525);
    assert.deepEqual(database.serialize(),before);
    const {assertCurrentScoringRule}=require('../../src/infrastructure/persistence/sqlite/leagueScoringRules');
    assert.throws(()=>assertCurrentScoringRule(database,{...scope,scoringRuleVersion:EXPANDED_SCORING_VERSION}),{code:'MATCHUP_SCORING_RULE_CHANGED'});
    assertCurrentScoringRule(database,{...scope,scoringRuleVersion:'league-scoring-'+uuid(191)});
  }
  persistFinalResult(database, custom?500:525);
  if(custom){
    assert.throws(()=>database.prepare("INSERT INTO league_scoring_rules SELECT ?,league_id,season_id,actor_user_id,actor_authority,2,1,weights_json,'scoring-final-test',request_hash,reason,before_json,created_at_ms FROM league_scoring_rules").run(uuid(192)),/Completed matchup scoring/);
    assert.equal(service.previewRule(scope,null).home.scoreHundredths,525);
    database.prepare("INSERT INTO matchup_weeks SELECT ?,league_id,season_id,'regular-02',2,ends_at_ms,ends_at_ms,ends_at_ms+1,ends_at_ms+100000,ends_at_ms+100000,'scheduled',created_at_ms,updated_at_ms,1 FROM matchup_weeks WHERE id=?").run(uuid(193),IDS.week);
    const {createLeagueScoringService}=require('../../src/application/services/leagues/createLeagueScoringService');
    const {createSqliteLeagueScoringRepository}=require('../../src/infrastructure/persistence/sqlite/SqliteLeagueScoringRepository');
    const controls=createLeagueScoringService({repository:createSqliteLeagueScoringRepository({database}),scoringService:service,
      expandedScoringEnabled:true,clock:{nowMs:()=>NOW_MS},leagueAuthorization:{requireCommissioner:()=>({actorUserId:uuid(190),authority:'commissioner'})}});
    const before=database.serialize(),review=controls.preview({leagueId:IDS.league,input:{weights:require('../../src/domain/statistics/expandedScoringPolicy').defaultScoringWeights(),effectiveWeekSequence:2,comparisonWeekId:IDS.week,reason:'Historical comparison only'}});
    assert.equal(review.impacts[0].available,true);assert.equal(review.impacts[0].officialHomeScore,500);assert.equal(review.impacts[0].afterHome,525);
    assert.deepEqual(database.serialize(),before);
  }
  const locksBefore = database.prepare("SELECT * FROM matchup_roster_players ORDER BY id").all();
  const historyBefore = database.prepare("SELECT * FROM matchup_result_versions ORDER BY id").all();
  let nextId = 1000;
  const statistics = (useSharedWriter ? createSqliteSharedStatisticsRepository : createSqliteStatisticsRepository)({ database, createId: () => uuid(nextId++), compact: useSharedWriter === "compact" });
  const completedAtMs = NOW_MS + 5 * HOUR_MS;
  const refreshId = uuid(101);
  statistics.startRefresh({ id: refreshId, statSourceId: IDS.source, nhlSeasonKey: "20262027", startedAtMs: completedAtMs - 1 });
  const requirements = statistics.readPlayerGameCoverageRequirements({ nhlSeasonKey: "20262027", playerIdentityProvider });
  const correctedStats = { ...initialStats, evenStrengthGoals: 0, primaryAssists: 0, giveaways: 6 };
  const completion = { refreshId, statSourceId: IDS.source, provider: "nhl-completed-games", playerIdentityProvider,
    nhlSeasonKey: "20262027", sourceVersion: "corrected-expanded", completedAtMs,
    nhlGameCollection: { schemaVersion: 1, pendingGames: [] },
    rows: normalizeStatisticsRows({ rows: [{ playerId: "8", gamesPlayed: 12, goals: 1, assists: 2 }], minimumPlayerCount: 1, sourceUpdatedAtMs: completedAtMs }),
    playerGameRows: [{ externalPlayerId: "8", nhlGameId: "2026020001", nhlGameScheduledStartsAtMs: NOW_MS - 5 * HOUR_MS,
      observedGameState: "final", goals: 0, assists: 0, nhlPoints: 0, fantasyPointsHundredths: 0, sourceUpdatedAtMs: completedAtMs }],
    ...requirements,
    playerGameCoverage: [{ playerId: IDS.player, providerPlayerId: "8", providerTeamId, disposition: "expected_game",
      nhlGameId: "2026020001", nhlGameScheduledStartsAtMs: NOW_MS - 5 * HOUR_MS, observedGameState: "final" }],
    expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION,
      totalsRows: [{ playerId: "8", scoringStats: { ...correctedStats, evenStrengthGoals: 1, primaryAssists: 2 } }],
      playerGameRows: [{ playerId: "8", nhlGameId: "2026020001", gamesPlayed: 1, scoringStats: correctedStats }] } };
  statistics.completeLiveRefresh(completion, useSharedWriter ? await statistics.prepareLiveRefresh(completion) : undefined);
  if (useSharedWriter === "compact" && !custom) {
    const reader = createSqliteMatchupScoringRepository({ database });
    const current = { ...scope, nowMs: completedAtMs + 1 };
    const good = reader.readContext(current);
    let context = good;
    const warm = createMatchupScoringService({ expandedScoringEnabled: true,
      repository: { readContext: () => context } });
    const read = () => warm.readForCorrection(current);
    assert.strictEqual(reader.readContext(current).playerGameCoverage, good.playerGameCoverage);
    assert.ok(Object.isFrozen(good.playerGameObservations[0]));
    assert.deepEqual(read(), service.readForCorrection(current));
    assert.equal(warm.readForCorrection({ ...current, nowMs: completedAtMs + LIVE_FRESHNESS_WINDOW_MS + 1 }).source.freshnessStatus, "stale");
    const expected = { code: MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing };
    context = { ...good, playerGameSet: { ...good.playerGameSet, observation_count: 7 } };
    assert.throws(read, expected);
    context = { ...good, playerGameSet: { ...good.playerGameSet, evidence_sha256: "d".repeat(64) } };
    assert.throws(read, expected);
    const copy = { ...good.playerGameObservations[0] };
    context = { ...good, playerGameObservations: Object.freeze([copy]) };
    assert.equal(read().home.scoreHundredths, -60);
    copy.goals = 9;
    assert.throws(read, expected);
    context = { ...good, playerGameCoverage: Object.freeze([]) };
    assert.throws(read, expected);
    context = good;
    assert.equal(read().home.scoreHundredths, -60);
  }
  const errors = [];
  const corrections = createProviderResultCorrectionService({ repository: createSqliteProviderResultCorrectionRepository({ database }),
    scoringService: service, clock: { nowMs: () => completedAtMs + 1 }, createId: () => uuid(nextId++), logger: { warn: (...args) => errors.push(args) } });
  assert.deepEqual(await corrections.reconcile(), { checked: 1, corrected: 1, unchanged: 0, awaitingData: 0, requiresPlayoffReview: 0 }, JSON.stringify(errors));
  const versions = database.prepare("SELECT * FROM matchup_result_versions ORDER BY version_number").all();
  assert.deepEqual(versions[0], historyBefore[0]);
  assert.equal(versions[1].home_score_hundredths, custom?-30:-60);
  assert.equal(versions[1].outcome, "away_win");
  assert.equal(versions[1].source_type, "provider_correction");
  assert.deepEqual(database.prepare("SELECT * FROM matchup_roster_players ORDER BY id").all(), locksBefore);
  const final = service.readAtRefresh({ ...scope, nowMs: completedAtMs + 1, refreshId });
  assert.equal(final.home.players[0].scoringStats.giveaways, 6);
  assert.equal(final.home.players[0].scoreHundredths, custom?-30:-60);
  if(custom)assert.equal(final.home.scoringRuleVersion,'league-scoring-'+uuid(191));
  const writesBefore = database.prepare("SELECT total_changes() AS count").get().count;
  assert.equal((await corrections.reconcile()).unchanged, 1);
  assert.equal(database.prepare("SELECT total_changes() AS count").get().count, writesBefore);
  assert.deepEqual(errors, []);
  const protectedFinalTables = ["matchup_roster_locks", "matchup_roster_players", "stat_snapshots", "stat_snapshot_players", "matchup_results", "matchup_result_versions"];
  const beforeRetention = readProtectedTables(database, protectedFinalTables);
  assert.equal(createSqliteStatisticsRetentionRepository({ database }).retire(completedAtMs + 40 * 24 * HOUR_MS).retiredRefreshCount, 0);
  assert.deepEqual(readProtectedTables(database, protectedFinalTables), beforeRetention);
  assert.deepEqual(service.readAtRefresh({ ...scope, nowMs: completedAtMs + 1, refreshId }), final);
  assert.deepEqual(database.pragma("foreign_key_check"), []);
});
}

function readProtectedTables(database, tables) {
  return Object.fromEntries(tables.map(name => [name, database.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

for (const useSharedWriter of [false, true, "compact"]) {
for (const durationDays of [7, 9, 14]) {
  for (const withExclusion of [false, true]) {
    test(`${useSharedWriter === "compact" ? "compact" : useSharedWriter ? "shared" : "legacy"} active ${durationDays}-day ${withExclusion ? "late" : "normal"} lock keeps earned points through migration and retention`, async t => {
      const playerIdentityProvider = useSharedWriter ? "nhl" : "nhl-catalog";
      const providerTeamId = useSharedWriter ? "22" : "team-1";
      const { database, service } = createRuntime(t, { provider: "nhl-completed-games", withExclusion, schemaVersion: 66,
        baselineProviderTeamId: providerTeamId, currentProviderTeamId: providerTeamId });
      const week = database.prepare("SELECT starts_at_ms FROM matchup_weeks WHERE id=?").get(IDS.week);
      const endAtMs = week.starts_at_ms + durationDays * 24 * HOUR_MS;
      database.prepare("UPDATE matchup_weeks SET ends_at_ms=?, rolls_over_at_ms=? WHERE id=?").run(endAtMs, endAtMs, IDS.week);
      database.prepare("INSERT INTO player_external_ids (id,player_id,provider,external_value,created_at_ms) VALUES (?,?,?,'8',1)").run(uuid(100), IDS.player, playerIdentityProvider);
      database.prepare("UPDATE leagues SET current_season_id=? WHERE id=?").run(IDS.season, IDS.league);
      const initialStats = { ...emptyScoringStats(), evenStrengthGoals: 1, primaryAssists: 1 };
      persistExpandedStatistics(database, {
        refreshId: IDS.liveRefresh, nhlSeasonKey: "20262027", playerIdentityProvider,
        rows: [{ externalPlayerId: "8", gamesPlayed: 12, goals: 2, assists: 3 }],
        playerGameRows: [{ externalPlayerId: "8", nhlGameId: "2026020001", observedGameState: "final", goals: 1, assists: 1 }],
        expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION,
          totalsRows: [{ playerId: "8", scoringStats: { ...initialStats, evenStrengthGoals: 2, primaryAssists: 3 } }],
          playerGameRows: [{ playerId: "8", nhlGameId: "2026020001", gamesPlayed: 1, scoringStats: initialStats }] },
      });
      const scope = input(NOW_MS, "nhl-completed-games");
      const initialScore = service.readLive(scope);
      assert.equal(initialScore.home.scoreHundredths, withExclusion ? 0 : 525);
      const preexistingTables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('application_metadata','schema_migrations') ORDER BY name").all().map(row => row.name);
      const beforeMigration = readProtectedTables(database, preexistingTables);
      migrateDatabase({ database, migrationsDirectory: MIGRATIONS_DIRECTORY, applicationBuildId: "active-scoring-migration-test", now: () => NOW_MS });
      const latestMigration = discoverMigrations({ migrationsDirectory: MIGRATIONS_DIRECTORY }).at(-1);
      assert.equal(database.pragma("user_version", { simple: true }), latestMigration.id);
      assert.deepEqual(readProtectedTables(database, preexistingTables), beforeMigration);
      assert.deepEqual(service.readLive(scope), initialScore);

      // A later capture includes the old game and a game played after the late lock.
      const completedAtMs = endAtMs - HOUR_MS;
      let serial = 1000;
      const statistics = (useSharedWriter ? createSqliteSharedStatisticsRepository : createSqliteStatisticsRepository)({ database, createId: () => uuid(serial++), compact: useSharedWriter === "compact" });
      const refreshId = uuid(101);
      statistics.startRefresh({ id: refreshId, statSourceId: IDS.source, nhlSeasonKey: "20262027", startedAtMs: completedAtMs - 1 });
      const requirements = statistics.readPlayerGameCoverageRequirements({ nhlSeasonKey: "20262027", playerIdentityProvider });
      const games = [
        { id: "2026020001", startsAtMs: NOW_MS - 5 * HOUR_MS, goals: 1, assists: 1, stats: initialStats },
        { id: "2026020002", startsAtMs: NOW_MS - 2 * HOUR_MS, goals: 0, assists: 0, stats: { ...emptyScoringStats(), shotsOnGoal: 3 } },
      ];
      const completion = { refreshId, statSourceId: IDS.source, provider: "nhl-completed-games", playerIdentityProvider,
        nhlSeasonKey: "20262027", sourceVersion: "post-lock-refresh", completedAtMs,
        rows: normalizeStatisticsRows({ rows: [{ playerId: "8", gamesPlayed: 13, goals: 2, assists: 3 }], minimumPlayerCount: 1, sourceUpdatedAtMs: completedAtMs }),
        playerGameRows: games.map(g => ({ externalPlayerId: "8", nhlGameId: g.id, nhlGameScheduledStartsAtMs: g.startsAtMs,
          observedGameState: "final", goals: g.goals, assists: g.assists, nhlPoints: g.goals + g.assists,
          fantasyPointsHundredths: g.goals * 125 + g.assists * 100, sourceUpdatedAtMs: completedAtMs })),
        ...requirements,
        playerGameCoverage: games.map(g => ({ playerId: IDS.player, providerPlayerId: "8", providerTeamId, disposition: "expected_game",
          nhlGameId: g.id, nhlGameScheduledStartsAtMs: g.startsAtMs, observedGameState: "final" })),
        expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION,
          totalsRows: [{ playerId: "8", scoringStats: { ...initialStats, evenStrengthGoals: 2, primaryAssists: 3, shotsOnGoal: 3 } }],
          playerGameRows: games.map(g => ({ playerId: "8", nhlGameId: g.id, gamesPlayed: 1, scoringStats: g.stats })) },
      };
      const preparation = useSharedWriter ? await statistics.prepareLiveRefresh(completion) : undefined;
      statistics.completeLiveRefresh(completion, preparation);
      const shared = useSharedWriter ? createSqliteSharedGameEvidenceRepository({ database }) : null;
      const sharedCapture = shared?.read({ refreshId });
      if (sharedCapture) {
        assert.equal(sharedCapture.records.length, 2);
        assert.deepEqual(sharedCapture.records.map(record => record.scoringStats), games.map(game => game.stats));
      }
      const lateScope = input(completedAtMs, "nhl-completed-games");
      const earned = service.readLive(lateScope);
      assert.equal(earned.home.scoreHundredths, withExclusion ? 60 : 585);
      assert.equal(earned.away.scoreHundredths, 0);
      const protectedTables = ["matchup_weeks", "matchups", "matchup_roster_locks", "matchup_roster_players", "stat_snapshots", "stat_snapshot_players",
        "matchup_roster_game_exclusion_sets", "matchup_roster_game_exclusions", "nhl_game_state_observation_snapshots", "nhl_game_state_observations"];
      const beforeRetention = readProtectedTables(database, protectedTables);
      const retention = createSqliteStatisticsRetentionRepository({ database });
      assert.equal(retention.retire(completedAtMs).retiredRefreshCount, 1);
      assert.deepEqual(database.prepare("SELECT refresh_id FROM stat_refresh_payload_retirements").all(), [{ refresh_id: IDS.liveRefresh }]);
      assert.equal(database.prepare("SELECT count(*) count FROM player_game_stat_observations WHERE refresh_id=?").get(IDS.liveRefresh).count, 0);
      assert.equal(database.prepare("SELECT count(*) count FROM player_game_stat_observations WHERE id=?").get(IDS.baselineGameObservation).count, 1);
      assert.deepEqual(readProtectedTables(database, protectedTables), beforeRetention);
      const writesBeforeReads = database.prepare("SELECT total_changes() count").get().count;
      assert.deepEqual(service.readLive(lateScope), earned);
      const reopenedService = createMatchupScoringService({ repository: createSqliteMatchupScoringRepository({ database }), expandedScoringEnabled: true });
      assert.deepEqual(reopenedService.readLive(lateScope), earned);
      assert.equal(database.prepare("SELECT total_changes() count").get().count, writesBeforeReads);
      // Even after a prolonged provider outage, retain the newest usable capture.
      assert.equal(retention.retire(completedAtMs + 14 * 24 * HOUR_MS).retiredRefreshCount, 0);
      assert.deepEqual(service.readLive(lateScope), earned);
      if (shared) assert.deepEqual(shared.read({ refreshId }), sharedCapture);
      assert.deepEqual(database.pragma("foreign_key_check"), []);
      assert.equal(database.pragma("quick_check", { simple: true }), "ok");
    });
  }
}
}

function createPlayerGameEvidence({
  provider = "sportsdataio-live",
  setId,
  refreshId,
  coverageEntryId,
  observationId,
  sourceVersion,
  capturedAtMs,
  sourceUpdatedAtMs,
  goals,
  assists,
  coverageDisposition = "expected_game",
  omitCoverage = false,
  providerTeamId = "team-1",
  coverageSha256 = null,
  evidenceSha256 = null,
}) {
  const coverage = omitCoverage
    ? []
    : [{
        coverageEntryId,
        playerId: IDS.player,
        providerPlayerId: "8",
        providerTeamId:
          coverageDisposition === "no_team" ? null : providerTeamId,
        disposition: coverageDisposition,
        nhlGameId:
          coverageDisposition === "expected_game"
            ? "2026020001"
            : null,
        nhlGameScheduledStartsAtMs:
          coverageDisposition === "expected_game"
            ? NOW_MS - 5 * HOUR_MS
            : null,
      }];
  const observations =
    !omitCoverage && coverageDisposition === "expected_game"
      ? [{
          observationId,
          playerId: IDS.player,
          nhlGameId: "2026020001",
          nhlGameScheduledStartsAtMs: NOW_MS - 5 * HOUR_MS,
          observedGameState: sourceVersion === "baseline" ? "scheduled" : "final",
          goals,
          assists,
          nhlPoints: goals + assists,
          fantasyPointsHundredths: goals * 125 + assists * 100,
          sourceUpdatedAtMs,
        }]
      : [];
  const coverageEvidence = createPlayerGameCoverageSetEvidence({
    setId,
    statSourceId: IDS.source,
    refreshId,
    nhlSeasonKey: "20262027",
    provider,
    sourceVersion,
    capturedAtMs,
    requiredPlayers: omitCoverage
      ? []
      : [{ playerId: IDS.player, providerPlayerId: "8" }],
    coverage,
  });
  const observationEvidence = createPlayerGameObservationSetEvidence({
    setId,
    statSourceId: IDS.source,
    refreshId,
    nhlSeasonKey: "20262027",
    provider,
    sourceVersion,
    capturedAtMs,
    observations,
  });
  return {
    coverage,
    observations,
    root: {
      ...coverageEvidence,
      ...observationEvidence,
      coverageSha256: coverageSha256 || coverageEvidence.coverageSha256,
      evidenceSha256: evidenceSha256 || observationEvidence.evidenceSha256,
    },
  };
}

function seed(
  database,
  {
    provider = "sportsdataio-live",
    baselineGoals = 1,
    withPlayerGameEvidence = true,
    withExclusion = false,
    currentCoverageDisposition = "expected_game",
    omitCurrentCoverage = false,
    baselineCoverageSha256 = null,
    baselineEvidenceSha256 = null,
    currentCoverageSha256 = null,
    currentEvidenceSha256 = null,
    currentSourceUpdatedAtMs = NOW_MS - HOUR_MS,
    currentGameGoals = 1,
    currentGameAssists = 1,
    baselineProviderTeamId = "team-1",
    currentProviderTeamId = "team-1",
    currentGamesPlayed = 12,
    currentTotalGoals = 2,
     currentTotalAssists = 3,
     gameStateSha256 = null,
     exclusionSha256 = null,
     withNewerRootlessSuccessful = false,
  } = {}
) {
  const insertLeague = database.prepare(
    "INSERT INTO leagues (id, name, name_normalized, status, timezone, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, ?, ?, 'active', 'America/Vancouver', 1, 1, 1)"
  );
  insertLeague.run(IDS.league, "Score League", "score league");
  insertLeague.run(IDS.otherLeague, "Other Score League", "other score league");
  database.prepare(
    "INSERT INTO seasons (id, league_id, label, nhl_season_key, status, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, ?, '2026-27', '20262027', 'active', 1, 1, 1)"
  ).run(IDS.season, IDS.league);
  const insertTeam = database.prepare(
    "INSERT INTO teams (id, league_id, name, name_normalized, status, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, ?, ?, ?, 'active', 1, 1, 1)"
  );
  insertTeam.run(IDS.home, IDS.league, "Home", "home");
  insertTeam.run(IDS.away, IDS.league, "Away", "away");
  database.prepare(
    "INSERT INTO matchup_weeks (id, league_id, season_id, week_key, sequence, starts_at_ms, baseline_at_ms, " +
      "locks_at_ms, ends_at_ms, rolls_over_at_ms, status, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, ?, ?, 'regular-01', 1, ?, ?, ?, ?, ?, 'live', 1, 1, 2)"
  ).run(IDS.week, IDS.league, IDS.season, NOW_MS - 20 * HOUR_MS, NOW_MS - 19 * HOUR_MS, NOW_MS - 4 * HOUR_MS, NOW_MS + 4 * HOUR_MS, NOW_MS + 5 * HOUR_MS);
  database.prepare(
    "INSERT INTO matchups (id, league_id, season_id, matchup_week_id, home_team_id, away_team_id, " +
      "home_team_name, away_team_name, status, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'Home', 'Away', 'live', 1, 1, 2)"
  ).run(IDS.matchup, IDS.league, IDS.season, IDS.week, IDS.home, IDS.away);
  database.prepare(
    "INSERT INTO players (id, first_name, last_name, full_name, status, created_at_ms, updated_at_ms, version) " +
      "VALUES (?, 'Scoring', 'Player', 'Scoring Player', 'active', 1, 1, 1)"
  ).run(IDS.player);
  database.prepare(
    "INSERT INTO stat_sources (id, provider, status, created_at_ms, updated_at_ms, version) " +
    "VALUES (?, ?, 'active', 1, 1, 1)"
  ).run(IDS.source, provider);
  const insertRefresh = database.prepare(
    "INSERT INTO stat_refreshes (id, stat_source_id, nhl_season_key, source_version, status, started_at_ms, " +
      "completed_at_ms, player_count, error_code, version) VALUES (?, ?, '20262027', ?, ?, ?, ?, ?, ?, 1)"
  );
   insertRefresh.run(IDS.baselineRefresh, IDS.source, "baseline", "succeeded", NOW_MS - 20 * HOUR_MS, NOW_MS - 19 * HOUR_MS, 1, null);
   insertRefresh.run(IDS.liveRefresh, IDS.source, "live", "succeeded", NOW_MS - HOUR_MS - 1, NOW_MS - HOUR_MS, 1, null);
   insertRefresh.run(IDS.failedRefresh, IDS.source, null, "failed", NOW_MS - 1, NOW_MS, null, "provider_failed");
   if (withNewerRootlessSuccessful) {
     insertRefresh.run(
       IDS.rootlessRefresh,
       IDS.source,
       "rootless",
       "succeeded",
       NOW_MS - 1,
       NOW_MS,
       1,
       null
     );
   }
  const insertTotal = database.prepare(
    "INSERT INTO player_stat_totals (id, stat_source_id, refresh_id, nhl_season_key, player_id, games_played, " +
      "goals, assists, nhl_points, fantasy_points_hundredths, source_updated_at_ms, created_at_ms) " +
      "VALUES (?, ?, ?, '20262027', ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertTotal.run(
    IDS.baselineTotal, IDS.source, IDS.baselineRefresh, IDS.player, 10,
    baselineGoals, 1, baselineGoals + 1, baselineGoals * 125 + 100,
    NOW_MS - 19 * HOUR_MS, NOW_MS - 19 * HOUR_MS
  );
   insertTotal.run(
     IDS.liveTotal,
    IDS.source,
    IDS.liveRefresh,
    IDS.player,
    currentGamesPlayed,
    currentTotalGoals,
    currentTotalAssists,
    currentTotalGoals + currentTotalAssists,
    currentTotalGoals * 125 + currentTotalAssists * 100,
     NOW_MS - HOUR_MS,
     NOW_MS - HOUR_MS
   );
   if (withNewerRootlessSuccessful) {
     insertTotal.run(
       IDS.rootlessTotal,
       IDS.source,
       IDS.rootlessRefresh,
       IDS.player,
       currentGamesPlayed,
       currentTotalGoals,
       currentTotalAssists,
       currentTotalGoals + currentTotalAssists,
       currentTotalGoals * 125 + currentTotalAssists * 100,
       NOW_MS,
       NOW_MS
     );
   }
  if (withPlayerGameEvidence) {
    const baseline = createPlayerGameEvidence({
      provider,
      setId: IDS.baselineGameSet,
      refreshId: IDS.baselineRefresh,
      coverageEntryId: IDS.baselineCoverage,
      observationId: IDS.baselineGameObservation,
      sourceVersion: "baseline",
      capturedAtMs: NOW_MS - 19 * HOUR_MS,
      sourceUpdatedAtMs: NOW_MS - 19 * HOUR_MS,
      goals: 0,
      assists: 0,
      providerTeamId: baselineProviderTeamId,
      coverageSha256: baselineCoverageSha256,
      evidenceSha256: baselineEvidenceSha256,
    });
    const current = createPlayerGameEvidence({
      provider,
      setId: IDS.liveGameSet,
      refreshId: IDS.liveRefresh,
      coverageEntryId: IDS.liveCoverage,
      observationId: IDS.liveGameObservation,
      sourceVersion: "live",
      capturedAtMs: NOW_MS - HOUR_MS,
      sourceUpdatedAtMs: currentSourceUpdatedAtMs,
      goals: currentGameGoals,
      assists: currentGameAssists,
      coverageDisposition: currentCoverageDisposition,
      omitCoverage: omitCurrentCoverage,
      providerTeamId: currentProviderTeamId,
      coverageSha256: currentCoverageSha256,
      evidenceSha256: currentEvidenceSha256,
    });
    const insertCoverage = database.prepare(
      "INSERT INTO stat_refresh_player_game_coverage_entries " +
        "(id, stat_source_id, refresh_id, observation_set_id, nhl_season_key, player_id, " +
        "provider_player_id, provider_team_id, disposition, nhl_game_id, " +
        "nhl_game_scheduled_starts_at_ms, created_at_ms, version) " +
        "VALUES (@coverageEntryId, @statSourceId, @refreshId, @setId, '20262027', " +
        "@playerId, @providerPlayerId, @providerTeamId, @disposition, @nhlGameId, " +
        "@nhlGameScheduledStartsAtMs, @capturedAtMs, 1)"
    );
    const insertPlayerGame = database.prepare(
      "INSERT INTO player_game_stat_observations " +
        "(id, stat_source_id, refresh_id, observation_set_id, nhl_season_key, player_id, " +
        "nhl_game_id, nhl_game_scheduled_starts_at_ms, observed_game_state, goals, assists, " +
        "nhl_points, fantasy_points_hundredths, source_updated_at_ms, created_at_ms, version) " +
        "VALUES (@observationId, @statSourceId, @refreshId, @setId, '20262027', " +
        "@playerId, @nhlGameId, @nhlGameScheduledStartsAtMs, @observedGameState, " +
        "@goals, @assists, @nhlPoints, @fantasyPointsHundredths, @sourceUpdatedAtMs, " +
        "@capturedAtMs, 1)"
    );
    const insertPlayerGameSet = database.prepare(
      "INSERT INTO stat_refresh_player_game_sets " +
        "(id, stat_source_id, refresh_id, nhl_season_key, provider, source_version, " +
        "captured_at_ms, required_player_count, coverage_entry_count, " +
        "expected_player_game_count, coverage_schema_version, coverage_sha256, " +
        "observation_count, evidence_schema_version, evidence_sha256, created_at_ms, version) " +
        "VALUES (@setId, @statSourceId, @refreshId, '20262027', @provider, " +
        "@sourceVersion, @capturedAtMs, @requiredPlayerCount, @coverageEntryCount, " +
        "@expectedPlayerGameCount, 1, @coverageSha256, @observationCount, 1, " +
        "@evidenceSha256, @capturedAtMs, 1)"
    );
    const persistEvidence = (evidence, metadata) => {
      for (const row of evidence.coverage) {
        insertCoverage.run({
          ...row,
          ...metadata,
          statSourceId: IDS.source,
        });
      }
      for (const row of evidence.observations) {
        insertPlayerGame.run({
          ...row,
          ...metadata,
          statSourceId: IDS.source,
        });
      }
      insertPlayerGameSet.run({
        ...metadata,
        statSourceId: IDS.source,
        provider,
        requiredPlayerCount: evidence.root.requiredPlayerCount,
        coverageEntryCount: evidence.root.coverageEntryCount,
        expectedPlayerGameCount: evidence.root.expectedPlayerGameCount,
        coverageSha256: evidence.root.coverageSha256,
        observationCount: evidence.root.observationCount,
        evidenceSha256: evidence.root.evidenceSha256,
      });
    };
    database.transaction(() => {
      persistEvidence(baseline, {
        setId: IDS.baselineGameSet,
        refreshId: IDS.baselineRefresh,
        sourceVersion: "baseline",
        capturedAtMs: NOW_MS - 19 * HOUR_MS,
      });
      persistEvidence(current, {
        setId: IDS.liveGameSet,
        refreshId: IDS.liveRefresh,
        sourceVersion: "live",
        capturedAtMs: NOW_MS - HOUR_MS,
      });
    })();
  }
  database.prepare(
    "INSERT INTO stat_snapshots (id, stat_source_id, source_refresh_id, league_id, season_id, matchup_week_id, " +
      "intended_use, completeness_status, freshness_status, captured_at_ms, committed, created_at_ms) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'matchup_baseline', 'complete', 'fresh', ?, 1, ?)"
  ).run(
    IDS.snapshot,
    IDS.source,
    IDS.baselineRefresh,
    IDS.league,
    IDS.season,
    IDS.week,
    withExclusion ? NOW_MS - 4 * HOUR_MS : NOW_MS - 19 * HOUR_MS,
    withExclusion ? NOW_MS - 4 * HOUR_MS : NOW_MS - 19 * HOUR_MS
  );
  database.prepare(
    "INSERT INTO stat_snapshot_players (id, league_id, stat_snapshot_id, player_id, games_played, goals, assists, " +
      "nhl_points, fantasy_points_hundredths, created_at_ms) VALUES (?, ?, ?, ?, 10, ?, 1, ?, ?, ?)"
  ).run(IDS.snapshotPlayer, IDS.league, IDS.snapshot, IDS.player, baselineGoals, baselineGoals + 1, baselineGoals * 125 + 100, NOW_MS - 19 * HOUR_MS);
  database.prepare(
    "INSERT INTO matchup_roster_locks (id, league_id, season_id, matchup_week_id, team_id, lock_type, legal, " +
      "legality_reason_code, locked_at_ms, baseline_snapshot_id, source_freshness_status, created_at_ms, version) " +
      "VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, 'fresh', ?, ?)"
  ).run(
    IDS.homeLock,
    IDS.league,
    IDS.season,
    IDS.week,
    IDS.home,
    withExclusion ? "late" : "normal",
    NOW_MS - 4 * HOUR_MS,
    IDS.snapshot,
    NOW_MS - 4 * HOUR_MS,
    withExclusion ? 2 : 1
  );
  database.prepare(
    "INSERT INTO matchup_roster_players (id, league_id, season_id, matchup_roster_lock_id, player_id, position_group, " +
      "slot_number, baseline_games_played, baseline_goals, baseline_assists, " +
      "baseline_fantasy_points_hundredths, created_at_ms) VALUES (?, ?, ?, ?, ?, 'F', 1, 10, ?, 1, ?, ?)"
  ).run(IDS.homeLockPlayer, IDS.league, IDS.season, IDS.homeLock, IDS.player, baselineGoals, baselineGoals * 125 + 100, NOW_MS - 4 * HOUR_MS);
  if (withExclusion) {
    if (!withPlayerGameEvidence) {
      throw new Error("Late-lock exclusion tests require player-game evidence.");
    }
    const lateSnapshotAtMs = NOW_MS - 4 * HOUR_MS;
    const gameStateEvidence =
      createNhlGameObservationSnapshotEvidence({
        observationSnapshotId: IDS.gameStateSnapshot,
        provider,
        sourceVersion: "games-live",
        observedAtMs: lateSnapshotAtMs,
        freshnessStatus: "fresh",
        games: [{
          nhlGameId: "2026020001",
          nhlGameScheduledStartsAtMs: NOW_MS - 5 * HOUR_MS,
          observedGameState: "final",
        }],
      });
    const sealedGameStateSha256 =
      gameStateSha256 || gameStateEvidence.observationSha256;
    const exclusionEvidence =
      createMatchupLateLockExclusionSetEvidence({
        exclusionSetId: IDS.exclusionSet,
        leagueId: IDS.league,
        seasonId: IDS.season,
        matchupWeekId: IDS.week,
        matchupId: IDS.matchup,
        teamId: IDS.home,
        matchupRosterLockId: IDS.homeLock,
        lateSnapshotAtMs,
        observationSnapshotId: IDS.gameStateSnapshot,
        observationSha256: sealedGameStateSha256,
        exclusions: [{
          exclusionId: IDS.exclusion,
          matchupRosterPlayerId: IDS.homeLockPlayer,
          playerId: IDS.player,
          nhlGameId: "2026020001",
          nhlGameScheduledStartsAtMs: NOW_MS - 5 * HOUR_MS,
          observedGameState: "final",
          baselinePlayerGameStatObservationId:
            IDS.baselineGameObservation,
        }],
      });
    database.transaction(() => {
      database.prepare(
        "INSERT INTO nhl_game_state_observations (id, league_id, season_id, observation_snapshot_id, " +
          "nhl_game_id, nhl_game_scheduled_starts_at_ms, observed_game_state, observed_at_ms, " +
          "created_at_ms, version) VALUES (?, ?, ?, ?, '2026020001', ?, 'final', ?, ?, 1)"
      ).run(
        IDS.gameStateObservation,
        IDS.league,
        IDS.season,
        IDS.gameStateSnapshot,
        NOW_MS - 5 * HOUR_MS,
        lateSnapshotAtMs,
        lateSnapshotAtMs
      );
      database.prepare(
        "INSERT INTO nhl_game_state_observation_snapshots (id, league_id, season_id, matchup_week_id, " +
          "team_id, provider, source_version, observed_at_ms, freshness_status, observation_count, " +
          "evidence_schema_version, observation_sha256, created_at_ms, version) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'games-live', ?, 'fresh', 1, 1, ?, ?, 1)"
      ).run(
        IDS.gameStateSnapshot,
        IDS.league,
        IDS.season,
        IDS.week,
        IDS.home,
        provider,
        lateSnapshotAtMs,
        sealedGameStateSha256,
        lateSnapshotAtMs
      );
      database.prepare(
        "INSERT INTO matchup_roster_game_exclusions (id, league_id, season_id, exclusion_set_id, " +
          "matchup_week_id, matchup_id, team_id, matchup_roster_lock_id, matchup_roster_player_id, " +
          "player_id, observation_snapshot_id, observation_id, baseline_player_game_stat_observation_id, " +
          "nhl_game_id, nhl_game_scheduled_starts_at_ms, observed_game_state, late_snapshot_at_ms, " +
          "created_at_ms, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026020001', ?, " +
          "'final', ?, ?, 1)"
      ).run(
        IDS.exclusion,
        IDS.league,
        IDS.season,
        IDS.exclusionSet,
        IDS.week,
        IDS.matchup,
        IDS.home,
        IDS.homeLock,
        IDS.homeLockPlayer,
        IDS.player,
        IDS.gameStateSnapshot,
        IDS.gameStateObservation,
        IDS.baselineGameObservation,
        NOW_MS - 5 * HOUR_MS,
        lateSnapshotAtMs,
        lateSnapshotAtMs
      );
      database.prepare(
        "INSERT INTO matchup_roster_game_exclusion_sets (id, league_id, season_id, matchup_week_id, " +
          "matchup_id, team_id, matchup_roster_lock_id, matchup_roster_lock_version, baseline_snapshot_id, " +
          "observation_snapshot_id, late_snapshot_at_ms, exclusion_count, evidence_schema_version, " +
          "evidence_sha256, sealed_at_ms, created_at_ms, version) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, 1, 1, ?, ?, ?, 1)"
      ).run(
        IDS.exclusionSet,
        IDS.league,
        IDS.season,
        IDS.week,
        IDS.matchup,
        IDS.home,
        IDS.homeLock,
        IDS.snapshot,
        IDS.gameStateSnapshot,
        lateSnapshotAtMs,
        exclusionSha256 || exclusionEvidence.evidenceSha256,
        lateSnapshotAtMs,
        lateSnapshotAtMs
      );
    })();
  }
  database.prepare(
    "INSERT INTO matchup_roster_locks (id, league_id, season_id, matchup_week_id, team_id, lock_type, legal, " +
      "legality_reason_code, locked_at_ms, baseline_snapshot_id, source_freshness_status, created_at_ms, version) " +
      "VALUES (?, ?, ?, ?, ?, 'normal', 0, 'ACTIVE_FORWARD_SLOTS_INCOMPLETE', ?, NULL, 'unknown', ?, 1)"
  ).run(IDS.awayLock, IDS.league, IDS.season, IDS.week, IDS.away, NOW_MS - 4 * HOUR_MS, NOW_MS - 4 * HOUR_MS);
}

function createRuntime(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hundo-m6-06-"));
  const connection = openDatabase({
    databasePath: path.join(root, "scoring.sqlite3"),
    environment: "test",
  });
  applyMigrations({
    database: connection.database,
    migrations: discoverMigrations({ migrationsDirectory: MIGRATIONS_DIRECTORY }).filter(m => m.id <= (options?.schemaVersion ?? Infinity)),
    applicationBuildId: "m6-06-test",
    now: () => 1,
  });
  seed(connection.database, options);
  const repository = createSqliteMatchupScoringRepository({ database: connection.database });
  const service = createMatchupScoringService({ repository, expandedScoringEnabled: options?.provider === "nhl-completed-games" });
  t.after(() => {
    if (connection.database.open) connection.database.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { database: connection.database, service };
}

function input(nowMs = NOW_MS, provider = "sportsdataio-live") {
  return {
    leagueId: IDS.league,
    seasonId: IDS.season,
    weekId: IDS.week,
    matchupId: IDS.matchup,
    provider,
    nowMs,
  };
}

test("week readiness includes unrostered Sunday games but excludes Monday and older weeks", t => {
  const { database } = createRuntime(t, { provider: "nhl-completed-games" });
  const repository = createSqliteMatchupScoringRepository({ database });
  const scope = input(NOW_MS, "nhl-completed-games"), context = repository.readContext(scope);
  const end = context.matchup.week_ends_at_ms, start = context.matchup.week_starts_at_ms;
  const pendingGames = [
    { nhlGameId: "2026020997", startsAtMs: start - 1 },
    { nhlGameId: "2026020998", startsAtMs: end - 1 },
    { nhlGameId: "2026020999", startsAtMs: end },
  ];
  const service = createMatchupScoringService({ repository: {
    readContext: () => ({ ...context, refresh: { ...context.refresh, metadata_json: JSON.stringify({ nhlGameCollection: { schemaVersion: 1, pendingGames } }) } }),
  } });
  const before = database.serialize(), score = service.readLive(scope);
  assert.equal(score.source.pendingGameCount, 0);
  assert.equal(score.source.pendingWeekGameCount, 1);
  pendingGames.splice(1, 1);
  assert.equal(service.readLive(scope).source.pendingWeekGameCount, 0);
  assert.deepEqual(database.serialize(), before);
});

function persistFinalResult(database, homeScore = 325) {
  database.transaction(() => {
    database.prepare(
      "INSERT INTO stat_snapshots (id, stat_source_id, source_refresh_id, league_id, season_id, " +
        "matchup_week_id, intended_use, completeness_status, freshness_status, captured_at_ms, " +
        "committed, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, 'matchup_final', 'complete', " +
        "'fresh', ?, 1, ?)"
    ).run(
      IDS.finalSnapshot,
      IDS.source,
      IDS.liveRefresh,
      IDS.league,
      IDS.season,
      IDS.week,
      NOW_MS,
      NOW_MS
    );
    database.prepare(
      "INSERT INTO matchup_results (id, league_id, season_id, matchup_id, current_version_id, " +
        "status, finalized_at_ms, created_at_ms, updated_at_ms, version) " +
        "VALUES (?, ?, ?, ?, NULL, 'pending', NULL, ?, ?, 1)"
    ).run(
      IDS.finalResult,
      IDS.league,
      IDS.season,
      IDS.matchup,
      NOW_MS,
      NOW_MS
    );
    database.prepare(
      "INSERT INTO matchup_result_versions (id, league_id, season_id, matchup_result_id, " +
        "version_number, home_team_id, away_team_id, home_score_hundredths, " +
        "away_score_hundredths, outcome, source_snapshot_id, source_type, actor_user_id, " +
        "reason, supersedes_version_id, created_at_ms) " +
        "VALUES (?, ?, ?, ?, 1, ?, ?, ?, 0, 'home_win', ?, 'calculated', NULL, NULL, " +
        "NULL, ?)"
    ).run(
      IDS.finalResultVersion,
      IDS.league,
      IDS.season,
      IDS.finalResult,
      IDS.home,
      IDS.away,
      homeScore,
      IDS.finalSnapshot,
      NOW_MS
    );
    database.prepare(
      "UPDATE matchup_results SET current_version_id = ?, status = 'official', " +
        "finalized_at_ms = ?, updated_at_ms = ? WHERE id = ?"
    ).run(
      IDS.finalResultVersion,
      NOW_MS,
      NOW_MS,
      IDS.finalResult
    );
    database.prepare(
      "UPDATE matchups SET status = 'final', updated_at_ms = ?, version = version + 1 " +
        "WHERE id = ?"
    ).run(NOW_MS, IDS.matchup);
  })();
}

describe("M6-06 live matchup scoring policy", () => {
  test("uses independent baselines and exact goal-plus-assist hundredths", () => {
    const currentTotals = [{
      player_id: IDS.player,
      games_played: 12,
      goals: 2,
      assists: 3,
      fantasy_points_hundredths: 550,
    }];
    const score = (baselineGoals, baselineAssists) => calculateTeamLiveScore({
      lock: { legal: 1, team_id: uuid(50) },
      lockedPlayers: [{
        player_id: IDS.player,
        player_full_name: "Scoring Player",
        position_group: "F",
        slot_number: 1,
        baseline_games_played: 10,
        baseline_goals: baselineGoals,
        baseline_assists: baselineAssists,
        baseline_fantasy_points_hundredths: baselineGoals * 125 + baselineAssists * 100,
      }],
      currentTotals,
    }).scoreHundredths;
    assert.equal(score(1, 1), 325);
    assert.equal(score(2, 2), 100);
    assert.equal(
      calculateTeamLiveScore({ lock: { legal: 0, team_id: uuid(51) }, lockedPlayers: [], currentTotals }).scoreHundredths,
      0
    );
  });

  test("subtracts the exact post-baseline amount of every excluded NHL game", () => {
    const result = calculateTeamLiveScore({
      lock: { legal: 1, team_id: IDS.home },
      lockedPlayers: [{
        player_id: IDS.player,
        player_full_name: "Scoring Player",
        position_group: "F",
        slot_number: 1,
        baseline_games_played: 10,
        baseline_goals: 1,
        baseline_assists: 1,
        baseline_fantasy_points_hundredths: 225,
      }],
      currentTotals: [{
        player_id: IDS.player,
        games_played: 12,
        goals: 3,
        assists: 4,
        fantasy_points_hundredths: 775,
      }],
      excludedPlayerGames: [
        {
          player_id: IDS.player,
          nhl_game_id: "2026020001",
          baseline_goals: 0,
          baseline_assists: 0,
          baseline_fantasy_points_hundredths: 0,
          current_goals: 1,
          current_assists: 1,
          current_fantasy_points_hundredths: 225,
        },
        {
          player_id: IDS.player,
          nhl_game_id: "2026020002",
          baseline_goals: 0,
          baseline_assists: 0,
          baseline_fantasy_points_hundredths: 0,
          current_goals: 0,
          current_assists: 1,
          current_fantasy_points_hundredths: 100,
        },
      ],
    });

    assert.deepEqual(
      {
        goalDelta: result.players[0].goalDelta,
        assistDelta: result.players[0].assistDelta,
        pointDelta: result.players[0].pointDelta,
        scoreHundredths: result.players[0].scoreHundredths,
      },
      {
        goalDelta: 1,
        assistDelta: 1,
        pointDelta: 2,
        scoreHundredths: 225,
      }
    );
  });

  test("fails closed for missing, regressed, or over-subtracted exclusion evidence", () => {
    const baseInput = {
      lock: { legal: 1, team_id: IDS.home },
      lockedPlayers: [{
        player_id: IDS.player,
        player_full_name: "Scoring Player",
        position_group: "F",
        slot_number: 1,
        baseline_games_played: 10,
        baseline_goals: 1,
        baseline_assists: 1,
        baseline_fantasy_points_hundredths: 225,
      }],
      currentTotals: [{
        player_id: IDS.player,
        games_played: 11,
        goals: 2,
        assists: 1,
        fantasy_points_hundredths: 350,
      }],
    };
    assert.throws(
      () => calculateTeamLiveScore({
        ...baseInput,
        excludedPlayerGames: [{
          player_id: IDS.player,
          nhl_game_id: "2026020001",
          baseline_goals: 0,
          baseline_assists: 0,
          baseline_fantasy_points_hundredths: 0,
          current_goals: null,
          current_assists: null,
          current_fantasy_points_hundredths: null,
        }],
      }),
      { code: MATCHUP_SCORING_CODES.evidenceMissing }
    );
    for (const excludedPlayerGames of [
      [{
        player_id: IDS.player,
        nhl_game_id: "2026020001",
        baseline_goals: 1,
        baseline_assists: 0,
        baseline_fantasy_points_hundredths: 125,
        current_goals: 0,
        current_assists: 0,
        current_fantasy_points_hundredths: 0,
      }],
      [{
        player_id: IDS.player,
        nhl_game_id: "2026020001",
        baseline_goals: 0,
        baseline_assists: 0,
        baseline_fantasy_points_hundredths: 0,
        current_goals: 2,
        current_assists: 0,
        current_fantasy_points_hundredths: 250,
      }],
    ]) {
      assert.throws(
        () => calculateTeamLiveScore({
          ...baseInput,
          excludedPlayerGames,
        }),
        { code: MATCHUP_SCORING_CODES.sourceRegressed }
      );
    }
  });

  test("reports stale health and rejects future or regressed totals", () => {
    assert.equal(
      describeLiveSource({ nowMs: NOW_MS, completedAtMs: NOW_MS - LIVE_FRESHNESS_WINDOW_MS - 1 }).freshnessStatus,
      "stale"
    );
    assert.throws(
      () => describeLiveSource({ nowMs: NOW_MS, completedAtMs: NOW_MS + 1 }),
      { code: MATCHUP_SCORING_CODES.sourceFuture }
    );
    assert.throws(
      () => calculateTeamLiveScore({
        lock: { legal: 1, team_id: IDS.home },
        lockedPlayers: [{
          player_id: IDS.player, player_full_name: "Scoring Player",
          position_group: "F", slot_number: 1,
          baseline_games_played: 10, baseline_goals: 2, baseline_assists: 1,
          baseline_fantasy_points_hundredths: 350,
        }],
        currentTotals: [{
          player_id: IDS.player, games_played: 12, goals: 1, assists: 3,
          fantasy_points_hundredths: 425,
        }],
      }),
      { code: MATCHUP_SCORING_CODES.sourceRegressed }
    );
  });

  test("rejects missing legal-player totals while an illegal team remains exactly zero", () => {
    const lockedPlayers = [{
      player_id: IDS.player,
      player_full_name: "Scoring Player",
      position_group: "F",
      slot_number: 1,
      baseline_games_played: 0,
      baseline_goals: 0,
      baseline_assists: 0,
      baseline_fantasy_points_hundredths: 0,
    }];
    assert.throws(
      () => calculateTeamLiveScore({
        lock: { legal: 1, team_id: IDS.home },
        lockedPlayers,
        currentTotals: [],
      }),
      { code: MATCHUP_SCORING_CODES.evidenceMissing }
    );
    assert.deepEqual(
      calculateTeamLiveScore({
        lock: { legal: 0, team_id: IDS.away },
        lockedPlayers,
        currentTotals: [],
      }),
      {
        teamId: IDS.away,
        legal: false,
        scoreHundredths: 0,
        players: [],
      }
    );
  });
});

describe("M6-06 SELECT-only live scoring", () => {
  test("uses the last successful refresh, scores illegal zero, and performs no writes", (t) => {
    const { database, service } = createRuntime(t);
    const priorRefreshId = uuid(8_001);
    database.prepare(`
      INSERT INTO stat_refreshes (
        id, stat_source_id, nhl_season_key, source_version, status,
        started_at_ms, completed_at_ms, player_count, error_code, version
      ) VALUES (?, ?, '20252026', 'prior-season-decoy', 'succeeded',
        ?, ?, 1, NULL, 1)
    `).run(
      priorRefreshId,
      IDS.source,
      NOW_MS + 1_000,
      NOW_MS + 1_001
    );
    database.prepare(`
      INSERT INTO player_stat_totals (
        id, stat_source_id, refresh_id, nhl_season_key, player_id,
        games_played, goals, assists, nhl_points,
        fantasy_points_hundredths, source_updated_at_ms, created_at_ms
      ) VALUES (?, ?, ?, '20252026', ?, 82, 50, 50, 100,
        99999, ?, ?)
    `).run(
      uuid(8_002),
      IDS.source,
      priorRefreshId,
      IDS.player,
      NOW_MS + 1_002,
      NOW_MS + 1_002
    );
    const changesBefore = database.prepare("SELECT total_changes() AS count").get().count;
    const result = service.readLive(input());
    const changesAfter = database.prepare("SELECT total_changes() AS count").get().count;
    assert.equal(result.source.refreshId, IDS.liveRefresh);
    assert.equal(result.source.freshnessStatus, "fresh");
    assert.equal(result.home.scoreHundredths, 325);
    assert.equal(result.home.players[0].goalDelta, 1);
    assert.equal(result.home.players[0].assistDelta, 2);
    assert.equal(result.home.players[0].pointDelta, 3);
    assert.equal(result.home.players[0].fullName, "Scoring Player");
    assert.equal(result.home.players[0].dataStatus, "available");
    assert.equal(result.away.scoreHundredths, 0);
    assert.equal(changesAfter, changesBefore);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM league_activity").get().count, 0);
  });

  test("does not fall back when the newest successful live refresh is missing its sealed root", (t) => {
    const { database, service } = createRuntime(t, {
      withNewerRootlessSuccessful: true,
    });
    const changesBefore = database.prepare(
      "SELECT total_changes() AS count"
    ).get().count;
    assert.throws(
      () => service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES
            .playerGameStatisticsMissing,
      }
    );
    const changesAfter = database.prepare(
      "SELECT total_changes() AS count"
    ).get().count;
    assert.equal(changesAfter, changesBefore);
  });

  test("keeps latest live refresh selection active and provider-allowlisted", (t) => {
    const disallowed = createRuntime(t);
    assert.throws(
      () => disallowed.service.readLive({
        ...input(),
        providers: ["other-live"],
      }),
      { code: MATCHUP_SCORING_SERVICE_CODES.statisticsMissing }
    );

    const disabled = createRuntime(t);
    disabled.database.prepare(
      "UPDATE stat_sources SET status = 'disabled', updated_at_ms = ?, version = version + 1 " +
        "WHERE id = ?"
    ).run(NOW_MS, IDS.source);
    assert.throws(
      () => disabled.service.readLive(input()),
      { code: MATCHUP_SCORING_SERVICE_CODES.statisticsMissing }
    );
  });

  test("scores a sealed explicit-zero refresh without exclusions", (t) => {
    const { service } = createRuntime(t, {
      currentGameGoals: 0,
      currentGameAssists: 0,
      currentGamesPlayed: 10,
      currentTotalGoals: 1,
      currentTotalAssists: 1,
    });
    const result = service.readLive(input());
    assert.equal(result.home.scoreHundredths, 0);
    assert.equal(result.home.players[0].scoreHundredths, 0);
    assert.equal(result.home.players[0].dataStatus, "available");
    assert.equal(result.away.scoreHundredths, 0);

    const terminalCoverage = createRuntime(t, {
      currentCoverageDisposition: "no_due_game",
    }).service.readLive(input());
    assert.equal(terminalCoverage.home.scoreHundredths, 325);
    assert.equal(terminalCoverage.home.players[0].dataStatus, "available");
  });

  test("blocks scoring when a legally locked player lacks current totals", (t) => {
    const { database, service } = createRuntime(t);
    database.prepare(
      "DELETE FROM player_stat_totals WHERE id = ?"
    ).run(IDS.liveTotal);
    assert.throws(
      () => service.readLive(input()),
      { code: MATCHUP_SCORING_CODES.evidenceMissing }
    );
  });

  test("reconstructs a final breakdown from its exact persisted refresh without writes", (t) => {
    const { database, service } = createRuntime(t);
    persistFinalResult(database);
    const changesBefore = database.prepare("SELECT total_changes() AS count").get().count;
    const result = service.readAtRefresh({
      ...input(),
      refreshId: IDS.liveRefresh,
    });
    const changedAllowlist = service.readAtRefresh({
      ...input(),
      provider: undefined,
      providers: ["other-live"],
      refreshId: IDS.liveRefresh,
    });
    const changesAfter = database.prepare("SELECT total_changes() AS count").get().count;
    assert.equal(result.source.refreshId, IDS.liveRefresh);
    assert.equal(result.home.players[0].fullName, "Scoring Player");
    assert.equal(result.home.players[0].pointDelta, 3);
    assert.deepEqual(changedAllowlist, result);
    assert.equal(changesAfter, changesBefore);

    database.prepare(
      "UPDATE stat_sources SET status = 'disabled', updated_at_ms = ?, version = version + 1 " +
        "WHERE id = ?"
    ).run(NOW_MS, IDS.source);
    const disabledChangesBefore = database.prepare(
      "SELECT total_changes() AS count"
    ).get().count;
    const disabledSource = service.readAtRefresh({
      ...input(),
      providers: ["other-live"],
      refreshId: IDS.liveRefresh,
    });
    assert.deepEqual(disabledSource, result);
    assert.throws(
      () => service.readAtRefresh({
        ...input(),
        providers: ["other-live"],
        refreshId: IDS.baselineRefresh,
      }),
      { code: MATCHUP_SCORING_SERVICE_CODES.statisticsMissing }
    );
    const disabledChangesAfter = database.prepare(
      "SELECT total_changes() AS count"
    ).get().count;
    assert.equal(disabledChangesAfter, disabledChangesBefore);
  });

  test("subtracts immutable late-lock exclusions using the selected refresh's exact player-game row", (t) => {
    const { database, service } = createRuntime(t, { withExclusion: true });
    const changesBefore = database.prepare("SELECT total_changes() AS count").get().count;
    const result = service.readLive(input());
    const changesAfter = database.prepare("SELECT total_changes() AS count").get().count;

    assert.equal(result.home.scoreHundredths, 100);
    assert.equal(result.home.players[0].goalDelta, 0);
    assert.equal(result.home.players[0].assistDelta, 1);
    assert.equal(result.home.players[0].pointDelta, 1);
    assert.equal(changesAfter, changesBefore);
  });

  test("requires current expected-game coverage for every excluded pair", (t) => {
    for (const options of [
      {
        withExclusion: true,
        currentCoverageDisposition: "no_due_game",
      },
      {
        withExclusion: true,
        omitCurrentCoverage: true,
      },
    ]) {
      const { service } = createRuntime(t, options);
      assert.throws(
        () => service.readLive(input()),
        {
          code:
            MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
        }
      );
    }
  });

  test("rejects regressed or incompatible excluded-pair source evidence", (t) => {
    const { service } = createRuntime(t, {
      withExclusion: true,
      currentSourceUpdatedAtMs: NOW_MS - 19 * HOUR_MS - 1,
    });
    assert.throws(
      () => service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );

    const incompatible = createRuntime(t, { withExclusion: true });
    incompatible.database.exec(
      "DROP TRIGGER stat_refresh_player_game_sets_immutable_update"
    );
    incompatible.database.prepare(
      "UPDATE stat_refresh_player_game_sets SET provider = 'other-live' WHERE id = ?"
    ).run(IDS.baselineGameSet);
    assert.throws(
      () => incompatible.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );

    const wrongHistoricalTeam = createRuntime(t, {
      withExclusion: true,
      currentProviderTeamId: "team-2",
    });
    assert.throws(
      () => wrongHistoricalTeam.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );
  });

  test("recomputes player-game digests and sealed counts", (t) => {
    for (const options of [
      { currentCoverageSha256: "a".repeat(64) },
      { currentEvidenceSha256: "b".repeat(64) },
      {
        withExclusion: true,
        baselineCoverageSha256: "c".repeat(64),
      },
      {
        withExclusion: true,
        baselineEvidenceSha256: "d".repeat(64),
      },
    ]) {
      const { service } = createRuntime(t, options);
      assert.throws(
        () => service.readLive(input()),
        {
          code:
            MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
        }
      );
    }

    const counted = createRuntime(t);
    counted.database.exec(
      "DROP TRIGGER stat_refresh_player_game_sets_immutable_update"
    );
    counted.database.prepare(
      "UPDATE stat_refresh_player_game_sets SET coverage_entry_count = 2 WHERE id = ?"
    ).run(IDS.liveGameSet);
    assert.throws(
      () => counted.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );
  });

  test("fails closed for missing, extra, and wrong-pair sealed children", (t) => {
    const missing = createRuntime(t);
    missing.database.exec(
      "DROP TRIGGER stat_refresh_player_game_coverage_immutable_delete"
    );
    missing.database.prepare(
      "DELETE FROM stat_refresh_player_game_coverage_entries WHERE id = ?"
    ).run(IDS.liveCoverage);
    assert.throws(
      () => missing.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );

    const extra = createRuntime(t);
    extra.database.exec(
      "DROP TRIGGER stat_refresh_player_game_coverage_stage_before_set"
    );
    extra.database.prepare(
      "INSERT INTO stat_refresh_player_game_coverage_entries " +
        "(id, stat_source_id, refresh_id, observation_set_id, nhl_season_key, " +
        "player_id, provider_player_id, provider_team_id, disposition, " +
        "nhl_game_id, nhl_game_scheduled_starts_at_ms, created_at_ms, version) " +
        "VALUES (?, ?, ?, ?, '20262027', ?, '8', 'team-1', 'no_due_game', " +
        "NULL, NULL, ?, 1)"
    ).run(
      IDS.extraCoverage,
      IDS.source,
      IDS.liveRefresh,
      IDS.liveGameSet,
      IDS.player,
      NOW_MS - HOUR_MS
    );
    assert.throws(
      () => extra.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );

    const wrongPair = createRuntime(t);
    wrongPair.database.exec(
      "DROP TRIGGER player_game_stat_observations_immutable_update"
    );
    wrongPair.database.prepare(
      "UPDATE player_game_stat_observations " +
        "SET nhl_game_scheduled_starts_at_ms = nhl_game_scheduled_starts_at_ms + 1 " +
        "WHERE id = ?"
    ).run(IDS.liveGameObservation);
    assert.throws(
      () => wrongPair.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );

    const baselineTampered = createRuntime(t, {
      withExclusion: true,
    });
    baselineTampered.database.exec(
      "DROP TRIGGER player_game_stat_observations_immutable_update"
    );
    baselineTampered.database.prepare(
      "UPDATE player_game_stat_observations " +
        "SET source_updated_at_ms = source_updated_at_ms - 1 " +
        "WHERE id = ?"
    ).run(IDS.baselineGameObservation);
    assert.throws(
      () => baselineTampered.service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
      }
    );
  });

  test("fails closed when an explicitly selected refresh loses its sealed root", (t) => {
    const { database, service } = createRuntime(t);
    persistFinalResult(database);
    database.exec(
      "DROP TRIGGER stat_refresh_player_game_coverage_immutable_delete; " +
        "DROP TRIGGER player_game_stat_observations_immutable_delete; " +
        "DROP TRIGGER stat_refresh_player_game_sets_immutable_delete"
    );
    database.prepare(
      "DELETE FROM stat_refresh_player_game_coverage_entries WHERE observation_set_id = ?"
    ).run(IDS.liveGameSet);
    database.prepare(
      "DELETE FROM player_game_stat_observations WHERE observation_set_id = ?"
    ).run(IDS.liveGameSet);
    database.prepare(
      "DELETE FROM stat_refresh_player_game_sets WHERE id = ?"
    ).run(IDS.liveGameSet);
    assert.throws(
      () => service.readAtRefresh({
        ...input(),
        refreshId: IDS.liveRefresh,
      }),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES
            .playerGameStatisticsMissing,
      }
    );
  });

  test("verifies game-state and exclusion roots before subtraction", (t) => {
    for (const options of [
      { withExclusion: true, gameStateSha256: "c".repeat(64) },
      { withExclusion: true, exclusionSha256: "d".repeat(64) },
    ]) {
      const { service } = createRuntime(t, options);
      assert.throws(
        () => service.readLive(input()),
        {
          code:
            MATCHUP_SCORING_SERVICE_CODES.playerGameStatisticsMissing,
        }
      );
    }
  });

  test("does not score a totals-only refresh without its sealed player-game evidence root", (t) => {
    const { service } = createRuntime(t, { withPlayerGameEvidence: false });
    assert.throws(
      () => service.readLive(input()),
      {
        code:
          MATCHUP_SCORING_SERVICE_CODES
            .playerGameStatisticsMissing,
      }
    );
  });

  test("keeps stale last-valid data readable and fails scope or regression closed", (t) => {
    const stale = createRuntime(t);
    assert.equal(
      stale.service.readLive(input(NOW_MS + LIVE_FRESHNESS_WINDOW_MS + 1)).source.freshnessStatus,
      "stale"
    );
    assert.throws(
      () => stale.service.readLive({ ...input(), leagueId: IDS.otherLeague }),
      { code: MATCHUP_SCORING_SERVICE_CODES.contextMissing }
    );
    const regressed = createRuntime(t, { baselineGoals: 3 });
    assert.throws(() => regressed.service.readLive(input()), {
      code: MATCHUP_SCORING_CODES.sourceRegressed,
    });
  });
});

test('game progress uses canonical accepted scoring, original final refresh and scoped read-only repositories', async t => {
  const { createMatchupGameProgressService } = require('../../src/application/services/matchups/createMatchupGameProgressService');
  const { createSqliteMatchupReadRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteMatchupReadRepository');
  const { database } = createRuntime(t, { provider: 'nhl-completed-games', currentGameGoals: 0, currentGameAssists: 0 });
  database.prepare("INSERT INTO player_external_ids (id, player_id, provider, external_value, created_at_ms) VALUES (?, ?, 'nhl-catalog', '8', 1)").run(uuid(100), IDS.player);
  database.prepare("INSERT INTO player_source_state (id,player_id,provider,source_position,normalized_position,nhl_team_abbreviation,active,source_version,effective_at_ms,created_at_ms) VALUES (?,?,'nhl','C','F','VAN',1,'test',1,1)").run(uuid(101), IDS.player);
  const stats = emptyScoringStats(); // A real appearance with zero fantasy points still counts.
  persistExpandedStatistics(database, { refreshId: IDS.liveRefresh, nhlSeasonKey: '20262027', playerIdentityProvider: 'nhl-catalog',
    rows: [{ externalPlayerId: '8', gamesPlayed: 12, goals: 2, assists: 3 }],
    playerGameRows: [{ externalPlayerId: '8', nhlGameId: '2026020001', observedGameState: 'final', goals: 0, assists: 0 }],
    expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION, totalsRows: [{ playerId: '8', scoringStats: { ...stats, evenStrengthGoals: 2, primaryAssists: 3 } }],
      playerGameRows: [{ playerId: '8', nhlGameId: '2026020001', gamesPlayed: 1, scoringStats: stats }] } });
  let scheduleReads = 0, scheduleFails = false;
  const dependencies = {
    leagueAuthorization: { requireActiveMembership() {} },
    readRepository: createSqliteMatchupReadRepository({ database }),
    scoringRepository: createSqliteMatchupScoringRepository({ database }),
    scheduleRepository: { readWeek: () => ({ timezone: 'America/Vancouver' }) },
    statisticsProviders: ['nhl-completed-games'], expandedScoringEnabled: true, clock: { nowMs: () => NOW_MS },
    scheduleAdapter: { async readSchedule(range) {
      scheduleReads++;
      assert.deepEqual(range, { startsAtMs: NOW_MS - 20 * HOUR_MS, endsAtMs: NOW_MS + 4 * HOUR_MS, nhlSeasonKey: '20262027' });
      if (scheduleFails) throw Object.assign(new Error('offline'), { code: 'NHL_SCHEDULE_UNAVAILABLE' });
      return { games: [
        { id: '2026020001', homeTeam: 'VAN', homeTeamId: 'team-1', awayTeam: 'SEA', awayTeamId: 'team-2', startsAtMs: NOW_MS - 5 * HOUR_MS, status: 'final' },
        { id: '2026020002', homeTeam: 'VAN', homeTeamId: 'team-1', awayTeam: 'SEA', awayTeamId: 'team-2', startsAtMs: NOW_MS + HOUR_MS, status: 'scheduled' },
      ] };
    } },
  };
  const progress = createMatchupGameProgressService(dependencies), scope = input(NOW_MS, 'nhl-completed-games');
  const before = database.serialize();
  const live = await progress.read(scope);
  const { details, ...liveCounts } = live.home;
  assert.deepEqual(liveCounts, { teamId: IDS.home, status: 'available', tallied: 1, remaining: 1, total: 2 });
  assert.equal(details.timeZone, 'America/Vancouver');
  assert.equal(details.asOfMs, NOW_MS);
  assert.deepEqual(details.games.map(game => game.status), ['collected', 'scheduled']);
  assert.ok(details.games.every(game => game.playerId === IDS.player && game.opponent === 'SEA'));
  assert.equal(live.sourceRefreshId, IDS.liveRefresh);
  assert.equal(live.day.timeZone, 'America/Vancouver');
  assert.equal(live.day.home.status, 'available');
  assert.equal(live.day.home.scoreHundredths, 0);
  assert.deepEqual(live.day.home.players.map(player => player.playerId), [IDS.player]);
  assert.equal(live.day.away.status, 'not_scoring');
  assert.deepEqual(live.day.away.players, []);
  assert.deepEqual(live.days.map(day => day.date), ['1970-01-08', '1970-01-09']);
  assert.ok(live.days.every(day => day.asOfMs === NOW_MS && day.timeZone === 'America/Vancouver'));
  assert.deepEqual(live.days.find(day => day.date === live.day.date), live.day);
  assert.equal(live.days[0].home.players[0].gamesPlayedDelta, 1);
  assert.equal(live.days[1].home.players[0].gamesPlayedDelta, 0);
  assert.equal(scheduleReads, 1);
  scheduleFails = true;
  const unavailable = await progress.read(scope);
  assert.deepEqual(unavailable.home, { teamId: IDS.home, status: 'schedule_unavailable', tallied: 1, remaining: null, total: null });
  assert.equal(unavailable.day.home.status, 'unavailable');
  assert.equal(unavailable.day.home.scoreHundredths, null);
  assert.ok(unavailable.days.every(day => day.home.status === 'unavailable' && day.home.scoreHundredths === null));
  await assert.rejects(progress.read({ ...scope, leagueId: IDS.otherLeague }), { code: 'MATCHUP_INTEGRATION_MATCHUP_MISSING' });
  await assert.rejects(progress.read({ ...scope, weekId: uuid(9000) }), { code: 'MATCHUP_INTEGRATION_MATCHUP_MISSING' });
  assert.deepEqual(database.serialize(), before);
  persistFinalResult(database, 0);
  const finalBefore = database.serialize(), readsBefore = scheduleReads;
  const final = await progress.read(scope);
  assert.deepEqual(final.home, { teamId: IDS.home, status: 'complete', tallied: 1, remaining: 0, total: 1 });
  assert.equal(final.sourceRefreshId, IDS.liveRefresh);
  assert.equal(scheduleReads, readsBefore + 1);
  assert.deepEqual(database.serialize(), finalBefore);
  // Canonical sealed-evidence failures cannot leak plausible but unverified counts.
  const bad = createMatchupGameProgressService({ ...dependencies, scoringRepository: { readContext() { const c = dependencies.scoringRepository.readContext({ ...scope, refreshId: IDS.liveRefresh }); return { ...c, playerGameSet: null }; } } });
  assert.equal((await bad.read(scope)).home.status, 'scoring_unavailable');
});

for (const provider of ['sportsdataio-live', 'nhl-completed-games']) test(`${provider} displays current NHL team on live and final rows without writing or changing scores`, t => {
  const { database, service } = createRuntime(t, { provider });
  if (provider === 'nhl-completed-games') {
    database.prepare("INSERT INTO player_external_ids (id, player_id, provider, external_value, created_at_ms) VALUES (?, ?, 'nhl-catalog', '8', 1)").run(uuid(100), IDS.player);
    const stats = { ...emptyScoringStats(), evenStrengthGoals: 1, primaryAssists: 1 };
    persistExpandedStatistics(database, { refreshId: IDS.liveRefresh, nhlSeasonKey: '20262027', playerIdentityProvider: 'nhl-catalog',
      rows: [{ externalPlayerId: '8', gamesPlayed: 12, goals: 2, assists: 3 }],
      playerGameRows: [{ externalPlayerId: '8', nhlGameId: '2026020001', observedGameState: 'final', goals: 1, assists: 1 }],
      expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION,
        totalsRows: [{ playerId: '8', scoringStats: { ...stats, evenStrengthGoals: 2, primaryAssists: 3 } }],
        playerGameRows: [{ playerId: '8', nhlGameId: '2026020001', gamesPlayed: 1, scoringStats: stats }] } });
  }
  const scope = input(NOW_MS, provider);
  const original = service.readLive(scope);
  assert.equal(original.home.players[0].nhlTeamAbbreviation, null);
  const insert = database.prepare(`INSERT INTO player_source_state
    (id, player_id, provider, source_position, normalized_position, nhl_team_abbreviation,
     active, source_version, effective_at_ms, ended_at_ms, created_at_ms)
    VALUES (?, ?, 'nhl', 'C', 'F', ?, 1, 'test', ?, ?, ?)`);
  insert.run(uuid(9801), IDS.player, 'ARI', 1, 2, 1);
  insert.run(uuid(9800), IDS.player, 'UTA', 2, null, 2);
  const before = database.prepare('SELECT total_changes() AS count').get().count;
  const live = service.readLive(scope);
  assert.equal(live.home.players[0].nhlTeamAbbreviation, 'UTA');
  assert.equal(live.home.scoreHundredths, original.home.scoreHundredths);
  assert.equal(live.home.players.length, original.home.players.length);
  assert.equal(database.prepare('SELECT total_changes() AS count').get().count, before);
  persistFinalResult(database, live.home.scoreHundredths);
  const finalBefore = database.prepare('SELECT total_changes() AS count').get().count;
  const final = service.readAtRefresh({ ...scope, refreshId: IDS.liveRefresh });
  assert.equal(final.home.players[0].nhlTeamAbbreviation, 'UTA');
  assert.equal(final.home.scoreHundredths, live.home.scoreHundredths);
  assert.equal(database.prepare('SELECT total_changes() AS count').get().count, finalBefore);
});
