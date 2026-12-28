"use strict";

const express = require("express");

const tournoEndpoints = [
  ["GET", "/api/v1/tourno/watch", "watch"],
  ["GET", "/api/v1/tourno/chat", "chat"],
  ["POST", "/api/v1/tourno/chat", "postChat"],
  ["GET", "/api/v1/tourno/event", "event"],
  ["GET", "/api/v1/tourno/room", "room"],
  ["POST", "/api/v1/tourno/command", "command"],
  ["GET", "/api/v1/tourno/reports", "reports"],
  ["POST", "/api/v1/tourno/reports", "publish"],
];

function createHundoTournoRouter({ requestSecurity, service, getActor, platformAuthorization, nowMs }) {
  const router = express.Router();
  for (const name of ["assignRequestId", "securityHeaders", "credentialedCors",
    "requireAllowedOrigin", "requireJson", "requireCompatibleFetchMetadata"]) {
    router.use(requestSecurity[name]);
  }
  router.use(express.json({ limit: "16kb", strict: true }));

  for (const [method, path, action] of tournoEndpoints) {
    if (action === "watch") {
      // Public projection only. Never accept a room code, actor or seat.
      router.get(path, (request, response) => {
        response.set("Cache-Control", "no-store").json({
          data: service.watch(), meta: { requestId: requestSecurity.getRequestId(request), serverNowMs: nowMs() },
        });
      });
      continue;
    }
    const reading = method === "GET";
    router[method.toLowerCase()](path,
      reading ? requestSecurity.authenticateBootstrap : requestSecurity.authenticateUnsafe,
      (request, response) => {
        const session = reading
          ? requestSecurity.getSessionBootstrap(request)
          : requestSecurity.getAuthenticatedSession(request);
        const actor = getActor(session);
        if (action === "publish" || action === "reports") {
          try { platformAuthorization.requireAdministrator(session); }
          catch { throw Object.assign(new Error("Only platform administrators can manage game reports."),
            { code: "TOURNO_ADMIN_REQUIRED", status: 403 }); }
        }
        const data = action === "reports" ? service.reports(actor)
          : action === "publish" ? service.publish(actor, request.body)
          : action === "event" ? service.event(actor)
          : action === "chat" ? service.chat(actor, request.query.code)
          : action === "postChat" ? service.postChat(actor, request.body, request.get("idempotency-key"))
          : action === "room" ? service.room(actor, request.query.code)
          : service.command(actor, request.body);
        response.set("Cache-Control", "private, no-store").json({
          data, meta: { requestId: requestSecurity.getRequestId(request), serverNowMs: nowMs() },
        });
      });
  }
  router.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    const known = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 &&
      /^TOURNO_/.test(error.code);
    const status = known ? error.status : error.type === "entity.parse.failed" ? 400
      : error.type === "entity.too.large" ? 413 : 503;
    response.status(status).set("Cache-Control", "private, no-store").json({ error: {
      code: known ? error.code : status === 503 ? "TOURNO_UNAVAILABLE" : "TOURNO_INPUT_INVALID",
      message: known ? error.message : status === 503 ? "Hundo Tourno is temporarily unavailable." : "Invalid request.",
      requestId: requestSecurity.getRequestId(request),
    } });
  });
  return router;
}

module.exports = { createHundoTournoRouter, tournoEndpoints };
