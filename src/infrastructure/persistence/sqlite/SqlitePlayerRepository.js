const {createLeagueScoringRuleReader} = require('./leagueScoringRules');
const {calculateExpandedScore, defaultScoringWeights} = require('../../../domain/statistics/expandedScoringPolicy');
const { createInjuryReader } = require('./SqlitePlayerInjuryRepository');
const { injuryProjection } = require('../../../domain/players/injuryStatusPolicy');
const { createPlayerStatisticsPeriodReader } = require('./readPlayerStatisticsPeriod');
const {
  CANONICAL_UUID_PATTERN,
  assertStablePlayerId,
  createGlobalPlayerRecord,
  createPlayerExternalIdRecord,
  validateExternalIdentifierLookup,
} = require("../../../domain/players/playerIdentityPolicy");
const {
  REPOSITORY_ERROR_CODES,
  mapRepositoryError,
  repositoryError,
} = require("./SqliteRepositoryError");
const {
  createSqliteRecordRepository,
  isPlainObject,
} = require("./createSqliteRecordRepository");
const {
  getRepositoryDefinition,
} = require("./repositoryCatalog");

const PLAYER_COLUMNS = Object.freeze([
  "id",
  "first_name",
  "last_name",
  "full_name",
  "birth_date",
  "status",
  "created_at_ms",
  "updated_at_ms",
  "version",
]);
const PLAYER_STATUSES = new Set(["active", "historical", "all"]);
const PLAYER_PAGE_SORTS = new Set(["name", "fantasyPoints"]);
// The NHL and SportsDataIO use different abbreviations for these same teams.
const NHL_TEAM_ALIASES = Object.freeze({
  LAK: "LA", LA: "LAK", MTL: "MON", MON: "MTL",
  NJD: "NJ", NJ: "NJD", NSH: "NAS", NAS: "NSH",
  SJS: "SJ", SJ: "SJS", TBL: "TB", TB: "TBL",
  VGK: "VEG", VEG: "VGK", WSH: "WAS", WAS: "WSH",
});
const DEFAULT_CONTRACT_FILTERS = Object.freeze({
  minimumAavCents: null,
  maximumAavCents: null,
  remainingYears: null,
  contractType: "all",
  statisticsPeriod: null,
});
// Resolve "mine" from the authenticated league membership, before either cursor sort.
const MY_TEAM_SQL = `(@ownershipFilter = 'free_or_mine' AND EXISTS (
  SELECT 1 FROM leagues l
  JOIN player_ownerships own ON own.league_id = l.id AND own.season_id = l.current_season_id
  JOIN team_manager_assignments a ON a.league_id = l.id AND a.team_id = own.team_id
  JOIN teams t ON t.league_id = l.id AND t.id = own.team_id AND t.status <> 'erased'
  WHERE l.id = @leagueId AND own.player_id = players.id AND a.membership_id = @managerMembershipId
    AND a.status = 'accepted' AND a.accepted_at_ms IS NOT NULL AND a.ended_at_ms IS NULL
)) OR `;
const CONTRACT_FILTER_SQL = `
  AND ((@ownershipFilter != 'signed' AND @minimumAavCents IS NULL
    AND @maximumAavCents IS NULL AND @remainingYears IS NULL
    AND @contractType = 'all') OR EXISTS (
    SELECT 1 FROM leagues AS contract_league
    JOIN player_ownerships AS signed_ownership
      ON signed_ownership.league_id = contract_league.id
      AND signed_ownership.season_id = contract_league.current_season_id
      AND signed_ownership.player_id = players.id
    JOIN contracts AS signed_contract
      ON signed_contract.league_id = contract_league.id
      AND signed_contract.player_id = players.id
      AND signed_contract.current_team_id = signed_ownership.team_id
      AND signed_contract.status = 'active'
    WHERE contract_league.id = @leagueId
      AND (@minimumAavCents IS NULL OR signed_contract.aav_cents >= @minimumAavCents)
      AND (@maximumAavCents IS NULL OR signed_contract.aav_cents <= @maximumAavCents)
      AND (@contractType = 'all' OR signed_contract.contract_type = @contractType)
      AND (@remainingYears IS NULL OR @remainingYears = (
        SELECT COUNT(*) FROM contract_years AS signed_year
        WHERE signed_year.league_id = signed_contract.league_id
          AND signed_year.contract_id = signed_contract.id
          AND signed_year.status IN ('current', 'future')
      ))
  ))
`;
const SPORTSDATAIO_PROVIDER = "sportsdataio-discovery-lab";
const RELEASE_QA_FIXTURE_PROVIDER = "release_qa_fixture";
const PLAYER_READ_COLUMNS = Object.freeze([
  "players.id",
  "players.first_name",
  "players.last_name",
  "players.full_name",
  "players.birth_date",
  "players.status",
  "players.created_at_ms",
  "players.updated_at_ms",
  "players.version",
  "lower(players.full_name) AS sort_name",
  "source.provider AS source_provider",
  "source.source_position",
  "source.normalized_position",
  "source.nhl_team_abbreviation",
  "source.active AS source_active",
  "source.source_version",
  "source.effective_at_ms AS source_effective_at_ms",
  "statistics.nhl_season_key AS statistics_nhl_season_key",
  "statistics_source.provider AS statistics_provider",
  "statistics.games_played AS statistics_games_played",
  "statistics.goals AS statistics_goals",
  "statistics.assists AS statistics_assists",
  "statistics.nhl_points AS statistics_nhl_points",
  "statistics.fantasy_points_hundredths AS statistics_fantasy_points_hundredths",
  "statistics.source_updated_at_ms AS statistics_source_updated_at_ms",
]);

