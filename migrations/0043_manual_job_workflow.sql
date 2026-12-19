-- REVIEW-ONLY CANDIDATE; NOT REGISTERED OR APPLIED TO ANY PERSISTENT TARGET.
-- Full descendant-table preservation was exercised only on disposable
-- synthetic SQLite and Workerd/D1 fixtures; this is not live acceptance.
-- Exact proposed sequence for isolated disposable validation only.
-- No live D1, production, MYOB, account, or deployment use is authorized.
-- Parent rebuild retains all 41-migration typed job rows and the 16 inbound
-- composite FK columns. Existing trigger/view definitions are recreated below.

PRAGMA defer_foreign_keys = ON;

-- Technician presentation profile and default follow the existing workspace
-- profile contract (no role change, duplicate user, or signing grant).
ALTER TABLE workspace_settings ADD COLUMN default_technician_user_id TEXT;
CREATE TABLE workspace_technician_profiles (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  display_name TEXT NOT NULL CHECK(length(trim(display_name)) BETWEEN 1 AND 100),
  active INTEGER NOT NULL CHECK(active IN (0,1)), version INTEGER NOT NULL CHECK(version>=1),
  created_by TEXT NOT NULL REFERENCES users(id), updated_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(workspace_id,user_id)
);
CREATE TABLE workspace_technician_profile_events (
  event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id), actor_user_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL CHECK(operation IN ('CREATE','UPDATE','REVOKE')),
  previous_display_name TEXT, new_display_name TEXT NOT NULL,
  previous_active INTEGER CHECK(previous_active IN (0,1)), new_active INTEGER NOT NULL CHECK(new_active IN (0,1)),
  version INTEGER NOT NULL CHECK(version>=1), occurred_at TEXT NOT NULL
);

-- Versioned baseline rows distinguish absent configuration from an explicit
-- empty configured baseline. Every mutation is recorded in immutable events.
CREATE TABLE compliance_manual_requirement_baselines (
  id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  brand_id TEXT NOT NULL, context_key TEXT NOT NULL CHECK(length(trim(context_key)) BETWEEN 1 AND 128),
  version INTEGER NOT NULL CHECK(version>=1), configured INTEGER NOT NULL CHECK(configured=1),
  sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1)),
  approval_reference TEXT NOT NULL CHECK(length(trim(approval_reference)) BETWEEN 1 AND 200),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  approved_by TEXT NOT NULL REFERENCES users(id), approved_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
  UNIQUE(workspace_id,id), UNIQUE(workspace_id,brand_id,context_key,version)
);
CREATE TABLE compliance_manual_baseline_forms (
  workspace_id TEXT NOT NULL, baseline_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
  revision_id TEXT NOT NULL, PRIMARY KEY(workspace_id,baseline_id,occurrence_key),
  UNIQUE(workspace_id,baseline_id,revision_id),
  FOREIGN KEY(workspace_id,baseline_id) REFERENCES compliance_manual_requirement_baselines(workspace_id,id),
  FOREIGN KEY(workspace_id,revision_id) REFERENCES form_revisions(workspace_id,id)
);
CREATE TABLE compliance_manual_baseline_events (
  id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL, brand_id TEXT NOT NULL, context_key TEXT NOT NULL,
  version INTEGER NOT NULL, actor_id TEXT NOT NULL REFERENCES users(id), operation_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  reason TEXT NOT NULL, approval_reference TEXT NOT NULL, occurred_at TEXT NOT NULL,
  UNIQUE(workspace_id,actor_id,operation_key,brand_id,context_key),
  UNIQUE(workspace_id,brand_id,context_key,version),
  FOREIGN KEY(workspace_id,id) REFERENCES compliance_manual_requirement_baselines(workspace_id,id)
);
-- The legacy operation ledger's action CHECK is intentionally unchanged.
-- OPEN is a separate immutable manual-job event while its legacy operation
-- receipt uses ASSIGN as the permitted state-transition envelope.
CREATE TABLE compliance_manual_job_events (
  workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, operation_id TEXT PRIMARY KEY NOT NULL REFERENCES compliance_operations(id),
  actor_id TEXT NOT NULL REFERENCES users(id), event_type TEXT NOT NULL CHECK(event_type IN ('OPEN')),
  previous_status TEXT NOT NULL CHECK(previous_status='DRAFT'), new_status TEXT NOT NULL CHECK(new_status='OPEN'),
  version INTEGER NOT NULL CHECK(version>=2), occurred_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id)
);
CREATE TRIGGER compliance_manual_baseline_unsealed_insert BEFORE INSERT ON compliance_manual_requirement_baselines
WHEN NEW.sealed<>0
BEGIN SELECT RAISE(ABORT,'BASELINE_NOT_APPROVED'); END;
-- BEFORE INSERT guards are necessary because SQLite REPLACE deletes conflicts
-- without firing DELETE triggers unless recursive_triggers is enabled.
CREATE TRIGGER compliance_manual_baseline_no_replace BEFORE INSERT ON compliance_manual_requirement_baselines
WHEN EXISTS(SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.id=NEW.id
 OR (b.workspace_id=NEW.workspace_id AND b.brand_id=NEW.brand_id AND b.context_key=NEW.context_key AND b.version=NEW.version))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_form_guard BEFORE INSERT ON compliance_manual_baseline_forms
