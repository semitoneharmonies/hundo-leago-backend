"use strict";

// An inbox win survives a sidecar refinalization. Read its original event time
// only when it proves the same room result; never backfill or rewrite history.
function createDailyWinAnnouncementReader({ database, clock = Date.now }) {
  const find = database.prepare(`SELECT created_at_ms,delivered_at_ms,message_data_json
    FROM notifications WHERE user_id=? AND event_type='daily_room_won' AND deduplication_key=?
      AND related_feature='daily' AND related_record_id=? AND league_id IS NULL
      AND delivery_status='delivered'`);
  return function firstWinAnnouncementAt(room) {
    const now = clock();
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(room?.finishedAt) || room.finishedAt < 0 ||
      typeof room.id !== "string" || !room.id || typeof room.name !== "string" || !room.name ||
      !Array.isArray(room.winners) || !room.winners.length ||
      room.winners.some(winner => typeof winner?.id !== "string" || !winner.id || !Number.isFinite(winner.points)) ||
      new Set(room.winners.map(winner => winner.id)).size !== room.winners.length) return null;
    const earliestPossible = Number.isSafeInteger(room.createdAtMs) ? Math.max(0, room.createdAtMs) : 0;
    let first = null;
    for (const winner of room.winners) {
      const rows = find.all(winner.id, `daily:won:${room.id}:${winner.id}`, room.id);
      if (rows.length !== 1) continue;
      const row = rows[0], at = row.created_at_ms;
      if (!Number.isSafeInteger(at) || at < earliestPossible || at > room.finishedAt || at > now ||
        !Number.isSafeInteger(row.delivered_at_ms) || row.delivered_at_ms < at || row.delivered_at_ms > now) continue;
      let data;
      try { data = JSON.parse(row.message_data_json); } catch { continue; }
      if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).sort().join(",") !== "points,roomId,roomName,tied,winnerCount" ||
        data.roomId !== room.id || data.roomName !== room.name || data.points !== winner.points ||
        data.tied !== (room.winners.length > 1) || data.winnerCount !== room.winners.length) continue;
      first = first === null ? at : Math.min(first, at);
    }
    return first;
  };
}

module.exports = { createDailyWinAnnouncementReader };
