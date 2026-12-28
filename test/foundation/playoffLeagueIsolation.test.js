"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {AMIGO, GOON, openingSeeds, pairings, advance} = require("../../src/domain/matchups/amigoPlayoffs");
const {createLeaguePlayoffService} = require("../../src/application/services/matchups/createAmigoPlayoffService");

const input = r => ({leagueId:r.LEAGUE,seasonId:r.SEASON});

test("Both active leagues use separate schedules, with no fallback for mismatched seasons", () => {
  const repositories = [GOON,AMIGO].map(rules => ({
    rules, allowed:true, configured:()=>rules === AMIGO ? {id:"existing"} : null,
  }));
  const service = createLeaguePlayoffService({repositories,enabled:true,clock:{nowMs:()=>AMIGO.START-1}});
  const first=service.project(input(AMIGO)), second=service.project(input(GOON));
  assert.equal(first.playoffs.status,"scheduled");
  assert.equal(first.playoffs.qualifiers,8);
  assert.equal(second.goonPlayoffs.status,"proposed");
  assert.equal(second.goonPlayoffs.qualifiers,4);
  assert.equal(second.playoffs,undefined);
  assert.equal(first.goonPlayoffs,undefined);
  for (const [a,b] of [[AMIGO,GOON],[GOON,AMIGO]]) {
    const mixed={...input(a),seasonId:b.SEASON};
    assert.deepEqual(service.project(mixed),{});
    assert.deepEqual(service.scheduleSummary(mixed),{});
    assert.throws(()=>service.configure(mixed),{code:"MATCHUP_PLAYOFF_MISSING"});
  }
});

test("A failed league check does not suppress the other league's scheduler pass", () => {
  for (const failing of [AMIGO,GOON]) {
    const passes=[];
    const repositories=[AMIGO,GOON].map(rules=>({rules,allowed:true,configured(){
      passes.push(rules.LEAGUE);
      if (rules === failing) throw Error("unavailable");
      return null;
    }}));
    const scheduler=createLeaguePlayoffService({repositories,enabled:true,clock:{nowMs:()=>GOON.START}});
    assert.throws(scheduler.tick,/unavailable/);
    assert.deepEqual(passes,[AMIGO.LEAGUE,GOON.LEAGUE]);
  }
});

test("All Goon semifinal outcomes keep original seeds and both final legs count toward points and goals", () => {
  const [semi,leg1,leg2]=GOON.WINDOWS;
  const pairs=pairings(openingSeeds(GOON.QUALIFIERS));
  assert.deepEqual(pairs,[[1,4],[2,3]]);
  const goals=[0,1,2];
  for (let outcome=0;outcome<4;outcome++) {
    const games=pairs.map(([home,away],i)=>({home,away,homeScore:0,awayScore:0,
      homeGoals:1,awayGoals:outcome&(1<<i)?2:1}));
    const finalists=advance(semi,games);
    const winners=[pairs[0][outcome&1],pairs[1][outcome>>1]].sort((a,b)=>a-b);
    const [[home,away]]=pairings(finalists);
    assert.deepEqual([home,away],winners);
    const first={home,away,homeScore:101,awayScore:300};
    const second={home,away,homeScore:400,awayScore:201};
    assert.deepEqual(advance(leg1,[first]),[home,away]);
    assert.deepEqual(advance(leg2,[{...second,homeScore:399}],first),[away]);
    assert.deepEqual(advance(leg2,[{...second,homeScore:401}],first),[home]);
    for(const a of goals)for(const b of goals)for(const c of goals)for(const d of goals) {
      const winner=advance(leg2,[{...second,homeGoals:c,awayGoals:d}],{...first,homeGoals:a,awayGoals:b});
      assert.deepEqual(winner,[a+c>=b+d ? home : away]);
    }
  }
});
