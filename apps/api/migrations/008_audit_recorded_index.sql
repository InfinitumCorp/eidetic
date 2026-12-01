-- © Infinitum Corporation®. All rights reserved.
--
-- Usage figures read the audit log by time window. Index the time so that read stays small as the log grows.
CREATE INDEX IF NOT EXISTS audit_entries_recorded_idx ON audit_entries (recorded_at);
