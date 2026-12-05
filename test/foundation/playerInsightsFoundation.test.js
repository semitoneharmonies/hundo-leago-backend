const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');
const express = require('express');
const { createSqlitePlayerGameLogRepository } = require('../../src/infrastructure/persistence/sqlite/SqlitePlayerGameLogRepository');
const { createPlayerInsightsService } = require('../../src/application/services/players/createPlayerInsightsService');
const { createPlayerInsightsRouter } = require('../../src/transport/http/createPlayerInsightsRouter');
const { completedGameEntry } = require('../../src/domain/statistics/completedGameCachePolicy');
const { emptyScoringStats, addScoringStats, defaultScoringWeights } = require('../../src/domain/statistics/expandedScoringPolicy');
const { advancedGameEntry } = require('../../src/domain/statistics/playerAdvancedStatisticsPolicy');

const PLAYER = '00000000-0000-4000-8000-000000000001', LEAGUE = '00000000-0000-4000-8000-000000000002';
const SEASON = '20262027', NHL = '8470001', SOURCE = Date.parse('2026-12-04T20:00:00Z');
function fixture(t, { zero = false, filename = ':memory:' } = {}) {
  const database = new Database(filename);
  t.after(() => database.close());
  database.exec(`CREATE TABLE leagues(id,current_season_id,timezone); CREATE TABLE seasons(id,league_id,nhl_season_key);
    CREATE TABLE stat_sources(id,provider); CREATE TABLE stat_refreshes(id,stat_source_id,nhl_season_key,status,completed_at_ms,started_at_ms);
    CREATE TABLE player_stat_totals(id,refresh_id,player_id,games_played,goals,assists,source_updated_at_ms);
    CREATE TABLE expanded_stat_totals(total_id,stats_json);
    CREATE TABLE nhl_completed_game_cache(nhl_season_key,nhl_game_id,expanded,checked_at_ms,entry_json);`);
  database.prepare('INSERT INTO leagues VALUES (?, ?, ?)').run(LEAGUE, 'season', 'America/Vancouver');
  database.prepare('INSERT INTO seasons VALUES (?, ?, ?)').run('season', LEAGUE, SEASON);
  database.prepare('INSERT INTO stat_sources VALUES (?, ?)').run('source', 'nhl-completed-games');
  database.prepare('INSERT INTO stat_refreshes VALUES (?, ?, ?, ?, ?, ?)').run('refresh', 'source', SEASON, 'succeeded', SOURCE + 1, SOURCE);
  const aggregate = emptyScoringStats();
  for (let i = 1; i <= (zero ? 0 : 3); i++) {
    const id = `202602000${i}`, scoringStats = { ...emptyScoringStats(), ...[
      { evenStrengthGoals: 1, primaryAssists: 1, hits: 2, blockedShots: 1, shotsOnGoal: 3 },
      {}, { penaltiesTaken: 2, giveaways: 1 },
    ][i - 1] };
    addScoringStats(aggregate, scoringStats);
    const goals = scoringStats.evenStrengthGoals, assists = scoringStats.primaryAssists;
    const rows = [{ playerId: Number(NHL), gameId: Number(id), gamesPlayed: 1, goals, assists, points: goals + assists,
      homeRoad: i === 1 ? 'R' : 'H', teamAbbrev: 'VAN', opponentTeamAbbrev: 'EDM' },
    ...Array.from({ length: 29 }, (_, n) => ({ playerId: 10 + n, gameId: Number(id), gamesPlayed: 1, goals: 0, assists: 0, points: 0 }))];
    const entry = completedGameEntry({ game: { id, startsAtMs: Date.parse(`2026-12-0${i}T03:00:00Z`), homeTeamId: '1', awayTeamId: '2' },
      season: SEASON, expanded: true, checkedAtMs: SOURCE,
      data: { rows, categories: rows.map(row => [`${id}:${row.playerId}`, String(row.playerId) === NHL ? scoringStats : emptyScoringStats()]) } });
    database.prepare('INSERT INTO nhl_completed_game_cache VALUES (?, ?, 1, ?, ?)').run(SEASON, id, SOURCE, JSON.stringify(entry));
  }
  database.prepare('INSERT INTO player_stat_totals VALUES (?, ?, ?, ?, ?, ?, ?)').run('total', 'refresh', PLAYER, zero ? 0 : 3,
    aggregate.evenStrengthGoals, aggregate.primaryAssists, SOURCE);
  database.prepare('INSERT INTO expanded_stat_totals VALUES (?, ?)').run('total', JSON.stringify(aggregate));
  const repository = createSqlitePlayerGameLogRepository({ database, season: SEASON, enabled: true });
  return { database, repository, read: () => repository.read({ playerId: PLAYER, externalPlayerId: NHL }) };
}

