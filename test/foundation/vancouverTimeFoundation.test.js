const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCivilDateTimeFormat, civilTimeZone, PERMANENT_PACIFIC_START_MS } = require('../../src/domain/time/vancouverTime');
const { vancouverDate } = require('../../src/daily/vancouverDate');
const { planExplicitMatchupSchedule, firstEligibleMonday, addLocalDays } = require('../../src/domain/matchups/matchupSchedulePolicy');
const { getAuctionCreationWindow } = require('../../src/domain/auctions/auctionCreationPolicy');
const { dueRealtimeInjuryOccurrence } = require('../../src/domain/players/realtimeInjurySchedule');
const { loadRealtimeInjuryConfig } = require('../../src/config/loadRealtimeInjuryConfig');
const { latestEveningOccurrence } = require('../../src/jobs/definitions/runCompletedGameStatistics');
const { createRefreshNhlTeamAssignmentsJob } = require('../../src/jobs/definitions/refreshNhlTeamAssignments');
const { auctionStartOptions, parseAuctionStart, validateAuctionStart, auctionRules } = require('../../src/daily/dailySchedule');

const at = Date.parse, zone = 'America/Vancouver', hour = 3_600_000;
function clock(instant, timeZone = zone) {
  const parts = createCivilDateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at(instant));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}

test('Vancouver preserves history and the exact March 8 transition, then stays UTC minus seven in winter', () => {
  for (const [instant, expected] of [
    ['2025-12-07T23:00Z', '2025-12-07 15:00'],
    ['2025-07-07T23:00Z', '2025-07-07 16:00'],
    ['2026-03-08T09:59Z', '2026-03-08 01:59'],
    ['2026-03-08T10:00Z', '2026-03-08 03:00'],
    ['2026-11-01T08:59Z', '2026-11-01 01:59'],
    ['2026-11-01T09:00Z', '2026-11-01 02:00'],
    ['2026-12-07T23:00Z', '2026-12-07 16:00'],
    ['2027-03-14T09:30Z', '2027-03-14 02:30'],
  ]) assert.equal(clock(instant), expected, instant);
  assert.equal(civilTimeZone(zone, PERMANENT_PACIFIC_START_MS - 1), zone);
  assert.equal(civilTimeZone(zone, PERMANENT_PACIFIC_START_MS), 'Etc/GMT+7');
});

test('other named zones, explicit fixed offsets and invalid inputs retain Intl behavior', () => {
  for (const timeZone of ['America/Los_Angeles', 'America/New_York', 'UTC', 'Etc/GMT+8']) {
    const options = { timeZone, dateStyle: 'full', timeStyle: 'long' };
    const stable = createCivilDateTimeFormat('en-CA', options), native = new Intl.DateTimeFormat('en-CA', options);
    for (const instant of ['2026-12-07T23:00Z', '2027-03-14T10:00Z', '2025-11-02T09:00Z']) {
      assert.equal(stable.format(at(instant)), native.format(at(instant)));
      assert.deepEqual(stable.formatToParts(new Date(instant)), native.formatToParts(new Date(instant)));
    }
  }
  assert.throws(() => createCivilDateTimeFormat('en', { timeZone: 'Invalid/Zone' }), RangeError);
  assert.throws(() => createCivilDateTimeFormat('en', { timeZone: zone }).format(NaN), RangeError);
});

test('Daily and league day selection agree at Vancouver midnight on both sides of the policy cutoff', () => {
  for (const [instant, expected] of [
    ['2026-01-05T07:59:59Z', '2026-01-04'], ['2026-01-05T08:00Z', '2026-01-05'],
    ['2026-12-07T06:59:59Z', '2026-12-06'], ['2026-12-07T07:00Z', '2026-12-07'],
  ]) assert.equal(vancouverDate(at(instant)), expected);
});

test('new matchup weeks lock at Monday 16:00 and keep midnight boundaries through future former DST dates', () => {
  const input = {
    teamIds: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
    nhlSeasonKey: '20262027', nhlRegularSeasonStartsAtMs: at('2026-10-01T07:00Z'),
    nhlRegularSeasonEndsAtMs: at('2027-04-12T07:00Z'), fantasyPlayoffsStartAtMs: at('2027-03-15T07:00Z'),
    fantasyPlayoffsEndAtMs: at('2027-04-12T07:00Z'), firstWeekStartsAtMs: at('2026-10-05T07:00Z'),
    timeZone: zone, nowMs: at('2026-09-01T07:00Z'),
  };
  const before = JSON.stringify(input), plan = planExplicitMatchupSchedule(input);
  for (const date of ['2026-10-26', '2026-12-07', '2026-12-14', '2027-03-08']) {
    const week = plan.weeks.find(row => row.startsAtMs === at(`${date}T07:00Z`));
    assert.ok(week, date);
    assert.equal(week.baselineAtMs, at(`${date}T08:00Z`));
    assert.equal(week.locksAtMs, at(`${date}T23:00Z`));
    assert.equal(week.endsAtMs - week.startsAtMs, 168 * hour);
  }
  assert.equal(JSON.stringify(input), before);
  const la = firstEligibleMonday(at('2027-03-08T12:00Z'), 'America/Los_Angeles');
  assert.equal(addLocalDays(la, 7, 'America/Los_Angeles') - la, 167 * hour);
  const historical = firstEligibleMonday(at('2026-03-02T12:00Z'), zone);
  assert.equal(addLocalDays(historical, 7, zone) - historical, 167 * hour);
});

