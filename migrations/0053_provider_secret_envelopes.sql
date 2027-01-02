-- Additive shared integration metadata. Runtime key resolution is injected and fail-closed.
CREATE TABLE integration_connections (
  connection_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google_calendar','gmail','smtp')),
  provider_account_id TEXT,
  display_label TEXT CHECK (display_label IS NULL OR length(display_label) <= 160),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE','REAUTH_REQUIRED','DISCONNECTED')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  authorized_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  authorized_by_user_id TEXT NOT NULL REFERENCES users(id),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id)
);

CREATE TABLE integration_credentials (
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  purpose TEXT NOT NULL CHECK (purpose IN ('oauth-token','api-key','refresh-token','oauth-pkce')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  key_id TEXT NOT NULL CHECK (length(key_id) BETWEEN 1 AND 64),
  envelope TEXT NOT NULL CHECK (length(envelope) BETWEEN 1 AND 45000),
  request_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  updated_by_user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (connection_id, purpose)
);
CREATE TRIGGER integration_credentials_revision_guard
BEFORE UPDATE ON integration_credentials
WHEN NEW.connection_id <> OLD.connection_id OR NEW.purpose <> OLD.purpose
  OR NEW.revision <> OLD.revision + 1 OR NEW.created_at_ms <> OLD.created_at_ms
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CREDENTIAL_REVISION_INVALID'); END;
CREATE TRIGGER integration_credentials_no_delete BEFORE DELETE ON integration_credentials
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CREDENTIAL_DELETE_REQUIRES_APPROVED_DISCONNECT'); END;

CREATE TABLE integration_workspace_mappings (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  provider TEXT NOT NULL CHECK (provider IN ('google_calendar','gmail')),
  mapping_kind TEXT NOT NULL CHECK ((provider='google_calendar' AND mapping_kind='calendar_target')
                                  OR (provider='gmail' AND mapping_kind='sender_identity')),
  provider_resource_id TEXT NOT NULL CHECK (length(provider_resource_id) BETWEEN 1 AND 512),
  display_label TEXT CHECK (display_label IS NULL OR length(display_label) <= 160),
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  version INTEGER NOT NULL CHECK (version >= 1),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, provider, mapping_kind),
  FOREIGN KEY (connection_id) REFERENCES integration_connections(connection_id)
);
CREATE INDEX integration_workspace_mappings_connection
  ON integration_workspace_mappings(connection_id,provider,mapping_kind);
CREATE TRIGGER integration_workspace_mappings_connection_scope
BEFORE INSERT ON integration_workspace_mappings
WHEN NOT EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=NEW.connection_id
  AND c.provider=NEW.provider AND c.state<>'DISCONNECTED')
  AND NOT (NEW.enabled=0 AND EXISTS (SELECT 1 FROM integration_workspace_mappings m
    WHERE m.workspace_id=NEW.workspace_id AND m.provider=NEW.provider AND m.mapping_kind=NEW.mapping_kind
      AND m.connection_id=NEW.connection_id))
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_MAPPING_CONNECTION_SCOPE_INVALID'); END;
CREATE TRIGGER integration_workspace_mappings_connection_scope_update
BEFORE UPDATE ON integration_workspace_mappings
WHEN NOT EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=NEW.connection_id
  AND c.provider=NEW.provider AND c.state<>'DISCONNECTED')
  AND NOT (NEW.enabled=0 AND EXISTS (SELECT 1 FROM integration_workspace_mappings m
    WHERE m.workspace_id=NEW.workspace_id AND m.provider=NEW.provider AND m.mapping_kind=NEW.mapping_kind
      AND m.connection_id=NEW.connection_id))
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_MAPPING_CONNECTION_SCOPE_INVALID'); END;

CREATE TABLE integration_connection_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('CREATED','DISCONNECTED')),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  occurred_at_ms INTEGER NOT NULL
);
CREATE TRIGGER integration_connection_events_no_update BEFORE UPDATE ON integration_connection_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CONNECTION_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_connection_events_no_delete BEFORE DELETE ON integration_connection_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CONNECTION_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_connection_events_created AFTER INSERT ON integration_connections
BEGIN INSERT INTO integration_connection_events(event_id,connection_id,workspace_id,provider,event_type,actor_user_id,occurred_at_ms)
  VALUES (lower(hex(randomblob(16))),NEW.connection_id,NEW.authorized_workspace_id,NEW.provider,'CREATED',NEW.authorized_by_user_id,NEW.created_at_ms); END;

