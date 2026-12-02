-- © Infinitum Corporation®. All rights reserved.
--
-- A subject access report reads only one person's audit entries: those naming them, and the search and review
-- entries of searches they came up in. Index both lookups so the report stays small as the log grows.
CREATE INDEX IF NOT EXISTS match_candidates_cid_idx ON match_candidates (cid);
CREATE INDEX IF NOT EXISTS audit_entries_subject_idx ON audit_entries ((attestation->>'subjectCid'));
CREATE INDEX IF NOT EXISTS audit_entries_search_idx ON audit_entries ((attestation->>'searchId'));
