"use strict";

const { makeUtcMsForTZ } = require("./matchupSchedulePolicy");

const LEAGUE = "bbfb5b17-0080-465f-a2cd-ac3d2c946e83";
const SEASON = "f9ec4b60-ea9b-42b8-b057-f6246567890f";
const ZONE = "America/Vancouver";
const QUALIFIERS = 8;
const REGULAR_WEEKS = 21;
const at = (month, day, hour = 0) => makeUtcMsForTZ({ year: 2027, month, day, hour }, ZONE);
const ORIGINAL_START = at(3, 15);
const ORIGINAL_END = at(4, 11);
const WINDOWS = Object.freeze([
  ["quarterfinal", "Quarterfinals", 8, at(3, 15)],
  ["semifinal", "Semifinals", 15, at(3, 22)],
  ["final-1", "Final · Week 1", 22, at(3, 29)],
  ["final-2", "Final · Week 2", 29, at(4, 5)],
].map(([key, label, day, end], i) => Object.freeze({
  key, label, weekKey: "playoff-" + key, sequence: 23 + i,
  startsAtMs: at(3, day), baselineAtMs: at(3, day, 1), locksAtMs: at(3, day, 16),
  endsAtMs: end, rollsOverAtMs: end,
})));
const START = WINDOWS[0].startsAtMs;
const END = WINDOWS.at(-1).endsAtMs;

// The March 15 semifinals and both final legs share Vancouver scoring boundaries.
// Each league keeps its own sequence numbers, schedule generation and results.
const AMIGO = Object.freeze({
  LEAGUE, SEASON, NAME:"Amigo Leago", TEAMS:12, QUALIFIERS, REGULAR_WEEKS,
  ORIGINAL_START, ORIGINAL_END, START, END, WINDOWS, RETIRE_LAST_WEEK:true, FIELD:"playoffs",
});
const GOON = Object.freeze({
  LEAGUE:"48e59cfb-b12d-4dfb-ae1a-4d8b3512ef03", SEASON:"f53ea724-6f54-4c92-bd7c-f7b60ec41186",
  NAME:"Goon Spoons", TEAMS:8, QUALIFIERS:4, REGULAR_WEEKS:19, RETIRE_LAST_WEEK:false,
  ORIGINAL_START, ORIGINAL_END, START:WINDOWS[1].startsAtMs, END,
  WINDOWS:Object.freeze(WINDOWS.slice(1).map((w,i)=>Object.freeze({...w, sequence:20+i}))),
  // Earlier clients require an eight-team bracket whenever 'playoffs' is present.
  FIELD:"goonPlayoffs",
});
const PLAYOFF_RULES = Object.freeze([AMIGO, GOON]);
function getPlayoffRules(leagueId,seasonId) {
  return PLAYOFF_RULES.find(r=>r.LEAGUE===leagueId && r.SEASON===seasonId) || null;
}

function inScope({ leagueId, seasonId }) { return leagueId === LEAGUE && seasonId === SEASON; }

function ensure(eligible, reason = "CONFLICT") {
  if (!eligible) throw Object.assign(new Error("League playoffs require review."), { code: "MATCHUP_PLAYOFF_" + reason });
}

function openingSeeds(count = QUALIFIERS) {
  return Array.from({length: count}, (_, i) => i + 1);
}

function pairings(seeds) {
  const sorted = [...seeds].sort((a, b) => a - b);
  return sorted.slice(0, sorted.length / 2).map((seed, i) => [seed, sorted[sorted.length - i - 1]]);
}

// Both legs keep the higher original seed at home. Scores are integer hundredths.
function advance(window, games, firstLeg = null) {
  if (window.key === "final-1") return [games[0].home, games[0].away];
  const winners = games.map(game => {
    const home = game.homeScore + (firstLeg?.homeScore || 0);
    const away = game.awayScore + (firstLeg?.awayScore || 0);
    if (home !== away) return home > away ? game.home : game.away;
    const legs = firstLeg ? [firstLeg,game] : [game];
    ensure(legs.every(leg=>[leg.homeGoals,leg.awayGoals].every(n=>Number.isSafeInteger(n) && n >= 0)));
    const diff = legs.reduce((sum,leg)=>sum+leg.homeGoals-leg.awayGoals,0);
    return diff >= 0 ? game.home : game.away;
  });
  return winners;
}

module.exports = { AMIGO, GOON, PLAYOFF_RULES, getPlayoffRules, LEAGUE, SEASON, ZONE, QUALIFIERS, REGULAR_WEEKS, ORIGINAL_START, ORIGINAL_END,
  WINDOWS, START, END, inScope, ensure, openingSeeds, pairings, advance };
