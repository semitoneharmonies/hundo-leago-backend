"use strict";

const { randomUUID } = require("node:crypto");
const { AMIGO, PLAYOFF_RULES, ZONE, ensure } = require("../../../domain/matchups/amigoPlayoffs");
const { buildMatchupOccurrenceKey } = require("../../../domain/matchups/matchupJobPolicy");
const { occurrenceSpecifications } = require("../../../application/services/matchups/createMatchupScheduleService");
const { digest } = require("../../../domain/leagues/leagueCommunicationPolicy");
const calendar = require("../../../domain/leagues/leagueCalendarPolicy");
const { resolveSqliteLeagueOutboxWriter } = require("./SqliteLeagueOutboxWriter");
const { readPlayoffSchedule } = require("./readAmigoRetiredWeek");
const { createSocketEventMetadata, createEmptySocketRelated } = require("../../../domain/leagues/socketInvalidation");

function createSqliteAmigoPlayoffRepository({ database: db, matchupJobs, leagueOutboxWriter, leagueIds, nhlSeasonKey, rules = AMIGO }) {
  ensure(PLAYOFF_RULES.includes(rules), "MISSING");
  const { LEAGUE, SEASON, TEAMS, QUALIFIERS, REGULAR_WEEKS, START, END, ORIGINAL_START, ORIGINAL_END,
    WINDOWS, RETIRE_LAST_WEEK } = rules;
  const allowed = (!leagueIds || leagueIds.includes(LEAGUE)) && nhlSeasonKey === "20262027";
  const outbox = resolveSqliteLeagueOutboxWriter({database:db, leagueOutboxWriter});
  const one = (sql, ...args) => db.prepare(sql).get(LEAGUE, SEASON, ...args);
  const rows = (sql, ...args) => db.prepare(sql).all(LEAGUE, SEASON, ...args);
  const operation = type => {
    const row = one("SELECT metadata_json FROM matchup_operations WHERE league_id=? AND season_id=? AND operation_type=? AND status='succeeded'", type);
    return row && JSON.parse(row.metadata_json);
  };
  function record(type, metadata, now, weekId = null, actorId = null) {
    db.prepare(`INSERT INTO matchup_operations (id,league_id,season_id,matchup_week_id,actor_user_id,operation_type,
      status,metadata_json,started_at_ms,completed_at_ms) VALUES (?,?,?,?,?,?,'succeeded',?,?,?)`)
      .run(randomUUID(),LEAGUE,SEASON,weekId,actorId,type,JSON.stringify(metadata),now,now);
  }
  const generation = () => one(`SELECT g.schedule_operation_id AS scheduleOperationId,g.schedule_version AS scheduleVersion
    FROM season_matchup_schedule_generations g JOIN seasons s ON s.id=g.season_id AND s.league_id=g.league_id
    JOIN free_agent_drafts f ON f.league_id=g.league_id AND f.season_id=g.season_id AND f.status='completed'
      AND f.completed_at_ms=s.free_agent_draft_completed_at_ms AND f.current_competition_first_matchup_week_id=g.week_one_matchup_week_id
    JOIN leagues l ON l.id=g.league_id AND l.current_season_id=g.season_id
    WHERE g.league_id=? AND g.season_id=? AND g.status='current' AND l.status='active' AND s.status='active'
      AND l.timezone=? AND s.nhl_season_key='20262027'
      AND NOT EXISTS(SELECT 1 FROM league_freezes WHERE league_id=l.id AND status='active')`, ZONE);
  const teams = () => db.prepare("SELECT id,name FROM teams WHERE league_id=? AND status='active' ORDER BY id").all(LEAGUE);
  const allGames = weekId => rows("SELECT * FROM matchups WHERE league_id=? AND season_id=? AND matchup_week_id=? ORDER BY id",weekId);
  const configured = () => operation("playoff_configured");
  function review(calendarRepo, actorId, now) {
    const s = calendarRepo.state(LEAGUE);
    const gen = generation();
    ensure(allowed && gen && s.season?.id === SEASON && !s.playoffsConfigured && now < START &&
      s.season.fantasy_playoffs_start_at_ms === ORIGINAL_START && s.season.fantasy_playoffs_end_at_ms === ORIGINAL_END &&
      s.weeks.length === REGULAR_WEEKS + Number(RETIRE_LAST_WEEK) && s.weeks.every((w,i) => w.sequence === i+1 && w.week_key === "regular-" + String(i+1).padStart(2,"0")) &&
      s.weeks[REGULAR_WEEKS-1].ends_at_ms === START && s.weeks[REGULAR_WEEKS-1].rolls_over_at_ms === START);
    const roster = teams();
    ensure(roster.length === TEAMS);
    if (!RETIRE_LAST_WEEK) {
      // The four-team bracket follows the complete schedule. No bye or
      // cancelled fixture can silently reduce the qualifying workload.
      const fixtures = rows("SELECT matchup_week_id,home_team_id,away_team_id,status FROM matchups WHERE league_id=? AND season_id=?");
      ensure(fixtures.length === REGULAR_WEEKS * TEAMS / 2);
      for (const week of s.weeks) {
        const weekGames = fixtures.filter(g=>g.matchup_week_id === week.id);
        const participants = new Set(weekGames.flatMap(g=>[g.home_team_id,g.away_team_id]));
        ensure(week.status !== "cancelled" && weekGames.length === TEAMS/2 &&
          weekGames.every(g=>g.status !== "cancelled") && roster.every(t=>participants.has(t.id)));
      }
    }
    const retired = s.weeks[REGULAR_WEEKS];
    let jobs = [], games = [];
    if (retired) {
      games = allGames(retired.id);
      const participants = new Set(games.flatMap(g => [g.home_team_id, g.away_team_id]));
      jobs = s.jobs.filter(job => job.weekId === retired.id);
      ensure(retired.status === "scheduled" && retired.starts_at_ms === START && retired.ends_at_ms === ORIGINAL_START &&
        !s.lockedWeekIds.includes(retired.id) && !s.resultWeekIds.includes(retired.id) &&
        !one("SELECT 1 FROM stat_snapshots WHERE league_id=? AND season_id=? AND matchup_week_id=?",retired.id) &&
        !one("SELECT 1 FROM matchup_operations WHERE league_id=? AND season_id=? AND matchup_week_id=?",retired.id) &&
        games.length === 6 && games.every(g=>g.status === "scheduled") && roster.every(t=>participants.has(t.id)) &&
        jobs.length === 6 && jobs.every(j => j.status === "pending" && j.attempt_count === 0 &&
          [j.lease_owner,j.lease_token,j.lease_expires_at_ms,j.started_at_ms,j.completed_at_ms,j.result_json,j.last_error_code].every(v=>v===null)));
      for (const spec of occurrenceSpecifications(WINDOWS[0])) {
        const key = buildMatchupOccurrenceKey({ ...spec, ...gen, leagueId:LEAGUE, seasonId:SEASON, weekId:retired.id });
        ensure(jobs.some(j=>j.job_type===spec.jobType && j.scheduled_for_ms===spec.scheduledForMs && j.occurrence_key===key));
      }
    }
    const before = calendar.calendar(s);
    const schedule = {...s, weeks:s.weeks.slice(0,REGULAR_WEEKS)};
    const plan = calendar.plan(schedule, {
      calendar:{...before.calendar, fantasyPlayoffsStartAtMs:START, fantasyPlayoffsEndAtMs:END},
      weeks:[], reason:rules.NAME + " playoffs · top " + QUALIFIERS + " qualify after Week " + REGULAR_WEEKS +
        (RETIRE_LAST_WEEK ? ". Reseed after each round." : ". Semifinals 1 vs 4 and 2 vs 3, then a two-week final.") +
        " Exclude April 5–10 from scoring."
    },now);
    plan.before = before;
    const hash = digest({actorId, s, gen, roster, games, plan, windows:WINDOWS});
    return {s, gen, retired, jobs, games, plan, hash};
  }
  function activate(calendarRepo, preview, actor, key, requestHash, now) {
    const { s, gen, retired, jobs, games, plan } = preview;
    if (retired) {
      const skip = db.prepare(`UPDATE job_runs SET status='skipped',next_attempt_at_ms=NULL,updated_at_ms=?,version=version+1
        WHERE league_id=? AND season_id=? AND id=? AND version=? AND status='pending' AND attempt_count=0`);
      for (const j of jobs) ensure(skip.run(now,LEAGUE,SEASON,j.id,j.version).changes === 1);
      ensure(db.prepare(`UPDATE matchups SET status='cancelled',updated_at_ms=?,version=version+1
        WHERE league_id=? AND season_id=? AND matchup_week_id=? AND status='scheduled'`).run(now,LEAGUE,SEASON,retired.id).changes === 6);
      ensure(db.prepare(`UPDATE matchup_weeks SET status='cancelled',updated_at_ms=?,version=version+1
        WHERE league_id=? AND season_id=? AND id=? AND status='scheduled'`).run(now,LEAGUE,SEASON,retired.id).changes === 1);
    }
    const {id} = calendarRepo.apply({state:s, plan, actorUserId:actor.actorUserId, authority:actor.authority,
      clientKey:key, requestHash, nowMs:now});
    record("playoff_configured", {id, gen, qualifiers:QUALIFIERS, start:START, end:END,
      retiredWeekId:retired?.id || null, pairings:games.map(g=>g.id), skippedJobs:jobs.map(j=>j.id)}, now, null, actor.actorUserId);
    return id;
  }
  function publish(now) {
    const row = db.prepare("UPDATE seasons SET version=version+1,updated_at_ms=? WHERE league_id=? AND id=? RETURNING version")
      .get(now,LEAGUE,SEASON);
    outbox.write({id:randomUUID(),leagueId:LEAGUE,eventType:"standings.changed",aggregateType:"season",aggregateId:SEASON,
      payload:createSocketEventMetadata({eventType:"standings.changed",version:row.version,reasonCode:"standings_changed",
        occurredAtMs:now,related:createEmptySocketRelated()}),occurredAtMs:now,audiences:[{kind:"league"}]});
  }
  function schedule({window:w, pairs, seeds, now, gen, resultSetHash, priorVersions, goalEvidence}) {
    const weekId = randomUUID();
    db.prepare(`INSERT INTO matchup_weeks (id,league_id,season_id,week_key,sequence,starts_at_ms,baseline_at_ms,locks_at_ms,
      ends_at_ms,rolls_over_at_ms,status,created_at_ms,updated_at_ms,version) VALUES (?,?,?,?,?,?,?,?,?,?,'scheduled',?,?,1)`)
      .run(weekId,LEAGUE,SEASON,w.weekKey,w.sequence,w.startsAtMs,w.baselineAtMs,w.locksAtMs,w.endsAtMs,w.rollsOverAtMs,now,now);
    const insert = db.prepare(`INSERT INTO matchups (id,league_id,season_id,matchup_week_id,home_team_id,away_team_id,
      home_team_name,away_team_name,status,created_at_ms,updated_at_ms,version) VALUES (?,?,?,?,?,?,?,?,'scheduled',?,?,1)`);
    for(const [a,b] of pairs) {
      const home = seeds[a-1], away = seeds[b-1];
      insert.run(randomUUID(),LEAGUE,SEASON,weekId,home.id,away.id,home.name,away.name,now,now);
    }
    for (const spec of occurrenceSpecifications(w)) {
      const runId = randomUUID();
      const key = buildMatchupOccurrenceKey({...spec,...gen,leagueId:LEAGUE,seasonId:SEASON,weekId});
      matchupJobs.schedule({...gen,runId,bindingId:runId,leagueId:LEAGUE,seasonId:SEASON,weekId,owningMatchupId:null,
        jobType:spec.jobType,scheduledForMs:spec.scheduledForMs,occurrenceKey:key,nowMs:now});
    }
    record(w.weekKey,{weekId,seeds,pairs,resultSetHash,priorVersions,goalEvidence},now,weekId);
    publish(now);
  }
  function finish({winner, seeds, now, priorVersions, goalEvidence}) {
    record("playoff_champion",{teamId:seeds[winner-1].id,seed:winner,priorVersions,goalEvidence},now);
    publish(now);
  }
  function canProcess(config) {
    const season = one("SELECT fantasy_playoffs_start_at_ms AS start, fantasy_playoffs_end_at_ms AS end FROM seasons WHERE league_id=? AND id=?");
    const bracket = readPlayoffSchedule(db,LEAGUE,SEASON);
    return allowed && season?.start === START && season.end === END && config.qualifiers === QUALIFIERS &&
      config.start === START && config.end === END && bracket !== null &&
      bracket.retiredWeekId === config.retiredWeekId && digest(generation() || null) === digest(config.gen);
  }
  return { rules, allowed, configured, operation, teams, review, activate, schedule, finish, canProcess,
    transaction:fn=>db.transaction(fn).immediate() };
}
module.exports = { createSqliteAmigoPlayoffRepository };
