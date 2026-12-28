"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID:id} = require("node:crypto");
const {createPlayoffFixture,startPlayoffRuntime} = require("../helpers/createPlayoffFixture");
const {AMIGO,GOON,getPlayoffRules} = require("../../src/domain/matchups/amigoPlayoffs");
const {createLeagueCalendarService} = require("../../src/application/services/leagues/createLeagueCalendarService");
const {createSqliteMatchupLockRepository} = require("../../src/infrastructure/persistence/sqlite/SqliteMatchupLockRepository");
const {readAmigoRetiredWeek} = require("../../src/infrastructure/persistence/sqlite/readAmigoRetiredWeek");

const HOUR = 3_600_000;
const START = Date.parse("2027-03-15T00:00:00-07:00");
const END = Date.parse("2027-04-05T00:00:00-07:00");
const scope = {leagueId:"48e59cfb-b12d-4dfb-ae1a-4d8b3512ef03",seasonId:"f53ea724-6f54-4c92-bd7c-f7b60ec41186"};
const fixture = t => createPlayoffFixture(t,GOON,Date.parse("2026-10-19T00:00:00-07:00"));
const review = user => ({...scope,authenticated:user,input:{confirmed:false}});
const confirm = (user,previewHash) => ({...review(user),input:{confirmed:true,previewHash},idempotencyKey:id()});

test("Goon Spoons alone gets its four-team schedule from March 15 through April 4",()=>{
  assert.equal(getPlayoffRules(scope.leagueId,scope.seasonId),GOON);
  assert.equal(getPlayoffRules(scope.leagueId,AMIGO.SEASON),null);
  assert.equal(getPlayoffRules(AMIGO.LEAGUE,scope.seasonId),null);
  assert.equal(AMIGO.START,START-7*24*HOUR);
  assert.deepEqual(GOON.WINDOWS.map(w=>[w.key,w.sequence,w.startsAtMs,w.endsAtMs]),[
    ["semifinal",20,START,START+7*24*HOUR],
    ["final-1",21,START+7*24*HOUR,START+14*24*HOUR],
    ["final-2",22,START+14*24*HOUR,END],
  ]);
  for(const w of GOON.WINDOWS) {
    assert.equal(w.locksAtMs,w.startsAtMs+16*HOUR);
    assert.equal(w.baselineAtMs,w.startsAtMs+HOUR);
  }
});

