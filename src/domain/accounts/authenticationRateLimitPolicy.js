const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const RATE_LIMIT_BUCKETS = Object.freeze({
  league: "league",
  network: "network",
  session: "session",
  subject: "subject",
});

const ATTEMPTS = "attempts";
const FAILURES = "failures";

function rule(limit, windowMs, counter) {
  return Object.freeze({
    limit,
    windowMs,
    counter,
  });
}

const AUTHENTICATION_RATE_LIMITS =
  Object.freeze({
    daily_guest_start: Object.freeze({ network: rule(12, HOUR_MS, ATTEMPTS) }),
    daily_guest_create: Object.freeze({ network: rule(20, HOUR_MS, ATTEMPTS), subject: rule(5, HOUR_MS, ATTEMPTS) }),
    daily_guest_write: Object.freeze({ network: rule(1200, 15 * MINUTE_MS, ATTEMPTS), subject: rule(300, 15 * MINUTE_MS, ATTEMPTS) }),
    mr_boni_start: Object.freeze({ network: rule(60, HOUR_MS, ATTEMPTS), subject: rule(30, HOUR_MS, ATTEMPTS) }),
    mr_boni_checkpoint: Object.freeze({ network: rule(90, 15 * MINUTE_MS, ATTEMPTS), subject: rule(18, 15 * MINUTE_MS, ATTEMPTS) }),
    mr_boni_name: Object.freeze({ network: rule(60, 15 * MINUTE_MS, ATTEMPTS), subject: rule(12, 15 * MINUTE_MS, ATTEMPTS) }),
    tip_jar_guest_start: Object.freeze({
      network: rule(60, HOUR_MS, ATTEMPTS),
      subject: rule(30, HOUR_MS, ATTEMPTS),
    }),
    tip_jar_guest_write: Object.freeze({
      network: rule(600, 15 * MINUTE_MS, ATTEMPTS),
      subject: rule(180, 15 * MINUTE_MS, ATTEMPTS),
    }),
    sign_in: Object.freeze({
      network: rule(20, 15 * MINUTE_MS, ATTEMPTS),
      subject: rule(5, 15 * MINUTE_MS, FAILURES),
    }),
    sign_up: Object.freeze({
      network: rule(5, HOUR_MS, ATTEMPTS),
      subject: rule(3, HOUR_MS, ATTEMPTS),
    }),
    verification_resend: Object.freeze({
      network: rule(10, HOUR_MS, ATTEMPTS),
      subject: rule(3, HOUR_MS, ATTEMPTS),
    }),
    password_reset_request: Object.freeze({
      network: rule(10, HOUR_MS, ATTEMPTS),
      subject: rule(3, HOUR_MS, ATTEMPTS),
    }),
    reactivation_request: Object.freeze({
      network: rule(10, HOUR_MS, ATTEMPTS),
      subject: rule(3, HOUR_MS, ATTEMPTS),
    }),
    administrator_setup_resend: Object.freeze({
      network: null,
      subject: rule(3, HOUR_MS, ATTEMPTS),
    }),
    action_token_completion: Object.freeze({
      network: rule(20, 15 * MINUTE_MS, ATTEMPTS),
      subject: rule(5, 15 * MINUTE_MS, FAILURES),
    }),
    password_change: Object.freeze({
      network: null,
      subject: rule(5, HOUR_MS, ATTEMPTS),
    }),
    account_deactivation: Object.freeze({
      network: null,
      subject: rule(5, HOUR_MS, ATTEMPTS),
    }),
    fad_candidate_write: Object.freeze({
      session: rule(120, 15 * MINUTE_MS, ATTEMPTS),
      league: rule(600, 15 * MINUTE_MS, ATTEMPTS),
    }),
    fad_help_write: Object.freeze({
      session: rule(5, HOUR_MS, ATTEMPTS),
      league: rule(25, HOUR_MS, ATTEMPTS),
    }),
    fad_operational_write: Object.freeze({
      session: rule(30, 15 * MINUTE_MS, ATTEMPTS),
      league: rule(120, 15 * MINUTE_MS, ATTEMPTS),
    }),
  });

const AUTHENTICATION_RATE_LIMIT_ACTIONS =
  Object.freeze(
    Object.keys(AUTHENTICATION_RATE_LIMITS)
  );

function getAuthenticationRateLimitRule(
  action,
  bucket
) {
  if (
    !AUTHENTICATION_RATE_LIMIT_ACTIONS.includes(
      action
    ) ||
    !Object.values(RATE_LIMIT_BUCKETS).includes(
      bucket
    )
  ) {
    throw new TypeError(
      "an approved authentication rate-limit action and bucket are required"
    );
  }
  return (
    AUTHENTICATION_RATE_LIMITS[action][
      bucket
    ] ?? null
  );
}

function createRateLimitWindow(
  nowMs,
  windowMs
) {
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < 1
  ) {
    throw new TypeError(
      "safe rate-limit window values are required"
    );
  }
  const windowStartedAtMs =
    Math.floor(nowMs / windowMs) * windowMs;
  const windowEndsAtMs =
    windowStartedAtMs + windowMs;
  if (!Number.isSafeInteger(windowEndsAtMs)) {
    throw new TypeError(
      "rate-limit window is outside the safe range"
    );
  }
  return Object.freeze({
    windowStartedAtMs,
    windowEndsAtMs,
  });
}

function retryAfterSeconds(
  nowMs,
  blockedUntilMs
) {
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(blockedUntilMs) ||
    nowMs < 0 ||
    blockedUntilMs <= nowMs
  ) {
    return 0;
  }
  return Math.ceil(
    (blockedUntilMs - nowMs) / 1000
  );
}

module.exports = {
  ATTEMPTS,
  AUTHENTICATION_RATE_LIMIT_ACTIONS,
  AUTHENTICATION_RATE_LIMITS,
  FAILURES,
  HOUR_MS,
  MINUTE_MS,
  RATE_LIMIT_BUCKETS,
  createRateLimitWindow,
  getAuthenticationRateLimitRule,
  retryAfterSeconds,
};
