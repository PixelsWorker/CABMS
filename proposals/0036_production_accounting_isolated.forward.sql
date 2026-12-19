-- PROPOSAL ONLY. Not in migrations/ and not registered by backend/db/migrate.ts.
-- Draft forward migration from the verified repository schema through 0032.
-- Apply only after target D1 identity/schema verification and exact-file approval.

-- One verified production company identity/connection serves the three
-- explicitly authorized workspaces. Workspace-specific policy remains in the
-- existing accounting_invoice_policy table.
CREATE TABLE accounting_production_company (
  singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),
  company_guid TEXT NOT NULL UNIQUE CHECK(length(company_guid)=36),
  expected_company_name TEXT NOT NULL CHECK(length(trim(expected_company_name)) BETWEEN 1 AND 100),
  legal_issuer_name TEXT NOT NULL CHECK(length(trim(legal_issuer_name)) BETWEEN 1 AND 100),
  issuer_abn TEXT NOT NULL CHECK(length(issuer_abn)=11 AND issuer_abn NOT GLOB '*[^0-9]*'),
  identity_verified_by TEXT NOT NULL REFERENCES users(id),
  identity_verified_at TEXT NOT NULL
);
CREATE TRIGGER accounting_production_company_owner BEFORE INSERT ON accounting_production_company
WHEN NOT EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.user_id=NEW.identity_verified_by AND wm.role IN ('owner_admin','super_admin')
 AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
   AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL)
 AND (wm.role<>'super_admin' OR (EXISTS(SELECT 1 FROM g01_bootstrap_completion bc WHERE bc.singleton=1)
   AND EXISTS(SELECT 1 FROM g01_protected_super_admin p WHERE p.singleton=1 AND p.user_id=wm.user_id
     AND p.provider_id=im.provider_id AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))))
 )
BEGIN SELECT RAISE(ABORT,'PRODUCTION_IDENTITY_OWNER_REQUIRED'); END;
CREATE TRIGGER accounting_production_company_immutable BEFORE UPDATE ON accounting_production_company
BEGIN SELECT RAISE(ABORT,'PRODUCTION_IDENTITY_REVERIFICATION_REQUIRED'); END;
CREATE TRIGGER accounting_production_company_no_delete BEFORE DELETE ON accounting_production_company
BEGIN SELECT RAISE(ABORT,'PRODUCTION_IDENTITY_IMMUTABLE'); END;

CREATE TABLE accounting_production_workspaces (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  company_singleton_id INTEGER NOT NULL DEFAULT 1 CHECK(company_singleton_id=1)
    REFERENCES accounting_production_company(singleton_id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  authorized_by TEXT NOT NULL REFERENCES users(id),
  authorized_at TEXT NOT NULL
);
-- Activation/readiness code must fail closed until exactly three distinct
-- workspace rows are enabled and all point to singleton company id 1.
CREATE TRIGGER accounting_production_workspace_limit BEFORE INSERT ON accounting_production_workspaces
WHEN (SELECT count(*) FROM accounting_production_workspaces)>=3
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WORKSPACE_LIMIT'); END;
CREATE TRIGGER accounting_production_workspace_owner BEFORE INSERT ON accounting_production_workspaces
WHEN NOT EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.authorized_by
   AND wm.role IN ('owner_admin','super_admin')
   AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
     AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL)
   AND (wm.role<>'super_admin' OR (EXISTS(SELECT 1 FROM g01_bootstrap_completion bc WHERE bc.singleton=1)
     AND EXISTS(SELECT 1 FROM g01_protected_super_admin p WHERE p.singleton=1 AND p.user_id=wm.user_id
       AND p.provider_id=im.provider_id AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))))
 )
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WORKSPACE_OWNER_REQUIRED'); END;
CREATE TRIGGER accounting_production_workspace_identity BEFORE UPDATE ON accounting_production_workspaces
WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.company_singleton_id IS NOT OLD.company_singleton_id
 OR NEW.authorized_by IS NOT OLD.authorized_by OR NEW.authorized_at IS NOT OLD.authorized_at
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WORKSPACE_AUTH_IMMUTABLE'); END;
CREATE TRIGGER accounting_production_workspace_no_delete BEFORE DELETE ON accounting_production_workspaces
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WORKSPACE_AUTH_IMMUTABLE'); END;

