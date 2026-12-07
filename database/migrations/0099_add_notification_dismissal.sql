-- Inbox deletion preserves notification evidence and delivery deduplication.
-- Existing rows keep their prior visibility and content.
ALTER TABLE notifications ADD COLUMN dismissed_at_ms INTEGER
  CHECK (dismissed_at_ms IS NULL OR dismissed_at_ms >= created_at_ms);

UPDATE application_metadata SET metadata_value = '99', updated_at_ms = MAX(updated_at_ms, 99)
WHERE metadata_key = 'data_model_version' AND metadata_value = '98';
