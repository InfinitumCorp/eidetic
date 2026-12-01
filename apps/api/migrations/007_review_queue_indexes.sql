-- © Infinitum Corporation®. All rights reserved.
-- Candidate lookups by search (review queue, review detail, subject access) scanned the whole table.
-- The review queue is listed newest first.

CREATE INDEX IF NOT EXISTS match_candidates_search_idx ON match_candidates (search_id, rank);
CREATE INDEX IF NOT EXISTS reviews_created_idx ON reviews (created_at);