CREATE TABLE myob_production_oauth_sessions (
  id TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL UNIQUE CHECK(length(state_hash)=64),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PENDING','COMPLETED','EXPIRED','FAILED')),
  completed_at TEXT
);
CREATE UNIQUE INDEX myob_production_one_pending_oauth ON myob_production_oauth_sessions(status)
 WHERE status='PENDING';
CREATE TRIGGER myob_production_oauth_no_delete BEFORE DELETE ON myob_production_oauth_sessions
BEGIN SELECT RAISE(ABORT,'PRODUCTION_OAUTH_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER myob_production_oauth_transition BEFORE UPDATE ON myob_production_oauth_sessions
WHEN NEW.id IS NOT OLD.id OR NEW.state_hash IS NOT OLD.state_hash OR NEW.created_by IS NOT OLD.created_by
 OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
 OR NOT (OLD.status='PENDING' AND NEW.status IN ('COMPLETED','EXPIRED','FAILED'))
BEGIN SELECT RAISE(ABORT,'PRODUCTION_OAUTH_TRANSITION_INVALID'); END;

CREATE TABLE myob_production_connection (
  singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),
  company_singleton_id INTEGER NOT NULL DEFAULT 1 CHECK(company_singleton_id=1)
    REFERENCES accounting_production_company(singleton_id),
  encrypted_tokens TEXT CHECK(encrypted_tokens IS NULL OR length(encrypted_tokens)>32),
  token_expires_at TEXT NOT NULL,
  token_revision INTEGER NOT NULL CHECK(token_revision>=1),
  scope_fingerprint TEXT NOT NULL CHECK(length(scope_fingerprint)=64),
  connection_status TEXT NOT NULL CHECK(connection_status IN ('CONNECTED','REFRESHING','REAUTH_REQUIRED')),
  refresh_claim_id TEXT,
  refresh_claim_expires_at TEXT,
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL,
  CHECK ((refresh_claim_id IS NULL)=(refresh_claim_expires_at IS NULL)),
  CHECK ((connection_status='REAUTH_REQUIRED')=(encrypted_tokens IS NULL))
);
CREATE TRIGGER myob_production_connection_identity BEFORE UPDATE ON myob_production_connection
WHEN NEW.singleton_id IS NOT OLD.singleton_id OR NEW.company_singleton_id IS NOT OLD.company_singleton_id
 OR NEW.token_revision<OLD.token_revision OR NEW.updated_at<OLD.updated_at
BEGIN SELECT RAISE(ABORT,'PRODUCTION_CONNECTION_REVISION_INVALID'); END;
CREATE TRIGGER myob_production_connection_no_delete BEFORE DELETE ON myob_production_connection
BEGIN SELECT RAISE(ABORT,'PRODUCTION_CONNECTION_DELETE_FORBIDDEN'); END;

