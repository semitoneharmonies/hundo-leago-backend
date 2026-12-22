-- Tourno rooms belong to Hundo accounts independently of league membership.
CREATE TABLE tourno_rooms (
  code TEXT PRIMARY KEY NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object')
) STRICT;

CREATE TABLE tourno_seats (
  user_id TEXT NOT NULL REFERENCES users(id),
  code TEXT NOT NULL REFERENCES tourno_rooms(code),
  joined_at_ms INTEGER NOT NULL CHECK (joined_at_ms >= 0),
  PRIMARY KEY (user_id, code)
) STRICT;
CREATE INDEX tourno_seats_recent ON tourno_seats (user_id, joined_at_ms DESC, code);

-- Preserve every published revision, including manual corrections.
CREATE TABLE tourno_reports (
  game_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  data TEXT NOT NULL CHECK (json_valid(data)),
  recorded_at_ms INTEGER NOT NULL,
  PRIMARY KEY(game_id,revision)
) STRICT;

UPDATE application_metadata SET metadata_value = '100', updated_at_ms = MAX(updated_at_ms, 100)
WHERE metadata_key = 'data_model_version' AND metadata_value = '99';
