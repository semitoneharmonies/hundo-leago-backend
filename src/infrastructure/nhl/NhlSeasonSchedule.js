const { assertNhlSeasonKey } = require("../../domain/statistics/statisticsPolicy");

const ORIGIN = "https://api-web.nhle.com/v1";
const TEAM = /^[A-Z]{2,3}$/;
const STATES = new Set(["FUT", "PRE", "LIVE", "CRIT", "FINAL", "OFF"]);
const SCHEDULE_STATES = new Set(["OK", "PPD", "TBD", "CNCL", "CANC"]);

function fail() {
  throw Object.assign(new Error("The complete NHL season schedule is unavailable or inconsistent."), { code: "NHL_SEASON_SCHEDULE_INCOMPLETE" });
}
function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) fail();
  return value;
}
function id(value) {
  const result = String(value);
  if (!/^[1-9]\d{0,12}$/.test(result)) fail();
  return result;
}

// Read a season's own official club list, then require reciprocal coverage of
// every regular-season game. Never guess game numbers, team counts or 82 games.
async function readNhlSeasonSchedule({ season, nowMs, json }) {
  assertNhlSeasonKey(season);
  const index = await json(`${ORIGIN}/standings-season`);
  if (!Array.isArray(index?.seasons)) fail();
  const selected = index.seasons.filter(row => String(row.id) === season);
  if (selected.length !== 1) fail();
  const start = date(selected[0].standingsStart), end = date(selected[0].standingsEnd);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const at = today < end ? today : end;
  if (start > end || at < start) fail();
  const standings = await json(`${ORIGIN}/standings/${at}`);
  if (!Array.isArray(standings?.standings) || standings.standings.length < 2 || standings.standings.length > 64) fail();
  const teams = new Set(), completedByClub = new Map();
  for (const row of standings.standings) {
    const team = row.teamAbbrev?.default;
    if (String(row.seasonId) !== season || row.gameTypeId !== 2 || row.date !== at || !TEAM.test(team) || teams.has(team) ||
        !Number.isSafeInteger(row.gamesPlayed) || row.gamesPlayed < 0) fail();
    teams.add(team);
    completedByClub.set(team, row.gamesPlayed);
  }
  const clubs = [...teams].sort(), games = new Map(), teamIds = new Map();
  for (let offset = 0; offset < clubs.length; offset += 4) {
    const responses = await Promise.all(clubs.slice(offset, offset + 4).map(async team =>
      ({ team, body: await json(`${ORIGIN}/club-schedule-season/${team}/${season}`) })));
    for (const { team, body } of responses) {
      if (String(body?.currentSeason) !== season || !Array.isArray(body.games) || body.games.length > 200) fail();
      const seen = new Set();
      let completed = 0;
      for (const row of body.games) {
        if (String(row?.season) !== season || ![1, 2, 3].includes(row.gameType)) fail();
        if (row.gameType !== 2) continue;
        const gameId = id(row.id), home = row.homeTeam?.abbrev, away = row.awayTeam?.abbrev;
        const startsAtMs = Date.parse(row.startTimeUTC), gameDate = date(row.gameDate);
        if (!teams.has(home) || !teams.has(away) || home === away || ![home, away].includes(team) || seen.has(gameId) ||
            !Number.isSafeInteger(startsAtMs) || !STATES.has(row.gameState) || !SCHEDULE_STATES.has(row.gameScheduleState)) fail();
        // NHL game dates are Eastern, including games starting after midnight UTC.
        if (new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(startsAtMs) !== gameDate) fail();
        const homeTeamId = id(row.homeTeam.id), awayTeamId = id(row.awayTeam.id);
        if (homeTeamId === awayTeamId) fail();
        for (const [club, teamId] of [[home, homeTeamId], [away, awayTeamId]]) {
          if (teamIds.has(club) && teamIds.get(club) !== teamId) fail();
          teamIds.set(club, teamId);
        }
        seen.add(gameId);
        if (gameDate <= at && startsAtMs <= nowMs && ["FINAL", "OFF"].includes(row.gameState)) completed++;
        const identity = JSON.stringify([startsAtMs, gameDate, home, away, homeTeamId, awayTeamId]);
        const previous = games.get(gameId);
        if (previous) {
          if (previous.identity !== identity || previous.clubs.has(team)) fail();
          previous.clubs.add(team);
          // A changing scoreboard cannot make an old cache reusable prematurely.
          if (row.gameState !== "OFF") previous.game.gameState = row.gameState;
          if (row.gameScheduleState !== "OK") previous.game.gameScheduleState = row.gameScheduleState;
        } else games.set(gameId, { identity, clubs: new Set([team]),
          game: { id: gameId, startsAtMs, homeTeamId, awayTeamId, gameState: row.gameState, gameScheduleState: row.gameScheduleState } });
      }
      if (!seen.size || completed < completedByClub.get(team)) fail();
    }
  }
  if (!games.size || new Set(teamIds.values()).size !== teams.size || [...games.values()].some(game => game.clubs.size !== 2)) fail();
  return [...games.values()].map(({ game }) => game).sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = { readNhlSeasonSchedule };
