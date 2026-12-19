-- PROPOSAL ONLY. Do not apply this file.
-- Target: a future registered migration after confirming the migration ledger.
-- Requires the schema through 0039 (especially compliance_signoffs, compliance_active_requirements,
-- compliance_signer_grants, compliance_jobs, compliance_operations, users, and workspace_memberships).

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

CREATE INDEX compliance_signing_sessions_scope
  ON compliance_signing_sessions(workspace_id,job_id,actor_id,expires_at_ms,revoked_at_ms);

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

CREATE INDEX compliance_signing_session_events_scope
  ON compliance_signing_session_events(workspace_id,job_id,actor_id,occurred_at_ms,event_id);
CREATE UNIQUE INDEX compliance_signing_session_events_once
  ON compliance_signing_session_events(session_id_hash,event_type);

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

CREATE INDEX compliance_signing_session_uses_scope
  ON compliance_signing_session_uses(workspace_id,job_id,actor_id,used_at_ms);

-- Only a currently active member of an open job may receive a signing session.
-- The application must also verify Firebase auth_time freshness (<=300 seconds),
-- full token/project/revocation status, and current signer-grant eligibility.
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

CREATE TRIGGER compliance_signing_sessions_insert_audit
AFTER INSERT ON compliance_signing_sessions
BEGIN
  INSERT INTO compliance_signing_session_events
    (event_id,session_id_hash,workspace_id,job_id,actor_id,event_type,reason,occurred_at_ms,request_id)
  VALUES(lower(hex(randomblob(16))),NEW.session_id_hash,NEW.workspace_id,NEW.job_id,NEW.actor_id,
    'ISSUED',NULL,NEW.issued_at_ms,NEW.created_request_id);
END;

-- Immutable session identity/scope/time. The only permitted mutation is one
-- transition from unrevoked to a timestamped, reason-coded revocation.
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

CREATE TRIGGER compliance_signing_sessions_delete_guard
BEFORE DELETE ON compliance_signing_sessions
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_HISTORY_IMMUTABLE');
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

CREATE TRIGGER compliance_signing_session_events_delete_guard
BEFORE DELETE ON compliance_signing_session_events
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

CREATE TRIGGER compliance_signing_session_uses_delete_guard
BEFORE DELETE ON compliance_signing_session_uses
BEGIN
  SELECT RAISE(ABORT,'SIGNING_SESSION_AUDIT_IMMUTABLE');
END;
