const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHundoDailyFeed } = require("../../src/infrastructure/nhl/HundoDailyFeed");
const { normalizeExpandedReports } = require("../../src/infrastructure/nhl/normalizeExpandedReports");
const { calculateExpandedScore, emptyScoringStats, CATEGORY_KEYS } = require("../../src/domain/statistics/expandedScoringPolicy");
const captured = require("../fixtures/nhlExpandedScoringGames.json").games.find(game => game.gameId === 2025020477);

function fixture({ rejectReport = () => false, changeReport = (_resource, data) => data } = {}) {
  const reports = structuredClone(captured);
  const landing = reports.penaltyShotLandings[0];
  const lineup = { ...landing, gameState: "FUT", rosterSpots: [] };
  const box = { ...landing, playerByGameStats: {} };
  const boxes = new Map([[String(landing.id), box]]);
  const landings = new Map([[String(landing.id), landing]]);
  const rosters = {};
  for (const side of ["homeTeam", "awayTeam"]) {
    const team = landing[side].abbrev;
    const rows = reports.summary.filter(row => row.teamAbbrev === team);
    box.playerByGameStats[side] = { forwards: rows.slice(0, 12), defense: rows.slice(12) };
    const players = rows.map((row, i) => ({ id: row.playerId, firstName: { default: "First" },
      lastName: { default: String(row.playerId) }, positionCode: i < 12 ? "L" : "D" }));
    rosters[team] = { forwards: players.slice(0, 12), defensemen: players.slice(12), goalies: [{ id: 555 }] };
  }
  rosters.CGY.forwards.push({ id: 999, firstName: { default: "Scratched" }, lastName: { default: "Player" }, positionCode: "C" });
  const day = { date: "2025-12-10", games: [landing] };
  const next = { date: "2025-12-11", games: [] };
  const states = [{ id: landing.id, gameStateId: 7, gameType: 2, season: landing.season,
    easternStartTime: "2025-12-10T20:30:00", homeTeamId: landing.homeTeam.id, visitingTeamId: landing.awayTeam.id }];
  const calls = [];
  const requests = [];
  let now = Date.parse("2025-12-11T12:00:00Z");
  const feed = createHundoDailyFeed({ nowMs: () => now, fetchImpl: async uri => {
    const url = new URL(uri);
    calls.push(url.pathname);
    requests.push(url);
    const last = url.pathname.split("/").at(-1);
    let data;
    if (url.pathname.includes("/schedule/")) data = { gameWeek: [day, next] };
    else if (url.pathname.includes("/roster/")) data = rosters[url.pathname.split("/").at(-2)];
    else if (last === "play-by-play") data = lineup;
    else if (last === "boxscore") data = boxes.get(url.pathname.split("/").at(-2));
    else if (last === "landing") data = landings.get(url.pathname.split("/").at(-2));
    else {
      let rows = last === "game" ? states : reports[last];
      const expression = url.searchParams.get("cayenneExp");
      if (last === "game") {
        const match = expression.match(/^id=([1-9]\d{0,12})$/);
        if (!match) return { ok: false, status: 400 };
        rows = rows.filter(row => String(row.id) === match[1]);
      } else if (expression.includes("seasonId")) {
        if (expression !== "gameTypeId=2 and seasonId<=20252026 and seasonId>=20252026" ||
            url.searchParams.get("limit") !== "100") return { ok: false, status: 400 };
        const start = Number(url.searchParams.get("start"));
        data = { data: rows.slice(start, start + 100), total: rows.length };
      } else {
        // Reproduce the NHL rejection of gameId filters and out-of-order dates.
        if (expression !== 'gameDate<="2025-12-10 23:59:59" and gameDate>="2025-12-10" and gameTypeId=2') {
          return { ok: false, status: 400 };
        }
        rows = rows.map(row => ({ ...row, gameDate: day.date }))
          .sort((a, b) => a.gameId - b.gameId || a.playerId - b.playerId);
      }
      if (rejectReport(last)) return { ok: false, status: 400 };
      data = changeReport(last, data ?? { data: rows, total: rows.length }, url);
    }
    return { ok: true, json: async () => structuredClone(data) };
  } });
  return { feed, day, next, landing, lineup, rosters, calls, requests, reports, states, box, boxes, landings,
    advance: () => { now += 600_000; }, setNow: value => { now = value; }, nowMs: () => now };
}

