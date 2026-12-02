-- © Infinitum Corporation®. All rights reserved.
--
-- Each checkpoint keeps the Merkle frontier after it (one subtree root per set bit of the leaf count), so the next
-- audit entry's root costs a few hashes instead of a read of every earlier entry. NULL on checkpoints written before
-- this migration, or by an older API version: the API then reads every hash once and stores the frontier again.
-- Verification never trusts this column; it recomputes every root from the entries.
ALTER TABLE audit_checkpoints ADD COLUMN IF NOT EXISTS frontier JSONB;

-- Checkpoints stay append-only. The one allowed update is still 004's: a checkpoint may gain an Ed25519 signature
-- once. That update may not touch the frontier either.
CREATE OR REPLACE FUNCTION eidetic_checkpoint_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit store is append-only';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.signature LIKE 'ed25519:%'
       AND OLD.signature NOT LIKE 'ed25519:%'
       AND NEW.through_seq IS NOT DISTINCT FROM OLD.through_seq
       AND NEW.leaf_count IS NOT DISTINCT FROM OLD.leaf_count
       AND NEW.merkle_root IS NOT DISTINCT FROM OLD.merkle_root
       AND NEW.computed_at IS NOT DISTINCT FROM OLD.computed_at
       AND NEW.frontier IS NOT DISTINCT FROM OLD.frontier THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'audit store is append-only';
  END IF;
  RETURN NEW;
END;
$$;
