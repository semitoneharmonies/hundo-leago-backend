const express = require('express');

const playerInsightsEndpoints = Object.freeze([
  ['GET', '/api/v1/leagues/:leagueId/players/:playerId/game-log', 'gameLog'],
  ['GET', '/api/v1/daily/players/:playerId/game-log', 'gameLog'],
  ['GET', '/api/v1/daily/players/:playerId/card', 'dailyCard'],
]);
const failures = {
  PLAYER_READ_INPUT_INVALID: [400, 'The player request is invalid.'],
  PLAYER_NOT_FOUND: [404, 'The player was not found.'],
  LEAGUE_ID_INVALID: [400, 'The league identifier is invalid.'],
  LEAGUE_NOT_FOUND: [404, 'The league was not found.'],
};

function createPlayerInsightsRouter({ requestSecurity, service }) {
  const router = express.Router();
  for (const name of ['assignRequestId', 'securityHeaders', 'credentialedCors', 'requireAllowedOrigin', 'requireCompatibleFetchMetadata']) {
    router.use(requestSecurity[name]);
  }
  for (const [, path, action] of playerInsightsEndpoints) {
    router.get(path, requestSecurity.authenticateBootstrap, async (request, response) => {
      try {
        const data = await service[action]({ authenticated: requestSecurity.getSessionBootstrap(request),
          leagueId: request.params.leagueId, playerId: request.params.playerId });
        return response.set('Cache-Control', 'private, no-store').json({ data,
          meta: { requestId: requestSecurity.getRequestId(request) } });
      } catch (error) {
        const [status, message] = failures[error.code] || [503, 'Player details are temporarily unavailable. Try again shortly.'];
        return response.status(status).set('Cache-Control', 'private, no-store').json({ error: {
          code: failures[error.code] ? error.code : 'PLAYER_INSIGHTS_UNAVAILABLE', message,
          requestId: requestSecurity.getRequestId(request) } });
      }
    });
  }
  return router;
}
module.exports = { createPlayerInsightsRouter, playerInsightsEndpoints };
