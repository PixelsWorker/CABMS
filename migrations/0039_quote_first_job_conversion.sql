-- PROPOSAL ONLY — Migration 0039: quote-first quotation intent and one-time job conversion.
-- Review and checksum this file before copying it to migrations/0039_...sql.
-- Never apply this proposal to persistent D1 without a separate target-specific approval.
--
-- Existing job-first quotations remain linked to their existing job. A quote-first
-- quotation has job_id NULL and one immutable intent row. After customer acceptance,
-- an authorized CABMS operator creates the operational job and binds it exactly once.

PRAGMA defer_foreign_keys = ON;

-- Triggers on child tables also resolve quotations during schema validation;
-- drop and recreate those guards around the rebuild as part of this transaction.
DROP TRIGGER IF EXISTS quotations_no_mutate_snapshot_after_send;
DROP TRIGGER IF EXISTS quotation_items_no_insert_after_send;
DROP TRIGGER IF EXISTS quotation_items_no_update_after_send;
DROP TRIGGER IF EXISTS quotation_items_no_delete_after_send;
DROP TRIGGER IF EXISTS quotation_items_no_move_into_sent;
DROP TRIGGER IF EXISTS quotation_no_revert_to_draft;
DROP TRIGGER IF EXISTS accounting_quote_billing_guard;
DROP TRIGGER IF EXISTS quotation_dispatch_quote_scope;
DROP TRIGGER IF EXISTS quotation_reconciliation_scope;
DROP TRIGGER IF EXISTS accounting_job_billing_event_guard;
DROP TRIGGER IF EXISTS accounting_quote_billing_guard;
DROP TRIGGER IF EXISTS accounting_invoice_scope;
DROP VIEW IF EXISTS accounting_job_billing_customer;
DROP VIEW IF EXISTS accounting_job_billing_sources;

