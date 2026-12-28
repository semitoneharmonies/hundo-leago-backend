"use strict";

const { reject, roomView } = require("./dailyRoom");
const { winnerComment } = require("./dailyWinnerComments");
const { isDailyGuest } = require("./dailyGuest");

const LEADERBOARD_SORTS = new Set(["username", "wins", "participations", "winPercentage", "averageTeamSalary"]);
function validateLeaderboardQuery(query = {}) {
  const sort = query.sort ?? "wins", direction = query.direction ?? "desc";
  if (Object.keys(query).some(key => !["sort", "direction"].includes(key)) ||
      !LEADERBOARD_SORTS.has(sort) || !["asc", "desc"].includes(direction)) {
    reject(400, "DAILY_LEADERBOARD_QUERY", "Choose a leaderboard column and sort direction.");
  }
  return { sort, direction };
}
function validateHistoryQuery(query = {}) {
  const integer = (value, fallback) => value === undefined ? fallback
    : typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN;
  const limit = integer(query.limit, 20), offset = integer(query.offset, 0);
  if (Object.keys(query).some(key => !["limit", "offset"].includes(key)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) {
    reject(400, "DAILY_HISTORY_QUERY", "Choose a history page of 1 to 50 rooms.");
  }
  return { limit, offset };
}

function username(member, names) {
  return names.get(member.id) || member.name;
}
function finishedAt(room) {
  return Number.isSafeInteger(room.finishedAt) ? new Date(room.finishedAt).toISOString() : null;
}
function historySummary(room, names) {
  return { id: room.id, name: room.name, date: room.date, mode: room.mode ?? "scheduled",
    finishedAt: finishedAt(room), memberCount: room.members.length, archived: room.closed === true,
    winners: room.winners.map(winner => ({ ...winner, name: username(winner, names), comment: winnerComment(room, winner) })) };
}
function historyRoom(room, slate, names, now) {
  // The ordinary room endpoint continues to hide closed rooms. This separate
  // archive projection exposes final results only, never reopens stored play.
  const view = roomView({ ...room, closed: false }, slate, null, room.finishedAt ?? now);
  return { ...view, ...historySummary(room, names), phase: "finished", joined: false, canJoin: false, canClose: false,
    commissionerName: names.get(room.commissionerId) || view.commissionerName,
    availablePlayers: [], auctions: [],
    members: view.members.map(member => ({ ...member, name: username(member, names) })) };
}
function leaderboard(rooms, names, { sort, direction }) {
  const totals = new Map();
  for (const room of rooms) {
    const salaries = new Map(room.members.map(member => [member.id, 0]));
    for (const lot of room.lots) {
      // Finalized rooms contain only settled lots; the earliest equal bid wins.
      const winner = lot.bids.reduce((a, b) => b.amount > a.amount ? b : a);
      salaries.set(winner.userId, salaries.get(winner.userId) + winner.amount);
    }
    const winners = new Set(room.winners.map(winner => winner.id));
    for (const member of room.members) {
      if (isDailyGuest(member.id)) continue;
      if (!totals.has(member.id)) totals.set(member.id, { userId: member.id, username: username(member, names), wins: 0, participations: 0, salary: 0 });
      const entry = totals.get(member.id);
      entry.wins += Number(winners.has(member.id));
      entry.participations++;
      entry.salary += salaries.get(member.id);
    }
  }
  const entries = [...totals.values()].map(({ salary, ...entry }) => ({ ...entry,
    winPercentage: Math.round(entry.wins * 10000 / entry.participations) / 100,
    averageTeamSalary: Math.round(salary * 100 / entry.participations) / 100 }));
  const nameOrder = (a, b) => a.username.localeCompare(b.username, "en", { sensitivity: "base" }) || a.userId.localeCompare(b.userId);
  entries.sort((a, b) => {
    const value = sort === "username" ? a.username.localeCompare(b.username, "en", { sensitivity: "base" }) : a[sort] - b[sort];
    return value * (direction === "asc" ? 1 : -1) || nameOrder(a, b);
  });
  return { entries: entries.slice(0, 10), totalParticipants: entries.length, sort, direction };
}

module.exports = { validateLeaderboardQuery, validateHistoryQuery, historySummary, historyRoom, leaderboard };