WHEN NOT EXISTS (
 SELECT 1 FROM compliance_manual_requirement_baselines b JOIN form_revisions r
   ON r.workspace_id=b.workspace_id AND r.id=NEW.revision_id AND r.status='PUBLISHED'
 JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id
   AND d.brand_id=b.brand_id AND d.status='ACTIVE'
 WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.baseline_id AND b.configured=1 AND b.sealed=0
)
BEGIN SELECT RAISE(ABORT,'FORM_RULE_INVALID'); END;
CREATE TRIGGER compliance_manual_baseline_no_update BEFORE UPDATE ON compliance_manual_requirement_baselines
WHEN NOT (OLD.sealed=0 AND NEW.sealed=1 AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id
 AND NEW.brand_id IS OLD.brand_id AND NEW.context_key IS OLD.context_key AND NEW.version IS OLD.version
 AND NEW.configured IS OLD.configured AND NEW.approval_reference IS OLD.approval_reference AND NEW.reason IS OLD.reason
 AND NEW.approved_by IS OLD.approved_by AND NEW.approved_at IS OLD.approved_at AND NEW.created_by IS OLD.created_by
 AND NEW.created_at IS OLD.created_at AND EXISTS(SELECT 1 FROM compliance_manual_baseline_events e
   WHERE e.workspace_id=NEW.workspace_id AND e.id=NEW.id AND e.brand_id=NEW.brand_id AND e.context_key=NEW.context_key
     AND e.version=NEW.version AND e.actor_id=NEW.approved_by AND e.approval_reference=NEW.approval_reference AND e.reason=NEW.reason))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_no_delete BEFORE DELETE ON compliance_manual_requirement_baselines
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_late_form_insert BEFORE INSERT ON compliance_manual_baseline_forms
WHEN EXISTS(SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.baseline_id AND b.sealed=1)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_form_no_replace BEFORE INSERT ON compliance_manual_baseline_forms
WHEN EXISTS(SELECT 1 FROM compliance_manual_baseline_forms f WHERE f.workspace_id=NEW.workspace_id AND f.baseline_id=NEW.baseline_id
 AND (f.occurrence_key=NEW.occurrence_key OR f.revision_id=NEW.revision_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_forms_no_update BEFORE UPDATE ON compliance_manual_baseline_forms
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_forms_no_delete BEFORE DELETE ON compliance_manual_baseline_forms
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_events_no_update BEFORE UPDATE ON compliance_manual_baseline_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_events_no_delete BEFORE DELETE ON compliance_manual_baseline_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_baseline_event_guard BEFORE INSERT ON compliance_manual_baseline_events
WHEN NOT EXISTS(SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.id
 AND b.brand_id=NEW.brand_id AND b.context_key=NEW.context_key AND b.version=NEW.version AND b.sealed=0
 AND b.approved_by=NEW.actor_id AND b.approval_reference=NEW.approval_reference AND b.reason=NEW.reason)
 OR EXISTS(SELECT 1 FROM compliance_manual_baseline_events e WHERE e.workspace_id=NEW.workspace_id AND e.id=NEW.id)
BEGIN SELECT RAISE(ABORT,'ACTION_DENIED'); END;
CREATE TRIGGER compliance_manual_baseline_event_no_replace BEFORE INSERT ON compliance_manual_baseline_events
WHEN EXISTS(SELECT 1 FROM compliance_manual_baseline_events e WHERE e.id=NEW.id
 OR (e.workspace_id=NEW.workspace_id AND e.brand_id=NEW.brand_id AND e.context_key=NEW.context_key AND e.version=NEW.version)
 OR (e.workspace_id=NEW.workspace_id AND e.actor_id=NEW.actor_id AND e.operation_key=NEW.operation_key
   AND e.brand_id=NEW.brand_id AND e.context_key=NEW.context_key))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_job_events_no_update BEFORE UPDATE ON compliance_manual_job_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_manual_job_events_no_delete BEFORE DELETE ON compliance_manual_job_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;

DROP TRIGGER accounting_invoice_scope;
DROP TRIGGER accounting_job_billing_event_guard;
DROP TRIGGER calendar_sync_enqueue_closed_job;
DROP TRIGGER compliance_answers_actor;
DROP TRIGGER compliance_create_job;
DROP TRIGGER compliance_decisions_actor;
DROP TRIGGER compliance_evidence_actor;
DROP TRIGGER compliance_findings_actor;
DROP TRIGGER compliance_job_receipt;
DROP TRIGGER compliance_job_site_snapshot_create;
DROP TRIGGER compliance_job_site_snapshot_immutable;
DROP TRIGGER compliance_job_visit_assignee;
DROP TRIGGER compliance_jobs_no_delete;
DROP TRIGGER compliance_jobs_no_replace;
DROP TRIGGER compliance_request_guard;
DROP TRIGGER compliance_requirement_guard;
DROP TRIGGER compliance_resolution_guard;
DROP TRIGGER compliance_signing_session_uses_insert_guard;
DROP TRIGGER compliance_signing_sessions_insert_guard;
DROP TRIGGER compliance_signoffs_actor;
DROP TRIGGER compliance_snapshot;
DROP TRIGGER compliance_update_job;
DROP TRIGGER compliance_visit_assignee;
DROP TRIGGER quotation_job_intent_conversion_guard;
DROP TRIGGER synthetic_preview_insert_guard;


-- Preserve the entire FK descendant closure in dependency order.
PRAGMA defer_foreign_keys = ON;
DROP TRIGGER IF EXISTS accounting_attempt_no_delete;
DROP TRIGGER IF EXISTS accounting_attempt_no_replace;
DROP TRIGGER IF EXISTS accounting_attempt_no_update;
DROP TRIGGER IF EXISTS accounting_attempt_outcome_no_delete;
DROP TRIGGER IF EXISTS accounting_attempt_outcome_no_replace;
DROP TRIGGER IF EXISTS accounting_attempt_outcome_no_update;
DROP TRIGGER IF EXISTS accounting_invoice_attempt_settle;
DROP TRIGGER IF EXISTS accounting_invoice_attempt_start;
DROP TRIGGER IF EXISTS accounting_invoice_draft_event;
DROP TRIGGER IF EXISTS accounting_invoice_initial_revision;
DROP TRIGGER IF EXISTS accounting_invoice_no_delete;
DROP TRIGGER IF EXISTS accounting_invoice_no_event_delete;
DROP TRIGGER IF EXISTS accounting_invoice_no_event_update;
DROP TRIGGER IF EXISTS accounting_invoice_scope;
DROP TRIGGER IF EXISTS accounting_invoice_snapshot_corrected;
DROP TRIGGER IF EXISTS accounting_invoice_snapshot_initial;
DROP TRIGGER IF EXISTS accounting_invoice_transition_event;
DROP TRIGGER IF EXISTS accounting_invoice_update;
DROP TRIGGER IF EXISTS accounting_job_billing_event_guard;
DROP TRIGGER IF EXISTS accounting_job_billing_event_no_delete;
DROP TRIGGER IF EXISTS accounting_job_billing_event_no_update;
DROP TRIGGER IF EXISTS accounting_revision_no_delete;
DROP TRIGGER IF EXISTS accounting_revision_no_replace;
DROP TRIGGER IF EXISTS accounting_revision_no_update;
DROP TRIGGER IF EXISTS calendar_sync_enqueue_closed_job;
DROP TRIGGER IF EXISTS calendar_sync_enqueue_visit;
DROP TRIGGER IF EXISTS communication_audit_no_delete;
DROP TRIGGER IF EXISTS communication_audit_no_update;
DROP TRIGGER IF EXISTS communication_operation_inputs_immutable;
DROP TRIGGER IF EXISTS compliance_add_receipt;
DROP TRIGGER IF EXISTS compliance_answer_guard;
DROP TRIGGER IF EXISTS compliance_answers_actor;
DROP TRIGGER IF EXISTS compliance_answers_no_delete;
DROP TRIGGER IF EXISTS compliance_answers_no_replace;
DROP TRIGGER IF EXISTS compliance_answers_no_update;
DROP TRIGGER IF EXISTS compliance_answers_receipt;
DROP TRIGGER IF EXISTS compliance_create_job;
DROP TRIGGER IF EXISTS compliance_decisions_actor;
DROP TRIGGER IF EXISTS compliance_decisions_no_delete;
DROP TRIGGER IF EXISTS compliance_decisions_no_replace;
DROP TRIGGER IF EXISTS compliance_decisions_no_update;
DROP TRIGGER IF EXISTS compliance_decisions_receipt;
DROP TRIGGER IF EXISTS compliance_evidence_actor;
DROP TRIGGER IF EXISTS compliance_evidence_guard;
DROP TRIGGER IF EXISTS compliance_evidence_no_delete;
DROP TRIGGER IF EXISTS compliance_evidence_no_replace;
DROP TRIGGER IF EXISTS compliance_evidence_no_update;
DROP TRIGGER IF EXISTS compliance_evidence_receipt;
DROP TRIGGER IF EXISTS compliance_findings_actor;
DROP TRIGGER IF EXISTS compliance_findings_no_delete;
DROP TRIGGER IF EXISTS compliance_findings_no_replace;
DROP TRIGGER IF EXISTS compliance_findings_no_update;
DROP TRIGGER IF EXISTS compliance_findings_receipt;
DROP TRIGGER IF EXISTS compliance_job_receipt;
DROP TRIGGER IF EXISTS compliance_job_site_snapshot_create;
DROP TRIGGER IF EXISTS compliance_job_site_snapshot_immutable;
DROP TRIGGER IF EXISTS compliance_job_visit_assignee;
DROP TRIGGER IF EXISTS compliance_jobs_no_delete;
DROP TRIGGER IF EXISTS compliance_jobs_no_replace;
DROP TRIGGER IF EXISTS compliance_request_guard;
DROP TRIGGER IF EXISTS compliance_request_no_delete;
DROP TRIGGER IF EXISTS compliance_request_no_update;
DROP TRIGGER IF EXISTS compliance_request_receipt;
DROP TRIGGER IF EXISTS compliance_requirement_guard;
DROP TRIGGER IF EXISTS compliance_requirements_no_delete;
DROP TRIGGER IF EXISTS compliance_requirements_no_replace;
DROP TRIGGER IF EXISTS compliance_requirements_no_update;
DROP TRIGGER IF EXISTS compliance_resolution_guard;
DROP TRIGGER IF EXISTS compliance_resolution_receipt;
DROP TRIGGER IF EXISTS compliance_resolutions_no_delete;
DROP TRIGGER IF EXISTS compliance_resolutions_no_replace;
DROP TRIGGER IF EXISTS compliance_resolutions_no_update;
DROP TRIGGER IF EXISTS compliance_signing_session_events_delete_guard;
DROP TRIGGER IF EXISTS compliance_signing_session_events_insert_guard;
DROP TRIGGER IF EXISTS compliance_signing_session_events_update_guard;
DROP TRIGGER IF EXISTS compliance_signing_session_uses_delete_guard;
DROP TRIGGER IF EXISTS compliance_signing_session_uses_insert_guard;
DROP TRIGGER IF EXISTS compliance_signing_session_uses_update_guard;
DROP TRIGGER IF EXISTS compliance_signing_sessions_delete_guard;
DROP TRIGGER IF EXISTS compliance_signing_sessions_insert_audit;
DROP TRIGGER IF EXISTS compliance_signing_sessions_insert_guard;
DROP TRIGGER IF EXISTS compliance_signing_sessions_revoke_audit;
DROP TRIGGER IF EXISTS compliance_signing_sessions_update_guard;
DROP TRIGGER IF EXISTS compliance_signoff_guard;
DROP TRIGGER IF EXISTS compliance_signoffs_actor;
DROP TRIGGER IF EXISTS compliance_signoffs_no_delete;
DROP TRIGGER IF EXISTS compliance_signoffs_no_replace;
DROP TRIGGER IF EXISTS compliance_signoffs_no_update;
DROP TRIGGER IF EXISTS compliance_signoffs_receipt;
DROP TRIGGER IF EXISTS compliance_snapshot;
DROP TRIGGER IF EXISTS compliance_total_evidence_bytes;
DROP TRIGGER IF EXISTS compliance_update_job;
DROP TRIGGER IF EXISTS compliance_upload_capacity;
DROP TRIGGER IF EXISTS compliance_upload_immutable;
DROP TRIGGER IF EXISTS compliance_upload_no_replace;
DROP TRIGGER IF EXISTS compliance_upload_stage_insert_guard;
DROP TRIGGER IF EXISTS compliance_upload_stage_retirement_requires_upload;
DROP TRIGGER IF EXISTS compliance_verified_upload_retained;
DROP TRIGGER IF EXISTS compliance_visit_assignee;
DROP TRIGGER IF EXISTS compliance_visit_events_no_delete;
DROP TRIGGER IF EXISTS compliance_visit_events_no_replace;
DROP TRIGGER IF EXISTS compliance_visit_events_no_update;
DROP TRIGGER IF EXISTS compliance_withdraw_guard;
DROP TRIGGER IF EXISTS compliance_withdraw_open_finding;
DROP TRIGGER IF EXISTS quotation_job_id_conversion_guard;
DROP TRIGGER IF EXISTS quotation_job_intent_conversion_guard;
DROP TRIGGER IF EXISTS quotation_job_intent_insert_guard;
DROP TRIGGER IF EXISTS quotation_job_intent_no_delete;
DROP TRIGGER IF EXISTS quotation_quote_first_send_guard;
DROP TRIGGER IF EXISTS synthetic_preview_insert_guard;
DROP TRIGGER IF EXISTS synthetic_preview_no_delete;
DROP TRIGGER IF EXISTS synthetic_preview_state_transition;
DROP VIEW IF EXISTS accounting_job_billing_customer;
DROP VIEW IF EXISTS accounting_job_billing_sources;
DROP VIEW IF EXISTS compliance_active_requirements;
DROP VIEW IF EXISTS compliance_completion_blockers;
CREATE TABLE cabms_0043_backup_accounting_invoice_attempt_outcomes AS SELECT * FROM accounting_invoice_attempt_outcomes;
CREATE TABLE cabms_0043_backup_accounting_invoice_attempts AS SELECT * FROM accounting_invoice_attempts;
CREATE TABLE cabms_0043_backup_accounting_invoice_events AS SELECT * FROM accounting_invoice_events;
CREATE TABLE cabms_0043_backup_accounting_invoice_revisions AS SELECT * FROM accounting_invoice_revisions;
CREATE TABLE cabms_0043_backup_accounting_invoices AS SELECT * FROM accounting_invoices;
CREATE TABLE cabms_0043_backup_accounting_job_billing_events AS SELECT * FROM accounting_job_billing_events;
CREATE TABLE cabms_0043_backup_calendar_sync_outbox AS SELECT * FROM calendar_sync_outbox;
CREATE TABLE cabms_0043_backup_calendar_sync_receipts AS SELECT * FROM calendar_sync_receipts;
CREATE TABLE cabms_0043_backup_communication_attempts AS SELECT * FROM communication_attempts;
CREATE TABLE cabms_0043_backup_communication_audit_events AS SELECT * FROM communication_audit_events;
CREATE TABLE cabms_0043_backup_communication_certificate_artifacts AS SELECT * FROM communication_certificate_artifacts;
CREATE TABLE cabms_0043_backup_communication_operations AS SELECT * FROM communication_operations;
CREATE TABLE cabms_0043_backup_compliance_answers AS SELECT * FROM compliance_answers;
CREATE TABLE cabms_0043_backup_compliance_decisions AS SELECT * FROM compliance_decisions;
CREATE TABLE cabms_0043_backup_compliance_evidence AS SELECT * FROM compliance_evidence;
CREATE TABLE cabms_0043_backup_compliance_findings AS SELECT * FROM compliance_findings;
CREATE TABLE cabms_0043_backup_compliance_jobs AS SELECT * FROM compliance_jobs;
CREATE TABLE cabms_0043_backup_compliance_requirements AS SELECT * FROM compliance_requirements;
CREATE TABLE cabms_0043_backup_compliance_resolutions AS SELECT * FROM compliance_resolutions;
CREATE TABLE cabms_0043_backup_compliance_signing_session_events AS SELECT * FROM compliance_signing_session_events;
CREATE TABLE cabms_0043_backup_compliance_signing_session_uses AS SELECT * FROM compliance_signing_session_uses;
CREATE TABLE cabms_0043_backup_compliance_signing_sessions AS SELECT * FROM compliance_signing_sessions;
CREATE TABLE cabms_0043_backup_compliance_signoffs AS SELECT * FROM compliance_signoffs;
CREATE TABLE cabms_0043_backup_compliance_uploads AS SELECT * FROM compliance_uploads;
CREATE TABLE cabms_0043_backup_compliance_visit_events AS SELECT * FROM compliance_visit_events;
CREATE TABLE cabms_0043_backup_compliance_withdraw_requests AS SELECT * FROM compliance_withdraw_requests;
CREATE TABLE cabms_0043_backup_quotation_job_intents AS SELECT * FROM quotation_job_intents;
CREATE TABLE cabms_0043_backup_synthetic_document_preview_receipts AS SELECT * FROM synthetic_document_preview_receipts;
DELETE FROM accounting_invoice_attempt_outcomes;
DELETE FROM accounting_invoice_attempts;
DELETE FROM accounting_invoice_events;
DELETE FROM accounting_invoice_revisions;
DELETE FROM accounting_invoices;
DELETE FROM accounting_job_billing_events;
DELETE FROM calendar_sync_outbox;
DELETE FROM calendar_sync_receipts;
DELETE FROM communication_attempts;
DELETE FROM communication_audit_events;
DELETE FROM communication_certificate_artifacts;
DELETE FROM communication_operations;
DELETE FROM compliance_answers;
DELETE FROM compliance_decisions;
DELETE FROM compliance_evidence;
DELETE FROM compliance_findings;
DELETE FROM compliance_jobs;
DELETE FROM compliance_requirements;
DELETE FROM compliance_resolutions;
DELETE FROM compliance_signing_session_events;
DELETE FROM compliance_signing_session_uses;
DELETE FROM compliance_signing_sessions;
DELETE FROM compliance_signoffs;
DELETE FROM compliance_uploads;
DELETE FROM compliance_visit_events;
DELETE FROM compliance_withdraw_requests;
DELETE FROM quotation_job_intents;
DELETE FROM synthetic_document_preview_receipts;
DROP TABLE synthetic_document_preview_receipts;
DROP TABLE quotation_job_intents;
DROP TABLE compliance_withdraw_requests;
DROP TABLE compliance_visit_events;
DROP TABLE compliance_uploads;
DROP TABLE compliance_signoffs;
DROP TABLE compliance_signing_sessions;
DROP TABLE compliance_signing_session_uses;
DROP TABLE compliance_signing_session_events;
DROP TABLE compliance_resolutions;
DROP TABLE compliance_requirements;
DROP TABLE compliance_jobs;
DROP TABLE compliance_findings;
DROP TABLE compliance_evidence;
DROP TABLE compliance_decisions;
DROP TABLE compliance_answers;
DROP TABLE communication_operations;
DROP TABLE communication_certificate_artifacts;
DROP TABLE communication_audit_events;
DROP TABLE communication_attempts;
DROP TABLE calendar_sync_receipts;
DROP TABLE calendar_sync_outbox;
DROP TABLE accounting_job_billing_events;
DROP TABLE accounting_invoices;
DROP TABLE accounting_invoice_revisions;
DROP TABLE accounting_invoice_events;
DROP TABLE accounting_invoice_attempts;
DROP TABLE accounting_invoice_attempt_outcomes;
CREATE TABLE compliance_jobs (
 id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 job_type_id TEXT REFERENCES job_types(id), policy_id TEXT REFERENCES job_type_compliance_policies(id),
 title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 500),
 status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('DRAFT','OPEN','CANCELLED','COMPLETED')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1), assignee_id TEXT REFERENCES users(id),
 operation_id TEXT NOT NULL REFERENCES compliance_operations(id),
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 customer_name TEXT CHECK(customer_name IS NULL OR length(trim(customer_name)) BETWEEN 1 AND 200),
 site_address TEXT CHECK(site_address IS NULL OR length(trim(site_address)) BETWEEN 1 AND 500),
 workflow_kind TEXT NOT NULL DEFAULT 'TYPED' CHECK(workflow_kind IN ('TYPED','MANUAL')),
 brand_id TEXT, manual_context TEXT, manual_baseline_id TEXT, manual_baseline_version INTEGER,
 UNIQUE(workspace_id,id),
 FOREIGN KEY(workspace_id,manual_baseline_id) REFERENCES compliance_manual_requirement_baselines(workspace_id,id),
 CHECK((workflow_kind='TYPED' AND job_type_id IS NOT NULL AND policy_id IS NOT NULL AND brand_id IS NOT NULL
          AND manual_context IS NULL AND manual_baseline_id IS NULL AND manual_baseline_version IS NULL)
    OR (workflow_kind='MANUAL' AND job_type_id IS NULL AND policy_id IS NULL AND brand_id IS NOT NULL
          AND length(trim(coalesce(manual_context,''))) BETWEEN 1 AND 128
          AND ((manual_baseline_id IS NULL AND manual_baseline_version IS NULL) OR
               (manual_baseline_id IS NOT NULL AND manual_baseline_version>=1))))
);
INSERT INTO compliance_jobs
 (id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,operation_id,updated_at,customer_name,site_address,workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version)
 SELECT j.id,j.workspace_id,j.job_type_id,j.policy_id,j.title,j.status,j.version,j.assignee_id,j.operation_id,j.updated_at,j.customer_name,j.site_address,'TYPED',t.brand_id,NULL,NULL,NULL
 FROM cabms_0043_backup_compliance_jobs j JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id;
