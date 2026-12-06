const assert = require('node:assert/strict');
const { createSqliteDeadCapRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteDeadCapRepository');
const { createSqliteCapReadRepository } = require('../../src/infrastructure/persistence/sqlite/SqliteCapReadRepository');

async function runDeadCapTradeFlow(t, helpers) {
  const { createRuntime, IDS, authenticated, create, preview, accept, recoveryPreview, reverseTrade, uuid } = helpers;
  const dead = (annualAmountCents = 25, termYears = 1) => ({ type: 'dead_cap', annualAmountCents, termYears, baseSeasonId: IDS.currentSeason });
  const input = (assets = [dead()], draftPickId = IDS.draftPick) => ({ proposingTeamId: IDS.teamA, receivingTeamId: IDS.teamB,
    proposingAssets: [{ type: 'draft_pick', draftPickId }], receivingAssets: assets });
  const scope = teamId => ({ leagueId: IDS.league, teamId, baseSeasonId: IDS.currentSeason });
  const original = db => JSON.stringify(['buyout_obligations', 'buyout_years'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
  const pool = (db, teamId) => createSqliteDeadCapRepository({ database: db }).readPool(scope(teamId)).years.map(row => row.amountCents);
  const publicOnly = value => { const text = JSON.stringify(value); assert(!text.includes('buyoutYearId')); assert(!text.includes('allocations')); assert(!text.includes(IDS.boughtOutPlayer)); };

  await t.test('partial pooled transfer previews, commits and reverses once with anonymous public history', async sub => {
    const runtime = createRuntime(sub), db = runtime.database, prior = original(db), cap = createSqliteCapReadRepository({ database: db });
    const currentCap = teamId => cap.calculate({ leagueId: IDS.league, teamId, seasonId: IDS.currentSeason });
    const capsBefore = [currentCap(IDS.teamA), currentCap(IDS.teamB)];
    const beforePreview = db.serialize();
    const draft = runtime.service.preview({ leagueId: IDS.league, input: input(), authenticated: authenticated() });
    assert(beforePreview.equals(db.serialize()));
    const created = create(runtime, 'dead-cap-create', input());
    publicOnly(created);
    const replay = create(runtime, 'dead-cap-create', input());
    assert.equal(replay.replayed, true); assert.deepEqual(replay.proposal, created.proposal);
    const acceptance = preview(runtime, created.proposal.id);
    publicOnly(acceptance);
    assert.deepEqual(acceptance.teams, draft.teams);
    const accepted = await accept(runtime, created.proposal.id, 'dead-cap-accept');
    publicOnly(accepted);
    assert.equal(accepted.proposal.storageStatus, 'completed');
    assert.deepEqual(pool(db, IDS.teamA), [25]); assert.deepEqual(pool(db, IDS.teamB), [50]);
    assert.equal(original(db), prior, 'origin obligations and schedules remain intact');
    assert.notDeepEqual([currentCap(IDS.teamA), currentCap(IDS.teamB)], capsBefore);
    const committed = db.serialize();
    await accept(runtime, created.proposal.id, 'dead-cap-accept');
    assert(committed.equals(db.serialize()), 'acceptance retry must not transfer twice');
    publicOnly(runtime.readService.read({ leagueId: IDS.league, tradeId: created.proposal.id, authenticated: authenticated() }));
    assert.equal(recoveryPreview(runtime, created.proposal.id).preview.recoverable, true);
    const reversed = await reverseTrade(runtime, created.proposal.id, 'dead-cap-reverse');
    assert.equal(reversed.trade.storageStatus, 'reversed');
    assert.deepEqual(pool(db, IDS.teamA), [0]); assert.deepEqual(pool(db, IDS.teamB), [75]);
    assert.deepEqual([currentCap(IDS.teamA), currentCap(IDS.teamB)], capsBefore);
    assert.equal(original(db), prior);
    const afterReverse = db.serialize(); await reverseTrade(runtime, created.proposal.id, 'dead-cap-reverse');
    assert(afterReverse.equals(db.serialize()), 'reversal retry must not duplicate inverse entries');
  });

  await t.test('aggregate outgoing amounts, missing years and stale season fail before proposal writes', sub => {
    const runtime = createRuntime(sub), db = runtime.database;
    for (const [assets, reasonCode] of [[[dead(50), dead(50)], 'TRADE_DEAD_CAP_INSUFFICIENT'],
      [[dead(25, 2)], 'TRADE_DEAD_CAP_INSUFFICIENT'],
      [[{ ...dead(), baseSeasonId: IDS.futureSeason }], 'TRADE_DEAD_CAP_STALE_SEASON']]) {
      const before = db.serialize();
      assert.throws(() => create(runtime, 'invalid-' + reasonCode, input(assets)), error => error.reasonCode === reasonCode);
      assert(before.equals(db.serialize()));
    }
  });

  await t.test('a competing accepted offer cannot spend the same pooled balance twice', async sub => {
    const runtime = createRuntime(sub), db = runtime.database;
    const pick = { ...db.prepare('SELECT * FROM draft_picks WHERE id=?').get(IDS.draftPick), id: uuid(910000), round_number: 2 };
    db.prepare(`INSERT INTO draft_picks (${Object.keys(pick).join(',')}) VALUES (${Object.keys(pick).map(key => '@' + key).join(',')})`).run(pick);
    const first = create(runtime, 'pool-first', input([dead(50)]));
    const second = create(runtime, 'pool-second', input([dead(50)], pick.id));
    await accept(runtime, first.proposal.id, 'pool-first-accept');
    const before = db.serialize();
    await assert.rejects(() => accept(runtime, second.proposal.id, 'pool-second-accept'), error => error.reasonCode === 'TRADE_DEAD_CAP_INSUFFICIENT');
    assert(before.equals(db.serialize())); assert.deepEqual(pool(db, IDS.teamB), [25]);
  });

  await t.test('a funded pending offer reallocates anonymous provenance after another origin is consumed', async sub => {
    const runtime = createRuntime(sub), db = runtime.database;
    function clone(table, sourceId, changes) {
      const row = { ...db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(sourceId), ...changes };
      db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(key => '@' + key).join(',')})`).run(row);
    }
    clone('contracts', IDS.eliminatedContract, { id: uuid(915000) });
    clone('contract_years', IDS.eliminatedContractYear, { id: uuid(915001), contract_id: uuid(915000) });
    clone('buyout_obligations', IDS.buyout, { id: uuid(915002), contract_id: uuid(915000) });
    clone('buyout_years', IDS.buyoutYear, { id: uuid(915003), buyout_obligation_id: uuid(915002) });
    clone('draft_picks', IDS.draftPick, { id: uuid(915004), round_number: 2 });
    const pending = create(runtime, 'fungible-pending', input([dead(25)]));
    const asset = db.prepare("SELECT * FROM trade_assets WHERE trade_id=? AND asset_type='dead_cap'").get(pending.proposal.id);
    const proposed = JSON.parse(asset.proposal_snapshot_json);
    assert.equal(proposed.allocations[0].buyoutYearId, IDS.buyoutYear);
    const competing = create(runtime, 'fungible-other', input([dead(75)], uuid(915004)));
    await accept(runtime, competing.proposal.id, 'fungible-other-accept');
    assert.deepEqual(pool(db, IDS.teamB), [75]);
    const accepted = await accept(runtime, pending.proposal.id, 'fungible-pending-accept');
    assert.equal(accepted.proposal.storageStatus, 'completed');
    assert.deepEqual(pool(db, IDS.teamB), [50]);
    assert.equal(db.prepare("SELECT buyout_year_id FROM dead_cap_ledger WHERE asset_id=? AND entry_kind='transfer'").get(asset.id).buyout_year_id, uuid(915003));
    assert.equal(db.prepare('SELECT proposal_snapshot_json FROM trade_assets WHERE id=?').get(asset.id).proposal_snapshot_json, asset.proposal_snapshot_json);
    publicOnly(accepted);
  });

  await t.test('late acceptance failure rolls back ledger, pick, event, notification and idempotency writes together', async sub => {
    const runtime = createRuntime(sub, { candidateCardSummerSynchronizer: { synchronize() { throw new Error('forced dead-cap late failure'); } } });
    const created = create(runtime, 'dead-cap-rollback', input());
    const before = runtime.database.serialize();
    await assert.rejects(() => accept(runtime, created.proposal.id, 'dead-cap-rollback-accept'));
    assert(before.equals(runtime.database.serialize()));
    assert.equal(runtime.database.prepare('SELECT COUNT(*) count FROM dead_cap_ledger').get().count, 0);
  });

  await t.test('legacy pending Future Considerations stay readable and cannot accept', async sub => {
    const runtime = createRuntime(sub), db = runtime.database;
    const created = create(runtime, 'legacy-future-fixture', input());
    const snapshot = { schemaVersion: 1, type: 'future_consideration_instruction', owingTeamId: IDS.teamB,
      entitledTeamId: IDS.teamA, description: 'Historical pending condition', createsObligationAtAcceptance: true };
    db.prepare(`UPDATE trade_assets SET asset_type='future_consideration', future_consideration_description=?,
      dead_cap_base_season_id=NULL,dead_cap_annual_amount_cents=NULL,dead_cap_term_years=NULL,proposal_snapshot_json=?
      WHERE trade_id=? AND asset_type='dead_cap'`).run(snapshot.description, JSON.stringify(snapshot), created.proposal.id);
    const before = db.serialize();
    assert.equal(runtime.readService.read({ leagueId: IDS.league, tradeId: created.proposal.id, authenticated: authenticated() }).proposal.assets[1].type, 'future_consideration_instruction');
    assert.throws(() => preview(runtime, created.proposal.id), error => error.reasonCode === 'TRADE_FUTURE_CONSIDERATIONS_DISABLED');
    await assert.rejects(() => accept(runtime, created.proposal.id, 'legacy-future-accept'), error => error.reasonCode === 'TRADE_FUTURE_CONSIDERATIONS_DISABLED');
    assert(before.equals(db.serialize()));
  });
}

module.exports = { runDeadCapTradeFlow };
