const crypto = require("node:crypto");
const { createSqliteTradeParticipants } = require("./SqliteTradeParticipants");
const { createSqliteTradeVisibility } = require("./SqliteTradeVisibility");
const { createSqliteDeadCapRepository } = require("./SqliteDeadCapRepository");

const {
  TRADE_ASSET_CODES,
  TradeAssetPolicyError,
  assertNewTradeProposalAssetTypes,
  assertActiveTradeAssetTypes,
  publicTradeAssetSnapshot,
  assertSnapshot,
  validateTradeProposalCreationCommand,
} = require("../../../domain/trades/tradeAssetPolicy");
const {
  TradeProposalFoundationPolicyError,
  assertNewTradeProposalCreationAuthority,
  assertTradeProposalFoundationState,
  projectTradeProposalRow,
} = require("../../../domain/trades/tradeProposalPolicy");
const {
  TRADE_LIFECYCLE_CODES,
  TradeLifecyclePolicyError,
  assertTradeAcceptancePreviewState,
  assertTradeLifecycleState,
  expectedManagerTeamId,
  validateTradeAcceptancePreviewCommand,
  validateTradeLifecycleCommand,
} = require("../../../domain/trades/tradeLifecyclePolicy");
const {
  TRADE_EXECUTION_CODES,
  TradeExecutionPolicyError,
  assertTradeApprovalState,
  assertTradeExecutionState,
  validateTradeApprovalCommand,
  validateTradeExecutionCommand,
} = require("../../../domain/trades/tradeExecutionPolicy");
const {
  REPOSITORY_ERROR_CODES,
  mapRepositoryError,
  repositoryError,
} = require("./SqliteRepositoryError");
const {
  resolveSqliteTradeProposalCancellationWriter,
} = require("./SqliteTradeProposalCancellationWriter");
const {
  resolveSqliteTradePublicationWriter,
} = require("./SqliteTradePublicationWriter");
const {
  resolveSqliteNotificationWriter,
} = require("./SqliteNotificationWriter");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATION = "trade.propose";
const OWNERSHIP_TRANSFER_KEYS = Object.freeze([
  "sourceTeamId",
  "destinationTeamId",
  "sourceOwnershipId",
  "sourceOwnershipVersion",
  "destinationOwnershipId",
  "destinationOwnershipVersion",
]);

function stableId(value) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      "A canonical stable identifier is required."
    );
  }
  return value;
}

function persistedAggregateFail(message) {
  throw repositoryError(
    REPOSITORY_ERROR_CODES.schemaIncompatible,
    message
  );
}

function exactPersistedObject(value, keys, description) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join("\u0000") !==
      [...keys].sort().join("\u0000")
  ) {
    persistedAggregateFail(
      `The accepted trade has an invalid ${description}.`
    );
  }
  return value;
}

function persistedStableId(value, description) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    persistedAggregateFail(
      `The accepted trade has an invalid ${description}.`
    );
  }
  return value;
}

function persistedPositiveVersion(value, description) {
  if (!Number.isSafeInteger(value) || value < 1) {
    persistedAggregateFail(
      `The accepted trade has an invalid ${description}.`
    );
  }
  return value;
}

function parsePersistedObject(value, description) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    persistedAggregateFail(
      `The accepted trade has invalid ${description}.`
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    persistedAggregateFail(
      `The accepted trade has invalid ${description}.`
    );
  }
  return parsed;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function freezeRow(row) {
  return row ? Object.freeze({ ...row }) : null;
}

function projectEffectiveTrade(row) {
  if (!row) return null;
  const { projected_status: projectedStatus, ...trade } = row;
  return Object.freeze({ ...trade, status: projectedStatus });
}

function policyFail(reasonCode) {
  throw new TradeAssetPolicyError(reasonCode);
}

function createRequestHash(command) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        leagueId: command.leagueId,
        seasonId: command.seasonId,
        proposingTeamId: command.proposingTeamId,
        receivingTeamId: command.receivingTeamId,
        actorUserId: command.actorUserId,
        actorMembershipId: command.actorMembershipId,
        actorAuthority: command.actorAuthority,
        ...(Object.hasOwn(command, "note") ? { note: command.note } : {}),
        ...(command.participantTeamIds ? { participantTeamIds: command.participantTeamIds } : {}),
        assets: command.assets.map(({ id, createdAtMs, ...asset }) => asset),
      }),
      "utf8"
    )
    .digest("hex");
}

function createLifecycleRequestHash(command) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        leagueId: command.leagueId,
        tradeId: command.tradeId,
        action: command.action,
        ...(command.respondingTeamId === undefined ? {} : { respondingTeamId: command.respondingTeamId }),
        actorUserId: command.actorUserId,
        actorMembershipId: command.actorMembershipId,
        actorAuthority: command.actorAuthority,
      }),
      "utf8"
    )
    .digest("hex");
}

function createExecutionRequestHash(command) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        leagueId: command.leagueId,
        tradeId: command.tradeId,
        ...(command.respondingTeamId === undefined ? {} : { respondingTeamId: command.respondingTeamId }),
        actorUserId: command.actorUserId,
        actorMembershipId: command.actorMembershipId,
        actorAuthority: command.actorAuthority,
      }),
      "utf8"
    )
    .digest("hex");
}

