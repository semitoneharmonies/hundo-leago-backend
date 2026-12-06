const { createHash } = require("node:crypto");
const { TradeAssetPolicyError, TRADE_ASSET_CODES } = require("../../../domain/trades/tradeAssetPolicy");

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
function fail(code = TRADE_ASSET_CODES.deadCapInvalid) { throw new TradeAssetPolicyError(code); }
function id(value) { if (typeof value !== "string" || !UUID.test(value)) fail(); return value; }
function positive(value) { if (!Number.isSafeInteger(value) || value <= 0) fail(); return value; }
function add(left, right) { const result = left + right; if (!Number.isSafeInteger(result)) fail(); return result; }
function yearNumber(key) {
  if (!/^\d{8}$/u.test(key || "")) fail();
  const first = Number(key.slice(0, 4));
  if (Number(key.slice(4)) !== first + 1) fail();
  return first;
}
function ledgerId(value) {
  const hex = createHash("sha256").update(value).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function freezeRows(rows) { return Object.freeze(rows.map(row => Object.freeze({ ...row }))); }

function createSqliteDeadCapRepository({ database }) {
  const scopeStatement = database.prepare(`SELECT league.current_season_id, season.nhl_season_key,
      season.label AS season_label, season.status AS season_status
    FROM leagues AS league JOIN teams AS team ON team.league_id = league.id AND team.id = @teamId
    JOIN seasons AS season ON season.league_id = league.id AND season.id = @baseSeasonId
    WHERE league.id = @leagueId`);
  const seasonsStatement = database.prepare("SELECT id, label, nhl_season_key FROM seasons WHERE league_id = ?");
  const balancesStatement = database.prepare(`SELECT balance.*, season.nhl_season_key
    FROM effective_buyout_year_balances AS balance
    JOIN seasons AS season ON season.league_id = balance.league_id AND season.id = balance.season_id
    WHERE balance.league_id = @leagueId AND balance.responsible_team_id = @teamId
      AND balance.status IN ('current', 'future') ORDER BY balance.season_id, balance.id`);
  const assetStatement = database.prepare(`SELECT * FROM trade_assets
    WHERE league_id = @leagueId AND id = @assetId AND trade_id = @tradeId AND asset_type = 'dead_cap'`);
  const originalStatement = database.prepare(`SELECT ledger.*, year.status AS current_year_status,
      obligation.status AS obligation_status
    FROM dead_cap_ledger AS ledger JOIN buyout_years AS year
      ON year.league_id = ledger.league_id AND year.id = ledger.buyout_year_id
    JOIN buyout_obligations AS obligation
      ON obligation.league_id = year.league_id AND obligation.id = year.buyout_obligation_id
    WHERE ledger.league_id = @leagueId AND ledger.trade_id = @tradeId
      AND ledger.asset_id = @assetId AND ledger.entry_kind = 'transfer' ORDER BY ledger.sequence`);
  const reversalStatement = database.prepare("SELECT 1 FROM dead_cap_ledger WHERE league_id = ? AND reverses_id = ?");
  const dependencyStatement = database.prepare(`SELECT 1 FROM dead_cap_ledger
    WHERE league_id = @leagueId AND buyout_year_id = @buyoutYearId AND source_team_id = @teamId
      AND entry_kind = 'transfer' AND sequence > @sequence AND trade_id <> @tradeId LIMIT 1`);
  const insertStatement = database.prepare(`INSERT INTO dead_cap_ledger
    (id, league_id, trade_id, asset_id, buyout_year_id, season_id, source_team_id,
     destination_team_id, amount_cents, entry_kind, reverses_id, year_status, occurred_at_ms)
    VALUES (@id, @leagueId, @tradeId, @assetId, @buyoutYearId, @seasonId, @sourceTeamId,
      @destinationTeamId, @amountCents, @entryKind, @reversesId, @yearStatus, @nowMs)`);

  function scope(input) {
    const lookup = { leagueId: id(input.leagueId), teamId: id(input.teamId), baseSeasonId: id(input.baseSeasonId) };
    const row = scopeStatement.get(lookup);
    if (!row || row.current_season_id !== lookup.baseSeasonId || row.season_status === "cancelled") {
      fail(TRADE_ASSET_CODES.deadCapStaleSeason);
    }
    return { ...lookup, startYear: yearNumber(row.nhl_season_key) };
  }

  function balanceRows(lookup) {
    return balancesStatement.all(lookup).map(row => {
      positive(row.penalty_cents);
      const offset = yearNumber(row.nhl_season_key) - lookup.startYear;
      if (offset < 0 || row.status !== (offset === 0 ? "current" : "future")) fail();
      return { ...row, offset };
    });
  }

  function pool(lookup, balances) {
    const lastOffset = Math.max(0, ...balances.map(row => row.offset));
    const seasons = new Map();
    for (const row of seasonsStatement.all(lookup.leagueId)) {
      // Historical imported seasons outside this pool need not use today's
      // NHL key format; they cannot extend or shorten a new dead-cap term.
      if (!/^\d{8}$/u.test(row.nhl_season_key || "")) continue;
      const start = Number(row.nhl_season_key.slice(0, 4));
      if (start < lookup.startYear || start > lookup.startYear + lastOffset) continue;
      const number = yearNumber(row.nhl_season_key);
      if (seasons.has(number)) fail();
      seasons.set(number, row);
    }
    // A missing saved season is not permission to skip a year of the term.
    const years = Array.from({ length: lastOffset + 1 }, (_, offset) => {
      const season = seasons.get(lookup.startYear + offset);
      if (!season) fail();
      return { seasonId: season.id, seasonLabel: season.label, seasonOrder: offset,
        amountCents: balances.filter(row => row.offset === offset).reduce((sum, row) => add(sum, row.penalty_cents), 0) };
    });
    return Object.freeze({ baseSeasonId: lookup.baseSeasonId, years: freezeRows(years) });
  }

  function readPool(input) {
    const lookup = scope(input);
    return pool(lookup, balanceRows(lookup));
  }

  function reservations(rows) {
    if (!Array.isArray(rows)) fail();
    const result = new Map();
    for (const row of rows) {
      const key = id(row.buyoutYearId);
      id(row.seasonId);
      result.set(key, add(result.get(key) || 0, positive(row.amountCents)));
    }
    return result;
  }

  function request(input, balances, lookup) {
    const annualAmountCents = positive(input.annualAmountCents), termYears = positive(input.termYears);
    if (annualAmountCents % 25 !== 0) fail();
    const available = pool(lookup, balances);
    if (termYears > available.years.length) fail(TRADE_ASSET_CODES.deadCapInsufficient);
    return { annualAmountCents, termYears, years: available.years.slice(0, termYears) };
  }

  function plan(input) {
    const lookup = scope(input), balances = balanceRows(lookup);
    const desired = request(input, balances, lookup);
    const reserved = reservations(input.reservedAllocations || []);
    const allocations = [];
    for (const year of desired.years) {
      let left = desired.annualAmountCents;
      const sources = balances.filter(row => row.season_id === year.seasonId).sort((a, b) => a.id.localeCompare(b.id));
      for (const source of sources) {
        const available = source.penalty_cents - (reserved.get(source.id) || 0);
        if (available < 0) fail(TRADE_ASSET_CODES.deadCapInsufficient);
        const amountCents = Math.min(left, available);
        if (amountCents > 0) allocations.push({ buyoutYearId: source.id, seasonId: year.seasonId, amountCents });
        left -= amountCents;
        if (left === 0) break;
      }
      if (left !== 0) fail(TRADE_ASSET_CODES.deadCapInsufficient);
    }
    return Object.freeze({ schemaVersion: 1, type: "dead_cap", baseSeasonId: lookup.baseSeasonId,
      annualAmountCents: desired.annualAmountCents, termYears: desired.termYears,
      years: freezeRows(desired.years.map(year => ({ ...year, amountCents: desired.annualAmountCents }))),
      allocations: freezeRows(allocations) });
  }

  function assertAvailable(input) {
    const lookup = scope(input), balances = balanceRows(lookup), snapshot = input.snapshot;
    if (!snapshot || snapshot.schemaVersion !== 1 || snapshot.type !== "dead_cap" || snapshot.baseSeasonId !== lookup.baseSeasonId ||
        !Array.isArray(snapshot.years) || !Array.isArray(snapshot.allocations)) fail();
    const desired = request(snapshot, balances, lookup), reserved = reservations(input.reservedAllocations || []);
    if (snapshot.years.length !== desired.termYears || snapshot.years.some((year, offset) =>
      year.seasonId !== desired.years[offset].seasonId || year.amountCents !== desired.annualAmountCents || year.seasonOrder !== offset)) fail();
    const totals = new Map(), seen = new Set();
    for (const allocation of snapshot.allocations) {
      const key = id(allocation.buyoutYearId);
      const amount = positive(allocation.amountCents);
      if (seen.has(key) || !desired.years.some(year => year.seasonId === allocation.seasonId)) fail();
      seen.add(key);
      const source = balances.find(row => row.id === key && row.season_id === allocation.seasonId);
      if (!source || source.penalty_cents - (reserved.get(key) || 0) < amount) fail(TRADE_ASSET_CODES.deadCapInsufficient);
      totals.set(allocation.seasonId, add(totals.get(allocation.seasonId) || 0, amount));
    }
    if (desired.years.some(year => totals.get(year.seasonId) !== desired.annualAmountCents)) fail();
    return snapshot;
  }

  function assetScope(input) {
    const lookup = { leagueId: id(input.leagueId), tradeId: id(input.tradeId), assetId: id(input.assetId),
      sourceTeamId: id(input.sourceTeamId), destinationTeamId: id(input.destinationTeamId) };
    const asset = assetStatement.get(lookup);
    if (!asset || asset.source_team_id !== lookup.sourceTeamId || asset.destination_team_id !== lookup.destinationTeamId) fail();
    return { lookup, asset };
  }

  function requireWrite(input) {
    if (!database.inTransaction || !Number.isSafeInteger(input.nowMs) || input.nowMs < 0) fail();
  }

  const writeTransfer = database.transaction(input => {
    const { lookup, asset } = assetScope(input), snapshot = input.snapshot;
    if (asset.dead_cap_base_season_id !== snapshot?.baseSeasonId || asset.dead_cap_annual_amount_cents !== snapshot?.annualAmountCents ||
        asset.dead_cap_term_years !== snapshot?.termYears) fail();
    assertAvailable({ leagueId: lookup.leagueId, teamId: lookup.sourceTeamId, baseSeasonId: snapshot.baseSeasonId, snapshot });
    if (originalStatement.all(lookup).length) fail(TRADE_ASSET_CODES.deadCapDependency);
    const entries = snapshot.allocations.map(allocation => ({ ...lookup, ...allocation,
      id: ledgerId(`${lookup.tradeId}:${lookup.assetId}:dead-cap:${allocation.buyoutYearId}`),
      entryKind: "transfer", reversesId: null,
      yearStatus: allocation.seasonId === snapshot.baseSeasonId ? "current" : "future", nowMs: input.nowMs }));
    for (const entry of entries) insertStatement.run(entry);
    return Object.freeze({ schemaVersion: 1, entries: freezeRows(entries) });
  });

  function transfer(input) { requireWrite(input); return writeTransfer(input); }

  function assessReversal(input) {
    try {
      const { lookup, asset } = assetScope(input);
      const scoped = scope({ leagueId: lookup.leagueId, teamId: lookup.destinationTeamId, baseSeasonId: asset.dead_cap_base_season_id });
      const balances = balanceRows(scoped), originals = originalStatement.all(lookup);
      if (!originals.length) return { eligible: false, reasonCode: TRADE_ASSET_CODES.deadCapDependency };
      for (const entry of originals) {
        if (entry.source_team_id !== lookup.sourceTeamId || entry.destination_team_id !== lookup.destinationTeamId ||
            entry.year_status !== entry.current_year_status || entry.obligation_status !== "active" ||
            reversalStatement.get(lookup.leagueId, entry.id) ||
            dependencyStatement.get({ ...lookup, buyoutYearId: entry.buyout_year_id, teamId: lookup.destinationTeamId, sequence: entry.sequence }) ||
            (balances.find(row => row.id === entry.buyout_year_id)?.penalty_cents || 0) < entry.amount_cents) {
          return { eligible: false, reasonCode: TRADE_ASSET_CODES.deadCapDependency };
        }
      }
      return { eligible: true };
    } catch (error) {
      if (!(error instanceof TradeAssetPolicyError)) throw error;
      return { eligible: false, reasonCode: error.reasonCode };
    }
  }

  const writeReversal = database.transaction(input => {
    const assessment = assessReversal(input);
    if (!assessment.eligible) fail(assessment.reasonCode);
    const { lookup } = assetScope(input);
    const entries = originalStatement.all(lookup).map(entry => ({ ...lookup,
      id: ledgerId(`reverse:${entry.id}`), buyoutYearId: entry.buyout_year_id, seasonId: entry.season_id,
      sourceTeamId: lookup.destinationTeamId, destinationTeamId: lookup.sourceTeamId, amountCents: entry.amount_cents,
      entryKind: "reversal", reversesId: entry.id, yearStatus: entry.year_status, nowMs: input.nowMs }));
    for (const entry of entries) insertStatement.run(entry);
    return Object.freeze({ schemaVersion: 1, entries: freezeRows(entries) });
  });

  function reverse(input) { requireWrite(input); return writeReversal(input); }

  function hasAllocationsForObligation({ leagueId, buyoutObligationId }) {
    return Boolean(database.prepare(`SELECT 1 FROM dead_cap_ledger AS ledger JOIN buyout_years AS year
      ON year.league_id = ledger.league_id AND year.id = ledger.buyout_year_id
      WHERE year.league_id = ? AND year.buyout_obligation_id = ? LIMIT 1`).get(id(leagueId), id(buyoutObligationId)));
  }

  return Object.freeze({ readPool, plan, assertAvailable, transfer, assessReversal, reverse, hasAllocationsForObligation });
}

module.exports = { createSqliteDeadCapRepository };