function addCompletedGame(f) {
  const later = { ...structuredClone(f.landing), id: f.landing.id + 1, startTimeUTC: "2025-12-11T02:30:00Z" };
  f.day.games.push(later);
  f.states.push({ ...f.states[0], id: later.id, easternStartTime: "2025-12-10T21:30:00" });
  for (const resource of ["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"]) {
    f.reports[resource].push(...f.reports[resource].map(row => ({ ...row, gameId: later.id })));
  }
  f.boxes.set(String(later.id), { ...structuredClone(f.box), id: later.id, startTimeUTC: later.startTimeUTC });
  f.landings.set(String(later.id), later);
  return later;
}

test("Daily shares one date report per category and exact game states across concurrent rooms", async () => {
  const f = fixture(), slate = await f.feed.getSlate(f.day.date), later = addCompletedGame(f);
  f.advance();
  const [scores, concurrent] = await Promise.all([f.feed.getScores(slate), f.feed.getScores(slate)]);
  assert.deepEqual(scores, concurrent);
  assert.equal(scores.final, true);
  const ids = [String(f.landing.id), String(later.id)].sort();
  for (const resource of ["game", "summary", "realtime", "scoringpergame", "penalties", "penaltyShots"]) {
    const requests = f.requests.filter(url => url.pathname.endsWith("/" + resource));
    const expected = resource === "game" ? ids.map(id => "id=" + id) :
      ['gameDate<="2025-12-10 23:59:59" and gameDate>="2025-12-10" and gameTypeId=2'];
    assert.deepEqual(requests.map(url => url.searchParams.get("cayenneExp")).sort(), expected);
    for (const url of requests) {
      assert.equal(url.searchParams.get("start"), "0");
      assert.equal(url.searchParams.get("limit"), "100");
      if (resource !== "game") {
        assert.equal(url.searchParams.get("isAggregate"), "false");
        assert.equal(url.searchParams.get("isGame"), "true");
      }
    }
  }
  const requestCount = f.requests.length;
  assert.deepEqual(await f.feed.getScores(slate), scores);
  assert.equal(f.requests.length, requestCount, "complete results retain the existing cache instead of refetching reports");
  assert.ok(Object.values(scores.playerStatsById).every(row => row.gamesCollected === 2 && row.statsStatus === "collected"));
});

test("Daily rejects unscheduled games and incomplete pages for every category and game state", async t => {
  for (const resource of ["game", "summary", "realtime", "scoringpergame", "penalties", "penaltyShots"]) {
    for (const fault of ["wrong game", "partial page"]) await t.test(resource + ": " + fault, async () => {
      const f = fixture({ changeReport: (name, page) => {
        if (name !== resource) return page;
        if (fault === "partial page") return { ...page, total: page.total + 1 };
        const property = name === "game" ? "id" : "gameId";
        return { ...page, data: page.data.map((row, index) => index ? row : { ...row, [property]: row[property] + 1 }) };
      } });
      const slate = await f.feed.getSlate(f.day.date);
      await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
      assert.equal(f.feed.readCollectedGame(slate.games[0]), null);
    });
  }
});

test("equality metadata still requires the scheduled season, game type, clubs and start time", async t => {
  for (const [field, value] of [["season", 20242025], ["gameType", 3], ["homeTeamId", 99],
    ["visitingTeamId", 99], ["easternStartTime", "2025-12-10T21:30:00"]]) await t.test(field, async () => {
    const f = fixture();
    f.states[0][field] = value;
    const slate = await f.feed.getSlate(f.day.date);
    await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
    assert.ok(!f.requests.some(url => url.pathname.includes("/skater/")));
    assert.equal(f.feed.readCollectedGame(slate.games[0]), null);
  });
});

test("a failed date report publishes no partial proof and retains bounded failure caching", async () => {
  let incomplete = true;
  const f = fixture({ changeReport: (name, page) => incomplete && name === "penalties" ?
    { ...page, total: page.total + 1 } : page });
  const slate = await f.feed.getSlate(f.day.date);
  addCompletedGame(f);
  f.advance();
  slate.games = (await f.feed.getSchedule(f.day.date)).games;
  await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  for (const game of slate.games) assert.equal(f.feed.readCollectedGame(game), null);
  // Let already queued category reads settle before asserting failure-cache reuse.
  await new Promise(resolve => setImmediate(resolve));
  const requestCount = f.requests.length;
  incomplete = false;
  await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  assert.equal(f.requests.length, requestCount);
  f.setNow(f.nowMs() + 15_001);
  assert.equal((await f.feed.getScores(slate)).final, true);
  for (const game of slate.games) assert.ok(f.feed.readCollectedGame(game));
  assert.equal(f.requests.filter(url => url.pathname.endsWith("/penalties")).length, 2);
});

