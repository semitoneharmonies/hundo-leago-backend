const VANCOUVER_TIME_ZONE = 'America/Vancouver';
const PERMANENT_PACIFIC_START_MS = Date.parse('2026-03-08T10:00:00Z');
const PERMANENT_PACIFIC_TIME_ZONE = 'Etc/GMT+7';

// Vancouver stopped returning to winter time in 2026. Supported Node releases
// can carry older tzdata, so civil clocks must not depend on the host's version.
// Earlier instants and every other named zone retain their historical rules.
function civilTimeZone(timeZone, value) {
  const timestampMs = value === undefined ? Date.now() : Number(value);
  return timeZone === VANCOUVER_TIME_ZONE && timestampMs >= PERMANENT_PACIFIC_START_MS
    ? PERMANENT_PACIFIC_TIME_ZONE : timeZone;
}

function createCivilDateTimeFormat(locales, options = {}) {
  const historical = new Intl.DateTimeFormat(locales, options);
  if (options.timeZone !== VANCOUVER_TIME_ZONE) return historical;
  const permanent = new Intl.DateTimeFormat(locales, { ...options, timeZone: PERMANENT_PACIFIC_TIME_ZONE });
  const formatter = value => civilTimeZone(VANCOUVER_TIME_ZONE, value) === PERMANENT_PACIFIC_TIME_ZONE
    ? permanent : historical;
  return Object.freeze({
    format(value) { return formatter(value).format(value); },
    formatToParts(value) { return formatter(value).formatToParts(value); },
  });
}

module.exports = { VANCOUVER_TIME_ZONE, PERMANENT_PACIFIC_START_MS, civilTimeZone, createCivilDateTimeFormat };