function serviceFixture(t, options = {}) {
  const fixtureData = fixture(t, options), calls = { league: 0, global: 0, lookup: 0, appearance: 0 };
  const weights = defaultScoringWeights(); weights.F.hits = 100;
  const player = { id: PLAYER, fullName: 'Example Skater', birthDate: '1997-01-01',
    provider: { normalizedPosition: 'F', nhlTeamAbbreviation: 'VAN' }, externalIds: [{ provider: 'nhl', externalValue: NHL }],
    statistics: { nhlSeasonKey: SEASON, gamesPlayed: 3, goals: 1, assists: 1, fantasyPointsHundredths: 595,
      sourceUpdatedAtMs: SOURCE, scoringStats: emptyScoringStats() }, injury: null,
    league: { secret: 'DO NOT RETURN' }, ownership: { secret: 'DO NOT RETURN' }, contract: {}, history: {} };
  const authorization = { requireActiveUser(authenticated) {
    if (authenticated !== 'active') throw Object.assign(new Error('inactive'), { code: 'ACCOUNT_NOT_ACTIVE' });
  } };
  const service = createPlayerInsightsService({ activeUserAuthorization: authorization,
    playerReadService: { read({ authenticated, playerId }) { authorization.requireActiveUser(authenticated); calls.global++;
      assert.equal(playerId, PLAYER); return player; } },
    leaguePlayerReadService: { read({ authenticated, leagueId, playerId }) { calls.league++;
      if (authenticated !== 'active' || leagueId !== LEAGUE) throw Object.assign(new Error('no access'), { code: 'LEAGUE_NOT_FOUND' });
      assert.equal(playerId, PLAYER); return { ...player, statistics: { ...player.statistics, scoringWeights: weights, scoringRuleVersion: 'custom-1' } }; } },
    playerRepository: { findByExternalIdentifier({ externalValue }) { calls.lookup++; return externalValue === NHL ? { id: PLAYER } : null; } },
    gameLogRepository: fixtureData.repository, season: SEASON,
    appearanceAdapter: { async read() { calls.appearance++; return { jerseyNumber: 10, nhlTeam: 'VAN' }; } },
  });
  return { ...fixtureData, service, calls, player };
}

test('completed-game history preserves actual appearances, venue, dates, all categories, and zero/negative games without writes', t => {
  const { database, service, calls } = serviceFixture(t);
  const before = database.serialize();
  const daily = service.gameLog({ authenticated: 'active', playerId: NHL });
  assert.deepEqual(daily.coverage, { status: 'complete', expectedGames: 3, returnedGames: 3, message: null });
  assert.deepEqual(daily.games.map(game => [game.date, game.fantasyPointsHundredths]), [['2026-12-02', -50], ['2026-12-01', 0], ['2026-11-30', 645]]);
  assert.equal(daily.games[2].homeAway, 'away'); assert.equal(daily.games[2].opponent, 'EDM');
  assert.equal(daily.games[2].scoringStats.shotsOnGoal, 3);
  assert.equal(daily.leagueId, undefined); assert.equal(daily.playerId, NHL);
  assert.equal(calls.league, 0); assert.equal(calls.appearance, 0);
  const league = service.gameLog({ authenticated: 'active', leagueId: LEAGUE, playerId: PLAYER });
  assert.equal(league.games[2].fantasyPointsHundredths, 805);
  assert.equal(league.scoring.ruleVersion, 'custom-1'); assert.equal(league.leagueId, LEAGUE);
  assert.deepEqual(database.serialize(), before, 'Opening either log leaves every stored byte unchanged');
});

test('defence uses defence weights, and a verified zero-game season is distinct from missing evidence', t => {
  const { service, player } = serviceFixture(t);
  player.provider.normalizedPosition = 'D';
  assert.equal(service.gameLog({ authenticated: 'active', playerId: NHL }).games[2].fantasyPointsHundredths, 690);
  const { read } = fixture(t, { zero: true });
  assert.deepEqual(read().coverage, { status: 'complete', expectedGames: 0, returnedGames: 0, message: null });
});

test('missing, unreconciled, tampered, future and duplicate evidence never becomes zero or partial history', async t => {
  for (const mutate of [
    db => db.prepare("DELETE FROM nhl_completed_game_cache WHERE nhl_game_id='2026020002'").run(),
    db => db.prepare('UPDATE player_stat_totals SET goals=2').run(),
    db => db.prepare("UPDATE expanded_stat_totals SET stats_json='{}'").run(),
    db => db.prepare('UPDATE nhl_completed_game_cache SET checked_at_ms=?').run(SOURCE + 1),
    db => db.prepare('INSERT INTO nhl_completed_game_cache SELECT * FROM nhl_completed_game_cache LIMIT 1').run(),
    db => db.prepare("UPDATE nhl_completed_game_cache SET entry_json=json_set(entry_json,'$.data.rows[0].goals',12)").run(),
    db => db.prepare("UPDATE stat_refreshes SET status='running'").run(),
  ]) await t.test(mutate.toString(), child => {
    const { database, read } = fixture(child); mutate(database);
    const result = read(); assert.equal(result.coverage.status, 'unavailable'); assert.deepEqual(result.games, []);
  });
});

