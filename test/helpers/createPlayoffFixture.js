"use strict";
const assert = require("node:assert/strict");
const { randomUUID: id } = require("node:crypto");
const Database = require("better-sqlite3");
const { resolve } = require("node:path");
const { applyMigrations, discoverMigrations } = require("../../src/infrastructure/database/migrate");
const { occurrenceSpecifications } = require("../../src/application/services/matchups/createMatchupScheduleService");
const { buildMatchupOccurrenceKey } = require("../../src/domain/matchups/matchupJobPolicy");
const { createAmigoPlayoffService } = require("../../src/application/services/matchups/createAmigoPlayoffService");
const { createMatchupStandingsService } = require("../../src/application/services/matchups/createMatchupStandingsService");
const HOUR=3600000, WEEK=168*HOUR;

function createPlayoffFixture(t,rules,first) {
  const {LEAGUE:L,SEASON:S,ORIGINAL_START,ORIGINAL_END,TEAMS:teamCount,REGULAR_WEEKS:regularWeeks}=rules;
  const scope={leagueId:L,seasonId:S};
  const db = new Database(":memory:");
  t.after(()=>db.close());
  db.pragma("foreign_keys=ON");
  const migrations = discoverMigrations({migrationsDirectory:resolve(__dirname,"../../database/migrations")});
  applyMigrations({database:db,migrations,applicationBuildId:"playoff-test",now:()=>1});
  const user=id(),member=id(),teamIds=Array.from({length:teamCount},()=>id()),source=id();
  const run=(sql,...params)=>db.prepare(sql).run(...params);
  run("INSERT INTO leagues(id,name,name_normalized,status,timezone,created_at_ms,updated_at_ms,version) VALUES(?,'Playoff Fixture','playoff fixture','active','America/Vancouver',1,1,1)",L);
  run(`INSERT INTO league_settings(league_id,salary_cap_cents,trade_deadline_at_ms,maximum_teams,active_forward_slots,active_defence_slots,bench_slots,
    maximum_bench_aav_cents,injured_reserve_slots,prospect_slots_unlimited,scoring_rule_version,standings_rule_version,created_at_ms,updated_at_ms,version)
    VALUES(?,10000,NULL,20,12,6,4,400,4,1,1,1,1,1,1)`,L);
  run(`INSERT INTO users(id,email_display,email_normalized,display_name,display_name_normalized,status,created_at_ms,updated_at_ms,version)
    VALUES(?,'playoff@example.test','playoff@example.test','Playoff Test','playoff test','active',1,1,1)`,user);
  run(`INSERT INTO seasons(id,league_id,label,nhl_season_key,status,regular_season_starts_at_ms,regular_season_ends_at_ms,
    fantasy_playoffs_start_at_ms,fantasy_playoffs_end_at_ms,created_at_ms,updated_at_ms,version)
    VALUES(?,?,'2026-27','20262027','active',?,?,?,?,1,1,1)`,S,L,first,ORIGINAL_END,ORIGINAL_START,ORIGINAL_END);
  run(`INSERT INTO league_memberships(id,league_id,user_id,permission_category,status,joined_at_ms,created_at_ms,updated_at_ms,version)
    VALUES(?,?,?,'commissioner','active',1,1,1,1)`,member,L,user);
  run("UPDATE leagues SET current_season_id=?,commissioner_membership_id=?,version=2 WHERE id=?",S,member,L);
  for (const [i,team] of teamIds.entries()) run(`INSERT INTO teams(id,league_id,name,name_normalized,status,created_at_ms,updated_at_ms,version)
    VALUES(?,?,?,?,'active',1,1,1)`,team,L,"Team "+i,"team "+i);
  for(const [n,team] of teamIds.entries()) {
    const manager=n?id():user, membership=n?id():member;
    if(n){
      const email="user"+n+"@example.test";
      run(`INSERT INTO users(id,email_display,email_normalized,display_name,display_name_normalized,status,created_at_ms,updated_at_ms,version)
        VALUES(?,?,?,?,?,'active',1,1,1)`,manager,email,email,"Manager "+n,"manager "+n);
      run(`INSERT INTO league_memberships(id,league_id,user_id,permission_category,status,joined_at_ms,created_at_ms,updated_at_ms,version)
        VALUES(?,?,?,'manager','active',1,1,1,1)`,membership,L,manager);
    }
    run(`INSERT INTO team_manager_assignments(id,league_id,team_id,user_id,membership_id,assigned_by_user_id,status,assigned_at_ms,accepted_at_ms,version)
      VALUES(?,?,?,?,?,?,'accepted',1,1,1)`,id(),L,team,manager,membership,user);
  }
  run("INSERT INTO stat_sources(id,provider,status,created_at_ms,updated_at_ms,version) VALUES(?,'nhl-completed-games','active',1,1,1)",source);
  const weeks = [];
  function finalize(weekId,end,scores) {
    const refresh=id(),snapshot=id();
    run(`INSERT INTO stat_refreshes(id,stat_source_id,nhl_season_key,source_version,status,started_at_ms,completed_at_ms,player_count,version)
      VALUES(?,?,'20262027',?,'succeeded',?,?,0,1)`,refresh,source,refresh,end-1,end);
    run(`INSERT INTO stat_snapshots(id,stat_source_id,source_refresh_id,league_id,season_id,matchup_week_id,intended_use,completeness_status,
      freshness_status,captured_at_ms,committed,created_at_ms) VALUES(?,?,?,?,?,?,'matchup_final','complete','fresh',?,1,?)`,snapshot,source,refresh,L,S,weekId,end,end);
    run("UPDATE matchup_weeks SET status='final' WHERE id=?",weekId);
    run("UPDATE matchups SET status='final' WHERE matchup_week_id=?",weekId);
    for (const g of db.prepare("SELECT * FROM matchups WHERE matchup_week_id=?").all(weekId)) {
      const result=id(),version=id();
      const [a,b]=scores||[100-teamIds.indexOf(g.home_team_id),100-teamIds.indexOf(g.away_team_id)];
      run(`INSERT INTO matchup_results(id,league_id,season_id,matchup_id,status,created_at_ms,updated_at_ms,version)
        VALUES(?,?,?,?,'pending',?,?,1)`,result,L,S,g.id,end,end);
      run(`INSERT INTO matchup_result_versions(id,league_id,season_id,matchup_result_id,version_number,home_team_id,away_team_id,
        home_score_hundredths,away_score_hundredths,outcome,source_snapshot_id,source_type,created_at_ms)
        VALUES(?,?,?,?,1,?,?,?,?,?,?,'calculated',?)`,version,L,S,result,g.home_team_id,g.away_team_id,a,b,a===b?"tie":a>b?"home_win":"away_win",snapshot,end);
      run("UPDATE matchup_results SET current_version_id=?,status='official',finalized_at_ms=? WHERE id=?",version,end,result);
    }
  }
  const policy = require("../../src/domain/matchups/matchupSchedulePolicy");
  const calendarDates = policy.defaultSeasonCalendar("20262027","America/Vancouver");
  const schedule = policy.planExplicitMatchupSchedule({...calendarDates, firstWeekStartsAtMs:first, teamIds, timeZone:"America/Vancouver", nowMs:1});
  assert.equal(schedule.weeks.length,regularWeeks+Number(rules.RETIRE_LAST_WEEK));
  for (const {sequence:i,startsAtMs:start,endsAtMs:end,pairs} of schedule.weeks) {
    const week=id();
    weeks.push(week);
    run(`INSERT INTO matchup_weeks(id,league_id,season_id,week_key,sequence,starts_at_ms,baseline_at_ms,locks_at_ms,ends_at_ms,rolls_over_at_ms,status,created_at_ms,updated_at_ms,version)
      VALUES(?,?,?,?,?,?,?,?,?,?,'scheduled',3,3,1)`,week,L,S,"regular-"+String(i).padStart(2,"0"),i,start,start+HOUR,start+16*HOUR,end,end);
    for(const {homeTeamId,awayTeamId} of pairs) run(`INSERT INTO matchups(id,league_id,season_id,matchup_week_id,home_team_id,away_team_id,
      home_team_name,away_team_name,status,created_at_ms,updated_at_ms,version) VALUES(?,?,?,?,?,?,?,?,'scheduled',3,3,1)`,
      id(),L,S,week,homeTeamId,awayTeamId,"Team "+teamIds.indexOf(homeTeamId),"Team "+teamIds.indexOf(awayTeamId));
    if (i<regularWeeks) finalize(week,end);
  }
  const operation=id(),readiness=id(),fad=id(),deadline=first-WEEK,opened=deadline-200000000;
  run(`INSERT INTO matchup_operations(id,league_id,season_id,actor_user_id,operation_type,status,started_at_ms,completed_at_ms)
    VALUES(?,?,?,?,'schedule_generate','succeeded',3,4)`,operation,L,S,user);
  run(`INSERT INTO season_matchup_schedule_generations(league_id,season_id,schedule_version,schedule_operation_id,week_one_matchup_week_id,week_one_starts_at_ms,status,created_at_ms,version)
    VALUES(?,?,1,?,?,?,'current',4,1)`,L,S,operation,weeks[0],first);
  run(`INSERT INTO free_agent_draft_readiness_operations(id,league_id,season_id,readiness_occurrence_key,trigger_kind,status,
    attempt_count,blockers_json,started_at_ms,created_at_ms,updated_at_ms,version) VALUES(?,?,?,'fad-readiness:playoff','no_draft_inaugural','running',1,'[]',?,?,?,1)`,
    readiness,L,S,opened,opened,opened);
  run(`INSERT INTO free_agent_drafts(id,league_id,season_id,readiness_operation_id,readiness_occurrence_key,first_matchup_week_id,
    current_competition_first_matchup_week_id,participating_team_count,status,setup_path,no_draft_reason,opening_authority,opened_at_ms,
    help_opens_at_ms,candidate_deadline_at_ms,first_matchup_starts_at_ms,created_at_ms,updated_at_ms,version)
    VALUES(?,?,?,?,'fad-readiness:playoff',?,?,?,'cards_open','no_draft_inaugural','fixture','system',?,?,?,?,?,?,1)`,
    fad,L,S,readiness,weeks[0],weeks[0],teamCount,opened,deadline-172800000,deadline,first,opened,opened);
  // Isolated completed draft fixture, following matchupJobFoundation. Restore the trigger before testing.
  const trigger=db.prepare("SELECT sql FROM sqlite_schema WHERE name='free_agent_drafts_forward_update'").get();
  db.exec("DROP TRIGGER free_agent_drafts_forward_update");
  run("UPDATE free_agent_drafts SET status='completed',deadline_locked_at_ms=?,allocation_completed_at_ms=?,completed_at_ms=?,updated_at_ms=?,version=version+1 WHERE id=?",
    deadline,deadline+1,first-1,first-1,fad);
  db.exec(trigger.sql);
  run("UPDATE seasons SET free_agent_draft_completed_at_ms=?,updated_at_ms=?,version=version+1 WHERE id=?",first-1,first-1,S);
  // Bind the six ordinary jobs of the final scheduled regular week before confirmation.
  for (const spec of occurrenceSpecifications(schedule.weeks.at(-1))) {
    const job=id(),key=buildMatchupOccurrenceKey({...spec,...scope,weekId:weeks.at(-1),scheduleOperationId:operation,scheduleVersion:1});
    run(`INSERT INTO job_runs(id,league_id,season_id,job_type,occurrence_key,scheduled_for_ms,status,attempt_count,created_at_ms,updated_at_ms,version,next_attempt_at_ms)
      VALUES(?,?,?,?,?,?,'pending',0,4,4,1,?)`,job,L,S,spec.jobType,key,spec.scheduledForMs,spec.scheduledForMs);
    run(`INSERT INTO matchup_schedule_job_bindings(id,league_id,season_id,job_run_id,job_type,schedule_operation_id,schedule_version,
      owning_matchup_week_id,created_at_ms,version) VALUES(?,?,?,?,?,?,1,?,4,1)`,job,L,S,job,spec.jobType,operation,weeks.at(-1));
  }
  const repository = name=>require("../../src/infrastructure/persistence/sqlite/Sqlite"+name+"Repository")["createSqlite"+name+"Repository"]({database:db,nhlSeasonKey:"20262027"});
  const standingsRepo=repository("MatchupStandings"), standings=createMatchupStandingsService({repository:standingsRepo});
  const read=repository("MatchupRead"), calendar=repository("LeagueCalendar");
  const jobs=repository("MatchupJob");
  const repo=require("../../src/infrastructure/persistence/sqlite/SqliteAmigoPlayoffRepository")
    .createSqliteAmigoPlayoffRepository({database:db,nhlSeasonKey:"20262027",matchupJobs:jobs,rules});
  let now=rules.START-2*HOUR;
  const leagueAuthorization={requireCommissioner(auth) {assert.equal(auth,user); return {actorUserId:user,authority:"commissioner"};}};
  const scoring={readAtRefresh:()=>({home:{players:[{goalDelta:2}]},away:{players:[{goalDelta:2}]}})};
  const service=createAmigoPlayoffService({repository:repo,calendar,standings,standingsRepo,read,scoring,clock:{nowMs:()=>now},leagueAuthorization,enabled:true});
  return {db,run,scope,service,repo,calendar,jobs,read,standings,scoring,weeks,finalize,set:v=>{now=v;},user,
    project:()=>service.project(scope,read.readSchedule(scope),standings.read(scope))[rules.FIELD]};
}