CREATE TABLE integration_mapping_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  provider TEXT NOT NULL,
  mapping_kind TEXT NOT NULL,
  mapping_version INTEGER NOT NULL CHECK (mapping_version>=1),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  occurred_at_ms INTEGER NOT NULL,
  UNIQUE(workspace_id,provider,mapping_kind,mapping_version)
);
CREATE TRIGGER integration_mapping_events_no_update BEFORE UPDATE ON integration_mapping_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_MAPPING_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_mapping_events_no_delete BEFORE DELETE ON integration_mapping_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_MAPPING_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_mapping_events_insert AFTER INSERT ON integration_workspace_mappings
BEGIN INSERT INTO integration_mapping_events(event_id,workspace_id,provider,mapping_kind,mapping_version,actor_user_id,occurred_at_ms)
  VALUES (lower(hex(randomblob(16))),NEW.workspace_id,NEW.provider,NEW.mapping_kind,NEW.version,NEW.updated_by_user_id,NEW.updated_at_ms); END;
CREATE TRIGGER integration_mapping_events_update AFTER UPDATE ON integration_workspace_mappings
BEGIN INSERT INTO integration_mapping_events(event_id,workspace_id,provider,mapping_kind,mapping_version,actor_user_id,occurred_at_ms)
  VALUES (lower(hex(randomblob(16))),NEW.workspace_id,NEW.provider,NEW.mapping_kind,NEW.version,NEW.updated_by_user_id,NEW.updated_at_ms); END;

CREATE TABLE integration_credential_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  workspace_id TEXT REFERENCES workspaces(id),
  provider TEXT NOT NULL CHECK (provider IN ('google_calendar','gmail','smtp')),
  purpose TEXT NOT NULL CHECK (purpose IN ('oauth-token','api-key','refresh-token','oauth-pkce')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  event_type TEXT NOT NULL CHECK (event_type IN ('CREATED','ROTATED','DISCONNECTED','REAUTH_REQUIRED','MAPPING_UPDATED')),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  UNIQUE (connection_id,provider,purpose,revision,event_type)
);
CREATE TABLE integration_oauth_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  provider TEXT NOT NULL CHECK (provider IN ('google_calendar','gmail')),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  state_digest TEXT NOT NULL UNIQUE,
  config_digest TEXT NOT NULL,
  simulated INTEGER NOT NULL CHECK (simulated IN (0,1)),
  pkce_verifier_envelope TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  claimed_at_ms INTEGER,
  finished_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  connection_revision INTEGER NOT NULL DEFAULT 1 CHECK (connection_revision >= 1),
  CHECK (expires_at_ms > created_at_ms),
  CHECK (finished_at_ms IS NULL OR claimed_at_ms IS NOT NULL)
);
CREATE INDEX integration_oauth_sessions_expiry ON integration_oauth_sessions(expires_at_ms);

