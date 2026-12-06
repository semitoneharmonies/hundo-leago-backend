-- hundo-leago: foreign-key-rebuild
-- Keep every existing asset column and row unchanged; only dead-cap rows use the new columns.
-- Schema 97 has no trade_assets triggers (migration 0030 retired the old rollover triggers).
-- Preserve both existing explicit indexes. No buyout, year, trade, or history rows are rewritten.

CREATE TABLE trade_assets_dead_cap_0098 (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 36 AND id = lower(id)),
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE RESTRICT,
  trade_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('proposing_to_receiving', 'receiving_to_proposing')),
  source_team_id TEXT NOT NULL,
  destination_team_id TEXT NOT NULL,
  asset_type TEXT NOT NULL
    CHECK (asset_type IN (
      'contract',
      'prospect_right',
      'draft_pick',
      'retention_obligation',
      'buyout_obligation',
      'future_consideration',
      'requested_retention',
      'dead_cap'
    )),
  contract_id TEXT,
  player_id TEXT REFERENCES players(id) ON DELETE RESTRICT,
  draft_pick_id TEXT,
  retention_obligation_id TEXT,
  buyout_obligation_id TEXT,
  future_consideration_id TEXT,
  requested_retention_contract_id TEXT,
  requested_retention_cents INTEGER
    CHECK (requested_retention_cents IS NULL OR requested_retention_cents > 0),
  future_consideration_description TEXT
    CHECK (
      future_consideration_description IS NULL
      OR length(trim(future_consideration_description)) BETWEEN 1 AND 500
    ),
  dead_cap_annual_amount_cents INTEGER CHECK (dead_cap_annual_amount_cents IS NULL OR (dead_cap_annual_amount_cents > 0 AND dead_cap_annual_amount_cents % 25 = 0)),
  dead_cap_term_years INTEGER CHECK (dead_cap_term_years IS NULL OR dead_cap_term_years > 0),
  dead_cap_base_season_id TEXT,
  proposal_snapshot_json TEXT,
  asset_model_version INTEGER NOT NULL DEFAULT 1
    CHECK (asset_model_version IN (1, 2)),
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  CHECK ((asset_type = 'dead_cap' AND dead_cap_annual_amount_cents IS NOT NULL AND dead_cap_term_years IS NOT NULL AND dead_cap_base_season_id IS NOT NULL)
    OR (asset_type <> 'dead_cap' AND dead_cap_annual_amount_cents IS NULL AND dead_cap_term_years IS NULL AND dead_cap_base_season_id IS NULL)),
  UNIQUE (league_id, id),
  UNIQUE (trade_id, sequence),
  CHECK (source_team_id <> destination_team_id),
  CHECK (
    (
      asset_model_version = 1
      AND requested_retention_contract_id IS NULL
      AND future_consideration_description IS NULL
      AND (
        (asset_type = 'contract'
          AND contract_id IS NOT NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'prospect_right'
          AND contract_id IS NULL
          AND player_id IS NOT NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'draft_pick'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NOT NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'retention_obligation'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NOT NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'buyout_obligation'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NOT NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'future_consideration'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NOT NULL
          AND requested_retention_cents IS NULL)
        OR (asset_type = 'requested_retention'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_cents IS NOT NULL)
      )
    )
    OR (
      asset_model_version = 2
      AND proposal_snapshot_json IS NOT NULL
      AND json_valid(proposal_snapshot_json) = 1
      AND json_type(proposal_snapshot_json) = 'object'
      AND (
        (asset_type = 'dead_cap'
          AND contract_id IS NULL AND player_id IS NULL AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL AND future_consideration_description IS NULL)
        OR (asset_type = 'contract'
          AND contract_id IS NOT NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND future_consideration_description IS NULL)
        OR (asset_type = 'prospect_right'
          AND contract_id IS NULL
          AND player_id IS NOT NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND future_consideration_description IS NULL)
        OR (asset_type = 'draft_pick'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NOT NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND future_consideration_description IS NULL)
        OR (asset_type = 'retention_obligation'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NOT NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND future_consideration_description IS NULL)
        OR (asset_type = 'buyout_obligation'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NOT NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND future_consideration_description IS NULL)
        OR (asset_type = 'future_consideration'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND requested_retention_contract_id IS NULL
          AND requested_retention_cents IS NULL
          AND (
            (future_consideration_id IS NOT NULL
              AND future_consideration_description IS NULL)
            OR (future_consideration_id IS NULL
              AND future_consideration_description IS NOT NULL)
          ))
        OR (asset_type = 'requested_retention'
          AND contract_id IS NULL
          AND player_id IS NULL
          AND draft_pick_id IS NULL
          AND retention_obligation_id IS NULL
          AND buyout_obligation_id IS NULL
          AND future_consideration_id IS NULL
          AND requested_retention_contract_id IS NOT NULL
          AND requested_retention_cents IS NOT NULL
          AND future_consideration_description IS NULL)
      )
    )
  ),
  FOREIGN KEY (league_id, dead_cap_base_season_id)
    REFERENCES seasons(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, trade_id)
    REFERENCES trades(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, source_team_id)
    REFERENCES teams(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, destination_team_id)
    REFERENCES teams(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, contract_id)
    REFERENCES contracts(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, draft_pick_id)
    REFERENCES draft_picks(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, retention_obligation_id)
    REFERENCES retention_obligations(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, buyout_obligation_id)
    REFERENCES buyout_obligations(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, future_consideration_id)
    REFERENCES future_considerations(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, requested_retention_contract_id)
    REFERENCES contracts(league_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO trade_assets_dead_cap_0098 (id, league_id, trade_id, direction, source_team_id, destination_team_id, asset_type, contract_id, player_id, draft_pick_id, retention_obligation_id, buyout_obligation_id, future_consideration_id, requested_retention_contract_id, requested_retention_cents, future_consideration_description, proposal_snapshot_json, asset_model_version, sequence, created_at_ms)
SELECT id, league_id, trade_id, direction, source_team_id, destination_team_id, asset_type, contract_id, player_id, draft_pick_id, retention_obligation_id, buyout_obligation_id, future_consideration_id, requested_retention_contract_id, requested_retention_cents, future_consideration_description, proposal_snapshot_json, asset_model_version, sequence, created_at_ms FROM trade_assets;
DROP TABLE trade_assets;
ALTER TABLE trade_assets_dead_cap_0098 RENAME TO trade_assets;
CREATE INDEX trade_assets_league_trade
  ON trade_assets (league_id, trade_id);
CREATE INDEX trade_assets_reference_lookup
  ON trade_assets (
    league_id,
    asset_type,
    contract_id,
    player_id,
    draft_pick_id,
    retention_obligation_id,
    buyout_obligation_id,
    future_consideration_id,
    requested_retention_contract_id
  );

-- One immutable movement carries both sides of a transfer, so the league-wide
-- charge is conserved even when an amount is split across several buyouts.
CREATE TABLE dead_cap_ledger (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE CHECK (length(id) = 36 AND id = lower(id)),
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE RESTRICT,
  trade_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  buyout_year_id TEXT NOT NULL,
  season_id TEXT NOT NULL,
  source_team_id TEXT NOT NULL,
  destination_team_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('transfer', 'reversal')),
  reverses_id TEXT UNIQUE,
  year_status TEXT NOT NULL CHECK (year_status IN ('current', 'future')),
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0),
  UNIQUE (league_id, id),
  UNIQUE (asset_id, buyout_year_id, entry_kind),
  CHECK (source_team_id <> destination_team_id),
  CHECK ((entry_kind = 'transfer' AND reverses_id IS NULL)
    OR (entry_kind = 'reversal' AND reverses_id IS NOT NULL)),
  FOREIGN KEY (league_id, trade_id) REFERENCES trades(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, asset_id) REFERENCES trade_assets(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, buyout_year_id) REFERENCES buyout_years(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, season_id) REFERENCES seasons(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, source_team_id) REFERENCES teams(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, destination_team_id) REFERENCES teams(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, reverses_id) REFERENCES dead_cap_ledger(league_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX dead_cap_ledger_origin_year ON dead_cap_ledger(league_id, buyout_year_id, sequence);
CREATE INDEX dead_cap_ledger_trade ON dead_cap_ledger(league_id, trade_id, asset_id);

CREATE VIEW effective_buyout_year_balances AS
WITH movements AS (
  SELECT year.league_id, year.id AS buyout_year_id,
    obligation.responsible_team_id, year.penalty_cents AS amount_cents
  FROM buyout_years AS year
  JOIN buyout_obligations AS obligation
    ON obligation.league_id = year.league_id AND obligation.id = year.buyout_obligation_id
  UNION ALL
  SELECT league_id, buyout_year_id, source_team_id, -amount_cents FROM dead_cap_ledger
  UNION ALL
  SELECT league_id, buyout_year_id, destination_team_id, amount_cents FROM dead_cap_ledger
)
SELECT year.id, year.league_id, year.buyout_obligation_id, year.season_id,
  year.status, year.created_at_ms, movements.responsible_team_id,
  SUM(movements.amount_cents) AS penalty_cents
FROM movements
JOIN buyout_years AS year ON year.league_id = movements.league_id AND year.id = movements.buyout_year_id
JOIN buyout_obligations AS obligation ON obligation.league_id = year.league_id AND obligation.id = year.buyout_obligation_id
WHERE obligation.status = 'active'
GROUP BY year.id, movements.responsible_team_id
HAVING SUM(movements.amount_cents) <> 0;

CREATE TRIGGER dead_cap_ledger_immutable_update BEFORE UPDATE ON dead_cap_ledger
BEGIN SELECT RAISE(ABORT, 'dead cap transfer history is immutable'); END;
CREATE TRIGGER dead_cap_ledger_immutable_delete BEFORE DELETE ON dead_cap_ledger
BEGIN SELECT RAISE(ABORT, 'dead cap transfer history is immutable'); END;

CREATE TRIGGER dead_cap_ledger_valid_insert BEFORE INSERT ON dead_cap_ledger
WHEN NOT EXISTS (
  SELECT 1 FROM trade_assets AS asset
  JOIN trades AS trade ON trade.league_id = asset.league_id AND trade.id = asset.trade_id
  JOIN buyout_years AS year ON year.league_id = asset.league_id AND year.id = NEW.buyout_year_id
  JOIN buyout_obligations AS obligation ON obligation.league_id = year.league_id AND obligation.id = year.buyout_obligation_id
  JOIN seasons AS base_season ON base_season.league_id = asset.league_id AND base_season.id = asset.dead_cap_base_season_id
  JOIN seasons AS charged_season ON charged_season.league_id = year.league_id AND charged_season.id = year.season_id
  WHERE asset.league_id = NEW.league_id AND asset.id = NEW.asset_id
    AND asset.trade_id = NEW.trade_id AND asset.asset_type = 'dead_cap'
    AND year.season_id = NEW.season_id AND year.status = NEW.year_status
    AND year.status IN ('current', 'future') AND obligation.status = 'active'
    AND NEW.amount_cents <= asset.dead_cap_annual_amount_cents
    AND NEW.amount_cents + COALESCE((SELECT SUM(previous.amount_cents)
      FROM dead_cap_ledger AS previous WHERE previous.league_id = NEW.league_id
        AND previous.asset_id = NEW.asset_id AND previous.season_id = NEW.season_id
        AND previous.entry_kind = NEW.entry_kind), 0) <= asset.dead_cap_annual_amount_cents
    AND CAST(substr(charged_season.nhl_season_key, 1, 4) AS INTEGER)
      BETWEEN CAST(substr(base_season.nhl_season_key, 1, 4) AS INTEGER)
      AND CAST(substr(base_season.nhl_season_key, 1, 4) AS INTEGER) + asset.dead_cap_term_years - 1
    AND ((NEW.entry_kind = 'transfer' AND asset.source_team_id = NEW.source_team_id
      AND asset.destination_team_id = NEW.destination_team_id)
      OR (NEW.entry_kind = 'reversal' AND asset.destination_team_id = NEW.source_team_id
        AND asset.source_team_id = NEW.destination_team_id AND EXISTS (
          SELECT 1 FROM dead_cap_ledger AS original
          WHERE original.league_id = NEW.league_id AND original.id = NEW.reverses_id
            AND original.entry_kind = 'transfer' AND original.trade_id = NEW.trade_id
            AND original.asset_id = NEW.asset_id AND original.buyout_year_id = NEW.buyout_year_id
            AND original.season_id = NEW.season_id AND original.amount_cents = NEW.amount_cents
            AND original.source_team_id = NEW.destination_team_id AND original.destination_team_id = NEW.source_team_id
        )))
)
OR COALESCE((SELECT penalty_cents FROM effective_buyout_year_balances
  WHERE league_id = NEW.league_id AND id = NEW.buyout_year_id
    AND responsible_team_id = NEW.source_team_id), 0) < NEW.amount_cents
BEGIN SELECT RAISE(ABORT, 'dead cap transfer scope or available amount is invalid'); END;

-- A legacy whole-buyout move cannot change the base owner underneath partial
-- allocations. Original amounts and provenance remain the accounting anchor.
CREATE TRIGGER buyout_allocated_owner_immutable BEFORE UPDATE OF responsible_team_id ON buyout_obligations
WHEN NEW.responsible_team_id <> OLD.responsible_team_id AND EXISTS (
  SELECT 1 FROM dead_cap_ledger AS ledger JOIN buyout_years AS year
    ON year.league_id = ledger.league_id AND year.id = ledger.buyout_year_id
  WHERE year.league_id = OLD.league_id AND year.buyout_obligation_id = OLD.id
)
BEGIN SELECT RAISE(ABORT, 'allocated dead cap cannot move as a whole buyout'); END;

UPDATE application_metadata SET metadata_value = '98', updated_at_ms = MAX(updated_at_ms, 98)
WHERE metadata_key = 'data_model_version' AND metadata_value = '97';

