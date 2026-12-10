"use strict";

const { scoringCategories, playerScoringDetails, teamScoringDetails } = require("./dailyScoring");
const { CLASSIC_VERSION, capBonusRatePercent, dailyTeamScore } = require("./dailyTeamScore");
const { winnerComment } = require("./dailyWinnerComments");
const { auctionRules } = require("./dailySchedule");
const { roomColour } = require("./dailyRoomIdentity");

const MINUTE = 60_000;
const MINUTE_FLOOR_VERSION = "minute-floor-v1";
const RULES = Object.freeze({ cap: 100, minBid: 1, lotSeconds: 120, forwards: 3, defense: 2, extras: 2 });
const ROSTER_SIZE = RULES.forwards + RULES.defense + RULES.extras;
const FORWARDS = new Set(["F", "C", "L", "R", "LW", "RW"]);
const iso = (value) => new Date(value).toISOString();
const auctionEnd = (room) => {
  const end = room.practiceEndsAt ?? room.plannedAuctionEndsAt ?? (room.scheduledStartsAt === undefined ? room.firstGameAt
    : Math.min(room.firstGameAt, room.scheduledStartsAt + auctionRules(room).minutes * MINUTE));
  const start = room.biddingStartsAt ?? room.scheduledStartsAt;
  return room.finished || room.closed || room.void || start === undefined ? end
    : Math.min(end, start + auctionRules(room).minutes * MINUTE);
};
const auctionStart = (room) => room.scheduledStartsAt ?? auctionEnd(room) - auctionRules(room).minutes * MINUTE;
const lotEnd = (room, lot) => room.finished || room.closed || room.void ? lot.endsAt : Math.min(lot.endsAt, auctionEnd(room));
const biddingVersion = (room) => room.biddingVersion === MINUTE_FLOOR_VERSION ? MINUTE_FLOOR_VERSION : "classic";
const biddingStart = (room) => room.biddingStartsAt ?? auctionStart(room);
const minimumInterval = (room) => room.auctionFormat === "rapid" ? MINUTE / 2 : MINUTE;
const nominationMinimum = (room, now) => biddingVersion(room) === MINUTE_FLOOR_VERSION
  ? RULES.minBid + Math.floor(Math.max(0, now - biddingStart(room)) / minimumInterval(room)) : RULES.minBid;
const lotMinimum = (room, lot) => biddingVersion(room) === MINUTE_FLOOR_VERSION
  ? lot.minimumBid ?? RULES.minBid : RULES.minBid;

