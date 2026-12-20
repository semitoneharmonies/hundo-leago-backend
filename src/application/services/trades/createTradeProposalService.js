const {
  boundedIdempotencyKey,
  publicTradeAssetSnapshot,
  createTradeAssetCommands,
  validateTradeProposalCreationInput,
} = require("../../../domain/trades/tradeAssetPolicy");
const {
  assertTradeProposalFoundationState,
  deriveTradeProposalTiming,
  requireCurrentTradeSeasonId,
  validateTradeProposalFoundationCommand,
} = require("../../../domain/trades/tradeProposalPolicy");

const IDEMPOTENCY_LIFETIME_MS = 24 * 60 * 60 * 1000;
const { validateTradeAcceptancePreviewInput } = require("../../../domain/trades/tradeLifecyclePolicy");
const { TradeExecutionPolicyError, TRADE_EXECUTION_CODES } = require("../../../domain/trades/tradeExecutionPolicy");

function assertMethod(value, method, description) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`trade proposal creation requires ${description}`);
  }
}

function safeNow(clock) {
  const value = clock.nowMs();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("trade proposal creation requires a safe clock");
  }
  return value;
}

function projectResult(result) {
  return Object.freeze({
    code: result.replayed
      ? "TRADE_PROPOSAL_REPLAYED"
      : "TRADE_PROPOSAL_CREATED",
    replayed: result.replayed,
    proposal: Object.freeze({
      id: result.trade.id,
      leagueId: result.trade.league_id,
      seasonId: result.trade.season_id,
      proposingTeamId: result.trade.proposing_team_id,
      receivingTeamId: result.trade.receiving_team_id,
      ...(result.note ? { note: result.note } : {}),
      ...(result.participants ? { participants: result.participants } : {}),
      creatingActor: Object.freeze({
        userId: result.trade.proposing_user_id,
        membershipId: result.trade.creating_membership_id,
        authority: result.trade.creating_authority,
      }),
      status: "Pending",
      createdAtMs: result.trade.created_at_ms,
      expiresAtMs: result.trade.expires_at_ms,
      effectiveDeadlineAtMs: result.trade.effective_deadline_at_ms,
      version: result.trade.version,
      ...(result.senderEdit ? { senderEdit: result.senderEdit } : {}),
      assets: Object.freeze(
        result.assets.map((asset) =>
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
            snapshot: publicTradeAssetSnapshot(asset.proposal_snapshot),
          })
        )
      ),
    }),
    event: Object.freeze({
      id: result.event.id,
      type: result.event.event_type,
      occurredAtMs: result.event.occurred_at_ms,
      metadata: result.event.metadata,
    }),
  });
}

function createTradeProposalService({
  teamAuthorization,
  repository,
  clock,
  secureRandom,
} = {}) {
  assertMethod(teamAuthorization, "requireManager", "team-manager authorization");
  for (const method of ["loadFoundationState", "createProposal"]) {
    assertMethod(repository, method, "an atomic trade proposal repository");
  }
  assertMethod(clock, "nowMs", "a clock");
  assertMethod(secureRandom, "id", "secure identifiers");

  function buildCommand({ leagueId, input, idempotencyKey, authenticated } = {}) {
    const body = validateTradeProposalCreationInput(input);
    const canonicalIdempotencyKey = boundedIdempotencyKey(idempotencyKey);
    const authority = teamAuthorization.requireManager(
      authenticated,
      leagueId,
      body.proposingTeamId
    );
    const context = repository.loadFoundationState({
      leagueId: authority.leagueId,
      proposingTeamId: body.proposingTeamId,
      receivingTeamId: body.receivingTeamId,
      actorUserId: authority.actorUserId,
      actorMembershipId: authority.membershipId,
    });
    const seasonId = requireCurrentTradeSeasonId(context);
    const createdAtMs = safeNow(clock);
    const tradeId = secureRandom.id();
    const foundation = validateTradeProposalFoundationCommand({
      proposalId: tradeId,
      leagueId: authority.leagueId,
      seasonId,
      proposingTeamId: body.proposingTeamId,
      receivingTeamId: body.receivingTeamId,
      actorUserId: authority.actorUserId,
      actorMembershipId: authority.membershipId,
      actorAuthority: authority.authority,
      createdAtMs,
    });
    assertTradeProposalFoundationState({ command: foundation, context });
    const timing = deriveTradeProposalTiming({
      createdAtMs,
      tradeDeadlineAtMs: context.trade_deadline_at_ms,
    });
    const assetIds = Array.from(
      { length: body.participants ? body.participants.reduce((sum, side) => sum + side.assets.length, 0) : body.proposingAssets.length + body.receivingAssets.length },
      () => secureRandom.id()
    );
    const assets = createTradeAssetCommands({
      input: body,
      assetIds,
      createdAtMs,
    });
    const command = {
      ...(Object.hasOwn(body, "note") ? { note: body.note } : {}),
      ...(body.participants ? { participantTeamIds: body.participants.map(side => side.teamId) } : {}),
      tradeId,
      eventId: secureRandom.id(),
      idempotencyRequestId: secureRandom.id(),
      leagueId: foundation.leagueId,
      seasonId: foundation.seasonId,
      proposingTeamId: foundation.proposingTeamId,
      receivingTeamId: foundation.receivingTeamId,
      actorUserId: foundation.actorUserId,
      actorMembershipId: foundation.actorMembershipId,
      actorAuthority: foundation.actorAuthority,
      createdAtMs,
      expiresAtMs: timing.expiresAtMs,
      effectiveDeadlineAtMs: timing.effectiveDeadlineAtMs,
      idempotencyKey: canonicalIdempotencyKey,
      idempotencyExpiresAtMs: createdAtMs + IDEMPOTENCY_LIFETIME_MS,
      assets,
    };
    return command;
  }

  function preview(request = {}) {
    const command = buildCommand({ ...request, idempotencyKey: "read-only-draft-preview" });
    return Object.freeze({
      code: "TRADE_PROPOSAL_PREVIEWED",
      leagueId: command.leagueId,
      ...repository.previewProposal(command),
    });
  }

  function create({ counterTradeId = null, ...request } = {}) {
    const command = buildCommand(request);
    const result = counterTradeId === null
      ? repository.createProposal(command)
      : repository.createCounterProposal(command, counterTradeId);
    const projected = projectResult(result);
    return counterTradeId === null ? projected : Object.freeze({
      ...projected,
      code: result.replayed ? "TRADE_COUNTER_PROPOSAL_REPLAYED" : "TRADE_COUNTER_PROPOSAL_CREATED",
      originalProposal: Object.freeze({ id: counterTradeId, status: "Rejected", storageStatus: "declined" }),
    });
  }

  function counter({ tradeId, ...request } = {}) {
    const { tradeId: counterTradeId } = validateTradeAcceptancePreviewInput({ tradeId });
    return create({ ...request, counterTradeId });
  }

  function edit({ tradeId, expectedVersion, ...request } = {}) {
    const { tradeId: proposalId } = validateTradeAcceptancePreviewInput({ tradeId });
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new TradeExecutionPolicyError(TRADE_EXECUTION_CODES.versionConflict);
    }
    const command = buildCommand(request);
    const result = repository.editProposal({ ...command, tradeId: proposalId }, expectedVersion);
    return Object.freeze({ ...projectResult(result), code: result.replayed ? "TRADE_PROPOSAL_REPLAYED" : "TRADE_PROPOSAL_EDITED" });
  }

  return Object.freeze({ create, counter, preview, edit });
}

module.exports = {
  IDEMPOTENCY_LIFETIME_MS,
  createTradeProposalService,
};
