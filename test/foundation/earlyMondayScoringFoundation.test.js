const { createCivilDateTimeFormat } = require('../../src/domain/time/vancouverTime');
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const { migrateDatabase } = require("../../src/infrastructure/database/migrate");
const { createSqliteSharedStatisticsRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteSharedStatisticsRepository");
const { createSqliteMatchupLockRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteMatchupLockRepository");
const { createSqliteMatchupScoringRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteMatchupScoringRepository");
const { createMatchupLockService } = require("../../src/application/services/matchups/createMatchupLockService");
const { createMatchupLegalityService } = require("../../src/application/services/matchups/createMatchupLegalityService");
const { createMatchupScoringService, MATCHUP_SCORING_SERVICE_CODES } = require("../../src/application/services/matchups/createMatchupScoringService");
const { createMatchupLiveDisplayService } = require("../../src/application/services/matchups/createMatchupLiveDisplayService");
const { CATEGORY_KEYS, EXPANDED_SCORING_VERSION, emptyScoringStats } = require("../../src/domain/statistics/expandedScoringPolicy");
const { addLocalDays, firstEligibleMonday } = require("../../src/domain/matchups/matchupSchedulePolicy");

const HOUR = 3_600_000;
const PROVIDER = "nhl-completed-games";
const ZONE = "America/Vancouver";
const uuid = n => `41000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// Every scoring category is nonzero, including the negative categories. The
// Independent expected totals are 1,500 defence / 1,470 forward hundredths.
const ALL_CATEGORIES = Object.freeze(Object.fromEntries(CATEGORY_KEYS.map(key => [key, 1])));
const POINTS = Object.freeze({ D: 1500, F: 1470 });

function localHour(timestamp, timeZone = ZONE) {
  return createCivilDateTimeFormat("en-CA", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(timestamp);
}

function fixture(t, date, { illegal = false, timeZone = ZONE, position = "D" } = {}) {
  // Respect the runtime's named-zone rules. Vancouver's future UTC offset can
  // differ across tzdb versions; this fixture never rewrites a saved schedule.
  const start = firstEligibleMonday(Date.parse(`${date}T12:00:00Z`), timeZone);
  const end = addLocalDays(start, 7, timeZone);
  const lockAt = start + 16 * HOUR;
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  t.after(() => db.close());
  migrateDatabase({ database: db, migrationsDirectory: path.resolve(__dirname, "../../database/migrations"),
    applicationBuildId: "early-monday-regression", now: () => start - HOUR });
  db.prepare("INSERT INTO leagues(id,name,name_normalized,status,timezone,created_at_ms,updated_at_ms) VALUES(?,'Monday','monday','active',?,1,1)").run(uuid(1), timeZone);
  db.prepare("INSERT INTO seasons(id,league_id,label,nhl_season_key,status,created_at_ms,updated_at_ms) VALUES(?,?,'2026-27','20262027','active',1,1)").run(uuid(2), uuid(1));
  db.prepare("UPDATE leagues SET current_season_id=? WHERE id=?").run(uuid(2), uuid(1));
  db.prepare(`INSERT INTO league_settings(league_id,salary_cap_cents,maximum_teams,scoring_rule_version,standings_rule_version,created_at_ms,updated_at_ms)
    VALUES(?,10000,12,1,1,1,1)`).run(uuid(1));
  for (const [id, name] of [[3, "Home"], [4, "Away"]]) {
    db.prepare("INSERT INTO teams(id,league_id,name,name_normalized,status,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'active',1,1)").run(uuid(id), uuid(1), name, name.toLowerCase());
  }
  db.prepare(`INSERT INTO matchup_weeks(id,league_id,season_id,week_key,sequence,starts_at_ms,baseline_at_ms,locks_at_ms,ends_at_ms,rolls_over_at_ms,status,created_at_ms,updated_at_ms)
    VALUES(?,?,?,'regular-01',1,?,?,?,?,?,'live',1,1)`).run(uuid(5), uuid(1), uuid(2), start, start + HOUR, lockAt, end, end);
  db.prepare(`INSERT INTO matchups(id,league_id,season_id,matchup_week_id,home_team_id,away_team_id,home_team_name,away_team_name,status,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,?,?,'Home','Away','live',1,1)`).run(uuid(6), uuid(1), uuid(2), uuid(5), uuid(3), uuid(4));
  db.prepare("INSERT INTO stat_sources(id,provider,status,created_at_ms,updated_at_ms) VALUES(?,?,'active',1,1)").run(uuid(7), PROVIDER);
  const players = Array.from({ length: illegal ? 8 : 3 }, (_, i) => ({
    id: uuid(100 + i), providerId: String(8478100 + i), ownershipId: uuid(200 + i),
    team: i === 2 ? uuid(4) : uuid(3),
  }));
  for (const [i, player] of players.entries()) {
    db.prepare("INSERT INTO players(id,first_name,last_name,full_name,birth_date,status,created_at_ms,updated_at_ms) VALUES(?,'Monday',?,?,'2000-01-01','active',1,1)").run(player.id, String(i), `Monday ${i}`);
    db.prepare("INSERT INTO player_external_ids(id,player_id,provider,external_value,created_at_ms) VALUES(?,?,'nhl',?,1)").run(uuid(300 + i), player.id, player.providerId);
    const category = illegal || i !== 1 ? "Active" : "Bench";
    db.prepare(`INSERT INTO player_ownerships(id,league_id,season_id,player_id,team_id,ownership_kind,roster_category,position_group,slot_number,acquired_transaction_type,created_at_ms,updated_at_ms)
      VALUES(?,?,?,?,?,'Rostered',?,?,NULL,'test_fixture',1,1)`).run(player.ownershipId, uuid(1), uuid(2), player.id, player.team, category, position);
    db.prepare(`INSERT INTO contracts(id,league_id,player_id,current_team_id,contract_type,original_total_value_cents,
      original_term_years,aav_cents,start_season_id,status,acquisition_source_type,created_at_ms,updated_at_ms)
      VALUES(?,?,?,?,'normal',100,1,100,?,'active','test_fixture',1,1)`).run(uuid(500 + i), uuid(1), player.id, player.team, uuid(2));
  }
  const games = [
    { id: "2026020001", startsAtMs: start - 2 * HOUR, finalAtMs: start - HOUR },
    { id: "2026020002", startsAtMs: start + 11 * HOUR, finalAtMs: start + 14 * HOUR },
    { id: "2026020003", startsAtMs: start + 12 * HOUR, finalAtMs: start + 18 * HOUR },
    { id: "2026020004", startsAtMs: start + 20 * HOUR, finalAtMs: start + 23 * HOUR },
    { id: "2026020005", startsAtMs: end + 11 * HOUR, finalAtMs: end + 14 * HOUR },
  ];
  let now = start;
  let nextId = 1000;
  const statsRepository = createSqliteSharedStatisticsRepository({ database: db, compact: true });
  const lockRepository = createSqliteMatchupLockRepository({ database: db, enforceCapLegality: true });
  const normalLockService = createMatchupLockService({ repository: lockRepository, createId: () => uuid(nextId++) });
  const state = game => now >= game.finalAtMs ? "final" : now >= game.startsAtMs ? "in_progress" : "scheduled";
  const legality = createMatchupLegalityService({ repository: lockRepository, normalLockService,
    createId: () => uuid(nextId++), nowMs: () => now,
    gameStateProvider: { async fetchGameStates({ games: requested }) {
      return { provider: PROVIDER, sourceVersion: `test-game-state-${now}`, observedAtMs: now,
        games: requested.map(game => ({ ...game, observedGameState: state(games.find(row => row.id === game.nhlGameId)) })) };
    } } });
  const scoringRepository = createSqliteMatchupScoringRepository({ database: db });
  const scoring = createMatchupScoringService({ repository: scoringRepository, expandedScoringEnabled: true });
  const scope = () => ({ leagueId: uuid(1), seasonId: uuid(2), weekId: uuid(5), matchupId: uuid(6), provider: PROVIDER, nowMs: now });
  const lock = (team = 3) => legality.lockAtBoundary({ ...scope(), teamId: uuid(team), lockId: uuid(400 + team) });

  async function capture(at) {
    now = at;
    const refreshId = uuid(nextId++);
    const requirements = statsRepository.readPlayerGameCoverageRequirements({ nhlSeasonKey: "20262027", playerIdentityProvider: "nhl" });
    const requiredIds = new Set(requirements.requiredPlayers.map(player => player.playerId));
    const playerGameRows = [], playerGameCoverage = [], expandedGames = [], totalsRows = [], rows = [];
    for (const [i, player] of players.entries()) {
      let played = 0;
      for (const game of games) {
        const final = state(game) === "final";
        // Only the two home players have nonzero scoring events. Their roster
        // selection, not collection timing, decides which one earns them.
        const scores = i < 2 && final;
        if (final) played++;
        if (!requiredIds.has(player.id)) continue;
        playerGameRows.push({ externalPlayerId: player.providerId, nhlGameId: game.id,
          nhlGameScheduledStartsAtMs: game.startsAtMs, observedGameState: state(game),
          goals: scores ? 3 : 0, assists: scores ? 2 : 0, nhlPoints: scores ? 5 : 0,
          fantasyPointsHundredths: scores ? 575 : 0, sourceUpdatedAtMs: now });
        playerGameCoverage.push({ playerId: player.id, providerPlayerId: player.providerId, providerTeamId: "22",
          disposition: "expected_game", nhlGameId: game.id, nhlGameScheduledStartsAtMs: game.startsAtMs, observedGameState: state(game) });
        expandedGames.push({ playerId: player.providerId, nhlGameId: game.id, gamesPlayed: final ? 1 : 0,
          scoringStats: scores ? { ...ALL_CATEGORIES } : emptyScoringStats() });
      }
      const count = i < 2 ? played : 0;
      rows.push({ externalPlayerId: player.providerId, gamesPlayed: played, goals: 3 * count, assists: 2 * count,
        nhlPoints: 5 * count, fantasyPointsHundredths: 575 * count, sourceUpdatedAtMs: now });
      totalsRows.push({ playerId: player.providerId, scoringStats: Object.fromEntries(CATEGORY_KEYS.map(key => [key, count])) });
    }
    const command = { refreshId, statSourceId: uuid(7), provider: PROVIDER, playerIdentityProvider: "nhl",
      nhlSeasonKey: "20262027", sourceVersion: `early-monday-${refreshId}`, completedAtMs: now,
      rows, playerGameRows, playerGameCoverage, ...requirements,
      nhlGameCollection: { schemaVersion: 1, pendingGames: games.filter(game => state(game) === "in_progress").map(game => ({ nhlGameId: game.id, startsAtMs: game.startsAtMs })) },
      expandedScoring: { scoringRuleVersion: EXPANDED_SCORING_VERSION, totalsRows, playerGameRows: expandedGames } };
    statsRepository.startRefresh({ id: refreshId, statSourceId: uuid(7), nhlSeasonKey: "20262027", startedAtMs: now });
    const unchangedInput = JSON.stringify(command);
    statsRepository.completeLiveRefresh(command, await statsRepository.prepareLiveRefresh(command));
    assert.equal(JSON.stringify(command), unchangedInput, "publication preserves its supplied capture");
  }

  function move(index, category) {
    db.prepare("UPDATE player_ownerships SET roster_category=?,slot_number=NULL,updated_at_ms=?,version=version+1 WHERE id=?").run(category, now, players[index].ownershipId);
  }
  function read() { return scoring.readLive(scope()); }
  function overlay() {
    return createMatchupLiveDisplayService({ repository: scoringRepository, liveStatistics: {
      readSnapshot: () => ({ enabled: true, status: "available", updatedAtMs: now,
        games: games.filter(game => game.startsAtMs <= now).map(game => ({ gameId: game.id, startsAtMs: game.startsAtMs,
          state: state(game) === "final" ? "final" : "live", updatedAtMs: now,
          playerGames: players.map((player, i) => ({ providerPlayerId: player.providerId, gamesPlayed: 1,
            scoringStats: i < 2 ? { ...ALL_CATEGORIES } : emptyScoringStats() })) })) }) } }).read(scope(), read());
  }
  const savedLocks = () => ({ locks: db.prepare("SELECT * FROM matchup_roster_locks ORDER BY id").all(),
    players: db.prepare("SELECT * FROM matchup_roster_players ORDER BY id").all(),
    exclusions: db.prepare("SELECT * FROM matchup_roster_game_exclusions ORDER BY id").all(),
    snapshots: db.prepare("SELECT * FROM stat_snapshots ORDER BY id").all() });
  return { db, players, games, start, end, lockAt, capture, lock, move, read, overlay, savedLocks, scope, legality,
    setNow(at) { now = at; } };
}

for (const { label, date, position = "D", timeZone = ZONE, weekHours } of [
  { label: "Vancouver Monday 7 December, defence", date: "2026-12-07" },
  { label: "Vancouver Monday 7 December, forwards", date: "2026-12-07", position: "F" },
  { label: "Vancouver following Monday 14 December", date: "2026-12-14" },
  { label: "Vancouver Monday 8 March", date: "2027-03-08" },
  { label: "Vancouver Monday 15 March", date: "2027-03-15" },
  { label: "Los Angeles spring DST transition", date: "2027-03-08", timeZone: "America/Los_Angeles", weekHours: 167 },
]) test(`11am games count with the unchanged 4pm ultimately-Active roster (${label})`, async t => {
  const f = fixture(t, date, { position, timeZone });
  const points = POINTS[position];
  assert.equal(localHour(f.start, timeZone), "00");
  assert.equal(localHour(f.games[1].startsAtMs, timeZone), "11");
  assert.equal(localHour(f.lockAt, timeZone), "16");
  assert.equal(localHour(f.end, timeZone), "00");
  if (weekHours !== undefined) assert.equal((f.end - f.start) / HOUR, weekHours);
  await f.capture(f.start + HOUR / 2);
  await f.capture(f.start + 15 * HOUR);
  assert.throws(f.read, error => error.code === MATCHUP_SCORING_SERVICE_CODES.locksIncomplete);
  // The 11am game has finished. The selected player was Bench when it started.
  f.move(0, "Bench");
  f.move(1, "Active");
  await f.capture(f.start + 15.5 * HOUR);
  f.setNow(f.lockAt - 1);
  assert.throws(() => f.lock(), error => error.code === "MATCHUP_LEGALITY_TOO_EARLY");
  f.setNow(f.lockAt);
  f.lock(); f.lock(4);
  const frozen = f.savedLocks();
  assert.deepEqual(frozen.players.filter(row => row.matchup_roster_lock_id === uuid(403)).map(row => row.player_id), [f.players[1].id]);
  assert.equal(frozen.locks.find(row => row.team_id === uuid(3)).locked_at_ms, f.lockAt);
  const early = f.read().home;
  assert.equal(early.scoreHundredths, points);
  assert.equal(early.players[0].gamesPlayedDelta, 1);
  assert.deepEqual(early.players[0].scoringStats, ALL_CATEGORIES);
  const provisional = f.overlay();
  assert.equal(provisional.home.scoreHundredths, 2 * points, "noon game is provisional; 11am final is not duplicated");
  assert.deepEqual(provisional.source.live.gameIds, [f.games[2].id]);
  assert.deepEqual(provisional.home.players[0].live.gameIds, [f.games[2].id]);
  // Later roster changes cannot replace the 4pm snapshot.
  f.move(1, "Bench"); f.move(0, "Active");
  await f.capture(f.start + 19 * HOUR);
  assert.equal(f.read().home.scoreHundredths, 2 * points);
  assert.equal(f.read().home.players[0].playerId, f.players[1].id);
  assert.equal(f.read().home.players[0].gamesPlayedDelta, 2);
  const official = f.overlay();
  assert.equal(official.home.scoreHundredths, 2 * points, "official handoff replaces the live contribution");
  assert.deepEqual(official.source.live.gameIds, []);
  assert.equal(official.home.players[0].live, undefined);
  await f.capture(f.end + 15 * HOUR);
  const final = f.read();
  assert.equal(final.home.scoreHundredths, 3 * points, "previous-week and following-Monday games remain outside this week");
  assert.equal(final.home.players[0].gamesPlayedDelta, 3);
  assert.deepEqual(final.home.players[0].scoringStats, Object.fromEntries(CATEGORY_KEYS.map(key => [key, 3])));
  assert.deepEqual(f.savedLocks(), frozen, "refreshes and roster changes preserve lock/baseline records");
  const before = f.db.serialize();
  f.db.pragma("query_only=ON");
  for (let i = 0; i < 3; i++) { assert.deepEqual(f.read(), final); assert.equal(f.overlay().home.scoreHundredths, 3 * points); }
  assert.deepEqual(f.db.serialize(), before, "repeated official/live reads do not write");
  assert.deepEqual(f.db.pragma("foreign_key_check"), []);
});

test("illegal at 4pm then legal at 5pm excludes completed 11am and underway noon games without recovering their points", async t => {
  const f = fixture(t, "2026-12-07", { illegal: true });
  await f.capture(f.start + HOUR / 2);
  await f.capture(f.start + 15 * HOUR);
  f.setNow(f.lockAt);
  assert.equal(f.lock().lock.legal, 0, "seven active defenders prevent a normal legal snapshot");
  f.lock(4);
  assert.equal(f.read().home.scoreHundredths, 0);
  f.setNow(f.start + 17 * HOUR);
  f.move(0, "Bench");
  await f.capture(f.start + 17 * HOUR);
  await f.legality.lockLate({ ...f.scope(), teamId: uuid(3), lockId: uuid(403) });
  const exclusions = f.db.prepare("SELECT player_id,nhl_game_id,observed_game_state FROM matchup_roster_game_exclusions WHERE player_id=? ORDER BY nhl_game_id").all(f.players[1].id);
  assert(exclusions.some(row => row.nhl_game_id === f.games[1].id && row.observed_game_state === "final"));
  assert(exclusions.some(row => row.nhl_game_id === f.games[2].id && row.observed_game_state === "in_progress"));
  assert(!exclusions.some(row => row.nhl_game_id === f.games[3].id), "future evening game remains eligible");
  const frozen = f.savedLocks();
  assert.equal(frozen.locks.find(row => row.team_id === uuid(3)).locked_at_ms, f.start + 17 * HOUR);
  assert.equal(f.read().home.scoreHundredths, 0);
  assert.equal(f.overlay().home.scoreHundredths, 0);
  await f.capture(f.start + 23.5 * HOUR);
  const final = f.read();
  assert.equal(final.home.scoreHundredths, POINTS.D, "only the post-legality evening game earns points");
  assert.equal(final.home.players.find(row => row.playerId === f.players[1].id).gamesPlayedDelta, 1);
  assert.deepEqual(f.savedLocks(), frozen);
  const before = f.db.serialize();
  f.db.pragma("query_only=ON");
  for (let i = 0; i < 3; i++) { assert.deepEqual(f.read(), final); assert.equal(f.overlay().home.scoreHundredths, POINTS.D); }
  assert.deepEqual(f.db.serialize(), before);
  assert.deepEqual(f.db.pragma("foreign_key_check"), []);
});
