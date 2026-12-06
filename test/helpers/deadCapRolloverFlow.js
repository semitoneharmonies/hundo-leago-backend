const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSqliteDeadCapRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteDeadCapRepository');
const { createSqliteCapReadRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteCapReadRepository');

// The lifecycle repository suite intentionally uses a focused SQLite schema.
// Install the real ledger/view/guards on that schema so the existing atomic
// rollover writer is exercised with immutable transfers, not hand-advanced years.
function seedDeadCapRolloverFlow({ database, fixture, IDS, uuid }) {
  database.exec(`
    ALTER TABLE trade_assets ADD COLUMN dead_cap_annual_amount_cents INTEGER;
    ALTER TABLE trade_assets ADD COLUMN dead_cap_term_years INTEGER;
    ALTER TABLE trade_assets ADD COLUMN dead_cap_base_season_id TEXT;
    CREATE TABLE teams(id TEXT PRIMARY KEY, league_id TEXT NOT NULL, UNIQUE(league_id,id));
    CREATE TABLE league_settings(league_id TEXT PRIMARY KEY, salary_cap_cents INTEGER NOT NULL);
  `);
  for (const table of ['trades', 'trade_assets', 'buyout_years', 'seasons']) {
    database.exec(`CREATE UNIQUE INDEX dead_cap_fixture_${table}_scope ON ${table}(league_id,id)`);
  }
  const migration = fs.readFileSync(path.resolve(__dirname, '../../database/migrations/0098_add_pooled_dead_cap_trades.sql'), 'utf8');
  const ledgerStart = migration.indexOf('CREATE TABLE dead_cap_ledger (');
  const ledgerEnd = migration.indexOf('UPDATE application_metadata', ledgerStart);
  assert(ledgerStart > 0 && ledgerEnd > ledgerStart);
  database.exec(migration.slice(ledgerStart, ledgerEnd));
  const sourceTeamId = fixture.ids.teamA, destinationTeamId = fixture.ids.teamB;
  for (const teamId of [sourceTeamId, destinationTeamId]) {
    database.prepare('INSERT INTO teams(id,league_id) VALUES(?,?)').run(teamId, IDS.league);
  }
  database.prepare('INSERT INTO league_settings VALUES(?,100000000)').run(IDS.league);
  const deadCap = createSqliteDeadCapRepository({ database });
  const snapshot = deadCap.plan({ leagueId: IDS.league, teamId: sourceTeamId,
    baseSeasonId: IDS.sourceSeason, annualAmountCents: 25, termYears: 2 });
  const tradeId = uuid(9801), assetId = uuid(9802);
  const trade = { ...fixture.tables.trades[0], id: tradeId, status: 'completed', responded_at_ms: 300, completed_at_ms: 300 };
  database.prepare(`INSERT INTO trades(${Object.keys(trade).join(',')}) VALUES(${Object.keys(trade).map(key => '@' + key).join(',')})`).run(trade);
  database.prepare(`INSERT INTO trade_assets(id,league_id,trade_id,direction,source_team_id,destination_team_id,
    asset_type,dead_cap_annual_amount_cents,dead_cap_term_years,dead_cap_base_season_id,
    proposal_snapshot_json,asset_model_version,sequence,created_at_ms)
    VALUES(?,?,?,'proposing_to_receiving',?,?,'dead_cap',25,2,?,?,2,1,300)`)
    .run(assetId, IDS.league, tradeId, sourceTeamId, destinationTeamId, IDS.sourceSeason, JSON.stringify(snapshot));
  const transfer = { leagueId: IDS.league, tradeId, assetId, sourceTeamId, destinationTeamId, snapshot, nowMs: 300 };
  database.transaction(() => deadCap.transfer(transfer)).immediate();
  const ledgerBefore = database.prepare('SELECT * FROM dead_cap_ledger ORDER BY sequence').all();
  const originalAmounts = database.prepare('SELECT id,penalty_cents FROM buyout_years ORDER BY id').all();
  const originalBasis = database.prepare('SELECT id,responsible_team_id,annual_penalty_basis_cents FROM buyout_obligations ORDER BY id').all();
  const cap = createSqliteCapReadRepository({ database });
  const buyoutCap = (teamId, seasonId) => cap.calculate({ leagueId: IDS.league, teamId, seasonId }).breakdown.buyoutCents;
  assert.equal(buyoutCap(sourceTeamId, IDS.sourceSeason), 249975);
  assert.equal(buyoutCap(destinationTeamId, IDS.sourceSeason), 250025);
  assert.equal(deadCap.assessReversal(transfer).eligible, true);
  return {
    assertRolledOver() {
      const beforeReads = database.serialize();
      assert.equal(database.prepare('SELECT current_season_id FROM leagues WHERE id=?').get(IDS.league).current_season_id, IDS.targetSeason);
      assert.deepEqual(deadCap.readPool({ leagueId: IDS.league, teamId: sourceTeamId, baseSeasonId: IDS.targetSeason }).years.map(row => row.amountCents), [249975]);
      assert.deepEqual(deadCap.readPool({ leagueId: IDS.league, teamId: destinationTeamId, baseSeasonId: IDS.targetSeason }).years.map(row => row.amountCents), [25]);
      assert.equal(buyoutCap(sourceTeamId, IDS.targetSeason), 249975);
      assert.equal(buyoutCap(destinationTeamId, IDS.targetSeason), 25);
      assert.deepEqual(database.prepare('SELECT * FROM dead_cap_ledger ORDER BY sequence').all(), ledgerBefore);
      assert.deepEqual(database.prepare('SELECT id,penalty_cents FROM buyout_years ORDER BY id').all(), originalAmounts);
      assert.deepEqual(database.prepare('SELECT id,responsible_team_id,annual_penalty_basis_cents FROM buyout_obligations ORDER BY id').all(), originalBasis);
      assert.equal(deadCap.assessReversal(transfer).eligible, false);
      assert.throws(() => deadCap.plan({ leagueId: IDS.league, teamId: destinationTeamId,
        baseSeasonId: IDS.sourceSeason, annualAmountCents: 25, termYears: 1 }), error => error.reasonCode === 'TRADE_DEAD_CAP_STALE_SEASON');
      assert(beforeReads.equals(database.serialize()), 'rollover cap and pool reads must not mutate history');
      assert.deepEqual(database.pragma('foreign_key_check'), []);
    },
  };
}

module.exports = { seedDeadCapRolloverFlow(input) {
  try { return seedDeadCapRolloverFlow(input); }
  catch (error) { throw new Error(`Dead-cap rollover fixture: ${error.message}`, { cause: error }); }
} };