-- SQLite cannot drop NOT NULL from job_id in place. Stage the replacement parent
-- and its non-cascading dispatch dependents first; preserve self-links in the new
-- parent before clearing them from the old table so its drop is valid.
CREATE TABLE quotations_quote_first_0039 (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  job_id TEXT,
  customer_id TEXT,
  brand_id TEXT NOT NULL,
  external_myob_ref TEXT,
  title TEXT NOT NULL CHECK(length(trim(title)) > 0),
  subtotal_cents INTEGER NOT NULL CHECK(subtotal_cents >= 0),
  gst_cents INTEGER NOT NULL CHECK(gst_cents >= 0),
  total_cents INTEGER NOT NULL CHECK(total_cents >= 0),
  terms_template_id TEXT,
  terms_revision_id TEXT,
  terms_version TEXT,
  terms_content_snapshot TEXT,
  frozen_issuer_snapshot TEXT,
  acceptance_status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK(acceptance_status IN ('DRAFT', 'SENT', 'ACCEPTED', 'REFUSED', 'EXPIRED', 'REVOKED', 'SUPERSEDED')),
  acceptance_token_hash TEXT,
  issued_at TEXT,
  expires_at TEXT,
  accepted_at TEXT,
  accepted_by_name TEXT,
  refused_at TEXT,
  refusal_reason TEXT,
  revoked_at TEXT,
  revocation_reason TEXT,
  supersedes_quote_id TEXT REFERENCES quotations_quote_first_0039(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id),
  updated_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- DROP TABLE invokes ON DELETE CASCADE for the three quotation-owned child
-- tables. Preserve their complete rows so the rebuild cannot erase history.
CREATE TABLE cabms_0039_quote_line_items_backup AS SELECT * FROM quotation_line_items;
CREATE TABLE cabms_0039_quote_follow_ups_backup AS SELECT * FROM quotation_follow_ups;
CREATE TABLE cabms_0039_quote_events_backup AS SELECT * FROM quotation_events;

-- Dispatch and reconciliation tables use NO ACTION quotation references, so
-- stage them against the replacement parent before dropping the old tables.
CREATE TABLE quotation_dispatch_operations_quote_first_0039 (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  quote_id TEXT NOT NULL REFERENCES quotations_quote_first_0039(id),
  operation_id TEXT NOT NULL CHECK(length(operation_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK(action IN ('SEND','RESEND')),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  delivery_id TEXT REFERENCES email_deliveries(id),
  phase TEXT NOT NULL CHECK(phase IN ('CLAIMED','DISPATCHING','SENT','FAILED','UNCERTAIN')),
  transport TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, quote_id, operation_id)
);
INSERT INTO quotation_dispatch_operations_quote_first_0039
  SELECT workspace_id, quote_id, operation_id, action, payload_hash, actor_user_id,
         request_id, delivery_id, phase, transport, created_at, updated_at
  FROM quotation_dispatch_operations;

CREATE TABLE quotation_dispatch_reconciliations_quote_first_0039 (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  quote_id TEXT NOT NULL REFERENCES quotations_quote_first_0039(id),
  operation_id TEXT,
  historical_reference TEXT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('SENT','FAILED','UNRESOLVED')),
  evidence_reference TEXT NOT NULL CHECK(length(trim(evidence_reference)) > 0),
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK((operation_id IS NOT NULL) <> (historical_reference IS NOT NULL)),
  FOREIGN KEY(workspace_id,quote_id,operation_id)
    REFERENCES quotation_dispatch_operations_quote_first_0039(workspace_id,quote_id,operation_id)
);
INSERT INTO quotation_dispatch_reconciliations_quote_first_0039
  SELECT id, workspace_id, quote_id, operation_id, historical_reference,
         actor_user_id, outcome, evidence_reference, request_id, created_at
  FROM quotation_dispatch_reconciliations;

INSERT INTO quotations_quote_first_0039 (
  id, workspace_id, job_id, customer_id, brand_id, external_myob_ref, title,
  subtotal_cents, gst_cents, total_cents, terms_template_id, terms_revision_id,
  terms_version, terms_content_snapshot, frozen_issuer_snapshot, acceptance_status,
  acceptance_token_hash, issued_at, expires_at, accepted_at, accepted_by_name,
  refused_at, refusal_reason, revoked_at, revocation_reason, supersedes_quote_id,
  version, created_by, updated_by, created_at, updated_at
)
SELECT
  id, workspace_id, job_id, customer_id, brand_id, external_myob_ref, title,
  subtotal_cents, gst_cents, total_cents, terms_template_id, terms_revision_id,
  terms_version, terms_content_snapshot, frozen_issuer_snapshot, acceptance_status,
  acceptance_token_hash, issued_at, expires_at, accepted_at, accepted_by_name,
  refused_at, refusal_reason, revoked_at, revocation_reason, supersedes_quote_id,
  version, created_by, updated_by, created_at, updated_at
FROM quotations;

-- Keep the original self-referencing rows in the staged replacement while
-- clearing only the old parent's links so SQLite can drop that parent safely.
UPDATE quotations SET supersedes_quote_id = NULL WHERE supersedes_quote_id IS NOT NULL;
DROP TABLE quotation_dispatch_reconciliations;
DROP TABLE quotation_dispatch_operations;
DROP TABLE quotations;
ALTER TABLE quotations_quote_first_0039 RENAME TO quotations;
ALTER TABLE quotation_dispatch_operations_quote_first_0039 RENAME TO quotation_dispatch_operations;
ALTER TABLE quotation_dispatch_reconciliations_quote_first_0039 RENAME TO quotation_dispatch_reconciliations;

INSERT INTO quotation_line_items SELECT * FROM cabms_0039_quote_line_items_backup;
INSERT INTO quotation_follow_ups SELECT * FROM cabms_0039_quote_follow_ups_backup;
INSERT INTO quotation_events SELECT * FROM cabms_0039_quote_events_backup;
DROP TABLE cabms_0039_quote_line_items_backup;
DROP TABLE cabms_0039_quote_follow_ups_backup;
DROP TABLE cabms_0039_quote_events_backup;

-- Restore indexes that belonged to quotations (indexes on child tables remain).
CREATE INDEX idx_quotations_workspace_job ON quotations(workspace_id, job_id);
CREATE INDEX idx_quotations_workspace_status ON quotations(workspace_id, acceptance_status);
CREATE INDEX idx_quotations_token_hash ON quotations(acceptance_token_hash);
CREATE UNIQUE INDEX quotation_dispatch_one_unresolved
  ON quotation_dispatch_operations(workspace_id, quote_id)
  WHERE phase IN ('CLAIMED','DISPATCHING','UNCERTAIN');
CREATE UNIQUE INDEX quotation_dispatch_delivery_unique
  ON quotation_dispatch_operations(delivery_id) WHERE delivery_id IS NOT NULL;

-- Persist the minimum validated information needed to create a real job later.
-- A quote alone never creates an operational job or grants a provider write.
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
CREATE INDEX quotation_job_intents_workspace_pending
  ON quotation_job_intents(workspace_id, created_at) WHERE converted_job_id IS NULL;

-- Quote-first intent must be created for an unlinked draft with a same-workspace
-- active job type, its current published policy, and a customer affiliated to its brand.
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

-- Conversion data is immutable. The only permitted update records one successful
-- conversion to an existing same-workspace job with a completed CREATE receipt.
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

CREATE TRIGGER quotation_job_intent_no_delete
BEFORE DELETE ON quotation_job_intents
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_INTENT_IMMUTABLE'); END;

-- A quote may bind to a job exactly once, and only after accepted quote intent
-- conversion has been durably recorded for the same workspace and quote.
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

-- An unlinked quote cannot be sent unless its intent was created in the same
-- transaction as the quote draft; job-first quotes retain their existing path.
CREATE TRIGGER quotation_quote_first_send_guard
BEFORE UPDATE OF acceptance_status ON quotations
WHEN NEW.acceptance_status='SENT' AND NEW.job_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM quotation_job_intents i
    WHERE i.quote_id=NEW.id AND i.workspace_id=NEW.workspace_id
      AND i.customer_id=NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'QUOTATION_JOB_INTENT_REQUIRED'); END;

