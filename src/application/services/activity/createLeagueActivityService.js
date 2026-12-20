const {
  encodeCursor,
  validateActivityPageInput,
} = require("../../../domain/activity/activityPolicy");

function assertMethod(value, method, description) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`league activity requires ${description}`);
  }
}

function parseMetadata(value) {
  if (value === null) return null;
  const parsed = JSON.parse(value);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("league activity requires object metadata");
  }
  return Object.freeze(parsed);
}

function projectRow(row) {
  const metadata = parseMetadata(row.metadata_json);
  let summary = row.display_summary;
  const auctionAward = row.event_type === "auction_signing_completed" ||
    (row.event_type === "free_agent_draft_player_awarded" &&
      row.related_type === "auction_resolution");
  if (auctionAward && row.player_full_name && row.team_name) {
    const winner = metadata?.winner;
    const aav = winner?.finalAavCents ?? metadata?.finalAavCents;
    const total = winner?.finalTotalValueCents ?? metadata?.finalTotalValueCents;
    const term = winner?.finalTermYears ?? metadata?.finalTermYears ??
      metadata?.contractTermYears ??
      (Number.isSafeInteger(total) && Number.isSafeInteger(aav) && aav > 0
        ? total / aav : null);
    const terms = Number.isSafeInteger(aav) && aav > 0 &&
      Number.isSafeInteger(term) && term >= 1 && term <= 3
      ? ` at $${(aav / 100).toFixed(2)} x ${term} ${term === 1 ? "year" : "years"}`
      : "";
    summary = `${row.player_full_name} was signed by ${row.team_name} in auction${terms}.`;
  }
  return Object.freeze({
    id: row.id,
    leagueId: row.league_id,
    seasonId: row.season_id,
    type: row.event_type,
    actor: Object.freeze({
      userId: row.actor_user_id,
      authority: row.actor_authority,
      displayName: row.actor_display_name,
    }),
    ...(row.tradeTeams ? { tradeTeams: Object.freeze(row.tradeTeams) } : {}),
    teamId: row.team_id,
    playerId: row.player_id,
    team: row.team_id
      ? Object.freeze({ id: row.team_id, name: row.team_name })
      : null,
    player: row.player_id
      ? Object.freeze({ id: row.player_id, name: row.player_full_name })
      : null,
    related: row.related_type
      ? Object.freeze({ type: row.related_type, id: row.related_id })
      : null,
    summary: ["contract_bought_out", "player_released_by_buyout"].includes(row.event_type) &&
      row.player_full_name && row.team_name
      ? `${row.team_name} bought out ${row.player_full_name}'s contract.`
      : summary,
    reason: row.reason,
    metadata,
    occurredAtMs: row.occurred_at_ms,
  });
}

function createLeagueActivityService({
  leagueAuthorization,
  repository,
} = {}) {
  assertMethod(
    leagueAuthorization,
    "requireActiveMembership",
    "league-member authorization"
  );
  assertMethod(repository, "listPage", "a league-activity repository");

  function list({ leagueId, query, authenticated } = {}) {
    const authority = leagueAuthorization.requireActiveMembership(
      authenticated,
      leagueId
    );
    const page = validateActivityPageInput(query || {});
    const result = repository.listPage({
      leagueId: authority.leagueId,
      limit: page.limit,
      cursor: page.cursor,
      category: page.category,
      teamId: page.teamId,
      viewerUserId: authority.actorUserId,
      viewerMembershipId: authority.membershipId,
    });
    const activity = Object.freeze(result.rows.map(projectRow));
    const last = result.rows.at(-1);
    return Object.freeze({
      code: "LEAGUE_ACTIVITY_FOUND",
      activity,
      page: Object.freeze({
        limit: page.limit,
        nextCursor:
          result.hasMore && last
            ? encodeCursor({ occurredAtMs: last.occurred_at_ms, id: last.id })
            : null,
      }),
    });
  }

  return Object.freeze({ list });
}

module.exports = { createLeagueActivityService };