CREATE TABLE accounting_production_write_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES accounting_production_workspaces(workspace_id),
  company_singleton_id INTEGER NOT NULL DEFAULT 1 CHECK(company_singleton_id=1)
    REFERENCES accounting_production_company(singleton_id),
  invoice_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  configuration_version INTEGER NOT NULL CHECK(configuration_version>=1),
  financial_revision INTEGER NOT NULL CHECK(financial_revision>=1),
  operation TEXT NOT NULL CHECK(operation='issue_invoice'),
  authorized_by TEXT NOT NULL REFERENCES users(id),
  authorized_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_invoice_id TEXT REFERENCES accounting_invoices(id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  FOREIGN KEY(workspace_id,invoice_id) REFERENCES accounting_invoices(workspace_id,id),
  FOREIGN KEY(workspace_id) REFERENCES accounting_invoice_policy(workspace_id),
  CHECK ((consumed_at IS NULL)=(consumed_invoice_id IS NULL))
);
CREATE INDEX accounting_production_write_grant_lookup ON accounting_production_write_grants(
  workspace_id,invoice_id,job_id,configuration_version,financial_revision,operation,expires_at
);
CREATE TRIGGER accounting_production_write_grant_authority BEFORE INSERT ON accounting_production_write_grants
WHEN NOT EXISTS (
  SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  JOIN accounting_production_workspaces pw ON pw.workspace_id=wm.workspace_id AND pw.enabled=1
  JOIN accounting_production_company c ON c.singleton_id=1
  JOIN accounting_invoice_policy p ON p.workspace_id=wm.workspace_id AND p.enabled=1
   AND p.version=NEW.configuration_version AND lower(p.company_guid)=lower(c.company_guid)
   AND p.legal_issuer_version=(SELECT version FROM legal_issuers WHERE id=p.legal_issuer_id AND workspace_id=p.workspace_id)
  JOIN legal_issuers l ON l.id=p.legal_issuer_id AND l.workspace_id=p.workspace_id
   AND l.version=p.legal_issuer_version AND replace(l.abn,' ','')=p.issuer_abn
  JOIN accounting_invoices i ON i.id=NEW.invoice_id AND i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id
   AND i.provider_mode='production' AND i.status='DRAFT' AND i.company_guid=c.company_guid
   AND i.configuration_version=NEW.configuration_version AND i.financial_revision=NEW.financial_revision
  WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.authorized_by
    AND wm.role IN ('owner_admin','super_admin')
    AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
      AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL)
    AND (wm.role<>'super_admin' OR (EXISTS(SELECT 1 FROM g01_bootstrap_completion bc WHERE bc.singleton=1)
      AND EXISTS(SELECT 1 FROM g01_protected_super_admin p WHERE p.singleton=1 AND p.user_id=wm.user_id
        AND p.provider_id=im.provider_id AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))))
) OR NEW.expires_at<=NEW.authorized_at
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_NOT_AUTHORIZED'); END;
CREATE TRIGGER accounting_production_write_grant_consume BEFORE UPDATE ON accounting_production_write_grants
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id
 OR NEW.company_singleton_id IS NOT OLD.company_singleton_id OR NEW.invoice_id IS NOT OLD.invoice_id
 OR NEW.job_id IS NOT OLD.job_id OR NEW.configuration_version IS NOT OLD.configuration_version
 OR NEW.financial_revision IS NOT OLD.financial_revision OR NEW.operation IS NOT OLD.operation
 OR NEW.authorized_by IS NOT OLD.authorized_by OR NEW.authorized_at IS NOT OLD.authorized_at
 OR NEW.expires_at IS NOT OLD.expires_at OR OLD.consumed_at IS NOT NULL
 OR NEW.consumed_at IS NULL OR NEW.consumed_invoice_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM accounting_invoices i WHERE i.id=NEW.consumed_invoice_id
   AND i.id=NEW.invoice_id AND i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id AND i.provider_mode='production'
   AND i.financial_revision=NEW.financial_revision
   AND i.production_write_grant_id=NEW.id AND i.status='SUBMITTING' AND i.claimed_at=NEW.consumed_at
   AND NEW.consumed_at>=NEW.authorized_at AND NEW.consumed_at<NEW.expires_at)
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_IMMUTABLE'); END;
CREATE TRIGGER accounting_production_write_grant_no_delete BEFORE DELETE ON accounting_production_write_grants
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_IMMUTABLE'); END;

-- Each workspace keeps its own issuer/account/tax policy row, but all must
-- point at the single shared company GUID identity.
CREATE TRIGGER accounting_production_policy_insert BEFORE INSERT ON accounting_invoice_policy
WHEN EXISTS(SELECT 1 FROM accounting_production_company)
 AND (NOT EXISTS(SELECT 1 FROM accounting_production_workspaces w
   WHERE w.workspace_id=NEW.workspace_id AND w.enabled=1)
   OR lower(NEW.company_guid)<>(SELECT lower(company_guid) FROM accounting_production_company WHERE singleton_id=1))