function deterministicUuid(value) {
  const hex = crypto.createHash("sha256").update(value, "utf8").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-` +
    `8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function lifecycleStorageStatus(action) {
  return action === "reject" ? "declined" : "cancelled";
}

function lifecycleEventType(action) {
  return action === "reject" ? "proposal_rejected" : "proposal_cancelled";
}

function displayStatus(storageStatus) {
  return storageStatus === "awaiting_commissioner_approval"
    ? "Awaiting Commissioner Approval"
    : "Pending";
}

function createSqliteTradeProposalRepository({
  database,
  candidateCardSummerSynchronizer,
  leagueOutboxWriter,
  notificationWriter,
  tradePublicationWriter,
  tradeProposalCancellationWriter,
} = {}) {
  if (
    !candidateCardSummerSynchronizer ||
    typeof candidateCardSummerSynchronizer.synchronize !== "function"
  ) {
    throw new TypeError(
      "createSqliteTradeProposalRepository requires a Candidate Card summer synchronizer"
    );
  }
  const participants = createSqliteTradeParticipants(database);
  const tradeVisibility = createSqliteTradeVisibility(database);
  const deadCap = createSqliteDeadCapRepository({ database });
  let notificationsRepository;
  let publicationWriter;
  let cancellationWriter;
  let listReceivingManagersStatement;
  let loadFoundationStateStatement;
  let listVisibleStatement;
  let findVisibleDetailStatement;
  let findIdempotencyStatement;
  let insertIdempotencyStatement;
  let completeIdempotencyStatement;
  let insertTradeStatement;
  let insertAssetStatement;
  let insertEventStatement;
  let findTradeStatement;
  let listTradeAssetsStatement;
  let listTradeEventsStatement;
  let findTradeEventStatement;
  let findContractStatement;
  let listContractYearsStatement;
  let findProspectStatement;
  let findDraftPickStatement;
  let findRetentionStatement;
  let listRetentionYearsStatement;
  let findBuyoutStatement;
  let listBuyoutYearsStatement;
  let findFutureConsiderationStatement;
  let summarizeContractRetentionStatement;
  let countTeamRetentionSlotsStatement;
  let findTeamContractRetentionStatement;
  let findLifecycleParticipantsStatement;
  let loadLifecycleStateStatement;
  let findLifecycleIdempotencyStatement;
  let insertLifecycleIdempotencyStatement;
  let updateLifecycleTradeStatement;
  let updateAwaitingApprovalTradeStatement;
  let insertFutureConsiderationAcceptanceStatement;
  let findFutureConsiderationAcceptanceStatement;
  let insertLifecycleEventStatement;
  let findLifecycleEventStatement;
  let loadAcceptanceSettingsStatement;
  let listAcceptanceRosterStatement;
  let listAcceptanceRetentionsStatement;
  let listAcceptanceBuyoutsStatement;
  let updateExecutionTradeStatement;
  let deleteExecutionRosterDisplayOrderStatement;
  let deleteExecutionOwnershipStatement;
  let insertExecutionOwnershipStatement;
  let updateExecutionContractStatement;
  let insertExecutionOwnershipEventStatement;
  let insertExecutionContractEventStatement;
  let updateExecutionDraftPickStatement;
  let insertExecutionDraftPickEventStatement;
  let updateExecutionRetentionStatement;
  let updateExecutionBuyoutStatement;
  let insertExecutionRetentionStatement;
  let insertExecutionRetentionYearStatement;
  let insertExecutionFutureConsiderationStatement;
  let updateExecutionFutureConsiderationStatement;
  let resolveExecutionFutureConsiderationStatement;
  let listConflictingTradesStatement;
  let findExecutionEventStatement;
  let listExecutionOwnershipEventsStatement;
  let findExecutionOwnershipStatement;
  try {
    notificationsRepository = resolveSqliteNotificationWriter({
      database,
      notificationWriter,
    });
    publicationWriter = resolveSqliteTradePublicationWriter({
      database,
      leagueOutboxWriter,
      tradePublicationWriter,
    });
    cancellationWriter = resolveSqliteTradeProposalCancellationWriter({
      database,
      leagueOutboxWriter,
      tradePublicationWriter: publicationWriter,
      tradeProposalCancellationWriter,
    });
    listReceivingManagersStatement = database.prepare(`
      SELECT DISTINCT
        assignment.user_id,
        proposing_team.name AS proposing_team_name,
        receiving_team.name AS receiving_team_name
      FROM teams AS receiving_team
      INNER JOIN teams AS proposing_team
        ON proposing_team.league_id = receiving_team.league_id
       AND proposing_team.id = @proposingTeamId
      INNER JOIN team_manager_assignments AS assignment
        ON assignment.league_id = receiving_team.league_id
       AND assignment.team_id = receiving_team.id
       AND assignment.status = 'accepted'
       AND assignment.ended_at_ms IS NULL
      INNER JOIN league_memberships AS membership
        ON membership.id = assignment.membership_id
       AND membership.league_id = receiving_team.league_id
       AND membership.user_id = assignment.user_id
       AND membership.status = 'active'
       AND membership.ended_at_ms IS NULL
      INNER JOIN users
        ON users.id = assignment.user_id
       AND users.status = 'active'
      WHERE receiving_team.league_id = @leagueId
        AND receiving_team.id = @receivingTeamId
        AND receiving_team.status <> 'erased'
        AND assignment.user_id <> @actorUserId
      ORDER BY assignment.user_id ASC
    `);
    loadFoundationStateStatement = database.prepare(`
      SELECT
        leagues.status AS league_status,
        leagues.commissioner_membership_id AS commissioner_membership_id,
        leagues.current_season_id AS current_season_id,
        seasons.status AS season_status,
        league_settings.trade_deadline_at_ms AS trade_deadline_at_ms,
        proposing_team.status AS proposing_team_status,
        receiving_team.status AS receiving_team_status,
        league_memberships.permission_category AS membership_permission,
        league_memberships.status AS membership_status,
        team_manager_assignments.status AS assignment_status,
        team_manager_assignments.ended_at_ms AS assignment_ended_at_ms,
        entry_drafts.status AS entry_draft_status,
        entry_drafts.starts_at_ms AS trading_opens_at_ms,
        (SELECT fad.opened_at_ms FROM free_agent_drafts AS fad
          WHERE fad.league_id = leagues.id
            AND fad.season_id = leagues.current_season_id
            AND fad.setup_path = 'no_draft_inaugural'
        ) AS inaugural_trading_opens_at_ms
      FROM leagues
      LEFT JOIN seasons
        ON seasons.league_id = leagues.id
       AND seasons.id = leagues.current_season_id
      LEFT JOIN league_settings
        ON league_settings.league_id = leagues.id
      JOIN teams AS proposing_team
        ON proposing_team.league_id = leagues.id
       AND proposing_team.id = @proposingTeamId
      JOIN teams AS receiving_team
        ON receiving_team.league_id = leagues.id
       AND receiving_team.id = @receivingTeamId
      LEFT JOIN league_memberships
        ON league_memberships.league_id = leagues.id
       AND league_memberships.id = @actorMembershipId
       AND league_memberships.user_id = @actorUserId
      LEFT JOIN team_manager_assignments
        ON team_manager_assignments.league_id = leagues.id
       AND team_manager_assignments.team_id = proposing_team.id
       AND team_manager_assignments.user_id = @actorUserId
       AND team_manager_assignments.membership_id = @actorMembershipId
       AND team_manager_assignments.status = 'accepted'
       AND team_manager_assignments.accepted_at_ms IS NOT NULL
       AND team_manager_assignments.ended_at_ms IS NULL
      LEFT JOIN entry_drafts
        ON entry_drafts.league_id = leagues.id
       AND entry_drafts.season_id = leagues.current_season_id
      WHERE leagues.id = @leagueId
      LIMIT 2
    `);
    listVisibleStatement = database.prepare(`
      SELECT
        trades.id AS trade_id,
        trades.league_id AS league_id,
        trades.season_id AS season_id,
        trades.proposing_team_id AS proposing_team_id,
        proposing_team.name AS proposing_team_name,
        trades.receiving_team_id AS receiving_team_id,
        receiving_team.name AS receiving_team_name,
        trades.proposing_user_id AS proposing_user_id,
        CASE
          WHEN trades.status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = trades.league_id
              AND acceptance.trade_id = trades.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE trades.status
        END AS storage_status,
        trades.created_at_ms AS created_at_ms,
        trades.expires_at_ms AS expires_at_ms,
        trades.effective_deadline_at_ms AS persisted_effective_deadline_at_ms,
        league_settings.trade_deadline_at_ms AS trade_deadline_at_ms,
        trades.responded_at_ms AS responded_at_ms,
        trades.completed_at_ms AS completed_at_ms,
        trades.commissioner_completion_reference
          AS commissioner_completion_reference,
        trades.version AS version
      FROM trades
      JOIN teams AS proposing_team
        ON proposing_team.league_id = trades.league_id
       AND proposing_team.id = trades.proposing_team_id
      JOIN teams AS receiving_team
        ON receiving_team.league_id = trades.league_id
       AND receiving_team.id = trades.receiving_team_id
      LEFT JOIN league_settings
        ON league_settings.league_id = trades.league_id
      WHERE trades.league_id = @leagueId
        AND EXISTS (
          SELECT 1
          FROM league_memberships
          JOIN users ON users.id = league_memberships.user_id
          JOIN leagues ON leagues.id = league_memberships.league_id
          WHERE league_memberships.league_id = trades.league_id
            AND league_memberships.id = @viewerMembershipId
            AND league_memberships.user_id = @viewerUserId
            AND league_memberships.status = 'active'
            AND users.status = 'active'
            AND leagues.status <> 'deleted'
        )
      ORDER BY trades.created_at_ms DESC, trades.id ASC
    `);
    findVisibleDetailStatement = database.prepare(`
      SELECT
        trades.id AS trade_id,
        trades.league_id AS league_id,
        trades.season_id AS season_id,
        trades.proposing_team_id AS proposing_team_id,
        proposing_team.name AS proposing_team_name,
        trades.receiving_team_id AS receiving_team_id,
        receiving_team.name AS receiving_team_name,
        trades.proposing_user_id AS proposing_user_id,
        CASE
          WHEN trades.status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = trades.league_id
              AND acceptance.trade_id = trades.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE trades.status
        END AS storage_status,
        trades.created_at_ms AS created_at_ms,
        trades.expires_at_ms AS expires_at_ms,
        trades.effective_deadline_at_ms AS persisted_effective_deadline_at_ms,
        league_settings.trade_deadline_at_ms AS trade_deadline_at_ms,
        trades.responded_at_ms AS responded_at_ms,
        trades.completed_at_ms AS completed_at_ms,
        trades.commissioner_completion_reference
          AS commissioner_completion_reference,
        trades.version AS version
      FROM trades
      JOIN teams AS proposing_team
        ON proposing_team.league_id = trades.league_id
       AND proposing_team.id = trades.proposing_team_id
      JOIN teams AS receiving_team
        ON receiving_team.league_id = trades.league_id
       AND receiving_team.id = trades.receiving_team_id
      LEFT JOIN league_settings
        ON league_settings.league_id = trades.league_id
      WHERE trades.league_id = @leagueId
        AND trades.id = @tradeId
      LIMIT 2
    `);
    findIdempotencyStatement = database.prepare(`
      SELECT *
      FROM idempotency_requests
      WHERE league_id = @leagueId
        AND actor_user_id = @actorUserId
        AND operation = @operation
        AND client_key = @idempotencyKey
      LIMIT 2
    `);
    insertIdempotencyStatement = database.prepare(`
      INSERT INTO idempotency_requests (
        id, league_id, actor_user_id, operation, client_key,
        request_hash, status, result_type, result_id,
        created_at_ms, completed_at_ms, expires_at_ms
      ) VALUES (
        @idempotencyRequestId, @leagueId, @actorUserId, @operation,
        @idempotencyKey, @requestHash, 'started', NULL, NULL,
        @createdAtMs, NULL, @idempotencyExpiresAtMs
      )
    `);
    completeIdempotencyStatement = database.prepare(`
      UPDATE idempotency_requests
      SET status = 'completed', result_type = 'trade', result_id = @tradeId,
        completed_at_ms = @createdAtMs
      WHERE id = @idempotencyRequestId
        AND league_id = @leagueId
        AND status = 'started'
    `);
    insertTradeStatement = database.prepare(`
      INSERT INTO trades (
        id, league_id, season_id, proposing_team_id, receiving_team_id,
        proposing_user_id, creating_membership_id, creating_authority,
        status, created_at_ms, expires_at_ms, effective_deadline_at_ms,
        responded_at_ms, completed_at_ms, commissioner_completion_reference,
        proposal_model_version, updated_at_ms, version
      ) VALUES (
        @tradeId, @leagueId, @seasonId, @proposingTeamId, @receivingTeamId,
        @actorUserId, @actorMembershipId, @actorAuthority,
        'proposed', @createdAtMs, @expiresAtMs, @effectiveDeadlineAtMs,
        NULL, NULL, NULL, 2, @createdAtMs, 1
      )
    `);
    insertAssetStatement = database.prepare(`
      INSERT INTO trade_assets (
        id, league_id, trade_id, direction, source_team_id,
        destination_team_id, asset_type, contract_id, player_id,
        draft_pick_id, retention_obligation_id, buyout_obligation_id,
        future_consideration_id, requested_retention_contract_id,
        requested_retention_cents, future_consideration_description,
        proposal_snapshot_json, asset_model_version, sequence, created_at_ms,
        dead_cap_annual_amount_cents, dead_cap_term_years, dead_cap_base_season_id
      ) VALUES (
        @id, @leagueId, @tradeId, @direction, @sourceTeamId,
        @destinationTeamId, @assetType, @contractId, @playerId,
        @draftPickId, @retentionObligationId, @buyoutObligationId,
        @futureConsiderationId, @requestedRetentionContractId,
        @requestedRetentionCents, @futureConsiderationDescription,
        @proposalSnapshotJson, 2, @sequence, @createdAtMs,
        @deadCapAnnualAmountCents, @deadCapTermYears, @deadCapBaseSeasonId
      )
    `);
    insertEventStatement = database.prepare(`
      INSERT INTO trade_events (
        id, league_id, season_id, trade_id, actor_user_id,
        event_type, reason, metadata_json, occurred_at_ms
      ) VALUES (
        @eventId, @leagueId, @seasonId, @tradeId, @actorUserId,
        'proposal_created', NULL, @eventMetadataJson, @createdAtMs
      )
    `);
    findTradeStatement = database.prepare(`
      SELECT
        trades.*,
        CASE
          WHEN trades.status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = trades.league_id
              AND acceptance.trade_id = trades.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE trades.status
        END AS projected_status
      FROM trades
      WHERE trades.league_id = @leagueId AND trades.id = @tradeId
      LIMIT 2
    `);
    listTradeAssetsStatement = database.prepare(`
      SELECT * FROM trade_assets
      WHERE league_id = @leagueId AND trade_id = @tradeId
      ORDER BY sequence ASC
    `);
    listTradeEventsStatement = database.prepare(`
      SELECT
        id,
        actor_user_id,
        event_type,
        reason,
        metadata_json,
        occurred_at_ms
      FROM trade_events
      WHERE league_id = @leagueId AND trade_id = @tradeId
      ORDER BY occurred_at_ms ASC, id ASC
    `);
    findTradeEventStatement = database.prepare(`
      SELECT * FROM trade_events
      WHERE league_id = @leagueId
        AND trade_id = @tradeId
        AND event_type = 'proposal_created'
      LIMIT 2
    `);
    findContractStatement = database.prepare(`
      SELECT
        contracts.id AS contract_id,
        contracts.player_id AS player_id,
        contracts.current_team_id AS contract_team_id,
        contracts.contract_type AS contract_type,
        contracts.original_total_value_cents AS original_total_value_cents,
        contracts.original_term_years AS original_term_years,
        contracts.aav_cents AS aav_cents,
        contracts.start_season_id AS start_season_id,
        contracts.status AS contract_status,
        contracts.auction_buyout_lock_expires_at_ms
          AS auction_buyout_lock_expires_at_ms,
        contracts.version AS contract_version,
        players.full_name AS player_name,
        player_ownerships.id AS ownership_id,
        player_ownerships.season_id AS ownership_season_id,
        player_ownerships.team_id AS ownership_team_id,
        player_ownerships.ownership_kind AS ownership_kind,
        player_ownerships.roster_category AS roster_category,
        player_ownerships.position_group AS position_group,
        player_ownerships.slot_number AS slot_number,
        player_ownerships.version AS ownership_version
      FROM contracts
      JOIN players ON players.id = contracts.player_id
      LEFT JOIN player_ownerships
        ON player_ownerships.league_id = contracts.league_id
       AND player_ownerships.player_id = contracts.player_id
      WHERE contracts.league_id = @leagueId
        AND contracts.id = @contractId
      LIMIT 2
    `);
    listContractYearsStatement = database.prepare(`
      SELECT season_id, year_number, aav_cents, status
      FROM contract_years
      WHERE league_id = @leagueId AND contract_id = @contractId
      ORDER BY year_number ASC
    `);
    findProspectStatement = database.prepare(`
      SELECT
        player_ownerships.id AS ownership_id,
        player_ownerships.player_id AS player_id,
        player_ownerships.season_id AS ownership_season_id,
        player_ownerships.team_id AS ownership_team_id,
        player_ownerships.ownership_kind AS ownership_kind,
        player_ownerships.roster_category AS roster_category,
        player_ownerships.position_group AS position_group,
        player_ownerships.version AS ownership_version,
        players.full_name AS player_name,
        contracts.id AS contract_id,
        contracts.contract_type AS contract_type,
        contracts.current_team_id AS contract_team_id,
        contracts.aav_cents AS aav_cents,
        contracts.status AS contract_status,
        contracts.version AS contract_version
      FROM player_ownerships
      JOIN players ON players.id = player_ownerships.player_id
      LEFT JOIN contracts
        ON contracts.league_id = player_ownerships.league_id
       AND contracts.player_id = player_ownerships.player_id
       AND contracts.status = 'active'
      WHERE player_ownerships.league_id = @leagueId
        AND player_ownerships.player_id = @playerId
      LIMIT 2
    `);
    findDraftPickStatement = database.prepare(`
      SELECT
        draft_picks.*,
        entry_drafts.status AS draft_status,
        seasons.label AS target_season_label
      FROM draft_picks
      JOIN entry_drafts
        ON entry_drafts.league_id = draft_picks.league_id
       AND entry_drafts.id = draft_picks.draft_id
      JOIN seasons
        ON seasons.league_id = draft_picks.league_id
       AND seasons.id = draft_picks.target_season_id
      WHERE draft_picks.league_id = @leagueId
        AND draft_picks.id = @draftPickId
      LIMIT 2
    `);
    findRetentionStatement = database.prepare(`
      SELECT
        retention_obligations.*,
        contracts.original_total_value_cents,
        contracts.original_term_years,
        contracts.aav_cents,
        contracts.status AS contract_status,
        players.full_name AS player_name
      FROM retention_obligations
      JOIN contracts
        ON contracts.league_id = retention_obligations.league_id
       AND contracts.id = retention_obligations.contract_id
      JOIN players ON players.id = retention_obligations.player_id
      WHERE retention_obligations.league_id = @leagueId
        AND retention_obligations.id = @retentionObligationId
      LIMIT 2
    `);
    listRetentionYearsStatement = database.prepare(`
      SELECT season_id, retained_aav_cents, status
      FROM retention_years
      WHERE league_id = @leagueId
        AND retention_obligation_id = @retentionObligationId
      ORDER BY season_id ASC
    `);
    findBuyoutStatement = database.prepare(`
      SELECT
        buyout_obligations.*,
        players.full_name AS player_name
      FROM buyout_obligations
      JOIN players ON players.id = buyout_obligations.player_id
      WHERE buyout_obligations.league_id = @leagueId
        AND buyout_obligations.id = @buyoutObligationId
      LIMIT 2
    `);
    listBuyoutYearsStatement = database.prepare(`
      SELECT season_id, penalty_cents, status
      FROM buyout_years
      WHERE league_id = @leagueId
        AND buyout_obligation_id = @buyoutObligationId
      ORDER BY season_id ASC
    `);
    findFutureConsiderationStatement = database.prepare(`
      SELECT * FROM future_considerations
      WHERE league_id = @leagueId AND id = @futureConsiderationId
      LIMIT 2
    `);
    summarizeContractRetentionStatement = database.prepare(`
      SELECT COALESCE(SUM(retained_aav_cents), 0) AS retained_aav_cents
      FROM retention_obligations
      WHERE league_id = @leagueId
        AND contract_id = @contractId
        AND status = 'active'
    `);
    countTeamRetentionSlotsStatement = database.prepare(`
      SELECT COUNT(*) AS slot_count
      FROM retention_obligations
      WHERE league_id = @leagueId
        AND responsible_team_id = @teamId
        AND status = 'active'
    `);
    findTeamContractRetentionStatement = database.prepare(`
      SELECT id
      FROM retention_obligations
      WHERE league_id = @leagueId
        AND contract_id = @contractId
        AND responsible_team_id = @teamId
        AND status = 'active'
      LIMIT 2
    `);
    findLifecycleParticipantsStatement = database.prepare(`
      SELECT
        id AS trade_id,
        league_id,
        season_id,
        proposing_team_id,
        receiving_team_id,
        CASE
          WHEN status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = trades.league_id
              AND acceptance.trade_id = trades.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE status
        END AS trade_status,
        effective_deadline_at_ms,
        version,
        CASE WHEN EXISTS (
          SELECT 1
          FROM trade_assets
          WHERE trade_assets.league_id = trades.league_id
            AND trade_assets.trade_id = trades.id
            AND trade_assets.asset_type = 'future_consideration'
        ) THEN 1 ELSE 0 END AS has_future_considerations
      FROM trades
      WHERE league_id = @leagueId
        AND id = @tradeId
      LIMIT 2
    `);
    loadLifecycleStateStatement = database.prepare(`
      SELECT
        trades.id AS trade_id,
        trades.league_id AS league_id,
        trades.season_id AS season_id,
        trades.proposing_team_id AS proposing_team_id,
        trades.receiving_team_id AS receiving_team_id,
        CASE
          WHEN trades.status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = trades.league_id
              AND acceptance.trade_id = trades.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE trades.status
        END AS trade_status,
        trades.effective_deadline_at_ms AS effective_deadline_at_ms,
        trades.version AS trade_version,
        trades.proposal_model_version AS proposal_model_version,
        leagues.status AS league_status,
        leagues.commissioner_membership_id AS commissioner_membership_id,
        seasons.status AS season_status,
        league_memberships.user_id AS membership_user_id,
        league_memberships.permission_category AS membership_permission,
        league_memberships.status AS membership_status,
        team_manager_assignments.team_id AS assignment_team_id,
        team_manager_assignments.status AS assignment_status,
        team_manager_assignments.accepted_at_ms AS assignment_accepted_at_ms,
        team_manager_assignments.ended_at_ms AS assignment_ended_at_ms,
        CASE WHEN EXISTS (
          SELECT 1
          FROM platform_roles
          WHERE platform_roles.user_id = @actorUserId
            AND platform_roles.role = 'platform_administrator'
            AND platform_roles.status = 'active'
            AND platform_roles.ended_at_ms IS NULL
        ) THEN 1 ELSE 0 END AS is_platform_administrator,
        CASE WHEN EXISTS (
          SELECT 1
          FROM trade_assets
          WHERE trade_assets.league_id = trades.league_id
            AND trade_assets.trade_id = trades.id
            AND trade_assets.asset_type = 'future_consideration'
        ) THEN 1 ELSE 0 END AS has_future_considerations
      FROM trades
      JOIN leagues ON leagues.id = trades.league_id
      JOIN seasons
        ON seasons.league_id = trades.league_id
       AND seasons.id = trades.season_id
      LEFT JOIN league_memberships
        ON league_memberships.league_id = trades.league_id
       AND league_memberships.id = @actorMembershipId
       AND league_memberships.user_id = @actorUserId
      LEFT JOIN team_manager_assignments
        ON team_manager_assignments.league_id = trades.league_id
       AND team_manager_assignments.team_id = @participantTeamId
       AND team_manager_assignments.user_id = @actorUserId
       AND team_manager_assignments.membership_id = @actorMembershipId
       AND team_manager_assignments.status = 'accepted'
      WHERE trades.league_id = @leagueId
        AND trades.id = @tradeId
      LIMIT 2
    `);
    findLifecycleIdempotencyStatement = database.prepare(`
      SELECT *
      FROM idempotency_requests
      WHERE league_id = @leagueId
        AND actor_user_id = @actorUserId
        AND operation = @operation
        AND client_key = @idempotencyKey
      LIMIT 2
    `);
    insertLifecycleIdempotencyStatement = database.prepare(`
      INSERT INTO idempotency_requests (
        id, league_id, actor_user_id, operation, client_key,
        request_hash, status, result_type, result_id,
        created_at_ms, completed_at_ms, expires_at_ms
      ) VALUES (
        @idempotencyRequestId, @leagueId, @actorUserId, @operation,
        @idempotencyKey, @requestHash, 'started', NULL, NULL,
        @occurredAtMs, NULL, @idempotencyExpiresAtMs
      )
    `);
    updateLifecycleTradeStatement = database.prepare(`
      UPDATE trades
      SET status = @nextStatus,
        responded_at_ms = @occurredAtMs,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @tradeId
        AND status = 'proposed'
        AND (
          (
            @currentStatus = 'proposed'
            AND NOT EXISTS (
              SELECT 1
              FROM trade_future_consideration_acceptances AS acceptance
              WHERE acceptance.league_id = trades.league_id
                AND acceptance.trade_id = trades.id
            )
          )
          OR (
            @currentStatus = 'awaiting_commissioner_approval'
            AND EXISTS (
              SELECT 1
              FROM trade_future_consideration_acceptances AS acceptance
              WHERE acceptance.league_id = trades.league_id
                AND acceptance.trade_id = trades.id
            )
          )
        )
        AND version = @expectedVersion
    `);
    updateAwaitingApprovalTradeStatement = database.prepare(`
      UPDATE trades
      SET responded_at_ms = @occurredAtMs,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @tradeId
        AND status = 'proposed'
        AND version = @expectedVersion
        AND EXISTS (
          SELECT 1
          FROM trade_assets
          WHERE trade_assets.league_id = trades.league_id
            AND trade_assets.trade_id = trades.id
            AND trade_assets.asset_type = 'future_consideration'
        )
    `);
    insertFutureConsiderationAcceptanceStatement = database.prepare(`
      INSERT INTO trade_future_consideration_acceptances (
        id, league_id, season_id, trade_id, accepted_by_user_id,
        accepted_by_membership_id, accepted_authority, accepted_at_ms,
        trade_version_after
      ) VALUES (
        @eventId, @leagueId, @seasonId, @tradeId, @actorUserId,
        @actorMembershipId, @actorAuthority, @occurredAtMs,
        @tradeVersionAfter
      )
    `);
    findFutureConsiderationAcceptanceStatement = database.prepare(`
      SELECT *
      FROM trade_future_consideration_acceptances
      WHERE league_id = @leagueId
        AND trade_id = @tradeId
      LIMIT 2
    `);
    insertLifecycleEventStatement = database.prepare(`
      INSERT INTO trade_events (
        id, league_id, season_id, trade_id, actor_user_id,
        event_type, reason, metadata_json, occurred_at_ms
      ) VALUES (
        @eventId, @leagueId, @seasonId, @tradeId, @actorUserId,
        @eventType, NULL, @eventMetadataJson, @occurredAtMs
      )
    `);
    findLifecycleEventStatement = database.prepare(`
      SELECT * FROM trade_events
      WHERE league_id = @leagueId
        AND trade_id = @tradeId
        AND event_type = @eventType
      LIMIT 2
    `);
    loadAcceptanceSettingsStatement = database.prepare(`
      SELECT
        salary_cap_cents,
        active_forward_slots,
        active_defence_slots,
        bench_slots,
        maximum_bench_aav_cents,
        injured_reserve_slots
      FROM league_settings
      WHERE league_id = @leagueId
      LIMIT 2
    `);
    listAcceptanceRosterStatement = database.prepare(`
      SELECT
        ownership.id AS ownership_id,
        ownership.player_id,
        ownership.team_id,
        ownership.ownership_kind,
        ownership.roster_category,
        ownership.position_group,
        ownership.slot_number,
        contract.id AS contract_id,
        contract.current_team_id AS contract_team_id,
        contract.aav_cents,
        contract.status AS contract_status,
        COALESCE((
          SELECT SUM(retention_year.retained_aav_cents)
          FROM retention_obligations AS retention
          JOIN retention_years AS retention_year
            ON retention_year.league_id = retention.league_id
           AND retention_year.retention_obligation_id = retention.id
          WHERE retention.league_id = ownership.league_id
            AND retention.contract_id = contract.id
            AND retention.status = 'active'
            AND retention_year.season_id = @seasonId
            AND retention_year.status = 'current'
        ), 0) AS retained_aav_cents
      FROM player_ownerships AS ownership
      LEFT JOIN contracts AS contract
        ON contract.league_id = ownership.league_id
       AND contract.player_id = ownership.player_id
       AND contract.status = 'active'
      WHERE ownership.league_id = @leagueId
        AND ownership.season_id = @seasonId
        AND ownership.team_id IN (SELECT value FROM json_each(@participantIdsJson))
      ORDER BY ownership.team_id, ownership.player_id
    `);
    listAcceptanceRetentionsStatement = database.prepare(`
      SELECT
        retention.id,
        retention.contract_id,
        retention.player_id,
        retention.responsible_team_id,
        COALESCE((
          SELECT retention_year.retained_aav_cents
          FROM retention_years AS retention_year
          WHERE retention_year.league_id = retention.league_id
            AND retention_year.retention_obligation_id = retention.id
            AND retention_year.season_id = @seasonId
            AND retention_year.status = 'current'
          LIMIT 1
        ), 0) AS amount_cents
      FROM retention_obligations AS retention
      WHERE retention.league_id = @leagueId
        AND retention.responsible_team_id IN (
          SELECT value FROM json_each(@participantIdsJson)
        )
        AND retention.status = 'active'
      ORDER BY retention.id
    `);
    listAcceptanceBuyoutsStatement = database.prepare(`
      SELECT
        buyout.id,
        buyout.contract_id,
        buyout.player_id,
        buyout_year.responsible_team_id,
        buyout_year.penalty_cents AS amount_cents
      FROM buyout_obligations AS buyout
      JOIN effective_buyout_year_balances AS buyout_year
        ON buyout_year.league_id = buyout.league_id
       AND buyout_year.buyout_obligation_id = buyout.id
      WHERE buyout.league_id = @leagueId
        AND buyout_year.responsible_team_id IN (
          SELECT value FROM json_each(@participantIdsJson)
        )
        AND buyout.status = 'active'
        AND buyout_year.season_id = @seasonId
        AND buyout_year.status = 'current'
      ORDER BY buyout.id
    `);
    updateExecutionTradeStatement = database.prepare(`
      UPDATE trades
      SET status = 'completed',
        responded_at_ms = CASE
          WHEN @expectedStatus = 'proposed' THEN @occurredAtMs
          ELSE responded_at_ms
        END,
        completed_at_ms = @occurredAtMs,
        commissioner_completion_reference = CASE
          WHEN @actorAuthority IN (
            'commissioner', 'platform_administrator'
          ) THEN @eventId
          ELSE NULL
        END,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @tradeId
        AND status = 'proposed'
        AND (
          (
            @expectedStatus = 'proposed'
            AND NOT EXISTS (
              SELECT 1
              FROM trade_future_consideration_acceptances AS acceptance
              WHERE acceptance.league_id = trades.league_id
                AND acceptance.trade_id = trades.id
            )
          )
          OR (
            @expectedStatus = 'awaiting_commissioner_approval'
            AND EXISTS (
              SELECT 1
              FROM trade_future_consideration_acceptances AS acceptance
              WHERE acceptance.league_id = trades.league_id
                AND acceptance.trade_id = trades.id
            )
          )
        )
        AND version = @expectedVersion
    `);
    deleteExecutionRosterDisplayOrderStatement = database.prepare(`
      DELETE FROM roster_display_order_entries
      WHERE league_id = @leagueId AND ownership_id = @sourceOwnershipId
    `);
    deleteExecutionOwnershipStatement = database.prepare(`
      DELETE FROM player_ownerships
      WHERE league_id = @leagueId
        AND id = @sourceOwnershipId
        AND team_id = @sourceTeamId
        AND version = @sourceOwnershipVersion
    `);
    insertExecutionOwnershipStatement = database.prepare(`
      INSERT INTO player_ownerships (
        id, league_id, season_id, player_id, team_id, ownership_kind,
        roster_category, position_group, slot_number,
        acquired_transaction_type, acquired_transaction_id,
        created_at_ms, updated_at_ms, version, trade_blocked
      ) VALUES (
        @destinationOwnershipId, @leagueId, @seasonId, @playerId,
        @destinationTeamId, @ownershipKind, @rosterCategory,
        @positionGroup, @plannedRosterSlotNumber, 'trade_execution',
        @tradeId, @occurredAtMs, @occurredAtMs, 1, 0
      )
    `);
    updateExecutionContractStatement = database.prepare(`
      UPDATE contracts
      SET current_team_id = @destinationTeamId,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @contractId
        AND current_team_id = @sourceTeamId
        AND status = 'active'
        AND version = @contractVersion
    `);
    insertExecutionOwnershipEventStatement = database.prepare(`
      INSERT INTO ownership_events (
        id, league_id, season_id, player_id, team_id, ownership_id,
        event_type, actor_user_id, source_type, source_id,
        before_metadata_json, after_metadata_json, reason, occurred_at_ms
      ) VALUES (
        @historyId, @leagueId, @seasonId, @playerId,
        @eventTeamId, @eventOwnershipId, @ownershipEventType, @actorUserId,
        'trade', @tradeId, @beforeMetadataJson, @afterMetadataJson,
        NULL, @occurredAtMs
      )
    `);
    insertExecutionContractEventStatement = database.prepare(`
      INSERT INTO contract_events (
        id, league_id, contract_id, player_id, team_id, actor_user_id,
        event_type, source_type, source_id, metadata_json, reason,
        occurred_at_ms
      ) VALUES (
        @historyId, @leagueId, @contractId, @playerId,
        @destinationTeamId, @actorUserId, 'trade_transfer', 'trade',
        @tradeId, @metadataJson, NULL, @occurredAtMs
      )
    `);
    updateExecutionDraftPickStatement = database.prepare(`
      UPDATE draft_picks
      SET current_owner_team_id = @destinationTeamId,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @draftPickId
        AND current_owner_team_id = @sourceTeamId
        AND status = 'unused'
        AND version = @assetVersion
    `);
    insertExecutionDraftPickEventStatement = database.prepare(`
      INSERT INTO draft_pick_ownership_events (
        id, league_id, draft_pick_id, from_team_id, to_team_id,
        trade_id, actor_user_id, event_type, occurred_at_ms
      ) VALUES (
        @historyId, @leagueId, @draftPickId, @sourceTeamId,
        @destinationTeamId, @tradeId, @actorUserId,
        'trade_transfer', @occurredAtMs
      )
    `);
    updateExecutionRetentionStatement = database.prepare(`
      UPDATE retention_obligations
      SET responsible_team_id = @destinationTeamId,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @retentionObligationId
        AND responsible_team_id = @sourceTeamId
        AND status = 'active'
        AND version = @assetVersion
    `);
    updateExecutionBuyoutStatement = database.prepare(`
      UPDATE buyout_obligations
      SET responsible_team_id = @destinationTeamId,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @buyoutObligationId
        AND responsible_team_id = @sourceTeamId
        AND status = 'active'
        AND version = @assetVersion
    `);
    insertExecutionRetentionStatement = database.prepare(`
      INSERT INTO retention_obligations (
        id, league_id, contract_id, player_id, originating_team_id,
        responsible_team_id, retained_aav_cents, creation_trade_id,
        status, created_at_ms, updated_at_ms, version
      ) VALUES (
        @retentionObligationId, @leagueId, @contractId, @playerId,
        @sourceTeamId, @sourceTeamId, @retainedAavCents, @tradeId,
        'active', @occurredAtMs, @occurredAtMs, 1
      )
    `);
    insertExecutionRetentionYearStatement = database.prepare(`
      INSERT INTO retention_years (
        id, league_id, retention_obligation_id, season_id,
        retained_aav_cents, status, created_at_ms
      ) VALUES (
        @retentionYearId, @leagueId, @retentionObligationId,
        @retentionSeasonId, @retainedAavCents, @retentionYearStatus,
        @occurredAtMs
      )
    `);
    insertExecutionFutureConsiderationStatement = database.prepare(`
      INSERT INTO future_considerations (
        id, league_id, season_id, originating_trade_id, owing_team_id,
        receiving_team_id, description, status, created_at_ms,
        resolved_at_ms, updated_at_ms, version
      ) VALUES (
        @futureConsiderationId, @leagueId, @seasonId, @tradeId,
        @sourceTeamId, @destinationTeamId,
        @futureConsiderationDescription, 'outstanding', @occurredAtMs,
        NULL, @occurredAtMs, 1
      )
    `);
    updateExecutionFutureConsiderationStatement = database.prepare(`
      UPDATE future_considerations
      SET receiving_team_id = @destinationTeamId,
        updated_at_ms = @occurredAtMs,
        version = version + 1
      WHERE league_id = @leagueId
        AND id = @futureConsiderationId
        AND receiving_team_id = @sourceTeamId
        AND status = 'outstanding'
        AND version = @assetVersion
    `);
    resolveExecutionFutureConsiderationStatement = database.prepare(`
      UPDATE future_considerations
      SET status = 'cancelled', resolved_at_ms = @occurredAtMs,
        updated_at_ms = @occurredAtMs, version = version + 1
      WHERE league_id = @leagueId
        AND id = @futureConsiderationId
        AND owing_team_id = @destinationTeamId
        AND receiving_team_id = @sourceTeamId
        AND status = 'outstanding'
        AND version = @assetVersion
    `);
    listConflictingTradesStatement = database.prepare(`
      SELECT DISTINCT
        other_trade.id AS trade_id,
        other_trade.season_id AS season_id,
        CASE
          WHEN other_trade.status = 'proposed' AND EXISTS (
            SELECT 1
            FROM trade_future_consideration_acceptances AS acceptance
            WHERE acceptance.league_id = other_trade.league_id
              AND acceptance.trade_id = other_trade.id
          ) THEN 'awaiting_commissioner_approval'
          ELSE other_trade.status
        END AS trade_status,
        other_trade.version AS version
      FROM trades AS other_trade
      JOIN trade_assets AS other_asset
        ON other_asset.league_id = other_trade.league_id
       AND other_asset.trade_id = other_trade.id
      WHERE other_trade.league_id = @leagueId
        AND other_trade.id <> @tradeId
        AND other_trade.status = 'proposed'
        AND EXISTS (
          SELECT 1
          FROM trade_assets AS executed_asset
          WHERE executed_asset.league_id = @leagueId
            AND executed_asset.trade_id = @tradeId
            AND (
              (
                COALESCE(
                  executed_asset.contract_id,
                  executed_asset.requested_retention_contract_id
                ) IS NOT NULL
                AND COALESCE(
                  executed_asset.contract_id,
                  executed_asset.requested_retention_contract_id
                ) IN (
                  other_asset.contract_id,
                  other_asset.requested_retention_contract_id
                )
              )
              OR (
                executed_asset.player_id IS NOT NULL
                AND executed_asset.player_id = other_asset.player_id
              )
              OR (
                executed_asset.draft_pick_id IS NOT NULL
                AND executed_asset.draft_pick_id = other_asset.draft_pick_id
              )
              OR (
                executed_asset.retention_obligation_id IS NOT NULL
                AND executed_asset.retention_obligation_id =
                  other_asset.retention_obligation_id
              )
              OR (
                executed_asset.buyout_obligation_id IS NOT NULL
                AND executed_asset.buyout_obligation_id =
                  other_asset.buyout_obligation_id
              )
              OR (
                executed_asset.future_consideration_id IS NOT NULL
                AND executed_asset.future_consideration_id =
                  other_asset.future_consideration_id
              )
            )
        )
      ORDER BY other_trade.id
    `);
    findExecutionEventStatement = database.prepare(`
      SELECT * FROM trade_events
      WHERE league_id = @leagueId
        AND trade_id = @tradeId
        AND event_type = 'proposal_accepted'
      LIMIT 2
    `);
    listExecutionOwnershipEventsStatement = database.prepare(`
      SELECT * FROM ownership_events
      WHERE league_id = @leagueId
        AND season_id = @seasonId
        AND source_type = 'trade'
        AND source_id = @tradeId
        AND event_type IN ('trade_transfer_out', 'trade_transfer_in')
      ORDER BY ownership_id ASC, event_type ASC, id ASC
    `);
    findExecutionOwnershipStatement = database.prepare(`
      SELECT * FROM player_ownerships
      WHERE league_id = @leagueId AND id = @ownershipId
      LIMIT 2
    `);
  } catch (error) {
    throw mapRepositoryError(error, {
      operation: "prepareTradeProposalRepository",
    });
  }

  function unique(statement, parameters, message) {
    const rows = statement.all(parameters);
    if (rows.length > 1) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        message
      );
    }
    return rows[0] || null;
  }

  function insertTradePublication({
    eventId,
    leagueId,
    seasonId,
    tradeId,
    actorUserId,
    actorAuthority,
    teamId,
    eventType,
    displaySummary,
    reason,
    metadata,
    occurredAtMs,
    tradeVersion,
  }) {
    publicationWriter.publish({
      eventId,
      leagueId,
      seasonId,
      tradeId,
      actorUserId,
      actorAuthority,
      teamId,
      eventType,
      displaySummary,
      reason,
      metadata,
      occurredAtMs,
      tradeVersion,
    });
  }

  function loadFoundationState(parameters) {
    return unique(
      loadFoundationStateStatement,
      parameters,
      "The trade proposal foundation query was not unique."
    );
  }

  function contractSnapshot(command, asset) {
    const row = unique(
      findContractStatement,
      { leagueId: command.leagueId, contractId: asset.contractId },
      "A contract asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    if (
      row.contract_status !== "active" ||
      row.contract_team_id !== asset.sourceTeamId ||
      row.ownership_team_id !== asset.sourceTeamId ||
      row.ownership_season_id !== command.seasonId ||
      row.ownership_kind !== "Rostered" ||
      !["Active", "Bench", "Injured Reserve"].includes(row.roster_category)
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    const years = listContractYearsStatement.all({
      leagueId: command.leagueId,
      contractId: asset.contractId,
    });
    if (
      years.length < 1 ||
      years.some((year) => !["current", "future"].includes(year.status))
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "contract",
      player: { id: row.player_id, name: row.player_name },
      contract: {
        id: row.contract_id,
        type: row.contract_type,
        originalTotalValueCents: row.original_total_value_cents,
        originalTermYears: row.original_term_years,
        aavCents: row.aav_cents,
        startSeasonId: row.start_season_id,
        auctionBuyoutLockExpiresAtMs: row.auction_buyout_lock_expires_at_ms,
        version: row.contract_version,
        years: years.map((year) => ({ ...year })),
      },
      ownership: {
        id: row.ownership_id,
        teamId: row.ownership_team_id,
        rosterCategory: row.roster_category,
        positionGroup: row.position_group,
        slotNumber: row.slot_number,
        version: row.ownership_version,
      },
    });
  }

  function prospectSnapshot(command, asset) {
    const row = unique(
      findProspectStatement,
      { leagueId: command.leagueId, playerId: asset.playerId },
      "A prospect-right asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    if (
      row.ownership_team_id !== asset.sourceTeamId ||
      row.ownership_season_id !== command.seasonId ||
      row.ownership_kind !== "Prospect Right" ||
      row.roster_category !== "Prospect" ||
      (row.contract_id !== null &&
        (row.contract_type !== "fantasy_elc" ||
          row.contract_status !== "active" ||
          row.contract_team_id !== asset.sourceTeamId))
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "prospect_right",
      player: { id: row.player_id, name: row.player_name },
      ownership: {
        id: row.ownership_id,
        teamId: row.ownership_team_id,
        rosterCategory: row.roster_category,
        positionGroup: row.position_group,
        version: row.ownership_version,
      },
      fantasyElc:
        row.contract_id === null
          ? null
          : {
              contractId: row.contract_id,
              aavCents: row.aav_cents,
              version: row.contract_version,
            },
    });
  }

  function draftPickSnapshot(command, asset) {
    const row = unique(
      findDraftPickStatement,
      { leagueId: command.leagueId, draftPickId: asset.draftPickId },
      "A draft-pick asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    if (
      row.current_owner_team_id !== asset.sourceTeamId ||
      row.status !== "unused" ||
      row.selection_id !== null ||
      row.draft_status === "cancelled"
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "draft_pick",
      id: row.id,
      draftId: row.draft_id,
      targetSeasonId: row.target_season_id,
      targetSeasonLabel: row.target_season_label,
      roundNumber: row.round_number,
      positionNumber: row.position_number,
      originalTeamId: row.original_team_id,
      currentOwnerTeamId: row.current_owner_team_id,
      version: row.version,
    });
  }

  function retentionSnapshot(command, asset) {
    const row = unique(
      findRetentionStatement,
      {
        leagueId: command.leagueId,
        retentionObligationId: asset.retentionObligationId,
      },
      "A retention-obligation asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    const years = listRetentionYearsStatement.all({
      leagueId: command.leagueId,
      retentionObligationId: asset.retentionObligationId,
    });
    if (
      row.responsible_team_id !== asset.sourceTeamId ||
      row.status !== "active" ||
      years.length < 1 ||
      years.some((year) => !["current", "future"].includes(year.status))
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "retention_obligation",
      id: row.id,
      contractId: row.contract_id,
      player: { id: row.player_id, name: row.player_name },
      originatingTeamId: row.originating_team_id,
      responsibleTeamId: row.responsible_team_id,
      retainedAavCents: row.retained_aav_cents,
      originalContractAavCents: row.aav_cents,
      creationTradeId: row.creation_trade_id,
      version: row.version,
      years: years.map((year) => ({ ...year })),
    });
  }

  function buyoutSnapshot(command, asset) {
    const row = unique(
      findBuyoutStatement,
      {
        leagueId: command.leagueId,
        buyoutObligationId: asset.buyoutObligationId,
      },
      "A buyout-obligation asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    const years = listBuyoutYearsStatement.all({
      leagueId: command.leagueId,
      buyoutObligationId: asset.buyoutObligationId,
    });
    if (
      row.responsible_team_id !== asset.sourceTeamId ||
      row.status !== "active" ||
      years.length < 1 ||
      years.some((year) => !["current", "future"].includes(year.status))
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "buyout_obligation",
      id: row.id,
      contractId: row.contract_id,
      player: { id: row.player_id, name: row.player_name },
      originatingTeamId: row.originating_team_id,
      responsibleTeamId: row.responsible_team_id,
      annualPenaltyBasisCents: row.annual_penalty_basis_cents,
      buyoutTransactionId: row.buyout_transaction_id,
      version: row.version,
      years: years.map((year) => ({ ...year })),
    });
  }

  function futureConsiderationSnapshot(command, asset) {
    if (asset.futureConsiderationDescription !== null) {
      return assertSnapshot({
        schemaVersion: 1,
        type: "future_consideration_instruction",
        owingTeamId: asset.sourceTeamId,
        entitledTeamId: asset.destinationTeamId,
        description: asset.futureConsiderationDescription,
        createsObligationAtAcceptance: true,
      });
    }
    const row = unique(
      findFutureConsiderationStatement,
      {
        leagueId: command.leagueId,
        futureConsiderationId: asset.futureConsiderationId,
      },
      "A Future Considerations asset was not unique."
    );
    if (!row) policyFail(TRADE_ASSET_CODES.staleOwnership);
    if (
      row.receiving_team_id !== asset.sourceTeamId ||
      row.status !== "outstanding"
    ) {
      policyFail(TRADE_ASSET_CODES.ineligible);
    }
    return assertSnapshot({
      schemaVersion: 1,
      type: "future_consideration",
      id: row.id,
      originatingTradeId: row.originating_trade_id,
      owingTeamId: row.owing_team_id,
      entitledTeamId: row.receiving_team_id,
      description: row.description,
      version: row.version,
    });
  }

  function snapshotAssets(command) {
    const snapshots = [];
    const reservedDeadCapByTeam = new Map();
    const contractSnapshots = new Map();
    const selectedPlayerIds = new Set();
    for (const asset of command.assets) {
      let snapshot;
      switch (asset.inputType) {
        case "contract":
          snapshot = contractSnapshot(command, asset);
          contractSnapshots.set(
            `${asset.sourceTeamId}:${asset.contractId}`,
            snapshot
          );
          if (selectedPlayerIds.has(snapshot.player.id)) {
            policyFail(TRADE_ASSET_CODES.conflict);
          }
          selectedPlayerIds.add(snapshot.player.id);
          break;
        case "prospect_right":
          snapshot = prospectSnapshot(command, asset);
          if (selectedPlayerIds.has(snapshot.player.id)) {
            policyFail(TRADE_ASSET_CODES.conflict);
          }
          selectedPlayerIds.add(snapshot.player.id);
          break;
        case "draft_pick":
          snapshot = draftPickSnapshot(command, asset);
          break;
        case "retention_obligation":
          snapshot = retentionSnapshot(command, asset);
          break;
        case "buyout_obligation":
          snapshot = buyoutSnapshot(command, asset);
          break;
        case "dead_cap": {
          const reservedAllocations = reservedDeadCapByTeam.get(asset.sourceTeamId) || [];
          const input = { leagueId: command.leagueId, teamId: asset.sourceTeamId,
            baseSeasonId: asset.deadCapBaseSeasonId, reservedAllocations };
          if (asset.deadCapBaseSeasonId !== command.seasonId) policyFail(TRADE_ASSET_CODES.deadCapStaleSeason);
          snapshot = deadCap.plan({ ...input, annualAmountCents: asset.deadCapAnnualAmountCents,
            termYears: asset.deadCapTermYears });
          if (asset.deadCapSnapshot && (asset.deadCapSnapshot.baseSeasonId !== snapshot.baseSeasonId ||
            asset.deadCapSnapshot.annualAmountCents !== snapshot.annualAmountCents ||
            asset.deadCapSnapshot.termYears !== snapshot.termYears ||
            !Array.isArray(asset.deadCapSnapshot.years) || asset.deadCapSnapshot.years.length !== snapshot.years.length ||
            asset.deadCapSnapshot.years.some((year, index) => year.seasonId !== snapshot.years[index].seasonId ||
              year.amountCents !== snapshot.years[index].amountCents || year.seasonOrder !== snapshot.years[index].seasonOrder))) {
            policyFail(TRADE_ASSET_CODES.deadCapInvalid);
          }
          reservedDeadCapByTeam.set(asset.sourceTeamId, [...reservedAllocations, ...snapshot.allocations]);
          break;
        }
        case "future_consideration":
        case "future_consideration_instruction":
          snapshot = futureConsiderationSnapshot(command, asset);
          break;
        case "requested_retention":
          snapshot = null;
          break;
        default:
          policyFail(TRADE_ASSET_CODES.ineligible);
      }
      snapshots.push(snapshot);
    }

    const retentionSlotDeltaByTeam = new Map();
    const outgoingRetentionIds = new Set(
      command.assets
        .filter((asset) => asset.inputType === "retention_obligation")
        .map((asset) => asset.retentionObligationId)
    );
    const finalTeamContractRetentions = new Set();
    for (let index = 0; index < command.assets.length; index += 1) {
      const asset = command.assets[index];
      let teamId;
      let contractId;
      if (asset.inputType === "retention_obligation") {
        teamId = asset.destinationTeamId;
        contractId = snapshots[index].contractId;
      } else if (asset.inputType === "requested_retention") {
        teamId = asset.sourceTeamId;
        contractId = asset.requestedRetentionContractId;
      } else {
        continue;
      }
      const finalKey = `${teamId}:${contractId}`;
      if (finalTeamContractRetentions.has(finalKey)) {
        policyFail(TRADE_ASSET_CODES.retentionInvalid);
      }
      finalTeamContractRetentions.add(finalKey);
      const current = unique(
        findTeamContractRetentionStatement,
        { leagueId: command.leagueId, contractId, teamId },
        "A team has duplicate active retention on one contract."
      );
      if (current && !outgoingRetentionIds.has(current.id)) {
        policyFail(TRADE_ASSET_CODES.retentionInvalid);
      }
    }
    function addRetentionSlotDelta(teamId, delta) {
      retentionSlotDeltaByTeam.set(
        teamId,
        (retentionSlotDeltaByTeam.get(teamId) || 0) + delta
      );
    }
    for (const asset of command.assets) {
      if (asset.inputType === "retention_obligation") {
        addRetentionSlotDelta(asset.sourceTeamId, -1);
        addRetentionSlotDelta(asset.destinationTeamId, 1);
      } else if (asset.inputType === "requested_retention") {
        addRetentionSlotDelta(asset.sourceTeamId, 1);
      }
    }
    for (const [teamId, slotDelta] of retentionSlotDeltaByTeam) {
      const { slot_count: slotCount } = countTeamRetentionSlotsStatement.get({
        leagueId: command.leagueId,
        teamId,
      });
      if (slotCount + slotDelta < 0 || slotCount + slotDelta > 3) {
        policyFail(TRADE_ASSET_CODES.retentionInvalid);
      }
    }

    return command.assets.map((asset, index) => {
      if (asset.inputType !== "requested_retention") {
        return Object.freeze({
          ...asset,
          proposalSnapshotJson: JSON.stringify(snapshots[index]),
        });
      }
      const contract = contractSnapshots.get(
        `${asset.sourceTeamId}:${asset.requestedRetentionContractId}`
      );
      if (!contract) policyFail(TRADE_ASSET_CODES.retentionInvalid);
      const existingTeamRetention = unique(
        findTeamContractRetentionStatement,
        {
          leagueId: command.leagueId,
          contractId: asset.requestedRetentionContractId,
          teamId: asset.sourceTeamId,
        },
        "A team has duplicate active retention on one contract."
      );
      const { retained_aav_cents: cumulativeRetainedAavCents } =
        summarizeContractRetentionStatement.get({
          leagueId: command.leagueId,
          contractId: asset.requestedRetentionContractId,
        });
      const retentionCeilingCents = Math.floor(contract.contract.aavCents / 2);
      if (
        (existingTeamRetention &&
          !outgoingRetentionIds.has(existingTeamRetention.id)) ||
        cumulativeRetainedAavCents + asset.requestedRetentionCents >
          retentionCeilingCents
      ) {
        policyFail(TRADE_ASSET_CODES.retentionInvalid);
      }
      return Object.freeze({
        ...asset,
        proposalSnapshotJson: JSON.stringify({
          schemaVersion: 1,
          type: "requested_retention",
          contractId: asset.requestedRetentionContractId,
          playerId: contract.player.id,
          retainingTeamId: asset.sourceTeamId,
          retainedAavCents: asset.requestedRetentionCents,
          originalAavCents: contract.contract.aavCents,
          cumulativeRetainedAavCents,
          retentionCeilingCents,
          consumesSlotAtAcceptance: true,
        }),
      });
    });
  }

  function persistedAssetCommand(row) {
    return Object.freeze({
      id: row.id,
      direction: row.direction,
      sourceTeamId: row.source_team_id,
      destinationTeamId: row.destination_team_id,
      inputType:
        row.asset_type === "future_consideration" &&
        row.future_consideration_description !== null
          ? "future_consideration_instruction"
          : row.asset_type,
      assetType: row.asset_type,
      contractId: row.contract_id,
      playerId: row.player_id,
      draftPickId: row.draft_pick_id,
      retentionObligationId: row.retention_obligation_id,
      buyoutObligationId: row.buyout_obligation_id,
      futureConsiderationId: row.future_consideration_id,
      requestedRetentionContractId: row.requested_retention_contract_id,
      requestedRetentionCents: row.requested_retention_cents,
      futureConsiderationDescription: row.future_consideration_description,
      ...(row.asset_type === "dead_cap" ? {
        deadCapBaseSeasonId: row.dead_cap_base_season_id,
        deadCapAnnualAmountCents: row.dead_cap_annual_amount_cents,
        deadCapTermYears: row.dead_cap_term_years,
        deadCapSnapshot: JSON.parse(row.proposal_snapshot_json),
      } : {}),
      sequence: row.sequence,
      createdAtMs: row.created_at_ms,
    });
  }

  function previewIssue(code, details = {}) {
    return Object.freeze({ code, ...details });
  }

  function projectTeamAcceptancePreview({
    teamId,
    settings,
    roster,
    retentions,
    buyouts,
  }) {
    const teamRoster = roster.filter((row) => row.team_id === teamId);
    const counts = {
      activeForwards: teamRoster.filter(
        (row) => row.roster_category === "Active" && row.position_group === "F"
      ).length,
      activeDefence: teamRoster.filter(
        (row) => row.roster_category === "Active" && row.position_group === "D"
      ).length,
      bench: teamRoster.filter((row) => row.roster_category === "Bench").length,
      injuredReserve: teamRoster.filter(
        (row) => row.roster_category === "Injured Reserve"
      ).length,
      prospects: teamRoster.filter(
        (row) => row.roster_category === "Prospect"
      ).length,
    };
    const issues = [];
    for (const [countKey, limitKey, code] of [
      ["activeForwards", "active_forward_slots", "ACTIVE_FORWARD_LIMIT_EXCEEDED"],
      ["activeDefence", "active_defence_slots", "ACTIVE_DEFENCE_LIMIT_EXCEEDED"],
      ["bench", "bench_slots", "BENCH_LIMIT_EXCEEDED"],
      ["injuredReserve", "injured_reserve_slots", "INJURED_RESERVE_LIMIT_EXCEEDED"],
    ]) {
      if (counts[countKey] > settings[limitKey]) {
        issues.push(
          previewIssue(code, {
            count: counts[countKey],
            limit: settings[limitKey],
          })
        );
      }
    }

    const occupiedSlots = new Set();
    for (const row of teamRoster) {
      if (row.ownership_kind === "Rostered") {
        if (
          row.contract_id === null ||
          row.contract_status !== "active" ||
          row.contract_team_id !== teamId
        ) {
          issues.push(
            previewIssue("ROSTERED_CONTRACT_INVALID", {
              ownershipId: row.ownership_id,
              playerId: row.player_id,
            })
          );
        }
        if (row.slot_number === null) {
          issues.push(
            previewIssue("NORMAL_ROSTER_SLOT_UNPLACED", {
              ownershipId: row.ownership_id,
              playerId: row.player_id,
              rosterCategory: row.roster_category,
              positionGroup: row.position_group,
            })
          );
        }
        if (
          row.roster_category === "Bench" &&
          row.aav_cents > settings.maximum_bench_aav_cents
        ) {
          issues.push(
            previewIssue("BENCH_AAV_LIMIT_EXCEEDED", {
              ownershipId: row.ownership_id,
              playerId: row.player_id,
              aavCents: row.aav_cents,
              limitCents: settings.maximum_bench_aav_cents,
            })
          );
        }
      }
      if (row.slot_number !== null) {
        const slotKey =
          row.roster_category === "Active"
            ? `${row.roster_category}:${row.position_group}:${row.slot_number}`
            : `${row.roster_category}:${row.slot_number}`;
        if (occupiedSlots.has(slotKey)) {
          issues.push(
            previewIssue("ROSTER_SLOT_COLLISION", {
              ownershipId: row.ownership_id,
              slotKey,
            })
          );
        }
        occupiedSlots.add(slotKey);
      }
    }

    const requestedRetentionByContract = new Map();
    for (const retention of retentions.filter((row) => row.requested)) {
      requestedRetentionByContract.set(
        retention.contract_id,
        (requestedRetentionByContract.get(retention.contract_id) || 0) +
          retention.amount_cents
      );
    }
    const activePlayerCapCents = teamRoster
      .filter(
        (row) =>
          row.ownership_kind === "Rostered" &&
          row.roster_category === "Active" &&
          row.contract_id !== null &&
          row.contract_status === "active" &&
          row.contract_team_id === teamId
      )
      .reduce(
        (sum, row) =>
          sum +
          Math.max(
            0,
            row.aav_cents -
              row.retained_aav_cents -
              (requestedRetentionByContract.get(row.contract_id) || 0)
          ),
        0
      );
    const retentionCapCents = retentions
      .filter((row) => row.responsible_team_id === teamId)
      .reduce((sum, row) => sum + row.amount_cents, 0);
    const buyoutCapCents = buyouts
      .filter((row) => row.responsible_team_id === teamId)
      .reduce((sum, row) => sum + row.amount_cents, 0);
    const capUsageCents =
      activePlayerCapCents + retentionCapCents + buyoutCapCents;
    if (capUsageCents > settings.salary_cap_cents) {
      issues.push(
        previewIssue("SALARY_CAP_EXCEEDED", {
          usageCents: capUsageCents,
          limitCents: settings.salary_cap_cents,
        })
      );
    }
    const retentionSlots = retentions.filter(
      (row) => row.responsible_team_id === teamId
    ).length;
    if (retentionSlots > 3) {
      issues.push(
        previewIssue("RETENTION_SLOT_LIMIT_EXCEEDED", {
          count: retentionSlots,
          limit: 3,
        })
      );
    }
    return Object.freeze({
      teamId,
      rosterCounts: Object.freeze(counts),
      cap: Object.freeze({
        salaryCapCents: settings.salary_cap_cents,
        activePlayerCapCents,
        retentionCapCents,
        buyoutCapCents,
        usageCents: capUsageCents,
        spaceCents: settings.salary_cap_cents - capUsageCents,
      }),
      retentionSlots,
      issues: Object.freeze(issues),
      generallyIllegal: issues.length > 0,
    });
  }

  // Shared read-only projection for draft and acceptance previews.
  function projectAcceptanceAssets({ command, teamIds, assets, currentAssets }) {
    const settings = unique(
      loadAcceptanceSettingsStatement,
      command,
      "Trade acceptance settings were not unique."
    );
    if (!settings) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.recordNotFound,
        "Trade acceptance settings do not exist."
      );
    }
    const roster = listAcceptanceRosterStatement
      .all(command)
      .map((row) => ({ ...row }));
    const retentions = listAcceptanceRetentionsStatement
      .all(command)
      .map((row) => ({ ...row }));
    const buyouts = listAcceptanceBuyoutsStatement
      .all(command)
      .map((row) => ({ ...row }));
    const beforeTeams = new Map(teamIds.map((teamId) => {
      const before = projectTeamAcceptancePreview({ teamId, settings, roster, retentions, buyouts });
      return [teamId, Object.freeze({ cap: before.cap, rosterCounts: before.rosterCounts, retentionSlots: before.retentionSlots })];
    }));
    const movingOwnershipIds = new Set();
    for (let index = 0; index < assets.length; index += 1) {
      if (!["contract", "prospect_right"].includes(assets[index].inputType)) {
        continue;
      }
      const snapshot = JSON.parse(currentAssets[index].proposalSnapshotJson);
      movingOwnershipIds.add(snapshot.ownership.id);
    }
    const occupiedSlots = new Set();
    const remainingCounts = new Map();
    const categoryKey = (row, teamId = row.team_id) =>
      row.roster_category === "Active"
        ? `${teamId}:Active:${row.position_group}`
        : `${teamId}:${row.roster_category}`;
    for (const row of roster) {
      if (movingOwnershipIds.has(row.ownership_id)) continue;
      const key = categoryKey(row);
      remainingCounts.set(key, (remainingCounts.get(key) || 0) + 1);
      if (row.slot_number === null) continue;
      occupiedSlots.add(
        row.roster_category === "Active"
          ? `${row.team_id}:Active:${row.position_group}:${row.slot_number}`
          : `${row.team_id}:${row.roster_category}:${row.slot_number}`
      );
    }
    const plannedRosterSlotByAssetId = new Map();
    const plannedRosterCategoryByAssetId = new Map();
    function assignDestinationSlot(row, destinationTeamId) {
      if (row.roster_category === "Prospect") return null;
      const activeLimit = row.position_group === "F"
        ? settings.active_forward_slots
        : settings.active_defence_slots;
      const activeCount = remainingCounts.get(`${destinationTeamId}:Active:${row.position_group}`) || 0;
      row.roster_category = activeCount < activeLimit
        ? "Active"
        : "Bench";
      const limit =
        row.roster_category === "Active"
          ? row.position_group === "F"
            ? settings.active_forward_slots
            : settings.active_defence_slots
          : row.roster_category === "Bench"
            ? settings.bench_slots
            : settings.injured_reserve_slots;
      const key = categoryKey(row, destinationTeamId);
      const count = remainingCounts.get(key) || 0;
      remainingCounts.set(key, count + 1);
      if (count >= limit) return null;
      for (let slotNumber = 1; slotNumber <= limit; slotNumber += 1) {
        const key =
          row.roster_category === "Active"
            ? `${destinationTeamId}:Active:${row.position_group}:${slotNumber}`
            : `${destinationTeamId}:${row.roster_category}:${slotNumber}`;
        if (!occupiedSlots.has(key)) {
          occupiedSlots.add(key);
          return slotNumber;
        }
      }
      return null;
    }
    for (let index = 0; index < assets.length; index += 1) {
      const asset = assets[index];
      const currentSnapshot = JSON.parse(
        currentAssets[index].proposalSnapshotJson
      );
      switch (asset.inputType) {
        case "contract": {
          const row = roster.find(
            (candidate) => candidate.contract_id === asset.contractId
          );
          row.team_id = asset.destinationTeamId;
          row.contract_team_id = asset.destinationTeamId;
          row.slot_number = assignDestinationSlot(
            row,
            asset.destinationTeamId
          );
          plannedRosterSlotByAssetId.set(asset.id, row.slot_number);
          plannedRosterCategoryByAssetId.set(asset.id, row.roster_category);
          break;
        }
        case "prospect_right": {
          const row = roster.find(
            (candidate) => candidate.player_id === asset.playerId
          );
          row.team_id = asset.destinationTeamId;
          row.slot_number = null;
          plannedRosterSlotByAssetId.set(asset.id, null);
          plannedRosterCategoryByAssetId.set(asset.id, "Prospect");
          if (row.contract_id !== null) {
            row.contract_team_id = asset.destinationTeamId;
          }
          break;
        }
        case "retention_obligation":
          retentions.find(
            (candidate) => candidate.id === asset.retentionObligationId
          ).responsible_team_id = asset.destinationTeamId;
          break;
        case "buyout_obligation":
          buyouts.find(
            (candidate) => candidate.id === asset.buyoutObligationId
          ).responsible_team_id = asset.destinationTeamId;
          break;
        case "dead_cap":
          buyouts.push(
            { id: asset.id + ":out", responsible_team_id: asset.sourceTeamId, amount_cents: -currentSnapshot.annualAmountCents },
            { id: asset.id + ":in", responsible_team_id: asset.destinationTeamId, amount_cents: currentSnapshot.annualAmountCents }
          );
          break;
        case "requested_retention":
          retentions.push({
            id: asset.id,
            contract_id: asset.requestedRetentionContractId,
            player_id: currentSnapshot.playerId,
            responsible_team_id: asset.sourceTeamId,
            amount_cents: asset.requestedRetentionCents,
            requested: true,
          });
          break;
        default:
          break;
      }
    }
    const teams = Object.freeze(
      teamIds.map((teamId) => Object.freeze({
        ...projectTeamAcceptancePreview({
          teamId,
          settings,
          roster,
          retentions,
          buyouts,
        }),
        before: beforeTeams.get(teamId),
      }))
    );
    return { teams, plannedRosterSlotByAssetId, plannedRosterCategoryByAssetId };
  }

  const draftPreview = database.transaction(rawCommand => {
    const validated = validateTradeProposalCreationCommand(rawCommand);
    const teamIds = validated.participantTeamIds || [validated.proposingTeamId, validated.receivingTeamId];
    const command = { ...validated, participantIdsJson: JSON.stringify(teamIds) };
    assertNewTradeProposalAssetTypes(command.assets);
    assertNewTradeProposalCreationAuthority(command);
    for (const receivingTeamId of teamIds.slice(1)) {
      const participantCommand = { ...command, receivingTeamId };
      assertTradeProposalFoundationState({ command: participantCommand, context: loadFoundationState(participantCommand) });
    }
    const currentAssets = snapshotAssets(command);
    const { teams } = projectAcceptanceAssets({ command, teamIds, assets: command.assets, currentAssets });
    return Object.freeze({ teams, generallyIllegal: teams.some(team => team.generallyIllegal) });
  });

  function acceptancePreview(rawCommand) {
    const validated = validateTradeAcceptancePreviewCommand(rawCommand);
    const teamIds = participants.ids(validated);
    const command = { ...validated, participantIdsJson: JSON.stringify(teamIds) };
    const context = unique(
      loadLifecycleStateStatement,
      { ...command, participantTeamId: responseTeam(command) },
      "A trade acceptance-preview state was not unique."
    );
    if (context && participants.list(command).length) context.multi_trade_actor_team_id = responseTeam(command);
    assertTradeAcceptancePreviewState({ command, context });
    assertActiveParticipants(command);
    const persistedAssets = listTradeAssetsStatement.all(command);
    assertActiveTradeAssetTypes(persistedAssets);
    if (persistedAssets.length < 2) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The trade acceptance preview has incomplete assets."
      );
    }
    const assets = Object.freeze(persistedAssets.map(persistedAssetCommand));
    const currentAssets = snapshotAssets({ ...command, assets });
    const { teams, plannedRosterSlotByAssetId, plannedRosterCategoryByAssetId } = projectAcceptanceAssets({ command, teamIds, assets, currentAssets });
    return Object.freeze({
      trade: Object.freeze({ ...context }),
      assets: Object.freeze(
        persistedAssets.map((asset, index) =>
          Object.freeze({
            ...asset,
            proposalSnapshot: Object.freeze(
              JSON.parse(asset.proposal_snapshot_json)
            ),
            currentSnapshot: Object.freeze(
              JSON.parse(currentAssets[index].proposalSnapshotJson)
            ),
            plannedRosterSlotNumber:
              plannedRosterSlotByAssetId.get(asset.id) ?? null,
            plannedRosterCategory:
              plannedRosterCategoryByAssetId.get(asset.id) ?? null,
          })
        )
      ),
      teams,
      generallyIllegal: teams.some((team) => team.generallyIllegal),
    });
  }

  function publicCreationMetadata(metadata) {
    const { privateNote, ...visible } = metadata;
    return Object.freeze(visible);
  }

  function aggregate({ leagueId, tradeId, replayed }) {
    const trade = unique(
      findTradeStatement,
      { leagueId, tradeId },
      "A created trade was not unique."
    );
    const event = unique(
      findTradeEventStatement,
      { leagueId, tradeId },
      "A proposal-creation event was not unique."
    );
    if (!trade || !event) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The created trade aggregate is incomplete."
      );
    }
    const metadata = JSON.parse(event.metadata_json);
    const assets = listTradeAssetsStatement.all({ leagueId, tradeId });
    if (assets.length < 2) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The created trade has incomplete assets."
      );
    }
    return Object.freeze({
      replayed,
      trade: projectEffectiveTrade(trade),
      ...participants.projection({ leagueId: trade.league_id, tradeId: trade.id }),
      assets: Object.freeze(
        assets.map((asset) =>
          Object.freeze({
            ...asset,
            proposal_snapshot: Object.freeze(
              JSON.parse(asset.proposal_snapshot_json)
            ),
          })
        )
      ),
      ...(metadata.privateNote ? { note: metadata.privateNote } : {}),
      event: Object.freeze({
        ...event,
        metadata: publicCreationMetadata(metadata),
      }),
    });
  }

  function senderEditProjection(input) {
    const row = database.prepare(`SELECT COUNT(*) AS editCount, MAX(occurred_at_ms) AS lastEditedAtMs
      FROM trade_events WHERE league_id = @leagueId AND trade_id = @tradeId AND event_type = 'proposal_edited'`).get(input);
    return row.editCount ? { senderEdit: Object.freeze(row) } : {};
  }

  function publicEditMetadata(metadata) {
    const { privateNote, revisionResult, idempotencyRequestId, previousAssets, assets, ...visible } = metadata;
    return Object.freeze(visible);
  }

  function editAggregate(event, replayed) {
    const metadata = JSON.parse(event.metadata_json);
    return Object.freeze({ ...metadata.revisionResult, replayed,
      ...(metadata.privateNote ? { note: metadata.privateNote } : {}),
      event: Object.freeze({ ...event, metadata: publicEditMetadata(metadata) }) });
  }

  const editTransaction = database.transaction((rawCommand, expectedVersion) => {
    const command = { ...validateTradeProposalCreationCommand(rawCommand),
      operation: `trade.edit:${rawCommand.tradeId}`, expectedVersion };
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.versionConflict);
    }
    const requestHash = crypto.createHash("sha256")
      .update(`${createRequestHash(command)}:${command.tradeId}:${expectedVersion}`).digest("hex");
    const existing = unique(findIdempotencyStatement, command, "A trade edit idempotency key was not unique.");
    if (existing) {
      if (existing.request_hash !== requestHash || existing.status !== "completed" ||
          existing.result_type !== "trade" || existing.result_id !== command.tradeId) {
        policyFail(TRADE_ASSET_CODES.idempotencyConflict);
      }
      const event = database.prepare(`SELECT * FROM trade_events WHERE league_id = @leagueId
        AND trade_id = @tradeId AND event_type = 'proposal_edited'
        AND json_extract(metadata_json, '$.idempotencyRequestId') = @requestId`).get({ ...command, requestId: existing.id });
      if (!event) throw repositoryError(REPOSITORY_ERROR_CODES.schemaIncompatible, "The saved trade edit is incomplete.");
      return editAggregate(event, true);
    }
    const original = unique(findTradeStatement, command, "The edited trade was not unique.");
    if (!original) throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.notFound);
    if (original.proposing_user_id !== command.actorUserId) {
      throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.roleDenied);
    }
    const existingTeams = participants.ids({ ...command, proposingTeamId: original.proposing_team_id,
      receivingTeamId: original.receiving_team_id });
    const requestedTeams = command.participantTeamIds || [command.proposingTeamId, command.receivingTeamId];
    if (original.proposing_team_id !== command.proposingTeamId || original.receiving_team_id !== command.receivingTeamId ||
        original.season_id !== command.seasonId || existingTeams.length !== requestedTeams.length ||
        existingTeams.some((id, index) => id !== requestedTeams[index])) {
      throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.stateInvalid);
    }
    if (original.projected_status !== "proposed" || original.proposal_model_version !== 2 ||
        participants.list(command).some(p => p.team_id !== original.proposing_team_id && p.decision !== "pending")) {
      throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.notPending);
    }
    if (original.version !== expectedVersion) throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.versionConflict);
    if (!Number.isSafeInteger(original.effective_deadline_at_ms) || command.createdAtMs >= original.effective_deadline_at_ms ||
        command.createdAtMs >= original.expires_at_ms || command.createdAtMs < original.updated_at_ms) {
      throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.windowClosed);
    }
    assertNewTradeProposalAssetTypes(command.assets);
    assertNewTradeProposalCreationAuthority(command);
    const context = loadFoundationState(command);
    assertTradeProposalFoundationState({ command, context });
    for (const receivingTeamId of requestedTeams.slice(2)) {
      const participantCommand = { ...command, receivingTeamId };
      assertTradeProposalFoundationState({ command: participantCommand, context: loadFoundationState(participantCommand) });
    }
    const assets = snapshotAssets(command);
    const before = aggregate({ ...command, replayed: false });
    const publicAssets = values => values.map(asset => ({ id: asset.id, type: asset.asset_type,
      sourceTeamId: asset.source_team_id, destinationTeamId: asset.destination_team_id,
      snapshot: publicTradeAssetSnapshot(asset.proposal_snapshot) }));
    insertIdempotencyStatement.run({ ...command, requestHash });
    const changed = database.prepare(`UPDATE trades SET updated_at_ms = @createdAtMs, version = version + 1
      WHERE league_id = @leagueId AND id = @tradeId AND status = 'proposed' AND version = @expectedVersion`).run(command);
    if (changed.changes !== 1) throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.versionConflict);
    database.prepare("DELETE FROM trade_assets WHERE league_id = @leagueId AND trade_id = @tradeId").run(command);
    for (const asset of assets) insertAssetStatement.run({ ...asset, leagueId: command.leagueId, tradeId: command.tradeId,
      deadCapBaseSeasonId: asset.deadCapBaseSeasonId ?? null, deadCapAnnualAmountCents: asset.deadCapAnnualAmountCents ?? null,
      deadCapTermYears: asset.deadCapTermYears ?? null });
    const after = aggregate({ ...command, replayed: false });
    const senderEdit = { editCount: (senderEditProjection(command).senderEdit?.editCount || 0) + 1,
      lastEditedAtMs: command.createdAtMs };
    const metadata = { schemaVersion: 1, actorAuthority: command.actorAuthority,
      privateNote: command.note ?? tradeVisibility.currentNote(command),
      previousVersion: original.version, version: after.trade.version, ...senderEdit,
      previousAssets: publicAssets(before.assets), assets: publicAssets(after.assets),
      idempotencyRequestId: command.idempotencyRequestId,
      revisionResult: { trade: after.trade, assets: after.assets, ...(after.participants ? { participants: after.participants } : {}), senderEdit } };
    insertLifecycleEventStatement.run({ ...command, occurredAtMs: command.createdAtMs,
      eventType: "proposal_edited", eventMetadataJson: JSON.stringify(metadata) });
    insertTradePublication({ eventId: command.eventId, leagueId: command.leagueId, seasonId: command.seasonId,
      tradeId: command.tradeId, actorUserId: command.actorUserId, actorAuthority: command.actorAuthority,
      teamId: command.proposingTeamId, eventType: "trade_proposal_edited", displaySummary: "Trade proposal edited by its sender.",
      reason: null, metadata: { proposalId: command.tradeId, ...publicEditMetadata(metadata) },
      occurredAtMs: command.createdAtMs, tradeVersion: after.trade.version });
    if (completeIdempotencyStatement.run(command).changes !== 1) {
      throw repositoryError(REPOSITORY_ERROR_CODES.versionConflict, "The trade edit idempotency result changed concurrently.");
    }
    return editAggregate(database.prepare("SELECT * FROM trade_events WHERE id = ?").get(command.eventId), false);
  });

  const createTransaction = database.transaction((rawCommand, counterTradeId = null) => {
    const command = {
      ...validateTradeProposalCreationCommand(rawCommand),
      operation: counterTradeId === null ? OPERATION : `trade.counter:${stableId(counterTradeId)}`,
    };
    const requestHash = createRequestHash(command);
    const existing = unique(
      findIdempotencyStatement,
      command,
      "A trade proposal idempotency key was not unique."
    );
    if (existing) {
      if (
        existing.request_hash !== requestHash ||
        existing.status !== "completed" ||
        existing.result_type !== "trade" ||
        !existing.result_id
      ) {
        policyFail(TRADE_ASSET_CODES.idempotencyConflict);
      }
      return aggregate({
        leagueId: command.leagueId,
        tradeId: existing.result_id,
        replayed: true,
      });
    }

    let original;
    if (counterTradeId !== null) {
      original = unique(findLifecycleParticipantsStatement,
        { leagueId: command.leagueId, tradeId: counterTradeId },
        "A countered trade was not unique.");
      if (!original) throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.notFound);
      const originalIds = participants.ids({ ...command, tradeId: counterTradeId, proposingTeamId: original.proposing_team_id, receivingTeamId: original.receiving_team_id });
      const multiCounter = originalIds.length === 3;
      if (!(multiCounter ? ["proposed", "declined"] : ["proposed"]).includes(original.trade_status)) {
        throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.notPending);
      }
      if (original.season_id !== command.seasonId || (multiCounter
          ? !command.participantTeamIds || command.participantTeamIds.length !== 3 || command.participantTeamIds.some(id => !originalIds.includes(id)) || (original.trade_status === "proposed" && command.proposingTeamId === original.proposing_team_id)
          : original.receiving_team_id !== command.proposingTeamId || original.proposing_team_id !== command.receivingTeamId)) {
        throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.roleDenied);
      }
    }
    assertNewTradeProposalAssetTypes(command.assets);
    assertNewTradeProposalCreationAuthority(command);
    insertIdempotencyStatement.run({ ...command, requestHash });
    const context = loadFoundationState(command);
    assertTradeProposalFoundationState({ command, context });
    for (const receivingTeamId of (command.participantTeamIds || []).slice(2)) {
      const participantCommand = { ...command, receivingTeamId };
      assertTradeProposalFoundationState({ command: participantCommand, context: loadFoundationState(participantCommand) });
    }
    if (command.effectiveDeadlineAtMs !== Math.min(
      command.expiresAtMs,
      context.trade_deadline_at_ms
    )) {
      policyFail(TRADE_ASSET_CODES.timestampInvalid);
    }
    const assets = snapshotAssets(command);
    insertTradeStatement.run(command);
    participants.create(command);
    for (const asset of assets) {
      insertAssetStatement.run({
        ...asset,
        deadCapBaseSeasonId: asset.deadCapBaseSeasonId ?? null,
        deadCapAnnualAmountCents: asset.deadCapAnnualAmountCents ?? null,
        deadCapTermYears: asset.deadCapTermYears ?? null,
        leagueId: command.leagueId,
        tradeId: command.tradeId,
      });
    }
    const eventMetadataJson = JSON.stringify({
      schemaVersion: 1,
      actorAuthority: command.actorAuthority,
      ...(command.note ? { privateNote: command.note } : {}),
      assetIds: assets.map((asset) => asset.id),
      assetCount: assets.length,
      ...(counterTradeId === null ? {} : { counteredTradeId: counterTradeId }),
    });
    insertEventStatement.run({ ...command, eventMetadataJson });
    insertTradePublication({
      eventId: command.eventId,
      leagueId: command.leagueId,
      seasonId: command.seasonId,
      tradeId: command.tradeId,
      actorUserId: command.actorUserId,
      actorAuthority: command.actorAuthority,
      teamId: command.proposingTeamId,
      eventType: "trade_proposal_created",
      displaySummary: "Trade proposal created.",
      reason: null,
      metadata: {
        schemaVersion: 1,
        proposalId: command.tradeId,
        proposingTeamId: command.proposingTeamId,
        receivingTeamId: command.receivingTeamId,
        status: "Pending",
        ...(counterTradeId === null ? {} : { counteredTradeId: counterTradeId }),
        assets: assets.map((asset) => ({
          id: asset.id,
          assetType: asset.assetType,
          direction: asset.direction,
          sourceTeamId: asset.sourceTeamId,
          destinationTeamId: asset.destinationTeamId,
          snapshot: publicTradeAssetSnapshot(JSON.parse(asset.proposalSnapshotJson)),
        })),
      },
      occurredAtMs: command.createdAtMs,
      tradeVersion: 1,
    });
    for (const receivingTeamId of (command.participantTeamIds || [command.proposingTeamId, command.receivingTeamId]).slice(1)) {
    for (const recipient of listReceivingManagersStatement.all({ ...command, receivingTeamId })) {
      notificationsRepository.insert({
        id: deterministicUuid(
          `trade-proposal-notification:${command.eventId}:${recipient.user_id}${command.participantTeamIds ? `:${receivingTeamId}` : ""}`
        ),
        userId: recipient.user_id,
        leagueId: command.leagueId,
        eventType: "trade_proposal_received",
        messageDataJson: JSON.stringify({
          message:
            `Trade proposal received from ${recipient.proposing_team_name}.`,
          tradeId: command.tradeId,
          leagueId: command.leagueId,
          proposingTeamId: command.proposingTeamId,
          proposingTeamName: recipient.proposing_team_name,
          receivingTeamId,
          receivingTeamName: recipient.receiving_team_name,
        }),
        relatedFeature: "trade",
        relatedRecordId: command.tradeId,
        deliveryStatus: "delivered",
        createdAtMs: command.createdAtMs,
        deliveredAtMs: command.createdAtMs,
        deduplicationKey: null,
      });
    }
    }
    if (completeIdempotencyStatement.run(command).changes !== 1) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.versionConflict,
        "The trade proposal idempotency result changed concurrently."
      );
    }
    if (original && original.trade_status === "proposed") {
      // Nested SQLite transactions are savepoints: a failure here rolls back
      // the new proposal, notification, history, and idempotency record too.
      lifecycleTransaction({
        ...(participants.list({ ...command, tradeId: original.trade_id }).length ? { respondingTeamId: command.proposingTeamId } : {}),
        tradeId: original.trade_id,
        eventId: deterministicUuid(`trade-counter-decline-event:${command.eventId}`),
        idempotencyRequestId: deterministicUuid(`trade-counter-decline-request:${command.idempotencyRequestId}`),
        leagueId: command.leagueId,
        seasonId: command.seasonId,
        proposingTeamId: original.proposing_team_id,
        receivingTeamId: original.receiving_team_id,
        expectedVersion: original.version,
        action: "reject",
        actorUserId: command.actorUserId,
        actorMembershipId: command.actorMembershipId,
        actorAuthority: command.actorAuthority,
        occurredAtMs: command.createdAtMs,
        effectiveDeadlineAtMs: original.effective_deadline_at_ms,
        idempotencyKey: `counter:${command.tradeId}`,
        idempotencyExpiresAtMs: command.idempotencyExpiresAtMs,
      });
    } else if (original?.trade_status === "declined") {
      participants.acknowledge({ ...command, tradeId: original.trade_id, respondingTeamId: command.proposingTeamId, occurredAtMs: command.createdAtMs });
    }
    return aggregate({
      leagueId: command.leagueId,
      tradeId: command.tradeId,
      replayed: false,
    });
  });

  function lifecycleAggregate({ command, replayed }) {
    const trade = unique(
      findTradeStatement,
      { leagueId: command.leagueId, tradeId: command.tradeId },
      "A transitioned trade was not unique."
    );
    const eventType = lifecycleEventType(command.action);
    const event = unique(
      findLifecycleEventStatement,
      {
        leagueId: command.leagueId,
        tradeId: command.tradeId,
        eventType,
      },
      "A trade lifecycle event was not unique."
    );
    if (
      !trade ||
      !event ||
      trade.status !== lifecycleStorageStatus(command.action)
    ) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The transitioned trade aggregate is incomplete."
      );
    }
    return Object.freeze({
      replayed,
      trade: projectEffectiveTrade(trade),
      ...participants.projection({ leagueId: trade.league_id, tradeId: trade.id }),
      event: Object.freeze({
        ...event,
        metadata: Object.freeze(JSON.parse(event.metadata_json)),
      }),
    });
  }

  const lifecycleTransaction = database.transaction((rawCommand) => {
    const command = validateTradeLifecycleCommand(rawCommand);
    const operation = `trade.${command.action}`;
    const requestHash = createLifecycleRequestHash(command);
    const existing = unique(
      findLifecycleIdempotencyStatement,
      { ...command, operation },
      "A trade lifecycle idempotency key was not unique."
    );
    if (existing) {
      if (
        existing.request_hash !== requestHash ||
        existing.status !== "completed" ||
        existing.result_type !== "trade" ||
        existing.result_id !== command.tradeId
      ) {
        throw new TradeLifecyclePolicyError(
          TRADE_LIFECYCLE_CODES.idempotencyConflict
        );
      }
      return lifecycleAggregate({ command, replayed: true });
    }

    insertLifecycleIdempotencyStatement.run({
      ...command,
      operation,
      requestHash,
    });
    const participantTeamId = command.action === "reject" ? responseTeam(command) : expectedManagerTeamId(command);
    const context = unique(
      loadLifecycleStateStatement,
      { ...command, participantTeamId },
      "A trade lifecycle state was not unique."
    );
    if (context && command.action === "reject" && participants.list(command).length) context.multi_trade_actor_team_id = participantTeamId;
    assertTradeLifecycleState({ command, context });
    if (context.trade_version !== command.expectedVersion) {
      throw new TradeLifecyclePolicyError(
        TRADE_LIFECYCLE_CODES.versionConflict
      );
    }
    if (command.action === "reject" && participants.list(command).length) participants.respond(command, participantTeamId, "declined");
    const nextStatus = lifecycleStorageStatus(command.action);
    if (
      updateLifecycleTradeStatement.run({
        ...command,
        currentStatus: context.trade_status,
        nextStatus,
      }).changes !== 1
    ) {
      throw new TradeLifecyclePolicyError(
        TRADE_LIFECYCLE_CODES.versionConflict
      );
    }
    const eventType = lifecycleEventType(command.action);
    const eventMetadataJson = JSON.stringify({
      schemaVersion: 1,
      action: command.action,
      actorAuthority: command.actorAuthority,
      fromStatus: context.trade_status,
      toStatus: nextStatus,
      ...(participants.list(command).length ? { respondingTeamId: participantTeamId } : {}),
    });
    insertLifecycleEventStatement.run({
      ...command,
      eventType,
      eventMetadataJson,
    });
    insertTradePublication({
      eventId: command.eventId,
      leagueId: command.leagueId,
      seasonId: command.seasonId,
      tradeId: command.tradeId,
      actorUserId: command.actorUserId,
      actorAuthority: command.actorAuthority,
      teamId: participantTeamId,
      eventType:
        command.action === "reject"
          ? "trade_proposal_rejected"
          : "trade_proposal_cancelled",
      displaySummary:
        command.action === "reject"
          ? "Trade proposal rejected."
          : "Trade proposal cancelled.",
      reason: null,
      metadata: {
        schemaVersion: 1,
        proposalId: command.tradeId,
        proposingTeamId: command.proposingTeamId,
        receivingTeamId: command.receivingTeamId,
        action: command.action,
        actorAuthority: command.actorAuthority,
        fromStatus: displayStatus(context.trade_status),
        toStatus: command.action === "reject" ? "Rejected" : "Cancelled",
      },
      occurredAtMs: command.occurredAtMs,
      tradeVersion: command.expectedVersion + 1,
    });
    if (
      completeIdempotencyStatement.run({
        ...command,
        createdAtMs: command.occurredAtMs,
      }).changes !== 1
    ) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.versionConflict,
        "The trade lifecycle idempotency result changed concurrently."
      );
    }
    return lifecycleAggregate({ command, replayed: false });
  });

  function reconstructCommittedTeams({
    command,
    trade,
    event,
    metadata,
    replayed,
  }) {
    const participantTeamIds = participants.ids({ leagueId: trade.league_id, tradeId: trade.id, proposingTeamId: trade.proposing_team_id, receivingTeamId: trade.receiving_team_id }).sort((left, right) => left.localeCompare(right));
    if (
      trade.league_id !== command.leagueId ||
      trade.season_id !== command.seasonId ||
      trade.proposing_team_id !== command.proposingTeamId ||
      trade.receiving_team_id !== command.receivingTeamId ||
      trade.proposing_team_id === trade.receiving_team_id ||
      participantTeamIds.some((teamId) => !UUID_PATTERN.test(teamId))
    ) {
      persistedAggregateFail(
        "The accepted trade participant scope is inconsistent."
      );
    }
    if (
      metadata.schemaVersion !== 1 ||
      !(
        (metadata.action === "accept" &&
          metadata.fromStatus === "proposed") ||
        (metadata.action === "approve" &&
          metadata.fromStatus === "awaiting_commissioner_approval")
      ) ||
      metadata.toStatus !== "completed" ||
      !Array.isArray(metadata.transfers) ||
      !Array.isArray(metadata.ownershipTransfers)
    ) {
      persistedAggregateFail(
        "The accepted trade event metadata is incomplete."
      );
    }

    const publicTransfersByAssetId = new Map();
    for (const transfer of metadata.transfers) {
      exactPersistedObject(
        transfer,
        [
          "assetId",
          "assetType",
          "sourceTeamId",
          "destinationTeamId",
          "plannedRosterSlotNumber",
          ...(Object.hasOwn(transfer || {}, "plannedRosterCategory") ? ["plannedRosterCategory"] : []),
        ],
        "public transfer receipt"
      );
      if (Object.hasOwn(transfer || {}, "plannedRosterCategory") &&
          !["Active", "Bench"].includes(transfer.plannedRosterCategory)) {
        persistedAggregateFail("The accepted trade roster destination is invalid.");
      }
      const assetId = persistedStableId(
        transfer.assetId,
        "public transfer asset identifier"
      );
      if (publicTransfersByAssetId.has(assetId)) {
        persistedAggregateFail(
          "The accepted trade has duplicate public transfer receipts."
        );
      }
      publicTransfersByAssetId.set(assetId, transfer);
    }

    const expectedRecords = [];
    for (const asset of listTradeAssetsStatement.all(command)) {
      if (!['contract', 'prospect_right'].includes(asset.asset_type)) {
        continue;
      }
      const snapshot = parsePersistedObject(
        asset.proposal_snapshot_json,
        "ownership-transfer proposal snapshot"
      );
      if (
        snapshot.type !== asset.asset_type ||
        snapshot.player === null ||
        typeof snapshot.player !== "object" ||
        Array.isArray(snapshot.player) ||
        snapshot.ownership === null ||
        typeof snapshot.ownership !== "object" ||
        Array.isArray(snapshot.ownership)
      ) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer snapshot is incomplete."
        );
      }
      const playerId = persistedStableId(
        snapshot.player.id,
        "ownership-transfer player identifier"
      );
      const sourceOwnershipId = persistedStableId(
        snapshot.ownership.id,
        "source ownership identifier"
      );
      const sourceOwnershipVersion = persistedPositiveVersion(
        snapshot.ownership.version,
        "source ownership version"
      );
      if (
        snapshot.ownership.teamId !== asset.source_team_id ||
        !participantTeamIds.includes(asset.source_team_id) ||
        !participantTeamIds.includes(asset.destination_team_id) ||
        asset.source_team_id === asset.destination_team_id ||
        (asset.asset_type === "contract" &&
          snapshot.contract?.id !== asset.contract_id) ||
        (asset.asset_type === "prospect_right" &&
          playerId !== asset.player_id)
      ) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer asset scope is inconsistent."
        );
      }
      const publicTransfer = publicTransfersByAssetId.get(asset.id);
      if (
        !publicTransfer ||
        publicTransfer.assetType !== asset.asset_type ||
        publicTransfer.sourceTeamId !== asset.source_team_id ||
        publicTransfer.destinationTeamId !== asset.destination_team_id
      ) {
        persistedAggregateFail(
          "The accepted trade public transfer receipt is inconsistent."
        );
      }
      const destinationOwnershipId = deterministicUuid(
        `${command.tradeId}:ownership-tenure:${sourceOwnershipId}:destination`
      );
      expectedRecords.push({
        asset,
        snapshot,
        playerId,
        publicTransfer,
        mapping: {
          sourceTeamId: asset.source_team_id,
          destinationTeamId: asset.destination_team_id,
          sourceOwnershipId,
          sourceOwnershipVersion,
          destinationOwnershipId,
          destinationOwnershipVersion: 1,
        },
      });
    }
    expectedRecords.sort((left, right) =>
      left.mapping.sourceOwnershipId.localeCompare(
        right.mapping.sourceOwnershipId
      ) ||
      left.mapping.destinationOwnershipId.localeCompare(
        right.mapping.destinationOwnershipId
      )
    );

    if (metadata.ownershipTransfers.length !== expectedRecords.length) {
      persistedAggregateFail(
        "The accepted trade ownership-transfer mapping is incomplete."
      );
    }
    const seenOwnershipIds = new Set();
    const ownershipTransfers = [];
    for (let index = 0; index < expectedRecords.length; index += 1) {
      const expected = expectedRecords[index].mapping;
      const transfer = exactPersistedObject(
        metadata.ownershipTransfers[index],
        OWNERSHIP_TRANSFER_KEYS,
        "ownership-transfer mapping"
      );
      persistedStableId(transfer.sourceTeamId, "source team identifier");
      persistedStableId(
        transfer.destinationTeamId,
        "destination team identifier"
      );
      persistedStableId(
        transfer.sourceOwnershipId,
        "source ownership identifier"
      );
      persistedPositiveVersion(
        transfer.sourceOwnershipVersion,
        "source ownership version"
      );
      persistedStableId(
        transfer.destinationOwnershipId,
        "destination ownership identifier"
      );
      persistedPositiveVersion(
        transfer.destinationOwnershipVersion,
        "destination ownership version"
      );
      if (
        OWNERSHIP_TRANSFER_KEYS.some(
          (key) => transfer[key] !== expected[key]
        ) ||
        transfer.destinationOwnershipVersion !== 1 ||
        transfer.sourceOwnershipId === transfer.destinationOwnershipId ||
        seenOwnershipIds.has(transfer.sourceOwnershipId) ||
        seenOwnershipIds.has(transfer.destinationOwnershipId)
      ) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer mapping is inconsistent."
        );
      }
      seenOwnershipIds.add(transfer.sourceOwnershipId);
      seenOwnershipIds.add(transfer.destinationOwnershipId);
      ownershipTransfers.push(Object.freeze({ ...transfer }));
    }

    const ownershipEvents = listExecutionOwnershipEventsStatement.all(command);
    if (ownershipEvents.length !== expectedRecords.length * 2) {
      persistedAggregateFail(
        "The accepted trade ownership-transfer history is incomplete."
      );
    }
    const eventsByTenure = new Map();
    for (const ownershipEvent of ownershipEvents) {
      const key = `${ownershipEvent.event_type}:${ownershipEvent.ownership_id}`;
      if (eventsByTenure.has(key)) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer history is duplicated."
        );
      }
      eventsByTenure.set(key, ownershipEvent);
    }
    for (const record of expectedRecords) {
      const { mapping } = record;
      const sourceEvent = eventsByTenure.get(
        `trade_transfer_out:${mapping.sourceOwnershipId}`
      );
      const destinationEvent = eventsByTenure.get(
        `trade_transfer_in:${mapping.destinationOwnershipId}`
      );
      if (!sourceEvent || !destinationEvent) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer history is incomplete."
        );
      }
      const ownershipKind =
        record.asset.asset_type === "contract" ? "Rostered" : "Prospect Right";
      const rosterCategory =
        record.asset.asset_type === "contract"
          ? record.snapshot.ownership.rosterCategory
          : "Prospect";
      const destinationRosterCategory = record.publicTransfer.plannedRosterCategory ?? rosterCategory;
      const sourceSlotNumber = record.snapshot.ownership.slotNumber ?? null;
      const destinationSlotNumber =
        record.asset.asset_type === "contract"
          ? record.publicTransfer.plannedRosterSlotNumber
          : null;
      if (!replayed) {
        const sourceOwnership = unique(
          findExecutionOwnershipStatement,
          {
            leagueId: command.leagueId,
            ownershipId: mapping.sourceOwnershipId,
          },
          "A closed source ownership tenure was not unique."
        );
        const destinationOwnership = unique(
          findExecutionOwnershipStatement,
          {
            leagueId: command.leagueId,
            ownershipId: mapping.destinationOwnershipId,
          },
          "A committed destination ownership tenure was not unique."
        );
        if (
          sourceOwnership !== null ||
          destinationOwnership === null ||
          destinationOwnership.season_id !== command.seasonId ||
          destinationOwnership.player_id !== record.playerId ||
          destinationOwnership.team_id !== mapping.destinationTeamId ||
          destinationOwnership.ownership_kind !== ownershipKind ||
          destinationOwnership.roster_category !== destinationRosterCategory ||
          destinationOwnership.position_group !==
            record.snapshot.ownership.positionGroup ||
          destinationOwnership.slot_number !== destinationSlotNumber ||
          destinationOwnership.acquired_transaction_type !==
            "trade_execution" ||
          destinationOwnership.acquired_transaction_id !== command.tradeId ||
          destinationOwnership.created_at_ms !== event.occurred_at_ms ||
          destinationOwnership.updated_at_ms !== event.occurred_at_ms ||
          destinationOwnership.version !== 1 ||
          destinationOwnership.trade_blocked !== 0
        ) {
          persistedAggregateFail(
            "The accepted trade committed ownership tenure is inconsistent."
          );
        }
      }
      const expectedSourceBefore = {
        schemaVersion: 2,
        exists: true,
        ownership: {
          id: mapping.sourceOwnershipId,
          leagueId: command.leagueId,
          seasonId: command.seasonId,
          playerId: record.playerId,
          teamId: mapping.sourceTeamId,
          ownershipKind,
          rosterCategory,
          positionGroup: record.snapshot.ownership.positionGroup,
          slotNumber: sourceSlotNumber,
          version: mapping.sourceOwnershipVersion,
        },
      };
      const expectedSourceAfter = {
        schemaVersion: 2,
        exists: false,
        destinationOwnershipId: mapping.destinationOwnershipId,
      };
      const expectedDestinationBefore = {
        schemaVersion: 2,
        exists: false,
        sourceOwnershipId: mapping.sourceOwnershipId,
      };
      const expectedDestinationAfter = {
        schemaVersion: 2,
        exists: true,
        ownership: {
          id: mapping.destinationOwnershipId,
          leagueId: command.leagueId,
          seasonId: command.seasonId,
          playerId: record.playerId,
          teamId: mapping.destinationTeamId,
          ownershipKind,
          rosterCategory: destinationRosterCategory,
          positionGroup: record.snapshot.ownership.positionGroup,
          slotNumber: destinationSlotNumber,
          version: 1,
        },
      };
      if (
        sourceEvent.id !== deterministicUuid(
          `${command.tradeId}:ownership:${mapping.sourceOwnershipId}:out`
        ) ||
        sourceEvent.player_id !== record.playerId ||
        sourceEvent.team_id !== mapping.sourceTeamId ||
        sourceEvent.actor_user_id !== event.actor_user_id ||
        sourceEvent.source_id !== command.tradeId ||
        sourceEvent.reason !== null ||
        sourceEvent.occurred_at_ms !== event.occurred_at_ms ||
        destinationEvent.id !== deterministicUuid(
          `${command.tradeId}:ownership:${mapping.destinationOwnershipId}:in`
        ) ||
        destinationEvent.player_id !== record.playerId ||
        destinationEvent.team_id !== mapping.destinationTeamId ||
        destinationEvent.actor_user_id !== event.actor_user_id ||
        destinationEvent.source_id !== command.tradeId ||
        destinationEvent.reason !== null ||
        destinationEvent.occurred_at_ms !== event.occurred_at_ms ||
        canonicalJson(parsePersistedObject(
          sourceEvent.before_metadata_json,
          "source ownership closure history"
        )) !== canonicalJson(expectedSourceBefore) ||
        canonicalJson(parsePersistedObject(
          sourceEvent.after_metadata_json,
          "source ownership closure history"
        )) !== canonicalJson(expectedSourceAfter) ||
        canonicalJson(parsePersistedObject(
          destinationEvent.before_metadata_json,
          "destination ownership acquisition history"
        )) !== canonicalJson(expectedDestinationBefore) ||
        canonicalJson(parsePersistedObject(
          destinationEvent.after_metadata_json,
          "destination ownership acquisition history"
        )) !== canonicalJson(expectedDestinationAfter)
      ) {
        persistedAggregateFail(
          "The accepted trade ownership-transfer history is inconsistent."
        );
      }
    }

    const witnessesByTeam = new Map(
      participantTeamIds.map((teamId) => [teamId, []])
    );
    for (const transfer of ownershipTransfers) {
      witnessesByTeam.get(transfer.sourceTeamId).push({
        ownershipId: transfer.sourceOwnershipId,
        ownershipVersion: transfer.sourceOwnershipVersion,
        state: "deleted",
      });
      witnessesByTeam.get(transfer.destinationTeamId).push({
        ownershipId: transfer.destinationOwnershipId,
        ownershipVersion: transfer.destinationOwnershipVersion,
        state: "present",
      });
    }
    const committedTeams = participantTeamIds.map((teamId) => {
      const ownershipWitnesses = witnessesByTeam
        .get(teamId)
        .sort((left, right) => left.ownershipId.localeCompare(right.ownershipId))
        .map((witness) => Object.freeze(witness));
      return Object.freeze({
        leagueId: trade.league_id,
        seasonId: trade.season_id,
        teamId,
        ownershipWitnesses: Object.freeze(ownershipWitnesses),
      });
    });
    return Object.freeze({
      ownershipTransfers: Object.freeze(ownershipTransfers),
      committedTeams: Object.freeze(committedTeams),
    });
  }

  function executionAggregate({ command, replayed }) {
    const trade = unique(
      findTradeStatement,
      command,
      "An accepted trade was not unique."
    );
    const event = unique(
      findExecutionEventStatement,
      command,
      "A trade-acceptance event was not unique."
    );
    if (!trade || trade.status !== "completed" || !event) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The accepted trade aggregate is incomplete."
      );
    }
    const metadata = parsePersistedObject(
      event.metadata_json,
      "trade-acceptance event metadata"
    );
    const receipt = reconstructCommittedTeams({
      command,
      trade,
      event,
      metadata,
      replayed,
    });
    const result = {
      replayed,
      trade: projectEffectiveTrade(trade),
      ...participants.projection({ leagueId: trade.league_id, tradeId: trade.id }),
      event: Object.freeze({
        ...event,
        metadata: Object.freeze({
          ...metadata,
          ownershipTransfers: receipt.ownershipTransfers,
        }),
      }),
    };
    Object.defineProperty(result, "committedTeams", {
      configurable: false,
      enumerable: false,
      value: receipt.committedTeams,
      writable: false,
    });
    return Object.freeze(result);
  }

  function awaitingApprovalAggregate({ command, replayed }) {
    const trade = unique(
      findTradeStatement,
      command,
      "An awaiting-approval trade was not unique."
    );
    const event = unique(
      findLifecycleEventStatement,
      {
        ...command,
        eventType: "proposal_accepted_awaiting_commissioner_approval",
      },
      "A trade awaiting-approval event was not unique."
    );
    const acceptance = unique(
      findFutureConsiderationAcceptanceStatement,
      command,
      "A Future Considerations acceptance receipt was not unique."
    );
    if (!trade || !event || !acceptance) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.schemaIncompatible,
        "The awaiting-approval trade aggregate is incomplete."
      );
    }
    const metadata = exactPersistedObject(
      parsePersistedObject(
        event.metadata_json,
        "trade awaiting-approval event metadata"
      ),
      [
        "schemaVersion",
        "action",
        "actorAuthority",
        "fromStatus",
        "toStatus",
        "generallyIllegal",
        "teams",
        "transfers",
        "ownershipTransfers",
        "automaticallyCancelledTradeIds",
      ],
      "awaiting-approval event metadata"
    );
    if (
      acceptance.id !== event.id ||
      acceptance.league_id !== trade.league_id ||
      acceptance.season_id !== trade.season_id ||
      acceptance.trade_id !== trade.id ||
      acceptance.accepted_by_user_id !== event.actor_user_id ||
      acceptance.accepted_by_membership_id !== command.actorMembershipId ||
      acceptance.accepted_authority !== command.actorAuthority ||
      acceptance.accepted_at_ms !== event.occurred_at_ms ||
      !Number.isSafeInteger(acceptance.trade_version_after) ||
      acceptance.trade_version_after < 2 ||
      trade.version < acceptance.trade_version_after ||
      event.league_id !== trade.league_id ||
      event.season_id !== trade.season_id ||
      event.trade_id !== trade.id ||
      event.reason !== null ||
      metadata.schemaVersion !== 1 ||
      metadata.action !== "accept" ||
      metadata.actorAuthority !== acceptance.accepted_authority ||
      metadata.fromStatus !== "proposed" ||
      metadata.toStatus !== "awaiting_commissioner_approval" ||
      typeof metadata.generallyIllegal !== "boolean" ||
      !Array.isArray(metadata.teams) ||
      metadata.teams.length !== participants.ids(command).length ||
      !Array.isArray(metadata.transfers) ||
      metadata.transfers.length !== 0 ||
      !Array.isArray(metadata.ownershipTransfers) ||
      metadata.ownershipTransfers.length !== 0 ||
      !Array.isArray(metadata.automaticallyCancelledTradeIds) ||
      metadata.automaticallyCancelledTradeIds.length !== 0
    ) {
      persistedAggregateFail(
        "The awaiting-approval trade receipt is inconsistent."
      );
    }
    return Object.freeze({
      replayed,
      trade: Object.freeze({
        ...projectEffectiveTrade(trade),
        status: "awaiting_commissioner_approval",
        responded_at_ms: acceptance.accepted_at_ms,
        completed_at_ms: null,
        commissioner_completion_reference: null,
        version: acceptance.trade_version_after,
      }),
      event: Object.freeze({
        ...event,
        metadata: Object.freeze(metadata),
      }),
    });
  }

  function responseTeam(command) {
    return command.actorAuthority === "manager" ? participants.actorTeam(command) : command.receivingTeamId;
  }
  function assertActiveParticipants(command) {
    const ids = participants.ids(command);
    const count = database.prepare("SELECT COUNT(*) n FROM teams WHERE league_id = @leagueId AND status = 'active' AND id IN (SELECT value FROM json_each(@ids))").get({ ...command, ids: JSON.stringify(ids) }).n;
    if (count !== ids.length) throw new TradeLifecyclePolicyError(TRADE_LIFECYCLE_CODES.stateInvalid);
  }
  function participantAcceptanceAggregate(command, replayed) {
    const trade = findTradeStatement.get(command);
    const event = findParticipantAcceptance(command);
    if (!trade || !event) throw new TradeExecutionPolicyError(TRADE_EXECUTION_CODES.stateInvalid);
    return { replayed, participantResponse: true, trade: projectEffectiveTrade(trade), ...participants.projection(command),
      event: { ...event, metadata: JSON.parse(event.metadata_json) } };
  }
  function findParticipantAcceptance(command) {
    return database.prepare("SELECT * FROM trade_events WHERE league_id = @leagueId AND trade_id = @tradeId AND event_type = 'participant_accepted' AND actor_user_id = @actorUserId AND json_extract(metadata_json, '$.respondingTeamId') = @respondingTeamId")
      .get({ ...command, respondingTeamId: responseTeam(command) });
  }
  function executionOutcomeAggregate({ command, replayed, action }) {
    if (action === "accept" && findParticipantAcceptance(command)) return participantAcceptanceAggregate(command, replayed);
    if (action === "accept") {
      const acceptance = unique(
        findFutureConsiderationAcceptanceStatement,
        command,
        "A Future Considerations acceptance receipt was not unique."
      );
      if (acceptance) {
        return awaitingApprovalAggregate({ command, replayed });
      }
    }
    return executionAggregate({ command, replayed });
  }

  function requireExecutionChange(result) {
    if (result.changes !== 1) {
      throw new TradeExecutionPolicyError(
        TRADE_EXECUTION_CODES.versionConflict
      );
    }
  }

  const executionTransaction = database.transaction((envelope) => {
    const action = envelope.action;
    const command =
      action === "approve"
        ? validateTradeApprovalCommand(envelope.command)
        : validateTradeExecutionCommand(envelope.command);
    const operation = action === "approve" ? "trade.approve" : "trade.accept";
    const requestHash = createExecutionRequestHash(command);
    const existing = unique(
      findLifecycleIdempotencyStatement,
      { ...command, operation },
      "A trade-acceptance idempotency key was not unique."
    );
    if (existing) {
      if (
        existing.request_hash !== requestHash ||
        existing.status !== "completed" ||
        existing.result_type !== "trade" ||
        existing.result_id !== command.tradeId
      ) {
        throw new TradeExecutionPolicyError(
          TRADE_EXECUTION_CODES.idempotencyConflict
        );
      }
      return executionOutcomeAggregate({ command, replayed: true, action });
    }

    // Check after idempotent replay and inside the transaction. A recipient who
    // saw an earlier revision must explicitly submit that displayed version.
    if (action === "accept" && !envelope.clientVersionProvided && senderEditProjection(command).senderEdit) {
      throw new TradeExecutionPolicyError(TRADE_EXECUTION_CODES.versionConflict);
    }

    insertLifecycleIdempotencyStatement.run({
      ...command,
      operation,
      requestHash,
    });
    const context = unique(
      loadLifecycleStateStatement,
      { ...command, participantTeamId: responseTeam(command) },
      "A trade-execution state was not unique."
    );
    if (context && action === "accept" && participants.list(command).length) context.multi_trade_actor_team_id = responseTeam(command);
    if (action === "approve") {
      if (participants.list(command).some(p => p.decision !== "accepted")) throw new TradeExecutionPolicyError(TRADE_EXECUTION_CODES.notPending);
      assertTradeApprovalState({ command, context });
    } else {
      assertTradeExecutionState({ command, context });
    }
    const preview = acceptancePreview({
      ...(command.respondingTeamId === undefined ? {} : { respondingTeamId: command.respondingTeamId }),
      tradeId: command.tradeId,
      leagueId: command.leagueId,
      seasonId: command.seasonId,
      proposingTeamId: command.proposingTeamId,
      receivingTeamId: command.receivingTeamId,
      expectedVersion: command.expectedVersion,
      actorUserId: command.actorUserId,
      actorMembershipId: command.actorMembershipId,
      actorAuthority: command.actorAuthority,
      occurredAtMs: command.occurredAtMs,
      effectiveDeadlineAtMs: command.effectiveDeadlineAtMs,
    });
    if (action === "accept" && participants.list(command).length) {
      participants.respond(command, responseTeam(command), "accepted");
      if (participants.list(command).some(p => p.decision !== "accepted")) {
        requireExecutionChange(database.prepare(`UPDATE trades SET updated_at_ms = @occurredAtMs, version = version + 1
          WHERE league_id = @leagueId AND id = @tradeId AND status = 'proposed' AND version = @expectedVersion`).run(command));
        insertLifecycleEventStatement.run({ ...command, eventType: "participant_accepted", eventMetadataJson: JSON.stringify({
          schemaVersion: 1, respondingTeamId: responseTeam(command), generallyIllegal: preview.generallyIllegal,
          teams: preview.teams, transfers: [], automaticallyCancelledTradeIds: [],
        }) });
        insertTradePublication({ eventId: command.eventId, leagueId: command.leagueId, seasonId: command.seasonId,
          tradeId: command.tradeId, actorUserId: command.actorUserId, actorAuthority: command.actorAuthority,
          teamId: responseTeam(command), eventType: "trade_participant_accepted", displaySummary: "A team accepted the trade; waiting for the remaining team.",
          reason: null, metadata: { proposalId: command.tradeId, respondingTeamId: responseTeam(command) },
          occurredAtMs: command.occurredAtMs, tradeVersion: command.expectedVersion + 1 });
        requireExecutionChange(completeIdempotencyStatement.run({ ...command, createdAtMs: command.occurredAtMs }));
        return participantAcceptanceAggregate(command, false);
      }
    }
    const containsFutureConsiderations = preview.assets.some(
      (asset) => asset.asset_type === "future_consideration"
    );
    if (action === "accept" && containsFutureConsiderations) {
      requireExecutionChange(updateAwaitingApprovalTradeStatement.run(command));
      insertFutureConsiderationAcceptanceStatement.run({
        ...command,
        tradeVersionAfter: command.expectedVersion + 1,
      });
      const eventMetadataJson = JSON.stringify({
        schemaVersion: 1,
        action: "accept",
        actorAuthority: command.actorAuthority,
        fromStatus: "proposed",
        toStatus: "awaiting_commissioner_approval",
        generallyIllegal: preview.generallyIllegal,
        teams: preview.teams,
        transfers: [],
        ownershipTransfers: [],
        automaticallyCancelledTradeIds: [],
      });
      insertLifecycleEventStatement.run({
        ...command,
        eventType: "proposal_accepted_awaiting_commissioner_approval",
        eventMetadataJson,
      });
      insertTradePublication({
        eventId: command.eventId,
        leagueId: command.leagueId,
        seasonId: command.seasonId,
        tradeId: command.tradeId,
        actorUserId: command.actorUserId,
        actorAuthority: command.actorAuthority,
        teamId: command.receivingTeamId,
        eventType: "trade_awaiting_commissioner_approval",
        displaySummary: "Trade awaiting commissioner approval.",
        reason: null,
        metadata: {
          schemaVersion: 1,
          proposalId: command.tradeId,
          proposingTeamId: command.proposingTeamId,
          receivingTeamId: command.receivingTeamId,
          actorAuthority: command.actorAuthority,
          fromStatus: "Pending",
          toStatus: "Awaiting Commissioner Approval",
        },
        occurredAtMs: command.occurredAtMs,
        tradeVersion: command.expectedVersion + 1,
      });
      if (
        completeIdempotencyStatement.run({
          ...command,
          createdAtMs: command.occurredAtMs,
        }).changes !== 1
      ) {
        throw repositoryError(
          REPOSITORY_ERROR_CODES.versionConflict,
          "The trade-acceptance idempotency result changed concurrently."
        );
      }
      return awaitingApprovalAggregate({ command, replayed: false });
    }
    const expectedStatus =
      action === "approve" ? "awaiting_commissioner_approval" : "proposed";
    requireExecutionChange(
      updateExecutionTradeStatement.run({ ...command, expectedStatus })
    );

    const ownershipTenures = new Map();
    for (const asset of preview.assets) {
      if (!["contract", "prospect_right"].includes(asset.asset_type)) {
        continue;
      }
      const current = asset.currentSnapshot;
      const sourceOwnershipId = current.ownership.id;
      const sourceOwnershipVersion = current.ownership.version;
      const destinationOwnershipId = deterministicUuid(
        `${command.tradeId}:ownership-tenure:${sourceOwnershipId}:destination`
      );
      deleteExecutionRosterDisplayOrderStatement.run({
        leagueId: command.leagueId,
        sourceOwnershipId,
      });
      requireExecutionChange(
        deleteExecutionOwnershipStatement.run({
          leagueId: command.leagueId,
          sourceTeamId: asset.source_team_id,
          sourceOwnershipId,
          sourceOwnershipVersion,
        })
      );
      ownershipTenures.set(asset.id, Object.freeze({
        sourceOwnershipId,
        sourceOwnershipVersion,
        destinationOwnershipId,
        destinationOwnershipVersion: 1,
        ownershipKind:
          asset.asset_type === "contract" ? "Rostered" : "Prospect Right",
        rosterCategory:
          asset.asset_type === "contract"
            ? asset.plannedRosterCategory
            : "Prospect",
        positionGroup: current.ownership.positionGroup,
        plannedRosterSlotNumber:
          asset.asset_type === "contract"
            ? asset.plannedRosterSlotNumber
            : null,
      }));
    }
    for (const asset of preview.assets) {
      const tenure = ownershipTenures.get(asset.id);
      if (!tenure) continue;
      insertExecutionOwnershipStatement.run({
        ...command,
        ...tenure,
        playerId: asset.currentSnapshot.player.id,
        destinationTeamId: asset.destination_team_id,
      });
    }

    function insertOwnershipTenureEvents({ asset, current, base, tenure }) {
      insertExecutionOwnershipEventStatement.run({
        ...base,
        historyId: deterministicUuid(
          `${command.tradeId}:ownership:${tenure.sourceOwnershipId}:out`
        ),
        playerId: current.player.id,
        eventTeamId: asset.source_team_id,
        eventOwnershipId: tenure.sourceOwnershipId,
        ownershipEventType: "trade_transfer_out",
        beforeMetadataJson: JSON.stringify({
          schemaVersion: 2,
          exists: true,
          ownership: {
            id: tenure.sourceOwnershipId,
            leagueId: command.leagueId,
            seasonId: command.seasonId,
            playerId: current.player.id,
            teamId: asset.source_team_id,
            ownershipKind: tenure.ownershipKind,
            rosterCategory: current.ownership.rosterCategory,
            positionGroup: tenure.positionGroup,
            slotNumber: current.ownership.slotNumber ?? null,
            version: tenure.sourceOwnershipVersion,
          },
        }),
        afterMetadataJson: JSON.stringify({
          schemaVersion: 2,
          exists: false,
          destinationOwnershipId: tenure.destinationOwnershipId,
        }),
      });
      insertExecutionOwnershipEventStatement.run({
        ...base,
        historyId: deterministicUuid(
          `${command.tradeId}:ownership:${tenure.destinationOwnershipId}:in`
        ),
        playerId: current.player.id,
        eventTeamId: asset.destination_team_id,
        eventOwnershipId: tenure.destinationOwnershipId,
        ownershipEventType: "trade_transfer_in",
        beforeMetadataJson: JSON.stringify({
          schemaVersion: 2,
          exists: false,
          sourceOwnershipId: tenure.sourceOwnershipId,
        }),
        afterMetadataJson: JSON.stringify({
          schemaVersion: 2,
          exists: true,
          ownership: {
            id: tenure.destinationOwnershipId,
            leagueId: command.leagueId,
            seasonId: command.seasonId,
            playerId: current.player.id,
            teamId: asset.destination_team_id,
            ownershipKind: tenure.ownershipKind,
            rosterCategory: tenure.rosterCategory,
            positionGroup: tenure.positionGroup,
            slotNumber: tenure.plannedRosterSlotNumber,
            version: tenure.destinationOwnershipVersion,
          },
        }),
      });
    }

    const transfers = [];
    for (const asset of preview.assets) {
      const current = asset.currentSnapshot;
      const base = {
        ...command,
        sourceTeamId: asset.source_team_id,
        destinationTeamId: asset.destination_team_id,
      };
      switch (asset.asset_type) {
        case "contract": {
          const tenure = ownershipTenures.get(asset.id);
          requireExecutionChange(
            updateExecutionContractStatement.run({
              ...base,
              contractId: current.contract.id,
              contractVersion: current.contract.version,
            })
          );
          insertOwnershipTenureEvents({ asset, current, base, tenure });
          insertExecutionContractEventStatement.run({
            ...base,
            historyId: deterministicUuid(
              `${command.tradeId}:contract:${current.contract.id}`
            ),
            contractId: current.contract.id,
            playerId: current.player.id,
            metadataJson: JSON.stringify({
              schemaVersion: 1,
              fromTeamId: asset.source_team_id,
              toTeamId: asset.destination_team_id,
              termsUnchanged: true,
            }),
          });
          break;
        }
        case "prospect_right": {
          const tenure = ownershipTenures.get(asset.id);
          insertOwnershipTenureEvents({ asset, current, base, tenure });
          if (current.fantasyElc !== null) {
            requireExecutionChange(
              updateExecutionContractStatement.run({
                ...base,
                contractId: current.fantasyElc.contractId,
                contractVersion: current.fantasyElc.version,
              })
            );
            insertExecutionContractEventStatement.run({
              ...base,
              historyId: deterministicUuid(
                `${command.tradeId}:contract:${current.fantasyElc.contractId}`
              ),
              contractId: current.fantasyElc.contractId,
              playerId: current.player.id,
              metadataJson: JSON.stringify({
                schemaVersion: 1,
                fromTeamId: asset.source_team_id,
                toTeamId: asset.destination_team_id,
                termsUnchanged: true,
                prospectStatusPreserved: true,
              }),
            });
          }
          break;
        }
        case "draft_pick":
          requireExecutionChange(
            updateExecutionDraftPickStatement.run({
              ...base,
              draftPickId: current.id,
              assetVersion: current.version,
            })
          );
          insertExecutionDraftPickEventStatement.run({
            ...base,
            historyId: deterministicUuid(
              `${command.tradeId}:draft-pick:${current.id}`
            ),
            draftPickId: current.id,
          });
          break;
        case "retention_obligation":
          requireExecutionChange(
            updateExecutionRetentionStatement.run({
              ...base,
              retentionObligationId: current.id,
              assetVersion: current.version,
            })
          );
          break;
        case "buyout_obligation":
          requireExecutionChange(
            updateExecutionBuyoutStatement.run({
              ...base,
              buyoutObligationId: current.id,
              assetVersion: current.version,
            })
          );
          break;
        case "dead_cap":
          deadCap.transfer({ leagueId: command.leagueId, tradeId: command.tradeId, assetId: asset.id,
            sourceTeamId: asset.source_team_id, destinationTeamId: asset.destination_team_id,
            snapshot: current, nowMs: command.occurredAtMs });
          break;
        case "requested_retention": {
          const retentionObligationId = asset.id;
          insertExecutionRetentionStatement.run({
            ...base,
            retentionObligationId,
            contractId: current.contractId,
            playerId: current.playerId,
            retainedAavCents: current.retainedAavCents,
          });
          const years = listContractYearsStatement.all({
            leagueId: command.leagueId,
            contractId: current.contractId,
          });
          for (const year of years.filter((row) =>
            ["current", "future"].includes(row.status)
          )) {
            insertExecutionRetentionYearStatement.run({
              ...base,
              retentionObligationId,
              retentionYearId: deterministicUuid(
                `${command.tradeId}:retention-year:${asset.id}:${year.season_id}`
              ),
              retentionSeasonId: year.season_id,
              retainedAavCents: current.retainedAavCents,
              retentionYearStatus: year.status,
            });
          }
          break;
        }
        case "future_consideration":
          if (asset.future_consideration_description !== null) {
            insertExecutionFutureConsiderationStatement.run({
              ...base,
              futureConsiderationId: asset.id,
              futureConsiderationDescription:
                asset.future_consideration_description,
            });
          } else {
            requireExecutionChange(
              (current.owingTeamId === asset.destination_team_id
                ? resolveExecutionFutureConsiderationStatement
                : updateExecutionFutureConsiderationStatement
              ).run({
                ...base,
                futureConsiderationId: current.id,
                assetVersion: current.version,
              })
            );
          }
          break;
        default:
          throw new TradeExecutionPolicyError(
            TRADE_EXECUTION_CODES.stateInvalid
          );
      }
      transfers.push(
        Object.freeze({
          assetId: asset.id,
          assetType:
            asset.asset_type === "future_consideration" &&
            asset.future_consideration_description !== null
              ? "future_consideration_instruction"
              : asset.asset_type,
          sourceTeamId: asset.source_team_id,
          destinationTeamId: asset.destination_team_id,
          plannedRosterSlotNumber: asset.plannedRosterSlotNumber,
          ...(asset.asset_type === "contract" && asset.plannedRosterCategory !== asset.currentSnapshot.ownership.rosterCategory
            ? { plannedRosterCategory: asset.plannedRosterCategory }
            : {}),
        })
      );
    }

    const ownershipTransfers = preview.assets
      .filter((asset) => ownershipTenures.has(asset.id))
      .map((asset) => {
        const tenure = ownershipTenures.get(asset.id);
        return Object.freeze({
          sourceTeamId: asset.source_team_id,
          destinationTeamId: asset.destination_team_id,
          sourceOwnershipId: tenure.sourceOwnershipId,
          sourceOwnershipVersion: tenure.sourceOwnershipVersion,
          destinationOwnershipId: tenure.destinationOwnershipId,
          destinationOwnershipVersion: tenure.destinationOwnershipVersion,
        });
      })
      .sort((left, right) =>
        left.sourceOwnershipId.localeCompare(right.sourceOwnershipId) ||
        left.destinationOwnershipId.localeCompare(right.destinationOwnershipId)
      );

    const automaticallyCancelledTradeIds = [];
    for (const conflict of listConflictingTradesStatement.all(command)) {
      const automaticEventId = deterministicUuid(
        `${command.tradeId}:auto-cancel:${conflict.trade_id}`
      );
      const cancelled = cancellationWriter.cancelPending({
        eventId: automaticEventId,
        leagueId: command.leagueId,
        seasonId: conflict.season_id,
        tradeId: conflict.trade_id,
        expectedVersion: conflict.version,
        fromStatus: conflict.trade_status,
        reasonCode: "asset_transferred",
        sourceMetadata: {
          acceptedTradeId: command.tradeId,
        },
        occurredAtMs: command.occurredAtMs,
      });
      if (!cancelled) continue;
      automaticallyCancelledTradeIds.push(conflict.trade_id);
    }

    const eventMetadataJson = JSON.stringify({
      schemaVersion: 1,
      action,
      actorAuthority: command.actorAuthority,
      fromStatus:
        action === "approve" ? "awaiting_commissioner_approval" : "proposed",
      toStatus: "completed",
      generallyIllegal: preview.generallyIllegal,
      teams: preview.teams,
      transfers,
      ownershipTransfers,
      automaticallyCancelledTradeIds,
    });
    insertLifecycleEventStatement.run({
      ...command,
      eventType: "proposal_accepted",
      eventMetadataJson,
    });
    insertTradePublication({
      eventId: command.eventId,
      leagueId: command.leagueId,
      seasonId: command.seasonId,
      tradeId: command.tradeId,
      actorUserId: command.actorUserId,
      actorAuthority: command.actorAuthority,
      teamId: null,
      eventType: "trade_completed",
      displaySummary: "Trade completed.",
      reason: null,
      metadata: {
        schemaVersion: 1,
        proposalId: command.tradeId,
        transactionId: command.tradeId,
        proposingTeamId: command.proposingTeamId,
        receivingTeamId: command.receivingTeamId,
        actorAuthority: command.actorAuthority,
        commissionerCompletionReference:
          ["commissioner", "platform_administrator"].includes(
            command.actorAuthority
          )
            ? command.eventId
            : null,
        generallyIllegal: preview.generallyIllegal,
        teams: preview.teams,
        assets: preview.assets.map((asset) => ({
          id: asset.id,
          assetType:
            asset.asset_type === "future_consideration" &&
            asset.future_consideration_description !== null
              ? "future_consideration_instruction"
              : asset.asset_type,
          sourceTeamId: asset.source_team_id,
          destinationTeamId: asset.destination_team_id,
          proposalSnapshot: publicTradeAssetSnapshot(asset.proposalSnapshot),
          executionSnapshot: publicTradeAssetSnapshot(asset.currentSnapshot),
          plannedRosterSlotNumber: asset.plannedRosterSlotNumber,
        })),
        automaticallyCancelledTradeIds,
      },
      occurredAtMs: command.occurredAtMs,
      tradeVersion: command.expectedVersion + 1,
    });
    candidateCardSummerSynchronizer.synchronize({
      leagueId: command.leagueId,
      affectedTeamIds: [
        ...new Set([
          ...participants.ids(command),
        ]),
      ].sort(),
      affectedPlayerIds: [
        ...new Set(
          preview.assets
            .filter((asset) =>
              ["contract", "prospect_right"].includes(asset.asset_type)
            )
            .map((asset) => asset.currentSnapshot.player.id)
        ),
      ].sort(),
      sourceOperationId: command.eventId,
      sourceKind: "trade_execution",
      nowMs: command.occurredAtMs,
    });
    if (
      completeIdempotencyStatement.run({
        ...command,
        createdAtMs: command.occurredAtMs,
      }).changes !== 1
    ) {
      throw repositoryError(
        REPOSITORY_ERROR_CODES.versionConflict,
        "The trade-acceptance idempotency result changed concurrently."
      );
    }
    return executionAggregate({ command, replayed: false });
  });

  return Object.freeze({
    findRespondingTeamId(input) { return participants.actorTeam(input); },
    acknowledge(input) { return participants.acknowledge(input); },
    createCounterProposal(rawCommand, originalTradeId) {
      try {
        return createTransaction.immediate(rawCommand, stableId(originalTradeId));
      } catch (error) {
        if (error instanceof TradeAssetPolicyError ||
            error instanceof TradeProposalFoundationPolicyError ||
            error instanceof TradeLifecyclePolicyError) throw error;
        throw mapRepositoryError(error, { operation: "createCounterProposal", tableName: "trades" });
      }
    },
    createProposal(rawCommand) {
      try {
        return createTransaction.immediate(rawCommand);
      } catch (error) {
        if (
          error instanceof TradeAssetPolicyError ||
          error instanceof TradeProposalFoundationPolicyError
        ) {
          throw error;
        }
        throw mapRepositoryError(error, {
          operation: "createTradeProposal",
          tableName: "trades",
        });
      }
    },
    editProposal(rawCommand, expectedVersion) {
      try { return editTransaction.immediate(rawCommand, expectedVersion); }
      catch (error) {
        if (error instanceof TradeAssetPolicyError || error instanceof TradeProposalFoundationPolicyError ||
            error instanceof TradeLifecyclePolicyError) throw error;
        throw mapRepositoryError(error, { operation: "editTradeProposal", tableName: "trades" });
      }
    },
    executeAcceptance(rawCommand, { clientVersionProvided = false } = {}) {
      try {
        return executionTransaction.immediate({
          action: "accept",
          command: rawCommand,
          clientVersionProvided,
        });
      } catch (error) {
        if (
          error instanceof TradeAssetPolicyError ||
          error instanceof TradeExecutionPolicyError ||
          error instanceof TradeLifecyclePolicyError
        ) {
          throw error;
        }
        throw mapRepositoryError(error, {
          operation: "executeTradeAcceptance",
          tableName: "trades",
        });
      }
    },
    executeApproval(rawCommand) {
      try {
        return executionTransaction.immediate({
          action: "approve",
          command: rawCommand,
        });
      } catch (error) {
        if (
          error instanceof TradeAssetPolicyError ||
          error instanceof TradeExecutionPolicyError ||
          error instanceof TradeLifecyclePolicyError
        ) {
          throw error;
        }
        throw mapRepositoryError(error, {
          operation: "executeTradeApproval",
          tableName: "trades",
        });
      }
    },
    findLifecycleParticipants({ leagueId, tradeId } = {}) {
      try {
        return freezeRow(
          unique(
            findLifecycleParticipantsStatement,
            {
              leagueId: stableId(leagueId),
              tradeId: stableId(tradeId),
            },
            "A trade lifecycle participant row was not unique."
          )
        );
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "findTradeLifecycleParticipants",
          tableName: "trades",
        });
      }
    },
    loadFoundationState({
      leagueId,
      proposingTeamId,
      receivingTeamId,
      actorUserId,
      actorMembershipId,
    } = {}) {
      try {
        return freezeRow(
          loadFoundationState({
            leagueId: stableId(leagueId),
            proposingTeamId: stableId(proposingTeamId),
            receivingTeamId: stableId(receivingTeamId),
            actorUserId: stableId(actorUserId),
            actorMembershipId: stableId(actorMembershipId),
          })
        );
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "loadTradeProposalFoundationState",
          tableName: "trades",
        });
      }
    },
    previewProposal(rawCommand) {
      return draftPreview.deferred(rawCommand);
    },
    previewAcceptance(rawCommand) {
      try {
        return acceptancePreview(rawCommand);
      } catch (error) {
        if (
          error instanceof TradeAssetPolicyError ||
          error instanceof TradeLifecyclePolicyError
        ) {
          throw error;
        }
        throw mapRepositoryError(error, {
          operation: "previewTradeAcceptance",
          tableName: "trades",
        });
      }
    },
    transitionLifecycle(rawCommand) {
      try {
        return lifecycleTransaction.immediate(rawCommand);
      } catch (error) {
        if (error instanceof TradeLifecyclePolicyError) throw error;
        throw mapRepositoryError(error, {
          operation: "transitionTradeLifecycle",
          tableName: "trades",
        });
      }
    },
    listVisible({ leagueId, viewerUserId, viewerMembershipId } = {}) {
      try {
        return Object.freeze(
          listVisibleStatement
            .all({
              leagueId: stableId(leagueId),
              viewerUserId: stableId(viewerUserId),
              viewerMembershipId: stableId(viewerMembershipId),
            })
            .map(row => tradeVisibility.project({ ...projectTradeProposalRow(row), ...senderEditProjection({ leagueId: row.league_id, tradeId: row.trade_id }), ...participants.projection({ leagueId: row.league_id, tradeId: row.trade_id }) }, { viewerUserId, viewerMembershipId }))
        );
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "listVisibleTradeProposals",
          tableName: "trades",
        });
      }
    },
    readDetail({ leagueId, tradeId, viewerUserId, viewerMembershipId } = {}) {
      try {
        const input = {
          leagueId: stableId(leagueId),
          tradeId: stableId(tradeId),
        };
        const row = unique(
          findVisibleDetailStatement,
          input,
          "A visible trade detail row was not unique."
        );
        if (!row) return null;
        const summary = tradeVisibility.project({ ...projectTradeProposalRow(row), ...senderEditProjection(input), ...participants.projection(input) }, { viewerUserId, viewerMembershipId });
        if (!summary.detailsVisible) return Object.freeze({ ...summary, assets: Object.freeze([]), history: Object.freeze([]) });
        return Object.freeze({
          ...summary,
          assets: Object.freeze(
            listTradeAssetsStatement.all(input).map((asset) =>
              Object.freeze({
                id: asset.id,
                direction: asset.direction,
                sourceTeamId: asset.source_team_id,
                destinationTeamId: asset.destination_team_id,
                type:
                  asset.asset_type === "future_consideration" &&
                  asset.future_consideration_description !== null
                    ? "future_consideration_instruction"
                    : asset.asset_type,
                sequence: asset.sequence,
                snapshot: Object.freeze(
                  publicTradeAssetSnapshot(JSON.parse(asset.proposal_snapshot_json))
                ),
              })
            )
          ),
          history: Object.freeze(
            listTradeEventsStatement.all(input).map((event) =>
              Object.freeze({
                id: event.id,
                actorUserId: event.actor_user_id,
                type: event.event_type,
                reason: event.reason,
                metadata:
                  event.metadata_json === null
                    ? null
                    : event.event_type === "proposal_created" ? publicCreationMetadata(JSON.parse(event.metadata_json))
                    : event.event_type === "proposal_edited" ? publicEditMetadata(JSON.parse(event.metadata_json))
                      : Object.freeze(JSON.parse(event.metadata_json)),
                occurredAtMs: event.occurred_at_ms,
              })
            )
          ),
        });
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "readVisibleTradeProposal",
          tableName: "trades",
        });
      }
    },
  });
}

module.exports = {
  createSqliteTradeProposalRepository,
};
