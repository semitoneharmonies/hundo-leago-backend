"use strict";

const MINUTE = 60_000;
const SLATE_SELECTION_VERSION = "auction-close-v1";
const FORMATS = Object.freeze({ standard: { minutes: 30, seconds: 120, interval: 15 }, rapid: { minutes: 10, seconds: 60, interval: 5 } });

function validateAuctionFormat(value = "standard") {
  if (typeof value !== "string" || !Object.hasOwn(FORMATS, value)) throw Object.assign(new Error("Choose a standard or rapid auction."), { status: 400, code: "DAILY_FORMAT_INVALID" });
  return value;
}
function auctionRules(room = {}) { return FORMATS[room.auctionFormat] || FORMATS.standard; }
function eligibleGames(schedule, closesAt, now) {
  return (schedule?.games || []).filter(game => !game.excluded && Number.isSafeInteger(game.startsAtMs) &&
    game.startsAtMs >= closesAt && game.startsAtMs > now && ["FUT", "PRE"].includes(game.gameState));
}

function auctionStartOptions(_date, firstGameAt, now, format = "standard") {
  const options = [];
  const rules = FORMATS[validateAuctionFormat(format)], duration = rules.minutes * MINUTE, interval = rules.interval * MINUTE;
  if (typeof firstGameAt === "object") {
    const games = eligibleGames(firstGameAt, now + duration, now);
    firstGameAt = games.length ? Math.max(...games.map(game => game.startsAtMs)) : NaN;
  }
  if (!Number.isSafeInteger(firstGameAt) || !Number.isSafeInteger(now)) return options;
  // The auction may precede its game day. UTC quarters keep historical Pacific
  // clock changes exact while always starting strictly after room creation.
  for (let at = (Math.floor(now / interval) + 1) * interval; at + duration <= firstGameAt; at += interval) {
    options.push(new Date(at).toISOString());
  }
  return options;
}

function parseAuctionStart(value, format = "standard") {
  if (value === undefined) return undefined; // Existing clients retain their puck-drop-based room time.
  const at = typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  const interval = FORMATS[validateAuctionFormat(format)].interval;
  if (!Number.isSafeInteger(at) || at % (interval * MINUTE) !== 0) {
    throw Object.assign(new Error(`Choose an auction start on a ${interval}-minute interval.`), { status: 400, code: "DAILY_START_INVALID" });
  }
  return at;
}

function validateAuctionStart(at, slate, now, format = "standard") {
  const rules = FORMATS[validateAuctionFormat(format)];
  if (at !== undefined && (!Number.isSafeInteger(at) || at % (rules.interval * MINUTE) !== 0 || at <= now ||
      at + rules.minutes * MINUTE > slate.firstGameAt)) {
    throw Object.assign(new Error(`Choose a future start at least ${rules.minutes} minutes before an eligible game.`),
      { status: 409, code: "DAILY_START_UNAVAILABLE" });
  }
}

module.exports = { auctionStartOptions, parseAuctionStart, validateAuctionStart, validateAuctionFormat, auctionRules, eligibleGames, SLATE_SELECTION_VERSION };
