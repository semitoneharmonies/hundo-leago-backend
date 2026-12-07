const { createCivilDateTimeFormat, VANCOUVER_TIME_ZONE } = require('../domain/time/vancouverTime');
const dateFormatter = createCivilDateTimeFormat('en-CA', {
  timeZone: VANCOUVER_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

function vancouverDate(epochMs) {
  return dateFormatter.format(epochMs);
}

module.exports = { vancouverDate };
