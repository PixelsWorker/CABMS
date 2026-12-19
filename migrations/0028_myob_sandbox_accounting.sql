ALTER TABLE customers ADD COLUMN myob_provider_kind TEXT NOT NULL DEFAULT 'SYNTHETIC'
  CHECK (myob_provider_kind IN ('SYNTHETIC','SANDBOX'));

CREATE UNIQUE INDEX idx_customers_accounting_workspace_identity ON customers(workspace_id, id);

-- One durable write and token owner for the normalized provider company GUID.
CREATE TABLE myob_company_owners (
  company_guid TEXT PRIMARY KEY NOT NULL CHECK(company_guid=lower(company_guid)),
  owner_workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id),
  assigned_by TEXT NOT NULL REFERENCES users(id),
  assigned_at INTEGER NOT NULL,
  UNIQUE (company_guid, owner_workspace_id)
);

CREATE TRIGGER myob_company_owner_no_update BEFORE UPDATE ON myob_company_owners
BEGIN SELECT RAISE(ABORT,'MYOB_COMPANY_OWNER_IMMUTABLE'); END;
CREATE TRIGGER myob_company_owner_no_delete BEFORE DELETE ON myob_company_owners
BEGIN SELECT RAISE(ABORT,'MYOB_COMPANY_OWNER_IMMUTABLE'); END;

CREATE TABLE myob_oauth_sessions (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  provider_subject_id TEXT NOT NULL,
  state_digest TEXT NOT NULL UNIQUE,
  config_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  finished_at INTEGER CHECK(finished_at IS NULL OR consumed_at IS NOT NULL)
);

CREATE TABLE myob_sandbox_connections (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  company_guid TEXT NOT NULL,
  token_ciphertext TEXT,
  expires_at INTEGER NOT NULL,
  sales_scope INTEGER NOT NULL CHECK (sales_scope IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('CONNECTED','REFRESHING','REAUTH_REQUIRED')),
  refresh_claim TEXT,
  refresh_deadline INTEGER,
  connected_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE(workspace_id, company_guid),
  UNIQUE(company_guid),
  FOREIGN KEY(company_guid, workspace_id) REFERENCES myob_company_owners(company_guid, owner_workspace_id),
  CHECK ((status='REFRESHING' AND refresh_claim IS NOT NULL AND refresh_deadline IS NOT NULL) OR
    (status!='REFRESHING' AND refresh_claim IS NULL AND refresh_deadline IS NULL)),
  CHECK (status='REAUTH_REQUIRED' OR token_ciphertext IS NOT NULL)
);

CREATE TRIGGER myob_company_connection_identity_immutable
BEFORE UPDATE OF company_guid,workspace_id ON myob_sandbox_connections
BEGIN SELECT RAISE(ABORT,'MYOB_COMPANY_CONNECTION_IMMUTABLE'); END;

CREATE TABLE myob_customer_links (
  workspace_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  company_guid TEXT NOT NULL,
  provider_uid TEXT COLLATE NOCASE NOT NULL CHECK(provider_uid=lower(provider_uid)),
  provider_version TEXT NOT NULL,
  provider_reference TEXT COLLATE NOCASE NOT NULL,
  customer_version INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, customer_id),
  UNIQUE (company_guid, provider_uid),
  UNIQUE (company_guid, provider_reference),
  UNIQUE (company_guid, workspace_id, customer_id),
  FOREIGN KEY (workspace_id, customer_id) REFERENCES customers(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, company_guid) REFERENCES myob_sandbox_connections(workspace_id, company_guid)
);

CREATE TRIGGER myob_customer_link_identity_immutable
BEFORE UPDATE OF workspace_id, customer_id, company_guid, provider_uid, provider_reference ON myob_customer_links
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_LINK_IMMUTABLE'); END;

-- A consumer carries a local customer key and only an explicit reference to a
-- verified canonical customer. Only the company-owner workspace can write to MYOB.
CREATE TABLE myob_customer_references (
  workspace_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_version INTEGER NOT NULL CHECK(customer_version>0),
  company_guid TEXT NOT NULL,
  owner_workspace_id TEXT NOT NULL,
  owner_customer_id TEXT NOT NULL,
  granted_by TEXT NOT NULL REFERENCES users(id),
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, customer_id, customer_version),
  FOREIGN KEY (workspace_id, customer_id) REFERENCES customers(workspace_id, id),
  FOREIGN KEY (company_guid, owner_workspace_id, owner_customer_id)
    REFERENCES myob_customer_links(company_guid, workspace_id, customer_id),
  CHECK(workspace_id<>owner_workspace_id)
);

