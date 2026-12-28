const { inScope, START, ORIGINAL_START } = require("../../../domain/matchups/amigoPlayoffs");

// Only the superseded regular week identified by the approved configuration
// is absent from the operating calendar. All other cancellations stay visible.
function readAmigoRetiredWeek(database, leagueId, seasonId) {
  if (!inScope({ leagueId, seasonId })) return null;
  return database.prepare(`SELECT w.id FROM matchup_weeks w
    JOIN matchup_operations op ON op.league_id=w.league_id AND op.season_id=w.season_id
      AND op.operation_type='playoff_configured' AND op.status='succeeded'
      AND json_extract(op.metadata_json,'$.retiredWeekId')=w.id
    WHERE w.league_id=? AND w.season_id=? AND w.week_key='regular-22' AND w.sequence=22
      AND w.status='cancelled' AND w.starts_at_ms=? AND w.ends_at_ms=?`)
    .get(leagueId, seasonId, START, ORIGINAL_START)?.id ?? null;
}

module.exports = { readAmigoRetiredWeek };
