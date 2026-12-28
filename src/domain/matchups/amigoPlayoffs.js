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
const WINDOWS = [
  ["quarterfinal", "Quarterfinals", 8, at(3, 15)],
  ["semifinal", "Semifinals", 15, at(3, 22)],
  ["final-1", "Final · Week 1", 22, at(3, 29)],
  ["final-2", "Final · Week 2", 29, at(4, 5)],
].map(([key, label, day, end], i) => Object.freeze({
  key, label, weekKey: "playoff-" + key, sequence: 23 + i,
  startsAtMs: at(3, day), baselineAtMs: at(3, day, 1), locksAtMs: at(3, day, 16),
  endsAtMs: end, rollsOverAtMs: end,
}));
const START = WINDOWS[0].startsAtMs;
const END = WINDOWS.at(-1).endsAtMs;

function inScope({ leagueId, seasonId }) { return leagueId === LEAGUE && seasonId === SEASON; }

function ensure(eligible, reason = "CONFLICT") {
  if (!eligible) throw Object.assign(new Error("Amigo Leago playoffs require review."), { code: "MATCHUP_PLAYOFF_" + reason });
}

function openingSeeds() {
  return Array.from({length: QUALIFIERS}, (_, i) => i + 1);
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

module.exports = { LEAGUE, SEASON, ZONE, QUALIFIERS, REGULAR_WEEKS, ORIGINAL_START, ORIGINAL_END,
  WINDOWS, START, END, inScope, ensure, openingSeeds, pairings, advance };
