CREATE TABLE compliance_signer_grant_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL CHECK(event_type IN ('GRANTED','REVOKED')),
  occurred_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id,revision_id) REFERENCES form_revisions(workspace_id,id)
);
CREATE INDEX compliance_signer_grant_events_scope
  ON compliance_signer_grant_events(workspace_id,revision_id,target_user_id,occurred_at,event_id);
CREATE TRIGGER compliance_signer_grant_events_no_update
BEFORE UPDATE ON compliance_signer_grant_events
BEGIN SELECT RAISE(ABORT,'SIGNER_GRANT_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER compliance_signer_grant_events_no_duplicate_insert
BEFORE INSERT ON compliance_signer_grant_events
WHEN EXISTS (SELECT 1 FROM compliance_signer_grant_events WHERE event_id=NEW.event_id)
BEGIN SELECT RAISE(ABORT,'SIGNER_GRANT_AUDIT_IMMUTABLE'); END;
CREATE TRIGGER compliance_signer_grant_events_no_delete
BEFORE DELETE ON compliance_signer_grant_events
BEGIN SELECT RAISE(ABORT,'SIGNER_GRANT_AUDIT_IMMUTABLE'); END;