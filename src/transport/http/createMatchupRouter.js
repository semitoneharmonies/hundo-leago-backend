const express = require("express");

const PUBLIC_CALENDAR_ISSUES = new Set([
  "date_order", "playoff_length", "season_year", "playoffs_start_day",
  "week_one_start_day", "week_one_in_past", "week_one_outside_season",
]);

const SAFE_MESSAGES = Object.freeze({
  NHL_SCHEDULE_UNAVAILABLE: "The NHL schedule is temporarily unavailable. Please try again shortly.",
  FAD_DEADLINE_NOT_FUTURE:
    "Choose a Candidate Card deadline in the future, before Week 1.",
  FAD_TIMING_INVALID:
    "Check the Candidate Card deadline and rollover times. Each rollover must follow the deadline and the previous round, and finish by Week 1.",
  IDEMPOTENCY_KEY_REUSED:
    "The idempotency key was already used for a different request.",
  IDEMPOTENCY_REQUEST_UNAVAILABLE:
    "The earlier request result is unavailable.",
  FAD_WEEK_ONE_FROZEN:
    "Week 1 is frozen after Candidate Card opening.",
  MATCHUP_AUTHORITY_DENIED: "Current commissioner authority is required.",
  MATCHUP_CONFLICT: "The matchup request conflicts with current state.",
  MATCHUP_FAILED: "The matchup request could not be completed.",
  MATCHUP_INPUT_INVALID: "The matchup request is invalid.",
  MATCHUP_NOT_FOUND: "The matchup resource was not found.",
  MATCHUP_PRECONDITION_FAILED: "The resource changed; refetch it and try again.",
  MATCHUP_REQUEST_TOO_LARGE: "The matchup request is too large.",
});

function assertMethod(value, method, description) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`matchup routes require ${description}`);
  }
}

function optionalIfMatch(request) {
  const value = request.get("if-match");
  if (value === undefined) return Object.freeze({ valid: true, version: null });
  const match = typeof value === "string" && /^"([1-9]\d*)"$/.exec(value);
  if (!match) return Object.freeze({ valid: false, version: null });
  const version = Number(match[1]);
  return Object.freeze({ valid: Number.isSafeInteger(version), version });
}

