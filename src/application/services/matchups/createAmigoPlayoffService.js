"use strict";

const { digest, clientKey } = require("../../../domain/leagues/leagueCommunicationPolicy");
const { AMIGO, getPlayoffRules,
  ensure, openingSeeds, pairings, advance } = require("../../../domain/matchups/amigoPlayoffs");

function createAmigoPlayoffService({ repository: repo, calendar, standings, standingsRepo, read, scoring, clock, leagueAuthorization, enabled }) {
  const { LEAGUE, SEASON, QUALIFIERS, TEAMS, REGULAR_WEEKS, START, END, WINDOWS, FIELD } = repo.rules || AMIGO;
  const scope = { leagueId:LEAGUE, seasonId:SEASON };
  const inScope = input => input.leagueId === LEAGUE && input.seasonId === SEASON;
  function loadGoals(game, weekId, now, versionId, recorded, evidence) {
    const input = {...scope,weekId,matchupId:game.id};
    const result = read.readMatchup(input)?.result;
    const refreshId = result?.result_source_refresh_id;
    if (!refreshId || !versionId || versionId !== result.result_version_id) return false;
    // An already decided tie must not depend on reloading historical player detail.
    if (recorded) {
      const saved = recorded.goalEvidence?.[game.id];
      if (saved?.versionId !== versionId || saved.refreshId !== refreshId ||
          ![saved.homeGoals,saved.awayGoals].every(n=>Number.isSafeInteger(n) && n>=0)) return false;
      game.homeGoals = saved.homeGoals;
      game.awayGoals = saved.awayGoals;
      return true;
    }
    try {
      const score = scoring.readAtRefresh({...input,refreshId,providers:["nhl-completed-games","release_qa_fixture"],nowMs:now});
      for (const side of ["home","away"]) {
        const players = score[side].players;
        if (players.some(p=>!Number.isSafeInteger(p.goalDelta) || p.goalDelta<0)) return false;
        game[side+"Goals"] = players.reduce((n,p)=>n+p.goalDelta,0);
      }
      evidence[game.id] = {versionId, refreshId, homeGoals:game.homeGoals, awayGoals:game.awayGoals};
      return true;
    } catch (error) {
      if (String(error.code || "").startsWith("MATCHUP_SCORING_")) return false;
      throw error;
    }
  }
  function configure(request) {
    const { input, authenticated } = request;
    ensure(inScope(request), "MISSING");
    const actor = leagueAuthorization.requireCommissioner(authenticated, LEAGUE);
    ensure(input && typeof input === "object" && !Array.isArray(input) &&
      ((input.confirmed === false && Object.keys(input).length === 1) ||
      (input.confirmed === true && Object.keys(input).sort().join() === "confirmed,previewHash" &&
      typeof input.previewHash === "string" && /^[a-f0-9]{64}$/.test(input.previewHash))), "INPUT_INVALID");
    ensure(enabled && repo.allowed);
    if (!input.confirmed) {
      const { hash, games, jobs } = repo.review(calendar, actor.actorUserId, clock.nowMs());
      return { code:"MATCHUP_PLAYOFF_PREVIEW", previewHash:hash, retiredPairings:games.length, retiredJobs:jobs.length,
        qualifiers:QUALIFIERS, startsAtMs:START, endsAtMs:END };
    }
    let key;
    try { key = "playoff:" + digest(clientKey(request.idempotencyKey)); } catch { ensure(false,"INPUT_INVALID"); }
    return repo.transaction(() => {
      const verified = leagueAuthorization.requireCommissioner(authenticated, LEAGUE);
      const requestHash = digest({ ...scope, hash:input.previewHash });
      const existing = calendar.replay(LEAGUE, verified.actorUserId, key);
      if (existing) {
        ensure(existing.request_hash === requestHash);
        return {code:"MATCHUP_PLAYOFF_CONFIGURED", id:existing.id, replayed:true};
      }
      const now = clock.nowMs();
      const preview = repo.review(calendar, verified.actorUserId, now);
      ensure(preview.hash === input.previewHash);
      const id = repo.activate(calendar,preview,verified,key,requestHash,now);
      return {code:"MATCHUP_PLAYOFF_CONFIGURED", id, replayed:false};
    });
  }

  function evaluate(now, schedule, table) {
    const config = repo.configured();
    const state = {configured:!!config, canConfigure:!config && enabled && repo.allowed && now < START,
      qualifiers:QUALIFIERS, regularWeekCount:REGULAR_WEEKS, startsAtMs:START, endsAtMs:END,
      windows:WINDOWS.map(w=>({...w, games:[]})), seeds:[], champion:null, status:"proposed"};
    if (!config) return {state};
    const blocked = () => ({ state:{...state,status:"review"} });
    state.status = "scheduled";
    if (now < START) return {state};
    if (!repo.canProcess(config)) return blocked();
    if (table.resultSetStatus !== "complete" || table.expectedWeekCount !== REGULAR_WEEKS ||
        table.expectedMatchupCount !== TEAMS/2*REGULAR_WEEKS || !table.resultSetHash || table.rows.length !== TEAMS ||
        table.rows.some(row=>row.gamesPlayed !== REGULAR_WEEKS)) {
      state.status = "awaiting_results";
      return {state};
    }
    // A shared regular rank is not a playoff seed. Never break a qualification tie by team name.
    if (table.rows.slice(1,QUALIFIERS+1).some((row,i)=>row.rank === table.rows[i].rank)) return blocked();
    const teams = new Map(repo.teams().map(t=>[t.id,t]));
    const seeds = table.rows.slice(0,QUALIFIERS).map(row=>teams.get(row.teamId));
    if (teams.size !== TEAMS || seeds.some(t=>!t)) return blocked();
    state.seeds = seeds;
    const results = new Map((standingsRepo.readContext(scope).playoffResults || []).map(r=>[r.matchup_id,r]));
    const priorVersions = [];
    let survivors = openingSeeds(QUALIFIERS);
    let firstLeg = null;
    const goalEvidence = {};
    for (const [index,w] of state.windows.entries()) {
      const pairs = pairings(survivors);
      const week = schedule.weeks.find(week=>week.week_key === w.weekKey);
      const receipt = repo.operation(w.weekKey);
      if (!week) {
        if (receipt || now >= w.locksAtMs) return blocked();
        if (now < w.startsAtMs) return {state};
        state.status = "starting";
        return {state, next:()=>repo.schedule({window:w,pairs,seeds,now,gen:config.gen,resultSetHash:table.resultSetHash,priorVersions,goalEvidence})};
      }
      if (receipt?.weekId !== week.id || receipt.resultSetHash !== table.resultSetHash ||
          digest(receipt.pairs) !== digest(pairs) || digest(receipt.priorVersions) !== digest(priorVersions) ||
          receipt.seeds.some((seed,i)=>seed.id !== seeds[i]?.id) || week.starts_at_ms !== w.startsAtMs ||
          week.ends_at_ms !== w.endsAtMs || week.locks_at_ms !== w.locksAtMs || week.status === "cancelled") return blocked();
      w.id = week.id;
      w.status = week.status;
      const games = schedule.matchups.filter(m=>m.matchup_week_id === week.id);
      if (games.length !== pairs.length) return blocked();
      for (const [home,away] of pairs) {
        const game = games.find(g=>g.home_team_id === seeds[home-1].id && g.away_team_id === seeds[away-1].id);
        if (!game) return blocked();
        const score = results.get(game.id);
        w.games.push({id:game.id, home,away, homeScore:score?.home_score_hundredths ?? null,
          awayScore:score?.away_score_hundredths ?? null});
        if (score) priorVersions.push(score.result_version_id);
      }
      if (now < w.endsAtMs || week.status !== "final" || w.games.some(g=>g.homeScore === null)) {
        state.status = now < w.endsAtMs ? "playing" : "awaiting_results";
        return {state};
      }
      if (w.key !== "final-1") for (const game of w.games) {
        if (game.homeScore + (firstLeg?.homeScore || 0) !== game.awayScore + (firstLeg?.awayScore || 0)) continue;
        const recorded = repo.operation(state.windows[index+1]?.weekKey || "playoff_champion");
        const goals = (leg,week) => loadGoals(leg,week.id,now,results.get(leg.id)?.result_version_id,recorded,goalEvidence);
        if (!goals(game,w) || (firstLeg && !goals(firstLeg,state.windows[index-1]))) return blocked();
      }
      survivors = advance(w,w.games,firstLeg);
      if (w.key === "final-1") firstLeg = w.games[0];
      if (w.key === "final-2") state.finalTotal = {home: firstLeg.homeScore+w.games[0].homeScore, away:firstLeg.awayScore+w.games[0].awayScore};
    }
    const winner = survivors[0];
    const receipt = repo.operation("playoff_champion");
    if (!receipt) return {state, next:()=>repo.finish({winner,seeds,now,priorVersions,goalEvidence})};
    if (receipt.teamId !== seeds[winner-1].id || digest(receipt.priorVersions) !== digest(priorVersions)) return blocked();
    return {state:{...state,status:"complete",champion:winner}};
  }

  function tick() {
    const now = clock.nowMs();
    if (!enabled || !repo.allowed || now < START || !repo.configured()) return;
    // Avoid rebuilding standings every scheduler cycle while the current leg is playing.
    const index = WINDOWS.filter(w=>now >= w.endsAtMs).length;
    const due = WINDOWS[index];
    if ((due && now >= due.locksAtMs) || repo.operation(due?.weekKey || "playoff_champion") ||
        (index && !repo.operation(WINDOWS[index-1].weekKey))) return;
    repo.transaction(()=>{
      const result = evaluate(now,read.readSchedule(scope),standings.read(scope));
      result.next?.();
    });
  }
  function project(input, schedule, table) {
    return inScope(input) ? { [FIELD]:evaluate(clock.nowMs(),schedule,table).state } : {};
  }
  function scheduleSummary(input) {
    return inScope(input) ? {[FIELD]:{configured:!!repo.configured(),startsAtMs:START,endsAtMs:END}} : {};
  }
  return { configure, tick, project, scheduleSummary };
}
// Match a configured season before dispatching requests. Each scheduler pass
// runs both leagues in separate transactions, even if one needs recovery.
function createLeaguePlayoffService({repositories, ...dependencies}) {
  const services = new Map(repositories.map(repository=>[
    repository.rules, createAmigoPlayoffService({...dependencies,repository}),
  ]));
  const lookup = input => services.get(getPlayoffRules(input.leagueId,input.seasonId));
  return {
    configure(input) {
      const service = lookup(input);
      ensure(service,"MISSING");
      return service.configure(input);
    },
    project: (input, schedule, table) => lookup(input)?.project(input,schedule,table) || {},
    scheduleSummary: input => lookup(input)?.scheduleSummary(input) || {},
    tick() {
      const failures = [];
      for (const service of services.values()) {
        try { service.tick(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failures[0];
    },
  };
}
module.exports = { createAmigoPlayoffService, createLeaguePlayoffService };