-- One durable claim serializes every provider operation for a connection.
-- A stranded claim is intentionally fail-closed after worker loss/timeout.
CREATE TABLE integration_provider_operation_claims (
  connection_id TEXT PRIMARY KEY NOT NULL REFERENCES integration_connections(connection_id),
  operation_id TEXT NOT NULL UNIQUE,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('OAUTH_EXCHANGE','OAUTH_REFRESH')),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  actor_subject_id TEXT NOT NULL,
  connection_revision INTEGER NOT NULL CHECK (connection_revision >= 1),
  claimed_at_ms INTEGER NOT NULL
);
CREATE TABLE integration_provider_operation_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  operation_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('OAUTH_EXCHANGE','OAUTH_REFRESH')),
  event_type TEXT NOT NULL CHECK (event_type IN ('CLAIMED','SUCCEEDED','UNCERTAIN','RECOVERY_ACKNOWLEDGED')),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  occurred_at_ms INTEGER NOT NULL
);
CREATE TRIGGER integration_provider_claim_audit AFTER INSERT ON integration_provider_operation_claims
BEGIN INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
VALUES(lower(hex(randomblob(16))),NEW.connection_id,NEW.operation_id,NEW.operation_type,'CLAIMED',NEW.workspace_id,NEW.actor_user_id,NEW.claimed_at_ms); END;
-- Explicit Super Admin recovery acknowledgement retires a possibly-live lease
-- only after a durable audit event. It does not assert the provider stopped;
-- callers must then use fresh authorization rather than reuse old tokens.
CREATE TRIGGER integration_provider_recovery_ack AFTER INSERT ON integration_provider_operation_events
WHEN NEW.event_type='RECOVERY_ACKNOWLEDGED'
BEGIN
  UPDATE integration_connections SET state='REAUTH_REQUIRED',revision=revision+1,
    updated_at_ms=NEW.occurred_at_ms,updated_by_user_id=NEW.actor_user_id
    WHERE connection_id=NEW.connection_id AND authorized_workspace_id=NEW.workspace_id AND state<>'DISCONNECTED';
  DELETE FROM integration_provider_operation_claims WHERE connection_id=NEW.connection_id AND operation_id=NEW.operation_id;
END;
-- Refresh claims themselves take the connection lease. A stale revision,
-- revocation, or disconnect aborts the INSERT and its audit trigger together.
CREATE TRIGGER integration_provider_refresh_claim_guard BEFORE INSERT ON integration_provider_operation_claims
WHEN NEW.operation_type='OAUTH_REFRESH' AND NOT EXISTS (
  SELECT 1 FROM integration_connections c
  JOIN workspace_memberships wm ON wm.workspace_id=NEW.workspace_id AND wm.user_id=NEW.actor_user_id AND wm.role='super_admin' AND wm.membership_status='ACTIVE'
  JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  JOIN privileged_identity_approvals a ON a.user_id=u.id AND a.workspace_id=wm.workspace_id AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL
  WHERE c.connection_id=NEW.connection_id AND c.authorized_workspace_id=NEW.workspace_id AND c.state='ACTIVE'
    AND c.revision=NEW.connection_revision-1 AND c.provider IN ('google_calendar','gmail')
    AND im.provider_subject_id=NEW.actor_subject_id
    AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1)
    AND EXISTS (SELECT 1 FROM g01_protected_firebase_admins p JOIN g01_protected_admin_pair_completions pc ON pc.generation=p.generation
      AND pc.operation_id=p.operation_id AND pc.firebase_project_id=p.firebase_project_id
      WHERE p.user_id=u.id AND p.provider_id=im.provider_id AND p.provider_subject_id=im.provider_subject_id
        AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions))
)
BEGIN SELECT RAISE(ABORT,'INTEGRATION_PROVIDER_REFRESH_CLAIM_STALE'); END;
CREATE TRIGGER integration_provider_refresh_claim_lease AFTER INSERT ON integration_provider_operation_claims
WHEN NEW.operation_type='OAUTH_REFRESH'
BEGIN
  UPDATE integration_connections SET state='REAUTH_REQUIRED',revision=revision+1,updated_at_ms=NEW.claimed_at_ms,updated_by_user_id=NEW.actor_user_id
    WHERE connection_id=NEW.connection_id AND authorized_workspace_id=NEW.workspace_id AND state='ACTIVE' AND revision=NEW.connection_revision-1;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INTEGRATION_PROVIDER_REFRESH_LEASE_FAILED') END;
END;
-- OAuth session consumption and exchange claim are one SQL statement. A
-- unique-claim conflict aborts the session claim rather than consuming it.
CREATE TRIGGER integration_oauth_session_claim_operation AFTER UPDATE OF claimed_at_ms ON integration_oauth_sessions
WHEN OLD.claimed_at_ms IS NULL AND NEW.claimed_at_ms IS NOT NULL
BEGIN
  INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms)
    VALUES(NEW.connection_id,NEW.session_id,'OAUTH_EXCHANGE',NEW.workspace_id,NEW.actor_user_id,
      (SELECT provider_subject_id FROM user_identity_mappings WHERE user_id=NEW.actor_user_id AND provider_id='firebase'),
      NEW.connection_revision,NEW.claimed_at_ms);