-- Restore quotation lifecycle guards removed by the table rebuild.
CREATE TRIGGER quotations_no_mutate_snapshot_after_send
BEFORE UPDATE ON quotations
WHEN OLD.acceptance_status != 'DRAFT'
 AND (NEW.title != OLD.title
   OR NEW.subtotal_cents != OLD.subtotal_cents
   OR NEW.gst_cents != OLD.gst_cents
   OR NEW.total_cents != OLD.total_cents
   OR COALESCE(NEW.terms_template_id, '') != COALESCE(OLD.terms_template_id, '')
   OR COALESCE(NEW.terms_revision_id, '') != COALESCE(OLD.terms_revision_id, '')
   OR COALESCE(NEW.terms_version, '') != COALESCE(OLD.terms_version, '')
   OR COALESCE(NEW.terms_content_snapshot, '') != COALESCE(OLD.terms_content_snapshot, '')
   OR COALESCE(NEW.frozen_issuer_snapshot, '') != COALESCE(OLD.frozen_issuer_snapshot, '')
   OR COALESCE(NEW.issued_at, '') != COALESCE(OLD.issued_at, ''))
BEGIN SELECT RAISE(ABORT,'Quotation commercial terms and snapshots are immutable after sending'); END;

CREATE TRIGGER quotation_items_no_insert_after_send
BEFORE INSERT ON quotation_line_items
WHEN EXISTS (SELECT 1 FROM quotations WHERE id=NEW.quote_id AND acceptance_status!='DRAFT')
BEGIN SELECT RAISE(ABORT,'Quotation line items are immutable after sending'); END;

CREATE TRIGGER quotation_items_no_update_after_send
BEFORE UPDATE ON quotation_line_items
WHEN EXISTS (SELECT 1 FROM quotations WHERE id=OLD.quote_id AND acceptance_status!='DRAFT')
BEGIN SELECT RAISE(ABORT,'Quotation line items are immutable after sending'); END;

CREATE TRIGGER quotation_items_no_delete_after_send
BEFORE DELETE ON quotation_line_items
WHEN EXISTS (SELECT 1 FROM quotations WHERE id=OLD.quote_id AND acceptance_status!='DRAFT')
BEGIN SELECT RAISE(ABORT,'Quotation line items are immutable after sending'); END;

CREATE TRIGGER quotation_no_revert_to_draft
BEFORE UPDATE OF acceptance_status ON quotations
WHEN OLD.acceptance_status<>'DRAFT' AND NEW.acceptance_status='DRAFT'
BEGIN SELECT RAISE(ABORT,'Quotation cannot return to DRAFT after sending'); END;

CREATE TRIGGER quotation_items_no_move_into_sent
BEFORE UPDATE OF quote_id ON quotation_line_items
WHEN EXISTS (SELECT 1 FROM quotations WHERE id=NEW.quote_id AND acceptance_status<>'DRAFT')
BEGIN SELECT RAISE(ABORT,'Quotation line items are immutable after sending'); END;

