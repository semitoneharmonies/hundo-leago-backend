const assert = require("node:assert/strict");
const path = require("node:path");
const { before, test } = require("node:test");
const Database = require("better-sqlite3");
const { applyMigrations, discoverMigrations } = require("../../src/infrastructure/database/migrate");
const { createSqliteDeadCapRepository } = require("../../src/infrastructure/persistence/sqlite/SqliteDeadCapRepository");

const uuid = value => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const IDS = { league: uuid(1), season: uuid(2), future: uuid(3), third: uuid(4),
  a: uuid(5), b: uuid(6), c: uuid(7), user: uuid(8) };
const migrations = discoverMigrations({ migrationsDirectory: path.resolve(__dirname, "../../database/migrations") });
let baseline;
function insert(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(key => "@" + key).join(",")})`).run(row);
}
function migrate(db, entries = migrations) {
  return applyMigrations({ database: db, migrations: entries, applicationBuildId: "dead-cap-ledger-test", now: () => 1000 });
}
function buyout(db, key, amounts, { teamId = IDS.a, leagueId = IDS.league, seasons = [IDS.season, IDS.future, IDS.third] } = {}) {
  const playerId = uuid(key), contractId = uuid(key + 1), buyoutId = uuid(key + 2);
  insert(db, "players", { id: playerId, first_name: "Saved", last_name: String(key), full_name: `Saved ${key}`,
    status: "active", created_at_ms: 100, updated_at_ms: 100 });
  insert(db, "contracts", { id: contractId, league_id: leagueId, player_id: playerId, current_team_id: teamId,
    contract_type: "normal", original_total_value_cents: amounts[0] * 4 * amounts.length, original_term_years: amounts.length,
    aav_cents: amounts[0] * 4, start_season_id: seasons[0], status: "eliminated", acquisition_source_type: "test",
    created_at_ms: 100, updated_at_ms: 100 });
  insert(db, "buyout_obligations", { id: buyoutId, league_id: leagueId, contract_id: contractId, player_id: playerId,
    originating_team_id: teamId, responsible_team_id: teamId, annual_penalty_basis_cents: amounts[0],
    buyout_transaction_id: uuid(key + 3), status: "active", created_at_ms: 100, updated_at_ms: 100 });
  const years = amounts.map((amount, offset) => {
    const yearId = uuid(key + 10 + offset);
    insert(db, "contract_years", { id: uuid(key + 20 + offset), league_id: leagueId, contract_id: contractId,
      season_id: seasons[offset], year_number: offset + 1, aav_cents: amounts[0] * 4, status: "eliminated", created_at_ms: 100 });
    insert(db, "buyout_years", { id: yearId, league_id: leagueId, buyout_obligation_id: buyoutId, season_id: seasons[offset],
      penalty_cents: amount, status: offset ? "future" : "current", created_at_ms: 100 });
    return yearId;
  });
  return { playerId, contractId, buyoutId, years };
}
function trade(db, key, sourceTeamId = IDS.a, destinationTeamId = IDS.b) {
  const tradeId = uuid(key);
  insert(db, "trades", { id: tradeId, league_id: IDS.league, season_id: IDS.season,
    proposing_team_id: sourceTeamId, receiving_team_id: destinationTeamId, proposing_user_id: IDS.user,
    status: "proposed", created_at_ms: 100, expires_at_ms: 10000, updated_at_ms: 100 });
  return tradeId;
}
before(() => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db, migrations.filter(migration => migration.id <= 97));
  insert(db, "leagues", { id: IDS.league, name: "Ledger league", name_normalized: "ledger league", status: "active",
    timezone: "America/Vancouver", created_at_ms: 100, updated_at_ms: 100 });
  for (const [offset, seasonId] of [IDS.season, IDS.future, IDS.third].entries()) {
    insert(db, "seasons", { id: seasonId, league_id: IDS.league, label: `${2026 + offset}-${27 + offset}`,
      nhl_season_key: `${2026 + offset}${2027 + offset}`, status: offset ? "planned" : "active", created_at_ms: 100, updated_at_ms: 100 });
  }
  db.prepare("UPDATE leagues SET current_season_id = ? WHERE id = ?").run(IDS.season, IDS.league);
  for (const [name, teamId] of [["Alpha", IDS.a], ["Bravo", IDS.b], ["Charlie", IDS.c]]) {
    insert(db, "teams", { id: teamId, league_id: IDS.league, name, name_normalized: name.toLowerCase(),
      status: "active", created_at_ms: 100, updated_at_ms: 100 });
  }
  insert(db, "users", { id: IDS.user, email_normalized: "test@example.test", email_display: "test@example.test",
    display_name: "Test", display_name_normalized: "test", status: "active", created_at_ms: 100, updated_at_ms: 100 });
  const joe = buyout(db, 100, [100]), tim = buyout(db, 200, [200, 200]);
  const legacyTrade = trade(db, 300);
  insert(db, "trade_assets", { id: uuid(301), league_id: IDS.league, trade_id: legacyTrade,
    direction: "proposing_to_receiving", source_team_id: IDS.a, destination_team_id: IDS.b,
    asset_type: "buyout_obligation", buyout_obligation_id: joe.buyoutId, sequence: 1, created_at_ms: 100 });
  insert(db, "trade_assets", { id: uuid(302), league_id: IDS.league, trade_id: legacyTrade,
    direction: "receiving_to_proposing", source_team_id: IDS.b, destination_team_id: IDS.a,
    asset_type: "contract", contract_id: tim.contractId, sequence: 2, created_at_ms: 100 });
  baseline = db.serialize();
  db.close();
});
function fixture(t, { upgrade = true } = {}) {
  const db = new Database(baseline);
  db.pragma("foreign_keys = ON");
  t.after(() => db.close());
  if (upgrade) migrate(db);
  const repository = upgrade ? createSqliteDeadCapRepository({ database: db }) : null;
  const scope = { leagueId: IDS.league, teamId: IDS.a, baseSeasonId: IDS.season };
  const pool = (teamId = IDS.a, baseSeasonId = IDS.season) => repository.readPool({ ...scope, teamId, baseSeasonId }).years.map(year => year.amountCents);
  const plan = (amount, term, options = {}) => repository.plan({ ...scope, annualAmountCents: amount, termYears: term, ...options });
  let next = 1000;
  function offered(snapshot, sourceTeamId = IDS.a, destinationTeamId = IDS.b, tradeId = null) {
    tradeId ||= trade(db, next++, sourceTeamId, destinationTeamId);
    const assetId = uuid(next++);
    const sequence = db.prepare("SELECT COUNT(*) AS count FROM trade_assets WHERE trade_id = ?").get(tradeId).count + 1;
    insert(db, "trade_assets", { id: assetId, league_id: IDS.league, trade_id: tradeId,
      direction: "proposing_to_receiving", source_team_id: sourceTeamId, destination_team_id: destinationTeamId,
      asset_type: "dead_cap", dead_cap_annual_amount_cents: snapshot.annualAmountCents,
      dead_cap_term_years: snapshot.termYears, dead_cap_base_season_id: snapshot.baseSeasonId,
      proposal_snapshot_json: JSON.stringify(snapshot), asset_model_version: 2, sequence, created_at_ms: 100 });
    return { leagueId: IDS.league, tradeId, assetId, sourceTeamId, destinationTeamId, snapshot, nowMs: 500 };
  }
  const execute = input => db.transaction(() => repository.transfer(input)).immediate();
  return { db, repository, scope, plan, pool, offered, execute };
}
const rejects = (operation, code) => assert.throws(operation, error => error.reasonCode === code);

test("schema 97 upgrade preserves all existing records, indexes, triggers, and financial schedules", t => {
  const { db } = fixture(t, { upgrade: false });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_migrations','application_metadata') ORDER BY name").all().map(row => row.name);
  const originals = Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()]));
  const definitions = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").all();
  migrate(db, migrations.filter(migration => migration.id <= 98));
  for (const table of tables) {
    const after = db.prepare(`SELECT * FROM ${table}`).all().map(row => {
      if (table === "trade_assets") {
        assert.equal(row.dead_cap_annual_amount_cents, null);
        assert.equal(row.dead_cap_term_years, null);
        assert.equal(row.dead_cap_base_season_id, null);
        const { dead_cap_annual_amount_cents, dead_cap_term_years, dead_cap_base_season_id, ...original } = row;
        return original;
      }
      return row;
    });
    assert.deepEqual(after, originals[table], table);
  }
  for (const definition of definitions) assert.deepEqual(db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name = ?").get(definition.name), definition);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
  assert.equal(db.pragma("user_version", { simple: true }), 98);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dead_cap_ledger").get().count, 0);
});

test("$3 this year / $2 next year permits $3x1 or $2x2 but never $3x2; reads never write", t => {
  const { db, repository, scope, pool, plan } = fixture(t);
  const before = db.prepare("SELECT total_changes() AS count").get().count;
  db.pragma("query_only = ON");
  assert.deepEqual(pool(), [300, 200]);
  assert.equal(plan(300, 1).allocations.reduce((sum, row) => sum + row.amountCents, 0), 300);
  const twoYears = plan(200, 2);
  assert.deepEqual(twoYears.years.map(row => row.amountCents), [200, 200]);
  repository.assertAvailable({ ...scope, snapshot: twoYears });
  rejects(() => plan(300, 2), "TRADE_DEAD_CAP_INSUFFICIENT");
  for (const amount of [0, 13, 26, -25, 25.5, Number.MAX_SAFE_INTEGER + 1]) rejects(() => plan(amount, 1), "TRADE_DEAD_CAP_INVALID");
  for (const term of [0, -1, 1.5]) rejects(() => plan(25, term), "TRADE_DEAD_CAP_INVALID");
  assert.equal(db.prepare("SELECT total_changes() AS count").get().count, before);
});

test("partial transfer conserves every year's charge and preserves original buyout provenance", t => {
  const { db, repository, scope, pool, plan, offered, execute } = fixture(t);
  const originals = db.prepare("SELECT * FROM buyout_obligations ORDER BY id").all();
  const years = db.prepare("SELECT * FROM buyout_years ORDER BY id").all();
  const input = offered(plan(175, 2));
  rejects(() => repository.transfer(input), "TRADE_DEAD_CAP_INVALID");
  execute(input);
  assert.deepEqual(pool(), [125, 25]);
  assert.deepEqual(pool(IDS.b), [175, 175]);
  assert.deepEqual(db.prepare("SELECT * FROM buyout_obligations ORDER BY id").all(), originals);
  assert.deepEqual(db.prepare("SELECT * FROM buyout_years ORDER BY id").all(), years);
  rejects(() => repository.assertAvailable({ ...scope, snapshot: input.snapshot }), "TRADE_DEAD_CAP_INSUFFICIENT");
  assert.deepEqual(repository.assessReversal(input), { eligible: true });
  db.transaction(() => repository.reverse({ ...input, nowMs: 600 })).immediate();
  assert.deepEqual(pool(), [300, 200]);
  assert.deepEqual(pool(IDS.b), [0]);
  assert.equal(repository.assessReversal(input).eligible, false);
  assert.throws(() => db.exec("UPDATE dead_cap_ledger SET amount_cents = 1"), /immutable/u);
  assert.throws(() => db.exec("DELETE FROM dead_cap_ledger"), /immutable/u);
});

test("one-year transfer leaves a zero current year without borrowing next year's balance", t => {
  const { repository, pool, plan, offered, execute } = fixture(t);
  execute(offered(plan(300, 1)));
  assert.deepEqual(pool(), [0, 200]);
  rejects(() => plan(25, 1), "TRADE_DEAD_CAP_INSUFFICIENT");
  rejects(() => plan(25, 2), "TRADE_DEAD_CAP_INSUFFICIENT");
  const received = repository.plan({ leagueId: IDS.league, teamId: IDS.b, baseSeasonId: IDS.season, annualAmountCents: 300, termYears: 1 });
  assert.equal(received.annualAmountCents, 300);
});

test("three-team outgoing reservations prevent combined overspending across several cards", t => {
  const { repository, scope, plan } = fixture(t);
  const first = plan(150, 2), second = plan(50, 2, { reservedAllocations: first.allocations });
  repository.assertAvailable({ ...scope, snapshot: second, reservedAllocations: first.allocations });
  rejects(() => plan(75, 2, { reservedAllocations: first.allocations }), "TRADE_DEAD_CAP_INSUFFICIENT");
  const reserved = [...first.allocations, ...second.allocations];
  assert.equal(plan(100, 1, { reservedAllocations: reserved }).annualAmountCents, 100);
  rejects(() => plan(125, 1, { reservedAllocations: reserved }), "TRADE_DEAD_CAP_INSUFFICIENT");
});

test("pooling combines historical penny balances into a valid quarter-dollar transfer", t => {
  const { db, repository, plan, offered, execute, pool } = fixture(t);
  const one = buyout(db, 400, [13], { teamId: IDS.c });
  buyout(db, 500, [12], { teamId: IDS.c });
  const snapshot = plan(25, 1, { teamId: IDS.c });
  assert.deepEqual(snapshot.allocations.map(row => row.amountCents), [13, 12]);
  execute(offered(snapshot, IDS.c, IDS.b));
  assert.deepEqual(pool(IDS.c), [0]);
  assert.deepEqual(pool(IDS.b), [25]);
  assert.equal(repository.hasAllocationsForObligation({ leagueId: IDS.league, buyoutObligationId: one.buyoutId }), true);
  assert.throws(() => db.prepare("UPDATE buyout_obligations SET responsible_team_id = ? WHERE id = ?").run(IDS.b, one.buyoutId), /allocated dead cap/u);
});

test("competing saved plans revalidate at write time and an aborted transaction loses no cap", t => {
  const { db, repository, pool, plan, offered, execute } = fixture(t);
  const first = offered(plan(200, 2)), competing = offered(plan(150, 2), IDS.a, IDS.c);
  assert.throws(() => db.transaction(() => { repository.transfer(first); throw new Error("abort after ledger insert"); }).immediate(), /abort/u);
  assert.deepEqual(pool(), [300, 200]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dead_cap_ledger").get().count, 0);
  execute(first);
  const before = db.prepare("SELECT * FROM dead_cap_ledger ORDER BY sequence").all();
  rejects(() => execute(competing), "TRADE_DEAD_CAP_INSUFFICIENT");
  assert.deepEqual(db.prepare("SELECT * FROM dead_cap_ledger ORDER BY sequence").all(), before);
});

test("a recipient can re-trade dead cap, but a chained transfer blocks direct reversal even after return", t => {
  const { db, repository, pool, plan, offered, execute } = fixture(t);
  const first = offered(plan(100, 2));
  execute(first);
  const onward = offered(plan(75, 2, { teamId: IDS.b }), IDS.b, IDS.c);
  execute(onward);
  assert.deepEqual(pool(IDS.b), [25, 25]);
  assert.deepEqual(pool(IDS.c), [75, 75]);
  assert.equal(repository.assessReversal(first).eligible, false);
  db.transaction(() => repository.reverse({ ...onward, nowMs: 600 })).immediate();
  assert.deepEqual(pool(IDS.b), [100, 100]);
  assert.equal(repository.assessReversal(first).eligible, false);
  rejects(() => db.transaction(() => repository.reverse({ ...first, nowMs: 700 })).immediate(), "TRADE_DEAD_CAP_DEPENDENCY");
});

test("rollover carries the received future balance and blocks old-season requests or reversals", t => {
  const { db, repository, pool, plan, offered, execute } = fixture(t);
  const input = offered(plan(150, 2));
  execute(input);
  db.prepare("UPDATE buyout_years SET status = 'completed' WHERE season_id = ?").run(IDS.season);
  db.prepare("UPDATE buyout_years SET status = 'current' WHERE season_id = ?").run(IDS.future);
  db.prepare("UPDATE buyout_obligations SET status = 'completed' WHERE id = ?").run(uuid(102));
  db.prepare("UPDATE leagues SET current_season_id = ? WHERE id = ?").run(IDS.future, IDS.league);
  assert.deepEqual(pool(IDS.a, IDS.future), [50]);
  assert.deepEqual(pool(IDS.b, IDS.future), [150]);
  rejects(() => plan(25, 1), "TRADE_DEAD_CAP_STALE_SEASON");
  assert.equal(repository.assessReversal(input).eligible, false);
});

test("cross-league and tampered private allocations cannot move another team's cap", t => {
  const { repository, scope, plan, offered, execute, pool } = fixture(t);
  rejects(() => repository.readPool({ ...scope, leagueId: uuid(9999) }), "TRADE_DEAD_CAP_STALE_SEASON");
  const snapshot = plan(100, 1);
  const bad = structuredClone(snapshot);
  bad.allocations[0].amountCents = 75;
  rejects(() => execute(offered(bad)), "TRADE_DEAD_CAP_INVALID");
  rejects(() => repository.assertAvailable({ ...scope, teamId: IDS.b, snapshot }), "TRADE_DEAD_CAP_INSUFFICIENT");
  assert.deepEqual(pool(), [300, 200]);
});

test("new schema accepts only anonymous amount-and-term assets and keeps legacy constraints", t => {
  const { db, plan, offered } = fixture(t);
  const input = offered(plan(25, 1));
  const row = db.prepare("SELECT * FROM trade_assets WHERE id = ?").get(input.assetId);
  for (const patch of [
    { dead_cap_annual_amount_cents: 26 }, { dead_cap_term_years: 0 },
    { dead_cap_base_season_id: null }, { contract_id: uuid(101) },
    { buyout_obligation_id: uuid(102) }, { asset_model_version: 1 },
  ]) assert.throws(() => insert(db, "trade_assets", { ...row, id: uuid(9000), sequence: 99, ...patch }), /constraint/iu);
  const legacy = db.prepare("SELECT * FROM trade_assets WHERE id = ?").get(uuid(301));
  assert.throws(() => insert(db, "trade_assets", { ...legacy, id: uuid(9001), sequence: 100, dead_cap_annual_amount_cents: 25 }), /constraint/iu);
  assert.throws(() => insert(db, "trade_assets", { ...row, id: uuid(9002), sequence: 100, dead_cap_base_season_id: uuid(9999) }), /FOREIGN KEY/u);
});

test("a failure after the first ledger inserts rolls back the helper savepoint even when caught", t => {
  const { db, repository, pool, plan, offered } = fixture(t);
  const input = offered(plan(175, 2));
  db.exec(`CREATE TRIGGER simulate_failed_future_transfer BEFORE INSERT ON dead_cap_ledger
    WHEN NEW.year_status = 'future' BEGIN SELECT RAISE(ABORT, 'simulated future-year failure'); END;`);
  db.transaction(() => {
    assert.throws(() => repository.transfer(input), /simulated future-year failure/u);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM dead_cap_ledger").get().count, 0);
  }).immediate();
  assert.deepEqual(pool(), [300, 200]);
  assert.deepEqual(pool(IDS.b), [0]);
});

test("a zero balance between positive years cannot be skipped when choosing the term", t => {
  const { db, pool, plan, offered, execute } = fixture(t);
  buyout(db, 600, [100, 100, 100], { teamId: IDS.c });
  // Preserve the original schedule; earlier transfers account for the middle year's zero balance.
  const middleYear = uuid(611);
  const snapshot = plan(100, 2, { teamId: IDS.c });
  const input = offered(snapshot, IDS.c, IDS.b);
  execute(input);
  execute(offered(plan(100, 1, { teamId: IDS.b }), IDS.b, IDS.c));
  assert.deepEqual(pool(IDS.c), [100, 0, 100]);
  assert.equal(db.prepare("SELECT penalty_cents FROM buyout_years WHERE id = ?").get(middleYear).penalty_cents, 100);
  rejects(() => plan(25, 3, { teamId: IDS.c }), "TRADE_DEAD_CAP_INSUFFICIENT");
});

test("unrelated imported season labels do not block reading the current dead-cap pool", t => {
  const { db, pool } = fixture(t);
  insert(db, "seasons", { id: uuid(8000), league_id: IDS.league, label: "Imported history", nhl_season_key: "legacy",
    status: "completed", created_at_ms: 100, updated_at_ms: 100 });
  assert.deepEqual(pool(), [300, 200]);
});

test("database guards reject forged routes and extra chunks beyond an asset's annual amount", t => {
  const { db, pool, plan, offered, execute } = fixture(t);
  execute(offered(plan(25, 1)));
  const original = db.prepare("SELECT * FROM dead_cap_ledger").get();
  const before = db.prepare("SELECT * FROM dead_cap_ledger ORDER BY sequence").all();
  const extra = { ...original, sequence: original.sequence + 1, id: uuid(8100), buyout_year_id: uuid(210) };
  assert.throws(() => insert(db, "dead_cap_ledger", extra), /scope or available amount/u);
  assert.throws(() => insert(db, "dead_cap_ledger", { ...extra, destination_team_id: IDS.c }), /scope or available amount/u);
  assert.throws(() => insert(db, "dead_cap_ledger", { ...extra, source_team_id: IDS.c }), /scope or available amount/u);
  assert.deepEqual(db.prepare("SELECT * FROM dead_cap_ledger ORDER BY sequence").all(), before);
  assert.deepEqual(pool(), [275, 200]);
});