END;
CREATE TRIGGER integration_oauth_session_finish_operation AFTER UPDATE OF finished_at_ms ON integration_oauth_sessions
WHEN OLD.finished_at_ms IS NULL AND NEW.finished_at_ms IS NOT NULL
BEGIN
  INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
    SELECT lower(hex(randomblob(16))),connection_id,operation_id,operation_type,'SUCCEEDED',workspace_id,actor_user_id,NEW.finished_at_ms
      FROM integration_provider_operation_claims WHERE connection_id=NEW.connection_id AND operation_id=NEW.session_id;
  DELETE FROM integration_provider_operation_claims WHERE connection_id=NEW.connection_id AND operation_id=NEW.session_id;
END;
CREATE TRIGGER integration_provider_refresh_finish_operation AFTER UPDATE OF state ON integration_connections
WHEN OLD.state='REAUTH_REQUIRED' AND NEW.state='ACTIVE' AND EXISTS (
  SELECT 1 FROM integration_provider_operation_claims p WHERE p.connection_id=NEW.connection_id AND p.operation_type='OAUTH_REFRESH')
BEGIN
  INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
    SELECT lower(hex(randomblob(16))),connection_id,operation_id,operation_type,'SUCCEEDED',workspace_id,actor_user_id,NEW.updated_at_ms
      FROM integration_provider_operation_claims WHERE connection_id=NEW.connection_id AND operation_type='OAUTH_REFRESH';
  DELETE FROM integration_provider_operation_claims WHERE connection_id=NEW.connection_id AND operation_type='OAUTH_REFRESH';
