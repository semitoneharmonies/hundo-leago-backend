const {
  REPOSITORY_ERROR_CODES,
  repositoryError,
} = require("./SqliteRepositoryError");

const REPOSITORY_SCOPES = Object.freeze({
  global: "global",
  requiredLeague: "required_league",
  optionalLeague: "optional_league",
});

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]*$/;

function repositoryDefinition(
  tableName,
  scope,
  {
    keyColumn = "id",
    versioned = false,
  } = {}
) {
  return Object.freeze({
    tableName,
    scope,
    keyColumn,
    versioned,
  });
}

const DEFINITIONS = [
  repositoryDefinition("tourno_rooms", REPOSITORY_SCOPES.global, { keyColumn: "code" }),
  repositoryDefinition("tourno_seats", REPOSITORY_SCOPES.global, { keyColumn: "user_id" }),
  repositoryDefinition("tourno_reports", REPOSITORY_SCOPES.global, { keyColumn: "game_id" }),
  repositoryDefinition("dead_cap_ledger", REPOSITORY_SCOPES.requiredLeague, { keyColumn: "sequence" }),
  repositoryDefinition("mr_boni_guest_runs", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("mr_boni_guest_bests", REPOSITORY_SCOPES.global),
  repositoryDefinition("mr_boni_runs", REPOSITORY_SCOPES.requiredLeague, { versioned: true }),
  repositoryDefinition("mr_boni_bests", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("tip_jar_guest_runs", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("tip_jar_guest_bests", REPOSITORY_SCOPES.global),
  repositoryDefinition("tip_jar_runs", REPOSITORY_SCOPES.requiredLeague, { versioned: true }),
  repositoryDefinition("tip_jar_bests", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("goon_draft_scheduling_receipts", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("push_preferences", REPOSITORY_SCOPES.global, { keyColumn: "user_id" }),
  repositoryDefinition("push_subscriptions", REPOSITORY_SCOPES.global),
  repositoryDefinition("push_deliveries", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("push_event_cursors", REPOSITORY_SCOPES.global, { keyColumn: "source" }),
  repositoryDefinition("push_roster_state", REPOSITORY_SCOPES.requiredLeague, { keyColumn: "team_id" }),
  repositoryDefinition("compact_stat_refreshes", REPOSITORY_SCOPES.global, { keyColumn: "refresh_id" }),
  repositoryDefinition("shared_stat_total_changes", REPOSITORY_SCOPES.global),
  repositoryDefinition("shared_empty_coverage_sets", REPOSITORY_SCOPES.global, { keyColumn: "sha256" }),
  repositoryDefinition("shared_game_evidence_captures", REPOSITORY_SCOPES.global, { keyColumn: "refresh_id" }),
  repositoryDefinition("shared_game_evidence_changes", REPOSITORY_SCOPES.global),
  repositoryDefinition("nhl_completed_game_cache", REPOSITORY_SCOPES.global),
  repositoryDefinition("stat_refresh_payload_retirements", REPOSITORY_SCOPES.global, { keyColumn: "refresh_id" }),
  repositoryDefinition("quote_submissions", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition('league_reset_archives', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_reset_actions', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_help_requests', REPOSITORY_SCOPES.requiredLeague, {versioned:true}),
  repositoryDefinition('league_help_events', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_management_actions', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_scoring_rules', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_auction_schedule_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_calendar_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_private_reveals', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('league_trade_deadline_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('auction_timing_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('fad_auction_clock_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("league_communications", REPOSITORY_SCOPES.requiredLeague, { versioned: true }),
  repositoryDefinition("fad_deadline_controls", REPOSITORY_SCOPES.requiredLeague, { versioned: true }),
  repositoryDefinition("fad_deadline_commands", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("fad_timing_changes", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition('fad_auction_cutoff_settings', REPOSITORY_SCOPES.requiredLeague, {versioned:true}),
  repositoryDefinition('fad_auction_cutoff_changes', REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("player_injury_status", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("player_injury_feed", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("player_injury_events", REPOSITORY_SCOPES.global),
  repositoryDefinition("player_injury_sync", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("player_injury_realtime_mappings", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("player_injury_realtime_feed", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("player_injury_realtime_runs", REPOSITORY_SCOPES.global),
  repositoryDefinition("player_injury_realtime_state", REPOSITORY_SCOPES.global, { versioned: true }),
  repositoryDefinition("trade_participants", REPOSITORY_SCOPES.requiredLeague),
  repositoryDefinition("expanded_stat_refreshes", REPOSITORY_SCOPES.global, { keyColumn: "refresh_id" }),
  repositoryDefinition("expanded_stat_totals", REPOSITORY_SCOPES.global, { keyColumn: "total_id" }),
  repositoryDefinition("expanded_player_game_stats", REPOSITORY_SCOPES.global, { keyColumn: "observation_id" }),
  repositoryDefinition(
    "account_action_tokens",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "account_events",
    REPOSITORY_SCOPES.global
  ),
  repositoryDefinition(
    "administrator_requests",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "application_metadata",
    REPOSITORY_SCOPES.global,
    { keyColumn: "metadata_key" }
  ),
  repositoryDefinition(
    "auction_administration_command_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "auction_contexts",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "auction_bids",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "auction_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "auction_resolutions",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "auctions",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "authentication_rate_limits",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "backup_catalog",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "buyout_obligations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "buyout_years",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "candidate_card_entries",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "candidate_card_help_command_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "candidate_card_help_requests",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "candidate_card_revision_entry_changes",
    REPOSITORY_SCOPES.requiredLeague,
    { keyColumn: "entry_id" }
  ),
  repositoryDefinition(
    "candidate_card_revisions",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "candidate_card_snapshot_entries",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "candidate_card_snapshots",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "candidate_cards",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "commissioner_corrections",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "contract_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "contract_years",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "contracts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "draft_eligibility_snapshots",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_eligible_players",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_lottery_results",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_lottery_runs",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_pick_ownership_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "draft_picks",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "draft_queue_items",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "draft_selections",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "entry_draft_on_clock_trades",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "entry_draft_pick_clocks",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "entry_draft_rollover_bindings",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "entry_draft_schedule_operations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "entry_drafts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_allocation_events",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_allocation_correction_command_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_auction_participants",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_draws",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_eligibility_revalidation_occurrences",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_player_allocations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_readiness_attempts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_readiness_corrective_requeues",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_readiness_operations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_readiness_retry_receipts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_recoveries",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_recovery_action_command_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_rollovers",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_schedule_recoveries",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_schedule_recovery_jobs",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_schedule_recovery_matchups",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_schedule_recovery_weeks",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "free_agent_draft_nomination_queue",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_setup_exemptions",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "free_agent_draft_teams",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "free_agent_drafts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "future_considerations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "idempotency_requests",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "job_runs",
    REPOSITORY_SCOPES.optionalLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "league_activity",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "league_freezes",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "league_invitations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "league_memberships",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "league_player_positions",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "league_settings",
    REPOSITORY_SCOPES.requiredLeague,
    {
      keyColumn: "league_id",
      versioned: true,
    }
  ),
  repositoryDefinition(
    "leagues",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_byes",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "matchup_operations",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "matchup_result_versions",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "matchup_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_roster_game_exclusion_sets",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_roster_locks",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_roster_game_exclusions",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_roster_players",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "matchup_schedule_command_results",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_schedule_job_bindings",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchup_weeks",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "matchups",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "migration_reports",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "nhl_game_state_observation_snapshots",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "nhl_game_state_observations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "notifications",
    REPOSITORY_SCOPES.optionalLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "operational_events",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "outbox_event_audiences",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "outbox_events",
    REPOSITORY_SCOPES.optionalLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "ownership_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "platform_roles",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "player_external_ids",
    REPOSITORY_SCOPES.global
  ),
  repositoryDefinition(
    "player_game_stat_observations",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "player_names",
    REPOSITORY_SCOPES.global
  ),
  repositoryDefinition(
    "player_ownerships",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "player_source_state",
    REPOSITORY_SCOPES.global
  ),
  repositoryDefinition(
    "player_stat_totals",
    REPOSITORY_SCOPES.global
  ),
  repositoryDefinition(
    "players",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "retention_obligations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "retention_years",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "roster_display_order_entries",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "roster_display_order_sets",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "season_matchup_schedule_generations",
    REPOSITORY_SCOPES.requiredLeague,
    {
      keyColumn: "schedule_operation_id",
      versioned: true,
    }
  ),
  repositoryDefinition(
    "season_rollover_items",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "season_rollover_attempts",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "season_rollover_occurrences",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "seasons",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "season_rollovers",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "security_audit_events",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "sessions",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "standings_operations",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "standings_rows",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "standings_snapshot_finalizations",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "standings_snapshot_result_versions",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "standings_snapshot_team_identities",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "standings_snapshots",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "stat_refresh_player_game_coverage_entries",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "stat_refresh_player_game_sets",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "stat_refreshes",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "stat_snapshot_players",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "stat_snapshots",
    REPOSITORY_SCOPES.optionalLeague
  ),
  repositoryDefinition(
    "stat_sources",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "team_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "team_manager_assignments",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "team_logo_objects",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "teams",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "trade_assets",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "trade_events",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "trade_future_consideration_acceptances",
    REPOSITORY_SCOPES.requiredLeague
  ),
  repositoryDefinition(
    "trades",
    REPOSITORY_SCOPES.requiredLeague,
    { versioned: true }
  ),
  repositoryDefinition(
    "user_credentials",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
  repositoryDefinition(
    "users",
    REPOSITORY_SCOPES.global,
    { versioned: true }
  ),
];

function validateRepositoryCatalog(definitions) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.catalogInvalid,
      "The repository catalog must contain definitions."
    );
  }

  const validScopes = new Set(Object.values(REPOSITORY_SCOPES));
  const tableNames = new Set();

  for (const definition of definitions) {
    if (
      !definition ||
      !IDENTIFIER_PATTERN.test(definition.tableName || "") ||
      !IDENTIFIER_PATTERN.test(definition.keyColumn || "") ||
      !validScopes.has(definition.scope) ||
      typeof definition.versioned !== "boolean"
    ) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.catalogInvalid,
        "The repository catalog contains an invalid definition."
      );
    }

    if (tableNames.has(definition.tableName)) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.catalogInvalid,
        "The repository catalog contains a duplicate table.",
        { details: { tableName: definition.tableName } }
      );
    }
    tableNames.add(definition.tableName);
  }

  return true;
}

validateRepositoryCatalog(DEFINITIONS);

const REPOSITORY_CATALOG = Object.freeze([...DEFINITIONS]);
// Retired reset/restore protocols remain pinned to their original table set.
const SCHEMA_54_REPOSITORY_CATALOG = Object.freeze(REPOSITORY_CATALOG.filter(({ tableName }) => !tableName.startsWith("tourno_") && tableName !== "dead_cap_ledger" && !tableName.startsWith("mr_boni_") && !tableName.startsWith("tip_jar_") && tableName !== "goon_draft_scheduling_receipts" && !tableName.startsWith("push_")).filter(
  ({ tableName }) => tableName !== "quote_submissions" && !tableName.startsWith('league_reset_') && !tableName.startsWith('league_help_') && tableName !== 'league_management_actions' && tableName !== 'league_scoring_rules' && tableName !== 'league_auction_schedule_changes' && tableName !== 'league_calendar_changes' && tableName !== 'league_private_reveals' && tableName !== 'fad_auction_clock_changes' && tableName !== 'auction_timing_changes' && tableName !== 'league_trade_deadline_changes' && !tableName.startsWith('fad_auction_cutoff_') && tableName !== "fad_timing_changes" && !tableName.startsWith("fad_deadline_") && !tableName.startsWith("player_injury_") && !["league_communications", "trade_participants", "expanded_stat_refreshes", "expanded_stat_totals", "expanded_player_game_stats"].includes(tableName) && !tableName.startsWith("player_injury_") && !tableName.startsWith("shared_game_evidence_") && !["compact_stat_refreshes", "shared_stat_total_changes", "shared_empty_coverage_sets", "nhl_completed_game_cache", "stat_refresh_payload_retirements", "trade_participants", "expanded_stat_refreshes", "expanded_stat_totals", "expanded_player_game_stats"].includes(tableName)
));

function getRepositoryCatalogForSchemaVersion(schemaVersion) {
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
    throw repositoryError(REPOSITORY_ERROR_CODES.schemaIncompatible, "A migrated database schema is required.");
  }
  return [54, 55, 56].includes(schemaVersion) ? SCHEMA_54_REPOSITORY_CATALOG : REPOSITORY_CATALOG.filter(({ tableName }) =>
    (schemaVersion >= 100 || !tableName.startsWith("tourno_")) &&
    (schemaVersion >= 98 || tableName !== "dead_cap_ledger") &&
    (schemaVersion >= 97 || !tableName.startsWith("player_injury_realtime_")) &&
    (schemaVersion >= 96 || !tableName.startsWith("mr_boni_")) &&
    (schemaVersion >= 95 || !tableName.startsWith("tip_jar_guest_")) &&
    (schemaVersion >= 94 || !tableName.startsWith("tip_jar_")) &&
    (schemaVersion >= 93 || tableName !== "goon_draft_scheduling_receipts") &&
    (schemaVersion >= 92 || !tableName.startsWith("push_")) &&
    (schemaVersion >= 70 || !["compact_stat_refreshes", "shared_stat_total_changes", "shared_empty_coverage_sets"].includes(tableName)) &&
    (schemaVersion >= 69 || !tableName.startsWith("shared_game_evidence_")) &&
    (schemaVersion >= 67 || tableName !== "nhl_completed_game_cache") && (schemaVersion >= 68 || tableName !== "stat_refresh_payload_retirements") &&
    (schemaVersion >= 64 || tableName !== "trade_participants") && (schemaVersion >= 65 || !tableName.startsWith("player_injury_")) &&
    (schemaVersion >= 71 || tableName !== "league_communications") &&
    (schemaVersion >= 72 || !tableName.startsWith("fad_deadline_")) && (schemaVersion >= 73 || tableName !== "fad_timing_changes") &&
    (schemaVersion >= 74 || !tableName.startsWith('fad_auction_cutoff_')) &&
    (schemaVersion >= 75 || tableName !== 'league_trade_deadline_changes') &&
    (schemaVersion >= 76 || tableName !== 'auction_timing_changes') &&
    (schemaVersion >= 78 || tableName !== 'fad_auction_clock_changes') &&
    (schemaVersion >= 79 || tableName !== 'league_private_reveals') &&
    (schemaVersion >= 80 || tableName !== 'league_calendar_changes') &&
    (schemaVersion >= 81 || tableName !== 'league_auction_schedule_changes') &&
    (schemaVersion >= 82 || tableName !== 'league_scoring_rules') &&
    (schemaVersion >= 83 || tableName !== 'league_management_actions') &&
    (schemaVersion >= 85 || !tableName.startsWith('league_help_')) &&
    (schemaVersion >= 87 || !tableName.startsWith('league_reset_')) &&
    (schemaVersion >= 89 || tableName !== "quote_submissions")
  );
}
const REPOSITORY_CATALOG_BY_TABLE = Object.freeze(
  Object.fromEntries(
    REPOSITORY_CATALOG.map((definition) => [
      definition.tableName,
      definition,
    ])
  )
);

function getRepositoryDefinition(tableName) {
  if (
    typeof tableName !== "string" ||
    !REPOSITORY_CATALOG_BY_TABLE[tableName]
  ) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      "An approved repository table name is required."
    );
  }

  return REPOSITORY_CATALOG_BY_TABLE[tableName];
}

module.exports = {
  IDENTIFIER_PATTERN,
  REPOSITORY_CATALOG,
  SCHEMA_54_REPOSITORY_CATALOG,
  REPOSITORY_SCOPES,
  getRepositoryCatalogForSchemaVersion,
  getRepositoryDefinition,
  validateRepositoryCatalog,
};
