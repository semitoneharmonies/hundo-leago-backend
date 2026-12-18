const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { createNhlCompletedGameAdapter, easternStart } = require("../../src/infrastructure/nhl/NhlCompletedGameAdapter");
const { normalizeStatisticsRows } = require("../../src/domain/statistics/statisticsPolicy");
const { normalizePlayerGameStatisticsRows } = require("../../src/domain/statistics/playerGameStatisticsPolicy");
const { normalizePlayerGameCoverageResponse } = require("../../src/domain/statistics/playerGameCoveragePolicy");
const { normalizeExpandedSnapshot } = require("../../src/domain/statistics/expandedStatisticsSnapshotPolicy");
const { calculateExpandedTeamScore } = require("../../src/domain/matchups/expandedMatchupScoringPolicy");
const { seasonScheduleResponse } = require("../helpers/nhlSeasonScheduleFixture");
const fixtures = require("../fixtures/nhlExpandedScoringGames.json");

function tradedFixture({ providerPlayerId = "8477409", omitOldBoxEntry = false } = {}) {
  // This synthetic trade reuses captured category values. It neither describes
  // a real player's trade nor establishes the cause of a hosted rejection.
  const captured = fixtures.games.find((game) => game.gameId === 2025020001);
  const playerId = "20000000-0000-4000-8000-000000000001";
  let now = Date.parse("2026-12-10T12:00:00Z");
  const games = [
    { id: 2026020001, season: 20262027, gameType: 2, easternStartTime: "2026-12-07T19:00:00", homeTeamId: 13, visitingTeamId: 16, gameStateId: 7 },
    { id: 2026020002, season: 20262027, gameType: 2, easternStartTime: "2026-12-09T19:00:00", homeTeamId: 14, visitingTeamId: 16, gameStateId: 7 },
  ];
  const reports = new Map(games.map((game) => [String(game.id), Object.fromEntries(
    ["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"].map((report) => [report,
      captured[report].map((row) => ({ ...row, gameId: game.id, gameDate: game.easternStartTime.slice(0, 10),
        teamAbbrev: row.homeRoad === "H" ? (game.homeTeamId === 13 ? "FLA" : "TBL") : "CHI",
        opponentTeamAbbrev: row.homeRoad === "H" ? "CHI" : (game.homeTeamId === 13 ? "FLA" : "TBL"),
      })).sort((a, b) => a.playerId - b.playerId),
    ])
  )]));
  const calls = [], cache = new Map();
  const adapter = createNhlCompletedGameAdapter({
    expandedScoringEnabled: true,
    completedGameCache: { read: () => cache, save: entries => entries.forEach(entry => cache.set(entry.gameId, entry)) },
    nowMs: () => now,
    retryDelay: async () => {},
    readCatalogPlayers: () => captured.summary.map((row) => ({ providerPlayerId: String(row.playerId) })),
    fetchImpl: async (uri) => {
      const url = new URL(uri);
      assert.ok(["https://api.nhle.com", "https://api-web.nhle.com"].includes(url.origin));
      calls.push(url.pathname);
      let body = seasonScheduleResponse(url, games);
      if (!body && url.pathname.endsWith("/game")) {
        const expression = url.searchParams.get("cayenneExp");
        assert.match(expression, /^id=\d+$/);
        const selected = games.filter((game) => String(game.id) === expression.slice(3));
        body = { total: selected.length, data: selected };
      } else if (!body && url.pathname === `/v1/player/${providerPlayerId}/landing`) {
        body = { playerId: Number(providerPlayerId), position: "C", currentTeamId: 14, isActive: true };
      } else if (!body && url.pathname.endsWith("/boxscore")) {
        const game = games.find((candidate) => String(candidate.id) === url.pathname.split("/").at(-2));
        assert.ok(game, "Only the two fixture games may be requested");
        const rows = reports.get(String(game.id)).summary.filter(row =>
          !omitOldBoxEntry || game !== games[0] || String(row.playerId) !== providerPlayerId);
        body = { id: game.id, season: game.season, gameType: 2,
          startTimeUTC: new Date(easternStart(game.easternStartTime)).toISOString(),
          homeTeam: { id: game.homeTeamId }, awayTeam: { id: game.visitingTeamId },
          gameState: "OFF", gameScheduleState: "OK",
          playerByGameStats: {
            homeTeam: { forwards: rows.filter((row) => row.homeRoad === "H"), defense: [] },
            awayTeam: { forwards: rows.filter((row) => row.homeRoad === "R"), defense: [] },
          },
        };
      } else if (!body) {
        const report = url.pathname.split("/").at(-1);
        assert.ok(["summary", "realtime", "scoringpergame", "penalties", "penaltyShots"].includes(report), url.pathname);
        const expression = url.searchParams.get("cayenneExp");
        const game = games.find(candidate => {
          const date = candidate.easternStartTime.slice(0, 10);
          return expression === 'gameDate<="' + date + ' 23:59:59" and gameDate>="' + date + '" and gameTypeId=2';
        });
        assert.ok(game, expression);
        assert.equal(url.searchParams.get("start"), "0");
        const rows = reports.get(String(game.id))[report];
        body = { total: rows.length, data: rows };
      }
      return { ok: true, json: async () => structuredClone(body) };
    },
  });
  const requiredPlayers = [{ playerId, providerPlayerId }];
  const requiredPlayerGames = []; // No sealed late-lock exclusion requires either game.
  const input = { nhlSeasonKey: "20262027", requiredPlayers, requiredPlayerGames };
  return { adapter, input, calls, playerId, providerPlayerId, games, setTime: value => { now = value; } };
}