BEGIN SELECT RAISE(ABORT,'PRODUCTION_POLICY_COMPANY_MISMATCH'); END;
CREATE TRIGGER accounting_production_policy_update BEFORE UPDATE ON accounting_invoice_policy
WHEN EXISTS(SELECT 1 FROM accounting_production_company)
 AND (NOT EXISTS(SELECT 1 FROM accounting_production_workspaces w
   WHERE w.workspace_id=NEW.workspace_id AND w.enabled=1)
   OR lower(NEW.company_guid)<>(SELECT lower(company_guid) FROM accounting_production_company WHERE singleton_id=1))
BEGIN SELECT RAISE(ABORT,'PRODUCTION_POLICY_COMPANY_MISMATCH'); END;

-- SQLite cannot change a CHECK constraint in place. Rebuild the parent while
-- retaining its name. Back up and recreate dependent history tables so their
-- composite foreign keys are bound to the rebuilt parent without disabling FK
-- enforcement or relying on deferred checks.
CREATE TABLE accounting_invoice_events_backup AS SELECT * FROM accounting_invoice_events;
CREATE TABLE accounting_invoice_revisions_backup AS SELECT * FROM accounting_invoice_revisions;
CREATE TABLE accounting_invoice_attempts_backup AS SELECT * FROM accounting_invoice_attempts;
CREATE TABLE accounting_invoice_attempt_outcomes_backup AS SELECT * FROM accounting_invoice_attempt_outcomes;
DROP TRIGGER accounting_invoice_no_event_update;
DROP TRIGGER accounting_invoice_no_event_delete;
DROP TRIGGER accounting_revision_no_update;
DROP TRIGGER accounting_revision_no_replace;
DROP TRIGGER accounting_revision_no_delete;
DROP TRIGGER accounting_attempt_no_update;
DROP TRIGGER accounting_attempt_no_replace;
DROP TRIGGER accounting_attempt_no_delete;
DROP TRIGGER accounting_attempt_outcome_no_update;
DROP TRIGGER accounting_attempt_outcome_no_replace;
DROP TRIGGER accounting_attempt_outcome_no_delete;
DROP TRIGGER accounting_job_billing_event_guard;
DROP TRIGGER accounting_production_write_grant_authority;
DROP TRIGGER accounting_production_write_grant_consume;
DROP TABLE accounting_invoice_attempt_outcomes;
DROP TABLE accounting_invoice_attempts;
DROP TABLE accounting_invoice_revisions;
DROP TABLE accounting_invoice_events;
CREATE TABLE accounting_invoices_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  job_id TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  company_guid TEXT NOT NULL CHECK(length(company_guid)=36),
  customer_uid TEXT NOT NULL CHECK(length(customer_uid)=36),
  provider_mode TEXT NOT NULL CHECK(provider_mode IN ('synthetic','sandbox','production')),
  production_write_grant_id TEXT REFERENCES accounting_production_write_grants(id),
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
  financial_revision INTEGER NOT NULL DEFAULT 1 CHECK(financial_revision>=1),
  submission_proof TEXT CHECK(submission_proof IS NULL OR submission_proof IN (
    'LOCAL_NO_REQUEST','MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND')),
  recovery_reason TEXT CHECK(recovery_reason IS NULL OR length(trim(recovery_reason)) BETWEEN 1 AND 500),
  UNIQUE(workspace_id,job_id),
  UNIQUE(workspace_id,id),
  FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  CHECK ((quote_id IS NULL) = (direct_price_version IS NOT NULL)),
  CHECK ((status='ISSUED') = (provider_receipt_json IS NOT NULL)),
  CHECK ((status='DRAFT') = (claimed_at IS NULL)),
  CHECK (provider_mode='production' OR production_write_grant_id IS NULL)
);
INSERT INTO accounting_invoices_new(id,workspace_id,job_id,customer_id,company_guid,customer_uid,provider_mode,
  quote_id,job_policy_id,configuration_version,direct_price_version,reference,snapshot_json,status,version,
  provider_receipt_json,issue_code,claimed_at,created_at,updated_at,updated_by,financial_revision,submission_proof,recovery_reason)