CREATE TRIGGER quotation_dispatch_no_replace BEFORE INSERT ON quotation_dispatch_operations
WHEN EXISTS (SELECT 1 FROM quotation_dispatch_operations o
  WHERE (o.workspace_id=NEW.workspace_id AND o.quote_id=NEW.quote_id AND o.operation_id=NEW.operation_id)
     OR (NEW.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND o.workspace_id=NEW.workspace_id AND o.quote_id=NEW.quote_id AND o.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN'))
     OR (NEW.delivery_id IS NOT NULL AND o.delivery_id=NEW.delivery_id))
BEGIN SELECT RAISE(ABORT, 'DISPATCH_OPERATION_EXISTS'); END;

CREATE TRIGGER quotation_dispatch_identity_immutable BEFORE UPDATE ON quotation_dispatch_operations
WHEN NEW.workspace_id<>OLD.workspace_id OR NEW.quote_id<>OLD.quote_id OR NEW.operation_id<>OLD.operation_id
 OR NEW.action<>OLD.action OR NEW.payload_hash<>OLD.payload_hash OR NEW.actor_user_id<>OLD.actor_user_id
 OR NEW.request_id<>OLD.request_id OR NEW.created_at<>OLD.created_at
BEGIN SELECT RAISE(ABORT, 'DISPATCH_IDENTITY_IMMUTABLE'); END;

CREATE TRIGGER quotation_dispatch_delivery_scope_insert BEFORE INSERT ON quotation_dispatch_operations
WHEN NEW.delivery_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=NEW.delivery_id AND d.workspace_id=NEW.workspace_id AND d.category='QUOTE' AND d.request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_DELIVERY_SCOPE_MISMATCH'); END;

CREATE TRIGGER quotation_dispatch_delivery_scope_update BEFORE UPDATE OF delivery_id ON quotation_dispatch_operations
WHEN NEW.delivery_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=NEW.delivery_id AND d.workspace_id=NEW.workspace_id AND d.category='QUOTE' AND d.request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_DELIVERY_SCOPE_MISMATCH'); END;

CREATE TRIGGER quotation_dispatch_quote_scope BEFORE INSERT ON quotation_dispatch_operations
WHEN NOT EXISTS (SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'QUOTATION_SCOPE_MISMATCH'); END;

CREATE TRIGGER quotation_reconciliation_scope BEFORE INSERT ON quotation_dispatch_reconciliations
WHEN NOT EXISTS (SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'QUOTATION_SCOPE_MISMATCH'); END;

CREATE TRIGGER quotation_reconciliation_no_replace BEFORE INSERT ON quotation_dispatch_reconciliations
WHEN EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_EXISTS'); END;

CREATE TRIGGER quotation_reconciliation_no_update BEFORE UPDATE ON quotation_dispatch_reconciliations
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_IMMUTABLE'); END;

CREATE TRIGGER quotation_reconciliation_no_delete BEFORE DELETE ON quotation_dispatch_reconciliations
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_IMMUTABLE'); END;

CREATE TRIGGER quotation_dispatch_no_delete BEFORE DELETE ON quotation_dispatch_operations
BEGIN SELECT RAISE(ABORT, 'DISPATCH_OPERATION_IMMUTABLE'); END;

CREATE TRIGGER quotation_dispatch_terminal_receipt_immutable BEFORE UPDATE ON quotation_dispatch_operations
WHEN OLD.phase IN ('SENT','FAILED') AND (NEW.phase IS NOT OLD.phase OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.transport IS NOT OLD.transport)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER quotation_dispatch_phase_guard BEFORE UPDATE OF phase ON quotation_dispatch_operations
WHEN NEW.phase <> OLD.phase AND NOT (
  (OLD.phase='CLAIMED' AND NEW.phase IN ('DISPATCHING','UNCERTAIN')) OR
  (OLD.phase='DISPATCHING' AND NEW.phase IN ('SENT','FAILED','UNCERTAIN')) OR
  (OLD.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND NEW.phase IN ('SENT','FAILED')
    AND (OLD.phase <> 'CLAIMED' OR NEW.phase <> 'SENT')
    AND EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations r
      WHERE r.workspace_id=OLD.workspace_id AND r.quote_id=OLD.quote_id
        AND r.operation_id=OLD.operation_id AND r.outcome=NEW.phase))
)
BEGIN SELECT RAISE(ABORT, 'INVALID_DISPATCH_PHASE'); END;

