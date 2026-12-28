const express = require("express");
const { createDailyGuestAccess, guestEndpoints, sessionEndpoints } = require("./dailyGuestAccess");

const base = "/api/v1/daily";
const endpoints = [
  ["GET", base + "/recent-winners", "recentWinners"],
  ["GET", base + "/leaderboard", "leaderboard"],
  ["GET", base + "/history", "history"],
  ["GET", base + "/history/:roomId", "historyRoom"],
  ["GET", base + "/notifications", "notifications"],
  ["POST", base + "/notifications/read", "readNotifications"],
  ["POST", base + "/notifications/delete", "deleteNotifications"],
  ["GET", base + "/notification-settings", "notificationSettings"],
  ["POST", base + "/notification-settings", "updateNotificationSettings"],
  ["GET", base + "/rooms", "lobby"],
  ["GET", base + "/rooms/:roomId", "room"],
  ["GET", base + "/rooms/:roomId/chat", "chat"],
  ["POST", base + "/rooms/:roomId/chat", "postChat"],
  ["POST", base + "/rooms/:roomId/chat/reactions", "reactToChat"],
  ["GET", base + "/reminders", "reminders"],
  ["GET", base + "/profile", "profile"],
  ["POST", base + "/profile", "updateProfile"],
  ["POST", base + "/rooms", "create"],
  ["POST", base + "/rooms/:roomId/join", "join"],
  ["POST", base + "/rooms/:roomId/bids", "bid"],
  ["POST", base + "/rooms/:roomId/close", "closeRoom"],
];

const guestRoutes = guestEndpoints(endpoints);

function createHundoDailyRouter({ requestSecurity, service, getActor, nowMs, playerDetails = null, guestAccess = null }) {
  const router = express.Router();
  for (const name of ["assignRequestId", "securityHeaders", "credentialedCors",
    "requireAllowedOrigin", "requireJson", "requireCompatibleFetchMetadata"]) {
    router.use(requestSecurity[name]);
  }
  router.use(express.json({ limit: "4kb", strict: true }));

  const guests = guestAccess && createDailyGuestAccess(guestAccess, service);
  if (guests) for (const [method, path] of sessionEndpoints) {
    router[method.toLowerCase()](path, (request, response) => {
      const data = guests.session(request, response);
      response.set("Cache-Control", "private, no-store").json({
        data, meta: { requestId: requestSecurity.getRequestId(request), serverNowMs: nowMs() },
      });
    });
  }
  for (const [method, path, action] of guests ? [...endpoints, ...guestRoutes] : endpoints) {
    const reading = method === "GET";
    const guest = path.startsWith(base + "/guest/");
    const accountAuth = reading ? requestSecurity.authenticateBootstrap : requestSecurity.authenticateUnsafe;
    router[method.toLowerCase()](path,
      ...(guest ? [] : [accountAuth]),
      async (request, response, next) => {
        try {
          const actor = guest ? guests.actor(request, response, action)
            : getActor(reading ? requestSecurity.getSessionBootstrap(request) : requestSecurity.getAuthenticatedSession(request));
          const data = await service[action]({
            actor, roomId: request.params.roomId,
            input: request.body, query: request.query, requestId: request.get("idempotency-key"),
          });
          // Rank the response using the same current-season stats as the player cards.
          // Neither the details nor the display order belong in the saved slate.
          if (data.room && playerDetails && action !== "historyRoom") data.room = playerDetails.project(data.room);
          if (data.room?.availablePlayers?.length > 1 && service.orderPlayerPool) {
            data.room.availablePlayers = await service.orderPlayerPool(data.room.date, data.room.availablePlayers);
          }
          response.set("Cache-Control", "private, no-store").json({
            data, meta: { requestId: requestSecurity.getRequestId(request), serverNowMs: nowMs() },
          });
        } catch (error) { next(error); }
      });
  }
  router.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    const known = Number.isInteger(error.status) && /^DAILY_/.test(error.code);
    const status = known ? error.status : error.type === "entity.parse.failed" ? 400 : error.type === "entity.too.large" ? 413 : 503;
    response.status(status).set("Cache-Control", "no-store").json({ error: {
      code: known ? error.code : status === 503 ? "DAILY_UNAVAILABLE" : "DAILY_INPUT_INVALID",
      message: known ? error.message : status === 503 ? "Hundo Daily is temporarily unavailable. Try again shortly." : "Invalid request.",
      requestId: requestSecurity.getRequestId(request),
    } });
  });
  return router;
}

module.exports = { createHundoDailyRouter, dailyEndpoints: [...endpoints, ...guestRoutes, ...sessionEndpoints] };
