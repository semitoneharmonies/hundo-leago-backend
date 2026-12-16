const assert = require("node:assert/strict");
const { test } = require("node:test");
const { normalizePlayerGameCoverageResponse } = require("../../src/domain/statistics/playerGameCoveragePolicy");

function fixture() {
  const playerId = "20000000-0000-4000-8000-000000000001";
  const participation = { providerPlayerId: "8477409", providerTeamId: "13", nhlGameId: "2026020001",
    nhlGameScheduledStartsAtMs: 1_796_688_000_000, gamesPlayed: 1, goals: 1, assists: 0 };
  const game = { providerTeamId: participation.providerTeamId, nhlGameId: participation.nhlGameId,
    nhlGameScheduledStartsAtMs: participation.nhlGameScheduledStartsAtMs, observedGameState: "final",
    completedParticipation: participation };
  const capturedAtMs = participation.nhlGameScheduledStartsAtMs + 86_400_000;
  return { requiredPlayers: [{ playerId, providerPlayerId: participation.providerPlayerId }], requiredPlayerGames: [],
    capturedAtMs, response: { schemaVersion: 2, throughAtMs: capturedAtMs, players: [{
      playerId, providerPlayerId: participation.providerPlayerId, providerTeamId: "14", disposition: "expected_game", games: [game],
    }] }, observationRows: [{ externalPlayerId: participation.providerPlayerId, nhlGameId: participation.nhlGameId,
      nhlGameScheduledStartsAtMs: participation.nhlGameScheduledStartsAtMs, observedGameState: "final",
      goals: 1, assists: 0, nhlPoints: 1, fantasyPointsHundredths: 125, sourceUpdatedAtMs: capturedAtMs - 1 }],
  };
}

function rejects(change, reasonCode) {
  const input = fixture();
  change(input, input.response.players[0], input.response.players[0].games[0]);
  assert.throws(() => normalizePlayerGameCoverageResponse(input), {
    code: "PLAYER_GAME_COVERAGE_RESPONSE_INVALID", reasonCode,
  });
}

test("confirmed participation permits an old team, including a now-unassigned player and a zero-point participant", () => {
  for (const currentTeam of ["14", null]) {
    const input = fixture();
    input.response.players[0].providerTeamId = currentTeam;
    input.response.players[0].games[0].completedParticipation.goals = 0;
    Object.assign(input.observationRows[0], { goals: 0, nhlPoints: 0, fantasyPointsHundredths: 0 });
    const result = normalizePlayerGameCoverageResponse(input);
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.coverage[0].providerTeamId, "13");
    assert.equal(result.observationCount, 1);
    assert.deepEqual(result.requiredPlayerGames, []);
  }
});

test("v2 rejects unsupported former-team appearances and both versions accept current-team coverage", () => {
  rejects((input, player, game) => { delete game.completedParticipation; }, "expected_game_current_team_binding_mismatch");
  for (const schemaVersion of [1, 2]) {
    const input = fixture();
    input.response.schemaVersion = schemaVersion;
    input.response.players[0].providerTeamId = "13";
    delete input.response.players[0].games[0].completedParticipation;
    assert.equal(normalizePlayerGameCoverageResponse(input).observationCount, 1);
  }
});

test("v1 cannot use the participation extension and closed shapes reject bare assertions", () => {
  rejects((input) => { input.response.schemaVersion = 1; }, "shape_invalid");
  rejects((input, player, game) => { game.completedParticipation = true; }, "shape_invalid");
  rejects((input, player, game) => { game.completedParticipation.unexpected = true; }, "shape_invalid");
});

test("participation requires one completed game and cannot relabel scheduled or scratch coverage", () => {
  for (const gamesPlayed of [0, 2, "1"]) {
    rejects((input, player, game) => { game.completedParticipation.gamesPlayed = gamesPlayed; }, "completed_participation_invalid");
  }
  for (const state of ["scheduled", "pre_game", "in_progress", "postponed"]) {
    rejects((input, player, game) => { game.observedGameState = state; }, "completed_participation_invalid");
  }
});

test("participation binds every identity, game start and score to the exact final observation", () => {
  const changes = { providerPlayerId: "8477410", providerTeamId: "14", nhlGameId: "2026020002",
    nhlGameScheduledStartsAtMs: 1_796_688_000_001, goals: 2, assists: 1 };
  for (const [key, value] of Object.entries(changes)) {
    rejects((input, player, game) => { game.completedParticipation[key] = value; }, "completed_participation_binding_mismatch");
  }
  rejects((input) => { input.observationRows = []; }, "completed_participation_binding_mismatch");
  rejects((input) => { input.observationRows[0].observedGameState = "in_progress"; }, "completed_participation_binding_mismatch");
  rejects((input, player, game) => {
    game.nhlGameScheduledStartsAtMs = input.capturedAtMs + 1;
    game.completedParticipation.nhlGameScheduledStartsAtMs = game.nhlGameScheduledStartsAtMs;
    input.observationRows[0].nhlGameScheduledStartsAtMs = game.nhlGameScheduledStartsAtMs;
  }, "completed_participation_binding_mismatch");
});

test("confirmed participation cannot override or omit an exact sealed historical requirement", () => {
  const input = fixture(), player = input.response.players[0], game = player.games[0];
  const required = { playerId: player.playerId, providerPlayerId: player.providerPlayerId,
    providerTeamId: game.providerTeamId, nhlGameId: game.nhlGameId, nhlGameScheduledStartsAtMs: game.nhlGameScheduledStartsAtMs };
  input.requiredPlayerGames = [required];
  const accepted = normalizePlayerGameCoverageResponse(input);
  const legacy = structuredClone(input);
  legacy.response.schemaVersion = 1;
  delete legacy.response.players[0].games[0].completedParticipation;
  assert.deepEqual(accepted, normalizePlayerGameCoverageResponse(legacy), "Normalized stored input is unchanged for sealed historical games");
  input.requiredPlayerGames[0].providerTeamId = "15";
  assert.throws(() => normalizePlayerGameCoverageResponse(input), {
    code: "PLAYER_GAME_COVERAGE_RESPONSE_INVALID", reasonCode: "required_player_game_binding_mismatch",
  });
  input.requiredPlayerGames[0].nhlGameId = "2026020002";
  assert.throws(() => normalizePlayerGameCoverageResponse(input), {
    code: "PLAYER_GAME_COVERAGE_RESPONSE_INCOMPLETE", reasonCode: "required_player_game_set_mismatch",
  });
});

test("duplicate participation games and duplicate player observations remain rejected", () => {
  rejects((input, player, game) => { player.games.push(structuredClone(game)); }, "expected_game_identity_duplicate");
  rejects((input) => { input.observationRows.push(structuredClone(input.observationRows[0])); }, "observation_identity_duplicate");
});