-- Restore accounting views in dependency order; accepted quote-to-job linking
-- continues to provide the existing workspace/brand/customer billing source.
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

CREATE VIEW accounting_job_billing_customer AS
  SELECT j.workspace_id,j.id AS job_id,t.brand_id,
    CASE WHEN count(src.job_id)>0 AND count(src.job_id)=count(c.id)
      AND count(src.job_id)=count(a.customer_id) AND count(DISTINCT src.customer_id)=1
      AND max(CASE WHEN src.source_brand IS NOT NULL AND src.source_brand<>t.brand_id THEN 1 ELSE 0 END)=0
      THEN min(src.customer_id) END AS customer_id,
    coalesce(max(src.version),0) AS version,
    CASE WHEN count(src.job_id)=0 THEN 'UNLINKED'
      WHEN count(src.job_id)=count(c.id) AND count(src.job_id)=count(a.customer_id)
        AND count(DISTINCT src.customer_id)=1
      AND max(CASE WHEN src.source_brand IS NOT NULL AND src.source_brand<>t.brand_id THEN 1 ELSE 0 END)=0 THEN 'LINKED' ELSE 'CONFLICT' END AS state
  FROM compliance_jobs j JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
  LEFT JOIN accounting_job_billing_sources src ON src.workspace_id=j.workspace_id AND src.job_id=j.id
  LEFT JOIN customers c ON c.workspace_id=j.workspace_id AND c.id=src.customer_id
  LEFT JOIN customer_brand_affiliations a ON a.workspace_id=j.workspace_id AND a.customer_id=c.id AND a.brand_id=t.brand_id
  GROUP BY j.workspace_id,j.id,t.brand_id;

CREATE TRIGGER accounting_job_billing_event_guard BEFORE INSERT ON accounting_job_billing_events
WHEN NEW.version<>coalesce((SELECT max(a.version) FROM accounting_job_billing_events a
  WHERE a.workspace_id=NEW.workspace_id AND a.job_id=NEW.job_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
   WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.actor_id
   AND (wm.role IN ('owner_admin','super_admin') OR (wm.role='office_staff' AND NEW.version=1)))
 OR NOT EXISTS(SELECT 1 FROM compliance_jobs j JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
   JOIN customer_brand_affiliations a ON a.workspace_id=j.workspace_id AND a.brand_id=t.brand_id AND a.customer_id=NEW.customer_id
   WHERE j.workspace_id=NEW.workspace_id AND j.id=NEW.job_id AND j.status<>'CANCELLED')
 OR EXISTS(SELECT 1 FROM accounting_invoices i WHERE i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id)
 OR EXISTS(SELECT 1 FROM accounting_job_billing_sources s WHERE s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id
   AND s.version=0 AND s.customer_id IS NOT NEW.customer_id)
 OR EXISTS(SELECT 1 FROM quotations q WHERE q.workspace_id=NEW.workspace_id AND q.job_id=NEW.job_id
   AND q.acceptance_status='SENT' AND q.customer_id IS NOT NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_LINK_CONFLICT'); END;

CREATE TRIGGER accounting_quote_billing_guard BEFORE UPDATE OF acceptance_status,customer_id ON quotations
WHEN NEW.acceptance_status IN ('SENT','ACCEPTED') AND EXISTS(
 SELECT 1 FROM accounting_job_billing_sources s WHERE s.workspace_id=NEW.workspace_id AND s.job_id=NEW.job_id
 AND s.customer_id IS NOT NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_LINK_CONFLICT'); END;

CREATE TRIGGER accounting_invoice_scope BEFORE INSERT ON accounting_invoices
WHEN NEW.status!='DRAFT' OR NEW.version!=1 OR NOT EXISTS (
 SELECT 1 FROM accounting_job_billing_customer b JOIN compliance_jobs j ON j.workspace_id=b.workspace_id AND j.id=b.job_id
 WHERE b.workspace_id=NEW.workspace_id AND b.job_id=NEW.job_id AND b.state='LINKED' AND b.customer_id=NEW.customer_id
 AND j.status='COMPLETED' AND j.policy_id=NEW.job_policy_id
 AND (NEW.quote_id IS NULL OR EXISTS(SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id
   AND q.job_id=NEW.job_id AND q.customer_id=NEW.customer_id AND q.brand_id=b.brand_id AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL)))
BEGIN SELECT RAISE(ABORT,'INVOICE_SOURCE_MISMATCH'); END;

