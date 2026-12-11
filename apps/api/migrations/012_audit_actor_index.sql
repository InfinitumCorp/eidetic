-- © Infinitum Corporation®. All rights reserved.
--
-- The audit page can filter on who acted, newest first. Without this index a person with few entries walks the whole
-- log backwards through the primary key before it finds a page of rows.
CREATE INDEX IF NOT EXISTS audit_entries_actor_seq_idx ON audit_entries (actor_id, seq DESC);
