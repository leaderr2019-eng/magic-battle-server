-- Read-only preflight. Existing production data is not changed.
SELECT
  to_regclass('public.saves') IS NOT NULL AS saves_exists,
  to_regclass('public.pet_receipts') IS NOT NULL AS pet_receipts_exists,
  to_regprocedure('public.mb_pet_commit(text,integer,jsonb,text,jsonb)') IS NOT NULL AS pet_commit_exists,
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mb_pet_save_guard' AND tgrelid=to_regclass('public.saves') AND NOT tgisinternal) AS pet_guard_exists;