test('Daily card is explicitly global and requires active authentication before resolving any identity', async t => {
  const { service, calls } = serviceFixture(t);
  assert.throws(() => service.gameLog({ authenticated: 'inactive', playerId: NHL }), { code: 'ACCOUNT_NOT_ACTIVE' });
  assert.equal(calls.lookup, 0);
  assert.throws(() => service.gameLog({ authenticated: 'active', leagueId: 'another-league', playerId: PLAYER }), { code: 'LEAGUE_NOT_FOUND' });
  assert.throws(() => service.gameLog({ authenticated: 'active', playerId: '0008470001' }), { code: 'PLAYER_READ_INPUT_INVALID' });
  assert.throws(() => service.gameLog({ authenticated: 'active', playerId: '9999999' }), { code: 'PLAYER_NOT_FOUND' });
  const before = calls.league, card = await service.dailyCard({ authenticated: 'active', playerId: NHL });
  assert.equal(calls.league, before); assert.equal(card.context, 'daily'); assert.equal(card.playerId, NHL);
  assert.equal(card.appearance.jerseyNumber, 10);
  for (const key of ['league', 'leagueId', 'ownership', 'contract', 'history']) assert.equal(Object.hasOwn(card, key), false);
  assert.equal(Object.hasOwn(card.value, 'perCapDollar'), false);
});

test('accepted logs reuse a bounded read cache and provider corrections invalidate both categories and totals', t => {
  const { database, read } = fixture(t);
  const first = read();
  assert.strictEqual(read(), first);
  const stored = database.prepare("SELECT entry_json FROM nhl_completed_game_cache WHERE nhl_game_id='2026020001'").get();
  const previous = JSON.parse(stored.entry_json), identity = JSON.parse(previous.identity);
  previous.data.categories.find(([key]) => key.endsWith(':' + NHL))[1].hits++;
  const corrected = completedGameEntry({ game: { id: identity[0], startsAtMs: identity[1], homeTeamId: identity[2], awayTeamId: identity[3] },
    season: SEASON, expanded: true, checkedAtMs: SOURCE + 1000, data: previous.data });
  database.prepare("UPDATE nhl_completed_game_cache SET checked_at_ms=?,entry_json=? WHERE nhl_game_id='2026020001'").run(SOURCE + 1000, JSON.stringify(corrected));
  assert.equal(read().coverage.status, 'unavailable', 'New game capture cannot get ahead of accepted season totals');
  database.prepare('UPDATE player_stat_totals SET source_updated_at_ms=?').run(SOURCE + 1000);
  database.prepare("UPDATE expanded_stat_totals SET stats_json=json_set(stats_json,'$.hits',3)").run();
  const result = read();
  assert.notStrictEqual(result, first); assert.equal(result.coverage.status, 'complete');
  assert.equal(result.games[2].scoringStats.hits, 3); assert.strictEqual(read(), result);
});

