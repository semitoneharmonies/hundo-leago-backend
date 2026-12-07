const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createNhlCompletedGameAdapter, PROVIDER_NAME, easternStart } = require("../../src/infrastructure/nhl/NhlCompletedGameAdapter");
const { normalizePlayerGameStatisticsRows } = require("../../src/domain/statistics/playerGameStatisticsPolicy");
const { normalizePlayerGameCoverageResponse } = require("../../src/domain/statistics/playerGameCoveragePolicy");
const { normalizeStatisticsRows } = require("../../src/domain/statistics/statisticsPolicy");
const NOW = Date.parse("2025-10-09T02:00:00Z");
const PLAYER = "20000000-0000-4000-8000-000000000001";
const expandedFixtures = require("../fixtures/nhlExpandedScoringGames.json");
const { normalizeExpandedSnapshot } = require("../../src/domain/statistics/expandedStatisticsSnapshotPolicy");
const { seasonScheduleResponse } = require("../helpers/nhlSeasonScheduleFixture");

test("enabled NHL collector carries all categories and the real penalty-shot exception through a sealed snapshot", async () => {
  // Move captured reports into the target season to exercise its explicit switch.
  const captured = structuredClone(expandedFixtures.games.find(game => game.gameId === 2025020477));
  const gameId = 2026020477;
  for (const report of ["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"]) {
    for (const row of captured[report]) row.gameId = gameId;
  }
  const landing = captured.penaltyShotLandings[0];
  landing.id = gameId; landing.season = 20262027;
  const calls = [];
  const now = Date.parse("2026-12-20T12:00:00Z");
  const chosen = captured.summary.find(row => row.playerId === 8480797);
  const teamId = chosen.homeRoad === "H" ? 13 : 16;
  let incomplete = false;
  const adapter = createNhlCompletedGameAdapter({ expandedScoringEnabled: true, nowMs: () => now, retryDelay: async () => {},
    readCatalogPlayers: () => captured.summary.map(row => ({ providerPlayerId: String(row.playerId) })),
    fetchImpl: async uri => {
      const url = new URL(uri); calls.push(url.pathname);
      const game = { id: gameId, season: 20262027, gameType: 2,
        easternStartTime: "2026-12-10T19:00:00", homeTeamId: 13, visitingTeamId: 16, gameStateId: 7 };
      let data = seasonScheduleResponse(url, [game]);
      if (data) { /* Official season discovery fixture. */ }
      else if (url.pathname.endsWith("/game")) {
        assert.equal(url.searchParams.get("cayenneExp"), `id=${gameId}`);
        data = { total: 1, data: [game] };
      }
      else if (url.pathname.includes("/gamecenter/")) data = landing;
      else if (url.pathname.includes("/player/")) data = { playerId: chosen.playerId, position: "L", currentTeamId: teamId, isActive: true };
      else {
        assert.equal(url.searchParams.get("limit"), "100", "NHL report pages are capped at 100 rows");
        const report = url.pathname.split("/").at(-1);
        const rows = incomplete && report === "penalties" ? captured[report].slice(1) : captured[report];
        assert.ok(rows, url.pathname);
        data = { total: rows.length, data: rows };
      }
      return { ok: true, json: async () => structuredClone(data) };
    },
  });
  const input = { nhlSeasonKey: "20262027", requiredPlayers: [{ playerId: PLAYER, providerPlayerId: String(chosen.playerId) }], requiredPlayerGames: [] };
  const snapshot = await adapter.fetchLiveSnapshot(input);
  const totals = normalizeStatisticsRows({ rows: snapshot.totalsRows, minimumPlayerCount: 30, sourceUpdatedAtMs: snapshot.totalsSourceUpdatedAtMs });
  const observations = normalizePlayerGameStatisticsRows({ rows: snapshot.playerGameRows, capturedAtMs: snapshot.capturedAtMs });
  const expanded = normalizeExpandedSnapshot(snapshot.expandedScoring, { nhlSeasonKey: input.nhlSeasonKey, totals, observations });
  const scored = expanded.playerGameRows[0];
  assert.equal(scored.playerId, "8480797");
  assert.equal(scored.gamesPlayed, 1);
  assert.equal(scored.scoringStats.evenStrengthGoals, 1);
  assert.equal(scored.scoringStats.shortHandedGoals, 0);
  assert.equal(Object.keys(scored.scoringStats).length, 13);
  assert.ok(calls.some(path => path.endsWith("/penaltyShots")));
  incomplete = true;
  await assert.rejects(adapter.fetchLiveSnapshot(input), { code: "NHL_EXPANDED_REPORT_INCOMPLETE" });
});

