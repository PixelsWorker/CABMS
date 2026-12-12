-- Approval candidate for migrations/0026_enquiry_acknowledgement_operations.sql.
-- Apply only after reviewing the 0025 chain and the companion Worker changes.
CREATE TABLE website_enquiry_intake_keys (
  workspace_id TEXT NOT NULL,
  intake_channel TEXT NOT NULL CHECK(intake_channel IN ('PUBLIC_FORM', 'STAFF_MANUAL')),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 128),
  enquiry_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(workspace_id, intake_channel, idempotency_key),
  FOREIGN KEY(workspace_id, enquiry_id) REFERENCES website_enquiries(workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX ux_enquiry_ack_delivery_workspace ON email_deliveries(workspace_id, id);

CREATE TABLE website_enquiry_acknowledgement_operations (
  workspace_id TEXT NOT NULL,
  enquiry_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('QUEUED','CLAIMED','SENT','SANDBOX_SIMULATED','FAILED','UNCERTAIN','SKIPPED')),
  claim_id TEXT,
  claimed_at TEXT,
  delivery_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(workspace_id, enquiry_id),
  UNIQUE(workspace_id, delivery_id),
  FOREIGN KEY(workspace_id, enquiry_id) REFERENCES website_enquiries(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id, delivery_id) REFERENCES email_deliveries(workspace_id, id),
  CHECK((claim_id IS NULL) = (claimed_at IS NULL)),
  CHECK(state <> 'CLAIMED' OR claim_id IS NOT NULL)
);

CREATE INDEX idx_enquiry_ack_recovery
  ON website_enquiry_acknowledgement_operations(workspace_id, state, updated_at);

INSERT INTO website_enquiry_acknowledgement_operations
  (workspace_id, enquiry_id, state, updated_at)
SELECT workspace_id, id,
       CASE WHEN acknowledgement_status = 'PENDING' THEN 'UNCERTAIN' ELSE acknowledgement_status END,
       updated_at
FROM website_enquiries;
