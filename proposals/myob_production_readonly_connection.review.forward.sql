-- REVIEW CANDIDATE ONLY. Not registered in migrations/; do not apply without exact target approval.
-- Minimal read-only production identity, workspace grants, OAuth sessions, and encrypted token connection.
-- Does not rebuild accounting_invoices, add production write grants, or weaken existing per-workspace invoice policy checks.

CREATE TABLE accounting_production_company (
  singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),
  company_guid TEXT NOT NULL UNIQUE CHECK(length(company_guid)=36 AND company_guid=lower(company_guid)),
  expected_company_name TEXT NOT NULL CHECK(length(trim(expected_company_name)) BETWEEN 1 AND 100),
  identity_verified_by TEXT NOT NULL REFERENCES users(id),
  identity_verified_in_workspace TEXT NOT NULL REFERENCES workspaces(id),
  identity_verified_at TEXT NOT NULL
);
CREATE TRIGGER accounting_production_company_owner BEFORE INSERT ON accounting_production_company
WHEN NOT EXISTS (
  SELECT 1 FROM workspace_memberships wm
  JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  JOIN privileged_identity_approvals a ON a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
    AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
  JOIN g01_bootstrap_completion bc ON bc.singleton=1
  JOIN g01_protected_super_admin p ON p.singleton=1 AND p.user_id=wm.user_id AND p.provider_id=im.provider_id
  JOIN g01_effective_super_admin_uid e ON e.provider_subject_id=im.provider_subject_id
  WHERE wm.workspace_id=NEW.identity_verified_in_workspace AND wm.user_id=NEW.identity_verified_by AND wm.role='super_admin'
)
BEGIN SELECT RAISE(ABORT,'PRODUCTION_IDENTITY_PROTECTED_SUPER_ADMIN_REQUIRED'); END;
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
CREATE TRIGGER accounting_production_workspace_limit BEFORE INSERT ON accounting_production_workspaces
WHEN (SELECT count(*) FROM accounting_production_workspaces)>=3
BEGIN SELECT RAISE(ABORT,'PRODUCTION_WORKSPACE_LIMIT'); END;
CREATE TRIGGER accounting_production_workspace_owner BEFORE INSERT ON accounting_production_workspaces
WHEN NOT EXISTS (
  SELECT 1 FROM workspace_memberships wm
  JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  JOIN privileged_identity_approvals a ON a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id
    AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
  WHERE wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.authorized_by AND wm.role IN ('owner_admin','super_admin')
    AND (wm.role<>'super_admin' OR (
      EXISTS(SELECT 1 FROM g01_bootstrap_completion WHERE singleton=1)
      AND EXISTS(SELECT 1 FROM g01_protected_super_admin p WHERE p.singleton=1 AND p.user_id=wm.user_id
        AND p.provider_id=im.provider_id AND im.provider_subject_id=(SELECT provider_subject_id FROM g01_effective_super_admin_uid))
    ))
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
CREATE UNIQUE INDEX myob_production_one_pending_oauth ON myob_production_oauth_sessions(status) WHERE status='PENDING';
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
  CHECK((refresh_claim_id IS NULL)=(refresh_claim_expires_at IS NULL)),
  CHECK((connection_status='REAUTH_REQUIRED')=(encrypted_tokens IS NULL))
);
CREATE TRIGGER myob_production_connection_identity BEFORE UPDATE ON myob_production_connection
WHEN NEW.singleton_id IS NOT OLD.singleton_id OR NEW.company_singleton_id IS NOT OLD.company_singleton_id
 OR NEW.token_revision<OLD.token_revision OR NEW.updated_at<OLD.updated_at
BEGIN SELECT RAISE(ABORT,'PRODUCTION_CONNECTION_REVISION_INVALID'); END;
CREATE TRIGGER myob_production_connection_no_delete BEFORE DELETE ON myob_production_connection
BEGIN SELECT RAISE(ABORT,'PRODUCTION_CONNECTION_DELETE_FORBIDDEN'); END;