function fixture(overrides = {}) {
  let now = NOW;
  const calls = [];
  const games = [
    { id: 2025020001, season: 20252026, gameType: 2, easternStartTime: "2025-10-07T17:00:00", homeTeamId: 13, visitingTeamId: 16, gameStateId: 7 },
    { id: 2025020002, season: 20252026, gameType: 2, easternStartTime: "2025-10-08T21:00:00", homeTeamId: 13, visitingTeamId: 16, gameStateId: 3 },
  ];
  const rows = Array.from({ length: 36 }, (_, i) => ({ playerId: 8478000 + i, gameId: 2025020001, homeRoad: i < 18 ? "H" : "R", gamesPlayed: 1, goals: i === 0 ? 2 : 0, assists: i === 0 ? 1 : 0, points: i === 0 ? 3 : 0 }));
  const boxes = new Map(games.map((g) => [String(g.id), { id: g.id, season: g.season, gameType: 2, startTimeUTC: new Date(easternStart(g.easternStartTime)).toISOString(), homeTeam: { id: 13 }, awayTeam: { id: 16 }, gameState: g.gameStateId === 7 ? "OFF" : "LIVE", gameScheduleState: "OK", playerByGameStats: { homeTeam: { forwards: rows.slice(0, 18), defense: [] }, awayTeam: { forwards: rows.slice(18), defense: [] } } }]));
  const catalog = rows.map((r) => ({ providerPlayerId: String(r.playerId) }));
  catalog.push({ providerPlayerId: "8999999" });
  const requiredPlayers = [{ playerId: PLAYER, providerPlayerId: "8478000" }];
  const state = { games, rows, boxes, catalog, requiredPlayers };
  overrides.change?.(state);
  const fetchImpl = async (uri) => {
    calls.push(String(uri));
    const u = new URL(uri);
    let data = seasonScheduleResponse(u, games);
    if (data) { /* Official season discovery fixture. */ }
    else if (u.pathname.endsWith("/game")) {
      const expression = u.searchParams.get("cayenneExp");
      assert.match(expression, /^id=\d+$/);
      const selected = games.filter(game => String(game.id) === expression.slice(3));
      data = { data: selected, total: selected.length };
    }
    else if (u.pathname.endsWith("/summary")) data = { data: rows, total: rows.length };
    else if (u.pathname.endsWith("/landing")) data = { playerId: 8478000, position: "D", currentTeamId: 13, isActive: true };
    else data = boxes.get(u.pathname.split("/").at(-2));
    if (overrides.response) return overrides.response(u, data);
    return { ok: true, json: async () => structuredClone(data) };
  };
  const adapter = createNhlCompletedGameAdapter({ fetchImpl, nowMs: () => now, readCatalogPlayers: () => catalog, retryDelay: overrides.retryDelay || (async () => {}) });
  return { adapter, calls, state, setNow: (value) => { now = value; }, input: { nhlSeasonKey: "20252026", requiredPlayers, requiredPlayerGames: [] } };
}

test("NHL completed-game totals exclude live goals, include zero-game catalog players, and satisfy sealed coverage policies", async () => {
  const f = fixture();
  const result = await f.adapter.fetchLiveSnapshot(f.input);
  assert.equal(result.provider, PROVIDER_NAME);
  assert.deepEqual(result.totalsRows[0], { playerId: "8478000", gamesPlayed: 1, goals: 2, assists: 1 });
  assert.deepEqual(result.totalsRows.at(-1), { playerId: "8999999", gamesPlayed: 0, goals: 0, assists: 0 });
  assert.equal(result.playerGameRows.find((row) => row.nhlGameId === "2025020002").goals, 0);
  const observations = normalizePlayerGameStatisticsRows({ rows: result.playerGameRows, capturedAtMs: result.capturedAtMs });
  normalizePlayerGameCoverageResponse({ requiredPlayers: f.input.requiredPlayers, requiredPlayerGames: [], response: result.playerGameCoverage, observationRows: observations, capturedAtMs: result.capturedAtMs });
  const totals = normalizeStatisticsRows({ rows: result.totalsRows, minimumPlayerCount: 30, sourceUpdatedAtMs: result.totalsSourceUpdatedAtMs });
  assert.equal(totals[0].fantasyPointsHundredths, 350);
  const summaryRequest = new URL(f.calls.find((u) => u.includes("/summary")));
  assert.equal(summaryRequest.searchParams.get("cayenneExp"), "gameId in (2025020001)");
});