function createMatchupRouter({
  requestSecurity,
  matchupService,
  leagueAuthorization,
  liveStatistics,
  rosterScheduleService,
  matchupGameProgressService,
  auditPrivacyDigest,
  networkSourceResolver = (request) => request.ip,
} = {}) {
  for (const method of [
    "assignRequestId",
    "authenticateBootstrap",
    "authenticateUnsafe",
    "credentialedCors",
    "getAuthenticatedSession",
    "getRequestId",
    "getSessionBootstrap",
    "requireAllowedOrigin",
    "requireCompatibleFetchMetadata",
    "requireJson",
    "securityHeaders",
  ]) {
    assertMethod(requestSecurity, method, "the target request-security boundary");
  }
  for (const method of [
    "correctResult",
    "generateSchedule",
    "listWeeks",
    "readCurrentWeek",
    "readMatchup",
    "readStandings",
    "readWeek",
    "rebuildStandings",
    "transitionWeek",
  ]) {
    assertMethod(matchupService, method, "a matchup integration service");
  }
  assertMethod(
    auditPrivacyDigest,
    "digest",
    "an audit privacy digest"
  );
  if (typeof networkSourceResolver !== "function") {
    throw new TypeError(
      "matchup routes require a network-source resolver"
    );
  }

  function requestId(request) {
    return requestSecurity.getRequestId(request);
  }

  function success(request, response, status, data) {
    return response
      .status(status)
      .set("Cache-Control", "no-store")
      .json({
        data,
        meta: { requestId: requestId(request) },
      });
  }

  function failure(request, response, status, code, details) {
    return response
      .status(status)
      .set("Cache-Control", "no-store")
      .json({
        error: { code, message: SAFE_MESSAGES[code], requestId: requestId(request), ...(details ? { details } : {}) },
      });
  }

  function auditContext(request) {
    const networkSource =
      networkSourceResolver(request);
    if (
      typeof networkSource !== "string" ||
      networkSource.length < 1 ||
      networkSource.length > 128 ||
      networkSource !== networkSource.trim()
    ) {
      throw new TypeError(
        "the canonical network source is unavailable"
      );
    }
    const network = auditPrivacyDigest.digest(
      `network\0${networkSource}`
    );
    return Object.freeze({
      clientMetadataJson: JSON.stringify({
        networkSourceCategory: "unknown",
        origin: request.get("origin"),
      }),
      networkKeyVersion: network.keyVersion,
      networkMetadataDigest: network.digest,
      requestCorrelationId: requestId(request),
    });
  }

  function mapError(request, response, error) {
    const code = error?.code || error?.reasonCode || "";
    if (code === "NHL_SCHEDULE_UNAVAILABLE") return failure(request, response, 503, code);
    if (code === "MATCHUP_SCHEDULE_CALENDAR_INVALID" && PUBLIC_CALENDAR_ISSUES.has(error.calendarIssue)) {
      return failure(request, response, 400, "MATCHUP_INPUT_INVALID", { calendarIssue: error.calendarIssue });
    }
    if (code === "FAD_TIMING_INVALID") {
      return failure(request, response, 400, code);
    }
    if (code === "FAD_DEADLINE_NOT_FUTURE") {
      return failure(request, response, 409, code);
    }
    if (
      code === "MATCHUP_INTEGRATION_INPUT_INVALID" ||
      code === "MATCHUP_SCHEDULE_CALENDAR_INVALID" ||
      code === "LEAGUE_ID_INVALID" ||
      code === "REPOSITORY_ARGUMENT_INVALID" ||
      code.endsWith("_INPUT_INVALID") ||
      code.endsWith("_VERSION_INVALID") ||
      code.endsWith("_REASON_INVALID") ||
      code.endsWith("_CONFIRMATION_REQUIRED")
    ) {
      return failure(request, response, 400, "MATCHUP_INPUT_INVALID");
    }
    if (
      code === "LEAGUE_COMMISSIONER_REQUIRED" ||
      code.endsWith("_COMMISSIONER_REQUIRED")
    ) {
      return failure(request, response, 403, "MATCHUP_AUTHORITY_DENIED");
    }
    if (
      code === "LEAGUE_NOT_FOUND" ||
      code ===
        "MATCHUP_RESULT_CORRECTION_NOT_FOUND" ||
      code.endsWith("_MISSING") ||
      code === "REPOSITORY_RECORD_NOT_FOUND"
    ) {
      return failure(request, response, 404, "MATCHUP_NOT_FOUND");
    }
    if (
      code === "MATCHUP_INTEGRATION_VERSION_CONFLICT" ||
      code ===
        "MATCHUP_SCHEDULE_PRECONDITION_FAILED" ||
      code ===
        "MATCHUP_RESULT_CORRECTION_PRECONDITION_FAILED" ||
      code === "REPOSITORY_VERSION_CONFLICT"
    ) {
      return failure(request, response, 412, "MATCHUP_PRECONDITION_FAILED");
    }
    if (
      code === "IDEMPOTENCY_KEY_REUSED" ||
      code === "IDEMPOTENCY_REQUEST_UNAVAILABLE"
    ) {
      return failure(
        request,
        response,
        409,
        code
      );
    }
    if (code === "FAD_WEEK_ONE_FROZEN") {
      return failure(
        request,
        response,
        409,
        "FAD_WEEK_ONE_FROZEN"
      );
    }
    if (
      code ===
        "MATCHUP_RESULT_CORRECTION_RESULT_UNAVAILABLE" ||
      code.startsWith("MATCHUP_") ||
      code.startsWith("REPOSITORY_CONSTRAINT_")
    ) {
      return failure(request, response, 409, "MATCHUP_CONFLICT");
    }
    return failure(request, response, 500, "MATCHUP_FAILED");
  }

  const router = express.Router();
  router.use(requestSecurity.assignRequestId);
  router.use(requestSecurity.securityHeaders);
  router.use(requestSecurity.credentialedCors);
  router.use(requestSecurity.requireAllowedOrigin);
  router.use(requestSecurity.requireJson);
  router.use(requestSecurity.requireCompatibleFetchMetadata);
  router.use(express.json({ limit: "16kb", strict: true }));

  function read(method) {
    return (request, response) => {
      try {
        return success(request, response, 200, matchupService[method]({
          leagueId: request.params.leagueId,
          seasonId: request.params.seasonId,
          ...(request.params.weekId ? { weekId: request.params.weekId } : {}),
          ...(request.params.matchupId ? { matchupId: request.params.matchupId } : {}),
          authenticated: requestSecurity.getSessionBootstrap(request),
        }));
      } catch (error) {
        return mapError(request, response, error);
      }
    };
  }

  function write(method) {
    return (request, response) => {
      const precondition = optionalIfMatch(request);
      if (!precondition.valid) {
        return failure(request, response, 400, "MATCHUP_INPUT_INVALID");
      }
      try {
        const result = matchupService[method]({
          leagueId: request.params.leagueId,
          seasonId: request.params.seasonId,
          ...(request.params.weekId ? { weekId: request.params.weekId } : {}),
          ...(request.params.resultId ? { resultId: request.params.resultId } : {}),
          input: request.body,
          expectedVersion: precondition.version,
          idempotencyKey: request.get("idempotency-key"),
          authenticated: requestSecurity.getAuthenticatedSession(request),
          ...(method === "correctResult" &&
          request.body?.confirmed === true
            ? { auditContext: auditContext(request) }
            : {}),
        });
        const created = result.code === "MATCHUP_SCHEDULE_GENERATED";
        return success(request, response, created ? 201 : 200, result);
      } catch (error) {
        return mapError(request, response, error);
      }
    };
  }

  const base = "/api/v1/leagues/:leagueId/seasons/:seasonId";
  router.get("/api/v1/leagues/:leagueId/nhl-games", requestSecurity.authenticateBootstrap, (request, response) => {
    try {
      leagueAuthorization.requireActiveMembership(requestSecurity.getSessionBootstrap(request), request.params.leagueId);
      if (!liveStatistics) return failure(request, response, 503, "NHL_SCHEDULE_UNAVAILABLE");
      return success(request, response, 200, liveStatistics.readToday());
    } catch (error) { return mapError(request, response, error); }
  });
  router.get(`${base}/matchup-weeks/:weekId/matchups/:matchupId/game-progress`, requestSecurity.authenticateBootstrap, async (request, response) => {
    try {
      if (!matchupGameProgressService) return failure(request, response, 503, "NHL_SCHEDULE_UNAVAILABLE");
      const data = await matchupGameProgressService.read({
        leagueId: request.params.leagueId, seasonId: request.params.seasonId,
        weekId: request.params.weekId, matchupId: request.params.matchupId,
        authenticated: requestSecurity.getSessionBootstrap(request),
      });
      return success(request, response, 200, data);
    } catch (error) { return mapError(request, response, error); }
  });
  router.get(`${base}/matchup-weeks/:weekId/nhl-schedule`, requestSecurity.authenticateBootstrap, async (request, response) => {
    try {
      if (!rosterScheduleService) return failure(request, response, 503, "NHL_SCHEDULE_UNAVAILABLE");
      const data = await rosterScheduleService.readWeek({
        leagueId: request.params.leagueId, seasonId: request.params.seasonId, weekId: request.params.weekId,
        authenticated: requestSecurity.getSessionBootstrap(request),
      });
      return success(request, response, 200, data);
    } catch (error) { return mapError(request, response, error); }
  });
  router.get(`${base}/matchup-weeks`, requestSecurity.authenticateBootstrap, read("listWeeks"));
  router.get(`${base}/matchup-weeks/current`, requestSecurity.authenticateBootstrap, read("readCurrentWeek"));
  router.get(`${base}/matchup-weeks/:weekId`, requestSecurity.authenticateBootstrap, read("readWeek"));
  router.get(
    `${base}/matchup-weeks/:weekId/matchups/:matchupId`,
    requestSecurity.authenticateBootstrap,
    read("readMatchup")
  );
  router.get(`${base}/standings`, requestSecurity.authenticateBootstrap, read("readStandings"));
  router.post(`${base}/playoffs`, requestSecurity.authenticateUnsafe, write("configurePlayoffs"));
  router.post(`${base}/matchup-schedules`, requestSecurity.authenticateUnsafe, write("generateSchedule"));
  router.patch(
    `${base}/matchup-weeks/:weekId`,
    requestSecurity.authenticateUnsafe,
    write("transitionWeek")
  );
  router.post(
    `${base}/matchup-results/:resultId/corrections`,
    requestSecurity.authenticateUnsafe,
    write("correctResult")
  );
  router.post(
    `${base}/standings/rebuilds`,
    requestSecurity.authenticateUnsafe,
    write("rebuildStandings")
  );

  router.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error?.type === "entity.too.large") {
      return failure(request, response, 413, "MATCHUP_REQUEST_TOO_LARGE");
    }
    return failure(
      request,
      response,
      error?.type === "entity.parse.failed" ? 400 : 500,
      error?.type === "entity.parse.failed" ? "MATCHUP_INPUT_INVALID" : "MATCHUP_FAILED"
    );
  });

  return router;
}

module.exports = { SAFE_MESSAGES, createMatchupRouter, optionalIfMatch };
