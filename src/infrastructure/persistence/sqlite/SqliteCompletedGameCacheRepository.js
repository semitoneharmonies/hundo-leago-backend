const { randomUUID } = require("node:crypto");
const { validAdvancedEntry } = require('../../../domain/statistics/playerAdvancedStatisticsPolicy');

function createSqliteCompletedGameCacheRepository({ database }) {
  const read = database.prepare("SELECT nhl_game_id, entry_json FROM nhl_completed_game_cache WHERE nhl_season_key = ? AND expanded = ?");
  const readGame = database.prepare("SELECT entry_json FROM nhl_completed_game_cache WHERE nhl_season_key = ? AND nhl_game_id = ? AND expanded = ?");
  const write = database.prepare(`INSERT INTO nhl_completed_game_cache
    (id, nhl_season_key, nhl_game_id, expanded, checked_at_ms, entry_json) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(nhl_season_key, nhl_game_id, expanded) DO UPDATE SET
    checked_at_ms = excluded.checked_at_ms, entry_json = excluded.entry_json
    WHERE excluded.checked_at_ms >= nhl_completed_game_cache.checked_at_ms`);
  const save = database.transaction(entries => {
    for (const entry of entries) {
      const stored = readGame.get(entry.season, String(entry.gameId), Number(entry.expanded));
      const previous = stored ? JSON.parse(stored.entry_json) : null;
      // Core and optional captures advance independently. A concurrent older
      // refresh cannot erase newer advanced evidence or replace newer FP data.
      const merged = { ...(previous && previous.checkedAtMs > entry.checkedAtMs ? previous : entry) };
      const candidates = [previous, entry].filter(value => value?.identity === merged.identity);
      const advanced = candidates.map(value => value.advanced).filter(value => validAdvancedEntry(value, merged.identity))
        .sort((a, b) => b.checkedAtMs - a.checkedAtMs)[0];
      delete merged.advanced;
      if (advanced) merged.advanced = advanced;
      const attempted = candidates.map(value => value.advancedAttemptedAtMs).filter(value => Number.isSafeInteger(value) && value >= 0);
      if (attempted.length) merged.advancedAttemptedAtMs = Math.max(...attempted);
      write.run(randomUUID(), merged.season, String(entry.gameId), Number(merged.expanded), merged.checkedAtMs, JSON.stringify(merged));
    }
  });
  return Object.freeze({
    read({ season, expanded }) {
      return new Map(read.all(season, Number(expanded)).map(row => [row.nhl_game_id, JSON.parse(row.entry_json)]));
    },
    readGame({ season, expanded, gameId }) {
      const row = readGame.get(season, String(gameId), Number(expanded));
      return row ? JSON.parse(row.entry_json) : null;
    },
    save(entries) { save.immediate(entries); },
  });
}
module.exports = { createSqliteCompletedGameCacheRepository };