test('insights HTTP routes reject unsigned reads, isolate league access, and return no-store responses', async t => {
  const { service } = serviceFixture(t);
  const passthrough = (req, res, next) => next();
  const requestSecurity = Object.fromEntries(['assignRequestId', 'securityHeaders', 'credentialedCors', 'requireAllowedOrigin',
    'requireCompatibleFetchMetadata'].map(name => [name, passthrough]));
  Object.assign(requestSecurity, { authenticateBootstrap(req, res, next) {
    if (req.get('authorization') !== 'active') return res.status(401).end(); next();
  }, getSessionBootstrap: req => req.get('authorization'), getRequestId: () => 'test' });
  const app = express(); app.use(createPlayerInsightsRouter({ requestSecurity, service }));
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api/v1/daily/players/${NHL}/game-log`)).status, 401);
  const response = await fetch(`${base}/api/v1/daily/players/${NHL}/game-log`, { headers: { authorization: 'active' } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal((await response.json()).data.coverage.status, 'complete');
  assert.equal((await fetch(`${base}/api/v1/leagues/other/players/${PLAYER}/game-log`, { headers: { authorization: 'active' } })).status, 404);
  const card = await fetch(`${base}/api/v1/daily/players/${NHL}/card`, { headers: { authorization: 'active' } });
  assert.equal(card.status, 200); assert.equal((await card.json()).data.context, 'daily');
});

function addAdvanced(database, gameId, sourceAt = SOURCE - 1000) {
  const entry = JSON.parse(database.prepare('SELECT entry_json FROM nhl_completed_game_cache WHERE nhl_game_id=?').get(gameId).entry_json);
  entry.advanced = advancedGameEntry({ identity: entry.identity, checkedAtMs: sourceAt,
    rows: entry.data.rows.map(row => ({ playerId: String(row.playerId), team: row.teamAbbrev || 'VAN',
      opponent: row.opponentTeamAbbrev || 'EDM', homeAway: row.homeRoad === 'R' ? 'away' : 'home',
      corsiFor: 21, corsiAgainst: 22, corsiPercentage: 21 / 43 * 100,
      onIceShootingPercentage: 27.2, onIceSavePercentage: 100, pdo: 127.2 })) });
  database.prepare('UPDATE nhl_completed_game_cache SET entry_json=? WHERE nhl_game_id=?').run(JSON.stringify(entry), gameId);
}

test('advanced-only updates invalidate warm reads without changing fantasy coverage, core dates or GET storage', t => {
  const { database, service, read } = serviceFixture(t), original = read();
  assert.equal(original.advancedCoverage.status, 'unavailable');
  assert(original.games.every(game => game.advancedStats === null));
  addAdvanced(database, '2026020001');
  const partial = read(); assert.notStrictEqual(partial, original);
  assert.equal(partial.coverage.status, 'complete'); assert.equal(partial.advancedCoverage.status, 'partial');
  assert.equal(partial.advancedCoverage.availableGames, 1); assert.equal(partial.advancedCoverage.expectedGames, 3);
  assert.equal(partial.advancedCoverage.sourceUpdatedAtMs, SOURCE - 1000);
  assert.equal(partial.games[2].advancedStats.corsiPercentage, 21 / 43 * 100);
  addAdvanced(database, '2026020002', SOURCE - 500); addAdvanced(database, '2026020003', SOURCE);
  const before = database.serialize(), dto = service.gameLog({ authenticated: 'active', playerId: NHL });
  assert.equal(dto.advancedCoverage.status, 'complete'); assert.equal(dto.advancedCoverage.scope, 'player-on-ice');
  assert.equal(dto.advancedCoverage.strength, '5v5'); assert.equal(dto.advancedCoverage.sourceUpdatedAtMs, SOURCE - 1000);
  assert.equal(dto.games[2].fantasyPointsHundredths, 645); assert.deepEqual(database.serialize(), before);
  assert.equal(database.prepare('SELECT min(checked_at_ms) AS n FROM nhl_completed_game_cache').get().n, SOURCE);
  database.prepare("UPDATE nhl_completed_game_cache SET entry_json=json_set(entry_json,'$.advanced.sha256','bad') WHERE nhl_game_id='2026020001'").run();
  assert.equal(read().coverage.status, 'complete'); assert.equal(read().advancedCoverage.availableGames, 2);
  addAdvanced(database, '2026020001', SOURCE + 1000);
  assert.equal(read().coverage.status, 'complete'); assert.equal(read().games[2].advancedStats, null, 'Advanced capture ahead of accepted FP never poisons FP');
});

test('verified zero games has complete empty advanced coverage; unavailable zero-game FP never claims advanced completion', t => {
  const { database, read } = fixture(t, { zero: true });
  assert.deepEqual(read().advancedCoverage, { scope: 'player-on-ice', strength: '5v5', status: 'complete',
    expectedGames: 0, availableGames: 0, sourceUpdatedAtMs: null, message: null });
  database.prepare("UPDATE expanded_stat_totals SET stats_json='{}'").run();
  assert.equal(read().coverage.status, 'unavailable'); assert.equal(read().advancedCoverage.status, 'unavailable');
});

test('a second SQLite connection invalidates cached advanced results after committing without a core timestamp change', t => {
  const path = require('node:path'), fs = require('node:fs'), { randomUUID } = require('node:crypto');
  const filename = path.join('E:/hundo-leago-backend/.hundo.local/player-insights-20261205/tmp', `advanced-${randomUUID()}.sqlite`);
  const { database, read } = fixture(t, { filename }), other = new Database(filename);
  t.after(() => { other.close(); for (const file of [filename, filename + '-wal', filename + '-shm']) if (fs.existsSync(file)) fs.unlinkSync(file); });
  const before = read(), changes = database.prepare('SELECT total_changes() AS n').get().n;
  addAdvanced(other, '2026020001');
  const after = read(); assert.notStrictEqual(after, before); assert.equal(after.advancedCoverage.availableGames, 1);
  assert.equal(database.prepare('SELECT total_changes() AS n').get().n, changes, 'Other-connection writes require data_version invalidation');
});
