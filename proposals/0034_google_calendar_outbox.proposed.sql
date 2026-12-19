-- PROPOSAL ONLY: local disposable verification only; not registered or applied.
-- No historical appointment backfill. New visit/job state changes enqueue atomically.
CREATE TABLE calendar_sync_outbox (
  workspace_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  visit_version INTEGER NOT NULL CHECK(visit_version >= 1),
  action TEXT NOT NULL CHECK(action IN ('UPSERT','CANCEL')),
  state TEXT NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','CLAIMED','DELIVERED','UNCERTAIN','FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  available_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(available_at_ms >= 0),
  claim_token TEXT,
  provider_event_id TEXT,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
  PRIMARY KEY(workspace_id, visit_id),
  FOREIGN KEY(workspace_id, visit_id, visit_version)
    REFERENCES compliance_visit_events(workspace_id, visit_id, version),
  CHECK((state='CLAIMED') = (claim_token IS NOT NULL))
);

CREATE INDEX calendar_sync_outbox_due
  ON calendar_sync_outbox(state, available_at_ms, workspace_id, visit_id);

CREATE TABLE calendar_sync_receipts (
  workspace_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  visit_version INTEGER NOT NULL CHECK(visit_version >= 1),
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  outcome TEXT NOT NULL CHECK(outcome IN ('DELIVERED','UNCERTAIN','FAILED')),
  provider_event_id TEXT NOT NULL,
  error_code TEXT,
  attempted_at_ms INTEGER NOT NULL CHECK(attempted_at_ms >= 0),
  completed_at_ms INTEGER CHECK(completed_at_ms >= attempted_at_ms),
  PRIMARY KEY(workspace_id, visit_id, visit_version, attempt),
  FOREIGN KEY(workspace_id, visit_id, visit_version)
    REFERENCES compliance_visit_events(workspace_id, visit_id, version)
);

CREATE TRIGGER calendar_sync_enqueue_visit
AFTER INSERT ON compliance_visit_events
BEGIN
  INSERT INTO calendar_sync_outbox(workspace_id,visit_id,visit_version,action,state,available_at_ms)
  VALUES(NEW.workspace_id,NEW.visit_id,NEW.version,
    CASE WHEN NEW.status='CANCELLED' THEN 'CANCEL' ELSE 'UPSERT' END,'QUEUED',0)
  ON CONFLICT(workspace_id,visit_id) DO UPDATE SET
    visit_version=excluded.visit_version, action=excluded.action, state='QUEUED',
    attempt_count=0, available_at_ms=0, claim_token=NULL, last_error_code=NULL,
    updated_at_ms=(unixepoch('subsec') * 1000);
END;

CREATE TRIGGER calendar_sync_enqueue_closed_job
AFTER UPDATE OF status ON compliance_jobs
WHEN OLD.status<>NEW.status AND NEW.status IN ('CANCELLED','COMPLETED')
BEGIN
  INSERT INTO calendar_sync_outbox(workspace_id,visit_id,visit_version,action,state,available_at_ms)
  SELECT v.workspace_id,v.visit_id,v.version,'CANCEL','QUEUED',0
  FROM compliance_visit_events v
  WHERE v.workspace_id=NEW.workspace_id AND v.job_id=NEW.id
    AND v.status='SCHEDULED'
    AND v.version=(SELECT max(h.version) FROM compliance_visit_events h
      WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)
  ON CONFLICT(workspace_id,visit_id) DO UPDATE SET
    visit_version=excluded.visit_version, action='CANCEL', state='QUEUED',
    attempt_count=0, available_at_ms=0, claim_token=NULL, last_error_code=NULL,
    updated_at_ms=(unixepoch('subsec') * 1000);
END;