SELECT id,workspace_id,job_id,customer_id,company_guid,customer_uid,provider_mode,quote_id,job_policy_id,
  configuration_version,direct_price_version,reference,snapshot_json,status,version,provider_receipt_json,
  issue_code,claimed_at,created_at,updated_at,updated_by,financial_revision,submission_proof,recovery_reason
FROM accounting_invoices;
DROP TABLE accounting_invoices;
ALTER TABLE accounting_invoices_new RENAME TO accounting_invoices;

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
INSERT INTO accounting_invoice_events SELECT * FROM accounting_invoice_events_backup;
INSERT INTO accounting_invoice_revisions SELECT * FROM accounting_invoice_revisions_backup;
INSERT INTO accounting_invoice_attempts SELECT * FROM accounting_invoice_attempts_backup;
INSERT INTO accounting_invoice_attempt_outcomes SELECT * FROM accounting_invoice_attempt_outcomes_backup;
DROP TABLE accounting_invoice_attempt_outcomes_backup;
DROP TABLE accounting_invoice_attempts_backup;
DROP TABLE accounting_invoice_revisions_backup;
DROP TABLE accounting_invoice_events_backup;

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
CREATE TRIGGER accounting_production_write_grant_authority BEFORE INSERT ON accounting_production_write_grants
WHEN NOT EXISTS (
  SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  JOIN accounting_production_workspaces pw ON pw.workspace_id=wm.workspace_id AND pw.enabled=1
  JOIN accounting_production_company c ON c.singleton_id=1
  JOIN accounting_invoice_policy p ON p.workspace_id=wm.workspace_id AND p.enabled=1
    AND p.version=NEW.configuration_version AND lower(p.company_guid)=lower(c.company_guid)
  JOIN legal_issuers l ON l.id=p.legal_issuer_id AND l.workspace_id=p.workspace_id
    AND l.version=p.legal_issuer_version AND replace(l.abn,' ','')=p.issuer_abn
  JOIN accounting_invoices i ON i.id=NEW.invoice_id AND i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id
    AND i.provider_mode='production' AND i.status='DRAFT' AND i.company_guid=c.company_guid
    AND i.configuration_version=NEW.configuration_version AND i.financial_revision=NEW.financial_revision
  WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.authorized_by
    AND wm.role IN ('owner_admin','super_admin')
    AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
      AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL)
    AND (wm.role<>'super_admin' OR (EXISTS(SELECT 1 FROM g01_bootstrap_completion bc WHERE bc.singleton=1)
      AND EXISTS(SELECT 1 FROM g01_protected_super_admin sa WHERE sa.singleton=1 AND sa.user_id=wm.user_id
        AND sa.provider_id=im.provider_id AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))))
) OR NEW.expires_at<=NEW.authorized_at
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_NOT_AUTHORIZED'); END;
CREATE TRIGGER accounting_production_write_grant_consume BEFORE UPDATE ON accounting_production_write_grants
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id
 OR NEW.company_singleton_id IS NOT OLD.company_singleton_id OR NEW.invoice_id IS NOT OLD.invoice_id
 OR NEW.job_id IS NOT OLD.job_id OR NEW.configuration_version IS NOT OLD.configuration_version
 OR NEW.financial_revision IS NOT OLD.financial_revision OR NEW.operation IS NOT OLD.operation
 OR NEW.authorized_by IS NOT OLD.authorized_by OR NEW.authorized_at IS NOT OLD.authorized_at
 OR NEW.expires_at IS NOT OLD.expires_at OR OLD.consumed_at IS NOT NULL
 OR NEW.consumed_at IS NULL OR NEW.consumed_invoice_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM accounting_invoices i WHERE i.id=NEW.consumed_invoice_id
   AND i.id=NEW.invoice_id AND i.workspace_id=NEW.workspace_id AND i.job_id=NEW.job_id AND i.provider_mode='production'
   AND i.financial_revision=NEW.financial_revision
   AND i.production_write_grant_id=NEW.id AND i.status='SUBMITTING' AND i.claimed_at=NEW.consumed_at
   AND NEW.consumed_at>=NEW.authorized_at AND NEW.consumed_at<NEW.expires_at)
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_IMMUTABLE'); END;