CREATE TABLE accounting_invoice_attempt_outcomes (
  workspace_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('NOT_DISPATCHED','REJECTED','UNCERTAIN','ISSUED')),
  proof TEXT,
  issue_code TEXT,
  actor_id TEXT NOT NULL REFERENCES users(id),
  settled_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,invoice_id,claim_version),
  FOREIGN KEY(workspace_id,invoice_id,claim_version)
    REFERENCES accounting_invoice_attempts(workspace_id,invoice_id,claim_version),
  CHECK (CASE outcome
    WHEN 'NOT_DISPATCHED' THEN proof IS 'LOCAL_NO_REQUEST' AND issue_code IS NOT NULL
    WHEN 'REJECTED' THEN proof IS NOT NULL AND proof IN ('MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND')
      AND issue_code IS 'INVALID_REQUEST'
    ELSE proof IS NULL END)
);
CREATE TABLE accounting_invoice_attempts (
  workspace_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL CHECK(claim_version>=2),
  financial_revision INTEGER NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  claimed_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,invoice_id,claim_version),
  FOREIGN KEY(workspace_id,invoice_id,financial_revision)
    REFERENCES accounting_invoice_revisions(workspace_id,invoice_id,revision)
);
CREATE TABLE accounting_invoice_events (
  workspace_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  issue_code TEXT,
  actor_id TEXT NOT NULL REFERENCES users(id),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,invoice_id,version),
  FOREIGN KEY(workspace_id,invoice_id) REFERENCES accounting_invoices(workspace_id,id)
);
CREATE TABLE accounting_invoice_revisions (
  workspace_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
  configuration_version INTEGER NOT NULL CHECK(configuration_version>=1),
  direct_price_version INTEGER CHECK(direct_price_version>=1),
  recovery_reason TEXT CHECK(recovery_reason IS NULL OR length(trim(recovery_reason)) BETWEEN 1 AND 500),
  actor_id TEXT NOT NULL REFERENCES users(id),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,invoice_id,revision),
  FOREIGN KEY(workspace_id,invoice_id) REFERENCES accounting_invoices(workspace_id,id)
);
CREATE TABLE accounting_invoices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  job_id TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  company_guid TEXT NOT NULL CHECK(length(company_guid)=36),
  customer_uid TEXT NOT NULL CHECK(length(customer_uid)=36),
  provider_mode TEXT NOT NULL CHECK(provider_mode IN ('synthetic','sandbox')),
  quote_id TEXT REFERENCES quotations(id),
  job_policy_id TEXT NOT NULL REFERENCES job_type_compliance_policies(id),
  configuration_version INTEGER NOT NULL CHECK(configuration_version>=1),
  direct_price_version INTEGER CHECK(direct_price_version>=1),
  reference TEXT NOT NULL UNIQUE,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
  status TEXT NOT NULL CHECK(status IN ('DRAFT','SUBMITTING','UNCERTAIN','REJECTED','ISSUED')),
  version INTEGER NOT NULL CHECK(version>=1),
  provider_receipt_json TEXT CHECK(provider_receipt_json IS NULL OR (json_valid(provider_receipt_json) AND json_type(provider_receipt_json)='object')),
  issue_code TEXT,
  claimed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id), financial_revision INTEGER NOT NULL DEFAULT 1 CHECK(financial_revision>=1), submission_proof TEXT CHECK(submission_proof IS NULL OR submission_proof IN (
  'LOCAL_NO_REQUEST','MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND')), recovery_reason TEXT CHECK(recovery_reason IS NULL OR length(trim(recovery_reason)) BETWEEN 1 AND 500),
  UNIQUE(workspace_id,job_id),
  UNIQUE(workspace_id,id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  CHECK ((quote_id IS NULL) = (direct_price_version IS NOT NULL)),
  CHECK ((status='ISSUED') = (provider_receipt_json IS NOT NULL)),
  CHECK ((status='DRAFT') = (claimed_at IS NULL))
);
CREATE TABLE accounting_job_billing_events (
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>=1),
  customer_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,job_id,version),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  FOREIGN KEY(workspace_id,customer_id) REFERENCES customers(workspace_id,id)
);
CREATE TABLE calendar_sync_outbox (
  workspace_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  visit_version INTEGER NOT NULL CHECK(visit_version >= 1),
  action TEXT NOT NULL CHECK(action IN ('UPSERT','CANCEL')),
  state TEXT NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','CLAIMED','DELIVERED','UNCERTAIN','FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  available_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(available_at_ms >= 0),
  claim_token TEXT,
  provider_event_id TEXT,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
  PRIMARY KEY(workspace_id, visit_id),
  FOREIGN KEY(workspace_id, visit_id, visit_version)
    REFERENCES compliance_visit_events(workspace_id, visit_id, version),
  CHECK((state='CLAIMED') = (claim_token IS NOT NULL))
);
CREATE TABLE calendar_sync_receipts (
  workspace_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  visit_version INTEGER NOT NULL CHECK(visit_version >= 1),
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  outcome TEXT NOT NULL CHECK(outcome IN ('DELIVERED','UNCERTAIN','FAILED')),
  provider_event_id TEXT NOT NULL,
  error_code TEXT,
  attempted_at_ms INTEGER NOT NULL CHECK(attempted_at_ms >= 0),
  completed_at_ms INTEGER CHECK(completed_at_ms >= attempted_at_ms),
  PRIMARY KEY(workspace_id, visit_id, visit_version, attempt),
  FOREIGN KEY(workspace_id, visit_id, visit_version)
    REFERENCES compliance_visit_events(workspace_id, visit_id, version)
);
CREATE TABLE communication_attempts (
  workspace_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  claim_token TEXT NOT NULL UNIQUE,
  claimed_at_ms INTEGER NOT NULL CHECK(claimed_at_ms >= 0),
  finished_at_ms INTEGER CHECK(finished_at_ms >= claimed_at_ms),
  delivery_id TEXT,
  disposition TEXT CHECK(disposition IN ('FAILED','UNCERTAIN','SYNTHETIC_ACCEPTED','ACCEPTED')),
  PRIMARY KEY(workspace_id, operation_id, attempt),
  UNIQUE(workspace_id, delivery_id),
  FOREIGN KEY(workspace_id, operation_id) REFERENCES communication_operations(workspace_id, operation_id),
  FOREIGN KEY(workspace_id, delivery_id) REFERENCES email_deliveries(workspace_id, id),
  CHECK((finished_at_ms IS NULL) = (disposition IS NULL))
);
CREATE TABLE communication_audit_events (
  workspace_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('QUEUED','CLAIMED','CANCELLED','FINALIZED','UNCERTAIN','RECOVERY_EVIDENCE','RETRY_AUTHORIZED')),
  event_at_ms INTEGER NOT NULL CHECK(event_at_ms >= 0),
  actor_id TEXT REFERENCES users(id),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json) AND json_type(details_json) = 'object'),
  PRIMARY KEY(workspace_id, operation_id, event_id),
  FOREIGN KEY(workspace_id, operation_id) REFERENCES communication_operations(workspace_id, operation_id)
);
CREATE TABLE communication_certificate_artifacts (
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  answer_version INTEGER NOT NULL,
  document_type_id TEXT NOT NULL,
  private_object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at_ms INTEGER NOT NULL CHECK(approved_at_ms >= 0),
  PRIMARY KEY(workspace_id, job_id, artifact_id),
  FOREIGN KEY(workspace_id, job_id, occurrence_key, answer_version)
    REFERENCES compliance_signoffs(workspace_id, job_id, occurrence_key, answer_version)
);
CREATE TABLE communication_operations (
  workspace_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('REVIEW','REMINDER','CERTIFICATE')),
  job_id TEXT NOT NULL,
  completion_operation_id TEXT REFERENCES compliance_operations(id),
  visit_id TEXT,
  visit_version INTEGER,
  artifact_id TEXT,
  requested_by TEXT REFERENCES users(id),
  recipient_email TEXT NOT NULL CHECK(length(recipient_email) BETWEEN 3 AND 254 AND recipient_email = lower(trim(recipient_email))),
  template_revision_id TEXT NOT NULL REFERENCES template_revisions(id),
  policy_version INTEGER NOT NULL CHECK(policy_version >= 1),
  frozen_input_json TEXT NOT NULL CHECK(json_valid(frozen_input_json) AND json_type(frozen_input_json) = 'object'),
  due_at_ms INTEGER NOT NULL CHECK(due_at_ms >= 0),
  state TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK(state IN ('QUEUED','CLAIMED','CANCELLED','FAILED','UNCERTAIN','SYNTHETIC_ACCEPTED','ACCEPTED')),
  active_attempt INTEGER NOT NULL DEFAULT 0 CHECK(active_attempt >= 0),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms),
  PRIMARY KEY(workspace_id, operation_id),
  FOREIGN KEY(workspace_id, kind) REFERENCES communication_policies(workspace_id, kind),
  FOREIGN KEY(workspace_id, job_id) REFERENCES compliance_jobs(workspace_id, id),
  FOREIGN KEY(workspace_id, visit_id, visit_version) REFERENCES compliance_visit_events(workspace_id, visit_id, version),
  FOREIGN KEY(workspace_id, job_id, artifact_id) REFERENCES communication_certificate_artifacts(workspace_id, job_id, artifact_id),
  CHECK(
    (kind = 'REVIEW' AND completion_operation_id IS NOT NULL AND visit_id IS NULL AND visit_version IS NULL AND artifact_id IS NULL) OR
    (kind = 'REMINDER' AND completion_operation_id IS NULL AND visit_id IS NOT NULL AND visit_version IS NOT NULL AND artifact_id IS NULL) OR
    (kind = 'CERTIFICATE' AND completion_operation_id IS NULL AND visit_id IS NULL AND visit_version IS NULL AND artifact_id IS NOT NULL AND requested_by IS NOT NULL)
  ),
  CHECK(state NOT IN ('CLAIMED','FAILED','UNCERTAIN','SYNTHETIC_ACCEPTED','ACCEPTED') OR active_attempt > 0)
);
CREATE TABLE compliance_answers (
 workspace_id TEXT NOT NULL,
 job_id TEXT NOT NULL,
 occurrence_key TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>=1),
 answers_json TEXT NOT NULL CHECK(json_valid(answers_json) AND json_type(answers_json)='object'),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
 PRIMARY KEY(workspace_id,job_id,occurrence_key,version),
 FOREIGN KEY(workspace_id,job_id,occurrence_key) REFERENCES compliance_requirements(workspace_id,job_id,occurrence_key)
);
CREATE TABLE compliance_decisions (
 workspace_id TEXT NOT NULL,
 job_id TEXT NOT NULL,
 occurrence_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('WITHDRAW','EXCEPTION')),
 reason TEXT NOT NULL CHECK(length(trim(reason))>0),
 requested_by TEXT NOT NULL REFERENCES users(id),
 later_review INTEGER NOT NULL CHECK(later_review IN (0,1)),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
 PRIMARY KEY(workspace_id,job_id,occurrence_key,kind),
 FOREIGN KEY(workspace_id,job_id,occurrence_key) REFERENCES compliance_requirements(workspace_id,job_id,occurrence_key)
);
CREATE TABLE "compliance_evidence" (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  answer_version INTEGER NOT NULL,
  byte_length INTEGER NOT NULL CHECK(byte_length>0),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  storage_key TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
  UNIQUE(workspace_id, job_id, occurrence_key, answer_version, storage_key),
  FOREIGN KEY(workspace_id,job_id,occurrence_key,answer_version) REFERENCES compliance_answers(workspace_id,job_id,occurrence_key,version)
);
CREATE TABLE compliance_findings (
 id TEXT PRIMARY KEY NOT NULL,
 workspace_id TEXT NOT NULL,
 job_id TEXT NOT NULL,
 occurrence_key TEXT NOT NULL,
 reason TEXT NOT NULL CHECK(length(trim(reason))>0),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
 FOREIGN KEY(workspace_id,job_id,occurrence_key) REFERENCES compliance_requirements(workspace_id,job_id,occurrence_key)
);
CREATE TABLE compliance_requirements (
 workspace_id TEXT NOT NULL,
 job_id TEXT NOT NULL,
 occurrence_key TEXT NOT NULL CHECK(length(trim(occurrence_key)) BETWEEN 1 AND 200),
 revision_id TEXT NOT NULL,
 origin TEXT NOT NULL CHECK(origin IN ('LEGACY','CATALOG','ADDITIONAL')),
 required INTEGER NOT NULL CHECK(required IN (0,1)),
 reason TEXT,
 operation_id TEXT NOT NULL REFERENCES compliance_operations(id),
 PRIMARY KEY(workspace_id,job_id,occurrence_key),
 FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
 FOREIGN KEY(workspace_id,revision_id) REFERENCES form_revisions(workspace_id,id),
 CHECK(origin<>'ADDITIONAL' OR length(trim(coalesce(reason,'')))>0)
);
CREATE TABLE compliance_resolutions (
 finding_id TEXT PRIMARY KEY NOT NULL REFERENCES compliance_findings(id),
 reason TEXT NOT NULL CHECK(length(trim(reason))>0),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id)
);
CREATE TABLE compliance_signing_session_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  session_id_hash TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL CHECK(event_type IN ('ISSUED','REVOKED','REPLACED')),
  reason TEXT CHECK(reason IS NULL OR reason IN ('OWNER_REQUEST','ACCOUNT_CHANGED','MEMBERSHIP_CHANGED','REPLACED')),
  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms>0),
  request_id TEXT NOT NULL,
  FOREIGN KEY(session_id_hash,workspace_id,job_id,actor_id)
    REFERENCES compliance_signing_sessions(session_id_hash,workspace_id,job_id,actor_id)
);
CREATE TABLE compliance_signing_session_uses (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES compliance_operations(id),
  session_id_hash TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  occurrence_key TEXT NOT NULL,
  answer_version INTEGER NOT NULL,
  used_at_ms INTEGER NOT NULL CHECK(used_at_ms>0),
  FOREIGN KEY(session_id_hash,workspace_id,job_id,actor_id)
    REFERENCES compliance_signing_sessions(session_id_hash,workspace_id,job_id,actor_id),
  FOREIGN KEY(workspace_id,job_id,occurrence_key,answer_version)
    REFERENCES compliance_signoffs(workspace_id,job_id,occurrence_key,answer_version)
);
CREATE TABLE compliance_signing_sessions (
  session_id_hash TEXT PRIMARY KEY NOT NULL
    CHECK(length(session_id_hash)=64 AND session_id_hash NOT GLOB '*[^0-9a-f]*'),
  workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key_hash TEXT NOT NULL
    CHECK(length(idempotency_key_hash)=64 AND idempotency_key_hash NOT GLOB '*[^0-9a-f]*'),
  firebase_auth_time INTEGER NOT NULL CHECK(firebase_auth_time>0),
  issued_at_ms INTEGER NOT NULL CHECK(issued_at_ms>0),
  expires_at_ms INTEGER NOT NULL
    CHECK(expires_at_ms>issued_at_ms AND expires_at_ms-issued_at_ms<=1800000),
  revoked_at_ms INTEGER,
  revoked_reason TEXT CHECK(revoked_reason IS NULL OR revoked_reason IN ('OWNER_REQUEST','ACCOUNT_CHANGED','MEMBERSHIP_CHANGED','REPLACED')),
  revoked_request_id TEXT,
  created_request_id TEXT NOT NULL,
  UNIQUE(workspace_id,job_id,actor_id,idempotency_key_hash),
  -- Parent key for the composite scope FKs below.
  UNIQUE(session_id_hash,workspace_id,job_id,actor_id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  CHECK((revoked_at_ms IS NULL AND revoked_reason IS NULL) OR
        (revoked_at_ms IS NOT NULL AND revoked_reason IS NOT NULL AND revoked_request_id IS NOT NULL))
);
CREATE TABLE compliance_signoffs (
 workspace_id TEXT NOT NULL,
 job_id TEXT NOT NULL,
 occurrence_key TEXT NOT NULL,
 answer_version INTEGER NOT NULL,
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
 PRIMARY KEY(workspace_id,job_id,occurrence_key,answer_version),
 FOREIGN KEY(workspace_id,job_id,occurrence_key,answer_version) REFERENCES compliance_answers(workspace_id,job_id,occurrence_key,version)
);
CREATE TABLE compliance_uploads (
 id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
 actor_id TEXT NOT NULL REFERENCES users(id), job_version INTEGER NOT NULL, answer_version INTEGER NOT NULL,
 media_type TEXT NOT NULL CHECK(media_type IN ('image/jpeg','image/png','image/webp')),
 byte_length INTEGER NOT NULL CHECK(byte_length>0), digest TEXT NOT NULL CHECK(length(digest)=64),
 FOREIGN KEY(workspace_id,job_id,occurrence_key,answer_version) REFERENCES compliance_answers(workspace_id,job_id,occurrence_key,version)
);
CREATE TABLE compliance_visit_events (
 workspace_id TEXT NOT NULL,
 visit_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version >= 1),
 job_id TEXT NOT NULL,
 technician_id TEXT NOT NULL REFERENCES users(id),
 starts_at TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('SCHEDULED','CANCELLED')),
 reason TEXT NOT NULL CHECK(status<>'CANCELLED' OR length(trim(reason))>0),
 actor_id TEXT NOT NULL REFERENCES users(id),
 operation_key TEXT NOT NULL,
 occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), duration_minutes INTEGER NOT NULL DEFAULT 60
 CHECK(typeof(duration_minutes)='integer' AND duration_minutes BETWEEN 1 AND 1440),
 PRIMARY KEY(workspace_id,visit_id,version),
 UNIQUE(workspace_id,actor_id,operation_key),
 FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id)
);
CREATE TABLE compliance_withdraw_requests (
 workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
 reason TEXT NOT NULL CHECK(length(trim(reason))>0),
 operation_id TEXT NOT NULL UNIQUE REFERENCES compliance_operations(id),
 PRIMARY KEY(workspace_id,job_id,occurrence_key),
 FOREIGN KEY(workspace_id,job_id,occurrence_key) REFERENCES compliance_requirements(workspace_id,job_id,occurrence_key)
);
CREATE TABLE quotation_job_intents (
  quote_id TEXT PRIMARY KEY NOT NULL REFERENCES quotations(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  job_type_id TEXT NOT NULL REFERENCES job_types(id),
  policy_id TEXT NOT NULL REFERENCES job_type_compliance_policies(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  customer_name TEXT NOT NULL CHECK(length(trim(customer_name)) BETWEEN 1 AND 200),
  job_title TEXT NOT NULL CHECK(length(trim(job_title)) BETWEEN 1 AND 500),
  site_address TEXT NOT NULL CHECK(length(trim(site_address)) BETWEEN 1 AND 500),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  converted_job_id TEXT,
  converted_by TEXT REFERENCES users(id),
  converted_at TEXT,
  UNIQUE(workspace_id, converted_job_id),
  FOREIGN KEY(workspace_id, converted_job_id) REFERENCES compliance_jobs(workspace_id, id),
  CHECK ((converted_job_id IS NULL AND converted_by IS NULL AND converted_at IS NULL)
      OR (converted_job_id IS NOT NULL AND converted_by IS NOT NULL AND converted_at IS NOT NULL))
);
CREATE TABLE "synthetic_document_preview_receipts" (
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
  retention_policy TEXT NOT NULL CHECK(retention_policy IN (
    'COTC_MINIMUM_5_YEARS','TCA2_MINIMUM_12_MONTHS','GENERAL_JOB_RECORD_MINIMUM_5_YEARS','DEFAULT_1_YEAR')),
  retention_until_ms INTEGER NOT NULL CHECK(retention_until_ms >= created_at_ms + 31536000000
    AND retention_until_ms <= created_at_ms + 158112000000),
  UNIQUE(workspace_id, idempotency_key),
  FOREIGN KEY(workspace_id, job_id) REFERENCES compliance_jobs(workspace_id, id),
  FOREIGN KEY(workspace_id, job_id, occurrence_key, answer_version)
    REFERENCES compliance_signoffs(workspace_id, job_id, occurrence_key, answer_version),
  FOREIGN KEY(workspace_id, document_type_id) REFERENCES document_type_catalog(workspace_id, id)
);
INSERT INTO accounting_invoice_attempt_outcomes SELECT * FROM cabms_0043_backup_accounting_invoice_attempt_outcomes;
INSERT INTO accounting_invoice_attempts SELECT * FROM cabms_0043_backup_accounting_invoice_attempts;
INSERT INTO accounting_invoice_events SELECT * FROM cabms_0043_backup_accounting_invoice_events;
INSERT INTO accounting_invoice_revisions SELECT * FROM cabms_0043_backup_accounting_invoice_revisions;
INSERT INTO accounting_invoices SELECT * FROM cabms_0043_backup_accounting_invoices;
INSERT INTO accounting_job_billing_events SELECT * FROM cabms_0043_backup_accounting_job_billing_events;
INSERT INTO calendar_sync_outbox SELECT * FROM cabms_0043_backup_calendar_sync_outbox;
INSERT INTO calendar_sync_receipts SELECT * FROM cabms_0043_backup_calendar_sync_receipts;
INSERT INTO communication_attempts SELECT * FROM cabms_0043_backup_communication_attempts;
INSERT INTO communication_audit_events SELECT * FROM cabms_0043_backup_communication_audit_events;
INSERT INTO communication_certificate_artifacts SELECT * FROM cabms_0043_backup_communication_certificate_artifacts;
INSERT INTO communication_operations SELECT * FROM cabms_0043_backup_communication_operations;
INSERT INTO compliance_answers SELECT * FROM cabms_0043_backup_compliance_answers;
INSERT INTO compliance_decisions SELECT * FROM cabms_0043_backup_compliance_decisions;
INSERT INTO compliance_evidence SELECT * FROM cabms_0043_backup_compliance_evidence;
INSERT INTO compliance_findings SELECT * FROM cabms_0043_backup_compliance_findings;
INSERT INTO compliance_requirements SELECT * FROM cabms_0043_backup_compliance_requirements;
INSERT INTO compliance_resolutions SELECT * FROM cabms_0043_backup_compliance_resolutions;
INSERT INTO compliance_signing_session_events SELECT * FROM cabms_0043_backup_compliance_signing_session_events;
INSERT INTO compliance_signing_session_uses SELECT * FROM cabms_0043_backup_compliance_signing_session_uses;
INSERT INTO compliance_signing_sessions SELECT * FROM cabms_0043_backup_compliance_signing_sessions;
INSERT INTO compliance_signoffs SELECT * FROM cabms_0043_backup_compliance_signoffs;
INSERT INTO compliance_uploads SELECT * FROM cabms_0043_backup_compliance_uploads;
INSERT INTO compliance_visit_events SELECT * FROM cabms_0043_backup_compliance_visit_events;
INSERT INTO compliance_withdraw_requests SELECT * FROM cabms_0043_backup_compliance_withdraw_requests;
INSERT INTO quotation_job_intents SELECT * FROM cabms_0043_backup_quotation_job_intents;
INSERT INTO synthetic_document_preview_receipts SELECT * FROM cabms_0043_backup_synthetic_document_preview_receipts;
CREATE TABLE cabms_0043_row_assert(ok INTEGER NOT NULL CHECK(ok=1));
INSERT INTO cabms_0043_row_assert VALUES(CASE WHEN (SELECT count(*) FROM accounting_invoice_attempt_outcomes)=(SELECT count(*) FROM cabms_0043_backup_accounting_invoice_attempt_outcomes) AND (SELECT count(*) FROM accounting_invoice_attempts)=(SELECT count(*) FROM cabms_0043_backup_accounting_invoice_attempts) AND (SELECT count(*) FROM accounting_invoice_events)=(SELECT count(*) FROM cabms_0043_backup_accounting_invoice_events) AND (SELECT count(*) FROM accounting_invoice_revisions)=(SELECT count(*) FROM cabms_0043_backup_accounting_invoice_revisions) AND (SELECT count(*) FROM accounting_invoices)=(SELECT count(*) FROM cabms_0043_backup_accounting_invoices) AND (SELECT count(*) FROM accounting_job_billing_events)=(SELECT count(*) FROM cabms_0043_backup_accounting_job_billing_events) AND (SELECT count(*) FROM calendar_sync_outbox)=(SELECT count(*) FROM cabms_0043_backup_calendar_sync_outbox) AND (SELECT count(*) FROM calendar_sync_receipts)=(SELECT count(*) FROM cabms_0043_backup_calendar_sync_receipts) AND (SELECT count(*) FROM communication_attempts)=(SELECT count(*) FROM cabms_0043_backup_communication_attempts) AND (SELECT count(*) FROM communication_audit_events)=(SELECT count(*) FROM cabms_0043_backup_communication_audit_events) AND (SELECT count(*) FROM communication_certificate_artifacts)=(SELECT count(*) FROM cabms_0043_backup_communication_certificate_artifacts) AND (SELECT count(*) FROM communication_operations)=(SELECT count(*) FROM cabms_0043_backup_communication_operations) AND (SELECT count(*) FROM compliance_answers)=(SELECT count(*) FROM cabms_0043_backup_compliance_answers) AND (SELECT count(*) FROM compliance_decisions)=(SELECT count(*) FROM cabms_0043_backup_compliance_decisions) AND (SELECT count(*) FROM compliance_evidence)=(SELECT count(*) FROM cabms_0043_backup_compliance_evidence) AND (SELECT count(*) FROM compliance_findings)=(SELECT count(*) FROM cabms_0043_backup_compliance_findings) AND (SELECT count(*) FROM compliance_jobs)=(SELECT count(*) FROM cabms_0043_backup_compliance_jobs) AND (SELECT count(*) FROM compliance_requirements)=(SELECT count(*) FROM cabms_0043_backup_compliance_requirements) AND (SELECT count(*) FROM compliance_resolutions)=(SELECT count(*) FROM cabms_0043_backup_compliance_resolutions) AND (SELECT count(*) FROM compliance_signing_session_events)=(SELECT count(*) FROM cabms_0043_backup_compliance_signing_session_events) AND (SELECT count(*) FROM compliance_signing_session_uses)=(SELECT count(*) FROM cabms_0043_backup_compliance_signing_session_uses) AND (SELECT count(*) FROM compliance_signing_sessions)=(SELECT count(*) FROM cabms_0043_backup_compliance_signing_sessions) AND (SELECT count(*) FROM compliance_signoffs)=(SELECT count(*) FROM cabms_0043_backup_compliance_signoffs) AND (SELECT count(*) FROM compliance_uploads)=(SELECT count(*) FROM cabms_0043_backup_compliance_uploads) AND (SELECT count(*) FROM compliance_visit_events)=(SELECT count(*) FROM cabms_0043_backup_compliance_visit_events) AND (SELECT count(*) FROM compliance_withdraw_requests)=(SELECT count(*) FROM cabms_0043_backup_compliance_withdraw_requests) AND (SELECT count(*) FROM quotation_job_intents)=(SELECT count(*) FROM cabms_0043_backup_quotation_job_intents) AND (SELECT count(*) FROM synthetic_document_preview_receipts)=(SELECT count(*) FROM cabms_0043_backup_synthetic_document_preview_receipts) THEN 1 ELSE 0 END);
DROP TABLE cabms_0043_row_assert;
DROP TABLE cabms_0043_backup_accounting_invoice_attempt_outcomes;
DROP TABLE cabms_0043_backup_accounting_invoice_attempts;
DROP TABLE cabms_0043_backup_accounting_invoice_events;
DROP TABLE cabms_0043_backup_accounting_invoice_revisions;
DROP TABLE cabms_0043_backup_accounting_invoices;
DROP TABLE cabms_0043_backup_accounting_job_billing_events;
DROP TABLE cabms_0043_backup_calendar_sync_outbox;
DROP TABLE cabms_0043_backup_calendar_sync_receipts;
DROP TABLE cabms_0043_backup_communication_attempts;
DROP TABLE cabms_0043_backup_communication_audit_events;
DROP TABLE cabms_0043_backup_communication_certificate_artifacts;
DROP TABLE cabms_0043_backup_communication_operations;
DROP TABLE cabms_0043_backup_compliance_answers;
DROP TABLE cabms_0043_backup_compliance_decisions;
DROP TABLE cabms_0043_backup_compliance_evidence;
DROP TABLE cabms_0043_backup_compliance_findings;
DROP TABLE cabms_0043_backup_compliance_jobs;
DROP TABLE cabms_0043_backup_compliance_requirements;
DROP TABLE cabms_0043_backup_compliance_resolutions;
DROP TABLE cabms_0043_backup_compliance_signing_session_events;
DROP TABLE cabms_0043_backup_compliance_signing_session_uses;
DROP TABLE cabms_0043_backup_compliance_signing_sessions;
DROP TABLE cabms_0043_backup_compliance_signoffs;
DROP TABLE cabms_0043_backup_compliance_uploads;
DROP TABLE cabms_0043_backup_compliance_visit_events;
DROP TABLE cabms_0043_backup_compliance_withdraw_requests;
DROP TABLE cabms_0043_backup_quotation_job_intents;
DROP TABLE cabms_0043_backup_synthetic_document_preview_receipts;
CREATE UNIQUE INDEX accounting_provider_invoice_uid ON accounting_invoices(
 provider_mode,lower(company_guid),lower(json_extract(provider_receipt_json,'$.uid'))
) WHERE provider_receipt_json IS NOT NULL;
CREATE INDEX calendar_sync_outbox_due
  ON calendar_sync_outbox(state, available_at_ms, workspace_id, visit_id);
CREATE INDEX communication_due ON communication_operations(state, due_at_ms, workspace_id, operation_id);
CREATE UNIQUE INDEX communication_one_certificate_per_recipient
  ON communication_operations(workspace_id, job_id, artifact_id, recipient_email) WHERE kind = 'CERTIFICATE';
CREATE UNIQUE INDEX communication_one_reminder_per_visit_version
  ON communication_operations(workspace_id, visit_id, visit_version) WHERE kind = 'REMINDER';
CREATE UNIQUE INDEX communication_one_review_per_job
  ON communication_operations(workspace_id, job_id) WHERE kind = 'REVIEW';
CREATE INDEX compliance_evidence_job ON compliance_evidence(workspace_id,job_id);
CREATE INDEX compliance_findings_job ON compliance_findings(workspace_id,job_id);
CREATE INDEX compliance_jobs_dashboard ON compliance_jobs(workspace_id,status,updated_at,id);
CREATE INDEX compliance_jobs_technician ON compliance_jobs(workspace_id,assignee_id,status,updated_at,id);
CREATE UNIQUE INDEX compliance_signing_session_events_once
  ON compliance_signing_session_events(session_id_hash,event_type);
CREATE INDEX compliance_signing_session_events_scope
  ON compliance_signing_session_events(workspace_id,job_id,actor_id,occurred_at_ms,event_id);
CREATE INDEX compliance_signing_session_uses_scope
  ON compliance_signing_session_uses(workspace_id,job_id,actor_id,used_at_ms);
CREATE INDEX compliance_signing_sessions_scope
  ON compliance_signing_sessions(workspace_id,job_id,actor_id,expires_at_ms,revoked_at_ms);
CREATE INDEX compliance_upload_scope ON compliance_uploads(workspace_id,job_id,occurrence_key,actor_id);
CREATE INDEX quotation_job_intents_workspace_pending
  ON quotation_job_intents(workspace_id, created_at) WHERE converted_job_id IS NULL;
CREATE INDEX synthetic_preview_job_history
  ON synthetic_document_preview_receipts(workspace_id, job_id, created_at_ms, preview_id);
CREATE TRIGGER accounting_attempt_no_delete BEFORE DELETE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_replace BEFORE INSERT ON accounting_invoice_attempts
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempts
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_update BEFORE UPDATE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_delete BEFORE DELETE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_replace BEFORE INSERT ON accounting_invoice_attempt_outcomes
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempt_outcomes
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_update BEFORE UPDATE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_attempt_settle AFTER UPDATE ON accounting_invoices
WHEN OLD.status='SUBMITTING'
BEGIN
 INSERT INTO accounting_invoice_attempt_outcomes VALUES(NEW.workspace_id,NEW.id,OLD.version,
   CASE NEW.status WHEN 'DRAFT' THEN 'NOT_DISPATCHED' ELSE NEW.status END,NEW.submission_proof,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_attempt_start AFTER UPDATE ON accounting_invoices
WHEN OLD.status='DRAFT' AND NEW.status='SUBMITTING'
BEGIN
 INSERT INTO accounting_invoice_attempts VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.financial_revision,NEW.updated_by,NEW.claimed_at);
END;
CREATE TRIGGER accounting_invoice_draft_event AFTER INSERT ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_initial_revision BEFORE INSERT ON accounting_invoices
WHEN NEW.financial_revision<>1 OR NEW.recovery_reason IS NOT NULL OR NEW.submission_proof IS NOT NULL
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;
CREATE TRIGGER accounting_invoice_no_delete BEFORE DELETE ON accounting_invoices
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_no_event_delete BEFORE DELETE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_no_event_update BEFORE UPDATE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_scope BEFORE INSERT ON accounting_invoices
WHEN NEW.status!='DRAFT' OR NEW.version!=1 OR NOT EXISTS (
 SELECT 1 FROM accounting_job_billing_customer b JOIN compliance_jobs j ON j.workspace_id=b.workspace_id AND j.id=b.job_id
 WHERE b.workspace_id=NEW.workspace_id AND b.job_id=NEW.job_id AND b.state='LINKED' AND b.customer_id=NEW.customer_id
 AND j.status='COMPLETED' AND j.policy_id=NEW.job_policy_id
 AND (NEW.quote_id IS NULL OR EXISTS(SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id
   AND q.job_id=NEW.job_id AND q.customer_id=NEW.customer_id AND q.brand_id=b.brand_id AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL)))
BEGIN SELECT RAISE(ABORT,'INVOICE_SOURCE_MISMATCH'); END;
CREATE TRIGGER accounting_invoice_snapshot_corrected AFTER UPDATE ON accounting_invoices
WHEN NEW.financial_revision<>OLD.financial_revision
BEGIN
 INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,
   NEW.configuration_version,NEW.direct_price_version,NEW.recovery_reason,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_snapshot_initial AFTER INSERT ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,
   NEW.configuration_version,NEW.direct_price_version,NULL,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_transition_event AFTER UPDATE ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_update BEFORE UPDATE ON accounting_invoices
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_id IS NOT OLD.job_id
 OR NEW.customer_id IS NOT OLD.customer_id OR NEW.quote_id IS NOT OLD.quote_id OR NEW.provider_mode IS NOT OLD.provider_mode
 OR NEW.company_guid IS NOT OLD.company_guid OR NEW.customer_uid IS NOT OLD.customer_uid OR NEW.reference IS NOT OLD.reference
 OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR json_extract(NEW.snapshot_json,'$.brand') IS NOT json_extract(OLD.snapshot_json,'$.brand')
 OR (NOT (
      (OLD.status='REJECTED' AND NEW.status='DRAFT')
      OR (OLD.status='DRAFT' AND NEW.status='DRAFT'
        AND NEW.financial_revision=OLD.financial_revision+1 AND NEW.recovery_reason IS NOT NULL
        AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL AND NEW.claimed_at IS NULL
        AND (NEW.configuration_version IS NOT OLD.configuration_version
          OR NEW.direct_price_version IS NOT OLD.direct_price_version)
        AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
        AND NOT EXISTS(
          SELECT 1 FROM accounting_invoice_attempts a
          LEFT JOIN accounting_invoice_attempt_outcomes o
            ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
          WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
            AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)
        )
      )
    ) AND (
     NEW.configuration_version IS NOT OLD.configuration_version OR NEW.direct_price_version IS NOT OLD.direct_price_version
     OR NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.financial_revision IS NOT OLD.financial_revision
     OR NEW.recovery_reason IS NOT OLD.recovery_reason))
 OR NOT (
    (OLD.status='DRAFT' AND NEW.status='SUBMITTING' AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL)
    OR (OLD.status='SUBMITTING' AND NEW.status='DRAFT' AND NEW.submission_proof IS 'LOCAL_NO_REQUEST' AND NEW.issue_code IS NOT NULL)
    OR (OLD.status='SUBMITTING' AND NEW.status='REJECTED' AND NEW.claimed_at IS OLD.claimed_at
      AND NEW.submission_proof IS NOT NULL AND NEW.submission_proof IN ('MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND')
      AND NEW.issue_code IS 'INVALID_REQUEST')
    OR (OLD.status='REJECTED' AND NEW.status='DRAFT' AND NEW.claimed_at IS NULL
      AND NEW.financial_revision=OLD.financial_revision+1 AND NEW.recovery_reason IS NOT NULL
      AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL
      AND EXISTS(SELECT 1 FROM accounting_invoice_attempt_outcomes o
        WHERE o.workspace_id=OLD.workspace_id AND o.invoice_id=OLD.id AND o.claim_version=OLD.version-1
          AND o.outcome='REJECTED' AND o.proof=OLD.submission_proof)
      AND NOT EXISTS(SELECT 1 FROM accounting_invoice_attempts a LEFT JOIN accounting_invoice_attempt_outcomes o
        ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id AND o.claim_version IS NULL))
    OR (OLD.status='DRAFT' AND NEW.status='DRAFT'
      AND NEW.claimed_at IS NULL AND NEW.financial_revision=OLD.financial_revision+1
      AND NEW.recovery_reason IS NOT NULL AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL
      AND (NEW.configuration_version IS NOT OLD.configuration_version
        OR NEW.direct_price_version IS NOT OLD.direct_price_version)
      AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM accounting_invoice_attempts a
        LEFT JOIN accounting_invoice_attempt_outcomes o
          ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
          AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)
      ))
    OR (OLD.status='SUBMITTING' AND NEW.status IN ('ISSUED','UNCERTAIN')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='UNCERTAIN' AND NEW.status IN ('UNCERTAIN','ISSUED')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='ISSUED' AND NEW.status='ISSUED'
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL
      AND json_extract(NEW.provider_receipt_json,'$.uid') IS json_extract(OLD.provider_receipt_json,'$.uid')))
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;
CREATE TRIGGER accounting_job_billing_event_guard BEFORE INSERT ON accounting_job_billing_events
WHEN NEW.version<>coalesce((SELECT max(a.version) FROM accounting_job_billing_events a WHERE a.workspace_id=NEW.workspace_id AND a.job_id=NEW.job_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
   WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.actor_id AND (wm.role IN ('owner_admin','super_admin') OR (wm.role='office_staff' AND NEW.version=1)))
 OR NOT EXISTS(SELECT 1 FROM compliance_jobs j LEFT JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
   JOIN customer_brand_affiliations a ON a.workspace_id=j.workspace_id AND a.brand_id=coalesce(j.brand_id,t.brand_id) AND a.customer_id=NEW.customer_id
   WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status<>'CANCELLED')
 OR EXISTS(SELECT 1 FROM accounting_invoices i WHERE i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id)
 OR EXISTS(SELECT 1 FROM accounting_job_billing_sources s WHERE s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id AND s.version=0 AND s.customer_id IS NOT NEW.customer_id)
 OR EXISTS(SELECT 1 FROM quotations q WHERE q.workspace_id=NEW.workspace_id AND q.job_id=NEW.job_id AND q.acceptance_status='SENT' AND q.customer_id IS NOT NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_LINK_CONFLICT'); END;
CREATE TRIGGER accounting_job_billing_event_no_delete BEFORE DELETE ON accounting_job_billing_events
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_job_billing_event_no_update BEFORE UPDATE ON accounting_job_billing_events
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_delete BEFORE DELETE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_replace BEFORE INSERT ON accounting_invoice_revisions
WHEN EXISTS(SELECT 1 FROM accounting_invoice_revisions
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND revision=NEW.revision)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_update BEFORE UPDATE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER calendar_sync_enqueue_closed_job
AFTER UPDATE OF status ON compliance_jobs
WHEN OLD.status<>NEW.status AND NEW.status IN ('CANCELLED','COMPLETED')
BEGIN
  INSERT INTO calendar_sync_outbox(workspace_id,visit_id,visit_version,action,state,available_at_ms)
  SELECT v.workspace_id,v.visit_id,v.version,'CANCEL','QUEUED',0
  FROM compliance_visit_events v
  WHERE v.workspace_id=NEW.workspace_id AND v.job_id=NEW.id
    AND v.status='SCHEDULED'
    AND v.version=(SELECT max(h.version) FROM compliance_visit_events h
      WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)
  ON CONFLICT(workspace_id,visit_id) DO UPDATE SET
    visit_version=excluded.visit_version, action='CANCEL', state='QUEUED',
    attempt_count=0, available_at_ms=0, claim_token=NULL, last_error_code=NULL,
    updated_at_ms=(unixepoch('subsec') * 1000);
END;
CREATE TRIGGER calendar_sync_enqueue_visit
AFTER INSERT ON compliance_visit_events
BEGIN
  INSERT INTO calendar_sync_outbox(workspace_id,visit_id,visit_version,action,state,available_at_ms)
  VALUES(NEW.workspace_id,NEW.visit_id,NEW.version,
    CASE WHEN NEW.status='CANCELLED' THEN 'CANCEL' ELSE 'UPSERT' END,'QUEUED',0)
  ON CONFLICT(workspace_id,visit_id) DO UPDATE SET
    visit_version=excluded.visit_version, action=excluded.action, state='QUEUED',
    attempt_count=0, available_at_ms=0, claim_token=NULL, last_error_code=NULL,
    updated_at_ms=(unixepoch('subsec') * 1000);
END;
CREATE TRIGGER communication_audit_no_delete BEFORE DELETE ON communication_audit_events
BEGIN SELECT RAISE(ABORT, 'communication audit is append-only'); END;
CREATE TRIGGER communication_audit_no_update BEFORE UPDATE ON communication_audit_events
BEGIN SELECT RAISE(ABORT, 'communication audit is append-only'); END;
CREATE TRIGGER communication_operation_inputs_immutable
BEFORE UPDATE ON communication_operations
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.operation_id IS NOT NEW.operation_id OR
     OLD.kind IS NOT NEW.kind OR OLD.job_id IS NOT NEW.job_id OR
     OLD.completion_operation_id IS NOT NEW.completion_operation_id OR OLD.visit_id IS NOT NEW.visit_id OR
     OLD.visit_version IS NOT NEW.visit_version OR OLD.artifact_id IS NOT NEW.artifact_id OR
     OLD.requested_by IS NOT NEW.requested_by OR OLD.recipient_email IS NOT NEW.recipient_email OR
     OLD.template_revision_id IS NOT NEW.template_revision_id OR OLD.policy_version IS NOT NEW.policy_version OR
     OLD.frozen_input_json IS NOT NEW.frozen_input_json OR OLD.due_at_ms IS NOT NEW.due_at_ms OR
     OLD.created_at_ms IS NOT NEW.created_at_ms
BEGIN SELECT RAISE(ABORT, 'communication operation inputs are immutable'); END;
CREATE TRIGGER compliance_add_receipt AFTER INSERT ON compliance_requirements WHEN NEW.origin='ADDITIONAL' BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_answer_guard BEFORE INSERT ON compliance_answers BEGIN
 SELECT CASE WHEN NEW.version<>1+coalesce((SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=NEW.workspace_id AND a.job_id=NEW.job_id AND a.occurrence_key=NEW.occurrence_key),0) THEN RAISE(ABORT,'VERSION_CONFLICT') END;
END;
CREATE TRIGGER compliance_answers_actor BEFORE INSERT ON compliance_answers BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='SAVE'
   AND (o.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW'))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
CREATE TRIGGER compliance_answers_no_delete BEFORE DELETE ON compliance_answers BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_answers_no_replace BEFORE INSERT ON compliance_answers
WHEN EXISTS (SELECT 1 FROM compliance_answers old WHERE (old.workspace_id=NEW.workspace_id AND old.job_id=NEW.job_id AND old.occurrence_key=NEW.occurrence_key AND old.version=NEW.version) OR (old.operation_id=NEW.operation_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_answers_no_update BEFORE UPDATE ON compliance_answers BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_answers_receipt AFTER INSERT ON compliance_answers BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_create_job BEFORE INSERT ON compliance_jobs BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NOT EXISTS(SELECT 1 FROM compliance_pending_operations o
   WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.id AND o.expected_version=0 AND o.action='CREATE' AND o.role<>'technician')
   OR (NEW.workflow_kind='TYPED' AND NEW.status<>'OPEN') OR (NEW.workflow_kind='MANUAL' AND NEW.status<>'DRAFT')
 THEN RAISE(ABORT,'ACTION_DENIED') END;
 SELECT CASE WHEN NEW.workflow_kind='TYPED' AND NOT EXISTS(SELECT 1 FROM job_types t JOIN job_type_compliance_policies p
   ON p.job_type_id=t.id AND p.id=t.current_policy_version_id WHERE t.id=NEW.job_type_id AND t.workspace_id=NEW.workspace_id
   AND t.status='ACTIVE' AND p.id=NEW.policy_id AND p.status='PUBLISHED' AND t.brand_id=NEW.brand_id)
 THEN RAISE(ABORT,'POLICY_UNAVAILABLE') END;
 SELECT CASE WHEN NEW.workflow_kind='TYPED' AND EXISTS(SELECT 1 FROM job_type_required_forms l LEFT JOIN compliance_legacy_mappings m
   ON m.legacy_rule_id=l.id AND m.workspace_id=NEW.workspace_id WHERE l.policy_version_id=NEW.policy_id AND l.required=1 AND m.legacy_rule_id IS NULL)
 THEN RAISE(ABORT,'LEGACY_MAPPING_REQUIRED') END;
 SELECT CASE WHEN NEW.workflow_kind='MANUAL' AND NEW.manual_baseline_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.manual_baseline_id
     AND b.version=NEW.manual_baseline_version AND b.brand_id=NEW.brand_id AND b.context_key=NEW.manual_context
     AND b.configured=1 AND b.sealed=1)
 THEN RAISE(ABORT,'BASELINE_REQUIRED') END;
 SELECT CASE WHEN NEW.assignee_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
   WHERE m.user_id=NEW.assignee_id AND m.workspace_id=NEW.workspace_id AND m.membership_status='ACTIVE' AND
   (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles p WHERE p.workspace_id=m.workspace_id AND p.user_id=m.user_id AND p.active=1)
    OR (NEW.workflow_kind='TYPED' AND m.role IN ('owner_admin','super_admin') AND EXISTS(SELECT 1 FROM compliance_operations o
      WHERE o.id=NEW.operation_id AND o.actor_id=NEW.assignee_id AND o.action='CREATE'))))
 THEN RAISE(ABORT,'ASSIGNEE_INELIGIBLE') END;
END;
CREATE TRIGGER compliance_decisions_actor BEFORE INSERT ON compliance_decisions BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='WITHDRAW'
   AND (o.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW'))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
CREATE TRIGGER compliance_decisions_no_delete BEFORE DELETE ON compliance_decisions BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_decisions_no_replace BEFORE INSERT ON compliance_decisions
WHEN EXISTS (SELECT 1 FROM compliance_decisions old WHERE (old.workspace_id=NEW.workspace_id AND old.job_id=NEW.job_id AND old.occurrence_key=NEW.occurrence_key AND old.kind=NEW.kind) OR (old.operation_id=NEW.operation_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_decisions_no_update BEFORE UPDATE ON compliance_decisions BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_decisions_receipt AFTER INSERT ON compliance_decisions BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_evidence_actor BEFORE INSERT ON compliance_evidence BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='EVIDENCE'
   AND (o.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW'))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
CREATE TRIGGER compliance_evidence_guard BEFORE INSERT ON compliance_evidence BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM compliance_photo_limits l WHERE l.workspace_id=NEW.workspace_id AND NEW.byte_length<=l.max_bytes)
  OR (
    NOT EXISTS(SELECT 1 FROM compliance_evidence exist WHERE exist.workspace_id=NEW.workspace_id AND exist.job_id=NEW.job_id AND exist.storage_key=NEW.storage_key)
    AND (SELECT count(DISTINCT e.storage_key) FROM compliance_evidence e WHERE e.workspace_id=NEW.workspace_id AND e.job_id=NEW.job_id)>=(SELECT max_photos FROM compliance_photo_limits WHERE workspace_id=NEW.workspace_id)
  ) THEN RAISE(ABORT,'EVIDENCE_INVALID') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM compliance_signoffs s WHERE s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id AND s.occurrence_key=NEW.occurrence_key AND s.answer_version=NEW.answer_version)
  THEN RAISE(ABORT,'HISTORY_IMMUTABLE') END;
END;
CREATE TRIGGER compliance_evidence_no_delete BEFORE DELETE ON compliance_evidence BEGIN
 SELECT RAISE(ABORT,'HISTORY_IMMUTABLE');
END;
CREATE TRIGGER compliance_evidence_no_replace BEFORE INSERT ON compliance_evidence
WHEN EXISTS (SELECT 1 FROM compliance_evidence old WHERE
  old.id=NEW.id
  OR old.operation_id=NEW.operation_id
  OR (old.storage_key=NEW.storage_key AND old.workspace_id=NEW.workspace_id AND old.job_id=NEW.job_id AND old.occurrence_key=NEW.occurrence_key AND old.answer_version=NEW.answer_version)
  OR (old.storage_key=NEW.storage_key AND (old.workspace_id!=NEW.workspace_id OR old.job_id!=NEW.job_id OR old.occurrence_key!=NEW.occurrence_key))
)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_evidence_no_update BEFORE UPDATE ON compliance_evidence BEGIN
 SELECT RAISE(ABORT,'HISTORY_IMMUTABLE');
END;
CREATE TRIGGER compliance_evidence_receipt AFTER INSERT ON compliance_evidence BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_findings_actor BEFORE INSERT ON compliance_findings BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='FINDING'
   AND (o.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW'))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
CREATE TRIGGER compliance_findings_no_delete BEFORE DELETE ON compliance_findings BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_findings_no_replace BEFORE INSERT ON compliance_findings
WHEN EXISTS (SELECT 1 FROM compliance_findings old WHERE (old.id=NEW.id) OR (old.operation_id=NEW.operation_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_findings_no_update BEFORE UPDATE ON compliance_findings BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_findings_receipt AFTER INSERT ON compliance_findings BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_job_receipt AFTER UPDATE ON compliance_jobs BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_job_site_snapshot_create BEFORE INSERT ON compliance_jobs
WHEN NEW.customer_name IS NULL OR NEW.site_address IS NULL
BEGIN SELECT RAISE(ABORT,'INVALID_FIELD'); END;
CREATE TRIGGER compliance_job_site_snapshot_immutable BEFORE UPDATE ON compliance_jobs
WHEN OLD.customer_name IS NOT NEW.customer_name OR OLD.site_address IS NOT NEW.site_address
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_job_visit_assignee BEFORE UPDATE ON compliance_jobs
WHEN OLD.assignee_id IS NOT NEW.assignee_id AND EXISTS(
 SELECT 1 FROM compliance_visit_events v
 WHERE v.workspace_id=OLD.workspace_id AND v.job_id=OLD.id AND v.status='SCHEDULED'
 AND v.technician_id IS NOT NEW.assignee_id
 AND NOT EXISTS(SELECT 1 FROM compliance_visit_events h
   WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id AND h.version>v.version)
)
BEGIN SELECT RAISE(ABORT,'SCHEDULED_VISIT_ASSIGNMENT_CONFLICT'); END;
CREATE TRIGGER compliance_jobs_no_delete BEFORE DELETE ON compliance_jobs BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_jobs_no_replace BEFORE INSERT ON compliance_jobs
WHEN EXISTS (SELECT 1 FROM compliance_jobs old WHERE (old.id=NEW.id))
BEGIN SELECT RAISE(ABORT,'RECORD_CONFLICT'); END;
CREATE TRIGGER compliance_request_guard BEFORE INSERT ON compliance_withdraw_requests BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM compliance_withdraw_requests r WHERE r.operation_id=NEW.operation_id OR
 (r.workspace_id=NEW.workspace_id AND r.job_id=NEW.job_id AND r.occurrence_key=NEW.occurrence_key))
 THEN RAISE(ABORT,'HISTORY_IMMUTABLE') END;
 SELECT CASE WHEN NOT EXISTS (
 SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
 JOIN compliance_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
 WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND q.occurrence_key=NEW.occurrence_key
 AND q.origin='ADDITIONAL' AND o.id=NEW.operation_id AND o.action='REQUEST_WITHDRAW' AND o.expected_version=j.version
 AND o.role IN ('owner_admin','super_admin','office_staff')) THEN RAISE(ABORT,'EXCEPTION_DENIED') END;
END;
CREATE TRIGGER compliance_request_no_delete BEFORE DELETE ON compliance_withdraw_requests BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_request_no_update BEFORE UPDATE ON compliance_withdraw_requests BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_request_receipt AFTER INSERT ON compliance_withdraw_requests BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_requirement_guard BEFORE INSERT ON compliance_requirements BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
   JOIN form_revisions r ON r.workspace_id=j.workspace_id AND r.id=NEW.revision_id AND r.status='PUBLISHED'
   JOIN form_definitions f ON f.workspace_id=r.workspace_id AND f.id=r.form_definition_id AND f.brand_id=j.brand_id AND f.status='ACTIVE'
   WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND o.id=NEW.operation_id AND o.role<>'technician' AND
    ((j.workflow_kind='TYPED' AND j.status='OPEN' AND ((NEW.origin='ADDITIONAL' AND o.action='ADD' AND o.expected_version=j.version)
      OR (NEW.origin<>'ADDITIONAL' AND o.action='CREATE' AND j.operation_id=o.id))) OR
     (j.workflow_kind='MANUAL' AND NEW.origin='ADDITIONAL' AND NEW.required=1 AND j.status IN ('DRAFT','OPEN')
       AND o.action='ADD' AND o.expected_version=j.version) OR
     (j.workflow_kind='MANUAL' AND NEW.origin='CATALOG' AND NEW.required=1 AND j.status IN ('DRAFT','OPEN') AND o.action='ASSIGN'
       AND EXISTS(SELECT 1 FROM compliance_manual_baseline_forms f JOIN compliance_manual_requirement_baselines b
         ON b.workspace_id=f.workspace_id AND b.id=f.baseline_id
         WHERE f.workspace_id=j.workspace_id AND f.revision_id=NEW.revision_id
           AND NEW.occurrence_key='manual-baseline:'||f.occurrence_key AND b.configured=1 AND b.sealed=1
           AND b.brand_id=j.brand_id AND b.context_key=j.manual_context
           AND (b.id=j.manual_baseline_id OR (j.manual_baseline_id IS NULL AND b.version=(SELECT max(latest.version)
             FROM compliance_manual_requirement_baselines latest WHERE latest.workspace_id=j.workspace_id
               AND latest.brand_id=j.brand_id AND latest.context_key=j.manual_context AND latest.configured=1 AND latest.sealed=1)))))))
 THEN RAISE(ABORT,'FORM_RULE_INVALID') END;
END;
CREATE TRIGGER compliance_requirements_no_delete BEFORE DELETE ON compliance_requirements BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_requirements_no_replace BEFORE INSERT ON compliance_requirements
WHEN EXISTS (SELECT 1 FROM compliance_requirements old WHERE (old.workspace_id=NEW.workspace_id AND old.job_id=NEW.job_id AND old.occurrence_key=NEW.occurrence_key))
BEGIN SELECT RAISE(ABORT,'FORM_ALREADY_ASSIGNED'); END;
CREATE TRIGGER compliance_requirements_no_update BEFORE UPDATE ON compliance_requirements BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_resolution_guard BEFORE INSERT ON compliance_resolutions
WHEN NOT EXISTS (
 SELECT 1 FROM compliance_findings f JOIN compliance_jobs j ON j.workspace_id=f.workspace_id AND j.id=f.job_id
 JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
 WHERE f.id=NEW.finding_id AND j.status='OPEN' AND o.expected_version=j.version AND o.action='FINDING' AND o.id=NEW.operation_id AND o.role IN ('owner_admin','super_admin')
) BEGIN SELECT RAISE(ABORT,'ACTION_DENIED'); END;
CREATE TRIGGER compliance_resolution_receipt AFTER INSERT ON compliance_resolutions BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_resolutions_no_delete BEFORE DELETE ON compliance_resolutions BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_resolutions_no_replace BEFORE INSERT ON compliance_resolutions
WHEN EXISTS (SELECT 1 FROM compliance_resolutions old WHERE (old.finding_id=NEW.finding_id) OR (old.operation_id=NEW.operation_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_resolutions_no_update BEFORE UPDATE ON compliance_resolutions BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_signing_session_events_delete_guard
BEFORE DELETE ON compliance_signing_session_events
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_AUDIT_IMMUTABLE');
END;
CREATE TRIGGER compliance_signing_session_events_insert_guard
BEFORE INSERT ON compliance_signing_session_events
WHEN NOT EXISTS (
  SELECT 1 FROM compliance_signing_sessions s
  WHERE s.session_id_hash=NEW.session_id_hash
    AND s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id AND s.actor_id=NEW.actor_id
    AND ((NEW.event_type='ISSUED' AND s.revoked_at_ms IS NULL
          AND NEW.reason IS NULL AND NEW.occurred_at_ms=s.issued_at_ms AND NEW.request_id=s.created_request_id)
      OR (NEW.event_type='REVOKED' AND s.revoked_at_ms=NEW.occurred_at_ms
          AND s.revoked_reason<>'REPLACED' AND NEW.reason=s.revoked_reason AND NEW.request_id=s.revoked_request_id)
      OR (NEW.event_type='REPLACED' AND s.revoked_at_ms=NEW.occurred_at_ms
          AND s.revoked_reason='REPLACED' AND NEW.reason=s.revoked_reason AND NEW.request_id=s.revoked_request_id))
)
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_EVENT_INVALID');
END;
CREATE TRIGGER compliance_signing_session_events_update_guard
BEFORE UPDATE ON compliance_signing_session_events
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_AUDIT_IMMUTABLE');
END;
CREATE TRIGGER compliance_signing_session_uses_delete_guard
BEFORE DELETE ON compliance_signing_session_uses
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_AUDIT_IMMUTABLE');
END;
CREATE TRIGGER compliance_signing_session_uses_insert_guard
BEFORE INSERT ON compliance_signing_session_uses
WHEN NOT EXISTS (
  SELECT 1
  FROM compliance_signing_sessions s
  JOIN compliance_operations o ON o.id=NEW.operation_id
  JOIN compliance_signoffs f ON f.operation_id=o.id
    AND f.workspace_id=NEW.workspace_id AND f.job_id=NEW.job_id
    AND f.occurrence_key=NEW.occurrence_key AND f.answer_version=NEW.answer_version
  JOIN compliance_active_requirements q ON q.workspace_id=f.workspace_id AND q.job_id=f.job_id
    AND q.occurrence_key=f.occurrence_key
  JOIN compliance_signer_grants g ON g.workspace_id=q.workspace_id AND g.revision_id=q.revision_id
    AND g.user_id=NEW.actor_id
  JOIN compliance_jobs j ON j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id
  JOIN workspace_memberships m ON m.workspace_id=NEW.workspace_id AND m.user_id=NEW.actor_id
    AND m.membership_status='ACTIVE'
  JOIN users u ON u.id=NEW.actor_id AND u.disabled=0
  WHERE s.session_id_hash=NEW.session_id_hash
    AND s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id AND s.actor_id=NEW.actor_id
    AND s.revoked_at_ms IS NULL AND NEW.used_at_ms>=s.issued_at_ms AND NEW.used_at_ms<s.expires_at_ms
    AND j.status='OPEN'
    AND o.workspace_id=NEW.workspace_id AND o.target_id=NEW.job_id
    AND o.actor_id=NEW.actor_id AND o.action='SIGN'
    AND f.operation_id=NEW.operation_id
)
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_USE_INVALID');
END;
CREATE TRIGGER compliance_signing_session_uses_update_guard
BEFORE UPDATE ON compliance_signing_session_uses
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_AUDIT_IMMUTABLE');
END;
CREATE TRIGGER compliance_signing_sessions_delete_guard
BEFORE DELETE ON compliance_signing_sessions
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER compliance_signing_sessions_insert_audit
AFTER INSERT ON compliance_signing_sessions
BEGIN
  INSERT INTO compliance_signing_session_events
    (event_id,session_id_hash,workspace_id,job_id,actor_id,event_type,reason,occurred_at_ms,request_id)
  VALUES(lower(hex(randomblob(16))),NEW.session_id_hash,NEW.workspace_id,NEW.job_id,NEW.actor_id,
    'ISSUED',NULL,NEW.issued_at_ms,NEW.created_request_id);
END;
CREATE TRIGGER compliance_signing_sessions_insert_guard
BEFORE INSERT ON compliance_signing_sessions
WHEN NEW.revoked_at_ms IS NOT NULL OR NEW.revoked_reason IS NOT NULL
  OR NEW.firebase_auth_time * 1000 > NEW.issued_at_ms + 300000
  OR NEW.issued_at_ms - NEW.firebase_auth_time * 1000 > 300000
  OR NOT EXISTS (
    SELECT 1 FROM compliance_jobs j
    JOIN workspace_memberships m ON m.workspace_id=j.workspace_id AND m.user_id=NEW.actor_id
      AND m.membership_status='ACTIVE'
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
    JOIN form_revisions r ON r.workspace_id=q.workspace_id AND r.id=q.revision_id AND r.status='PUBLISHED'
    JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id AND d.status='ACTIVE'
    JOIN compliance_signer_grants g ON g.workspace_id=q.workspace_id AND g.revision_id=q.revision_id AND g.user_id=NEW.actor_id
    WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
  )
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_INELIGIBLE');
END;
CREATE TRIGGER compliance_signing_sessions_revoke_audit
AFTER UPDATE OF revoked_at_ms ON compliance_signing_sessions
WHEN OLD.revoked_at_ms IS NULL AND NEW.revoked_at_ms IS NOT NULL
BEGIN
  INSERT INTO compliance_signing_session_events
    (event_id,session_id_hash,workspace_id,job_id,actor_id,event_type,reason,occurred_at_ms,request_id)
  VALUES(lower(hex(randomblob(16))),NEW.session_id_hash,NEW.workspace_id,NEW.job_id,NEW.actor_id,
    CASE NEW.revoked_reason WHEN 'REPLACED' THEN 'REPLACED' ELSE 'REVOKED' END,
    NEW.revoked_reason,NEW.revoked_at_ms,NEW.revoked_request_id);
END;
CREATE TRIGGER compliance_signing_sessions_update_guard
BEFORE UPDATE ON compliance_signing_sessions
WHEN NEW.session_id_hash IS NOT OLD.session_id_hash
  OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.job_id IS NOT OLD.job_id
  OR NEW.actor_id IS NOT OLD.actor_id
  OR NEW.idempotency_key_hash IS NOT OLD.idempotency_key_hash
  OR NEW.firebase_auth_time IS NOT OLD.firebase_auth_time
  OR NEW.issued_at_ms IS NOT OLD.issued_at_ms
  OR NEW.expires_at_ms IS NOT OLD.expires_at_ms
  OR NEW.created_request_id IS NOT OLD.created_request_id
  OR (OLD.revoked_request_id IS NOT NULL AND NEW.revoked_request_id IS NOT OLD.revoked_request_id)
  OR OLD.revoked_at_ms IS NOT NULL
  OR NEW.revoked_at_ms IS NULL
  OR NEW.revoked_at_ms < OLD.issued_at_ms
  OR NEW.revoked_reason IS NULL
  OR NEW.revoked_request_id IS NULL
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_IMMUTABLE');
END;
CREATE TRIGGER compliance_signoff_guard BEFORE INSERT ON compliance_signoffs BEGIN
 SELECT CASE WHEN NEW.answer_version IS NOT (SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=NEW.workspace_id AND a.job_id=NEW.job_id AND a.occurrence_key=NEW.occurrence_key)
 OR NOT EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=NEW.workspace_id AND a.job_id=NEW.job_id AND a.occurrence_key=NEW.occurrence_key AND a.version=NEW.answer_version AND json_type(NEW.snapshot_json,'$.answers')='object'
 AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(a.answers_json) EXCEPT SELECT fullkey,type,atom FROM json_tree(json_extract(NEW.snapshot_json,'$.answers')))
 AND NOT EXISTS(SELECT fullkey,type,atom FROM json_tree(json_extract(NEW.snapshot_json,'$.answers')) EXCEPT SELECT fullkey,type,atom FROM json_tree(a.answers_json)))
 THEN RAISE(ABORT,'SIGNOFF_BLOCKED') END;
END;
CREATE TRIGGER compliance_signoffs_actor BEFORE INSERT ON compliance_signoffs BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM compliance_jobs j JOIN compliance_pending_operations o ON o.workspace_id=j.workspace_id AND o.target_id=j.id
  JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=NEW.occurrence_key
  WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN' AND o.id=NEW.operation_id
   AND o.expected_version=j.version AND o.action='SIGN'
   AND (o.role<>'technician' OR (o.actor_id=j.assignee_id AND o.action<>'WITHDRAW'))
 ) THEN RAISE(ABORT,'ACTION_DENIED') END;
END;
CREATE TRIGGER compliance_signoffs_no_delete BEFORE DELETE ON compliance_signoffs BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_signoffs_no_replace BEFORE INSERT ON compliance_signoffs
WHEN EXISTS (SELECT 1 FROM compliance_signoffs old WHERE (old.workspace_id=NEW.workspace_id AND old.job_id=NEW.job_id AND old.occurrence_key=NEW.occurrence_key AND old.answer_version=NEW.answer_version) OR (old.operation_id=NEW.operation_id))
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_signoffs_no_update BEFORE UPDATE ON compliance_signoffs BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_signoffs_receipt AFTER INSERT ON compliance_signoffs BEGIN
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_snapshot AFTER INSERT ON compliance_jobs BEGIN
 INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,operation_id)
 SELECT NEW.workspace_id,NEW.id,'legacy:'||l.id,m.revision_id,'LEGACY',l.required,NEW.operation_id
 FROM job_type_required_forms l JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=NEW.workspace_id
 WHERE NEW.workflow_kind='TYPED' AND l.policy_version_id=NEW.policy_id
 UNION ALL SELECT NEW.workspace_id,NEW.id,'catalog:'||r.id,r.form_revision_id,'CATALOG',r.required,NEW.operation_id
 FROM policy_catalog_form_rules r WHERE NEW.workflow_kind='TYPED' AND r.policy_version_id=NEW.policy_id AND r.workspace_id=NEW.workspace_id;
 INSERT INTO compliance_receipts(operation_id) VALUES(NEW.operation_id);
END;
CREATE TRIGGER compliance_total_evidence_bytes BEFORE INSERT ON compliance_evidence
WHEN EXISTS(SELECT 1 FROM compliance_job_byte_limits l WHERE l.workspace_id=NEW.workspace_id AND
  (CASE WHEN EXISTS(SELECT 1 FROM compliance_evidence exist WHERE exist.workspace_id=NEW.workspace_id AND exist.job_id=NEW.job_id AND exist.storage_key=NEW.storage_key) THEN 0 ELSE NEW.byte_length END) +
  coalesce((SELECT sum(max_b) FROM (SELECT max(e.byte_length) as max_b FROM compliance_evidence e WHERE e.workspace_id=NEW.workspace_id AND e.job_id=NEW.job_id GROUP BY e.storage_key)), 0) > l.max_job_bytes)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INVALID'); END;
CREATE TRIGGER compliance_update_job BEFORE UPDATE ON compliance_jobs BEGIN
 SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.policy_id IS NOT OLD.policy_id
   OR NEW.job_type_id IS NOT OLD.job_type_id OR NEW.title IS NOT OLD.title OR NEW.workflow_kind IS NOT OLD.workflow_kind
   OR NEW.brand_id IS NOT OLD.brand_id OR NEW.manual_context IS NOT OLD.manual_context THEN RAISE(ABORT,'HISTORY_IMMUTABLE') END;
 SELECT CASE WHEN (NEW.manual_baseline_id IS NOT OLD.manual_baseline_id OR NEW.manual_baseline_version IS NOT OLD.manual_baseline_version)
   AND NOT (OLD.status='DRAFT' AND OLD.workflow_kind='MANUAL' AND OLD.manual_baseline_id IS NULL AND OLD.manual_baseline_version IS NULL
     AND NEW.status='OPEN' AND NEW.manual_baseline_id IS NOT NULL AND EXISTS(
       SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.manual_baseline_id
         AND b.version=NEW.manual_baseline_version AND b.brand_id=NEW.brand_id AND b.context_key=NEW.manual_context
         AND b.configured=1 AND b.sealed=1)) THEN RAISE(ABORT,'HISTORY_IMMUTABLE') END;
 SELECT CASE WHEN NOT ((OLD.status='DRAFT' AND OLD.workflow_kind='MANUAL' AND NEW.status='OPEN') OR OLD.status='OPEN')
   THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
 SELECT CASE WHEN OLD.status='DRAFT' AND OLD.workflow_kind='MANUAL' AND NEW.status='OPEN' AND (NEW.manual_baseline_id IS NULL OR NOT EXISTS(
   SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.manual_baseline_id
     AND b.version=NEW.manual_baseline_version AND b.brand_id=NEW.brand_id AND b.context_key=NEW.manual_context
     AND b.configured=1 AND b.sealed=1)) THEN RAISE(ABORT,'BASELINE_REQUIRED') END;
 SELECT CASE WHEN NEW.version<>OLD.version+1 THEN RAISE(ABORT,'VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM compliance_pending_operations o WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id
   AND o.target_id=NEW.id AND o.expected_version=OLD.version AND o.role<>'technician'
   AND o.action=CASE WHEN OLD.status='DRAFT' AND NEW.status='OPEN' THEN 'ASSIGN'
     WHEN NEW.status='COMPLETED' THEN 'COMPLETE' WHEN NEW.status='CANCELLED' THEN 'CANCEL' ELSE 'ASSIGN' END)
 THEN RAISE(ABORT,'ACTION_DENIED') END;
 SELECT CASE WHEN NEW.status<>'OPEN' AND NEW.assignee_id IS NOT OLD.assignee_id THEN RAISE(ABORT,'JOB_STATE_CONFLICT') END;
 SELECT CASE WHEN NEW.status='OPEN' AND NEW.assignee_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
   WHERE m.user_id=NEW.assignee_id AND m.workspace_id=NEW.workspace_id AND m.membership_status='ACTIVE' AND
   (m.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles p WHERE p.workspace_id=m.workspace_id AND p.user_id=m.user_id AND p.active=1)
    OR (m.role IN ('owner_admin','super_admin') AND EXISTS(SELECT 1 FROM compliance_operations o WHERE o.id=NEW.operation_id
      AND o.target_id=NEW.id AND o.actor_id=NEW.assignee_id AND o.action='ASSIGN'))))
 THEN RAISE(ABORT,'ASSIGNEE_INELIGIBLE') END;
 SELECT CASE WHEN NEW.status='COMPLETED' AND (EXISTS(SELECT 1 FROM compliance_completion_blockers b WHERE b.workspace_id=NEW.workspace_id AND b.job_id=NEW.id)
   OR (NEW.workflow_kind='TYPED' AND NOT EXISTS(SELECT 1 FROM compliance_active_requirements q WHERE q.workspace_id=NEW.workspace_id AND q.job_id=NEW.id AND q.required=1)
     AND NOT EXISTS(SELECT 1 FROM job_type_compliance_policies p WHERE p.id=NEW.policy_id AND p.is_direct_to_invoice=1)))
 THEN RAISE(ABORT,'COMPLETION_BLOCKED') END;
END;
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
CREATE TRIGGER compliance_upload_immutable BEFORE UPDATE ON compliance_uploads
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_upload_no_replace BEFORE INSERT ON compliance_uploads
WHEN EXISTS(SELECT 1 FROM compliance_uploads WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_upload_stage_insert_guard BEFORE INSERT ON compliance_upload_stage_generations
WHEN NEW.state<>'ACTIVE' OR NEW.storage_key NOT LIKE 'stage/%' OR NOT EXISTS(
  SELECT 1 FROM compliance_uploads u WHERE u.id=NEW.upload_id AND u.workspace_id=NEW.workspace_id
    AND u.job_id=NEW.job_id AND u.occurrence_key=NEW.occurrence_key
    AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)
)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INVALID'); END;
CREATE TRIGGER compliance_upload_stage_retirement_requires_upload BEFORE UPDATE OF state ON compliance_upload_stage_generations
WHEN NEW.state='RETIRED' AND NOT EXISTS(
  SELECT 1 FROM compliance_uploads u WHERE u.id=OLD.upload_id AND u.workspace_id=OLD.workspace_id
    AND u.job_id=OLD.job_id AND u.occurrence_key=OLD.occurrence_key
)
BEGIN SELECT RAISE(ABORT,'EVIDENCE_INVALID'); END;
CREATE TRIGGER compliance_verified_upload_retained BEFORE DELETE ON compliance_uploads
WHEN EXISTS(SELECT 1 FROM compliance_evidence WHERE id=OLD.id)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_visit_assignee BEFORE INSERT ON compliance_visit_events
WHEN NEW.status='SCHEDULED' AND NOT EXISTS(
 SELECT 1 FROM compliance_jobs j JOIN workspace_memberships m
   ON m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id
 JOIN users u ON u.id=m.user_id
 WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status='OPEN'
 AND j.assignee_id=NEW.technician_id AND u.disabled=0 AND m.membership_status='ACTIVE'
 AND (m.role='technician' OR (m.role IN ('owner_admin','super_admin') AND j.assignee_id=NEW.actor_id))
)
BEGIN SELECT RAISE(ABORT,'VISIT_ASSIGNEE_MISMATCH'); END;
CREATE TRIGGER compliance_visit_events_no_delete BEFORE DELETE ON compliance_visit_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_visit_events_no_replace BEFORE INSERT ON compliance_visit_events
WHEN EXISTS(
 SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=NEW.workspace_id AND
 ((v.visit_id=NEW.visit_id AND v.version=NEW.version) OR (v.actor_id=NEW.actor_id AND v.operation_key=NEW.operation_key))
)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_visit_events_no_update BEFORE UPDATE ON compliance_visit_events
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
CREATE TRIGGER compliance_withdraw_guard BEFORE INSERT ON compliance_decisions BEGIN
 SELECT CASE WHEN NEW.kind<>'WITHDRAW' OR NOT EXISTS (
  SELECT 1 FROM compliance_requirements q JOIN compliance_pending_operations o ON o.id=NEW.operation_id
  WHERE q.workspace_id=NEW.workspace_id AND q.job_id=NEW.job_id AND q.occurrence_key=NEW.occurrence_key AND q.origin='ADDITIONAL'
   AND o.role IN ('owner_admin','super_admin')
   AND NOT EXISTS(SELECT 1 FROM compliance_signoffs s WHERE s.workspace_id=q.workspace_id AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key)
   AND EXISTS (SELECT 1 FROM compliance_withdraw_requests r JOIN compliance_audit a ON a.id=r.operation_id
    WHERE r.workspace_id=q.workspace_id AND r.job_id=q.job_id AND r.occurrence_key=q.occurrence_key AND a.actor_id=NEW.requested_by)
   AND ((o.actor_id<>NEW.requested_by AND NEW.later_review=0) OR
    (o.actor_id=NEW.requested_by AND o.role='owner_admin' AND NEW.later_review=1 AND
      (SELECT count(*) FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0 WHERE m.workspace_id=q.workspace_id AND m.role IN ('owner_admin','super_admin'))=1))
 ) THEN RAISE(ABORT,'EXCEPTION_DENIED') END;
END;
CREATE TRIGGER compliance_withdraw_open_finding BEFORE INSERT ON compliance_decisions
WHEN EXISTS(
 SELECT 1 FROM compliance_findings f WHERE f.workspace_id=NEW.workspace_id AND f.job_id=NEW.job_id
 AND f.occurrence_key=NEW.occurrence_key
 AND NOT EXISTS(SELECT 1 FROM compliance_resolutions r WHERE r.finding_id=f.id)
)
BEGIN SELECT RAISE(ABORT,'FINDING_RESOLUTION_REQUIRED'); END;
CREATE TRIGGER quotation_job_id_conversion_guard
BEFORE UPDATE OF job_id ON quotations
WHEN NEW.job_id IS NOT OLD.job_id AND (
  OLD.job_id IS NOT NULL OR NEW.job_id IS NULL OR OLD.acceptance_status<>'ACCEPTED'
  OR NOT EXISTS (
    SELECT 1 FROM quotation_job_intents i
    WHERE i.quote_id=OLD.id AND i.workspace_id=OLD.workspace_id
      AND i.customer_id=OLD.customer_id AND i.converted_job_id=NEW.job_id
  )
)
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_CONVERSION_INVALID'); END;
CREATE TRIGGER quotation_job_intent_conversion_guard
BEFORE UPDATE ON quotation_job_intents
WHEN NEW.quote_id IS NOT OLD.quote_id OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.job_type_id IS NOT OLD.job_type_id OR NEW.policy_id IS NOT OLD.policy_id
  OR NEW.customer_id IS NOT OLD.customer_id OR NEW.customer_name IS NOT OLD.customer_name
  OR NEW.job_title IS NOT OLD.job_title
  OR NEW.site_address IS NOT OLD.site_address OR NEW.created_by IS NOT OLD.created_by
  OR NEW.created_at IS NOT OLD.created_at OR OLD.converted_job_id IS NOT NULL
  OR NEW.converted_job_id IS NULL OR NEW.converted_by IS NULL OR NEW.converted_at IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM quotations q
    JOIN compliance_jobs j ON j.workspace_id=NEW.workspace_id
      AND j.id=NEW.converted_job_id AND j.job_type_id=NEW.job_type_id
      AND j.policy_id=NEW.policy_id AND j.title=NEW.job_title
      AND j.customer_name=NEW.customer_name AND j.site_address=NEW.site_address AND j.status='OPEN'
    JOIN compliance_operations o ON o.id=j.operation_id
      AND o.workspace_id=NEW.workspace_id AND o.actor_id=NEW.converted_by
      AND o.action='CREATE' AND o.target_id=j.id
    JOIN compliance_receipts r ON r.operation_id=o.id
    JOIN users u ON u.id=NEW.converted_by AND u.disabled=0
    JOIN workspace_memberships m ON m.workspace_id=NEW.workspace_id
      AND m.user_id=NEW.converted_by AND m.membership_status='ACTIVE'
      AND m.role IN ('owner_admin','office_staff','super_admin')
    WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id
      AND q.job_id IS NULL AND q.customer_id=NEW.customer_id
      AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL
  )
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_CONVERSION_INVALID'); END;
CREATE TRIGGER quotation_job_intent_insert_guard
BEFORE INSERT ON quotation_job_intents
WHEN NOT EXISTS (
  SELECT 1 FROM quotations q
  JOIN job_types jt ON jt.workspace_id=NEW.workspace_id AND jt.id=NEW.job_type_id
    AND jt.status='ACTIVE'
  JOIN job_type_compliance_policies p ON p.job_type_id=jt.id AND p.id=NEW.policy_id
    AND p.status='PUBLISHED' AND p.id=jt.current_policy_version_id
  JOIN customers c ON c.workspace_id=NEW.workspace_id AND c.id=NEW.customer_id
  JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id
    AND a.customer_id=c.id AND a.brand_id=jt.brand_id
  WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id AND q.job_id IS NULL
    AND q.customer_id=NEW.customer_id AND c.name=NEW.customer_name AND q.brand_id=jt.brand_id
    AND q.acceptance_status='DRAFT'
)
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_INTENT_INVALID'); END;
CREATE TRIGGER quotation_job_intent_no_delete
BEFORE DELETE ON quotation_job_intents
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_INTENT_IMMUTABLE'); END;
CREATE TRIGGER quotation_quote_first_send_guard
BEFORE UPDATE OF acceptance_status ON quotations
WHEN NEW.acceptance_status='SENT' AND NEW.job_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM quotation_job_intents i
    WHERE i.quote_id=NEW.id AND i.workspace_id=NEW.workspace_id
      AND i.customer_id=NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_INTENT_REQUIRED'); END;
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
CREATE TRIGGER synthetic_preview_no_delete
BEFORE DELETE ON synthetic_document_preview_receipts
BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE'); END;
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
CREATE VIEW accounting_job_billing_customer AS
 SELECT j.workspace_id,j.id AS job_id,coalesce(j.brand_id,t.brand_id) AS brand_id,
   CASE WHEN count(src.job_id)>0 AND count(src.job_id)=count(c.id) AND count(src.job_id)=count(a.customer_id)
     AND count(DISTINCT src.customer_id)=1
     AND max(CASE WHEN src.source_brand IS NOT NULL AND src.source_brand<>coalesce(j.brand_id,t.brand_id) THEN 1 ELSE 0 END)=0
     THEN min(src.customer_id) END AS customer_id,coalesce(max(src.version),0) AS version,
   CASE WHEN count(src.job_id)=0 THEN 'UNLINKED'
     WHEN count(src.job_id)=count(c.id) AND count(src.job_id)=count(a.customer_id)
       AND count(DISTINCT src.customer_id)=1
       AND max(CASE WHEN src.source_brand IS NOT NULL AND src.source_brand<>coalesce(j.brand_id,t.brand_id) THEN 1 ELSE 0 END)=0
       THEN 'LINKED' ELSE 'CONFLICT' END AS state
 FROM compliance_jobs j LEFT JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
 LEFT JOIN accounting_job_billing_sources src ON src.workspace_id=j.workspace_id AND src.job_id=j.id
 LEFT JOIN customers c ON c.workspace_id=j.workspace_id AND c.id=src.customer_id
 LEFT JOIN customer_brand_affiliations a ON a.workspace_id=j.workspace_id AND a.customer_id=c.id AND a.brand_id=coalesce(j.brand_id,t.brand_id)
 GROUP BY j.workspace_id,j.id,coalesce(j.brand_id,t.brand_id);
