-- Workspace accounting policy is provisioned explicitly after issuer, tax codes,
-- account mapping, timezone, and payment terms are independently confirmed.
CREATE TABLE accounting_invoice_policy (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  company_guid TEXT NOT NULL CHECK(length(company_guid)=36),
  legal_issuer_id TEXT NOT NULL REFERENCES legal_issuers(id),
  legal_issuer_version INTEGER NOT NULL CHECK(legal_issuer_version>=1),
  issuer_abn TEXT NOT NULL CHECK(length(issuer_abn)=11 AND issuer_abn NOT GLOB '*[^0-9]*'),
  timezone TEXT NOT NULL CHECK(length(trim(timezone))>0),
  due_days INTEGER NOT NULL CHECK(due_days BETWEEN 0 AND 90),
  sales_account_uid TEXT NOT NULL CHECK(length(sales_account_uid)=36),
  gst_tax_code_uid TEXT NOT NULL CHECK(length(gst_tax_code_uid)=36),
  gst_free_tax_code_uid TEXT CHECK(gst_free_tax_code_uid IS NULL OR length(gst_free_tax_code_uid)=36),
  version INTEGER NOT NULL CHECK(version>=1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at TEXT NOT NULL
);
CREATE TRIGGER accounting_invoice_policy_issuer_insert BEFORE INSERT ON accounting_invoice_policy
WHEN NOT EXISTS (SELECT 1 FROM legal_issuers WHERE workspace_id=NEW.workspace_id
 AND id=NEW.legal_issuer_id AND version=NEW.legal_issuer_version AND replace(abn,' ','')=NEW.issuer_abn)
BEGIN SELECT RAISE(ABORT,'INVOICE_ISSUER_MISMATCH'); END;
CREATE TRIGGER accounting_invoice_policy_issuer_update BEFORE UPDATE ON accounting_invoice_policy
WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.version<>OLD.version+1 OR NOT EXISTS (
 SELECT 1 FROM legal_issuers WHERE workspace_id=NEW.workspace_id
 AND id=NEW.legal_issuer_id AND version=NEW.legal_issuer_version AND replace(abn,' ','')=NEW.issuer_abn)
BEGIN SELECT RAISE(ABORT,'INVOICE_ISSUER_OR_VERSION_MISMATCH'); END;

CREATE TABLE accounting_direct_prices (
  workspace_id TEXT NOT NULL REFERENCES accounting_invoice_policy(workspace_id),
  job_policy_id TEXT NOT NULL REFERENCES job_type_compliance_policies(id),
  description TEXT NOT NULL CHECK(length(trim(description)) BETWEEN 1 AND 500),
  unit_cents INTEGER NOT NULL CHECK(unit_cents BETWEEN 1 AND 10000000000000),
  tax_treatment TEXT NOT NULL CHECK(tax_treatment IN ('GST','GST_FREE')),
  version INTEGER NOT NULL CHECK(version>0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,job_policy_id)
);
CREATE TRIGGER accounting_direct_prices_scope BEFORE INSERT ON accounting_direct_prices
WHEN NOT EXISTS (SELECT 1 FROM job_type_compliance_policies p JOIN job_types t ON t.id=p.job_type_id
 WHERE p.id=NEW.job_policy_id AND t.workspace_id=NEW.workspace_id AND p.status='PUBLISHED' AND p.is_direct_to_invoice=1)
BEGIN SELECT RAISE(ABORT,'INVOICE_DIRECT_POLICY_MISMATCH'); END;
CREATE TRIGGER accounting_direct_prices_version BEFORE UPDATE ON accounting_direct_prices
WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.version<>OLD.version+1
BEGIN SELECT RAISE(ABORT,'INVOICE_DIRECT_VERSION_MISMATCH'); END;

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
  updated_by TEXT NOT NULL REFERENCES users(id),
  UNIQUE(workspace_id,job_id),
  UNIQUE(workspace_id,id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  CHECK ((quote_id IS NULL) = (direct_price_version IS NOT NULL)),
  CHECK ((status='ISSUED') = (provider_receipt_json IS NOT NULL)),
  CHECK ((status='DRAFT') = (claimed_at IS NULL))
);
CREATE UNIQUE INDEX accounting_provider_invoice_uid ON accounting_invoices(
 provider_mode,lower(company_guid),lower(json_extract(provider_receipt_json,'$.uid'))
) WHERE provider_receipt_json IS NOT NULL;
-- ACC-01. Append-only explicit billing identity. Enquiries and accepted quotes remain source evidence.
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
CREATE TRIGGER accounting_job_billing_event_no_update BEFORE UPDATE ON accounting_job_billing_events
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_job_billing_event_no_delete BEFORE DELETE ON accounting_job_billing_events
BEGIN SELECT RAISE(ABORT,'JOB_BILLING_HISTORY_IMMUTABLE'); END;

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
CREATE TRIGGER accounting_invoice_update BEFORE UPDATE ON accounting_invoices
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_id IS NOT OLD.job_id
 OR NEW.customer_id IS NOT OLD.customer_id OR NEW.quote_id IS NOT OLD.quote_id OR NEW.provider_mode IS NOT OLD.provider_mode
 OR NEW.company_guid IS NOT OLD.company_guid OR NEW.customer_uid IS NOT OLD.customer_uid OR NEW.reference IS NOT OLD.reference
 OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.configuration_version IS NOT OLD.configuration_version
 OR NEW.direct_price_version IS NOT OLD.direct_price_version OR NEW.snapshot_json IS NOT OLD.snapshot_json
 OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR (OLD.claimed_at IS NOT NULL AND NEW.claimed_at IS NOT OLD.claimed_at)
 OR NOT ((OLD.status='DRAFT' AND NEW.status='SUBMITTING')
    OR (OLD.status='SUBMITTING' AND NEW.status IN ('ISSUED','UNCERTAIN','REJECTED'))
    OR (OLD.status='UNCERTAIN' AND NEW.status IN ('UNCERTAIN','ISSUED'))
    OR (OLD.status='ISSUED' AND NEW.status='ISSUED'
      AND json_extract(NEW.provider_receipt_json,'$.uid')=json_extract(OLD.provider_receipt_json,'$.uid')))
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;
CREATE TRIGGER accounting_invoice_no_delete BEFORE DELETE ON accounting_invoices
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;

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
CREATE TRIGGER accounting_invoice_draft_event AFTER INSERT ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_transition_event AFTER UPDATE ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_no_event_update BEFORE UPDATE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_no_event_delete BEFORE DELETE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;


-- An invoice's logical identity survives corrections and a provider rejection.
ALTER TABLE accounting_invoices ADD COLUMN financial_revision INTEGER NOT NULL DEFAULT 1 CHECK(financial_revision>=1);
ALTER TABLE accounting_invoices ADD COLUMN submission_proof TEXT CHECK(submission_proof IS NULL OR submission_proof IN (
  'LOCAL_NO_REQUEST','MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND'));
ALTER TABLE accounting_invoices ADD COLUMN recovery_reason TEXT CHECK(recovery_reason IS NULL OR length(trim(recovery_reason)) BETWEEN 1 AND 500);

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

DROP TRIGGER accounting_invoice_update;
CREATE TRIGGER accounting_invoice_update BEFORE UPDATE ON accounting_invoices
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_id IS NOT OLD.job_id
 OR NEW.customer_id IS NOT OLD.customer_id OR NEW.quote_id IS NOT OLD.quote_id OR NEW.provider_mode IS NOT OLD.provider_mode
 OR NEW.company_guid IS NOT OLD.company_guid OR NEW.customer_uid IS NOT OLD.customer_uid OR NEW.reference IS NOT OLD.reference
 OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR json_extract(NEW.snapshot_json,'$.brand') IS NOT json_extract(OLD.snapshot_json,'$.brand')
 OR (NOT (OLD.status='REJECTED' AND NEW.status='DRAFT') AND (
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
    OR (OLD.status='SUBMITTING' AND NEW.status IN ('ISSUED','UNCERTAIN')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='UNCERTAIN' AND NEW.status IN ('UNCERTAIN','ISSUED')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='ISSUED' AND NEW.status='ISSUED'
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL
      AND json_extract(NEW.provider_receipt_json,'$.uid') IS json_extract(OLD.provider_receipt_json,'$.uid')))
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;

CREATE TRIGGER accounting_invoice_initial_revision BEFORE INSERT ON accounting_invoices
WHEN NEW.financial_revision<>1 OR NEW.recovery_reason IS NOT NULL OR NEW.submission_proof IS NOT NULL
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;

CREATE TRIGGER accounting_invoice_snapshot_initial AFTER INSERT ON accounting_invoices
BEGIN
 INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,
   NEW.configuration_version,NEW.direct_price_version,NULL,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_snapshot_corrected AFTER UPDATE ON accounting_invoices
WHEN NEW.financial_revision<>OLD.financial_revision
BEGIN
 INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,
   NEW.configuration_version,NEW.direct_price_version,NEW.recovery_reason,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER accounting_invoice_attempt_start AFTER UPDATE ON accounting_invoices
WHEN OLD.status='DRAFT' AND NEW.status='SUBMITTING'
BEGIN
 INSERT INTO accounting_invoice_attempts VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.financial_revision,NEW.updated_by,NEW.claimed_at);
END;
CREATE TRIGGER accounting_invoice_attempt_settle AFTER UPDATE ON accounting_invoices
WHEN OLD.status='SUBMITTING'
BEGIN
 INSERT INTO accounting_invoice_attempt_outcomes VALUES(NEW.workspace_id,NEW.id,OLD.version,
   CASE NEW.status WHEN 'DRAFT' THEN 'NOT_DISPATCHED' ELSE NEW.status END,NEW.submission_proof,NEW.issue_code,NEW.updated_by,NEW.updated_at);
END;

CREATE TRIGGER accounting_revision_no_update BEFORE UPDATE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_replace BEFORE INSERT ON accounting_invoice_revisions
WHEN EXISTS(SELECT 1 FROM accounting_invoice_revisions
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND revision=NEW.revision)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_delete BEFORE DELETE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_update BEFORE UPDATE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_replace BEFORE INSERT ON accounting_invoice_attempts
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempts
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_delete BEFORE DELETE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_update BEFORE UPDATE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_replace BEFORE INSERT ON accounting_invoice_attempt_outcomes
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempt_outcomes
 WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_delete BEFORE DELETE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