test('new weekly and custom auctions use Vancouver civil deadlines while preserving elapsed cutoffs', () => {
  for (const date of ['2026-12-07', '2027-03-08']) {
    const window = getAuctionCreationWindow({ nowMs: at(`${date}T18:00Z`), timeZone: zone });
    assert.equal(window.opensAtMs, at(`${date}T07:00Z`));
    assert.equal(window.bidClosesAtMs - window.opensAtMs, (6 * 24 + 16) * hour);
    assert.equal(window.nextOpensAtMs - window.opensAtMs, 168 * hour);
    assert.equal(getAuctionCreationWindow({ nowMs: window.newAuctionCutoffAtMs, timeZone: zone }).canStart, false);
  }
  const options = { nowMs: at('2027-03-10T12:00Z'), schedule: { closeWeekday: 6, closeMinuteOfDay: 150, creationCutoffMinutes: 90 } };
  const vancouver = getAuctionCreationWindow({ ...options, timeZone: zone });
  assert.equal(vancouver.bidClosesAtMs, at('2027-03-14T09:30Z'));
  assert.equal(vancouver.bidClosesAtMs - vancouver.newAuctionCutoffAtMs, 90 * 60_000);
  // Los Angeles still shifts the nonexistent 02:30 spring clock forward.
  assert.equal(getAuctionCreationWindow({ ...options, timeZone: 'America/Los_Angeles' }).bidClosesAtMs, at('2027-03-14T10:30Z'));
});

test('statistics morning/evening slots and the NHL-team job use the same permanent Vancouver clock', async () => {
  for (const [now, expected, times] of [
    ['2026-12-07T15:01Z', '2026-12-07T15:00Z', [480]],
    ['2026-12-08T01:01Z', '2026-12-08T01:00Z'],
    ['2026-12-08T03:01Z', '2026-12-08T03:00Z'],
    ['2026-12-08T05:01Z', '2026-12-08T05:00Z'],
    ['2026-12-08T06:46Z', '2026-12-08T06:45Z'],
    ['2026-01-05T16:01Z', '2026-01-05T16:00Z', [480]],
  ]) assert.equal(latestEveningOccurrence(at(now), times), at(expected));
  let claim;
  const job = createRefreshNhlTeamAssignmentsJob({
    repository: { claim(value) { claim = value; return null; }, assertLease() {}, complete() {} },
    teamRepository: { readPlayers() {}, applyAssignments() {} }, provider: { fetchAssignments() {} },
    nhlSeasonKey: '20262027', clock: { nowMs: () => at('2026-12-07T15:01Z') }, logger: { error() {} },
  });
  assert.equal((await job.run()).status, 'skipped');
  assert.equal(claim.scheduledForMs, at('2026-12-07T15:00Z'));
  assert.equal(claim.occurrenceKey, `20262027:${claim.scheduledForMs}`);
});

test('injury defaults follow Vancouver 13:00 and 23:30 without changing explicit other-zone configuration', () => {
  assert.equal(loadRealtimeInjuryConfig({}).timeZone, zone);
  assert.equal(loadRealtimeInjuryConfig({ REALTIME_INJURY_TIME_ZONE: 'Etc/GMT+8' }).timeZone, 'Etc/GMT+8');
  for (const [instant, expected] of [['2026-12-07T20:00Z', '13:00'], ['2026-12-08T06:30Z', '23:30']]) {
    const slot = dueRealtimeInjuryOccurrence(at(instant));
    assert.equal(slot.time, expected);
    assert.equal(slot.timeZone, zone);
    assert.equal(slot.scheduledAtMs, at(instant));
  }
  assert.equal(dueRealtimeInjuryOccurrence(at('2026-12-07T21:00Z')), null);
  assert.equal(dueRealtimeInjuryOccurrence(at('2026-12-07T21:00Z'), { timeZone: 'Etc/GMT+8' }).time, '13:00');
});

test('Daily auction durations, bid clocks and explicit-offset instants stay elapsed and unchanged', () => {
  const now = at('2026-12-07T20:00Z'), firstGameAt = at('2026-12-07T23:00Z');
  for (const [format, minutes, seconds, interval] of [['standard', 30, 120, 15], ['rapid', 10, 60, 5]]) {
    assert.deepEqual(auctionRules({ auctionFormat: format }), { minutes, seconds, interval });
    const options = auctionStartOptions('2026-12-07', firstGameAt, now, format);
    const start = parseAuctionStart(options.at(-1), format);
    assert.equal(start + minutes * 60_000, firstGameAt);
    assert.doesNotThrow(() => validateAuctionStart(start, { firstGameAt }, now, format));
    assert.equal(parseAuctionStart('2026-12-07T15:00:00-08:00', format), firstGameAt);
  }
});
