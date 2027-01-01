-- Local draft only. Do not register or execute against a persistent D1 target.
-- One immutable command row is both the state transition and its audit receipt.
CREATE TABLE cross_company_commands (
  operation_id TEXT PRIMARY KEY NOT NULL,
  actor_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 128),
  primary_workspace_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  participant_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  action TEXT NOT NULL CHECK(action IN ('ADD','REACTIVATE','REVOKE')),
  expected_version INTEGER NOT NULL CHECK(expected_version>=0),
  share_version INTEGER NOT NULL CHECK(share_version=expected_version+1),
  state TEXT NOT NULL CHECK(state IN ('ACTIVE','REVOKED')),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms>=0),
  CHECK(primary_workspace_id<>participant_workspace_id),
  CHECK(actor_workspace_id=primary_workspace_id OR actor_workspace_id=participant_workspace_id),
  CHECK((action IN ('ADD','REACTIVATE') AND state='ACTIVE') OR (action='REVOKE' AND state='REVOKED')),
  FOREIGN KEY(primary_workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id),
  UNIQUE(actor_workspace_id,actor_user_id,idempotency_key),
  UNIQUE(primary_workspace_id,job_id,participant_workspace_id,share_version)
);

CREATE INDEX cross_company_commands_job_idx
  ON cross_company_commands(primary_workspace_id,job_id,participant_workspace_id,share_version DESC);
CREATE INDEX cross_company_commands_actor_idx
  ON cross_company_commands(actor_workspace_id,actor_user_id,idempotency_key);

CREATE VIEW cross_company_participation AS
SELECT c.primary_workspace_id,c.job_id,c.participant_workspace_id,c.state,c.share_version,c.operation_id,c.occurred_at_ms
FROM cross_company_commands c
WHERE NOT EXISTS (
  SELECT 1 FROM cross_company_commands newer
  WHERE newer.primary_workspace_id=c.primary_workspace_id AND newer.job_id=c.job_id
    AND newer.participant_workspace_id=c.participant_workspace_id AND newer.share_version>c.share_version
);

-- This is a data-integrity guard, not caller authentication: SQLite/D1 triggers
-- cannot authenticate a direct SQL actor. Only trusted Worker code may expose
-- this database capability; direct SQL/service access must remain privileged.
-- This insert guard rejects duplicate transitions even when a caller attempts
-- INSERT OR REPLACE/UPSERT; recursive delete-trigger behavior is not relied on.
CREATE TRIGGER cross_company_command_guard BEFORE INSERT ON cross_company_commands
WHEN EXISTS(SELECT 1 FROM cross_company_commands e WHERE e.operation_id=NEW.operation_id
  OR (e.actor_workspace_id=NEW.actor_workspace_id AND e.actor_user_id=NEW.actor_user_id AND e.idempotency_key=NEW.idempotency_key)
  OR (e.primary_workspace_id=NEW.primary_workspace_id AND e.job_id=NEW.job_id
      AND e.participant_workspace_id=NEW.participant_workspace_id AND e.share_version=NEW.share_version))
 OR NEW.share_version<>coalesce((SELECT max(x.share_version)+1 FROM cross_company_commands x
      WHERE x.primary_workspace_id=NEW.primary_workspace_id AND x.job_id=NEW.job_id
        AND x.participant_workspace_id=NEW.participant_workspace_id),1)
 OR (NEW.action='ADD' AND (NEW.expected_version<>0 OR EXISTS(SELECT 1 FROM cross_company_commands x
      WHERE x.primary_workspace_id=NEW.primary_workspace_id AND x.job_id=NEW.job_id
        AND x.participant_workspace_id=NEW.participant_workspace_id)))
 OR (NEW.action='REACTIVATE' AND NOT EXISTS(SELECT 1 FROM cross_company_participation p
      WHERE p.primary_workspace_id=NEW.primary_workspace_id AND p.job_id=NEW.job_id
        AND p.participant_workspace_id=NEW.participant_workspace_id AND p.state='REVOKED' AND p.share_version=NEW.expected_version))
 OR (NEW.action='REVOKE' AND NOT EXISTS(SELECT 1 FROM cross_company_participation p
      WHERE p.primary_workspace_id=NEW.primary_workspace_id AND p.job_id=NEW.job_id
        AND p.participant_workspace_id=NEW.participant_workspace_id AND p.state='ACTIVE' AND p.share_version=NEW.expected_version))
 OR (NEW.action IN ('ADD','REACTIVATE') AND (SELECT count(*) FROM cross_company_participation p
      WHERE p.primary_workspace_id=NEW.primary_workspace_id AND p.job_id=NEW.job_id AND p.state='ACTIVE')>=2)
 OR (NEW.action IN ('ADD','REACTIVATE') AND EXISTS(SELECT 1 FROM compliance_jobs j
      WHERE j.workspace_id=NEW.primary_workspace_id AND j.id=NEW.job_id AND j.status IN ('CANCELLED','COMPLETED')))
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_VERSION_OR_CAPACITY_CONFLICT'); END;

CREATE TRIGGER cross_company_commands_no_update BEFORE UPDATE ON cross_company_commands
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER cross_company_commands_no_delete BEFORE DELETE ON cross_company_commands
BEGIN SELECT RAISE(ABORT,'CROSS_COMPANY_HISTORY_IMMUTABLE'); END;
