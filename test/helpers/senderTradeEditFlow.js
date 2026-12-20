const assert = require("node:assert/strict");
const { createSqliteTradeVisibility } = require("../../src/infrastructure/persistence/sqlite/SqliteTradeVisibility");
const { createAcceptTradeProposalService } = require("../../src/application/services/trades/acceptTradeProposalService");

async function runSenderTradeEditFlow(t, { createRuntime, IDS, NOW_MS, authenticated, ordinaryCreationInput, sourceState, uuid }) {
  const runtime = createRuntime(t), db = runtime.database;
  let sequence = 0;
  const create = (input = ordinaryCreationInput()) => runtime.service.create({ leagueId: IDS.league,
    input, idempotencyKey: `create-edit-${sequence++}`, authenticated: authenticated() }).proposal;
  const changedInput = (amount = 200) => {
    const input = ordinaryCreationInput();
    input.proposingAssets.find(asset => asset.type === "requested_retention").retainedAavCents = amount;
    return input;
  };
  const edit = (id, version, input = changedInput(), key = `edit-${sequence++}`, user = IDS.manager) => runtime.service.edit({
    leagueId: IDS.league, tradeId: id, expectedVersion: version, input, idempotencyKey: key, authenticated: authenticated(user),
  });
  const accept = (id, version, user = IDS.receivingManager, key = `accept-edit-${sequence++}`, service = runtime.acceptanceService) => service.accept({
    leagueId: IDS.league, input: { tradeId: id }, ...(version === undefined ? {} : { expectedVersion: version }),
    idempotencyKey: key, authenticated: authenticated(user),
  });
  const detail = (id, user = IDS.manager) => runtime.readService.read({ leagueId: IDS.league,
    tradeId: id, authenticated: authenticated(user) }).proposal;
  async function scenario(name, run) {
    await t.test(name, async () => {
      db.exec("SAVEPOINT sender_edit_case"); runtime.setNow(NOW_MS);
      try { await run(); assert.deepEqual(db.pragma("foreign_key_check"), []); }
      finally { db.exec("ROLLBACK TO sender_edit_case; RELEASE sender_edit_case"); }
    });
  }
  function clone(table, id, change) {
    const row = { ...db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id), ...change };
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(k => "@" + k).join(",")})`).run(row);
  }
  const teamC = uuid(99101), managerC = uuid(99102), membershipC = uuid(99103);
  function thirdTeam() {
    clone("users", IDS.manager, { id: managerC, email_normalized: "sender-edit-c@example.test", email_display: "sender-edit-c@example.test", display_name: "Edit Charlie", display_name_normalized: "edit charlie" });
    clone("teams", IDS.teamB, { id: teamC, name: "Edit Charlie", name_normalized: "edit charlie" });
    clone("league_memberships", IDS.membership, { id: membershipC, user_id: managerC });
    clone("team_manager_assignments", IDS.assignment, { id: uuid(99104), team_id: teamC, user_id: managerC, membership_id: membershipC });
  }
  function threeTeamInput(amount = 400) {
    return { proposingTeamId: IDS.teamA, participants: [
      { teamId: IDS.teamA, assets: [{ type: "contract", contractId: IDS.contract, destinationTeamId: IDS.teamB },
        { type: "requested_retention", contractId: IDS.contract, retainedAavCents: amount, destinationTeamId: IDS.teamB },
        { type: "prospect_right", playerId: IDS.prospectPlayer, destinationTeamId: teamC }] },
      { teamId: IDS.teamB, assets: [{ type: "dead_cap", annualAmountCents: 75, termYears: 1, baseSeasonId: IDS.currentSeason, destinationTeamId: teamC }] },
      { teamId: teamC, assets: [{ type: "draft_pick", draftPickId: IDS.draftPick, destinationTeamId: IDS.teamA }] },
    ] };
  }

  await scenario("optional note is bounded, versioned and restricted to participant managers", async () => {
    thirdTeam();
    const before = db.serialize();
    const limit = "\u{1F3D2}".repeat(100);
    for (const note of [limit + "x", null, 4, [], "abc\0def", "\ud800"]) {
      assert.throws(() => create({ ...ordinaryCreationInput(), note }), e => e.reasonCode === "TRADE_ASSET_INPUT_INVALID");
    }
    assert(before.equals(db.serialize()), "invalid notes cannot write");
    const offer = note => runtime.service.create({ leagueId: IDS.league, authenticated: authenticated(),
      idempotencyKey: "same-create-note", input: { ...ordinaryCreationInput(), note } });
    const created = offer(limit);
    const id = created.proposal.id;
    assert.equal(created.proposal.note, limit);
    assert(!JSON.stringify(created.event).includes(limit));
    assert.equal(offer(limit).replayed, true);
    assert.throws(() => offer("new note"), e => e.reasonCode === "TRADE_ASSET_IDEMPOTENCY_CONFLICT");
    const check = note => {
      const unchanged = db.serialize();
      assert.equal(detail(id).note, note);
      assert.equal(detail(id, IDS.receivingManager).note, note);
      assert.equal(runtime.repository.listVisible({ leagueId: IDS.league, viewerUserId: IDS.receivingManager,
        viewerMembershipId: IDS.receivingMembership }).find(p => p.id === id)?.note, note);
      assert.equal(detail(id, managerC).note, undefined);
      assert(!JSON.stringify(detail(id).history).includes("privateNote"));
      assert(unchanged.equals(db.serialize()));
    };
    check(limit);
    const text = "Room for a pick?\nI can retain 25%.";
    const edited = edit(id, 1, { ...changedInput(), note: text }, "first-note");
    assert.equal(edited.proposal.note, text);
    assert(!JSON.stringify(edited.event).includes("privateNote"));
    assert.throws(() => edit(id, 1, { ...changedInput(), note: "different" }, "first-note"),
      e => e.reasonCode === "TRADE_ASSET_IDEMPOTENCY_CONFLICT");
    check(text);
    edit(id, 2, changedInput(300));
    check(text);
    edit(id, 3, { ...changedInput(300), note: "" });
    check(undefined);
    edit(id, 4, { ...changedInput(300), note: "NegotiationOnly" });
    check("NegotiationOnly");
    await accept(id, 5);
    const outsider = detail(id, managerC);
    assert.equal(outsider.detailsVisible, true);
    assert.doesNotMatch(JSON.stringify(outsider), /privateNote|NegotiationOnly|Room for a pick/);
    for (const table of ["notifications", "outbox_events", "league_activity"]) {
      const data = JSON.stringify(db.prepare("SELECT * FROM " + table).all());
      assert(!data.includes(limit));
      assert.doesNotMatch(data, /privateNote|NegotiationOnly|Room for a pick/);
    }
  });

  await scenario("same identity, original timing, atomic audit/publication and exact replay survive a later edit", async () => {
    const original = create(), ownership = sourceState(db);
    runtime.setNow(NOW_MS + 1000);
    const first = edit(original.id, 1, changedInput(), "same-edit");
    assert.equal(first.code, "TRADE_PROPOSAL_EDITED");
    assert.equal(first.proposal.id, original.id); assert.equal(first.proposal.version, 2);
    for (const key of ["createdAtMs", "expiresAtMs", "effectiveDeadlineAtMs"]) assert.equal(first.proposal[key], original[key]);
    assert.deepEqual(first.proposal.senderEdit, { editCount: 1, lastEditedAtMs: NOW_MS + 1000 });
    assert.equal(sourceState(db), ownership);
    const audit = JSON.parse(db.prepare("SELECT metadata_json FROM trade_events WHERE id = ?").get(first.event.id).metadata_json);
    assert.equal(audit.previousVersion, 1); assert.equal(audit.version, 2);
    assert(audit.previousAssets.length); assert(audit.assets.length); assert(audit.revisionResult);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM league_activity WHERE related_id = ? AND event_type = 'trade_proposal_edited'").get(original.id).n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox_events WHERE aggregate_id = ? AND event_type = 'trade.changed'").get(original.id).n, 2);
    runtime.setNow(NOW_MS + 2000);
    const second = edit(original.id, 2, changedInput(300));
    assert.equal(second.proposal.senderEdit.editCount, 2);
    const beforeReplay = db.serialize();
    const replay = edit(original.id, 1, changedInput(), "same-edit");
    assert.equal(replay.code, "TRADE_PROPOSAL_REPLAYED");
    assert.deepEqual(replay.proposal, first.proposal); assert.deepEqual(replay.event, first.event);
    assert.equal(beforeReplay.equals(db.serialize()), true);
    assert.throws(() => edit(original.id, 2, changedInput(), "same-edit"), /invalid/);
    const current = detail(original.id), history = current.history.find(e => e.type === "proposal_edited");
    assert.deepEqual(current.senderEdit, second.proposal.senderEdit);
    for (const key of ["revisionResult", "idempotencyRequestId", "previousAssets", "assets"]) assert.equal(history.metadata[key], undefined);
    assert.equal(beforeReplay.equals(db.serialize()), true, "detail GET and rejected duplicate do not write");
    if (process.env.SENDER_EDIT_FIXTURE_PATH) {
      require("node:fs").writeFileSync(process.env.SENDER_EDIT_FIXTURE_PATH, JSON.stringify({
        editResponse: second,
        detailResponse: runtime.readService.read({ leagueId: IDS.league, tradeId: original.id, authenticated: authenticated() }),
        listResponse: { code: "TRADE_PROPOSALS_FOUND", proposals: runtime.repository.listVisible({ leagueId: IDS.league,
          viewerUserId: IDS.manager, viewerMembershipId: IDS.membership }) },
      }, null, 2));
    }
  });

  await scenario("edited acceptance rejects absent/stale versions and executes only the displayed new terms", async () => {
    const original = create(); edit(original.id, 1);
    const bytes = db.serialize();
    for (const version of [undefined, 1]) await assert.rejects(accept(original.id, version), e => e.reasonCode === "TRADE_EXECUTION_VERSION_CONFLICT");
    assert.equal(bytes.equals(db.serialize()), true);
    const accepted = await accept(original.id, 2, IDS.receivingManager, "accept-current");
    assert.equal(accepted.proposal.status, "Accepted");
    assert.equal(db.prepare("SELECT retained_aav_cents FROM retention_obligations WHERE contract_id = ? AND responsible_team_id = ? AND status = 'active'")
      .get(IDS.contract, IDS.teamA).retained_aav_cents, 200, "acceptance executes the revised retention amount");
    const committed = db.serialize();
    const replay = await accept(original.id, 2, IDS.receivingManager, "accept-current");
    assert.equal(replay.code, "TRADE_ACCEPTANCE_REPLAYED"); assert.equal(committed.equals(db.serialize()), true);
    assert.throws(() => edit(original.id, accepted.proposal.version), e => e.reasonCode === "TRADE_LIFECYCLE_NOT_PENDING");
  });

  await scenario("an edit racing a legacy acceptance is rejected inside the acceptance transaction", async () => {
    const original = create();
    const service = createAcceptTradeProposalService({ leagueAuthorization: runtime.leagueAuthorization,
      teamAuthorization: runtime.teamAuthorization, clock: runtime.clock, secureRandom: runtime.secureRandom,
      lateLockCoordinator: { coordinateCommittedRoster: async () => ({ status: "not_applicable" }) },
      repository: { ...runtime.repository, findLifecycleParticipants(input) {
        const before = runtime.repository.findLifecycleParticipants(input); edit(original.id, 1); return before;
      } } });
    await assert.rejects(accept(original.id, undefined, IDS.receivingManager, "raced-accept", service),
      e => e.reasonCode === "TRADE_EXECUTION_VERSION_CONFLICT");
    assert.equal(detail(original.id).version, 2); assert.equal(detail(original.id).status, "Pending");
  });

  await scenario("three-team edits ignore proposer consent and lock after the first invited acceptance", async () => {
    thirdTeam(); db.prepare("UPDATE draft_picks SET current_owner_team_id = ? WHERE id = ?").run(teamC, IDS.draftPick);
    const original = create({ ...threeTeamInput(), note: "Shared with all three" }), ownership = sourceState(db);
    assert.equal(detail(original.id, managerC).note, "Shared with all three");
    assert.equal(detail(original.id, IDS.receivingManager).note, "Shared with all three");
    const revised = edit(original.id, 1, threeTeamInput(200));
    assert.deepEqual(revised.proposal.participants.map(p => p.decision), ["accepted", "pending", "pending"]);
    await accept(original.id, 2);
    assert.equal(sourceState(db), ownership);
    const bytes = db.serialize();
    assert.throws(() => edit(original.id, 3, threeTeamInput(300)), e => e.reasonCode === "TRADE_LIFECYCLE_NOT_PENDING");
    assert.equal(bytes.equals(db.serialize()), true);
    const final = await accept(original.id, 3, managerC);
    assert.equal(final.proposal.status, "Accepted");
  });

  await scenario("current manager and original sender are both required; recipients and administrators cannot edit", async () => {
    const original = create();
    for (const user of [IDS.receivingManager, IDS.commissioner, IDS.platformAdministrator]) {
      assert.throws(() => edit(original.id, 1, changedInput(), `denied-${user}`, user));
    }
    db.prepare("UPDATE team_manager_assignments SET user_id = ?, membership_id = ? WHERE id = ?")
      .run(IDS.receivingManager, IDS.receivingMembership, IDS.assignment);
    const bytes = db.serialize();
    assert.throws(() => edit(original.id, 1));
    assert.throws(() => edit(original.id, 1, changedInput(), "replacement", IDS.receivingManager), e => e.reasonCode === "TRADE_LIFECYCLE_ROLE_DENIED");
    assert.equal(bytes.equals(db.serialize()), true);
  });

  await scenario("participants, asset ownership, retention and dead-cap limits are revalidated without writes", async () => {
    thirdTeam(); const original = create(), bytes = db.serialize();
    const swapped = { ...changedInput(), receivingTeamId: teamC };
    const excessiveRetention = changedInput(100000);
    const excessiveDeadCap = changedInput(); excessiveDeadCap.receivingAssets[0].annualAmountCents = 100000;
    for (const input of [swapped, excessiveRetention, excessiveDeadCap]) assert.throws(() => edit(original.id, 1, input));
    assert.throws(() => edit(original.id, 2), e => e.reasonCode === "TRADE_LIFECYCLE_VERSION_CONFLICT");
    assert.equal(bytes.equals(db.serialize()), true);
    db.prepare("UPDATE draft_picks SET current_owner_team_id = ? WHERE id = ?").run(IDS.teamB, IDS.draftPick);
    const moved = db.serialize(); assert.throws(() => edit(original.id, 1)); assert.equal(moved.equals(db.serialize()), true);
  });

  await scenario("expiry and previously accepted commissioner-held proposals cannot be edited", async () => {
    const original = create(); runtime.setNow(original.effectiveDeadlineAtMs);
    assert.throws(() => edit(original.id, 1)); runtime.setNow(NOW_MS);
    db.prepare(`INSERT INTO trade_future_consideration_acceptances
      (id, league_id, season_id, trade_id, accepted_by_user_id, accepted_by_membership_id, accepted_authority, accepted_at_ms, trade_version_after)
      VALUES (?, ?, ?, ?, ?, ?, 'manager', ?, 2)`)
      .run(uuid(99200), IDS.league, IDS.currentSeason, original.id, IDS.receivingManager, IDS.receivingMembership, NOW_MS);
    assert.throws(() => edit(original.id, 1), e => e.reasonCode === "TRADE_LIFECYCLE_NOT_PENDING");
  });

  await scenario("publication failure rolls back assets, version, audit and idempotency together", async () => {
    const original = create();
    db.exec("CREATE TEMP TRIGGER reject_sender_edit_publication BEFORE INSERT ON league_activity WHEN NEW.event_type = 'trade_proposal_edited' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END");
    const bytes = db.serialize(); assert.throws(() => edit(original.id, 1));
    assert.equal(bytes.equals(db.serialize()), true); assert.equal(detail(original.id).version, 1);
    db.exec("DROP TRIGGER reject_sender_edit_publication");
  });

  await scenario("unrelated viewers cannot see pending edit terms or abandoned terms after completion", async () => {
    thirdTeam(); const original = create(); edit(original.id, 1);
    const visibility = createSqliteTradeVisibility(db), viewer = { viewerUserId: managerC, viewerMembershipId: membershipC };
    const activity = db.prepare("SELECT * FROM league_activity WHERE related_id = ? AND event_type = 'trade_proposal_edited'").get(original.id);
    const creationActivity = db.prepare("SELECT * FROM league_activity WHERE related_id = ? AND event_type = 'trade_proposal_created'").get(original.id);
    assert(creationActivity.metadata_json.includes(IDS.contract), "original terms remain in durable internal audit");
    const senderView = visibility.projectActivity(creationActivity, { viewerUserId: IDS.manager, viewerMembershipId: IDS.membership });
    assert(!senderView.metadata_json.includes(IDS.contract), "superseded activity terms are hidden even from the sender's normal feed");
    const hidden = visibility.projectActivity(activity, viewer);
    assert.equal(JSON.parse(hidden.metadata_json).detailsVisible, false);
    assert(!hidden.metadata_json.includes(IDS.contract));
    assert.equal(detail(original.id, managerC).senderEdit, undefined);
    await accept(original.id, 2);
    const publicHistory = detail(original.id, managerC).history.filter(e => e.type === "proposal_edited");
    assert.equal(publicHistory.length, 1);
    assert(!JSON.stringify(publicHistory).includes(IDS.contract));
    const publicActivity = visibility.projectActivity(activity, viewer);
    assert(!publicActivity.metadata_json.includes(IDS.contract));
    const publicCreation = visibility.projectActivity(creationActivity, viewer);
    assert.deepEqual(JSON.parse(publicCreation.metadata_json), { proposalId: original.id, originalTermsSuperseded: true });
    assert(!publicCreation.metadata_json.includes(IDS.contract), "completion must not reveal abandoned original terms");
    assert.equal(db.prepare("SELECT metadata_json FROM league_activity WHERE id = ?").get(creationActivity.id).metadata_json,
      creationActivity.metadata_json, "read-only redaction must not rewrite original audit evidence");
  });
}

module.exports = { runSenderTradeEditFlow };