test("NHL cached game-state lookup makes no external calls and rejects stale evidence", async () => {
  const f = fixture();
  const result = await f.adapter.fetchLiveSnapshot(f.input);
  const games = result.playerGameRows.map(({ nhlGameId, nhlGameScheduledStartsAtMs }) => ({ nhlGameId, nhlGameScheduledStartsAtMs }));
  const count = f.calls.length;
  assert.equal((await f.adapter.fetchGameStates({ nhlSeasonKey: "20252026", requestedAtMs: NOW, games })).games[1].observedGameState, "in_progress");
  assert.equal(f.calls.length, count);
  await assert.rejects(f.adapter.fetchGameStates({ nhlSeasonKey: "20252026", requestedAtMs: NOW + 300_001, games }), { code: "NHL_GAME_STATE_AWAITING_REFRESH" });
});

for (const [label, change] of [
  ["wrong season", ({ games }) => { games[0].season = 20242025; }],
  ["duplicate player game", ({ rows }) => { rows[1] = rows[0]; }],
  ["missing completed-game rows", ({ rows }) => { rows.splice(1); }],
  ["unrequested live-game points", ({ rows }) => { rows[0].gameId = 2025020002; }],
  ["inconsistent points", ({ rows }) => { rows[0].points = 9; }],
  ["missing required identity", ({ catalog }) => { catalog.shift(); }],
  ["incorrect boxscore season", ({ boxes }) => { boxes.get("2025020001").season = 20242025; }],
]) test(`NHL snapshot rejects ${label}`, async () => {
  const f = fixture({ change });
  await assert.rejects(f.adapter.fetchLiveSnapshot(f.input));
});

test("NHL request retries transient service failures with a fixed bound", async () => {
  let attempts = 0;
  const f = fixture({ response: () => { attempts += 1; return { ok: false, status: 503 }; } });
  await assert.rejects(f.adapter.fetchLiveSnapshot(f.input));
  assert.equal(attempts, 3);
});

test("NHL request retries connection resets and timeouts, but rejects malformed JSON immediately", async () => {
  for (const [error, expected] of [[Object.assign(new Error("connection reset"), { code: "ECONNRESET" }), 3], [new DOMException("request timeout", "TimeoutError"), 3], [new SyntaxError("invalid JSON"), 1]]) {
    let attempts = 0;
    const f = fixture({ response: () => { attempts += 1; throw error; } });
    await assert.rejects(f.adapter.fetchLiveSnapshot(f.input));
    assert.equal(attempts, expected);
  }
});

test("NHL rate limits honor seconds, HTTP dates and a conservative missing-header delay", async () => {
  for (const [header, expectedDelay] of [["12", 12_000], [new Date(NOW + 20_000).toUTCString(), 20_000], [null, 30_000]]) {
    const delays = [];
    let attempts = 0;
    const f = fixture({
      retryDelay: async (ms) => { delays.push(ms); },
      response: (url, data) => {
        if (url.pathname.endsWith("/game") && attempts++ === 0) return { ok: false, status: 429, headers: { get: () => header } };
        return { ok: true, json: async () => structuredClone(data) };
      },
    });
    await f.adapter.fetchLiveSnapshot(f.input);
    assert.deepEqual(delays.filter(delay => delay >= 1000), [expectedDelay]);
    assert.equal(attempts, 3);
  }
});

