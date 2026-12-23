import { auctionPaused, auctionSchedule, bidEditLimit, rosterSize, rulesFor, vacancies } from './rules.mjs';

const opening = auctionSchedule[0];
function splitOpening(room) {
  return !room.practice && !room.windows?.length && room.startedAt === opening.opensAt;
}

const slots = (rules, position) => position === 'F' ? rules.forwards : rules.defence;

function checkTime(now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid auction time.');
}

// Editing reuses the original slot and releases only that bid's reservation.
// Only the opening auction reserves the minimum bid for every unfilled spot.
function limit(team, position, previous = 0) {
  const { rules } = team;
  if (!team.canSpend) return 0;
  const open = vacancies(rules, team.F, team.D);
  if (!previous && !open.openFlex && !open['open' + position]) return 0;
  const remaining = rosterSize(rules) - team.F - team.D - (previous ? 0 : 1);
  const reserve = team.bank ? 0 : remaining * rules.minBid;
  const max = rules.budget - team.spent - team.reserved + previous - reserve;
  return max >= rules.minBid ? max : 0;
}

// Plan one offer against a temporary account. Further nominations in this
// batch see the actual reservation even if a bot is near its budget limit.
function botOffer(team, position, percent) {
  const max = limit(team, position);
  if (!max) return 0;
  const { budget, minBid } = team.rules;
  const target = Math.max(minBid, Math.round(budget * percent / 100));
  const ceiling = team.bank ? Math.max(minBid, Math.floor(max / 2)) : max;
  const amount = Math.min(target, ceiling);
  team.reserved += amount;
  team[position]++;
  return amount;
}

function inspect(room, players, now) {
  checkTime(now);
  const rules = rulesFor(room);
  const bank = room.windows?.at(-1);
  const { startedAt, endsAt } = bank ?? room;
  const done = new Set(bank?.done);
  const pool = new Map(players.map(player => [player.id, player]));
  const teams = new Map(room.members.map(({ id }) => [id, {
    roster: [], spent: 0, reserved: 0, F: 0, D: 0, editsLeft: bidEditLimit,
    rules, bank: Boolean(bank), canSpend: !bank,
  }]));
  const open = [];
  for (const lot of room.lots) {
    const { position, team: country } = pool.get(lot.playerId);
    // Every accepted change counts, including on expired lots and losing bids.
    for (const offer of lot.bids) teams.get(offer.memberId).editsLeft -= offer.edits ?? 0;
    if (now < lot.endsAt) {
      open.push(lot);
      for (const offer of lot.bids) {
        const team = teams.get(offer.memberId);
        team.reserved += offer.amount;
        team[position]++;
      }
    } else {
      // Insertion order breaks ties even when requests share a timestamp.
      const winner = lot.bids.reduce((best, next) => next.amount > best.amount ? next : best);
      const team = teams.get(winner.memberId);
      team.spent += winner.amount;
      // Finished countries free up positions, never dollars or player rights.
      if (!done.has(country)) team[position]++;
      const signing = { playerId: lot.playerId, price: winner.amount };
      if (lot.after == null) team.canSpend = true;
      else signing.after = lot.after;
      team.roster.push(signing);
    }
  }
  let phase = 'auction';
  if (startedAt == null || now < startedAt) phase = 'waiting';
  else if (now >= endsAt) {
    const funded = [...teams.values()].filter(team => team.spent > 0).length;
    phase = !bank && !room.practice && funded < 2 ? 'void' : 'locked';
  }
  const paused = phase === 'auction' && splitOpening(room) && auctionPaused(opening, now);
  return { teams, pool, open, phase, paused, endsAt, bank, rules };
}

export function auctionView(room, players, memberId, now) {
  const { teams, open, phase, paused, endsAt, pool, rules } = inspect(room, players, now);
  const self = teams.get(memberId);
  const canBid = self && phase === 'auction' && !paused;
  return {
    phase, paused, endsAt: endsAt ?? null,
    ...(splitOpening(room) ? { pauseAt: opening.pauseAt, resumesAt: opening.resumesAt } : {}),
    members: room.members.map(({ id, name, bot }) => {
      const { spent, roster } = teams.get(id);
      return { id, name, bot: Boolean(bot), spent, roster };
    }),
    lots: open.map(({ playerId, endsAt, bids }) => {
      const ownBid = bids.find(offer => offer.memberId === memberId)?.amount ?? null;
      const lot = { playerId, endsAt, bidCount: bids.length, ownBid };
      if (rules.flex != null && ownBid) {
        lot.maxEdit = canBid && self.editsLeft > 0 ? limit(self, pool.get(playerId).position, ownBid) : 0;
      }
      return lot;
    }),
    mine: {
      ...(rules.flex != null && self ? { editsLeft: Math.max(0, self.editsLeft) } : {}),
      reserved: self?.reserved ?? 0,
      available: self ? self.rules.budget - self.spent - self.reserved : 0,
      maxF: canBid ? limit(self, 'F') : 0,
      maxD: canBid ? limit(self, 'D') : 0,
    },
  };
}