test("an invalid season, changed calendar or cancelled Week 19 matchup blocks confirmation without retiring anything",t=>{
  const {db,run,service,user,weeks,calendar}=fixture(t);
  const args=review(user);
  const before=db.serialize();
  assert.throws(()=>service.configure({...args,seasonId:AMIGO.SEASON}),{code:"MATCHUP_PLAYOFF_MISSING"});
  assert.throws(()=>service.configure({...args,leagueId:AMIGO.LEAGUE}),{code:"MATCHUP_PLAYOFF_MISSING"});
  const {previewHash}=service.configure(args);
  assert.equal(db.serialize().equals(before),true);
  run("UPDATE seasons SET version=version+1 WHERE id=?",scope.seasonId);
  assert.throws(()=>service.configure(confirm(user,previewHash)),{code:"MATCHUP_PLAYOFF_CONFLICT"});
  const changed=service.configure(args);
  run("UPDATE matchups SET status='cancelled' WHERE id=(SELECT id FROM matchups WHERE matchup_week_id=? LIMIT 1)",weeks[18]);
  assert.throws(()=>service.configure(confirm(user,changed.previewHash)),{code:"MATCHUP_PLAYOFF_CONFLICT"});
  assert.equal(calendar.state(scope.leagueId).playoffsConfigured,false);
  assert.equal(db.prepare("SELECT count(*) n FROM league_calendar_changes").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM job_runs WHERE status='pending'").get().n,6);
});

test("HTTP confirmation preserves Week 19 and the scheduler seeds four teams only after all 76 results are official",async t=>{
  const f=fixture(t);
  const {db,run,weeks,finalize,calendar,read}=f;
  let now=START-2*HOUR;
  const {runtime,url,commissioner,manager}=await startPlayoffRuntime(t,f,()=>now);
  const post=(headers,body={confirmed:false})=>fetch(url+"/playoffs",{method:"POST",headers,body:JSON.stringify(body)});
  const get=async path=>{
    const response=await fetch(url+path,{headers:manager});
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const before=await get("/standings");
  assert.equal(Object.hasOwn(before,"playoffs"),false);
  assert.equal(before.goonPlayoffs.status,"proposed");
  assert.equal(before.goonPlayoffs.qualifiers,4);
  assert.equal(before.goonPlayoffs.regularWeekCount,19);
  assert.equal((await post(manager)).status,403);
  assert.equal((await post({...commissioner,"X-CSRF-Token":"invalid"})).status,403);
  const response=await post(commissioner);
  assert.equal(response.status,200);
  const preview=(await response.json()).data;
  assert.equal(preview.retiredPairings,0);
  assert.equal(preview.retiredJobs,0);
  assert.equal(preview.startsAtMs,START);
  assert.equal(preview.endsAtMs,END);
  const body={confirmed:true,previewHash:preview.previewHash};
  const auth={...commissioner,"Idempotency-Key":"goon-playoffs:confirm"};
  assert.equal((await post({...manager,"Idempotency-Key":"goon-playoffs:manager"},body)).status,403);
  const snapshot=()=>["matchup_weeks","matchups","matchup_results","job_runs","matchup_schedule_job_bindings"]
    .map(table=>db.prepare("SELECT * FROM "+table+" ORDER BY id").all());
  const previous=snapshot();
  assert.deepEqual(previous.map(rows=>rows.length),[19,76,72,6,6]);
  const accepted=await post(auth,body);
  assert.equal(accepted.status,200,JSON.stringify(await accepted.clone().json()));
  assert.equal((await (await post(auth,body)).json()).data.replayed,true);
  assert.deepEqual(snapshot(),previous);
  assert.equal(calendar.state(scope.leagueId).playoffsConfigured,true);
  assert.equal(readAmigoRetiredWeek(db,scope.leagueId,scope.seasonId),null);
  assert.equal((await get("/matchup-weeks/"+weeks[18])).week.sequence,19);
  assert.equal((await get("/standings")).goonPlayoffs.status,"scheduled");
  // The playoff dispatcher runs after ordinary jobs. Model the completed Week 19 jobs
  // separately so an unavailable final result cannot be mistaken for a completed table.
  now=START;
  run("UPDATE job_runs SET status='succeeded',attempt_count=1,started_at_ms=scheduled_for_ms,completed_at_ms=scheduled_for_ms,next_attempt_at_ms=NULL,version=version+1");
  await runtime.services.league.matchupOccurrenceJob.run();
  assert.equal((await get("/standings")).goonPlayoffs.status,"awaiting_results");
  assert.equal(read.readSchedule(scope).weeks.length,19);
  finalize(weeks[18],START);
  await runtime.services.league.matchupOccurrenceJob.run();
  const week=(await get("/matchup-weeks/current")).week;
  assert.equal(week.weekKey,"playoff-semifinal");
  assert.equal(week.matchups.length,2);
  const board=(await get("/standings")).goonPlayoffs;
  assert.deepEqual(board.windows[0].games.map(g=>[g.home,g.away]),[[1,4],[2,3]]);
  assert.equal(board.seeds.length,4);
});

test("semifinal goals, original seed and a two-week goals tiebreak decide one champion without changing regular standings",t=>{
  const {db,user,service,calendar,project,repo,read,standings,scoring,weeks,set,finalize}=fixture(t);
  const {previewHash}=service.configure(review(user));
  service.configure(confirm(user,previewHash));
  const locks=createSqliteMatchupLockRepository({database:db,enforceCapLegality:true});
  const control=createLeagueCalendarService({repository:calendar,clock:{nowMs:()=>START},
    leagueAuthorization:{requireCommissioner:authenticated=>assert.equal(authenticated,user)}});
  set(START-1);
  service.tick();
  assert.equal(read.readSchedule(scope).weeks.length,19);
  finalize(weeks[18],START);
  const regular=standings.read(scope);
  assert.equal(regular.expectedMatchupCount,76);
  const goals=new Map();
  scoring.readAtRefresh=({matchupId})=>{
    const [home,away]=goals.get(matchupId);
    return {home:{players:[{goalDelta:home}]},away:{players:[{goalDelta:away}]}};
  };
  const expected=[[[1,4],[2,3]],[[2,4]],[[2,4]]];
  const scores=[[500,500],[550,300],[150,400]];
  // Fourth seed wins its semi on goals. Second seed advances on equal goals.
  // Second seed wins the last week's goal count, but loses the aggregate 4–5.
  const goalTotals=[[[2,3],[2,2]],[[1,4]],[[3,1]]];
  for(const [i,w] of GOON.WINDOWS.entries()){
    set(w.startsAtMs);
    service.tick();service.tick();
    const projected=project();
    const round=projected.windows[i];
    assert.deepEqual(round.games.map(g=>[g.home,g.away]),expected[i]);
    assert.equal(projected.champion,null);
    const calendarView=control.read({leagueId:scope.leagueId,authenticated:user});
    assert.equal(calendarView.weeks.length,19);
    assert.equal(calendarView.playoffQualifiers,4);
    assert.equal(calendar.state(scope.leagueId).playoffsConfigured,true);
    assert.equal(read.readSchedule(scope).weeks.length,20+i);
    assert.equal(db.prepare("SELECT count(*) n FROM matchup_schedule_job_bindings WHERE owning_matchup_week_id=?").get(round.id).n,6);
    const eligible=repo.teams().filter(team=>locks.readRosterContext({...scope,weekId:round.id,teamId:team.id}));
    assert.equal(eligible.length,i===0 ? 4 : 2);
    round.games.forEach((g,j)=>goals.set(g.id,goalTotals[i][j]));
    finalize(round.id,w.endsAtMs,scores[i]);
    set(w.endsAtMs-1);service.tick();
    assert.equal(project().champion,null);
    assert.deepEqual(standings.read(scope).rows,regular.rows);
  }
  set(END);service.tick();service.tick();
  scoring.readAtRefresh=()=>assert.fail("Resolved tiebreaks must use stored goal evidence");
  const finished=project();
  assert.deepEqual(finished.finalTotal,{home:700,away:700});
  assert.equal(finished.champion,4);
  assert.equal(finished.status,"complete");
  assert.equal(db.prepare("SELECT count(*) n FROM matchup_operations WHERE operation_type='playoff_champion'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM matchup_weeks WHERE week_key LIKE 'playoff-%'").get().n,3);
  assert.deepEqual(db.pragma("foreign_key_check"),[]);
});

test("missing semifinal goals pause advancement, and late evidence cannot retroactively open a locked final",t=>{
  const {service,project,user,weeks,finalize,scoring,read,set}=fixture(t);
  const {previewHash}=service.configure(review(user));
  service.configure(confirm(user,previewHash));
  const [semi,firstLeg]=GOON.WINDOWS;
  finalize(weeks[18],START);
  set(START);service.tick();
  finalize(project().windows[0].id,semi.endsAtMs,[500,500]);
  const validGoals=scoring.readAtRefresh;
  scoring.readAtRefresh=()=>({home:{players:[{goalDelta:null}]},away:{players:[{goalDelta:2}]}});
  set(firstLeg.startsAtMs);service.tick();
  assert.equal(project().status,"review");
  assert.equal(read.readSchedule(scope).weeks.length,20);
  scoring.readAtRefresh=validGoals;
  set(firstLeg.locksAtMs);service.tick();
  assert.equal(project().status,"review");
  assert.equal(read.readSchedule(scope).weeks.length,20);
  assert.equal(project().champion,null);
});