test("date reports include a later game but its rows are ignored until the next official check", async () => {
  const f = fixture(), slate = await f.feed.getSlate(f.day.date);
  const later = addCompletedGame(f);
  f.states[1].gameStateId = 6;
  f.advance();
  const games = (await f.feed.getSchedule(f.day.date)).games;
  const first = await f.feed.getScores(slate);
  assert.equal(first.final, false);
  assert.ok(f.feed.readCollectedGame(games[0]));
  assert.equal(f.feed.readCollectedGame(games[1]), null);
  assert.ok(!f.calls.some(path => path.includes("/" + later.id + "/boxscore")));
  assert.ok(Object.values(first.playerStatsById).every(p => p.gamesCollected === 1 && p.statsStatus === "partial"));
  f.states[1].gameStateId = 7;
  f.setNow(f.nowMs() + 60_001);
  const final = await f.feed.getScores(slate);
  assert.equal(final.final, true);
  assert.ok(f.feed.readCollectedGame(games[1]));
  for (const player of slate.players) assert.equal(final.pointsByPlayerId[player.id], 2 * first.pointsByPlayerId[player.id]);
});

test("HTTP 400 on skater reports backs off across rooms then retries without publishing partial proof", async () => {
  let rejected = true;
  const f = fixture({ rejectReport: name => name === "summary" && rejected });
  const slate = await f.feed.getSlate(f.day.date);
  const failure = { code: "HUNDO_DAILY_FEED_UNAVAILABLE", status: 503, nhlRequestRejected: true };
  await assert.rejects(f.feed.getScores(slate), failure);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.feed.readCollectedGame(slate.games[0]), null);
  rejected = false;
  f.setNow(f.nowMs() + 4 * 60_000);
  await assert.rejects(f.feed.getScores(structuredClone(slate)), failure);
  assert.equal(f.calls.filter(path => path.endsWith("/summary")).length, 1);
  f.setNow(f.nowMs() + 60_000);
  assert.equal((await f.feed.getScores(slate)).final, true);
  assert.ok(f.feed.readCollectedGame(slate.games[0]));
  assert.equal(f.calls.filter(path => path.endsWith("/summary")).length, 2);
});

