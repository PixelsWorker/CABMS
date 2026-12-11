-- DRAFT FOR REVIEW ONLY. Do not run as a migration.
-- Staging ledger fences retries and lets the scheduled cleaner distinguish active
-- uploads from expired generations. Historical keys stay active through upgrade.
CREATE TABLE compliance_upload_stage_generations (
  generation_id TEXT PRIMARY KEY NOT NULL,
  upload_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('ACTIVE','RETIRED')),
  created_at INTEGER NOT NULL,
  retired_at INTEGER,
  CHECK((state='ACTIVE' AND retired_at IS NULL) OR (state='RETIRED' AND retired_at IS NOT NULL))
);
CREATE UNIQUE INDEX compliance_upload_stage_one_active
  ON compliance_upload_stage_generations(upload_id) WHERE state='ACTIVE';
CREATE INDEX compliance_upload_stage_state_time
  ON compliance_upload_stage_generations(state,created_at);

INSERT INTO compliance_upload_stage_generations(
  generation_id,upload_id,workspace_id,job_id,occurrence_key,storage_key,state,created_at,retired_at
)
SELECT 'legacy-'||u.id,u.id,u.workspace_id,u.job_id,u.occurrence_key,'stage/'||u.id,'ACTIVE',unixepoch(),NULL
FROM compliance_uploads u
WHERE NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id);

CREATE TRIGGER compliance_upload_stage_insert_guard BEFORE INSERT ON compliance_upload_stage_generations
WHEN NEW.state<>'ACTIVE' OR NEW.storage_key NOT LIKE 'stage/%' OR NOT EXISTS(
  SELECT 1 FROM compliance_uploads u WHERE u.id=NEW.upload_id AND u.workspace_id=NEW.workspace_id
    AND u.job_id=NEW.job_id AND u.occurrence_key=NEW.occurrence_key
    AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)
)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INVALID'); END;

CREATE TRIGGER compliance_upload_stage_update_guard BEFORE UPDATE ON compliance_upload_stage_generations
WHEN NEW.generation_id<>OLD.generation_id OR NEW.upload_id<>OLD.upload_id OR NEW.workspace_id<>OLD.workspace_id
  OR NEW.job_id<>OLD.job_id OR NEW.occurrence_key<>OLD.occurrence_key OR NEW.storage_key<>OLD.storage_key
  OR OLD.state<>'ACTIVE' OR NEW.state<>'RETIRED' OR NEW.retired_at IS NULL
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;

-- Keep pending storage bounded to the existing job-wide maximum of 20 across
-- every occurrence/version. Verified carry-forward does not consume pending
-- capacity; its evidence and receipt must already exist in the same batch.
DROP TRIGGER IF EXISTS compliance_upload_capacity;
CREATE TRIGGER compliance_upload_capacity BEFORE INSERT ON compliance_uploads BEGIN
  SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM compliance_photo_limits l
      WHERE l.workspace_id=NEW.workspace_id AND NEW.byte_length<=l.max_bytes
    ) OR (
      (SELECT count(*) FROM compliance_uploads u
       WHERE u.workspace_id=NEW.workspace_id AND u.job_id=NEW.job_id
         AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)) >= 20
      AND NOT EXISTS (
        -- The application must insert the evidence row first, in the same D1
        -- batch. It must represent an already verified object in this occurrence.
        SELECT 1 FROM compliance_evidence carried
        JOIN compliance_operations op ON op.id=carried.operation_id
        JOIN compliance_receipts carried_receipt ON carried_receipt.operation_id=carried.operation_id
        JOIN compliance_evidence source
          ON source.workspace_id=carried.workspace_id AND source.job_id=carried.job_id
          AND source.occurrence_key=carried.occurrence_key
          AND source.storage_key=carried.storage_key AND source.answer_version<carried.answer_version
          AND source.byte_length=carried.byte_length AND source.digest=carried.digest
        JOIN compliance_receipts receipt ON receipt.operation_id=source.operation_id
        LEFT JOIN compliance_uploads original ON original.id=source.id
          AND original.workspace_id=source.workspace_id AND original.job_id=source.job_id
          AND original.occurrence_key=source.occurrence_key
        WHERE carried.id=NEW.id AND carried.workspace_id=NEW.workspace_id
          AND carried.job_id=NEW.job_id AND carried.occurrence_key=NEW.occurrence_key
          AND carried.answer_version=NEW.answer_version AND carried.byte_length=NEW.byte_length
          AND carried.digest=NEW.digest AND (original.id IS NULL OR original.media_type=NEW.media_type)
          AND op.workspace_id=NEW.workspace_id AND op.target_id=NEW.job_id
          AND op.id=NEW.id AND op.actor_id=NEW.actor_id AND op.action='EVIDENCE'
          AND op.expected_version=NEW.job_version
      )
    ) THEN RAISE(ABORT,'EVIDENCE_INVALID') END;
END;

CREATE TRIGGER compliance_upload_stage_retirement_requires_upload BEFORE UPDATE OF state ON compliance_upload_stage_generations
WHEN NEW.state='RETIRED' AND NOT EXISTS(
  SELECT 1 FROM compliance_uploads u WHERE u.id=OLD.upload_id AND u.workspace_id=OLD.workspace_id
    AND u.job_id=OLD.job_id AND u.occurrence_key=OLD.occurrence_key
)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INVALID'); END;

-- Keep frozen records frozen; revisions are new quotation rows.
CREATE TRIGGER quotation_no_revert_to_draft
BEFORE UPDATE OF acceptance_status ON quotations
WHEN OLD.acceptance_status <> 'DRAFT' AND NEW.acceptance_status = 'DRAFT'
BEGIN
  SELECT RAISE(ABORT,'Quotation cannot return to DRAFT after sending');
END;