CREATE VIEW accounting_job_billing_sources AS
  SELECT workspace_id,job_id,customer_id,version,NULL AS source_brand FROM accounting_job_billing_events a
  WHERE NOT EXISTS(SELECT 1 FROM accounting_job_billing_events later
    WHERE later.workspace_id=a.workspace_id AND later.job_id=a.job_id AND later.version>a.version)
  UNION ALL
  SELECT workspace_id,converted_job_id,matched_customer_id,0,NULL FROM website_enquiries
    WHERE status='CONVERTED_TO_JOB' AND converted_job_id IS NOT NULL
  UNION ALL
  SELECT workspace_id,job_id,customer_id,0,brand_id FROM quotations
    WHERE acceptance_status='ACCEPTED' AND accepted_at IS NOT NULL AND job_id IS NOT NULL;
CREATE VIEW compliance_active_requirements AS
 SELECT q.* FROM compliance_requirements q
 WHERE NOT EXISTS (SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=q.workspace_id AND d.job_id=q.job_id AND d.occurrence_key=q.occurrence_key AND d.kind='WITHDRAW');
CREATE VIEW compliance_completion_blockers AS
 SELECT q.workspace_id,q.job_id,q.occurrence_key,'SIGNOFF_REQUIRED' AS code FROM compliance_active_requirements q
 WHERE q.required=1 AND NOT EXISTS(SELECT 1 FROM compliance_signoffs s WHERE s.workspace_id=q.workspace_id
   AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key AND s.answer_version=(
     SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=q.workspace_id AND a.job_id=q.job_id AND a.occurrence_key=q.occurrence_key))
 UNION ALL SELECT j.workspace_id,j.id,s.occurrence_key,'INSTANCE_REQUIRED'
 FROM compliance_jobs j JOIN compliance_policy_form_slots s ON s.policy_version_id=j.policy_id AND s.workspace_id=j.workspace_id
 WHERE s.required=1 AND NOT EXISTS(SELECT 1 FROM compliance_requirements q WHERE q.workspace_id=j.workspace_id AND q.job_id=j.id
   AND q.occurrence_key=s.occurrence_key AND q.revision_id=s.revision_id AND q.required=1 AND q.origin IN ('CATALOG','LEGACY'))
 UNION ALL SELECT f.workspace_id,f.job_id,f.occurrence_key,'UNRESOLVED_FINDING' FROM compliance_findings f
 WHERE NOT EXISTS(SELECT 1 FROM compliance_resolutions r WHERE r.finding_id=f.id)
 UNION ALL SELECT j.workspace_id,j.id,'manual-baseline','MANUAL_BASELINE_REQUIRED' FROM compliance_jobs j
 WHERE j.workflow_kind='MANUAL' AND (j.manual_baseline_id IS NULL OR NOT EXISTS(
   SELECT 1 FROM compliance_manual_requirement_baselines b WHERE b.workspace_id=j.workspace_id AND b.id=j.manual_baseline_id
     AND b.version=j.manual_baseline_version AND b.brand_id=j.brand_id AND b.context_key=j.manual_context AND b.configured=1 AND b.sealed=1))
 UNION ALL SELECT j.workspace_id,j.id,'manual-baseline:'||f.occurrence_key,'MANUAL_BASELINE_ITEM_REQUIRED'
 FROM compliance_jobs j JOIN compliance_manual_baseline_forms f ON f.workspace_id=j.workspace_id AND f.baseline_id=j.manual_baseline_id
 JOIN compliance_manual_requirement_baselines b ON b.workspace_id=f.workspace_id AND b.id=f.baseline_id
 WHERE j.workflow_kind='MANUAL' AND b.sealed=1 AND NOT EXISTS(
   SELECT 1 FROM compliance_requirements q WHERE q.workspace_id=j.workspace_id AND q.job_id=j.id
     AND q.occurrence_key='manual-baseline:'||f.occurrence_key AND q.revision_id=f.revision_id AND q.required=1 AND q.origin='CATALOG'
     AND NOT EXISTS(SELECT 1 FROM compliance_decisions d WHERE d.workspace_id=q.workspace_id AND d.job_id=q.job_id
       AND d.occurrence_key=q.occurrence_key AND d.kind='WITHDRAW')
     AND EXISTS(SELECT 1 FROM compliance_signoffs s WHERE s.workspace_id=q.workspace_id AND s.job_id=q.job_id
       AND s.occurrence_key=q.occurrence_key AND s.answer_version=(SELECT max(a.version) FROM compliance_answers a
         WHERE a.workspace_id=q.workspace_id AND a.job_id=q.job_id AND a.occurrence_key=q.occurrence_key)));
CREATE TRIGGER compliance_manual_job_event_guard BEFORE INSERT ON compliance_manual_job_events
WHEN NOT EXISTS(SELECT 1 FROM compliance_operations o JOIN compliance_jobs j
  ON j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.operation_id=o.id
  WHERE o.id=NEW.operation_id AND o.workspace_id=NEW.workspace_id AND o.actor_id=NEW.actor_id AND o.target_id=NEW.job_id
    AND o.expected_version=NEW.version-1 AND o.action='ASSIGN' AND j.workflow_kind='MANUAL'
    AND j.status='OPEN' AND j.version=NEW.version)
BEGIN SELECT RAISE(ABORT,'ACTION_DENIED'); END;
CREATE TRIGGER compliance_manual_job_event_no_replace BEFORE INSERT ON compliance_manual_job_events
WHEN EXISTS(SELECT 1 FROM compliance_manual_job_events e WHERE e.operation_id=NEW.operation_id)
BEGIN SELECT RAISE(ABORT,'HISTORY_IMMUTABLE'); END;
-- DRAFT-ONLY object inventory: 28-table FK descendant closure; 25 0042 job-dependent triggers retained via dependency recreation.
