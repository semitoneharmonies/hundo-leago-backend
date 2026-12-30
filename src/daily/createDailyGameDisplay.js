"use strict";

const { matchesCompletedGame } = require("../domain/statistics/completedGameCachePolicy");
const { vancouverDate } = require("./vancouverDate");
const { SLATE_SELECTION_VERSION } = require("./dailySchedule");

const STATES = new Set(["FUT", "PRE", "LIVE", "CRIT", "FINAL", "OFF"]);

// Only room reads pass a live snapshot. Keep an NHL result separate from the
// independent evidence that Daily has collected a game's fantasy stats.
function roomResult(game, gameState, now, { room, slate, snapshot }) {
  if (!snapshot?.enabled || !["available", "stale"].includes(snapshot.status) || !Array.isArray(snapshot.games) ||
      game.gameType !== 2 || slate.date !== room.date || vancouverDate(game.startsAtMs) !== room.date) return null;
  const id = String(game.id);
  if (slate.selectionVersion === SLATE_SELECTION_VERSION && (game.startsAtMs < slate.eligibleAfterMs ||
      !slate.selectedGameIds?.includes(id) || slate.disqualifiedGameIds?.includes(id))) return null;
  const matches = snapshot.games.filter(row => row?.gameId === id);
  if (matches.length !== 1) return null;
  const row = matches[0];
  if (!row.result || !["live", "final"].includes(row.state) || row.nhlSeasonKey !== game.season ||
      row.startsAtMs !== game.startsAtMs || row.homeTeam !== game.homeTeam || row.awayTeam !== game.awayTeam ||
      row.homeTeamId !== String(game.homeTeamId) || row.awayTeamId !== String(game.awayTeamId) ||
      !Number.isSafeInteger(row.updatedAtMs) || row.updatedAtMs < game.startsAtMs || row.updatedAtMs > now) return null;
  // A last-known live score is not a final score, even after settlement.
  if (row.state === "live" && (room.phase === "finished" || ["FINAL", "OFF"].includes(gameState))) return null;
  return { ...row.result, status: row.state, updatedAtMs: row.updatedAtMs };
}

// Read-only presentation. Validated whole-game evidence, never a final-state label or
// a player's partial collection, proves that the complete game was collected.
function createDailyGameDisplay({ completedGameCache = null, readCollectedGame = null, clock = Date.now } = {}) {
  function project(games, currentGames = null, context = null) {
    const now = clock(), seasons = new Map(), entries = new Map();
    const current = Array.isArray(currentGames) ? new Map(currentGames.map(game => [String(game.id), game])) : null;
    return (games || []).filter(game => game.awayTeam && game.homeTeam).map(game => {
      const latest = current ? current.get(String(game.id)) : game;
      const sameGame = latest && latest.startsAtMs === game.startsAtMs &&
        latest.homeTeam === game.homeTeam && latest.awayTeam === game.awayTeam &&
        (!latest.season || !game.season || latest.season === game.season) &&
        (!latest.gameType || !game.gameType || latest.gameType === game.gameType) &&
        (!latest.homeTeamId || !game.homeTeamId || String(latest.homeTeamId) === String(game.homeTeamId)) &&
        (!latest.awayTeamId || !game.awayTeamId || String(latest.awayTeamId) === String(game.awayTeamId));
      let gameState = sameGame && !latest.excluded && !game.excluded && STATES.has(latest.gameState) ? latest.gameState : null;
      let statsCollected = false;
      const identifiable = sameGame && !latest.excluded && !game.excluded && /^\d{8}$/.test(game.season || "") &&
        Number.isSafeInteger(game.startsAtMs) && game.startsAtMs <= now && game.homeTeamId && game.awayTeamId;
      if (identifiable && readCollectedGame) {
        try {
          const proof = readCollectedGame(game);
          statsCollected = Boolean(proof && [1, 2, 3].includes(game.gameType) &&
            ["id", "season", "gameType", "startsAtMs", "homeTeamId", "awayTeamId", "homeTeam", "awayTeam"].every(field => proof[field] === game[field]) &&
            Number.isSafeInteger(proof.checkedAtMs) && proof.checkedAtMs >= game.startsAtMs && proof.checkedAtMs <= now);
        } catch { statsCollected = false; }
      }
      if (identifiable && !statsCollected && (completedGameCache?.readGame || completedGameCache?.read)) {
        try {
          let entry;
          if (completedGameCache.readGame) {
            const key = game.season + ":" + String(game.id);
            if (!entries.has(key)) {
              entries.set(key, null);
              entries.set(key, completedGameCache.readGame({ season: game.season, expanded: true, gameId: String(game.id) }));
            }
            entry = entries.get(key);
          } else {
            if (!seasons.has(game.season)) seasons.set(game.season, completedGameCache.read({ season: game.season, expanded: true }));
            entry = seasons.get(game.season).get(String(game.id));
          }
          statsCollected = Boolean(entry && Number.isSafeInteger(entry.checkedAtMs) &&
            entry.data?.rows?.length && entry.data?.categories?.length &&
            entry.checkedAtMs >= game.startsAtMs && entry.checkedAtMs <= now && matchesCompletedGame({
              entry, game: { ...game, id: String(game.id), homeTeamId: String(game.homeTeamId), awayTeamId: String(game.awayTeamId) },
              season: game.season, expanded: true,
            }));
        } catch { statsCollected = false; }
      }
      if (statsCollected && !["FINAL", "OFF"].includes(gameState)) gameState = "OFF";
      const result = identifiable && context && roomResult(game, gameState, now, context);
      if (result?.status === "final" && gameState !== "OFF") gameState = "FINAL";
      if (result?.status === "live" && gameState !== "CRIT") gameState = "LIVE";
      return { id: game.id, awayTeam: game.awayTeam, homeTeam: game.homeTeam,
        startsAtMs: Number.isSafeInteger(game.startsAtMs) && game.startsAtMs >= 0 ? game.startsAtMs : null,
        gameState, statsCollected, ...(result && { result }) };
    });
  }
  return Object.freeze({ project });
}

module.exports = { createDailyGameDisplay };