END;
CREATE TRIGGER integration_provider_events_no_update BEFORE UPDATE ON integration_provider_operation_events
BEGIN SELECT RAISE(ABORT,'INTEGRATION_PROVIDER_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_provider_events_no_delete BEFORE DELETE ON integration_provider_operation_events
BEGIN SELECT RAISE(ABORT,'INTEGRATION_PROVIDER_EVENT_IMMUTABLE'); END;

-- State transitions are audited in the same SQLite transaction as the
-- connection update. A failed transition cannot leave an orphan audit row.
CREATE TABLE integration_connection_state_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES integration_connections(connection_id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  provider TEXT NOT NULL,
  from_state TEXT NOT NULL CHECK (from_state IN ('ACTIVE','REAUTH_REQUIRED','DISCONNECTED')),
  to_state TEXT NOT NULL CHECK (to_state IN ('ACTIVE','REAUTH_REQUIRED','DISCONNECTED')),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  occurred_at_ms INTEGER NOT NULL
);
CREATE TRIGGER integration_connection_state_audit
AFTER UPDATE OF state ON integration_connections
WHEN NEW.state<>OLD.state
BEGIN INSERT INTO integration_connection_state_events(event_id,connection_id,workspace_id,provider,from_state,to_state,actor_user_id,occurred_at_ms)
  VALUES(lower(hex(randomblob(16))),NEW.connection_id,NEW.authorized_workspace_id,NEW.provider,OLD.state,NEW.state,NEW.updated_by_user_id,NEW.updated_at_ms); END;
CREATE TRIGGER integration_connection_state_events_no_update BEFORE UPDATE ON integration_connection_state_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CONNECTION_STATE_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_connection_state_events_no_delete BEFORE DELETE ON integration_connection_state_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CONNECTION_STATE_EVENT_IMMUTABLE'); END;
-- Reconnect retirement and state transition are one statement/transaction.
-- The trigger aborts the credential update if its disconnected connection is
-- not transitioned, avoiding D1's zero-row batch partial-commit behavior.
CREATE TRIGGER integration_reconnect_retire_connection
AFTER UPDATE ON integration_credentials
WHEN EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=NEW.connection_id AND c.state='DISCONNECTED')
BEGIN
  UPDATE integration_connections SET state='REAUTH_REQUIRED',provider_account_id=NULL,revision=revision+1,
    updated_at_ms=NEW.updated_at_ms,updated_by_user_id=NEW.updated_by_user_id
    WHERE connection_id=NEW.connection_id AND state='DISCONNECTED';
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INTEGRATION_RECONNECT_TRANSITION_FAILED') END;
END;
CREATE TRIGGER integration_oauth_sessions_immutable_identity
BEFORE UPDATE ON integration_oauth_sessions
WHEN NEW.session_id<>OLD.session_id OR NEW.workspace_id<>OLD.workspace_id OR NEW.connection_id<>OLD.connection_id
  OR NEW.provider<>OLD.provider OR NEW.actor_user_id<>OLD.actor_user_id OR NEW.state_digest<>OLD.state_digest
  OR NEW.config_digest<>OLD.config_digest OR NEW.simulated<>OLD.simulated OR NEW.pkce_verifier_envelope<>OLD.pkce_verifier_envelope
  OR NEW.expires_at_ms<>OLD.expires_at_ms OR NEW.created_at_ms<>OLD.created_at_ms
  OR NEW.connection_revision<>OLD.connection_revision
  OR (OLD.claimed_at_ms IS NOT NULL AND NEW.claimed_at_ms IS NOT OLD.claimed_at_ms)
  OR (OLD.finished_at_ms IS NOT NULL AND NEW.finished_at_ms IS NOT OLD.finished_at_ms)
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_OAUTH_SESSION_IMMUTABLE'); END;
-- D1 batch does not fail merely because a guarded statement changes zero rows.
-- Make the final statement an SQL assertion so an incomplete completion rolls
-- back earlier credential/account writes instead of committing a partial flow.
CREATE TRIGGER integration_oauth_sessions_finish_requires_credential
BEFORE UPDATE OF finished_at_ms ON integration_oauth_sessions
WHEN OLD.finished_at_ms IS NULL AND NEW.finished_at_ms IS NOT NULL AND NEW.simulated=0 AND NOT EXISTS (
  SELECT 1 FROM integration_connections c JOIN integration_credentials cr ON cr.connection_id=c.connection_id
  WHERE c.connection_id=NEW.connection_id AND c.provider=NEW.provider AND c.state='ACTIVE'
    AND c.revision=NEW.connection_revision+1
    AND cr.purpose='oauth-token' AND cr.request_id=NEW.session_id
    AND cr.revision>=1
)
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_OAUTH_FINISH_WITHOUT_CREDENTIAL'); END;
CREATE INDEX integration_credential_events_scope
  ON integration_credential_events(connection_id,occurred_at_ms,event_id);
CREATE TRIGGER integration_credential_events_no_update
BEFORE UPDATE ON integration_credential_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CREDENTIAL_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_credential_events_no_delete
BEFORE DELETE ON integration_credential_events
BEGIN SELECT RAISE(ABORT, 'INTEGRATION_CREDENTIAL_EVENT_IMMUTABLE'); END;
CREATE TRIGGER integration_credentials_audit_insert
AFTER INSERT ON integration_credentials
BEGIN
  INSERT INTO integration_credential_events(event_id,connection_id,provider,purpose,revision,event_type,actor_user_id,request_id,occurred_at_ms)
  SELECT lower(hex(randomblob(16))),NEW.connection_id,c.provider,NEW.purpose,NEW.revision,'CREATED',NEW.updated_by_user_id,NEW.request_id,NEW.updated_at_ms
  FROM integration_connections c WHERE c.connection_id=NEW.connection_id;
END;
CREATE TRIGGER integration_credentials_audit_update
AFTER UPDATE ON integration_credentials
BEGIN
  INSERT INTO integration_credential_events(event_id,connection_id,provider,purpose,revision,event_type,actor_user_id,request_id,occurred_at_ms)
  SELECT lower(hex(randomblob(16))),NEW.connection_id,c.provider,NEW.purpose,NEW.revision,'ROTATED',NEW.updated_by_user_id,NEW.request_id,NEW.updated_at_ms
  FROM integration_connections c WHERE c.connection_id=NEW.connection_id;
END;
