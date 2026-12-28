"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID: id } = require("node:crypto");
const Database = require("better-sqlite3");
const { resolve } = require("node:path");
const { applyMigrations, discoverMigrations } = require("../../src/infrastructure/database/migrate");
const { LEAGUE:L, SEASON:S, START, END, ORIGINAL_START, ORIGINAL_END, WINDOWS, QUALIFIERS, REGULAR_WEEKS,
  pairings, advance } = require("../../src/domain/matchups/amigoPlayoffs");
const { occurrenceSpecifications } = require("../../src/application/services/matchups/createMatchupScheduleService");
const { buildMatchupOccurrenceKey } = require("../../src/domain/matchups/matchupJobPolicy");
const { createAmigoPlayoffService } = require("../../src/application/services/matchups/createAmigoPlayoffService");
const { createMatchupStandingsService } = require("../../src/application/services/matchups/createMatchupStandingsService");
const scope = {leagueId:L, seasonId:S};
const HOUR=3600000, WEEK=168*HOUR;
const first = Date.parse("2026-09-29T07:00:00Z");

function fixture(t) {
  const db = new Database(":memory:");
  t.after(()=>db.close());
  db.pragma("foreign_keys=ON");
  const migrations = discoverMigrations({migrationsDirectory:resolve(__dirname,"../../database/migrations")});
  applyMigrations({database:db,migrations,applicationBuildId:"amigo-playoff-test",now:()=>1});
  const user=id(),member=id(),teamIds=Array.from({length:12},idSafe),source=id();
  function idSafe(){return id();}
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
  const schedule = policy.planExplicitMatchupSchedule({...calendarDates, teamIds, timeZone:"America/Vancouver", nowMs:1});
  assert.equal(schedule.weeks.length,22);
  for (const {sequence:i,startsAtMs:start,endsAtMs:end} of schedule.weeks) {
    const week=id();
    weeks.push(week);
    run(`INSERT INTO matchup_weeks(id,league_id,season_id,week_key,sequence,starts_at_ms,baseline_at_ms,locks_at_ms,ends_at_ms,rolls_over_at_ms,status,created_at_ms,updated_at_ms,version)
      VALUES(?,?,?,?,?,?,?,?,?,?,'scheduled',3,3,1)`,week,L,S,"regular-"+String(i).padStart(2,"0"),i,start,start+HOUR,start+16*HOUR,end,end);
    for(let j=0;j<6;j++) run(`INSERT INTO matchups(id,league_id,season_id,matchup_week_id,home_team_id,away_team_id,
      home_team_name,away_team_name,status,created_at_ms,updated_at_ms,version) VALUES(?,?,?,?,?,?,?,?,'scheduled',3,3,1)`,
      id(),L,S,week,teamIds[j],teamIds[11-j],"Team "+j,"Team "+(11-j));
    if (i<REGULAR_WEEKS) finalize(week,end);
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
    VALUES(?,?,?,?,'fad-readiness:playoff',?,?,12,'cards_open','no_draft_inaugural','fixture','system',?,?,?,?,?,?,1)`,
    fad,L,S,readiness,weeks[0],weeks[0],opened,deadline-172800000,deadline,first,opened,opened);
  // Isolated completed draft fixture, following matchupJobFoundation. Restore the trigger before testing.
  const trigger=db.prepare("SELECT sql FROM sqlite_schema WHERE name='free_agent_drafts_forward_update'").get();
  db.exec("DROP TRIGGER free_agent_drafts_forward_update");
  run("UPDATE free_agent_drafts SET status='completed',deadline_locked_at_ms=?,allocation_completed_at_ms=?,completed_at_ms=?,updated_at_ms=?,version=version+1 WHERE id=?",
    deadline,deadline+1,first-1,first-1,fad);
  db.exec(trigger.sql);
  run("UPDATE seasons SET free_agent_draft_completed_at_ms=?,updated_at_ms=?,version=version+1 WHERE id=?",first-1,first-1,S);
  if (REGULAR_WEEKS===21) for (const spec of occurrenceSpecifications(WINDOWS[0])) {
    const job=id(),key=buildMatchupOccurrenceKey({...spec,...scope,weekId:weeks[21],scheduleOperationId:operation,scheduleVersion:1});
    run(`INSERT INTO job_runs(id,league_id,season_id,job_type,occurrence_key,scheduled_for_ms,status,attempt_count,created_at_ms,updated_at_ms,version,next_attempt_at_ms)
      VALUES(?,?,?,?,?,?,'pending',0,4,4,1,?)`,job,L,S,spec.jobType,key,spec.scheduledForMs,spec.scheduledForMs);
    run(`INSERT INTO matchup_schedule_job_bindings(id,league_id,season_id,job_run_id,job_type,schedule_operation_id,schedule_version,
      owning_matchup_week_id,created_at_ms,version) VALUES(?,?,?,?,?,?,1,?,4,1)`,job,L,S,job,spec.jobType,operation,weeks[21]);
  }
  const repository = name=>require("../../src/infrastructure/persistence/sqlite/Sqlite"+name+"Repository")["createSqlite"+name+"Repository"]({database:db,nhlSeasonKey:"20262027"});
  const standingsRepo=repository("MatchupStandings"), standings=createMatchupStandingsService({repository:standingsRepo});
  const read=repository("MatchupRead"), calendar=repository("LeagueCalendar");
  const jobs=repository("MatchupJob");
  const repo=require("../../src/infrastructure/persistence/sqlite/SqliteAmigoPlayoffRepository")
    .createSqliteAmigoPlayoffRepository({database:db,nhlSeasonKey:"20262027",matchupJobs:jobs});
  let now=START-2*HOUR;
  const leagueAuthorization={requireCommissioner(auth) {assert.equal(auth,user); return {actorUserId:user,authority:"commissioner"};}};
  const scoring={readAtRefresh:()=>({home:{players:[{goalDelta:2}]},away:{players:[{goalDelta:2}]}})};
  const service=createAmigoPlayoffService({repository:repo,calendar,standings,standingsRepo,read,scoring,clock:{nowMs:()=>now},leagueAuthorization,enabled:true});
  return {db,run,scope,service,repo,calendar,jobs,read,standings,scoring,weeks,finalize,set:v=>{now=v;},user,
    project:()=>service.project(scope,read.readSchedule(scope),standings.read(scope)).playoffs};
}

test("Amigo Leago configuration is reviewed, atomic and once-only. The bracket uses official results and ordinary jobs", t=>{
  const {db,service,project,user,calendar,read,weeks,set,standings,finalize,jobs,repo,scoring}=fixture(t);
  const changes=()=>db.prepare("SELECT total_changes() n").get().n;
  const args={...scope,authenticated:user,input:{confirmed:false}};
  const before=changes();
  assert.equal(project().status,"proposed");
  const retiredScope={...scope,weekId:weeks[21]};
  const retiredGame={...retiredScope,matchupId:read.readWeek(retiredScope).matchups[0].id};
  assert.equal(read.readMatchup(retiredGame).matchup.status,"scheduled");
  assert.throws(()=>service.configure({...args,authenticated:null}));
  assert.throws(()=>service.configure({...args,leagueId:id()}));
  const preview=service.configure(args);
  assert.equal(preview.retiredJobs,6);
  assert.equal(preview.retiredPairings,6);
  assert.equal(changes(),before);
  const command={...args,input:{confirmed:true,previewHash:preview.previewHash},idempotencyKey:id()};
  assert.throws(()=>service.configure({...command,input:{...command.input,previewHash:"0".repeat(64)}}));
  assert.equal(changes(),before);
  const confirmation=service.configure(command);
  assert.equal(service.configure(command).id,confirmation.id);
  assert.equal(project().status,"scheduled");
  assert.equal(calendar.state(L).weeks.length,REGULAR_WEEKS);
  assert.equal(read.readWeek(retiredScope),null);
  assert.equal(read.readMatchup(retiredGame),null);
  assert.equal(read.readSchedule(scope).matchups.length,REGULAR_WEEKS*6);
  assert.equal(calendar.state(L).season.fantasy_playoffs_start_at_ms,START);
  assert.equal(calendar.state(L).season.fantasy_playoffs_end_at_ms,END);
  if(REGULAR_WEEKS===21) {
    assert.equal(db.prepare("SELECT count(*) n FROM matchups WHERE status='cancelled' AND matchup_week_id=?").get(weeks[21]).n,6);
    assert.equal(db.prepare("SELECT count(*) n FROM job_runs WHERE status='skipped'").get().n,6);
  }
  set(START-1);service.tick();
  assert.equal(read.readSchedule(scope).weeks.length,REGULAR_WEEKS);
  set(START);service.tick();
  assert.equal(project().status,"awaiting_results");
  finalize(weeks[REGULAR_WEEKS-1],START);
  const regular=standings.read(scope);
  assert.equal(regular.resultSetStatus,"complete");
  for(const [index,w] of WINDOWS.entries()) {
    set(w.startsAtMs);
    service.tick();service.tick();
    const week=read.readSchedule(scope).weeks.at(-1);
    assert.equal(week.week_key,w.weekKey);
    assert.equal(week.locks_at_ms,w.startsAtMs+16*HOUR);
    assert.equal(db.prepare("SELECT count(*) n FROM matchup_schedule_job_bindings WHERE owning_matchup_week_id=?").get(week.id).n,6);
    assert.equal(jobs.listDue({nowMs:w.startsAtMs,limit:100}).filter(row=>row.occurrence_key.includes(week.id)).length,1);
    const round=project().windows[index];
    assert.equal(round.status,"scheduled");
    assert.deepEqual(round.games.map(g=>[g.home,g.away]),w.key==="quarterfinal"?[[1,8],[2,7],[3,6],[4,5]]
      :w.key==="semifinal"?[[1,4],[2,3]]:[[1,2]]);
    finalize(week.id,w.endsAtMs,w.key==="final-1"?[550,500]:w.key==="final-2"?[150,200]:w.key==="quarterfinal"?[400,400]:[400,300]);
    assert.deepEqual(standings.read(scope).rows,regular.rows);
    set(w.endsAtMs-1);service.tick();
    assert.equal(read.readSchedule(scope).weeks.length,REGULAR_WEEKS+index+1);
  }
  set(END);service.tick();service.tick();
  scoring.readAtRefresh=()=>assert.fail("Decided ties must use the recorded goal evidence");
  assert.equal(Object.keys(repo.operation("playoff-semifinal").goalEvidence).length,4);
  assert.equal(Object.keys(repo.operation("playoff_champion").goalEvidence).length,2);
  assert.equal(project().champion,1);
  assert.deepEqual(project().finalTotal,{home:700,away:700});
  assert.equal(db.prepare("SELECT count(*) n FROM matchup_operations WHERE operation_type='playoff_champion'").get().n,1);
  assert.deepEqual(db.pragma("foreign_key_check"),[]);
});

test("an attempted occurrence prevents retirement and an unrelated cancellation remains visible",t=>{
  const {db,user,service,read,weeks,calendar,standings,run}=fixture(t);
  const scoring=require("../../src/infrastructure/persistence/sqlite/SqliteLeagueScoringRepository")
    .createSqliteLeagueScoringRepository({database:db});
  const args={...scope,authenticated:user,input:{confirmed:false}};
  const {previewHash}=service.configure(args);
  run("UPDATE job_runs SET attempt_count=1 WHERE id=(SELECT id FROM job_runs LIMIT 1)");
  assert.throws(()=>service.configure({...args,input:{confirmed:true,previewHash},idempotencyKey:id()}),{code:"MATCHUP_PLAYOFF_CONFLICT"});
  assert.equal(db.prepare("SELECT count(*) n FROM job_runs WHERE status='skipped'").get().n,0);
  assert.equal(calendar.state(L).season.fantasy_playoffs_start_at_ms,ORIGINAL_START);
  run("UPDATE matchup_weeks SET status='cancelled' WHERE id=?",weeks[21]);
  assert.equal(calendar.state(L).weeks.length,22);
  assert.equal(scoring.state(L).weeks.length,22);
  assert.equal(read.readWeek({...scope,weekId:weeks[21]}).week.status,"cancelled");
  assert.equal(read.readSchedule(scope).weeks.length,22);
  assert.equal(standings.read(scope).expectedWeekCount,22);
});

test("the actual league HTTP and scheduler boundaries require commissioner, CSRF, reviewed scope and current dates", async t=>{
  const {db,user,finalize,weeks}=fixture(t);
  let now=START-2*HOUR;
  const origin="https://staging.hundoleago.com";
  const env={APP_ENV:"staging",NODE_ENV:"production",APP_BUILD_ID:"amigo-playoff-test",LOG_LEVEL:"info",
    SESSION_COOKIE_SAME_SITE:"lax",PUBLIC_FRONTEND_ORIGIN:origin,FRONTEND_ORIGINS:origin,EMAIL_DELIVERY_MODE:"capture",
    RATE_LIMIT_KEY_SECRET:"test-rate-limit-key-0123456789-0123456789",
    AUDIT_METADATA_SECRET:"test-audit-secret-0123456789-0123456789",
    ACTION_TOKEN_DELIVERY_KEY:Buffer.alloc(32,0x5a).toString("base64url")};
  const runtime=require("../../src/bootstrap/createTargetRuntime").createTargetRuntime({
    database:db,migrationsDirectory:resolve(__dirname,"../../database/migrations"),
    securityFoundations:require("../../src/bootstrap/createSecurityFoundations").createSecurityFoundations({env,now:()=>now,loggerSink(){}}),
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
  const post=(h,body={confirmed:false})=>fetch(url+"/playoffs",{method:"POST",headers:h,body:JSON.stringify(body)});
  assert.equal((await post(manager)).status,403);
  assert.equal((await post({...commissioner,"X-CSRF-Token":"invalid"})).status,403);
  const before=db.serialize();
  const review=await post(commissioner);
  assert.equal(review.status,200,JSON.stringify(await review.clone().json()));
  const {previewHash}= (await review.json()).data;
  assert.equal(db.serialize().equals(before),true);
  const input={confirmed:true,previewHash};
  assert.equal((await post(commissioner,input)).status,400);
  const confirm={...commissioner,"Idempotency-Key":"amigo-playoffs:test-key"};
  const oldWeek=url+"/matchup-weeks/"+weeks[21];
  const oldGame=oldWeek+"/matchups/"+db.prepare("SELECT id FROM matchups WHERE matchup_week_id=? LIMIT 1").get(weeks[21]).id;
  const saved=await post(confirm,input);
  assert.equal(saved.status,200,JSON.stringify(await saved.clone().json()));
  assert.equal((await (await post(confirm,input)).json()).data.replayed,true);
  assert.equal((await fetch(oldWeek,{headers:manager})).status,404);
  assert.equal((await fetch(oldGame,{headers:manager})).status,404);
  const get=async path=> (await (await fetch(url+path,{headers:manager})).json()).data;
  assert.equal((await get("/standings")).playoffs.configured,true);
  assert.equal((await get("/matchup-weeks")).weeks.length,21);
  now=START;
  finalize(weeks[20],now);
  await runtime.services.league.matchupOccurrenceJob.run();
  const week=(await get("/matchup-weeks/current")).week;
  assert.equal(week.weekKey,"playoff-quarterfinal");
  assert.equal(week.matchups.length,4);
});

test("reseed the highest remaining team against the lowest and use summed scores for the championship",()=>{
  assert.deepEqual(pairings([5,3,2,8]),[[2,8],[3,5]]);
  assert.deepEqual(advance(WINDOWS.at(-1),[{home:2,away:5,homeScore:90,awayScore:51}],{homeScore:10,awayScore:50}),[5]);
});

test("more goals break ties before the original higher seed, including across both weeks",()=>{
  const game={home:2,away:8,homeScore:500,awayScore:500,homeGoals:7,awayGoals:8};
  assert.deepEqual(advance(WINDOWS[0],[game]),[8]);
  assert.deepEqual(advance(WINDOWS[0],[{...game,awayGoals:7}]),[2]);
  assert.deepEqual(advance(WINDOWS.at(-1),[game],{...game,homeGoals:9}),[2]);
  assert.deepEqual(advance(WINDOWS.at(-1),[game],{...game,homeGoals:8}),[8]);
  assert.throws(()=>advance(WINDOWS[0],[{...game,awayGoals:null}]));
});

test("Amigo management ignores only the retired regular week and lock reminders follow the playoff field", t=>{
  const {db,service,user,weeks,finalize,set,read} = fixture(t);
  const {createSqliteLeagueManagementRepository} = require("../../src/infrastructure/persistence/sqlite/SqliteLeagueManagementRepository");
  const {createSqliteMatchupLockRepository} = require("../../src/infrastructure/persistence/sqlite/SqliteMatchupLockRepository");
  const {readAmigoRetiredWeek} = require("../../src/infrastructure/persistence/sqlite/readAmigoRetiredWeek");
  const management = createSqliteLeagueManagementRepository({database:db,nowMs:()=>START});
  const locks = createSqliteMatchupLockRepository({database:db,enforceCapLegality:true});
  const preview = () => management.seasonPreview(L,START);
  const teamIds = db.prepare("SELECT id FROM teams WHERE league_id=? AND status='active'").all(L).map(row=>row.id);
  assert.equal(preview().archived.weeks,22);
  assert.equal(readAmigoRetiredWeek(db,L,S),null);
  const args={...scope,authenticated:user,input:{confirmed:false}};
  const {previewHash} = service.configure(args);
  service.configure({...args,input:{confirmed:true,previewHash},idempotencyKey:id()});
  assert.equal(readAmigoRetiredWeek(db,L,S),weeks[21]);
  assert.equal(readAmigoRetiredWeek(db,id(),S),null);
  assert.equal(readAmigoRetiredWeek(db,L,id()),null);
  assert.equal(preview().archived.unfinishedWeeks,1);
  finalize(weeks[REGULAR_WEEKS-1],START);
  for (const [i,w] of WINDOWS.entries()) {
    set(w.startsAtMs);
    service.tick();
    const week=read.readSchedule(scope).weeks.at(-1);
    const before=db.prepare("SELECT total_changes() AS n").get().n;
    assert.equal(preview().archived.weeks,REGULAR_WEEKS+i+1);
    assert.equal(preview().archived.unfinishedWeeks,1);
    assert.ok(!management.readiness(L,w.startsAtMs).calendarIssues.includes("MATCHUP_DATES_CONFLICT"));
    const eligible=teamIds.filter(teamId=>locks.readRosterContext({...scope,weekId:week.id,teamId}));
    assert.equal(eligible.length,[8,4,2,2][i]);
    assert.equal(db.prepare("SELECT total_changes() AS n").get().n,before);
    finalize(week.id,w.endsAtMs,[450,100]);
    assert.equal(preview().archived.unfinishedWeeks,0);
    assert.ok(preview().issues.includes("SOURCE_COMPETITION_UNFINISHED"));
  }
  set(END);
  service.tick();
  assert.equal(preview().archived.unfinishedWeeks,0);
  assert.equal(preview().archived.weeks,25);
  assert.equal(db.prepare("SELECT status FROM matchup_weeks WHERE id=?").get(weeks[21]).status,"cancelled");
});
