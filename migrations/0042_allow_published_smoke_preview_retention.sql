-- Proposed additive correction for the published document type code SMOKE.
-- Replaces only the receipt insertion guard; existing receipts and source records are not rewritten.
DROP TRIGGER IF EXISTS synthetic_preview_insert_guard;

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
     AND (((replace(upper(d.code),'_','') LIKE '%COTC%'
           OR replace(upper(d.code),'_','') LIKE '%CERTIFICATEOFTEST%'
           OR replace(upper(d.code),'_','') LIKE '%TESTINGANDCOMPLIANCE%')
           AND NEW.retention_policy='COTC_MINIMUM_5_YEARS'
           AND NEW.retention_until_ms>=NEW.created_at_ms+157766400000)
       OR (upper(d.code)='TCA2' AND NEW.retention_policy='TCA2_MINIMUM_12_MONTHS'
           AND NEW.retention_until_ms>=NEW.created_at_ms+31536000000)
       OR (replace(upper(d.code),'_','') IN ('JSA','SMOKE','SMOKEALARM')
           AND NEW.retention_policy='GENERAL_JOB_RECORD_MINIMUM_5_YEARS'
           AND NEW.retention_until_ms>=NEW.created_at_ms+157766400000)
       OR (replace(upper(d.code),'_','') NOT LIKE '%COTC%'
           AND replace(upper(d.code),'_','') NOT LIKE '%CERTIFICATEOFTEST%'
           AND replace(upper(d.code),'_','') NOT LIKE '%TESTINGANDCOMPLIANCE%'
           AND upper(d.code)<>'TCA2'
           AND replace(upper(d.code),'_','') NOT IN ('JSA','SMOKE','SMOKEALARM')
           AND NEW.retention_policy='DEFAULT_1_YEAR'
           AND NEW.retention_until_ms>=NEW.created_at_ms+31536000000))
 )
BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PREVIEW_SOURCE_UNAVAILABLE'); END;