async function startPlayoffRuntime(t,{db,user,scope:{leagueId:L,seasonId:S}},getNow) {
  const origin="https://staging.hundoleago.com";
  const env={APP_ENV:"staging",NODE_ENV:"production",APP_BUILD_ID:"playoff-test",LOG_LEVEL:"info",
    SESSION_COOKIE_SAME_SITE:"lax",PUBLIC_FRONTEND_ORIGIN:origin,FRONTEND_ORIGINS:origin,EMAIL_DELIVERY_MODE:"capture",
    RATE_LIMIT_KEY_SECRET:"test-rate-limit-key-0123456789-0123456789",
    AUDIT_METADATA_SECRET:"test-audit-secret-0123456789-0123456789",
    ACTION_TOKEN_DELIVERY_KEY:Buffer.alloc(32,0x5a).toString("base64url")};
  const runtime=require("../../src/bootstrap/createTargetRuntime").createTargetRuntime({
    database:db,migrationsDirectory:resolve(__dirname,"../../database/migrations"),
    securityFoundations:require("../../src/bootstrap/createSecurityFoundations").createSecurityFoundations({env,now:getNow,loggerSink(){}}),
    networkSourceResolver:()=>"198.51.100.0/24",currentSeason:{label:"2026",nhlSeasonKey:"20262027"},
    matchupProcessingEnabled:true,nhlCompletedStatisticsEnabled:true,matchupProcessingLeagueIds:[L],
    nhlFetchImplementation:()=>{throw Error("No network in this fixture");}
  });
  const server=runtime.app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>server.close());
  const url="http://127.0.0.1:"+server.address().port+"/api/v1/leagues/"+L+"/seasons/"+S;
  const headers=userId=>{
    const auth=runtime.services.sessionService.issueForUser({userId});
    return {Origin:origin,"Content-Type":"application/json","Sec-Fetch-Site":"cross-site","Sec-Fetch-Mode":"cors",
      "Sec-Fetch-Dest":"empty",Cookie:runtime.transport.sessionCookie.name+"="+auth.rawSessionToken,"X-CSRF-Token":auth.rawCsrfToken};
  };
  const commissioner=headers(user);
  const manager=headers(db.prepare("SELECT user_id FROM league_memberships WHERE permission_category='manager' LIMIT 1").get().user_id);
  return {runtime,url,commissioner,manager};
}

module.exports={createPlayoffFixture,startPlayoffRuntime};
