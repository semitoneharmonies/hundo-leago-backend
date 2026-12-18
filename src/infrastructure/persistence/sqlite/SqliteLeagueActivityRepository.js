const { createSqliteTradeVisibility } = require('./SqliteTradeVisibility');
const {
  REPOSITORY_ERROR_CODES,
  mapRepositoryError,
  repositoryError,
} = require("./SqliteRepositoryError");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function stableId(value) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      "A canonical activity identifier is required."
    );
  }
  return value;
}

function safeLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      "An activity page size from one through 100 is required."
    );
  }
  return value;
}

function safeCategory(value) {
  if (
    ![
      "all",
      "auction",
      "buyout",
      "commissioner",
      "competition",
      "other",
      "team",
      "trade",
    ].includes(value)
  ) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      "A valid activity category is required."
    );
  }
  return value;
}

function createSqliteLeagueActivityRepository({ database } = {}) {
  const tradeVisibility = createSqliteTradeVisibility(database);
  let listFirstStatement;
  let listAfterStatement;
  try {
    const columns = `
      activity.id, activity.league_id, activity.season_id,
      activity.event_type, activity.actor_user_id,
      activity.actor_authority, activity.team_id, activity.player_id,
      activity.related_type, activity.related_id,
      activity.display_summary, activity.reason, activity.metadata_json,
      activity.occurred_at_ms,
      actor.display_name AS actor_display_name,
      team.name AS team_name,
      player.full_name AS player_full_name
    `;
    const category = `CASE
      WHEN lower(activity.event_type) LIKE '%trade%' THEN 'trade'
      WHEN lower(activity.event_type) LIKE '%auction%'
        OR (activity.event_type = 'free_agent_draft_player_awarded'
          AND activity.related_type = 'auction_resolution') THEN 'auction'
      WHEN lower(activity.event_type) LIKE '%buyout%'
        OR lower(activity.event_type) = 'contract_bought_out' THEN 'buyout'
      WHEN lower(activity.event_type) LIKE '%commissioner%'
        OR lower(activity.event_type) LIKE '%correction%' THEN 'commissioner'
      WHEN lower(activity.event_type) LIKE '%team%'
        OR lower(activity.event_type) LIKE '%roster%'
        OR lower(activity.event_type) LIKE '%ownership%' THEN 'team'
      WHEN lower(activity.event_type) LIKE '%matchup%'
        OR lower(activity.event_type) LIKE '%standings%'
        OR lower(activity.event_type) LIKE '%draft%'
        OR substr(lower(activity.event_type), 1, 4) IN ('fad_', 'fad.')
        THEN 'competition'
      ELSE 'other'
    END`;
    // Resolve participation before the cursor limit. Do not infer a team
    // from today's manager, a summary, or a private proposal's original terms.
    const thirdTeam = database.pragma("user_version", { simple: true }) >= 64
      ? `OR EXISTS (
          SELECT 1 FROM trade_participants AS participant
          WHERE participant.league_id = trade.league_id
            AND participant.trade_id = trade.id AND participant.team_id = @teamId
        )`
      : "";
    const tradeInvolvement = `SELECT
        @teamId IN (trade.proposing_team_id, trade.receiving_team_id) ${thirdTeam}
      FROM trades AS trade
      WHERE trade.league_id = activity.league_id AND trade.id = activity.related_id`;
    // Imported public completions may have only the activity snapshot.
    const historicalTrade = `activity.event_type IN (
        'trade_completed', 'trade_reversed', 'trade_correction_required'
      ) AND (
        activity.team_id = @teamId
        OR json_extract(activity.metadata_json, '$.proposingTeamId') = @teamId
        OR json_extract(activity.metadata_json, '$.receivingTeamId') = @teamId
        OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.participantTeamIds')
          WHERE value = @teamId)
        OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.participants')
          WHERE type = 'object' AND value ->> 'teamId' = @teamId)
        OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.teams')
          WHERE type = 'object' AND (value ->> 'teamId' = @teamId OR value ->> 'id' = @teamId))
        OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.assets')
          WHERE type = 'object' AND (value ->> 'sourceTeamId' = @teamId OR value ->> 'destinationTeamId' = @teamId))
      )`;
    const teamFilter = `@teamId IS NULL OR (
      EXISTS (SELECT 1 FROM teams WHERE league_id = @leagueId AND id = @teamId)
      AND CASE
        WHEN activity.related_type = 'trade' THEN COALESCE(
          (${tradeInvolvement}), ${historicalTrade}
        )
        WHEN activity.team_id = @teamId THEN 1
        WHEN activity.related_type IS NULL AND (${historicalTrade}) THEN 1
        WHEN activity.event_type IN ('commissioner_roster_corrected', 'commissioner_contract_corrected')
          THEN json_extract(activity.metadata_json, '$.before.teamId') = @teamId
            OR json_extract(activity.metadata_json, '$.after.teamId') = @teamId
        WHEN activity.event_type IN ('auction_signing_completed', 'free_agent_draft_player_awarded')
          THEN json_extract(activity.metadata_json, '$.teamId') = @teamId
            OR json_extract(activity.metadata_json, '$.winner.teamId') = @teamId
            OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.rankedBids')
              WHERE type = 'object' AND value ->> 'teamId' = @teamId)
            OR EXISTS (SELECT 1 FROM json_each(activity.metadata_json, '$.bidHistory')
              WHERE type = 'object' AND value ->> 'teamId' = @teamId)
        ELSE 0
      END
    )`;
    listFirstStatement = database.prepare(`
      SELECT ${columns}
      FROM league_activity AS activity
      LEFT JOIN users AS actor
        ON actor.id = activity.actor_user_id
      LEFT JOIN teams AS team
        ON team.league_id = activity.league_id
       AND team.id = activity.team_id
      LEFT JOIN players AS player
        ON player.id = activity.player_id
      WHERE activity.league_id = @leagueId
        AND activity.event_type NOT IN ('roster_moved', 'fad_allocation_player_acquired')
        AND (activity.event_type <> 'free_agent_draft_player_awarded'
          OR activity.related_type = 'auction_resolution')
        AND (@category = 'all' OR (${category}) = @category)
        AND (${teamFilter})
      ORDER BY activity.occurred_at_ms DESC, activity.id DESC
      LIMIT @fetchLimit
    `);
    listAfterStatement = database.prepare(`
      SELECT ${columns}
      FROM league_activity AS activity
      LEFT JOIN users AS actor
        ON actor.id = activity.actor_user_id
      LEFT JOIN teams AS team
        ON team.league_id = activity.league_id
       AND team.id = activity.team_id
      LEFT JOIN players AS player
        ON player.id = activity.player_id
      WHERE activity.league_id = @leagueId
        AND activity.event_type NOT IN ('roster_moved', 'fad_allocation_player_acquired')
        AND (activity.event_type <> 'free_agent_draft_player_awarded'
          OR activity.related_type = 'auction_resolution')
        AND (@category = 'all' OR (${category}) = @category)
        AND (${teamFilter})
        AND (
          activity.occurred_at_ms < @cursorOccurredAtMs
          OR (
            activity.occurred_at_ms = @cursorOccurredAtMs
            AND activity.id < @cursorId
          )
        )
      ORDER BY activity.occurred_at_ms DESC, activity.id DESC
      LIMIT @fetchLimit
    `);
  } catch (error) {
    throw mapRepositoryError(error, {
      operation: "prepareLeagueActivityRepository",
      tableName: "league_activity",
    });
  }

  return Object.freeze({
    listPage({ leagueId, limit, cursor, teamId = null, category = "all", viewerUserId, viewerMembershipId } = {}) {
      const parameters = {
        leagueId: stableId(leagueId),
        fetchLimit: safeLimit(limit) + 1,
        category: safeCategory(category),
        teamId: teamId === null ? null : stableId(teamId),
        ...(cursor
          ? {
              cursorOccurredAtMs: cursor.occurredAtMs,
              cursorId: stableId(cursor.id),
            }
          : {}),
      };
      if (
        cursor &&
        (!Number.isSafeInteger(cursor.occurredAtMs) ||
          cursor.occurredAtMs < 0)
      ) {
        throw repositoryError(
          REPOSITORY_ERROR_CODES.argumentInvalid,
          "A canonical activity cursor is required."
        );
      }
      try {
        const rows = (cursor ? listAfterStatement : listFirstStatement).all(
          parameters
        );
        return Object.freeze({
          hasMore: rows.length > limit,
          rows: Object.freeze(
            rows.slice(0, limit).map((row) => Object.freeze(tradeVisibility.projectActivity(row, { viewerUserId, viewerMembershipId })))
          ),
        });
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "listLeagueActivity",
          tableName: "league_activity",
        });
      }
    },
  });
}

module.exports = { createSqliteLeagueActivityRepository };