test("NHL long rate limits reject the capture without an early retry", async () => {
  let attempts = 0;
  const delays = [];
  const f = fixture({ retryDelay: async (ms) => { delays.push(ms); }, response: () => {
    attempts += 1;
    return { ok: false, status: 429, headers: { get: () => "120" } };
  } });
  await assert.rejects(f.adapter.fetchLiveSnapshot(f.input), { code: "NHL_COMPLETED_REQUEST_RATE_LIMITED" });
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test("NHL player and boxscore requests are paced without slowing the statistics origin", async () => {
  let elapsed = 0;
  const webStarts = [], statisticsStarts = [];
  const f = fixture({
    change: ({ requiredPlayers }) => {
      for (let i = 1; i < 4; i += 1) requiredPlayers.push({ playerId: `20000000-0000-4000-8000-00000000000${i + 1}`, providerPlayerId: String(8478000 + i) });
    },
    retryDelay: async (ms) => { await new Promise(setImmediate); elapsed += ms; f.setNow(NOW + elapsed); },
    response: (url, data) => {
      (url.origin === "https://api-web.nhle.com" ? webStarts : statisticsStarts).push(elapsed);
      if (url.pathname.endsWith("/landing")) return { ok: true, json: async () => ({ ...data, playerId: Number(url.pathname.split("/").at(-2)) }) };
      return { ok: true, json: async () => structuredClone(data) };
    },
  });
  await f.adapter.fetchLiveSnapshot(f.input);
  assert.equal(statisticsStarts.length, 3);
  assert(statisticsStarts.every(start => start === statisticsStarts[0]));
  assert.equal(webStarts.length, 10);
  assert(webStarts.slice(1).every((start, index) => start - webStarts[index] >= 350));
});

test("NHL completed-game adapter respects Eastern daylight saving time", () => {
  assert.equal(easternStart("2025-10-07T17:00:00"), Date.parse("2025-10-07T21:00:00Z"));
  assert.equal(easternStart("2025-12-07T17:00:00"), Date.parse("2025-12-07T22:00:00Z"));
});

for (const [name, change] of [
  ["wrong game identity", row => { row.id = 2025029999; }],
  ["wrong game type", row => { row.gameType = 3; }],
  ["changed start", row => { row.easternStartTime = "2025-10-07T18:00:00"; }],
  ["changed home team", row => { row.homeTeamId = 14; }],
  ["invalid state", row => { row.gameStateId = "7"; }],
]) test(`individual official game lookup rejects ${name}`, async () => {
  const f = fixture({ response: (url, data) => {
    const result = structuredClone(data);
    if (url.pathname.endsWith("/game")) change(result.data[0]);
    return { ok: true, json: async () => result };
  } });
  await assert.rejects(f.adapter.fetchLiveSnapshot(f.input), { code: "NHL_COMPLETED_SNAPSHOT_INVALID" });
});

test("individual official game lookup rejects missing and multiple game rows", async () => {
  for (const count of [0, 2]) {
    const f = fixture({ response: (url, data) => ({ ok: true, json: async () =>
      url.pathname.endsWith("/game") ? { total: count, data: Array.from({ length: count }, () => data.data[0]) } : structuredClone(data) }) });
    await assert.rejects(f.adapter.fetchLiveSnapshot(f.input), { code: "NHL_COMPLETED_SNAPSHOT_INVALID" });
  }
});

test("future scheduled games need no official game lookup and state 6 is not collected as final", async () => {
  for (const gameStateId of [1, 6]) {
    const f = fixture({ change: ({ games, requiredPlayers }) => {
      requiredPlayers.length = 0;
      for (const game of games) {
        game.gameStateId = gameStateId;
        if (gameStateId === 1) game.easternStartTime = "2025-10-20T17:00:00";
      }
    } });
    const result = await f.adapter.fetchLiveSnapshot(f.input);
    assert(result.totalsRows.every(row => row.gamesPlayed === 0));
    assert(!f.calls.some(url => url.includes("/skater/")));
    assert.equal(f.calls.filter(url => url.includes("/stats/rest/en/game?")).length, gameStateId === 1 ? 0 : 2);
  }
});

test("100-row report pages retain every completed game and reject a truncated later page", async () => {
  for (const truncated of [false, true]) {
    const f = fixture({ change: ({ games, rows, requiredPlayers }) => {
      requiredPlayers.length = 0;
      const originalGame = games[0], originalRows = [...rows];
      games.splice(0, games.length, ...[1, 2, 3].map(number => ({ ...originalGame, id: 2025020000 + number })));
      rows.splice(0, rows.length, ...originalRows.flatMap(row => games.map(game => ({ ...row, gameId: game.id }))));
    }, response: (url, data) => {
      if (!url.pathname.endsWith("/summary")) return { ok: true, json: async () => structuredClone(data) };
      assert.equal(url.searchParams.get("limit"), "100");
      const start = Number(url.searchParams.get("start"));
      return { ok: true, json: async () => ({ total: data.total,
        data: data.data.slice(start, start + (truncated && start > 0 ? 7 : 100)) }) };
    } });
    if (truncated) await assert.rejects(f.adapter.fetchLiveSnapshot(f.input), { code: "NHL_COMPLETED_SNAPSHOT_INVALID" });
    else {
      const result = await f.adapter.fetchLiveSnapshot(f.input);
      assert.equal(result.totalsRows[0].gamesPlayed, 3);
      assert.equal(result.totalsRows[0].goals, 6);
    }
    assert.deepEqual(f.calls.filter(url => url.includes("/summary?")).map(url => new URL(url).searchParams.get("start")), ["0", "100"]);
  }
});

test("50-game batches preserve expanded contributions across the final partial batch and reject an omitted game", async () => {
  const captured = expandedFixtures.games.find(game => game.gameId === 2025020477);
  const chosenId = "8480797", count = 53, now = Date.parse("2026-12-20T12:00:00Z");
  async function collect(gameCount, omitLast = false) {
    const games = Array.from({ length: gameCount }, (_, index) => ({
      id: 2026020001 + index, season: 20262027, gameType: 2,
      easternStartTime: new Date(Date.parse("2026-10-01T00:00:00Z") + index * 86_400_000).toISOString().slice(0, 10) + "T19:00:00",
      homeTeamId: 13, visitingTeamId: 16, gameStateId: 7,
    }));
    const selected = captured.summary.find(row => String(row.playerId) === chosenId);
    const batches = new Map();
    const adapter = createNhlCompletedGameAdapter({ expandedScoringEnabled: true, nowMs: () => now, retryDelay: async () => {},
      readCatalogPlayers: () => captured.summary.map(row => ({ providerPlayerId: String(row.playerId) })),
      fetchImpl: async uri => {
        const url = new URL(uri);
        let body = seasonScheduleResponse(url, games);
        if (!body && url.pathname.endsWith("/game")) {
          const expression = url.searchParams.get("cayenneExp"); assert.match(expression, /^id=\d+$/);
          const rows = games.filter(game => String(game.id) === expression.slice(3)); body = { total: rows.length, data: rows };
        } else if (!body && url.pathname.includes("/player/")) {
          body = { playerId: Number(chosenId), position: "L", currentTeamId: selected.homeRoad === "H" ? 13 : 16, isActive: true };
        } else if (!body && url.pathname.includes("/gamecenter/")) {
          const id = Number(url.pathname.split("/").at(-2)); assert(games.some(game => game.id === id));
          body = { ...structuredClone(captured.penaltyShotLandings[0]), id, season: 20262027 };
        } else if (!body) {
          const report = url.pathname.split("/").at(-1), expression = url.searchParams.get("cayenneExp");
          const ids = expression.match(/\d{10}/g).map(Number); assert(ids.length <= 50);
          assert.equal(url.searchParams.get("limit"), "100"); assert(captured[report]);
          if (report === "summary" && url.searchParams.get("start") === "0") batches.set(expression, ids);
          const rows = ids.filter(id => !omitLast || id !== games.at(-1).id)
            .flatMap(gameId => captured[report].map(row => ({ ...row, gameId })))
            .sort((a, b) => a.playerId - b.playerId || a.gameId - b.gameId);
          const start = Number(url.searchParams.get("start")); body = { total: rows.length, data: rows.slice(start, start + 100) };
        }
        return { ok: true, json: async () => structuredClone(body) };
      },
    });
    const result = await adapter.fetchLiveSnapshot({ nhlSeasonKey: "20262027",
      requiredPlayers: [{ playerId: PLAYER, providerPlayerId: chosenId }], requiredPlayerGames: [] });
    return { result, batches: [...batches.values()], games };
  }
  const one = await collect(1), many = await collect(count);
  assert.deepEqual(many.batches.map(ids => ids.length), [50, 3]);
  assert.deepEqual(many.batches.flat(), many.games.map(game => game.id));
  assert.deepEqual(many.result.totalsRows, one.result.totalsRows.map(row => ({ ...row,
    gamesPlayed: row.gamesPlayed * count, goals: row.goals * count, assists: row.assists * count })));
  assert.deepEqual(many.result.expandedScoring.totalsRows, one.result.expandedScoring.totalsRows.map(row => ({ ...row,
    scoringStats: Object.fromEntries(Object.entries(row.scoringStats).map(([category, value]) => [category, value * count])) })));
  assert.equal(many.result.playerGameRows.length, count);
  assert.deepEqual(many.result.playerGameRows.map(row => row.nhlGameId), many.games.map(game => String(game.id)));
  assert(many.result.playerGameRows.every(row => row.goals === one.result.playerGameRows[0].goals && row.assists === one.result.playerGameRows[0].assists));
  assert.equal(many.result.playerGameCoverage.players[0].games.length, count);
  assert(many.result.expandedScoring.playerGameRows.every(row => JSON.stringify(row.scoringStats) === JSON.stringify(one.result.expandedScoring.playerGameRows[0].scoringStats)));
  await assert.rejects(collect(count, true), { code: "NHL_COMPLETED_SNAPSHOT_INVALID" });
});