function nominate(room, playerId, memberId, amount, now) {
  const bank = room.windows?.at(-1);
  const { bankLotSeconds, lotSeconds, flex } = rulesFor(room);
  let expiry = now + (bank ? bankLotSeconds : lotSeconds) * 1000;
  // Persist the actual signing instant once. A bid due exactly at midnight settles then.
  if (splitOpening(room) && now < opening.pauseAt && expiry > opening.pauseAt) {
    expiry += opening.resumesAt - opening.pauseAt;
  }
  const deadline = (bank ?? room).endsAt;
  if (flex != null && expiry > deadline) throw new Error('New players need 3 hours. Bid on a player already up for auction.');
  const endsAt = Math.min(expiry, deadline);
  const lot = { playerId, endsAt, bids: [{ memberId, amount }] };
  if (bank) lot.after = bank.after;
  return lot;
}

export function startAuction(room, players, now) {
  checkTime(now);
  if (room.startedAt != null || room.lots.length) throw new Error('This auction has already started.');
  const rules = rulesFor(room);
  const count = room.members.length;
  if (count < 2 || count > rules.managers || new Set(room.members.map(m => m.id)).size !== count) {
    throw new Error(`Start with 2 to ${rules.managers} different managers.`);
  }
  if (!room.practice && room.members.some(m => m.bot)) throw new Error('Bots are for practice only.');
  if (rules.minBid * rosterSize(rules) > rules.budget) throw new Error('The salary cap cannot cover a full roster.');
  if (players.length < count * rosterSize(rules) || new Set(players.map(p => p.id)).size !== players.length ||
      players.some(p => !['F', 'D'].includes(p.position)) ||
      ['F', 'D'].some(pos => players.filter(p => p.position === pos).length < count * slots(rules, pos))) {
    throw new Error(`Each manager needs ${rosterSize(rules)} skaters including ${rules.forwards} forwards and ${rules.defence} on defence.`);
  }
  room.startedAt = now;
  room.endsAt = splitOpening(room) ? opening.endsAt : now + rules.openingMinutes * 60_000;
  if (!room.practice) return;

  // Open one forward and one defender per bot, favouring distinct countries.
  const { teams } = inspect(room, players, now);
  const countries = new Set();
  for (const bot of room.members.filter(member => member.bot)) {
    for (const pos of ['F', 'D']) {
      const amount = botOffer(teams.get(bot.id), pos, 5 + room.lots.length);
      if (!amount) continue;
      const options = players.filter(p => p.position === pos && !room.lots.some(lot => lot.playerId === p.id));
      const player = options.find(p => !countries.has(p.team)) ?? options[0];
      countries.add(player.team);
      room.lots.push(nominate(room, player.id, bot.id, amount, now));
    }
  }
}

// One bot may compete on a new nomination. Its choice and price are independent
// of the manager's hidden offer and repeatable for a given nomination order.
function counterOffer(room, teams, position, lot) {
  const bots = room.members.filter(member => member.bot && limit(teams.get(member.id), position));
  const index = room.lots.length;
  if (!bots.length || index % 3 === 0) return;
  const bot = bots[index % bots.length];
  const amount = botOffer(teams.get(bot.id), position, 3 + (index * 7) % 10);
  lot.bids.push({ memberId: bot.id, amount });
}

function close(room, now) {
  const bank = room.windows?.at(-1);
  const current = bank ?? room;
  current.endsAt = now;
  for (const lot of room.lots) {
    if (lot.after === bank?.after) lot.endsAt = Math.min(lot.endsAt, now);
  }
}

export function bid(room, players, memberId, playerId, amount, now) {
  const { teams, pool, phase, paused, bank, rules } = inspect(room, players, now);
  if (paused) throw new Error('Bidding is paused until 10 am Vancouver time.');
  if (phase !== 'auction') throw new Error('Bidding is closed.');
  const team = teams.get(memberId);
  if (!team || room.members.find(m => m.id === memberId).bot) throw new Error('Join this auction before bidding.');
  if (!team.canSpend) throw new Error('Only managers who signed an opening player can bid on replacements.');
  const player = pool.get(playerId);
  if (!player) throw new Error('Choose a player from this tournament.');
  if (!Number.isSafeInteger(amount) || amount < rules.minBid || amount > rules.budget) {
    throw new Error(`Bid in whole dollars from $${rules.minBid} to $${rules.budget}.`);
  }
  const lot = room.lots.find(entry => entry.playerId === playerId);
  if (lot && now >= lot.endsAt) throw new Error('This player has already signed.');
  if (bank && (!bank.eligible.includes(playerId) || bank.done.includes(player.team))) {
    throw new Error('This player is not eligible in this replacement auction.');
  }
  const previous = lot?.bids.find(offer => offer.memberId === memberId);
  if (previous?.amount === amount) return;
  if (previous && rules.flex == null) throw new Error('Your sealed bid is binding.');
  if (previous && team.editsLeft <= 0) throw new Error(`You have used all ${bidEditLimit} bid edits for this tournament.`);
  if (previous && amount < previous.amount) throw new Error('You can only raise an existing bid.');
  const max = limit(team, player.position, previous?.amount);
  if (bank && team.spent + team.reserved - (previous?.amount ?? 0) + amount > rules.budget) {
    throw new Error('Your cap space must cover every open bid.');
  }
  if (!max) {
    if (rules.flex) throw new Error(`Your players and open bids must fit ${rules.forwards} forwards, ${rules.defence} defenders and ${rules.flex} flex slots.`);
    const defenders = rules.defence === 1 ? '1 defender' : rules.defence + ' defenders';
    throw new Error(`Your players and open bids must fit ${rules.forwards} forwards and ${defenders}.`);
  }
  if (amount > max) throw new Error(`Cover each open bid and keep $${rules.minBid} per unfilled slot.`);
  if (previous) {
    // The new price joins the tie queue now. The clock and bid count stay put.
    lot.bids.splice(lot.bids.indexOf(previous), 1);
    lot.bids.push({ memberId, amount, edits: (previous.edits ?? 0) + 1 });
  } else if (lot) lot.bids.push({ memberId, amount });
  else {
    const entry = nominate(room, playerId, memberId, amount, now);
    if (room.practice) counterOffer(room, teams, player.position, entry);
    room.lots.push(entry);
  }
  // Keep the full edit window even if every roster has all its slots reserved.
  if (rules.flex == null && !bank && room.lots.length === room.members.length * rosterSize(rules)) close(room, now);
}

