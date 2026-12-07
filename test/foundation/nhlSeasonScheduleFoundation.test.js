const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readNhlSeasonSchedule } = require("../../src/infrastructure/nhl/NhlSeasonSchedule");

const origin = "https://api-web.nhle.com/v1";
const nowMs = Date.parse("2026-12-03T06:00:00Z");
function fixture(season = "20262027", count = 1) {
  const year = season.slice(0, 4), at = `${year}-12-02`;
  const games = Array.from({ length: count }, (_, index) => ({ id: Number(year + "020001") + index,
    season: Number(season), gameType: 2, gameDate: at, startTimeUTC: `${year}-12-03T00:00:00Z`,
    gameState: "OFF", gameScheduleState: "OK", homeTeam: { id: 8, abbrev: "MTL" }, awayTeam: { id: 14, abbrev: "TBL" } }));
  const replies = new Map([
    [`${origin}/standings-season`, { seasons: [{ id: Number(season), standingsStart: `${year}-09-29`, standingsEnd: at }] }],
    [`${origin}/standings/${at}`, { standings: ["MTL", "TBL"].map(team => ({ seasonId: Number(season), gameTypeId: 2, date: at, gamesPlayed: count, teamAbbrev: { default: team } })) }],
    ...["MTL", "TBL"].map(team => [`${origin}/club-schedule-season/${team}/${season}`, { currentSeason: Number(season), games: structuredClone(games) }]),
  ]);
  const calls = [];
  return { replies, games, calls, season,
    club: team => replies.get(`${origin}/club-schedule-season/${team}/${season}`),
    run: () => readNhlSeasonSchedule({ season, nowMs, json: async url => {
      calls.push(url); assert(replies.has(url), url); return structuredClone(replies.get(url));
    } }),
  };
}

test("season discovery deduplicates reciprocal games without assuming 82 games or consecutive IDs", async () => {
  const f = fixture("20262027", 84);
  for (const team of ["MTL", "TBL"]) {
    f.club(team).games[1].id += 500;
    f.club(team).games.push({ ...f.games[0], id: 2026010001, gameType: 1 });
  }
  const result = await f.run();
  assert.equal(result.length, 84); assert.equal(new Set(result.map(game => game.id)).size, 84);
  assert(result.some(game => game.id === "2026020502"));
  assert.equal(result[0].startsAtMs, Date.parse("2026-12-03T00:00:00Z"));
  assert.equal(f.calls.length, 4);
  assert(f.calls.every(url => url.startsWith(origin)));
});

test("historical seasons use their indexed last standings date and their own club schedules", async () => {
  const f = fixture("20252026");
  const result = await f.run();
  assert.equal(result[0].id, "2025020001");
  assert(f.calls.includes(`${origin}/standings/2025-12-02`));
  assert(f.calls.includes(`${origin}/club-schedule-season/MTL/20252026`));
});

test("standings coverage rejects a completed game omitted by both club schedules", async () => {
  const f = fixture("20262027", 2);
  f.club("MTL").games.shift(); f.club("TBL").games.shift();
  await assert.rejects(f.run(), { code: "NHL_SEASON_SCHEDULE_INCOMPLETE" });
});

for (const [name, change] of [
  ["missing season index", f => { f.replies.get(`${origin}/standings-season`).seasons = []; }],
  ["duplicate season index", f => { const rows = f.replies.get(`${origin}/standings-season`).seasons; rows.push(rows[0]); }],
  ["future season without available standings", f => { f.replies.get(`${origin}/standings-season`).seasons[0].standingsStart = "2027-09-29"; }],
  ["wrong-season standings", f => { f.replies.get(`${origin}/standings/2026-12-02`).standings[0].seasonId = 20252026; }],
  ["wrong-date standings", f => { f.replies.get(`${origin}/standings/2026-12-02`).standings[0].date = "2026-12-01"; }],
  ["missing completed-game count", f => { delete f.replies.get(`${origin}/standings/2026-12-02`).standings[0].gamesPlayed; }],
  ["duplicate club", f => { const rows = f.replies.get(`${origin}/standings/2026-12-02`).standings; rows.push(rows[0]); }],
  ["wrong club season", f => { f.club("TBL").currentSeason = 20252026; }],
  ["missing reciprocal game", f => { f.club("TBL").games.pop(); }],
  ["duplicated club game", f => { f.club("TBL").games.push(f.club("TBL").games[0]); }],
  ["changed reciprocal start", f => { f.club("TBL").games[0].startTimeUTC = "2026-12-03T00:30:00Z"; }],
  ["wrong game date", f => { f.club("TBL").games[0].gameDate = "2026-12-01"; }],
  ["wrong game season", f => { f.club("TBL").games[0].season = 20252026; }],
  ["unknown opponent", f => { f.club("TBL").games[0].homeTeam.abbrev = "VAN"; }],
  ["changed team identity", f => { f.club("TBL").games[0].homeTeam.id = 9; }],
  ["unknown game state", f => { f.club("TBL").games[0].gameState = "UNKNOWN"; }],
  ["unknown schedule state", f => { f.club("TBL").games[0].gameScheduleState = "UNKNOWN"; }],
]) test(`season discovery rejects ${name}`, async () => {
  const f = fixture(); change(f);
  await assert.rejects(f.run(), { code: "NHL_SEASON_SCHEDULE_INCOMPLETE" });
});

test("one club's pending state prevents an old OFF cache reuse", async () => {
  const f = fixture(); f.club("TBL").games[0].gameState = "FINAL";
  assert.equal((await f.run())[0].gameState, "FINAL");
});