CREATE TRIGGER myob_customer_reference_valid BEFORE INSERT ON myob_customer_references
WHEN NOT EXISTS (SELECT 1 FROM customers c WHERE c.workspace_id=NEW.workspace_id
  AND c.id=NEW.customer_id AND c.version=NEW.customer_version AND c.myob_provider_kind='SYNTHETIC')
 OR EXISTS (SELECT 1 FROM myob_customer_links l WHERE l.workspace_id=NEW.workspace_id AND l.customer_id=NEW.customer_id)
 OR NOT EXISTS (
  SELECT 1 FROM myob_customer_links l JOIN customers c
    ON c.workspace_id=l.workspace_id AND c.id=l.customer_id AND c.version=l.customer_version
  WHERE l.company_guid=NEW.company_guid AND l.workspace_id=NEW.owner_workspace_id
    AND l.customer_id=NEW.owner_customer_id AND c.sync_status='SYNCED' AND c.myob_customer_id=l.provider_uid)
 OR EXISTS (
  SELECT 1 FROM myob_customer_references old WHERE old.workspace_id=NEW.workspace_id AND old.customer_id=NEW.customer_id
  AND (old.company_guid<>NEW.company_guid OR old.owner_workspace_id<>NEW.owner_workspace_id
    OR old.owner_customer_id<>NEW.owner_customer_id))
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_REFERENCE_CONFLICT'); END;
CREATE TRIGGER myob_customer_reference_no_update BEFORE UPDATE ON myob_customer_references
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_REFERENCE_IMMUTABLE'); END;
CREATE TRIGGER myob_customer_reference_no_delete BEFORE DELETE ON myob_customer_references
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_REFERENCE_IMMUTABLE'); END;

CREATE TRIGGER myob_customer_reference_no_canonical_link BEFORE INSERT ON myob_customer_links
WHEN EXISTS (SELECT 1 FROM myob_customer_references r WHERE r.workspace_id=NEW.workspace_id AND r.customer_id=NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_REFERENCE_READ_ONLY'); END;

CREATE TABLE myob_customer_operations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  company_guid TEXT NOT NULL,
  customer_version INTEGER NOT NULL,
  config_digest TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  input_snapshot TEXT NOT NULL CHECK (json_valid(input_snapshot)),
  operation TEXT NOT NULL CHECK (operation IN ('CREATE','UPDATE')),
  status TEXT NOT NULL CHECK (status IN ('CLAIMED','CONFIRMED','REJECTED','UNCERTAIN')),
  provider_uid TEXT,
  provider_version TEXT,
  provider_reference TEXT NOT NULL,
  failure_code TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  UNIQUE(workspace_id, customer_id, customer_version),
  FOREIGN KEY (workspace_id, customer_id) REFERENCES customers(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, company_guid) REFERENCES myob_sandbox_connections(workspace_id, company_guid),
  CHECK ((status='CLAIMED' AND finished_at IS NULL) OR (status!='CLAIMED' AND finished_at IS NOT NULL))
);

CREATE TRIGGER myob_customer_reference_no_operation BEFORE INSERT ON myob_customer_operations
WHEN EXISTS (SELECT 1 FROM myob_customer_references r WHERE r.workspace_id=NEW.workspace_id AND r.customer_id=NEW.customer_id)
BEGIN SELECT RAISE(ABORT,'MYOB_CUSTOMER_REFERENCE_READ_ONLY'); END;

CREATE UNIQUE INDEX idx_myob_customer_unresolved ON myob_customer_operations(workspace_id, customer_id)
  WHERE status IN ('CLAIMED','UNCERTAIN');
CREATE UNIQUE INDEX idx_myob_customer_create_reference ON myob_customer_operations(company_guid, provider_reference COLLATE NOCASE)
  WHERE operation='CREATE';

CREATE TRIGGER protect_myob_customer_operation_identity
BEFORE UPDATE OF id, workspace_id, customer_id, company_guid, customer_version, config_digest, input_digest,
  input_snapshot, operation, provider_reference, created_at, actor_user_id ON myob_customer_operations
BEGIN
  SELECT RAISE(ABORT,'MYOB_OPERATION_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER protect_myob_customer_operation_transitions
BEFORE UPDATE OF status ON myob_customer_operations
WHEN NOT (
  (OLD.status='CLAIMED' AND NEW.status IN ('CONFIRMED','REJECTED','UNCERTAIN'))
  OR (OLD.status='UNCERTAIN' AND NEW.status='CONFIRMED')
)
BEGIN
  SELECT RAISE(ABORT,'MYOB_OPERATION_TRANSITION_FORBIDDEN');
END;

CREATE TRIGGER prevent_synthetic_sync_of_real_myob_customer
BEFORE INSERT ON customer_myob_sync_log
WHEN NEW.operation IN ('CREATE','RETRY_SYNC','RECONCILE_CONFIRM','RECONCILE_REJECT')
  AND EXISTS (SELECT 1 FROM customers c WHERE c.workspace_id=NEW.workspace_id
    AND c.id=NEW.customer_id AND c.myob_provider_kind='SANDBOX')
BEGIN
  SELECT RAISE(ABORT,'MYOB_OPERATION_MANAGED');
END;
