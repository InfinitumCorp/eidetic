-- © Infinitum Corporation®. All rights reserved.
--
-- The audit page can filter on one action, newest first. Without this index a rare action walks the whole log
-- backwards through the primary key before it finds a page of rows.
CREATE INDEX IF NOT EXISTS audit_entries_action_seq_idx ON audit_entries (action, seq DESC);
