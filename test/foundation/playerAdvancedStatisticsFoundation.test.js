const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');
const { completedGameEntry, canReuseCompletedGame } = require('../../src/domain/statistics/completedGameCachePolicy');
const { readPlayerAdvancedStats, validAdvancedValues } = require('../../src/domain/statistics/playerAdvancedStatisticsPolicy');
const { collectAdvancedGameStatistics, normalizeAdvancedReports } = require('../../src/infrastructure/nhl/collectAdvancedGameStatistics');
const { createSqliteCompletedGameCacheRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteCompletedGameCacheRepository');
const { createNhlCompletedGameAdapter } = require('../../src/infrastructure/nhl/NhlCompletedGameAdapter');
const { seasonScheduleResponse } = require('../helpers/nhlSeasonScheduleFixture');
const NOW = Date.parse('2026-12-20T12:00:00Z'), HOUR = 3_600_000, DAY = 24 * HOUR;

function fixture(n = 1, startsAtMs = NOW - 19 * DAY + n * HOUR, gameDate = '2026-12-01') {
  const game = { id: `202602${String(n).padStart(4, '0')}`, startsAtMs,
    homeTeamId: '22', awayTeamId: '15', final: true };
  const rows = Array.from({ length: 30 }, (_, i) => ({ playerId: 8478402 + i, gameId: Number(game.id),
    gamesPlayed: 1, homeRoad: 'H', teamAbbrev: 'EDM', opponentTeamAbbrev: 'WSH', gameDate }));
  const entry = { gameId: game.id, ...completedGameEntry({ game, season: '20262027', expanded: true,
    checkedAtMs: NOW - DAY, data: { rows, categories: [] } }) };
  const percentages = rows.map((row, i) => ({ ...row, satPercentage: i === 1 ? 0.473 : 0.488,
    shootingPct5v5: i === 1 ? 0.222 : 0.272, skaterSavePct5v5: 1,
    skaterShootingPlusSavePct5v5: i === 1 ? 1.222 : 1.272 }));
  const shooting = rows.map((row, i) => {
    const result = { ...row, satFor: i === 1 ? 18 : 21, satAgainst: i === 1 ? 20 : 22 };
    delete result.teamAbbrev; // The official summaryshooting report may omit this field.
    return result;
  });
  return { game, entry, percentages, shooting };
}

test('five-on-five normalization joins each player, uses exact Corsi counts and preserves reported PDO precision', () => {
  const f = fixture(), advanced = normalizeAdvancedReports({ ...f, checkedAtMs: NOW });
  const entry = { ...f.entry, advanced };
  const first = readPlayerAdvancedStats({ entry, summary: f.entry.data.rows[0], sourceUpdatedAtMs: NOW });
  const teammate = readPlayerAdvancedStats({ entry, summary: f.entry.data.rows[1], sourceUpdatedAtMs: NOW });
  assert.equal(first.corsiPercentage, 21 / 43 * 100); assert.equal(first.pdo, 127.2);
  assert.equal(teammate.corsiPercentage, 18 / 38 * 100); assert.equal(teammate.pdo, 122.2);
  assert.notDeepEqual(first, teammate);
  f.percentages[0].shootingPct5v5 = 0.149;
  f.percentages[0].skaterSavePct5v5 = 0.949;
  f.percentages[0].skaterShootingPlusSavePct5v5 = 1.1;
  const rounded = normalizeAdvancedReports({ ...f, checkedAtMs: NOW });
  assert.equal(rounded.rows[0].pdo, 110.00000000000001, 'Keep source PDO instead of summing independently truncated fractions');
});

test('zero attempt denominators and missing on-ice shot denominators remain null, while actual zeros survive', () => {
  const f = fixture();
  Object.assign(f.shooting[0], { satFor: 0, satAgainst: 1 });
  Object.assign(f.percentages[0], { satPercentage: 0, shootingPct5v5: null, skaterSavePct5v5: 1, skaterShootingPlusSavePct5v5: null });
  let row = normalizeAdvancedReports({ ...f, checkedAtMs: NOW }).rows[0];
  assert.equal(row.corsiPercentage, 0); assert.equal(row.pdo, null); assert.equal(row.onIceShootingPercentage, null);
  assert.equal(validAdvancedValues({ ...row, corsiPercentage: null }), false);
  f.shooting[0].satAgainst = 0; f.percentages[0].satPercentage = null;
  row = normalizeAdvancedReports({ ...f, checkedAtMs: NOW }).rows[0];
  assert.equal(row.corsiPercentage, null);
});

test('report identity, coverage, count and numeric mismatches are rejected independently from fantasy data', async t => {
  const mutations = [
    f => f.percentages.pop(), f => f.shooting.push(f.shooting[0]),
    f => { f.percentages[0].playerId = 9999999; }, f => { f.shooting[0].gameId++; },
    f => { f.percentages[0].teamAbbrev = 'VAN'; }, f => { f.shooting[0].opponentTeamAbbrev = 'VAN'; },
    f => { f.percentages[0].homeRoad = 'R'; }, f => { f.shooting[0].gameDate = '2026-12-02'; },
    f => { f.percentages[0].satPercentage = 0.7; }, f => { f.shooting[0].satFor = -1; },
    f => { f.percentages[0].skaterShootingPlusSavePct5v5 = '1.272'; },
    f => { f.percentages[0].skaterShootingPlusSavePct5v5 = null; },
    f => { f.percentages[0].shootingPct5v5 = null; },
  ];
  for (const mutate of mutations) await t.test(mutate.toString(), () => {
    const f = fixture(); mutate(f);
    assert.throws(() => normalizeAdvancedReports({ ...f, checkedAtMs: NOW }), TypeError);
  });
});

function fetchReports(fixtures, calls) {
  return async uri => {
    const url = new URL(uri), query = url.searchParams;
    const date = query.get('cayenneExp').match(/^gameDate<="(\d{4}-\d{2}-\d{2}) 23:59:59" and gameDate>="\1" and gameTypeId=2$/)?.[1];
    assert.ok(date);
    assert.equal(url.searchParams.get('isGame'), 'true'); assert.equal(url.searchParams.get('isAggregate'), 'false');
    assert.deepEqual(JSON.parse(query.get('sort')), [{ property: 'gameId', direction: 'ASC' }, { property: 'playerId', direction: 'ASC' }]);
    assert.equal(query.get('limit'), '100');
    const start = Number(query.get('start')), report = url.pathname.split('/').at(-1);
    assert.ok(['percentages', 'summaryshooting'].includes(report));
    calls.push({ report, date, start });
    const rows = fixtures.filter(f => f.entry.data.rows[0].gameDate === date)
      .flatMap(f => report === 'percentages' ? f.percentages : f.shooting)
      .sort((a, b) => a.gameId - b.gameId || a.playerId - b.playerId);
    return { ok: true, json: async () => ({ total: rows.length, data: structuredClone(rows.slice(start, start + 100)) }) };
  };
}

test('legacy cache backfill is bounded, fair, and preserves core timestamps and correction deadlines', async () => {
  const fixtures = Array.from({ length: 15 }, (_, i) => fixture(i + 1)), calls = [];
  const entries = new Map(fixtures.map(f => [f.game.id, f.entry]));
  const updates = await collectAdvancedGameStatistics({ entries, fetchImpl: fetchReports(fixtures, calls), checkedAtMs: NOW });
  assert.equal(updates.length, 12);
  assert.deepEqual(updates.map(entry => entry.gameId), fixtures.slice(3).reverse().map(f => f.game.id));
  for (const report of ['percentages', 'summaryshooting']) {
    assert.deepEqual(calls.filter(c => c.report === report).map(c => c.start), [0, 100, 200, 300, 400]);
  }
  for (const entry of updates) {
    assert.equal(entry.checkedAtMs, NOW - DAY); assert.equal(entry.advanced.checkedAtMs, NOW);
    assert.equal(entry.sha256, entries.get(entry.gameId).sha256); entries.set(entry.gameId, entry);
  }
  const remaining = await collectAdvancedGameStatistics({ entries, fetchImpl: fetchReports(fixtures, calls), checkedAtMs: NOW + 1 });
  assert.equal(remaining.length, 3);
  const f = fixtures[14], updated = entries.get(f.game.id);
  assert.equal(canReuseCompletedGame({ entry: updated, game: f.game, season: '20262027', expanded: true, nowMs: NOW + 6 * DAY }), false);
  assert.equal((await collectAdvancedGameStatistics({ entries: new Map([[f.game.id, updated]]),
    fetchImpl: fetchReports(fixtures, calls), checkedAtMs: NOW + 7 * DAY })).length, 1);
});

test('shares one report pair per Eastern date and isolates bad evidence to its game', async () => {
  const first = fixture(1, Date.parse('2026-12-17T23:00:00Z'), '2026-12-17');
  const late = fixture(2, Date.parse('2026-12-18T04:59:00Z'), '2026-12-17');
  const midnight = fixture(3, Date.parse('2026-12-18T05:00:00Z'), '2026-12-18');
  const fixtures = [first, late, midnight], calls = [];
  first.entry.advanced = normalizeAdvancedReports({ ...first, checkedAtMs: NOW - 2 * HOUR });
  first.percentages[0].teamAbbrev = 'VAN';
  const updates = await collectAdvancedGameStatistics({ entries: new Map(fixtures.map(f => [f.game.id, f.entry])),
    fetchImpl: fetchReports(fixtures, calls), checkedAtMs: NOW });
  assert.deepEqual(calls.map(c => c.date), ['2026-12-18', '2026-12-18', '2026-12-17', '2026-12-17']);
  assert.deepEqual(updates.map(entry => [entry.gameId, entry.advanced?.checkedAtMs]),
    [[midnight.game.id, NOW], [late.game.id, NOW], [first.game.id, NOW - 2 * HOUR]]);
  assert.deepEqual(updates[2].advanced, first.entry.advanced);
});

test('an exhausted budget skips work and a rate limit stops further pages and dates', async () => {
  const fixtures = [fixture(1), fixture(2), fixture(3), fixture(4), fixture(5, NOW - 20 * DAY, '2026-11-30')];
  const entries = new Map(fixtures.map(f => [f.game.id, f.entry]));
  const calls = [], fetchPage = fetchReports(fixtures, []);
  const fetchImpl = async uri => {
    const url = new URL(uri);
    calls.push(url.searchParams.get('start'));
    if (url.pathname.endsWith('/percentages')) return { ok: false, status: 429 };
    return fetchPage(uri);
  };
  const input = { entries, fetchImpl, checkedAtMs: NOW };
  assert.deepEqual(await collectAdvancedGameStatistics({ ...input, budgetMs: 0 }), []);
  assert.equal(calls.length, 0);
  const updates = await collectAdvancedGameStatistics(input);
  assert.deepEqual(calls, ['0', '0']);
  assert.deepEqual(updates.map(entry => entry.gameId), fixtures.slice(0, 4).reverse().map(f => f.game.id));
  assert.ok(updates.every(entry => entry.advancedAttemptedAtMs === NOW && !entry.advanced));
  assert.ok(fixtures.every(f => f.entry.advancedAttemptedAtMs === undefined));
});

test('recent supplemental evidence rechecks hourly while historical evidence waits seven days', async () => {
  const f = fixture(1, NOW - DAY, '2026-12-19'), calls = [];
  const input = { entries: new Map([[f.game.id, f.entry]]), fetchImpl: fetchReports([f], calls), checkedAtMs: NOW };
  const [first] = await collectAdvancedGameStatistics(input); input.entries.set(f.game.id, first);
  assert.equal((await collectAdvancedGameStatistics({ ...input, checkedAtMs: NOW + HOUR - 1 })).length, 0);
  assert.equal((await collectAdvancedGameStatistics({ ...input, checkedAtMs: NOW + HOUR })).length, 1);
});

test('provider outages stop the optional batch without retries or erasing last good evidence', async () => {
  const f = fixture(), next = fixture(2, NOW - 20 * DAY, '2026-11-30');
  f.entry.advanced = normalizeAdvancedReports({ ...f, checkedAtMs: NOW - 8 * DAY });
  let requests = 0;
  const result = await collectAdvancedGameStatistics({ entries: new Map([[f.game.id, f.entry], [next.game.id, next.entry]]),
    fetchImpl: async () => { requests++; return { ok: false, status: 429 }; }, checkedAtMs: NOW });
  assert.equal(requests, 2); assert.equal(result.length, 1);
  assert.equal(result[0].advancedAttemptedAtMs, NOW);
  assert.deepEqual(result[0].advanced, f.entry.advanced);
  const retained = await collectAdvancedGameStatistics({ entries: new Map([[f.game.id, f.entry]]),
    fetchImpl: async () => { throw new Error('offline'); }, checkedAtMs: NOW });
  assert.deepEqual(retained[0].advanced, f.entry.advanced);
});

test('short request timeout aborts both optional requests and returns safely', async () => {
  const f = fixture(); let aborted = 0;
  const fetchImpl = (_, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Unexpected long wait')), 200);
    signal.addEventListener('abort', () => { aborted++; clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  const result = await collectAdvancedGameStatistics({ entries: new Map([[f.game.id, f.entry]]), fetchImpl,
    checkedAtMs: NOW, timeoutMs: 5 });
  assert.equal(aborted, 2); assert.equal(result[0].advanced, undefined);
});

test('SQLite cache independently merges newer core and advanced captures and rejects a changed game binding', t => {
  const database = new Database(':memory:'); t.after(() => database.close());
  database.exec(`CREATE TABLE nhl_completed_game_cache(id TEXT PRIMARY KEY,nhl_season_key TEXT,nhl_game_id TEXT,
    expanded INTEGER,checked_at_ms INTEGER,entry_json TEXT,UNIQUE(nhl_season_key,nhl_game_id,expanded));`);
  const repository = createSqliteCompletedGameCacheRepository({ database }), f = fixture();
  const advanced = normalizeAdvancedReports({ ...f, checkedAtMs: NOW });
  repository.save([{ ...f.entry, advanced, advancedAttemptedAtMs: NOW }]);
  repository.save([{ ...f.entry, checkedAtMs: NOW + 1 }]);
  let stored = repository.readGame({ season: '20262027', expanded: true, gameId: f.game.id });
  assert.equal(stored.checkedAtMs, NOW + 1); assert.equal(stored.advanced.checkedAtMs, NOW);
  repository.save([{ ...f.entry, advanced: { ...advanced, checkedAtMs: NOW + 2 }, advancedAttemptedAtMs: NOW + 2 }]);
  stored = repository.readGame({ season: '20262027', expanded: true, gameId: f.game.id });
  assert.equal(stored.checkedAtMs, NOW + 1); assert.equal(stored.advanced.checkedAtMs, NOW + 2);
  repository.save([{ ...f.entry, advanced, advancedAttemptedAtMs: NOW }]);
  assert.equal(repository.readGame({ season: '20262027', expanded: true, gameId: f.game.id }).advanced.checkedAtMs, NOW + 2);
  repository.save([{ ...f.entry, identity: 'changed', checkedAtMs: NOW + 3 }]);
  assert.equal(repository.readGame({ season: '20262027', expanded: true, gameId: f.game.id }).advanced, undefined);
});

test('scheduled NHL adapter backfills legacy cached games and an advanced outage does not change FP snapshot results', async () => {
  const captured = structuredClone(require('../fixtures/nhlExpandedScoringGames.json').games.find(game => game.gameId === 2025020477));
  const gameId = 2026020477;
  for (const report of ['summary', 'realtime', 'scoringpergame', 'penalties', 'penaltyShots']) {
    for (const row of captured[report]) Object.assign(row, { gameId, gameDate: '2026-12-10' });
    captured[report].sort((a, b) => a.playerId - b.playerId);
  }
  const landing = captured.penaltyShotLandings[0]; landing.id = gameId; landing.season = 20262027; landing.gameDate = '2026-12-10';
  const games = [{ id: gameId, season: 20262027, gameType: 2, easternStartTime: '2026-12-10T19:00:00',
    homeTeamId: 13, visitingTeamId: 16, gameStateId: 7 }];
  const entries = new Map(), calls = []; let optional = false, outage = false;
  const adapter = () => createNhlCompletedGameAdapter({ expandedScoringEnabled: true, advancedStatisticsEnabled: optional,
    nowMs: () => NOW, retryDelay: async () => {},
    readCatalogPlayers: () => captured.summary.map(row => ({ providerPlayerId: String(row.playerId) })),
    completedGameCache: { read: () => structuredClone(entries), save: updates => { for (const entry of updates) entries.set(entry.gameId, entry); } },
    fetchImpl: async uri => {
      const url = new URL(uri); calls.push(url.pathname); let data = seasonScheduleResponse(url, games);
      if (data) { /* Existing official schedule fixture. */ }
      else if (url.pathname.endsWith('/game')) data = { total: 1, data: games };
      else if (url.pathname.includes('/gamecenter/')) data = landing;
      else {
        const report = url.pathname.split('/').at(-1);
        let rows = captured[report];
        if (['percentages', 'summaryshooting'].includes(report)) {
          if (outage) return { ok: false, status: 503 };
          rows = captured.summary.map(row => ({ ...row, satFor: 21, satAgainst: 22, satPercentage: 0.488,
            shootingPct5v5: 0.272, skaterSavePct5v5: 1, skaterShootingPlusSavePct5v5: 1.272 }));
        }
        assert.ok(rows, report); data = { total: rows.length, data: rows };
      }
      return { ok: true, json: async () => structuredClone(data) };
    } });
  const input = { nhlSeasonKey: '20262027', requiredPlayers: [], requiredPlayerGames: [] };
  const baseline = await adapter().fetchLiveSnapshot(input), core = structuredClone(entries.get(String(gameId)));
  assert.equal(core.advanced, undefined); calls.length = 0; optional = true;
  assert.deepEqual(await adapter().fetchLiveSnapshot(input), baseline);
  assert.deepEqual(calls.filter(path => path.includes('/skater/')).sort(),
    ['/stats/rest/en/skater/percentages', '/stats/rest/en/skater/summaryshooting']);
  assert.equal(entries.get(String(gameId)).advanced.rows.length, captured.summary.length);
  assert.equal(entries.get(String(gameId)).checkedAtMs, core.checkedAtMs);
  entries.set(String(gameId), core); outage = true; calls.length = 0;
  assert.deepEqual(await adapter().fetchLiveSnapshot(input), baseline);
  assert.equal(entries.get(String(gameId)).advanced, undefined);
  assert.equal(calls.filter(path => path.includes('/skater/')).length, 2);
});