CREATE UNIQUE INDEX accounting_provider_invoice_uid ON accounting_invoices(
 provider_mode,lower(company_guid),lower(json_extract(provider_receipt_json,'$.uid'))
) WHERE provider_receipt_json IS NOT NULL;

-- Production drafts must match both the single shared company identity and the
-- workspace-specific accounting policy. The workspace's normal membership,
-- accepted-quote, and completed-job guards remain in force.
CREATE TRIGGER accounting_invoice_scope BEFORE INSERT ON accounting_invoices
WHEN NEW.status!='DRAFT' OR NEW.version!=1 OR NOT EXISTS (
 SELECT 1 FROM accounting_job_billing_customer b JOIN compliance_jobs j ON j.workspace_id=b.workspace_id AND j.id=b.job_id
 WHERE b.workspace_id=NEW.workspace_id AND b.job_id=NEW.job_id AND b.state='LINKED' AND b.customer_id=NEW.customer_id
 AND j.status='COMPLETED' AND j.policy_id=NEW.job_policy_id
 AND (NEW.quote_id IS NULL OR EXISTS(SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id
   AND q.job_id=NEW.job_id AND q.customer_id=NEW.customer_id AND q.brand_id=b.brand_id AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL)))
 OR (NEW.provider_mode='production' AND NOT EXISTS(
   SELECT 1 FROM accounting_production_company c
   JOIN accounting_production_workspaces w ON w.company_singleton_id=c.singleton_id AND w.enabled=1
   JOIN accounting_invoice_policy p ON p.workspace_id=w.workspace_id AND p.enabled=1
     AND lower(p.company_guid)=lower(c.company_guid)
   WHERE w.workspace_id=NEW.workspace_id AND c.singleton_id=1
     AND lower(NEW.company_guid)=lower(c.company_guid) AND lower(p.company_guid)=lower(NEW.company_guid)
 ))
BEGIN SELECT RAISE(ABORT,'INVOICE_SOURCE_OR_PRODUCTION_IDENTITY_MISMATCH'); END;

CREATE TRIGGER accounting_invoice_update BEFORE UPDATE ON accounting_invoices
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_id IS NOT OLD.job_id
 OR NEW.customer_id IS NOT OLD.customer_id OR NEW.quote_id IS NOT OLD.quote_id OR NEW.provider_mode IS NOT OLD.provider_mode
 OR NEW.company_guid IS NOT OLD.company_guid OR NEW.customer_uid IS NOT OLD.customer_uid OR NEW.reference IS NOT OLD.reference
 OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR json_extract(NEW.snapshot_json,'$.brand') IS NOT json_extract(OLD.snapshot_json,'$.brand')
 OR (NEW.production_write_grant_id IS NOT OLD.production_write_grant_id AND NOT (
   OLD.status='DRAFT' AND NEW.status='SUBMITTING' AND NEW.provider_mode='production'
   AND NEW.production_write_grant_id IS NOT NULL
   AND (OLD.production_write_grant_id IS NULL OR EXISTS(
     SELECT 1 FROM accounting_production_write_grants prior
     WHERE prior.id=OLD.production_write_grant_id AND prior.invoice_id=OLD.id
       AND prior.workspace_id=OLD.workspace_id AND prior.job_id=OLD.job_id
       AND prior.consumed_at IS NOT NULL AND prior.consumed_invoice_id=OLD.id
   ))))
 OR (NOT (
      (OLD.status='REJECTED' AND NEW.status='DRAFT')
      OR (OLD.status='DRAFT' AND NEW.status='DRAFT'
        AND NEW.financial_revision=OLD.financial_revision+1 AND NEW.recovery_reason IS NOT NULL
        AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL AND NEW.claimed_at IS NULL
        AND (NEW.configuration_version IS NOT OLD.configuration_version OR NEW.direct_price_version IS NOT OLD.direct_price_version)
        AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
        AND NOT EXISTS(SELECT 1 FROM accounting_invoice_attempts a LEFT JOIN accounting_invoice_attempt_outcomes o
          ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
          WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
            AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL))
      )) AND (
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
      AND (NEW.configuration_version IS NOT OLD.configuration_version OR NEW.direct_price_version IS NOT OLD.direct_price_version)
      AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
      AND NOT EXISTS(SELECT 1 FROM accounting_invoice_attempts a LEFT JOIN accounting_invoice_attempt_outcomes o
        ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
          AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)))
    OR (OLD.status='SUBMITTING' AND NEW.status IN ('ISSUED','UNCERTAIN') AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='UNCERTAIN' AND NEW.status IN ('UNCERTAIN','ISSUED') AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='ISSUED' AND NEW.status='ISSUED' AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL
      AND json_extract(NEW.provider_receipt_json,'$.uid') IS json_extract(OLD.provider_receipt_json,'$.uid')))
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;

