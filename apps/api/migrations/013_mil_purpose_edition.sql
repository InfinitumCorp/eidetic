-- © Infinitum Corporation®. All rights reserved.
--
-- ei·det·ic MIL™ personnel purposes use edition "mil". The original check
-- allowed only civilian and business, so a MIL deployment could not store them.

DO $$
DECLARE
  cons name;
BEGIN
  SELECT c.conname INTO cons
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE t.relname = 'purposes'
    AND n.nspname = 'public'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%edition%';
  IF cons IS NOT NULL THEN
    EXECUTE format('ALTER TABLE purposes DROP CONSTRAINT %I', cons);
  END IF;
END $$;

ALTER TABLE purposes
  ADD CONSTRAINT purposes_edition_check
  CHECK (edition IN ('civilian', 'business', 'mil'));
