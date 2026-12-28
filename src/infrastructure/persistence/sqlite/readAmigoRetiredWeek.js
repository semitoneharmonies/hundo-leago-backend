const { LEAGUE, SEASON, START, ORIGINAL_START, getPlayoffRules } = require("../../../domain/matchups/amigoPlayoffs");

// Only the superseded regular week identified by the approved configuration
// is absent from the operating calendar. All other cancellations stay visible.
function readAmigoRetiredWeek(database, leagueId, seasonId) {
  if (leagueId !== LEAGUE || seasonId !== SEASON) return null;
  return database.prepare(`SELECT w.id FROM matchup_weeks w
    JOIN matchup_operations op ON op.league_id=w.league_id AND op.season_id=w.season_id
      AND op.operation_type='playoff_configured' AND op.status='succeeded'
      AND json_extract(op.metadata_json,'$.retiredWeekId')=w.id
    WHERE w.league_id=? AND w.season_id=? AND w.week_key='regular-22' AND w.sequence=22
      AND w.status='cancelled' AND w.starts_at_ms=? AND w.ends_at_ms=?`)
    .get(leagueId, seasonId, START, ORIGINAL_START)?.id ?? null;
}

// Goon Spoons keeps every regular week. Confirmation still separates its
// playoff rounds from regular standings and protects the approved calendar.
function readPlayoffSchedule(database, leagueId, seasonId) {
  const rules = getPlayoffRules(leagueId, seasonId);
  if (!rules) return null;
  const retiredWeekId = readAmigoRetiredWeek(database, leagueId, seasonId);
  if (leagueId === LEAGUE) {
    if (!retiredWeekId) return null;
  } else if (!database.prepare(`SELECT 1 FROM matchup_operations
    WHERE league_id=? AND season_id=? AND operation_type='playoff_configured' AND status='succeeded'`)
    .get(leagueId, seasonId)) return null;
  return { retiredWeekId, windows: rules.WINDOWS };
}

module.exports = { readAmigoRetiredWeek, readPlayoffSchedule };
