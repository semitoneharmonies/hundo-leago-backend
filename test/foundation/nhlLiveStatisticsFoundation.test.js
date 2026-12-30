const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: yieldEventLoop } = require('node:timers/promises');
const { createNhlLiveStatisticsService } = require('../../src/application/services/statistics/createNhlLiveStatisticsService');
const { emptyScoringStats } = require('../../src/domain/statistics/expandedScoringPolicy');
const NOW = Date.parse('2026-11-19T02:00:00Z');
const season = '20262027';
const clubs = { awayTeam: 'BOS', homeTeam: 'DET', awayTeamId: '6', homeTeamId: '17' };
function fixture(count = 1) {
  let now = NOW, calls = 0, scheduleCalls = 0, error = false, scheduleError = false, goals = 1, state = 'live', active = 0, maximumActive = 0;
  const schedule = Array.from({ length: count }, (_, i) => ({ ...clubs, id: String(2026020344 + i), nhlSeasonKey: season, startsAtMs: NOW - 3_600_000, status: 'live', timeTbd: false }));
  const service = createNhlLiveStatisticsService({ nhlSeasonKey: season, clock: { nowMs: () => now }, logger: { error() {} },
    scheduleAdapter: { async readSchedule() { scheduleCalls++; if (scheduleError) throw new Error('schedule offline'); return { games: schedule }; } },
    adapter: { async readGame({ gameId }) {
      calls++; active++; maximumActive = Math.max(maximumActive, active);
      try {
        await yieldEventLoop();
        if (error) throw new Error('temporary failure');
        return { ...clubs, gameId, nhlSeasonKey: season, startsAtMs: schedule.find(g => g.id === gameId).startsAtMs, state,
          result: { awayScore: 0, homeScore: goals,
            goals: Array.from({ length: goals }, (_, i) => ({ id: String(i + 1), assists: ['Test Player'] })) },
          playerGames: [{ providerPlayerId: '8478402', providerTeamId: '10', positionGroup: 'F', gamesPlayed: 1,
            scoringStats: { ...emptyScoringStats(), evenStrengthGoals: goals } }] };
      } finally { active--; }
    } },
  });
  return { service, schedule, setNow(value) { now = value; }, setError(value) { error = value; }, setScheduleError(value) { scheduleError = value; }, setGoals(value) { goals = value; }, setState(value) { state = value; },
    stats: () => ({ calls, scheduleCalls, maximumActive }) };
}

test('today shows only the Vancouver schedule and a matching goal log, without initiating provider calls', async () => {
  const f = fixture(6);
  assert.deepEqual(f.service.readToday(), { date: '2026-11-18', status: 'unavailable', updatedAtMs: null, games: [] });
  Object.assign(f.schedule[1], { status: 'scheduled', startsAtMs: NOW + 3_600_000 });
  Object.assign(f.schedule[2], { status: 'scheduled', startsAtMs: NOW + 5 * 3_600_000 }); // midnight in Vancouver
  f.schedule[3].status = 'postponed';
  f.schedule[4].status = 'cancelled';
  Object.assign(f.schedule[5], { status: 'scheduled', timeTbd: true });
  await f.service.job.run();
  const view = f.service.readToday();
  assert.equal(view.status, 'available');
  assert.equal(view.updatedAtMs, NOW);
  assert.deepEqual(view.games.map(g => [g.id, g.gameState, g.startsAtMs]), [
    ['2026020344', 'LIVE', NOW - 3_600_000], ['2026020345', 'FUT', NOW + 3_600_000], ['2026020349', null, null],
  ]);
  assert.deepEqual(view.games[0].result, { ...f.service.readSnapshot().games[0].result, status: 'live', updatedAtMs: NOW });
  assert.equal(view.games[0].playerGames, undefined);
  assert.equal(view.games[1].result, undefined);
  for (let i = 0; i < 100; i++) assert.deepEqual(f.service.readToday(), view);
  assert.deepEqual(f.stats(), { calls: 1, scheduleCalls: 1, maximumActive: 1 });
  f.setNow(NOW + 5 * 3_600_000);
  assert.deepEqual(f.service.readToday(), { date: '2026-11-19', status: 'unavailable', updatedAtMs: null, games: [] });
});

test('today distinguishes a day off from a cold cache and retains delayed scores on a failed poll', async () => {
  const empty = fixture(0);
  await empty.service.job.run();
  assert.deepEqual(empty.service.readToday(), { date: '2026-11-18', status: 'available', updatedAtMs: NOW, games: [] });
  const f = fixture();
  await f.service.job.run();
  const first = f.service.readToday();
  f.setScheduleError(true); f.setNow(NOW + 120_000); await f.service.job.run();
  assert.deepEqual(f.service.readToday(), { ...first, status: 'stale' });
  f.setScheduleError(false); f.setNow(NOW + 240_000); f.setState('final'); await f.service.job.run();
  assert.equal(f.service.readToday().games[0].result.status, 'final');
  f.schedule[0].status = 'cancelled';
  f.setNow(NOW + 360_000); await f.service.job.run();
  assert.deepEqual(f.service.readToday().games, []);
});

test('a retained score does not attach to a moved game, changed team or premature final', async () => {
  for (const change of [{ startsAtMs: NOW - 1 }, { awayTeamId: '7' }, { homeTeam: 'SEA' }, { status: 'final' }]) {
    const f = fixture(); await f.service.job.run();
    Object.assign(f.schedule[0], change);
    f.setError(true); f.setNow(NOW + 120_000); await f.service.job.run();
    assert.equal(f.service.readToday().games[0].result, undefined);
  }
});