function assertExactObject(value, expectedKeys, message) {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== expectedKeys.length ||
    Object.keys(value).some((key) => !expectedKeys.includes(key))
  ) {
    throw repositoryError(
      REPOSITORY_ERROR_CODES.argumentInvalid,
      message
    );
  }
}

function freezeRow(row) {
  return row ? Object.freeze({ ...row }) : null;
}

function freezeRows(rows) {
  return Object.freeze(rows.map((row) => freezeRow(row)));
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function createSqlitePlayerRepository({ database, currentNhlStatisticsSeason = null, expandedScoringEnabled = false, nowMs = Date.now } = {}) {
  if (currentNhlStatisticsSeason !== null && !/^\d{8}$/.test(currentNhlStatisticsSeason)) throw new TypeError("Current NHL statistics require an exact season key.");
  const readInjury = createInjuryReader(database);
  const withInjury = row => row ? { ...row, injury: injuryProjection(readInjury(row.id)) } : row;
  const readScoringRule = createLeagueScoringRuleReader(database, nowMs);
  const readPeriod = createPlayerStatisticsPeriodReader({ database, season: currentNhlStatisticsSeason,
    expanded: expandedScoringEnabled && currentNhlStatisticsSeason === '20262027' });
  const periodParameters = (leagueId, period) => period ? readPeriod({ leagueId, period }) : { json: null, metadata: null };
  const ruleParameters = leagueId => {
    const rule = readScoringRule(leagueId);
    return {scoringWeightsJson:rule ? JSON.stringify(rule.weights) : null, scoringRuleVersion:rule?.version || null,
      defaultScoringWeightsJson: JSON.stringify(defaultScoringWeights())};
  };
  database.function('hl_league_fantasy_points', {deterministic:true}, (stats, position, weights) =>
    ['F','D'].includes(position) ? calculateExpandedScore(JSON.parse(stats), position, {weights:JSON.parse(weights)}).fantasyPointsHundredths : null);
  const scoredRow = row => row && ({...row, ...(row.statistics_scoring_weights_json ? {statistics_scoring_weights:JSON.parse(row.statistics_scoring_weights_json)} : {})});
  const players = createSqliteRecordRepository({
    database,
    definition: getRepositoryDefinition("players"),
  });
  const externalIds = createSqliteRecordRepository({
    database,
    definition: getRepositoryDefinition("player_external_ids"),
  });

  let findByExternalIdentifierStatement;
  let createPlayerWithExternalId;
  let findDetailByIdStatement;
  let findPageCursorStatement;
  let listExternalIdsStatement;
  let listPageStatement;
  let listPageByFantasyPointsStatement;
  try {
    findByExternalIdentifierStatement = database.prepare(
      `SELECT ${PLAYER_COLUMNS.map((column) => `players.${column}`).join(", ")} ` +
        "FROM player_external_ids " +
        "JOIN players ON players.id = player_external_ids.player_id " +
        "WHERE player_external_ids.provider = @provider " +
        "AND player_external_ids.external_value = @externalValue LIMIT 2"
    );
    createPlayerWithExternalId = database.transaction(
      ({ player, externalId }) => {
        const createdPlayer = players.insert(player);
        const createdExternalId = externalIds.insert(externalId);
        return Object.freeze({
          player: freezeRow(createdPlayer),
          externalId: freezeRow(createdExternalId),
        });
      }
    );
    const currentSourceJoin =
      "LEFT JOIN player_source_state AS source ON source.id = (" +
      "SELECT candidate.id FROM player_source_state AS candidate " +
      "WHERE candidate.player_id = players.id " +
      "AND candidate.ended_at_ms IS NULL " +
      `ORDER BY (candidate.provider = '${SPORTSDATAIO_PROVIDER}') DESC, ` +
      "candidate.effective_at_ms DESC, candidate.provider ASC, candidate.id ASC " +
      "LIMIT 1)";
    const currentStatisticsJoin =
      "LEFT JOIN player_stat_totals AS statistics ON statistics.id = (" +
      "SELECT totals.id FROM player_stat_totals AS totals " +
      "JOIN stat_refreshes AS refresh ON refresh.id = totals.refresh_id " +
      "JOIN stat_sources AS statistics_source ON statistics_source.id = totals.stat_source_id " +
      "WHERE totals.player_id = players.id " +
      (currentNhlStatisticsSeason === null
        ? `AND statistics_source.provider IN ('${SPORTSDATAIO_PROVIDER}', '${RELEASE_QA_FIXTURE_PROVIDER}') `
        : `AND statistics_source.provider = 'nhl-completed-games' AND totals.nhl_season_key = '${currentNhlStatisticsSeason}' `) +
      "AND refresh.status = 'succeeded' " +
      `ORDER BY (statistics_source.provider = '${SPORTSDATAIO_PROVIDER}') DESC, ` +
      `((statistics_source.provider = '${RELEASE_QA_FIXTURE_PROVIDER}')) DESC, ` +
      "refresh.completed_at_ms DESC, totals.created_at_ms DESC, totals.id DESC " +
      "LIMIT 1) " +
      "LEFT JOIN stat_sources AS statistics_source ON statistics_source.id = statistics.stat_source_id";
    const expandedRequired = expandedScoringEnabled && currentNhlStatisticsSeason === '20262027';
    const expandedSchema = database.pragma("user_version", { simple: true }) >= 57;
    const expandedJoin = (expandedSchema ? " LEFT JOIN expanded_stat_totals AS expanded ON expanded.total_id = statistics.id " : "") +
      " LEFT JOIN period_statistics AS period_statistics ON period_statistics.player_id=players.id ";
    const periodFields = ['nhl_season_key', 'games_played', 'goals', 'assists', 'nhl_points', 'fantasy_points_hundredths', 'source_updated_at_ms'];
    const periodPrefix = `WITH period_statistics AS MATERIALIZED (SELECT key AS player_id, ${periodFields.map(field =>
      `json_extract(value,'$.${field}') AS ${field}`).join(', ')}, json_extract(value,'$.scoring_stats') AS stats_json
      FROM json_each(@periodStatisticsJson)) `;
    const selected = field => `(CASE WHEN @periodStatisticsJson IS NULL THEN statistics.${field} ELSE period_statistics.${field} END)`;
    const seasonFantasyPoints = expandedSchema
      ? "CASE WHEN expanded.total_id IS NOT NULL AND @scoringWeightsJson IS NOT NULL THEN hl_league_fantasy_points(expanded.stats_json,source.normalized_position,@scoringWeightsJson) WHEN expanded.total_id IS NOT NULL THEN CASE source.normalized_position WHEN 'D' THEN expanded.defence_fp_hundredths WHEN 'F' THEN expanded.forward_fp_hundredths END " +
        (expandedRequired ? "ELSE NULL END" : "ELSE statistics.fantasy_points_hundredths END")
      : "statistics.fantasy_points_hundredths";
    const periodFantasyPoints = `CASE WHEN period_statistics.stats_json IS NOT NULL THEN
      CASE WHEN @scoringWeightsJson IS NOT NULL THEN hl_league_fantasy_points(period_statistics.stats_json,source.normalized_position,@scoringWeightsJson)
      ELSE hl_league_fantasy_points(period_statistics.stats_json,source.normalized_position,@defaultScoringWeightsJson) END
      ELSE period_statistics.fantasy_points_hundredths END`;
    const fantasyPoints = `(CASE WHEN @periodStatisticsJson IS NULL THEN ${seasonFantasyPoints} ELSE ${periodFantasyPoints} END)`;
    const sortFantasyPoints = `COALESCE(${fantasyPoints}, -9007199254740991)`;
    const readColumns = PLAYER_READ_COLUMNS.map(column => column === 'statistics.fantasy_points_hundredths AS statistics_fantasy_points_hundredths'
      ? `${fantasyPoints} AS statistics_fantasy_points_hundredths` :
        column.replace(/statistics\.(nhl_season_key|games_played|goals|assists|nhl_points|source_updated_at_ms)/, (_, field) => selected(field))).concat([
        `(CASE WHEN @periodStatisticsJson IS NULL THEN ${expandedSchema ? 'expanded.stats_json' : 'NULL'} ELSE period_statistics.stats_json END) AS statistics_scoring_stats_json`,
        `${expandedRequired ? 1 : 0} AS statistics_expanded_required`,
        '@scoringRuleVersion AS statistics_scoring_rule_version', '@scoringWeightsJson AS statistics_scoring_weights_json',
      ]);
    findDetailByIdStatement = database.prepare(
      periodPrefix + `SELECT ${readColumns.join(", ")} FROM players ` +
        `${currentSourceJoin} ${currentStatisticsJoin} ${expandedJoin} ` +
        "WHERE players.id = @playerId LIMIT 1"
    );
    findPageCursorStatement = database.prepare(
      periodPrefix + "SELECT players.id, players.full_name, " +
        "lower(players.full_name) AS sort_name, players.status, " +
        `${sortFantasyPoints} ` +
        "AS sort_fantasy_points_hundredths " +
        `FROM players ${currentSourceJoin} ${currentStatisticsJoin} ${expandedJoin} ` +
        "WHERE players.id = @playerId LIMIT 1"
    );
    listExternalIdsStatement = database.prepare(
      "SELECT provider, external_value, created_at_ms " +
        "FROM player_external_ids WHERE player_id = ? " +
        "ORDER BY provider ASC, external_value ASC"
    );
    listPageStatement = database.prepare(
      periodPrefix + `SELECT ${readColumns.join(", ")} FROM players ` +
        `${currentSourceJoin} ${currentStatisticsJoin} ${expandedJoin} ` +
        "WHERE (@status = 'all' OR players.status = @status) " +
        "AND (@pattern = '' OR lower(players.full_name) LIKE @pattern ESCAPE '\\') " +
        "AND (@providerActive IS NULL OR source.active IS NULL OR source.active = 1) " +
        "AND (@providerPosition IS NULL OR source.normalized_position = @providerPosition) " +
        "AND (@nhlTeam IS NULL OR source.nhl_team_abbreviation IN (@nhlTeam, @nhlTeamAlias)) " +
        `AND COALESCE(${selected('games_played')}, 0) >= @minimumGames ` +
        "AND (@ownershipTeamId IS NULL OR EXISTS (" +
        "SELECT 1 FROM leagues AS ownership_league " +
        "JOIN player_ownerships AS team_ownership " +
        "ON team_ownership.league_id = ownership_league.id " +
        "AND team_ownership.season_id = ownership_league.current_season_id " +
        "WHERE ownership_league.id = @leagueId " +
        "AND team_ownership.player_id = players.id " +
        "AND team_ownership.team_id = @ownershipTeamId" +
        ")) " +
        CONTRACT_FILTER_SQL +
        "AND (@ownershipFilter IN ('all', 'signed') OR " +
        MY_TEAM_SQL +
        "(@ownershipFilter IN ('free', 'free_or_mine') AND NOT EXISTS (" +
        "SELECT 1 FROM leagues AS free_league " +
        "JOIN player_ownerships AS free_ownership " +
        "ON free_ownership.league_id = free_league.id " +
        "AND free_ownership.season_id = free_league.current_season_id " +
        "WHERE free_league.id = @leagueId " +
        "AND free_ownership.player_id = players.id" +
        ")) OR (@ownershipFilter = 'prospects' AND EXISTS (" +
        "SELECT 1 FROM leagues AS prospect_league " +
        "JOIN player_ownerships AS prospect_ownership " +
        "ON prospect_ownership.league_id = prospect_league.id " +
        "AND prospect_ownership.season_id = prospect_league.current_season_id " +
        "WHERE prospect_league.id = @leagueId " +
        "AND prospect_ownership.player_id = players.id " +
        "AND (prospect_ownership.roster_category = 'Prospect' " +
        "OR prospect_ownership.ownership_kind = 'Prospect Right')" +
        "))) " +
        "AND (@auctionEligible = 0 OR (" +
        "players.status = 'active' " +
        "AND (" +
        "EXISTS (" +
        "SELECT 1 FROM league_player_positions AS correction " +
        "WHERE correction.league_id = @leagueId " +
        "AND correction.player_id = players.id " +
        "AND correction.ended_at_ms IS NULL " +
        "AND correction.position_group IN ('F', 'D')" +
        ") OR (" +
        "NOT EXISTS (" +
        "SELECT 1 FROM league_player_positions AS correction " +
        "WHERE correction.league_id = @leagueId " +
        "AND correction.player_id = players.id " +
        "AND correction.ended_at_ms IS NULL" +
        ") AND 1 = (" +
        "SELECT COUNT(DISTINCT state.normalized_position) " +
        "FROM player_source_state AS state " +
        "WHERE state.player_id = players.id " +
        "AND state.ended_at_ms IS NULL " +
        "AND state.active = 1 " +
        "AND state.normalized_position IN ('F', 'D')" +
        ")" +
        ")) " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM player_ownerships AS ownership " +
        "WHERE ownership.league_id = @leagueId " +
        "AND ownership.player_id = players.id" +
        ") " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM ownership_events AS event " +
        "WHERE event.league_id = @leagueId " +
        "AND event.player_id = players.id " +
        "AND event.event_type IN (" +
        "'fantasy_elc_declined', 'unsigned_prospect_rights_released'" +
        ")" +
        ") " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM auctions AS auction " +
        "WHERE auction.league_id = @leagueId " +
        "AND auction.player_id = players.id " +
        "AND auction.status IN ('open', 'resolving')" +
        ")" +
        ")) " +
        "AND (" +
        "@cursorName IS NULL OR lower(players.full_name) > @cursorName OR " +
        "(lower(players.full_name) = @cursorName AND players.id > @cursorId)" +
        ") " +
        "ORDER BY lower(players.full_name) ASC, players.id ASC " +
        "LIMIT @limit"
    );
    listPageByFantasyPointsStatement = database.prepare(
      periodPrefix + `SELECT ${readColumns.join(", ")} FROM players ` +
        `${currentSourceJoin} ${currentStatisticsJoin} ${expandedJoin} ` +
        "WHERE (@status = 'all' OR players.status = @status) " +
        "AND (@pattern = '' OR lower(players.full_name) LIKE @pattern ESCAPE '\\') " +
        "AND (@providerActive IS NULL OR source.active IS NULL OR source.active = 1) " +
        "AND (@providerPosition IS NULL OR source.normalized_position = @providerPosition) " +
        "AND (@nhlTeam IS NULL OR source.nhl_team_abbreviation IN (@nhlTeam, @nhlTeamAlias)) " +
        `AND COALESCE(${selected('games_played')}, 0) >= @minimumGames ` +
        "AND (@ownershipTeamId IS NULL OR EXISTS (" +
        "SELECT 1 FROM leagues AS ownership_league " +
        "JOIN player_ownerships AS team_ownership " +
        "ON team_ownership.league_id = ownership_league.id " +
        "AND team_ownership.season_id = ownership_league.current_season_id " +
        "WHERE ownership_league.id = @leagueId " +
        "AND team_ownership.player_id = players.id " +
        "AND team_ownership.team_id = @ownershipTeamId" +
        ")) " +
        CONTRACT_FILTER_SQL +
        "AND (@ownershipFilter IN ('all', 'signed') OR " +
        MY_TEAM_SQL +
        "(@ownershipFilter IN ('free', 'free_or_mine') AND NOT EXISTS (" +
        "SELECT 1 FROM leagues AS free_league " +
        "JOIN player_ownerships AS free_ownership " +
        "ON free_ownership.league_id = free_league.id " +
        "AND free_ownership.season_id = free_league.current_season_id " +
        "WHERE free_league.id = @leagueId " +
        "AND free_ownership.player_id = players.id" +
        ")) OR (@ownershipFilter = 'prospects' AND EXISTS (" +
        "SELECT 1 FROM leagues AS prospect_league " +
        "JOIN player_ownerships AS prospect_ownership " +
        "ON prospect_ownership.league_id = prospect_league.id " +
        "AND prospect_ownership.season_id = prospect_league.current_season_id " +
        "WHERE prospect_league.id = @leagueId " +
        "AND prospect_ownership.player_id = players.id " +
        "AND (prospect_ownership.roster_category = 'Prospect' " +
        "OR prospect_ownership.ownership_kind = 'Prospect Right')" +
        "))) " +
        "AND (@auctionEligible = 0 OR (" +
        "players.status = 'active' " +
        "AND (" +
        "EXISTS (" +
        "SELECT 1 FROM league_player_positions AS correction " +
        "WHERE correction.league_id = @leagueId " +
        "AND correction.player_id = players.id " +
        "AND correction.ended_at_ms IS NULL " +
        "AND correction.position_group IN ('F', 'D')" +
        ") OR (" +
        "NOT EXISTS (" +
        "SELECT 1 FROM league_player_positions AS correction " +
        "WHERE correction.league_id = @leagueId " +
        "AND correction.player_id = players.id " +
        "AND correction.ended_at_ms IS NULL" +
        ") AND 1 = (" +
        "SELECT COUNT(DISTINCT state.normalized_position) " +
        "FROM player_source_state AS state " +
        "WHERE state.player_id = players.id " +
        "AND state.ended_at_ms IS NULL " +
        "AND state.active = 1 " +
        "AND state.normalized_position IN ('F', 'D')" +
        ")" +
        ")) " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM player_ownerships AS ownership " +
        "WHERE ownership.league_id = @leagueId " +
        "AND ownership.player_id = players.id" +
        ") " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM ownership_events AS event " +
        "WHERE event.league_id = @leagueId " +
        "AND event.player_id = players.id " +
        "AND event.event_type IN (" +
        "'fantasy_elc_declined', 'unsigned_prospect_rights_released'" +
        ")" +
        ") " +
        "AND NOT EXISTS (" +
        "SELECT 1 FROM auctions AS auction " +
        "WHERE auction.league_id = @leagueId " +
        "AND auction.player_id = players.id " +
        "AND auction.status IN ('open', 'resolving')" +
        ")" +
        ")) " +
        "AND (" +
        "@cursorFantasyPoints IS NULL OR " +
        `${sortFantasyPoints} < @cursorFantasyPoints OR (` +
        `${sortFantasyPoints} = @cursorFantasyPoints AND (` +
        "(lower(players.last_name), lower(players.full_name), players.id) > " +
        "(SELECT lower(last_name), lower(full_name), id FROM players WHERE id = @cursorId)" +
        "))) " +
        `ORDER BY ${sortFantasyPoints} DESC, ` +
        "lower(players.last_name) ASC, lower(players.full_name) ASC, players.id ASC " +
        "LIMIT @limit"
    );
  } catch (error) {
    throw mapRepositoryError(error, {
      operation: "preparePlayerRepository",
      tableName: "players",
    });
  }

  function insertPlayer(input) {
    const player = createGlobalPlayerRecord(input);
    return freezeRow(players.insert(player));
  }

  function insertExternalId(input) {
    const externalId = createPlayerExternalIdRecord(input);
    return freezeRow(externalIds.insert(externalId));
  }

  return Object.freeze({
    create(options) {
      assertExactObject(
        options,
        ["player", "externalId"],
        "An exact global-player creation is required."
      );
      const player = createGlobalPlayerRecord(options.player);
      const externalId = createPlayerExternalIdRecord(
        options.externalId
      );
      if (externalId.player_id !== player.id) {
        throw repositoryError(
          REPOSITORY_ERROR_CODES.argumentInvalid,
          "The external identifier must belong to the created player."
        );
      }
      try {
        return createPlayerWithExternalId.immediate({
          player,
          externalId,
        });
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "createPlayer",
          tableName: "players",
        });
      }
    },
    findById(playerId) {
      return freezeRow(
        players.findByKey({
          key: assertStablePlayerId(playerId),
        })
      );
    },
    findDetailById(playerId, {leagueId = null, statisticsPeriod = null} = {}) {
      const canonicalPlayerId = assertStablePlayerId(playerId);
      const period = periodParameters(leagueId, statisticsPeriod);
      try {
        const row = scoredRow(withInjury(findDetailByIdStatement.get({ playerId: canonicalPlayerId, ...ruleParameters(leagueId),
          periodStatisticsJson: period.json })));
        return freezeRow(row && { ...row, statistics_period: period.metadata });
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "findPlayerDetailById",
          tableName: "players",
        });
      }
    },
    findPageCursor(playerId, {leagueId = null, statisticsPeriod = null} = {}) {
      const canonicalPlayerId = assertStablePlayerId(playerId);
      const period = periodParameters(leagueId, statisticsPeriod);
      try {
        return freezeRow(findPageCursorStatement.get({playerId:canonicalPlayerId, ...ruleParameters(leagueId), periodStatisticsJson: period.json}));
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "findPlayerPageCursor",
          tableName: "players",
        });
      }
    },
    findByExternalIdentifier(input) {
      const lookup = validateExternalIdentifierLookup(input);
      try {
        const rows = findByExternalIdentifierStatement.all(lookup);
        if (rows.length > 1) {
          throw repositoryError(
            REPOSITORY_ERROR_CODES.schemaIncompatible,
            "A provider identifier resolves to multiple players."
          );
        }
        return freezeRow(rows[0]);
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "findByExternalIdentifier",
          tableName: "player_external_ids",
        });
      }
    },
    insertExternalId,
    insertPlayer,
    listExternalIds(playerId) {
      const canonicalPlayerId = assertStablePlayerId(playerId);
      try {
        return freezeRows(listExternalIdsStatement.all(canonicalPlayerId));
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "listPlayerExternalIds",
          tableName: "player_external_ids",
        });
      }
    },
    listPage(options) {
      if (isPlainObject(options)) options = { ...DEFAULT_CONTRACT_FILTERS, ...options };
      assertExactObject(
        options,
        [
          "query",
          "status",
          "limit",
          "cursorName",
          "cursorId",
          "cursorFantasyPoints",
          "leagueId",
          "ownershipTeamId",
          "providerPosition",
          "providerActive",
          "nhlTeam",
          "ownershipFilter",
          ...(options?.ownershipFilter === "free_or_mine" ? ["managerMembershipId"] : []),
          "minimumGames",
          "minimumAavCents",
          "maximumAavCents",
          "remainingYears",
          "contractType",
          "statisticsPeriod",
          "auctionEligible",
          "sort",
        ],
        "Exact player-page options are required."
      );
      if (
        typeof options.query !== "string" ||
        !PLAYER_STATUSES.has(options.status) ||
        !Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > 101 ||
        !PLAYER_PAGE_SORTS.has(options.sort) ||
        !(
          options.providerPosition === null ||
          options.providerPosition === "F" ||
          options.providerPosition === "D"
        ) ||
        !(options.providerActive === null || options.providerActive === true) ||
        !(
          options.nhlTeam === null ||
          (typeof options.nhlTeam === "string" &&
            /^[A-Z]{2,4}$/.test(options.nhlTeam))
        ) ||
        !["all", "free", "free_or_mine", "prospects", "signed"].includes(options.ownershipFilter) ||
        (options.ownershipFilter === "free_or_mine" &&
          (options.auctionEligible || typeof options.managerMembershipId !== "string" ||
            !CANONICAL_UUID_PATTERN.test(options.managerMembershipId))) ||
        !["all", "normal", "fantasy_elc"].includes(options.contractType) ||
        [options.minimumAavCents, options.maximumAavCents].some(
          (value) => value !== null && (!Number.isSafeInteger(value) || value < 0)
        ) ||
        !(options.remainingYears === null || [1, 2, 3].includes(options.remainingYears)) ||
        (options.minimumAavCents !== null && options.maximumAavCents !== null &&
          options.minimumAavCents > options.maximumAavCents) ||
        !Number.isSafeInteger(options.minimumGames) ||
        options.minimumGames < 0 ||
        options.minimumGames > 200 ||
        !(
          (options.cursorName === null && options.cursorId === null) ||
          (
            typeof options.cursorName === "string" &&
            options.cursorName.length > 0 &&
            typeof options.cursorId === "string"
          )
        ) ||
        !(
          options.cursorFantasyPoints === null ||
          Number.isSafeInteger(options.cursorFantasyPoints)
        ) ||
        !(
          (options.sort === "name" &&
            options.cursorFantasyPoints === null) ||
          (options.sort === "fantasyPoints" &&
            ((options.cursorId === null &&
              options.cursorFantasyPoints === null) ||
              (options.cursorId !== null &&
                Number.isSafeInteger(options.cursorFantasyPoints))))
        ) ||
        typeof options.auctionEligible !== "boolean" ||
        !(
          (
            options.auctionEligible === false &&
            options.leagueId === null &&
            options.ownershipTeamId === null &&
            options.ownershipFilter === "all" &&
            options.minimumAavCents === null && options.maximumAavCents === null &&
            options.remainingYears === null && options.contractType === "all"
          ) ||
          (
            options.auctionEligible === false &&
            typeof options.leagueId === "string" &&
            CANONICAL_UUID_PATTERN.test(options.leagueId) &&
            typeof options.ownershipTeamId === "string" &&
            CANONICAL_UUID_PATTERN.test(options.ownershipTeamId) &&
            options.ownershipFilter === "all"
          ) ||
          (
            options.auctionEligible === false &&
            typeof options.leagueId === "string" &&
            CANONICAL_UUID_PATTERN.test(options.leagueId) &&
            options.ownershipTeamId === null &&
            ["all", "free", "free_or_mine", "prospects", "signed"].includes(options.ownershipFilter)
          ) ||
          (
            options.auctionEligible === true &&
            typeof options.leagueId === "string" &&
            CANONICAL_UUID_PATTERN.test(options.leagueId) &&
            options.ownershipTeamId === null
          )
        )
      ) {
        throw repositoryError(
          REPOSITORY_ERROR_CODES.argumentInvalid,
          "The player-page options are invalid."
        );
      }
      const cursorId =
        options.cursorId === null
          ? null
          : assertStablePlayerId(options.cursorId);
      const pattern =
        options.query === ""
          ? ""
          : `%${escapeLike(options.query.toLowerCase())}%`;
      const period = periodParameters(options.leagueId, options.statisticsPeriod);
      try {
        return freezeRows(
          (options.sort === "fantasyPoints"
            ? listPageByFantasyPointsStatement
            : listPageStatement).all({
            status: options.status,
            pattern,
            cursorName: options.cursorName,
            cursorId,
            cursorFantasyPoints: options.cursorFantasyPoints,
            limit: options.limit,
            leagueId: options.leagueId,
            ...ruleParameters(options.leagueId),
            periodStatisticsJson: period.json,
            ownershipTeamId: options.ownershipTeamId,
            providerPosition: options.providerPosition,
            providerActive: options.providerActive === true ? 1 : null,
            nhlTeam: options.nhlTeam,
            nhlTeamAlias: NHL_TEAM_ALIASES[options.nhlTeam] ?? options.nhlTeam,
            ownershipFilter: options.ownershipFilter,
            managerMembershipId: options.managerMembershipId ?? null,
            minimumGames: options.minimumGames,
            minimumAavCents: options.minimumAavCents,
            maximumAavCents: options.maximumAavCents,
            remainingYears: options.remainingYears,
            contractType: options.contractType,
            auctionEligible: options.auctionEligible ? 1 : 0,
          }).map(withInjury).map(scoredRow).map(row => ({ ...row, statistics_period: period.metadata }))
        );
      } catch (error) {
        throw mapRepositoryError(error, {
          operation: "listPlayerPage",
          tableName: "players",
        });
      }
    },
  });
}

module.exports = {
  PLAYER_COLUMNS,
  PLAYER_READ_COLUMNS,
  createSqlitePlayerRepository,
};
