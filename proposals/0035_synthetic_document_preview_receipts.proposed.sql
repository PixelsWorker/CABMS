-- Proposal only. Test only against disposable D1. Do not add to migrations or apply remotely.
-- Records synthetic preview receipts only; it is not an issued-document or delivery ledger.
CREATE TABLE synthetic_document_preview_receipts (
  preview_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  job_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  answer_version INTEGER NOT NULL CHECK(answer_version >= 1),
  template_revision_id TEXT NOT NULL REFERENCES template_revisions(id),
  document_type_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 16 AND 128),
  issuer_label TEXT NOT NULL CHECK(issuer_label = 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)'),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  private_object_key TEXT NOT NULL UNIQUE CHECK(private_object_key GLOB 'private/synthetic-document-previews/*'),
  byte_length INTEGER NOT NULL CHECK(byte_length > 0 AND byte_length <= 2097152),
  state TEXT NOT NULL CHECK(state IN ('RESERVED','READY_FOR_TEST_DELIVERY')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  retention_policy TEXT NOT NULL CHECK(retention_policy IN ('COTC_MINIMUM_5_YEARS','TCA2_MINIMUM_12_MONTHS','DEFAULT_1_YEAR')),
  retention_until_ms INTEGER NOT NULL CHECK(retention_until_ms >= created_at_ms + 31536000000
    AND retention_until_ms <= created_at_ms + 158112000000),
  UNIQUE(workspace_id, idempotency_key),
  FOREIGN KEY(workspace_id, job_id) REFERENCES compliance_jobs(workspace_id, id),
  FOREIGN KEY(workspace_id, job_id, occurrence_key, answer_version)
    REFERENCES compliance_signoffs(workspace_id, job_id, occurrence_key, answer_version),
  FOREIGN KEY(workspace_id, document_type_id) REFERENCES document_type_catalog(workspace_id, id)
);
CREATE INDEX synthetic_preview_job_history
  ON synthetic_document_preview_receipts(workspace_id, job_id, created_at_ms, preview_id);
CREATE TRIGGER synthetic_preview_insert_guard
BEFORE INSERT ON synthetic_document_preview_receipts
WHEN NEW.state <> 'RESERVED'
 OR NOT EXISTS (
   SELECT 1 FROM template_revisions r
   JOIN document_templates t ON t.id=r.template_id AND t.workspace_id=NEW.workspace_id
   JOIN template_revision_output o ON o.revision_id=r.id AND o.workspace_id=NEW.workspace_id
   JOIN document_type_catalog d ON d.id=o.document_type_id AND d.workspace_id=NEW.workspace_id
   WHERE r.id=NEW.template_revision_id AND r.status='PUBLISHED'
     AND t.status='ACTIVE' AND o.category='Compliance'
     AND o.document_type_id=NEW.document_type_id AND d.status='PUBLISHED'
 )
 OR NOT EXISTS (
   SELECT 1 FROM compliance_signoffs s
   JOIN compliance_jobs j ON j.workspace_id=s.workspace_id AND j.id=s.job_id
   WHERE s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id
     AND s.occurrence_key=NEW.occurrence_key AND s.answer_version=NEW.answer_version
     AND j.status='COMPLETED'
 )
 OR NOT EXISTS (
   SELECT 1 FROM document_type_catalog d WHERE d.workspace_id=NEW.workspace_id
     AND d.id=NEW.document_type_id
     AND ((replace(upper(d.code),'_','') LIKE '%COTC%'
           OR replace(upper(d.code),'_','') LIKE '%CERTIFICATEOFTEST%'
           OR replace(upper(d.code),'_','') LIKE '%TESTINGANDCOMPLIANCE%')
           AND NEW.retention_policy='COTC_MINIMUM_5_YEARS'
           AND NEW.retention_until_ms>=NEW.created_at_ms+157766400000)
       OR (upper(d.code)='TCA2' AND NEW.retention_policy='TCA2_MINIMUM_12_MONTHS'
           AND NEW.retention_until_ms>=NEW.created_at_ms+31536000000)
       OR (replace(upper(d.code),'_','') NOT LIKE '%COTC%'
           AND replace(upper(d.code),'_','') NOT LIKE '%CERTIFICATEOFTEST%'
           AND replace(upper(d.code),'_','') NOT LIKE '%TESTINGANDCOMPLIANCE%'
           AND upper(d.code)<>'TCA2'
           AND NEW.retention_policy='DEFAULT_1_YEAR'
           AND NEW.retention_until_ms>=NEW.created_at_ms+31536000000)
 )
BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE'); END;
CREATE TRIGGER synthetic_preview_state_transition
BEFORE UPDATE ON synthetic_document_preview_receipts
WHEN OLD.state <> 'RESERVED' OR NEW.state <> 'READY_FOR_TEST_DELIVERY'
 OR NEW.preview_id IS NOT OLD.preview_id
 OR NEW.workspace_id IS NOT OLD.workspace_id
 OR NEW.job_id IS NOT OLD.job_id
 OR NEW.occurrence_key IS NOT OLD.occurrence_key
 OR NEW.answer_version IS NOT OLD.answer_version
 OR NEW.template_revision_id IS NOT OLD.template_revision_id
 OR NEW.document_type_id IS NOT OLD.document_type_id
 OR NEW.idempotency_key IS NOT OLD.idempotency_key
 OR NEW.issuer_label IS NOT OLD.issuer_label
 OR NEW.source_sha256 IS NOT OLD.source_sha256
 OR NEW.content_sha256 IS NOT OLD.content_sha256
 OR NEW.private_object_key IS NOT OLD.private_object_key
 OR NEW.byte_length IS NOT OLD.byte_length
 OR NEW.created_by IS NOT OLD.created_by
 OR NEW.created_at_ms IS NOT OLD.created_at_ms
 OR NEW.retention_policy IS NOT OLD.retention_policy
 OR NEW.retention_until_ms IS NOT OLD.retention_until_ms
BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER synthetic_preview_no_delete
BEFORE DELETE ON synthetic_document_preview_receipts
BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE'); END;