export function finishPractice(room, players, now, leaveOpen = false) {
  if (!room.practice || room.windows?.length) throw new Error('Only practice opening auctions can auto-fill.');
  if (inspect(room, players, now).phase !== 'auction') throw new Error('Practice bidding is closed.');
  if (typeof leaveOpen !== 'boolean') throw new Error('Choose whether to leave roster spots open.');
  // Project the pending winners before changing the clock. A rejected request
  // must leave the auction running so the manager can try another player.
  const { teams, pool, rules } = inspect(room, players, room.endsAt);
  const keep = new Set(leaveOpen ? room.members.filter(m => !m.bot).map(m => m.id) : []);
  for (const id of keep) {
    if (!teams.get(id).spent) throw new Error('Win at least one player before leaving roster spots open.');
  }
  close(room, now);
  const free = new Map(pool);
  for (const lot of room.lots) free.delete(lot.playerId);
  // Fill all fixed positions before flex so the first team cannot use another
  // team's last required defender or forward. Existing winners stay signed.
  const fill = [...teams].filter(([id]) => !keep.has(id));
  for (const [id, team] of fill) {
    team.countries = new Set(team.roster.map(item => pool.get(item.playerId).team));
    for (const position of ['F', 'D']) {
      const missing = slots(rules, position) - team[position];
      fillSlots(id, team, missing, position);
    }
  }
  for (const [id, team] of fill) fillSlots(id, team, vacancies(rules, team.F, team.D).openFlex);

  function fillSlots(id, team, missing, position) {
    for (let i = 0; i < missing; i++) {
      const options = [...free.values()].filter(p => !position || p.position === position);
      const pick = options.find(p => !team.countries.has(p.team)) ?? options[0];
      if (!pick) break;
      team.countries.add(pick.team);
      free.delete(pick.id);
      team[pick.position]++;
      room.lots.push({ playerId: pick.id, endsAt: now, bids: [{ memberId: id, amount: rules.minBid }] });
    }
  }
}

function practiceBank(room, players, now) {
  const state = inspect(room, players, now);
  if (!room.practice || !state.bank || state.phase !== 'auction') throw new Error('No active practice replacement auction.');
  return state;
}

export function seedBankBots(room, players, now) {
  const { bank, teams } = practiceBank(room, players, now);
  if (room.lots.some(lot => lot.after === bank.after)) return;
  const bots = room.members.filter(m => m.bot);
  const taken = new Set(room.lots.map(lot => lot.playerId));
  const eligible = new Set(bank.eligible);
  const options = players.filter(p => eligible.has(p.id) && !taken.has(p.id) && !bank.done.includes(p.team));
  const canBid = (bot, player) => limit(teams.get(bot.id), player.position) > 0;
  // Start a contested lot where possible. Each bot also nominates alternatives
  // across open positions, leaving some cash for the manager's nominations.
  const shared = options.find(p => bots.filter(bot => canBid(bot, p)).length > 1);
  for (const [index, bot] of bots.entries()) {
    const team = teams.get(bot.id);
    function offer(player, percent) {
      const amount = botOffer(team, player.position, percent);
      const lot = room.lots.find(l => l.playerId === player.id);
      if (lot) lot.bids.push({ memberId: bot.id, amount });
      else room.lots.push(nominate(room, player.id, bot.id, amount, now));
      taken.add(player.id);
    }
    if (shared && canBid(bot, shared)) offer(shared, 12 + index * 3 + bank.after % 5);
    for (const position of ['F', 'D']) {
      if (!limit(team, position)) continue;
      const alternate = options.find(p => p.position === position && !taken.has(p.id));
      if (alternate) offer(alternate, (position === 'F' ? 10 : 7) + index);
    }
  }
}

export function finishBankPractice(room, players, now) {
  practiceBank(room, players, now);
  close(room, now);
}