CREATE TRIGGER accounting_production_invoice_claim BEFORE UPDATE ON accounting_invoices
WHEN OLD.status='DRAFT' AND NEW.status='SUBMITTING' AND NEW.provider_mode='production'
 AND NOT EXISTS(
   SELECT 1 FROM accounting_production_write_grants g
   JOIN accounting_production_workspaces w ON w.workspace_id=g.workspace_id AND w.enabled=1
   JOIN accounting_production_company c ON c.singleton_id=g.company_singleton_id AND c.singleton_id=1
   JOIN accounting_invoice_policy p ON p.workspace_id=g.workspace_id AND p.enabled=1
     AND p.version=g.configuration_version AND lower(p.company_guid)=lower(c.company_guid)
   JOIN legal_issuers l ON l.id=p.legal_issuer_id AND l.workspace_id=p.workspace_id
     AND l.version=p.legal_issuer_version AND replace(l.abn,' ','')=p.issuer_abn
   JOIN workspace_memberships wm ON wm.workspace_id=g.workspace_id AND wm.user_id=g.authorized_by
     AND wm.role IN ('owner_admin','super_admin')
   JOIN users u ON u.id=wm.user_id AND u.disabled=0
   JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
   WHERE g.id=NEW.production_write_grant_id AND g.workspace_id=NEW.workspace_id AND g.invoice_id=NEW.id
     AND g.job_id=NEW.job_id AND g.company_singleton_id=1 AND g.operation='issue_invoice'
     AND g.configuration_version=NEW.configuration_version AND g.financial_revision=NEW.financial_revision
     AND g.consumed_at IS NULL AND g.expires_at>NEW.claimed_at
     AND lower(NEW.company_guid)=lower(c.company_guid) AND l.legal_issuer_name=c.legal_issuer_name
     AND p.issuer_abn=c.issuer_abn
     AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id
       AND a.workspace_id=wm.workspace_id AND a.role=wm.role AND a.provider_id=im.provider_id
       AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL)
     AND (wm.role<>'super_admin' OR (EXISTS(SELECT 1 FROM g01_bootstrap_completion bc WHERE bc.singleton=1)
       AND EXISTS(SELECT 1 FROM g01_protected_super_admin sa WHERE sa.singleton=1 AND sa.user_id=wm.user_id
         AND sa.provider_id=im.provider_id
         AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))))
 )
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WRITE_GRANT_REQUIRED'); END;
CREATE TRIGGER accounting_production_invoice_claim_consume AFTER UPDATE ON accounting_invoices
WHEN OLD.status='DRAFT' AND NEW.status='SUBMITTING' AND NEW.provider_mode='production'
BEGIN
 UPDATE accounting_production_write_grants SET consumed_at=NEW.claimed_at,consumed_invoice_id=NEW.id
 WHERE id=NEW.production_write_grant_id AND workspace_id=NEW.workspace_id AND invoice_id=NEW.id
   AND job_id=NEW.job_id AND configuration_version=NEW.configuration_version
   AND financial_revision=NEW.financial_revision AND consumed_at IS NULL;
