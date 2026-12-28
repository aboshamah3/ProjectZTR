-- A finished CSV import keeps no copy of the file: the bytes stay
-- only while the job is queued or running. Clears them on imports that already finished; the hash,
-- size and column list stay.
UPDATE "source_record" sr
SET "raw" = sr."raw" - 'contentBase64'
WHERE sr."raw" ? 'contentBase64'
  AND sr."raw" ->> 'kind' = 'csv_import'
  AND NOT EXISTS (
    SELECT 1 FROM "import_job" j
    WHERE j."source_record_id" = sr."id" AND j."status" IN ('queued', 'running')
  );
