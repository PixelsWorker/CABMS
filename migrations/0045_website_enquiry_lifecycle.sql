-- Additive owner lifecycle state and immutable lifecycle events for website enquiries.
CREATE TABLE website_enquiry_lifecycle_state (
  workspace_id TEXT NOT NULL,
  enquiry_id TEXT NOT NULL,
  archived_at TEXT,
  archived_by_user_id TEXT,
  PRIMARY KEY (workspace_id, enquiry_id),
  FOREIGN KEY (workspace_id, enquiry_id) REFERENCES website_enquiries(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE website_enquiry_lifecycle_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  enquiry_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('ARCHIVED', 'RESTORED')),
  actor_user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  old_state_json TEXT NOT NULL CHECK (json_valid(old_state_json)),
  new_state_json TEXT NOT NULL CHECK (json_valid(new_state_json)),
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id, enquiry_id) REFERENCES website_enquiries(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE website_enquiry_lifecycle_batch_assertions (
  assertion_id TEXT PRIMARY KEY,
  state_changed INTEGER NOT NULL DEFAULT 0 CHECK (state_changed IN (0,1)),
  audit_inserted INTEGER NOT NULL DEFAULT 1 CHECK (audit_inserted IN (0,1)),
  CHECK (state_changed = 0 OR audit_inserted = 1)
);

CREATE INDEX website_enquiry_lifecycle_events_scope
  ON website_enquiry_lifecycle_events(workspace_id, enquiry_id, created_at);

CREATE TRIGGER website_enquiry_lifecycle_events_no_update
BEFORE UPDATE ON website_enquiry_lifecycle_events
BEGIN
  SELECT RAISE(ABORT, 'WEBSITE_ENQUIRY_LIFECYCLE_EVENT_IMMUTABLE');
END;

CREATE TRIGGER website_enquiry_lifecycle_events_no_delete
BEFORE DELETE ON website_enquiry_lifecycle_events
BEGIN
  SELECT RAISE(ABORT, 'WEBSITE_ENQUIRY_LIFECYCLE_EVENT_IMMUTABLE');
END;