function reject(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function requireActor(actor) {
  if (typeof actor?.id !== "string" || !actor.id || typeof actor.name !== "string" || !actor.name) {
    reject(401, "DAILY_SIGN_IN_REQUIRED", "Sign in to participate in Hundo Daily.");
  }
}

function earlyClosureAt(room, now) {
  // Removing nonparticipants cannot retroactively move the auction's close.
  if (Number.isSafeInteger(room.participationClosedAt)) return room.participationClosedAt;
  if (Number.isSafeInteger(room.earlyClosureAt)) return room.earlyClosureAt;
  if (!room.members.length || !room.lots?.length) return null;
  const signed = new Map(room.members.map(({ id }) => [id, { count: 0, spent: 0 }]));
  let completedAt = 0;
  for (const lot of room.lots) {
    // Every active lot must settle first: its frozen minimum can still be cheap,
    // and losing bids release their reserved dollars and roster slots.
    if (lotEnd(room, lot) > now) return null;
    const winner = winningBid(lot);
    const team = signed.get(winner.userId);
    team.count++;
    team.spent += winner.amount;
    completedAt = Math.max(completedAt, lotEnd(room, lot));
  }
  if ([...signed.values()].every(team => team.count === ROSTER_SIZE)) return completedAt;
  // Historical terminal rooms without a saved early close retain their old timing.
  if (room.finished || room.closed || room.void) return null;
  completedAt = Math.max(completedAt, auctionStart(room));
  for (const { count, spent } of signed.values()) {
    if (count === ROSTER_SIZE) continue;
    const maxAmount = RULES.cap - spent - (ROSTER_SIZE - count - 1) * RULES.minBid;
    if (biddingVersion(room) !== MINUTE_FLOOR_VERSION) {
      if (maxAmount >= RULES.minBid) return null;
    } else {
      // The rising floor uses the format's interval. This is the first instant
      // it exceeds the legal bid, independently of when a poll observes it.
      completedAt = Math.max(completedAt, biddingStart(room) + Math.max(0, maxAmount) * minimumInterval(room));
    }
  }
  return completedAt <= now && completedAt < auctionEnd(room) ? completedAt : null;
}

function phase(room, now) {
  if (room.closed) return "closed";
  if (room.void) return "void";
  if (insufficientParticipationAt(room, now) !== null) return "void";
  if (room.finished) return "finished";
  if (now >= auctionEnd(room) || earlyClosureAt(room, now) !== null) return "locked";
  if (now >= auctionStart(room)) return "auction";
  return "waiting";
}

function summary(room, actor, now) {
  room = projectAuctionParticipants(room, now);
  const currentPhase = phase(room, now);
  const insufficient = insufficientParticipationAt(room, now) !== null;
  return {
    id: room.id, name: room.name, capacity: room.capacity, memberCount: room.members.length,
    outlineColour: roomColour(room), creationOrdinal: room.creationOrdinal ?? null,
    biddingVersion: biddingVersion(room),
    auctionFormat: room.auctionFormat ?? "standard", auctionDurationMinutes: auctionRules(room).minutes,
    playerAuctionSeconds: auctionRules(room).seconds,
    scoringVersion: room.scoringVersion ?? CLASSIC_VERSION, capBonusRatePercent: capBonusRatePercent(room),
    allowSpectatorChat: room.allowSpectatorChat === true,
    joined: room.members.some((member) => member.id === actor?.id),
    commissionerId: room.commissionerId, commissionerName: [...room.members, ...(room.nonparticipants || [])].find(member => member.id === room.commissionerId)?.name ?? null,
    date: room.date, firstGameAt: iso(room.firstGameAt),
    mode: room.mode ?? "scheduled", auctionStartsAt: iso(auctionStart(room)),
    auctionEndsAt: iso(Math.min(auctionEnd(room), earlyClosureAt(room, now) ?? Infinity)), phase: currentPhase,
    winners: currentPhase === "void" || insufficient ? [] : (room.winners || []).map(winner => ({ ...winner, comment: winnerComment(room, winner) })),
    ...(["locked", "finished"].includes(currentPhase) ? { leaders: roomLeaders(room, now) } : {}),
    ...(insufficient || room.voidReason === "insufficient_participation" ? { voidReason: "insufficient_participation" } : {}),
    canClose: currentPhase !== "closed" && (actor?.isAdmin === true ||
      (actor?.id === room.commissionerId && (currentPhase === "finished" || currentPhase === "void"))),
  };
}

function winningBid(lot) {
  // Array order is commit order, including requests made in the same millisecond.
  return lot.bids.reduce((winner, bid) => bid.amount > winner.amount ? bid : winner);
}

function projectAuctionParticipants(room, now) {
  // Historical results stay intact. Only an auction reaching its close can
  // remove a joined manager, after every pending award is known.
  if (room.finished || room.closed || room.void) return room;
  // Scheduled rooms which were already solo at the start never had an auction
  // to finish. Preserve their existing start-time cancellation and audit data.
  if (room.mode !== "practice" && !Number.isSafeInteger(room.participationClosedAt) &&
      new Set(room.members.map(member => member.id)).size < 2) return room;
  const end = Math.min(auctionEnd(room), earlyClosureAt(room, now) ?? Infinity);
  if (now < end || room.lots.some(lot => lotEnd(room, lot) > now)) return room;
  const funded = new Set(room.lots.filter(lot => lot.bids.length)
    .map(winningBid).filter(bid => bid.amount > 0).map(bid => bid.userId));
  const removed = room.members.filter(member => !funded.has(member.id));
  if (!removed.length) return room;
  return { ...room, members: room.members.filter(member => funded.has(member.id)),
    nonparticipants: [...(room.nonparticipants || []), ...removed], participationClosedAt: end };
}

function removeNonparticipants(room, now) {
  const projected = projectAuctionParticipants(room, now);
  if (projected === room) return false;
  room.members = projected.members;
  // Preserve the former membership as internal audit data, not as competitors.
  room.nonparticipants = projected.nonparticipants;
  room.participationClosedAt = projected.participationClosedAt;
  return true;
}

function insufficientParticipationAt(room, now) {
  if (room.void || (room.closed && !room.finished)) return null;
  // Practice remains usable immediately after creation. Scheduled rooms must
  // have competition at the start; a late join cannot revive a solo room.
  if (!room.finished && !Number.isSafeInteger(room.participationClosedAt) && room.mode !== "practice" && now >= auctionStart(room) &&
      new Set(room.members.map(member => member.id)).size < 2) return auctionStart(room);
  const end = Math.min(auctionEnd(room), earlyClosureAt(room, now) ?? Infinity);
  // A manager can still join or win a pending lot until every auction has ended.
  if (!room.finished && (now < end || room.lots.some(lot => lotEnd(room, lot) > now))) return null;
  const settledAt = room.finished ? (Number.isSafeInteger(room.finishedAt) ? room.finishedAt : Infinity) : now;
  const members = new Set(room.members.map(member => member.id)), drafted = new Set();
  for (const lot of room.lots) {
    if (lotEnd(room, lot) > settledAt || !lot.bids.length) continue;
    const winner = winningBid(lot);
    if (members.has(winner.userId)) drafted.add(winner.userId);
  }
  return drafted.size < 2 ? end : null;
}

function voidInsufficientParticipation(room, now) {
  if (room.finished || room.closed || room.void) return false;
  const at = insufficientParticipationAt(room, now);
  if (at === null) return false;
  room.void = true;
  room.voidAt = at;
  room.voidReason = "insufficient_participation";
  room.winners = [];
  room.scores = {};
  return true;
}

function analyzeRoom(room, players, now) {
  const byId = new Map(players.map((player) => [player.id, player]));
  const teams = new Map(room.members.map((member) => [member.id,
    { roster: [], commitments: [], spent: 0, reserved: 0, pointsHundredths: 0 }]));
  for (const lot of room.lots) {
    const player = byId.get(lot.playerId);
    if (now >= lotEnd(room, lot)) {
      const winner = winningBid(lot);
      const team = teams.get(winner.userId);
      const pointsHundredths = room.scores[lot.playerId] ?? 0;
      team.roster.push({ ...player, price: winner.amount, points: pointsHundredths / 100,
        ...playerScoringDetails(room, lot.playerId) });
      team.spent += winner.amount;
      team.pointsHundredths += pointsHundredths;
    } else if (!room.void) {
      for (const bid of lot.bids) {
        const team = teams.get(bid.userId);
        team.commitments.push(player);
        team.reserved += bid.amount;
      }
    }
  }
  return teams;
}

const CAP_MESSAGE = "Keep every active bid covered and at least $1 for each unfilled slot.";
const ROSTER_MESSAGE = "Your signed players and active bids must fit three forward, two defense, and two extra slots.";
function bidLimit(team, position) {
  const committed = [...team.roster, ...team.commitments];
  const total = committed.length + 1;
  const forwards = committed.filter((player) => FORWARDS.has(player.position)).length + Number(FORWARDS.has(position));
  const defense = total - forwards;
  const extras = total - Math.min(forwards, RULES.forwards) - Math.min(defense, RULES.defense);
  if (total > ROSTER_SIZE || extras > RULES.extras) return { maxAmount: 0, reason: ROSTER_MESSAGE };
  const minimumToFinish = (ROSTER_SIZE - total) * RULES.minBid;
  const maxAmount = RULES.cap - team.spent - team.reserved - minimumToFinish;
  return maxAmount < RULES.minBid ? { maxAmount: 0, reason: CAP_MESSAGE } : { maxAmount, reason: null };
}

function roomLeaders(room, now) {
  const totals = new Map(room.members.map(member => [member.id, { ...member, raw: 0, spent: 0 }]));
  for (const lot of room.lots) {
    if (lotEnd(room, lot) > now || !lot.bids.length) continue;
    const winner = winningBid(lot), team = totals.get(winner.userId);
    if (!team) continue;
    team.spent += winner.amount;
    team.raw += room.scores[lot.playerId] ?? 0;
  }
  const scores = [...totals.values()].map(({ id, name, raw, spent }) => ({ id, name, points: dailyTeamScore(room, raw, spent).points }));
  const high = Math.max(...scores.map(member => member.points));
  return scores.filter(member => member.points === high);
}

function settleUncontested(room, slate, now) {
  if (phase(room, now) !== "auction") return false;
  const active = room.lots.filter(lot => lotEnd(room, lot) > now);
  if (!active.length) return false;
  // Releasing a losing reservation can free cap or a position before another
  // lot expires. Use that maximum future availability when checking rivals.
  const projected = { ...room, lots: room.lots.map(lot => ({ ...lot, endsAt: Math.min(lot.endsAt, now) })) };
  const teams = analyzeRoom(projected, slate.players, now);
  const byId = new Map(slate.players.map(player => [player.id, player]));
  for (const lot of active) {
    const winner = winningBid(lot), player = byId.get(lot.playerId);
    if (!player) return false;
    for (const [id, team] of teams) {
      // Every submitted bid is binding and cannot be raised. Equal later bids
      // lose the commit-order tie, so only a strictly higher legal bid competes.
      if (lot.bids.some(bid => bid.userId === id)) continue;
      if (bidLimit(team, player.position).maxAmount > winner.amount) return false;
    }
  }
  for (const team of teams.values()) {
    if (team.roster.length === ROSTER_SIZE) continue;
    // Losing reservations must not conceal a manager who still needs players.
    const remaining = Math.max(bidLimit(team, "F").maxAmount, bidLimit(team, "D").maxAmount);
    if (remaining >= nominationMinimum(room, now)) return false;
  }
  for (const lot of active) {
    lot.scheduledEndsAt = lot.endsAt;
    lot.endsAt = now;
    lot.settledEarly = "uncontested";
  }
  room.earlyClosureAt = now;
  return true;
}

function roomView(room, slate, actor, now) {
  room = projectAuctionParticipants(room, now);
  const detail = { ...summary(room, actor, now), rules: { ...RULES, lotSeconds: auctionRules(room).seconds }, scoringCategories };
  // A closed room's display must not continue increasing after its last legal bid.
  const minimumTime = Math.min(now, Date.parse(detail.auctionEndsAt) - 1,
    room.closedAt ?? Infinity, room.voidAt ?? Infinity);
  detail.nominationMinimum = nominationMinimum(room, minimumTime);
  detail.nominationMinimumIntervalMs = minimumInterval(room);
  detail.nominationMinimumIncreasesAt = detail.biddingVersion === MINUTE_FLOOR_VERSION &&
    ["waiting", "auction"].includes(detail.phase)
    ? iso(biddingStart(room) + detail.nominationMinimum * minimumInterval(room)) : null;
  const closed = { maxAmount: 0, reason: "Bidding is closed." };
  detail.bidLimits = { F: closed, D: closed };
  if (room.closed) return { ...detail, winners: [], members: [], availablePlayers: [], auctions: [] };
  const teams = analyzeRoom(room, slate.players, room.voidAt ?? now);
  if (["waiting", "auction"].includes(detail.phase)) {
    const mine = teams.get(actor?.id);
    const join = { maxAmount: 0, reason: "Join this room before bidding." };
    detail.bidLimits = mine ? { F: bidLimit(mine, "F"), D: bidLimit(mine, "D") } : { F: join, D: join };
  }
  const byId = new Map(slate.players.map((player) => [player.id, player]));
  const nominated = new Set(room.lots.map((lot) => lot.playerId));
  return {
    ...detail,
    games: (slate.games ?? []).filter(game => game.awayTeam && game.homeTeam && (!slate.selectionVersion || !game.excluded))
      .map(({ id, awayTeam, homeTeam, startsAtMs, gameState }) => ({ id, awayTeam, homeTeam,
        startsAtMs: Number.isSafeInteger(startsAtMs) && startsAtMs >= 0 ? startsAtMs : null,
        gameState: ["FUT", "PRE", "LIVE", "CRIT", "FINAL", "OFF"].includes(gameState) ? gameState : null, statsCollected: false })),
    members: room.members.map(({ id, name }) => {
      const { roster, spent, reserved, pointsHundredths } = teams.get(id);
      const mine = id === actor?.id;
      return { id, name, roster, spent, reserved: mine ? reserved : null, remainingCap: RULES.cap - spent,
        availableCap: mine ? RULES.cap - spent - reserved : null, ...dailyTeamScore(room, pointsHundredths, spent), ...teamScoringDetails(roster) };
    }),
    availablePlayers: ["waiting", "auction"].includes(detail.phase) ? slate.players.filter((player) => !player.ineligible && !nominated.has(player.id)) : [],
    auctions: room.lots.filter((lot) => detail.phase !== "void" && now < lotEnd(room, lot)).map((lot) => ({
      ...byId.get(lot.playerId), bidCount: lot.bids.length, endsAt: iso(lotEnd(room, lot)),
      minimumBid: lotMinimum(room, lot),
      ownBid: lot.bids.find((bid) => bid.userId === actor?.id)?.amount ?? null,
    })),
  };
}

function placeBid(room, slate, actor, playerId, amount, now) {
  if (!room.members.some((member) => member.id === actor.id)) reject(403, "DAILY_MEMBERSHIP_REQUIRED", "Join this room before bidding.");
  if (!Number.isSafeInteger(amount) || amount < RULES.minBid || amount > RULES.cap) {
    reject(400, "DAILY_BID_AMOUNT", "Enter a whole-dollar bid from $1 to $100.");
  }
  const lot = room.lots.find((entry) => entry.playerId === playerId);
  const previous = lot?.bids.find((bid) => bid.userId === actor.id);
  if (previous && previous.amount === amount) return;
  if (phase(room, now) !== "auction") reject(409, "DAILY_AUCTION_INACTIVE", "Bidding is closed.");
  const player = slate.players.find((entry) => entry.id === playerId);
  if (!player || player.ineligible) reject(400, "DAILY_INELIGIBLE_PLAYER", "Choose a player from this room’s slate.");
  if (lot && now >= lotEnd(room, lot)) reject(409, "DAILY_PLAYER_SIGNED", "This player has already signed.");
  if (previous) reject(409, "DAILY_BID_BINDING", "Your bid on this player is already binding.");

  const minimumBid = lot ? lotMinimum(room, lot) : nominationMinimum(room, now);
  if (amount < minimumBid) {
    reject(409, "DAILY_BID_MINIMUM", lot
      ? `This player’s auction has a $${minimumBid} minimum bid.`
      : `New player auctions now start at $${minimumBid}. Enter at least $${minimumBid}.`);
  }

  const team = analyzeRoom(room, slate.players, now).get(actor.id);
  const limit = bidLimit(team, player.position);
  if (amount > limit.maxAmount) {
    if (limit.reason === ROSTER_MESSAGE) reject(409, "DAILY_ROSTER_LIMIT", ROSTER_MESSAGE);
    reject(409, "DAILY_CAP_LIMIT", CAP_MESSAGE);
  }
  const offer = { userId: actor.id, amount };
  if (lot) lot.bids.push(offer);
  else {
    // Capture the room clock only after a valid nomination. Later NHL schedule
    // changes may shorten the auction, but must not change this bidding clock.
    if (biddingVersion(room) === MINUTE_FLOOR_VERSION && room.biddingStartsAt === undefined) {
      room.biddingStartsAt = auctionStart(room);
    }
    room.lots.push({ playerId, nominatedAt: now, minimumBid,
      endsAt: Math.min(now + auctionRules(room).seconds * 1000, auctionEnd(room)), bids: [offer] });
  }
  settleUncontested(room, slate, now);
}

function scoreRoom(room, pointsByPlayerId, final, voided, now) {
  // Preserve historical terminal records. When an active legacy room reaches
  // its hard limit, normal scoring persists the same clipped lots that GETs see.
  if (!room.finished && !room.closed && !room.void) {
    const deadline = auctionEnd(room);
    if (deadline < auctionEnd({ ...room, finished: true })) {
      if (room.practiceEndsAt !== undefined) room.practiceEndsAt = deadline;
      else room.plannedAuctionEndsAt = deadline;
    }
    for (const lot of room.lots) {
      const end = lotEnd(room, lot);
      if (end < lot.endsAt) { lot.scheduledEndsAt ??= lot.endsAt; lot.endsAt = end; }
    }
  }
  removeNonparticipants(room, now);
  if (voidInsufficientParticipation(room, now)) return;
  if (phase(room, now) !== "locked") return;
  if (final && voided) {
    room.void = true;
    room.voidAt = now;
    room.scores = {};
    return;
  }
  if (!pointsByPlayerId || typeof pointsByPlayerId !== "object" || Array.isArray(pointsByPlayerId)) {
    throw new TypeError("Daily scoring requires a player points map.");
  }
  for (const lot of room.lots) {
    const points = pointsByPlayerId[lot.playerId];
    if (Number.isSafeInteger(points)) room.scores[lot.playerId] = points;
    else if (final || points !== undefined) throw new TypeError("Daily scoring lacks a valid signed player total.");
  }
  if (final) {
    const totals = new Map(room.members.map(({ id }) => [id, { raw: 0, spent: 0 }]));
    for (const lot of room.lots) {
      const { userId, amount } = winningBid(lot);
      const team = totals.get(userId);
      team.raw += room.scores[lot.playerId];
      team.spent += amount;
    }
    const scores = new Map([...totals].map(([id, { raw, spent }]) => [id, dailyTeamScore(room, raw, spent).points]));
    let highest = -Infinity;
    for (const points of scores.values()) highest = Math.max(highest, points);
    room.winners = room.members.filter(({ id }) => scores.get(id) === highest)
      .map(({ id, name }) => ({ id, name, points: highest }));
    room.finished = true;
    room.finishedAt = now;
  }
}

module.exports = { MINUTE, MINUTE_FLOOR_VERSION, ROSTER_SIZE, auctionStart, auctionEnd, earlyClosureAt, insufficientParticipationAt, voidInsufficientParticipation, projectAuctionParticipants, removeNonparticipants, settleUncontested, reject, requireActor, phase, summary, roomView, placeBid, scoreRoom };
