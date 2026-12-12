-- Proposed target: migrations/0027_persistent_communications.sql
-- Requires independently approved 0026. No automatic delivery or historical backfill.
CREATE TABLE communication_policies (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('REVIEW','REMINDER','CERTIFICATE')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  delay_seconds INTEGER,
  timezone TEXT,
  template_revision_id TEXT REFERENCES template_revisions(id),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
  PRIMARY KEY(workspace_id, kind),
  CHECK((kind = 'CERTIFICATE' AND delay_seconds IS NULL) OR
        (kind IN ('REVIEW','REMINDER') AND delay_seconds IS NOT NULL AND delay_seconds > 0)),
  CHECK(enabled = 0 OR (timezone IS NOT NULL AND template_revision_id IS NOT NULL))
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

CREATE UNIQUE INDEX communication_one_review_per_job
  ON communication_operations(workspace_id, job_id) WHERE kind = 'REVIEW';
CREATE UNIQUE INDEX communication_one_reminder_per_visit_version
  ON communication_operations(workspace_id, visit_id, visit_version) WHERE kind = 'REMINDER';
CREATE UNIQUE INDEX communication_one_certificate_per_recipient
  ON communication_operations(workspace_id, job_id, artifact_id, recipient_email) WHERE kind = 'CERTIFICATE';
CREATE INDEX communication_due ON communication_operations(state, due_at_ms, workspace_id, operation_id);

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
CREATE TRIGGER communication_audit_no_update BEFORE UPDATE ON communication_audit_events
BEGIN SELECT RAISE(ABORT, 'communication audit is append-only'); END;
CREATE TRIGGER communication_audit_no_delete BEFORE DELETE ON communication_audit_events
BEGIN SELECT RAISE(ABORT, 'communication audit is append-only'); END;