END;

CREATE TRIGGER accounting_invoice_no_delete BEFORE DELETE ON accounting_invoices
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_draft_event AFTER INSERT ON accounting_invoices
BEGIN INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at); END;
CREATE TRIGGER accounting_invoice_transition_event AFTER UPDATE ON accounting_invoices
BEGIN INSERT INTO accounting_invoice_events VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.status,NEW.issue_code,NEW.updated_by,NEW.updated_at); END;
CREATE TRIGGER accounting_invoice_initial_revision BEFORE INSERT ON accounting_invoices
WHEN NEW.financial_revision<>1 OR NEW.recovery_reason IS NOT NULL OR NEW.submission_proof IS NOT NULL
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;
CREATE TRIGGER accounting_invoice_snapshot_initial AFTER INSERT ON accounting_invoices
BEGIN INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,NEW.configuration_version,NEW.direct_price_version,NULL,NEW.updated_by,NEW.updated_at); END;
CREATE TRIGGER accounting_invoice_snapshot_corrected AFTER UPDATE ON accounting_invoices
WHEN NEW.financial_revision<>OLD.financial_revision
BEGIN INSERT INTO accounting_invoice_revisions VALUES(NEW.workspace_id,NEW.id,NEW.financial_revision,NEW.snapshot_json,NEW.configuration_version,NEW.direct_price_version,NEW.recovery_reason,NEW.updated_by,NEW.updated_at); END;
CREATE TRIGGER accounting_invoice_attempt_start AFTER UPDATE ON accounting_invoices
WHEN OLD.status='DRAFT' AND NEW.status='SUBMITTING'
BEGIN INSERT INTO accounting_invoice_attempts VALUES(NEW.workspace_id,NEW.id,NEW.version,NEW.financial_revision,NEW.updated_by,NEW.claimed_at); END;
CREATE TRIGGER accounting_invoice_attempt_settle AFTER UPDATE ON accounting_invoices
WHEN OLD.status='SUBMITTING'
BEGIN INSERT INTO accounting_invoice_attempt_outcomes VALUES(NEW.workspace_id,NEW.id,OLD.version,CASE NEW.status WHEN 'DRAFT' THEN 'NOT_DISPATCHED' ELSE NEW.status END,NEW.submission_proof,NEW.issue_code,NEW.updated_by,NEW.updated_at); END;
CREATE TRIGGER accounting_invoice_no_event_update BEFORE UPDATE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_invoice_no_event_delete BEFORE DELETE ON accounting_invoice_events
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_update BEFORE UPDATE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_replace BEFORE INSERT ON accounting_invoice_revisions
WHEN EXISTS(SELECT 1 FROM accounting_invoice_revisions WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND revision=NEW.revision)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_revision_no_delete BEFORE DELETE ON accounting_invoice_revisions
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_update BEFORE UPDATE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_replace BEFORE INSERT ON accounting_invoice_attempts
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempts WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_no_delete BEFORE DELETE ON accounting_invoice_attempts
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_update BEFORE UPDATE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_replace BEFORE INSERT ON accounting_invoice_attempt_outcomes
WHEN EXISTS(SELECT 1 FROM accounting_invoice_attempt_outcomes WHERE workspace_id=NEW.workspace_id AND invoice_id=NEW.invoice_id AND claim_version=NEW.claim_version)
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER accounting_attempt_outcome_no_delete BEFORE DELETE ON accounting_invoice_attempt_outcomes
BEGIN SELECT RAISE(ABORT,'INVOICE_HISTORY_IMMUTABLE'); END;
