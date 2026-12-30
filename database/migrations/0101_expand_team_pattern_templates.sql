-- Expand the team pattern catalogue. Replace only the last column on teams
-- so references to teams and its existing rows stay intact.
ALTER TABLE teams
  ADD COLUMN expanded_pattern_template TEXT NOT NULL DEFAULT 'even-two'
  CHECK (
    expanded_pattern_template IN (
      'even-two',
      'even-three',
      'wide-centre-stripe',
      'thin-centre-stripe',
      'triple-pinstripe',
      'double-accent-bands',
      'angular-peak',
      'mirrored-centre-band',
      'offset-outlined-stack',
      'layered-six-band',
      'alternating-ladder',
      'double-hairline',
      'double-light-top-accent',
      'layered-monochrome',
      'split-colour-block',
      'two-tone-stack',
      'outlined-block',
      'layered-contrast',
      'mirrored-seven-band',
      'accent-line-band',
      'outlined-centre',
      'two-stage-contrast',
      'layered-double-light',
      'tiger',
      'leopard',
      'cowhide',
      'camouflage',
      'snake-scales',
      'honeycomb',
      'checkerboard',
      'argyle',
      'chevrons',
      'ocean-waves',
      'two-colour-gradient',
      'three-colour-gradient',
      'zebra',
      'racing-stripes',
      'diagonal-sash',
      'broken-centre',
      'piano-keys',
      'stair-steps',
      'speed-lines',
      'buffalo-plaid',
      'houndstooth',
      'halftone',
      'lightning',
      'alpine',
      'shark-teeth',
      'wing-bars',
      'rink-lines',
      'braided-stripe',
      'claw-marks',
      'folded-ribbon',
      'diamond-band',
      'sunburst',
      'topographic',
      'checkered-flag',
      'ice-shards',
      'northern-lights',
      'flames',
      'twin-rail',
      'terrace',
      'split-cuff',
      'centre-trio',
      'thin-ice',
      'graduated-bars',
      'hockey-sticks',
      'rinkside',
      'goalie-mask',
      'skate-laces',
      'power-play',
      'ice-resurfacer',
      'skate-marks',
      'pond-hockey',
      'pacific-sunset',
      'moonlit-pines',
      'canyon-river',
      'storm-front',
      'desert-night',
      'city-lights',
      'lighthouse',
      'volcanic-island',
      'solar-eclipse',
      'ringed-planet',
      'cherry-blossoms',
      'rolling-hills',
      'misty-lake',
      'skyline-bridge',
      'tropical-shore',
      'art-deco',
      'circuit-board',
      'carbon-fibre',
      'peacock',
      'molten-lava',
      'op-art',
      'stained-glass',
      'ink-splash',
      'vines',
      'climbing-ivy',
      'fern-fronds',
      'thorn-vine',
      'grapevine',
      'flowering-vine',
      'golden-laurel',
      'sound-wave',
      'herringbone',
      'dragon-scales',
      'retro-arcade'
    )
  );

UPDATE teams
SET expanded_pattern_template = pattern_template
WHERE pattern_template <> 'even-two';

ALTER TABLE teams DROP COLUMN pattern_template;
ALTER TABLE teams RENAME COLUMN expanded_pattern_template TO pattern_template;

-- The final identity table has a cross-column CHECK. Preserve the original
-- identities (including logo bytes) independently of current team settings.
-- The migration transaction keeps foreign keys enabled throughout.
CREATE TEMP TABLE migration_0101_identities AS
  SELECT rowid AS original_rowid, * FROM standings_snapshot_team_identities;

DROP TABLE standings_snapshot_team_identities;

