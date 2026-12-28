"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID: id } = require("node:crypto");
const { AMIGO, LEAGUE:L, SEASON:S, START, END, ORIGINAL_START, WINDOWS, REGULAR_WEEKS,
  pairings, advance } = require("../../src/domain/matchups/amigoPlayoffs");
const {createPlayoffFixture,startPlayoffRuntime}=require("../helpers/createPlayoffFixture");
const scope = {leagueId:L, seasonId:S};
const HOUR=3600000;
const fixture = t => createPlayoffFixture(t,AMIGO,Date.parse("2026-09-29T07:00:00Z"));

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
  const {runtime,url,commissioner,manager}=await startPlayoffRuntime(t,{db,user,scope},()=>now);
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