test('an ambiguous or invalid link target cannot appear as an empty or selectable game day', async () => {
  for (const id of ['2026020344', 'invalid']) {
    const f = fixture(2);
    f.schedule[1].id = id;
    await f.service.job.run();
    assert.equal(f.service.readToday().status, 'unavailable');
  }
});

test('only the scheduled job fetches; repeated reads and early polls are inert', async () => {
  const f = fixture();
  assert.equal(f.service.readSnapshot().status, 'unavailable');
  for (let i = 0; i < 100; i++) f.service.readSnapshot();
  assert.equal(f.stats().calls, 0);
  await f.service.job.run();
  assert.equal(f.stats().calls, 1);
  assert.equal((await f.service.job.run()).reason, 'not_due');
  f.setNow(NOW + 119_999); await f.service.job.run();
  assert.equal(f.stats().calls, 1);
  f.setNow(NOW + 120_000); await f.service.job.run();
  assert.equal(f.stats().calls, 2);
});

test('corrected snapshots replace counts rather than accumulating repeated points', async () => {
  const f = fixture(); await f.service.job.run();
  const first = f.service.readSnapshot().games[0].result;
  for (const field of [first, first.goals, first.goals[0], first.goals[0].assists]) assert.ok(Object.isFrozen(field));
  f.setGoals(3); f.setNow(NOW + 120_000); await f.service.job.run();
  f.setGoals(2); f.setNow(NOW + 240_000); await f.service.job.run();
  const snapshot = f.service.readSnapshot();
  assert.equal(snapshot.games.length, 1);
  assert.equal(first.goals.length, 1);
  assert.deepEqual(snapshot.games[0].result.goals.map(goal => goal.id), ['1', '2']);
  assert.equal(snapshot.games[0].playerGames[0].scoringStats.evenStrengthGoals, 2);
  assert.ok(Object.isFrozen(snapshot.games[0].playerGames[0].scoringStats));
});

test('failed updates retain the last valid score and identify stale data', async () => {
  const f = fixture(); await f.service.job.run();
  f.setError(true); f.setNow(NOW + 120_000);
  const result = await f.service.job.run();
  assert.equal(result.liveStatus, 'partial');
  assert.equal(f.service.readSnapshot().status, 'stale');
  assert.equal(f.service.readSnapshot().games[0].playerGames[0].scoringStats.evenStrengthGoals, 1);
  f.setError(false); f.setNow(NOW + 240_000); await f.service.job.run();
  assert.equal(f.service.readSnapshot().status, 'available');
  f.setNow(NOW + 600_001); assert.equal(f.service.readSnapshot().status, 'stale');
});

test('16 active games share one cache with at most two concurrent game fetches', async () => {
  const f = fixture(16);
  const first = f.service.job.run();
  assert.equal((await f.service.job.run()).reason, 'overlap');
  const result = await first;
  assert.equal(result.fetchedGames, 16);
  assert.equal(f.stats().maximumActive, 2);
  assert.equal(f.stats().scheduleCalls, 1);
  assert.equal(f.service.readSnapshot().games.length, 16);
});

test('final game snapshots remain available without repeatedly polling finished games', async () => {
  const f = fixture(); f.setState('final'); await f.service.job.run();
  f.setNow(NOW + 120_000); await f.service.job.run();
  assert.equal(f.stats().calls, 1);
  assert.equal(f.service.readSnapshot().games[0].state, 'final');
  f.setNow(NOW + 8 * 86_400_000); await f.service.job.run();
  assert.equal(f.service.readSnapshot().games.length, 0);
});

test('future and cancelled games do not fetch; cancellation retires a cached snapshot', async () => {
  const f = fixture(); f.schedule[0].startsAtMs = NOW + 60_000;
  await f.service.job.run(); assert.equal(f.stats().calls, 0);
  f.setNow(NOW + 60_000); await f.service.job.run(); assert.equal(f.stats().calls, 1);
  f.schedule[0].status = 'cancelled'; f.setNow(NOW + 180_000); await f.service.job.run();
  assert.equal(f.stats().calls, 1); assert.equal(f.service.readSnapshot().games.length, 0);
});

test('schedule failure is contained and never clears last valid game snapshots', async () => {
  const f = fixture(); await f.service.job.run();
  f.setNow(NOW + 120_000); f.setScheduleError(true);
  assert.equal((await f.service.job.run()).liveStatus, 'unavailable');
  assert.equal(f.service.readSnapshot().status, 'stale');
  assert.equal(f.service.readSnapshot().games.length, 1);
  assert.equal(f.stats().calls, 1);
});

test('slow failed games cannot repeatedly consume the poll budget and starve other games', async () => {
  let now = NOW;
  const attempted = [];
  const games = Array.from({ length: 16 }, (_, i) => ({ id: String(2026020344 + i), nhlSeasonKey: season, startsAtMs: NOW - 1000, status: 'live' }));
  const service = createNhlLiveStatisticsService({ nhlSeasonKey: season, clock: { nowMs: () => now },
    scheduleAdapter: { async readSchedule() { return { games }; } },
    adapter: { async readGame({ gameId }) { attempted.push(gameId); now += 20_000; await yieldEventLoop(); throw new Error('slow feed'); } } });
  for (let i = 0; i < 8; i++) { await service.job.run(); now += 120_000; }
  assert.equal(new Set(attempted.slice(0, 16)).size, 16);
  assert.equal(service.readSnapshot().status, 'unavailable');
});