test("accepts confirmed old-team participation while retaining both traded-player games and weekly points", async (t) => {
  const { adapter, input, calls, playerId, providerPlayerId, games } = tradedFixture();
  const { requiredPlayers, requiredPlayerGames } = input;
  const snapshot = await adapter.fetchLiveSnapshot(input);
  assert.equal(calls.filter(path => path.endsWith("/boxscore")).length, 2);
  assert.equal(calls.filter(path => path.includes("/skater/")).length, 10);
  assert.equal(calls.filter(path => path.endsWith("/landing")).length, 1);
  const totals = normalizeStatisticsRows({ rows: snapshot.totalsRows, minimumPlayerCount: 30, sourceUpdatedAtMs: snapshot.totalsSourceUpdatedAtMs });
  const observations = normalizePlayerGameStatisticsRows({ rows: snapshot.playerGameRows, capturedAtMs: snapshot.capturedAtMs });
  const expanded = normalizeExpandedSnapshot(snapshot.expandedScoring, { nhlSeasonKey: "20262027", totals, observations });
  assert.equal(snapshot.playerGameCoverage.players[0].providerTeamId, "14");
  assert.equal(snapshot.playerGameCoverage.schemaVersion, 2);
  assert.deepEqual(snapshot.playerGameCoverage.players[0].games.map((game) => [game.nhlGameId, game.providerTeamId]), [
    ["2026020001", "13"], ["2026020002", "14"],
  ]);
  assert.equal(observations.length, 2);
  assert.equal(snapshot.totalsRows.find((row) => row.playerId === providerPlayerId).gamesPlayed, 2);

  // Exercise the real weekly scoring policy without claiming this local
  // provider snapshot has been persisted or sealed.
  const currentPlayerGames = new Map(observations.map((row) => [`${playerId}\u0000${row.nhlGameId}`, {
    ...row, playerId,
  }]));
  const scoringInput = {
    lock: { legal: 1, team_id: "fixture-team", lock_type: "normal" },
    lockedPlayers: [{ player_id: playerId, player_full_name: "Synthetic traded skater", position_group: "F", slot_number: 1 }],
    currentPlayerGames,
    expandedPlayerGames: expanded.playerGameRows.map((row) => ({ ...row, playerId })),
    excludedPlayerGames: [],
    weekStartsAtMs: Date.parse("2026-12-07T00:00:00Z"),
    weekEndsAtMs: Date.parse("2026-12-14T00:00:00Z"),
  };
  const complete = calculateExpandedTeamScore(scoringInput);
  const filtered = calculateExpandedTeamScore({ ...scoringInput,
    currentPlayerGames: new Map([...currentPlayerGames].filter(([, game]) => game.nhlGameId === "2026020002")),
  });
  assert.equal(complete.players[0].gamesPlayedDelta, 2);
  assert.equal(filtered.players[0].gamesPlayedDelta, 1);
  assert.ok(filtered.scoreHundredths > 0);
  assert.equal(complete.scoreHundredths, 2 * filtered.scoreHundredths);

  const normalized = normalizePlayerGameCoverageResponse({
    requiredPlayers, requiredPlayerGames, response: snapshot.playerGameCoverage,
    observationRows: observations, capturedAtMs: snapshot.capturedAtMs,
  });
  assert.equal(normalized.schemaVersion, 1, "Stored coverage retains its existing schema");
  assert.equal(normalized.expectedPlayerGameCount, 2);
  assert.equal(normalized.observationCount, 2);
  assert.ok(normalized.coverage.every((game) => !Object.hasOwn(game, "completedParticipation")));
  const oldResponse = structuredClone(snapshot.playerGameCoverage);
  oldResponse.schemaVersion = 1;
  for (const game of oldResponse.players[0].games) delete game.completedParticipation;
  assert.deepEqual(normalizePlayerGameCoverageResponse({
    requiredPlayers, requiredPlayerGames, response: oldResponse,
    observationRows: observations, capturedAtMs: snapshot.capturedAtMs,
  }), normalized, "Valid prior production coverage and new participation have identical stored data");
  const sourcePreimage = { season: "20262027", completed: games.map((game) => String(game.id)),
    totals: snapshot.totalsRows, coverage: snapshot.playerGameCoverage.players,
    playerGameRows: snapshot.playerGameRows, nhlGameCollection: snapshot.nhlGameCollection, expandedScoring: snapshot.expandedScoring };
  const sourceHash = (value) => "nhl-completed-v1:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
  assert.equal(snapshot.sourceVersion, sourceHash(sourcePreimage));
  assert.notEqual(snapshot.sourceVersion, sourceHash({ ...sourcePreimage, coverage: oldResponse.players }),
    "The source-version hash binds the additional participation evidence");
  t.diagnostic(JSON.stringify({ fixture: "synthetic trade using captured category values", hostedCauseConfirmed: false,
    coverageGames: 2, weeklyScoreHundredths: complete.scoreHundredths,
    scoreAfterDroppingOldTeamGameHundredths: filtered.scoreHundredths,
    storedCoverageUnchanged: true, confirmedParticipationAccepted: true,
    mockedFetchCalls: calls.length, networkRequests: 0,
  }));
});

test("a zero-point appearance still requires a matching skater in a recent final boxscore", async () => {
  const { adapter, input } = tradedFixture({ providerPlayerId: "8480185", omitOldBoxEntry: true });
  await assert.rejects(adapter.fetchLiveSnapshot(input), {
    code: "NHL_COMPLETED_SNAPSHOT_INVALID", message: "Historical NHL participation has no matching final player evidence.",
  });
});

test("validated historical cache entries prove former-team appearances without extra report or boxscore requests", async () => {
  const { adapter, input, calls, setTime } = tradedFixture({ providerPlayerId: "8480185" });
  setTime(Date.parse("2026-12-22T12:00:00Z"));
  const first = await adapter.fetchLiveSnapshot(input);
  calls.length = 0;
  const cached = await adapter.fetchLiveSnapshot(input);
  assert.deepEqual(cached, first);
  assert.equal(cached.playerGameCoverage.players[0].games[0].completedParticipation.goals, 0);
  assert.ok(!calls.some(path => path.includes("/skater/") || path.endsWith("/boxscore") || path.endsWith("/game")));
});