-- Each allowed template belongs to exactly one of the two colour-count lists.
CREATE TABLE standings_snapshot_team_identities (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 36 AND id = lower(id)),
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE RESTRICT,
  season_id TEXT NOT NULL,
  standings_snapshot_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  team_display_name TEXT NOT NULL
    CHECK (
      team_display_name = trim(team_display_name)
      AND length(team_display_name) BETWEEN 1 AND 120
    ),
  primary_colour TEXT NOT NULL
    CHECK (
      length(primary_colour) = 7
      AND primary_colour = lower(primary_colour)
      AND primary_colour
        GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
    ),
  secondary_colour TEXT NOT NULL
    CHECK (
      length(secondary_colour) = 7
      AND secondary_colour = lower(secondary_colour)
      AND secondary_colour
        GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
    ),
  tertiary_colour TEXT
    CHECK (
      tertiary_colour IS NULL
      OR (
        length(tertiary_colour) = 7
        AND tertiary_colour = lower(tertiary_colour)
        AND tertiary_colour
          GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
      )
    ),
  pattern_template TEXT NOT NULL,
  source_logo_object_id TEXT
    CHECK (
      source_logo_object_id IS NULL
      OR (
        length(source_logo_object_id) = 36
        AND source_logo_object_id = lower(source_logo_object_id)
      )
    ),
  logo_media_type TEXT
    CHECK (
      logo_media_type IS NULL
      OR logo_media_type IN ('image/png', 'image/jpeg', 'image/webp')
    ),
  logo_byte_length INTEGER
    CHECK (
      logo_byte_length IS NULL
      OR logo_byte_length BETWEEN 1 AND 524288
    ),
  logo_width INTEGER
    CHECK (logo_width IS NULL OR logo_width BETWEEN 1 AND 2048),
  logo_height INTEGER
    CHECK (logo_height IS NULL OR logo_height BETWEEN 1 AND 2048),
  logo_content_sha256 TEXT
    CHECK (
      logo_content_sha256 IS NULL
      OR (
        length(logo_content_sha256) = 64
        AND logo_content_sha256 = lower(logo_content_sha256)
        AND logo_content_sha256 NOT GLOB '*[^0-9a-f]*'
      )
    ),
  logo_content_bytes BLOB
    CHECK (
      logo_content_bytes IS NULL
      OR typeof(logo_content_bytes) = 'blob'
    ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (league_id, id),
  UNIQUE (standings_snapshot_id, team_id),
  FOREIGN KEY (league_id, season_id)
    REFERENCES seasons(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, standings_snapshot_id)
    REFERENCES standings_snapshots(league_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (league_id, team_id)
    REFERENCES teams(league_id, id) ON DELETE RESTRICT,
  CHECK (
    (
      pattern_template IN (
        'even-two',
        'wide-centre-stripe',
        'thin-centre-stripe',
        'triple-pinstripe',
        'double-accent-bands',
        'angular-peak',
        'tiger',
        'cowhide',
        'honeycomb',
        'checkerboard',
        'two-colour-gradient',
        'zebra',
        'diagonal-sash',
        'piano-keys',
        'speed-lines',
        'houndstooth',
        'halftone',
        'lightning',
        'claw-marks',
        'sunburst',
        'topographic',
        'checkered-flag',
        'twin-rail',
        'centre-trio',
        'graduated-bars',
        'skate-marks',
        'carbon-fibre',
        'op-art',
        'ink-splash',
        'vines',
        'climbing-ivy',
        'fern-fronds',
        'thorn-vine',
        'herringbone'
      )
      AND tertiary_colour IS NULL
    )
    OR
    (
      pattern_template IN (
        'even-three',
        'mirrored-centre-band',
        'offset-outlined-stack',
        'layered-six-band',
        'alternating-ladder',
        'double-hairline',
        'double-light-top-accent',
        'layered-monochrome',
        'split-colour-block',
        'two-tone-stack',
        'outlined-block',
        'layered-contrast',
        'mirrored-seven-band',
        'accent-line-band',
        'outlined-centre',
        'two-stage-contrast',
        'layered-double-light',
        'leopard',
        'camouflage',
        'snake-scales',
        'argyle',
        'chevrons',
        'ocean-waves',
        'three-colour-gradient',
        'racing-stripes',
        'broken-centre',
        'stair-steps',
        'buffalo-plaid',
        'alpine',
        'shark-teeth',
        'wing-bars',
        'rink-lines',
        'braided-stripe',
        'folded-ribbon',
        'diamond-band',
        'ice-shards',
        'northern-lights',
        'flames',
        'terrace',
        'split-cuff',
        'thin-ice',
        'hockey-sticks',
        'rinkside',
        'goalie-mask',
        'skate-laces',
        'power-play',
        'ice-resurfacer',
        'pond-hockey',
        'pacific-sunset',
        'moonlit-pines',
        'canyon-river',
        'storm-front',
        'desert-night',
        'city-lights',
        'lighthouse',
        'volcanic-island',
        'solar-eclipse',
        'ringed-planet',
        'cherry-blossoms',
        'rolling-hills',
        'misty-lake',
        'skyline-bridge',
        'tropical-shore',
        'art-deco',
        'circuit-board',
        'peacock',
        'molten-lava',
        'stained-glass',
        'grapevine',
        'flowering-vine',
        'golden-laurel',
        'sound-wave',
        'dragon-scales',
        'retro-arcade'
      )
      AND tertiary_colour IS NOT NULL
    )
  ),
  CHECK (
    (
      source_logo_object_id IS NULL
      AND logo_media_type IS NULL
      AND logo_byte_length IS NULL
      AND logo_width IS NULL
      AND logo_height IS NULL
      AND logo_content_sha256 IS NULL
      AND logo_content_bytes IS NULL
    )
    OR
    (
      source_logo_object_id IS NOT NULL
      AND logo_media_type IS NOT NULL
      AND logo_byte_length IS NOT NULL
      AND logo_width IS NOT NULL
      AND logo_height IS NOT NULL
      AND logo_content_sha256 IS NOT NULL
      AND logo_content_bytes IS NOT NULL
      AND length(logo_content_bytes) = logo_byte_length
    )
  )
) STRICT;

-- Restore historical rows before reattaching the three original identity
-- triggers, which correctly reject writes to already finalized snapshots.
INSERT INTO standings_snapshot_team_identities (
  rowid, id, league_id, season_id, standings_snapshot_id, team_id,
  team_display_name, primary_colour, secondary_colour, tertiary_colour,
  pattern_template, source_logo_object_id, logo_media_type, logo_byte_length,
  logo_width, logo_height, logo_content_sha256, logo_content_bytes, created_at_ms
)
SELECT * FROM migration_0101_identities;
DROP TABLE migration_0101_identities;

CREATE INDEX standings_snapshot_team_identities_league_snapshot
  ON standings_snapshot_team_identities (
    league_id,
    season_id,
    standings_snapshot_id
  );
CREATE TRIGGER standings_snapshot_team_identities_consistency_insert
BEFORE INSERT ON standings_snapshot_team_identities
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM standings_snapshots
    WHERE standings_snapshots.league_id = NEW.league_id
      AND standings_snapshots.season_id = NEW.season_id
      AND standings_snapshots.id = NEW.standings_snapshot_id
      AND standings_snapshots.status = 'final'
  ) THEN RAISE(
    ABORT,
    'standings team identity requires a staged final snapshot'
  ) END;

  SELECT CASE WHEN EXISTS (
    SELECT 1
    FROM standings_snapshot_finalizations
    WHERE standings_snapshot_finalizations.league_id = NEW.league_id
      AND standings_snapshot_finalizations.season_id = NEW.season_id
      AND standings_snapshot_finalizations.standings_snapshot_id =
        NEW.standings_snapshot_id
  ) THEN RAISE(
    ABORT,
    'final standings team identities are immutable'
  ) END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM teams
    WHERE teams.league_id = NEW.league_id
      AND teams.id = NEW.team_id
  ) OR NOT (
    EXISTS (
      SELECT 1
      FROM matchups
      WHERE matchups.league_id = NEW.league_id
        AND matchups.season_id = NEW.season_id
        AND NEW.team_id IN (
          matchups.home_team_id,
          matchups.away_team_id
        )
    )
    OR EXISTS (
      SELECT 1
      FROM matchup_byes
      WHERE matchup_byes.league_id = NEW.league_id
        AND matchup_byes.season_id = NEW.season_id
        AND matchup_byes.team_id = NEW.team_id
    )
  ) THEN RAISE(
    ABORT,
    'standings team identity requires an exact season participant'
  ) END;
END;

CREATE TRIGGER standings_snapshot_team_identities_immutable_update
BEFORE UPDATE ON standings_snapshot_team_identities
BEGIN
  SELECT RAISE(
    ABORT,
    'standings team identities are immutable'
  );
END;

CREATE TRIGGER standings_snapshot_team_identities_immutable_delete
BEFORE DELETE ON standings_snapshot_team_identities
WHEN EXISTS (
  SELECT 1
  FROM standings_snapshot_finalizations
  WHERE standings_snapshot_finalizations.league_id = OLD.league_id
    AND standings_snapshot_finalizations.season_id = OLD.season_id
    AND standings_snapshot_finalizations.standings_snapshot_id =
      OLD.standings_snapshot_id
)
BEGIN
  SELECT RAISE(
    ABORT,
    'final standings team identities cannot be deleted'
  );
END;

UPDATE application_metadata
SET metadata_value = '101', updated_at_ms = MAX(updated_at_ms, 101)
WHERE metadata_key = 'data_model_version' AND metadata_value = '100';