test("malformed saved game IDs are rejected before constructing any stats filter", async () => {
  const f = fixture(), slate = await f.feed.getSlate(f.day.date);
  const malformed = { ...slate, games: slate.games.map(game => ({ ...game, id: "2025020477 or id=2025020478" })) };
  const requestCount = f.requests.length;
  await assert.rejects(f.feed.getScores(malformed), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  assert.equal(f.requests.length, requestCount);
});

test("Daily whole-game collection proof is absent until success and reads are isolated by exact identity", async () => {
  const f = fixture(), slate = await f.feed.getSlate(f.day.date), game = slate.games[0];
  const before = f.calls.length;
  assert.equal(f.feed.readCollectedGame(game), null);
  assert.equal(f.calls.length, before);
  const missing = f.reports.penalties.pop();
  await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  assert.equal(f.feed.readCollectedGame(game), null);
  f.reports.penalties.push(missing);
  f.advance();
  await f.feed.getScores(slate);
  const calls = f.calls.length, proof = f.feed.readCollectedGame(game);
  assert.equal(proof.checkedAtMs, f.nowMs());
  for (const field of ["id", "season", "gameType", "startsAtMs", "homeTeamId", "awayTeamId", "homeTeam", "awayTeam"]) {
    assert.equal(f.feed.readCollectedGame({ ...game, [field]: typeof game[field] === "number" ? game[field] + 1 : game[field] + "x" }), null);
  }
  proof.checkedAtMs = 0;
  assert.equal(f.feed.readCollectedGame(game).checkedAtMs, f.nowMs());
  assert.equal(f.calls.length, calls, "proof reads neither fetch nor refresh provider data");
  assert.equal(fixture().feed.readCollectedGame(game), null, "a cold feed never invents collected evidence");
});

test("actual Daily collection turns room and lobby games green without the Leago cache or read-side writes", async t => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { DatabaseSync } = require("node:sqlite");
  const { createDailyService } = require("../../src/daily/createDailyService");
  const f = fixture(), startsAt = Date.parse(f.landing.startTimeUTC);
  f.setNow(startsAt - 60 * 60_000);
  f.day.games[0] = { ...f.landing, gameState: "FUT" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-collected-display-")), filename = path.join(dir, "daily.sqlite");
  const daily = createDailyService({ filename, feed: f.feed, clock: f.nowMs });
  let observer;
  t.after(() => { daily.close(); observer?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const actor = { id: "host", name: "Host" };
  const room = (await daily.create({ actor, input: { name: "Collected", capacity: 2, slateDate: f.day.date } })).room;
  const slate = await f.feed.getSlate(f.day.date), game = slate.games[0];
  observer = new DatabaseSync(filename);
  const snapshot = () => JSON.stringify(observer.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(({ name }) => observer.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()));
  const before = snapshot(), version = observer.prepare("PRAGMA data_version").get().data_version;
  const readStates = async expected => {
    const beforeRoom = f.calls.length;
    assert.equal(daily.room({ actor, roomId: room.id }).room.games[0].statsCollected, expected);
    assert.equal(f.calls.length, beforeRoom, "room GET makes no provider calls");
    const beforeScores = f.calls.filter(url => !url.includes("/schedule/")).length;
    const lobby = await daily.lobby({ actor });
    assert.equal(lobby.slateOptions.find(option => option.date === f.day.date).games[0].statsCollected, expected);
    assert.equal(f.calls.filter(url => !url.includes("/schedule/")).length, beforeScores, "lobby GET never fetches scores");
    assert.equal(snapshot(), before);
    assert.equal(observer.prepare("PRAGMA data_version").get().data_version, version);
  };
  await readStates(false);
  f.setNow(startsAt + 3 * 60 * 60_000);
  f.day.games[0].gameState = "FINAL";
  f.states[0].gameStateId = 6;
  assert.equal((await f.feed.getScores(slate)).final, false);
  assert.equal(f.feed.readCollectedGame(game), null);
  await readStates(false);
  f.advance();
  f.states[0].gameStateId = 7;
  const missing = f.reports.penalties.pop();
  await assert.rejects(f.feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  await readStates(false);
  f.reports.penalties.push(missing);
  f.advance();
  assert.equal((await f.feed.getScores(slate)).final, true);
  assert.ok(f.feed.readCollectedGame(game));
  await readStates(true);
  assert.equal(daily.room({ actor, roomId: room.id }).room.games[0].gameState, "FINAL");
});

test("cached schedule display reads neither fetch nor mutate the cached schedule", async () => {
  const f = fixture();
  assert.equal(f.feed.readSchedule(f.day.date), null);
  assert.equal(f.calls.length, 0);
  const schedule = await f.feed.getSchedule(f.day.date), calls = f.calls.length;
  const read = f.feed.readSchedule(f.day.date);
  assert.deepEqual(read.games, schedule.games);
  read.games[0].gameState = "LIVE";
  assert.deepEqual(f.feed.readSchedule(f.day.date).games, schedule.games);
  assert.equal(f.calls.length, calls);
});

test("custom slates exclude early games before lineup requests and never add another day's game to scoring", async () => {
  const { feed, day, landing, calls, setNow } = fixture();
  const close = Date.parse(landing.startTimeUTC);
  setNow(close - 60 * 60_000);
  day.games[0] = { ...landing, gameState: "FUT" };
  day.games.unshift({ ...landing, id: landing.id - 1, startTimeUTC: new Date(close - 2 * 60 * 60_000).toISOString(), gameState: "FINAL" });
  const slate = await feed.getSlate(day.date, { eligibleAfterMs: close });
  assert.deepEqual(slate.selectedGameIds, [String(landing.id)]);
  assert.deepEqual(slate.games.map(game => game.id), [String(landing.id)]);
  assert.ok(slate.players.every(player => player.gameIds.length === 1 && player.gameIds[0] === String(landing.id)));
  assert.ok(!calls.some(call => call.includes(String(landing.id - 1))), "excluded game's missing lineup never blocks the selected pool");
  day.games.push({ ...landing, id: landing.id + 1, startTimeUTC: new Date(close + 60 * 60_000).toISOString() });
  setNow(close + 10 * 60 * 60_000);
  const scores = await feed.getScores(slate);
  assert.equal(scores.final, true, "unselected unfinished games do not delay the result");
  assert.ok(Object.values(scores.playerStatsById).every(entry => entry.gamesExpected === 1 && entry.gamesCollected === 1));
  assert.ok(Object.values(scores.pointsByPlayerId).some(points => points > 0));
});

test("selected game disqualifications and early rescheduling cannot contribute saved or provisional official points", async () => {
  const { feed, day, landing, setNow } = fixture();
  const close = Date.parse(landing.startTimeUTC);
  setNow(close - 60 * 60_000);
  day.games[0] = { ...landing, gameState: "FUT" };
  const slate = await feed.getSlate(day.date, { eligibleAfterMs: close });
  setNow(close + 10 * 60 * 60_000);
  const disqualified = await feed.getScores({ ...slate, disqualifiedGameIds: [String(landing.id)] });
  assert.equal(disqualified.voided, true);
  assert.ok(Object.values(disqualified.pointsByPlayerId).every(points => points === 0));
  day.games[0].startTimeUTC = new Date(close - 60_000).toISOString();
  setNow(close + 11 * 60 * 60_000);
  const movedEarly = await feed.getScores(slate);
  assert.equal(movedEarly.voided, true);
  assert.ok(Object.values(movedEarly.pointsByPlayerId).every(points => points === 0));
});

test("Pacific schedule includes a late game from the next Eastern date, skips postponements, and never reads rosters for a lobby check", async () => {
  const { feed, day, next, landing, calls } = fixture();
  day.games.unshift({ ...landing, id: landing.id - 1, startTimeUTC: "2025-12-10T17:30:00Z", gameScheduleState: "PPD" });
  next.games.push({ ...landing, id: landing.id + 1, startTimeUTC: "2025-12-11T06:00:00Z" },
    { ...landing, id: landing.id + 2, startTimeUTC: "2025-12-11T08:00:00Z" });
  const [a, b] = await Promise.all([feed.getSchedule(day.date), feed.getSchedule(day.date)]);
  assert.deepEqual(a, b);
  assert.deepEqual(a.games.map(row => row.id), [String(landing.id), String(landing.id + 1)]);
  assert.equal(a.firstGameAt, Date.parse(landing.startTimeUTC));
  assert.equal(calls.length, 1);
});

test("Vancouver game dates use the 07:00 UTC winter boundary, with the previous 08:00 boundary for historical slates", async () => {
  for (const [date, midnight] of [["2026-11-16", "2026-11-17T07:00:00Z"], ["2025-11-16", "2025-11-17T08:00:00Z"]]) {
    const { feed, day, next, landing } = fixture();
    const cutoff = Date.parse(midnight);
    day.date = date;
    day.games = [];
    next.date = midnight.slice(0, 10);
    next.games = [
      { ...landing, startTimeUTC: new Date(cutoff - 1).toISOString() },
      { ...landing, id: landing.id + 1, startTimeUTC: midnight },
    ];
    const result = await feed.getSchedule(date);
    assert.deepEqual(result.games.map(row => row.id), [String(landing.id)]);
    assert.equal(result.firstGameAt, cutoff - 1);
  }
});

test("empty days return no slate; incomplete dates and unknown starts cannot open a room", async () => {
  const { feed, day, landing, next, calls, advance } = fixture();
  day.games = [];
  assert.equal(await feed.getSlate(day.date), null);
  assert.equal(calls.length, 1);
  advance(); day.games = [{ ...landing, gameScheduleState: "TBD" }];
  await assert.rejects(feed.getSlate(day.date), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  advance(); day.games = [landing]; next.date = "2025-12-12";
  await assert.rejects(feed.getSchedule(day.date), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  await assert.rejects(feed.getSchedule("2025-02-30"), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
});

test("room slates share official rosters; a duplicated player on two clubs cannot be sold", async () => {
  const { feed, day, calls, rosters, advance } = fixture();
  const [a, b] = await Promise.all([feed.getSlate(day.date), feed.getSlate(day.date)]);
  assert.deepEqual(a, b);
  assert.equal(calls.filter(path => path.includes("/roster/")).length, 2);
  assert.equal(a.players.length, 37);
  assert.deepEqual(a.players.find(p => p.id === "999"), { id: "999", name: "Scratched Player", position: "C",
    team: "CGY", opponent: "DET", lineupStatus: "projected" });
  assert.equal(a.players.some(p => p.id === "555"), false);
  advance(); rosters.DET.forwards.push(rosters.CGY.forwards[0]);
  await assert.rejects(feed.getSlate(day.date), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
});

test("published game-specific lineups replace projections and do not read current club rosters", async () => {
  const { feed, day, landing, lineup, rosters, calls } = fixture();
  lineup.gameState = "PRE";
  for (const side of ["homeTeam", "awayTeam"]) {
    const team = landing[side];
    const roster = rosters[team.abbrev];
    lineup.rosterSpots.push(...[...roster.forwards, ...roster.defensemen].filter(p => p.id !== 999)
      .map(p => ({ ...p, teamId: team.id, playerId: p.id })), { teamId: team.id, playerId: 555, positionCode: "G" });
  }
  const slate = await feed.getSlate(day.date);
  assert.equal(slate.players.length, 36);
  assert.ok(slate.players.every(player => player.lineupStatus === "confirmed"));
  assert.ok(!slate.players.some(player => player.id === "999" || player.id === "555"));
  assert.ok(!calls.some(path => path.includes("/roster/")));
});

test("confirmed player-game evidence reproduces the season scores including signed totals, positional bonuses, and penalty shots", async () => {
  const { feed, day, reports, calls } = fixture();
  const slate = await feed.getSlate(day.date);
  const [result, replay] = await Promise.all([feed.getScores(slate), feed.getScores(slate)]);
  const categories = normalizeExpandedReports({ ...reports, scoring: reports.scoringpergame });
  assert.equal(result.final, true);
  assert.deepEqual(result, replay);
  assert.equal(calls.filter(path => path.endsWith("/boxscore")).length, 1);
  assert.equal(calls.filter(path => path.endsWith("/landing")).length, 1);
  assert.equal(result.pointsByPlayerId["999"], 0);
  assert.deepEqual(result.playerStatsById["999"], { scoringStats: emptyScoringStats(), statsStatus: "collected",
    gamesCollected: 1, gamesExpected: 1, collectedGameIds: [String(reports.gameId)] }, "A verified scratch has collected zero categories, not pending data");
  assert.equal(Object.keys(result.pointsByPlayerId).length, 37);
  assert.equal(Object.keys(result.playerStatsById).length, 37);
  let negative = false;
  for (const p of slate.players.filter(row => row.id !== "999")) {
    const stats = categories.get(reports.gameId + ":" + p.id);
    const target = calculateExpandedScore(stats, p.position === "D" ? "D" : "F").fantasyPointsHundredths;
    assert.equal(result.pointsByPlayerId[p.id], target);
    const detail = result.playerStatsById[p.id];
    assert.deepEqual(Object.keys(detail.scoringStats), CATEGORY_KEYS);
    assert.deepEqual(detail, { scoringStats: stats, statsStatus: "collected", gamesCollected: 1, gamesExpected: 1, collectedGameIds: [String(reports.gameId)] });
    if (target < 0) negative = true;
  }
  assert.equal(negative, true);
});

test("uncollected games expose pending null categories instead of collected zeroes", async () => {
  const { feed, day, states, calls } = fixture();
  states[0].gameStateId = 6;
  const slate = await feed.getSlate(day.date);
  const result = await feed.getScores(slate);
  assert.equal(result.final, false);
  for (const player of slate.players) {
    assert.equal(result.pointsByPlayerId[player.id], 0);
    assert.deepEqual(result.playerStatsById[player.id], { scoringStats: null, statsStatus: "pending",
      gamesCollected: 0, gamesExpected: 1, collectedGameIds: [] });
  }
  assert.equal(calls.some(path => path.endsWith("/boxscore")), false);
});

test("player collection completes independently of unfinished games involving other clubs", async () => {
  const { feed, day, landing, states, advance } = fixture();
  const slate = await feed.getSlate(day.date);
  day.games.push({ ...landing, id: landing.id + 1, startTimeUTC: "2025-12-11T03:30:00Z",
    homeTeam: { id: 23, abbrev: "VAN" }, awayTeam: { id: 55, abbrev: "SEA" } });
  states.push({ ...states[0], id: landing.id + 1, gameStateId: 6, homeTeamId: 23, visitingTeamId: 55,
    easternStartTime: "2025-12-10T22:30:00" });
  advance();
  const result = await feed.getScores(slate);
  assert.equal(result.final, false);
  for (const detail of Object.values(result.playerStatsById)) {
    assert.equal(detail.statsStatus, "collected");
    assert.equal(detail.gamesCollected, 1);
    assert.equal(detail.gamesExpected, 1);
  }
});

test("two team games retain partial categories until both validate, then sum every category and authoritative points", async () => {
  const { feed, day, reports, states, advance, landing, box, boxes, landings } = fixture();
  const slate = await feed.getSlate(day.date);
  const later = { ...landing, id: landing.id + 1, startTimeUTC: "2025-12-11T03:30:00Z" };
  day.games.push(later);
  states.push({ ...states[0], id: later.id, gameStateId: 6, easternStartTime: "2025-12-10T22:30:00" });
  advance();
  const partial = await feed.getScores(slate);
  assert.equal(partial.final, false);
  for (const detail of Object.values(partial.playerStatsById)) {
    assert.equal(detail.statsStatus, "partial");
    assert.equal(detail.gamesCollected, 1);
    assert.equal(detail.gamesExpected, 2);
    assert.deepEqual(Object.keys(detail.scoringStats), CATEGORY_KEYS);
  }
  for (const key of ["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"]) {
    reports[key].push(...reports[key].map(row => ({ ...row, gameId: later.id })));
  }
  boxes.set(String(later.id), { ...structuredClone(box), id: later.id, startTimeUTC: later.startTimeUTC });
  landings.set(String(later.id), later);
  states[1].gameStateId = 7;
  advance();
  const complete = await feed.getScores(slate);
  assert.equal(complete.final, true);
  for (const player of slate.players) {
    const first = partial.playerStatsById[player.id].scoringStats;
    const expected = Object.fromEntries(CATEGORY_KEYS.map(key => [key, first[key] * 2]));
    assert.deepEqual(complete.playerStatsById[player.id], { scoringStats: expected, statsStatus: "collected",
      gamesCollected: 2, gamesExpected: 2, collectedGameIds: [String(reports.gameId), String(later.id)].sort() });
    assert.equal(complete.pointsByPlayerId[player.id], partial.pointsByPlayerId[player.id] * 2);
    assert.equal(calculateExpandedScore(expected, player.position === "D" ? "D" : "F").fantasyPointsHundredths,
      complete.pointsByPlayerId[player.id]);
  }
});

test("an unofficial game elsewhere keeps the whole day provisional; missing statistics or box data never produce a winner", async () => {
  const { feed, day, reports, states, advance, landing, box } = fixture();
  const slate = await feed.getSlate(day.date);
  const later = { ...landing, id: landing.id + 1, startTimeUTC: "2025-12-11T03:30:00Z" };
  day.games.push(later);
  states.push({ ...states[0], id: later.id, gameStateId: 6, easternStartTime: "2025-12-10T22:30:00" });
  advance();
  const score = await feed.getScores(slate);
  assert.equal(score.final, false);
  assert.ok(Object.values(score.pointsByPlayerId).some(n => n > 0));
  advance(); day.games.pop(); states.pop();
  const missing = reports.penalties.pop();
  await assert.rejects(feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  advance(); reports.penalties.push(missing); box.playerByGameStats.homeTeam.defense.pop();
  await assert.rejects(feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
});

test("a vanished game waits for an official move off the slate; an explicitly postponed fixture contributes zero", async () => {
  const { feed, day, landing, states, advance } = fixture();
  const slate = await feed.getSlate(day.date);
  day.games = []; advance();
  await assert.rejects(feed.getScores(slate), { code: "HUNDO_DAILY_FEED_UNAVAILABLE" });
  states[0].easternStartTime = "2026-01-03T20:30:00"; advance();
  const moved = await feed.getScores(slate);
  assert.ok(moved.final && moved.voided && Object.values(moved.pointsByPlayerId).every(n => n === 0));
  advance(); day.games = [{ ...landing, gameScheduleState: "PPD" }];
  assert.deepEqual(await feed.getScores(slate), moved);
});

test("Daily pool ranks fresh player details by FP/G on the first read and refresh without NHL requests", async () => {
  const { feed, day, calls } = fixture({ rejectReport: () => true });
  const skater = (id, name, gamesPlayed, fantasyPointsHundredths) => ({
    id, name, seasonStatistics: { gamesPlayed, fantasyPointsHundredths },
  });
  const pool = [
    skater("11", "Aaron", 10, 1500), skater("12", "Zane", 2, 800),
    skater("13", "Abel", 0, 0), skater("14", "Ryan", 4, -10),
    skater("15", "Ben", 1, 0), { id: "16", name: "Adam", seasonStatistics: null },
    skater("17", "Chris", 4, 600),
  ];
  const before = structuredClone(pool);
  const rank = () => feed.orderPlayerPool(day.date, pool);
  assert.deepEqual((await rank()).map(p => p.id), ["12", "11", "17", "15", "14", "13", "16"]);
  assert.deepEqual(pool, before);
  pool[0].seasonStatistics.fantasyPointsHundredths = 4001;
  assert.equal((await rank())[0].id, "11", "Use the exact rate even when both round to 4.00");
  assert.deepEqual(calls, [], "Ranking a room with season statistics must not require a schedule or season download");
});

test("Daily pool preserves the supplied order during an NHL rejection and uses local data as soon as available", async () => {
  const { feed, day, calls, setNow, nowMs } = fixture({ rejectReport: () => true });
  const pool = [{ id: "22", name: "Zane" }, { id: "21", name: "Aaron" }];
  const rank = () => feed.orderPlayerPool(day.date, pool);
  assert.deepEqual(await rank(), pool);
  await new Promise(resolve => setImmediate(resolve));
  const count = calls.length;
  assert.ok(calls.some(path => path.endsWith("/skater/summary")));
  setNow(nowMs() + 60_000);
  assert.deepEqual(await rank(), pool);
  pool[1].seasonStatistics = { gamesPlayed: 1, fantasyPointsHundredths: -10 };
  assert.deepEqual(await rank(), [pool[1], pool[0]]);
  assert.equal(calls.length, count, "Rejected NHL queries back off without blocking local ranking");
});

test("Daily pool sorting follows season F/D points per game with stable ties, unplayed skaters last and no exposed scores", async () => {
  const { feed, reports, day, calls, advance } = fixture();
  const base = [21, 22, 23, 24].map((playerId, i) => ({ playerId, gamesPlayed: [1, 3, 2, 2][i], goals: 0, assists: 0 }));
  reports.summary = base.map(row => ({ ...row, evGoals: 0, ppGoals: 0, shGoals: 0, shots: 0, gameWinningGoals: 0 }));
  reports.realtime = base.map((row, i) => ({ ...row, hits: [4, 3, 0, 8][i], blockedShots: 0, giveaways: [0, 0, 2, 0][i], takeaways: 0 }));
  reports.scoringpergame = base.map(row => ({ ...row, totalPrimaryAssists: 0, totalSecondaryAssists: 0 }));
  reports.penalties = base.map(row => ({ ...row, penalties: 0, penaltiesDrawn: 0 }));
  reports.penaltyShots = [];
  const pool = [
    { id: "21", name: "Aaron", position: "LW" }, { id: "23", name: "Bob", position: "C" },
    { id: "99", name: "Chris", position: "D" }, { id: "98", name: "Chris", position: "RW" },
    { id: "22", name: "Zane", position: "D" },
    { id: "24", name: "Aaron", position: "F" },
  ];
  const rank = () => feed.orderPlayerPool(day.date, pool);
  // D's 1.05 FP / 3 GP trails LW's 0.80 / 1 and F's 1.60 / 2.
  // The two Aarons tie on FP/G and name; the ID breaks the tie. Played negative FP/G stays above unplayed.
  const expected = [pool[0], pool[5], pool[4], pool[1], pool[3], pool[2]];
  const [first, concurrent] = await Promise.all([rank(), rank()]);
  assert.deepEqual(first, expected);
  assert.deepEqual(concurrent, expected);
  assert.equal(calls.filter(path => path.endsWith("/skater/summary")).length, 1);
  assert.deepEqual(pool.map(player => player.id), ["21", "23", "99", "98", "22", "24"]);
  advance();
  reports.penalties.pop();
  assert.deepEqual(await rank(), expected, "Keep the previous complete ranking through a partial NHL refresh");
  advance();
  reports.penalties.push({ ...base[3], penalties: 0, penaltiesDrawn: 0 });
  reports.realtime[1].hits = 9;
  assert.equal((await rank())[0].id, "22", "Existing rooms see refreshed season averages");

  // The highest FP/G can be on the second page of the NHL fallback.
  for (const key of ["summary", "realtime", "scoringpergame", "penalties"]) {
    const rows = reports[key];
    rows.push(...Array.from({ length: 97 }, (_, i) => ({ ...rows[0], playerId: 100 + i })));
  }
  reports.realtime.at(-1).hits = 20;
  pool.push({ id: "196", name: "Zoe", position: "F" });
  advance();
  assert.equal((await rank())[0].id, "196");
});
