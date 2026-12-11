-- © Infinitum Corporation®. All rights reserved.
--
-- The append-only guards in 001-009 are row triggers, and PostgreSQL does not fire row DELETE triggers for TRUNCATE.
-- TRUNCATE audit_entries emptied the log in one statement, and an empty log still verifies. These statement triggers
-- refuse it on both audit tables. (A superuser can still drop or disable triggers; the signed export is the record
-- that survives that.)
DROP TRIGGER IF EXISTS audit_entries_no_truncate ON audit_entries;
CREATE TRIGGER audit_entries_no_truncate
  BEFORE TRUNCATE ON audit_entries
  FOR EACH STATEMENT EXECUTE FUNCTION eidetic_audit_append_only();

DROP TRIGGER IF EXISTS audit_checkpoints_no_truncate ON audit_checkpoints;
CREATE TRIGGER audit_checkpoints_no_truncate
  BEFORE TRUNCATE ON audit_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION eidetic_audit_append_only();
