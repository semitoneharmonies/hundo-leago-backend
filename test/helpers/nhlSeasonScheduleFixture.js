const { easternStart } = require("../../src/infrastructure/nhl/NhlCompletedGameAdapter");

const abbreviation = id => "T" + String.fromCharCode(65 + Math.floor(Number(id) / 26), 65 + Number(id) % 26);

function seasonScheduleResponse(url, games) {
  if (url.origin !== "https://api-web.nhle.com") return undefined;
  const season = games[0].season;
  if (url.pathname === "/v1/standings-season") return { seasons: [{ id: season,
    standingsStart: `${String(season).slice(0, 4)}-01-01`, standingsEnd: `${String(season).slice(4)}-12-31` }] };
  if (url.pathname.startsWith("/v1/standings/")) return { standings: [...new Set(games.flatMap(game => [game.homeTeamId, game.visitingTeamId]))].map(teamId =>
    ({ seasonId: season, gameTypeId: 2, date: url.pathname.split("/").at(-1),
      gamesPlayed: games.filter(game => [game.homeTeamId, game.visitingTeamId].includes(teamId) && [6, 7].includes(game.gameStateId) &&
        game.easternStartTime.slice(0, 10) <= url.pathname.split("/").at(-1)).length,
      teamAbbrev: { default: abbreviation(teamId) } })) };
  if (!url.pathname.startsWith("/v1/club-schedule-season/")) return undefined;
  const team = url.pathname.split("/").at(-2);
  return { currentSeason: season, games: games.filter(game => [game.homeTeamId, game.visitingTeamId].some(teamId => abbreviation(teamId) === team)).map(game => ({
    id: game.id, season: game.season, gameType: game.gameType, gameDate: game.easternStartTime.slice(0, 10),
    startTimeUTC: new Date(easternStart(game.easternStartTime)).toISOString(),
    gameState: [6, 7].includes(game.gameStateId) ? "OFF" : game.gameStateId === 3 ? "LIVE" : "FUT", gameScheduleState: "OK",
    homeTeam: { id: game.homeTeamId, abbrev: abbreviation(game.homeTeamId) }, awayTeam: { id: game.visitingTeamId, abbrev: abbreviation(game.visitingTeamId) },
  })) };
}

module.exports = { seasonScheduleResponse };
