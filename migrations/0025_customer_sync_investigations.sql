-- Provisional migration 0025: disposable testing only pending retention review.
-- Preserve all existing customer records and synchronization logs.
CREATE TABLE customer_sync_investigations (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  sync_log_id TEXT NOT NULL REFERENCES customer_myob_sync_log(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome = 'UNRESOLVED'),
  evidence_reference TEXT NOT NULL CHECK(length(trim(evidence_reference)) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL
);
CREATE INDEX customer_sync_investigations_lookup ON customer_sync_investigations(workspace_id, customer_id, created_at);
CREATE TRIGGER customer_sync_investigations_scope BEFORE INSERT ON customer_sync_investigations
WHEN NOT EXISTS (SELECT 1 FROM customers c JOIN customer_myob_sync_log l ON l.customer_id=c.id AND l.workspace_id=c.workspace_id
 WHERE c.id=NEW.customer_id AND c.workspace_id=NEW.workspace_id AND l.id=NEW.sync_log_id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_SCOPE_MISMATCH'); END;
CREATE TRIGGER customer_sync_investigations_no_replace BEFORE INSERT ON customer_sync_investigations
WHEN EXISTS (SELECT 1 FROM customer_sync_investigations WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_EXISTS'); END;
CREATE TRIGGER customer_sync_investigations_no_update BEFORE UPDATE ON customer_sync_investigations
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_IMMUTABLE'); END;
CREATE TRIGGER customer_sync_investigations_no_delete BEFORE DELETE ON customer_sync_investigations
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_IMMUTABLE'); END;
-- Provisional local-test guards; parent retention is not approved for release.
CREATE TRIGGER customer_sync_investigations_customer_scope_update BEFORE UPDATE OF id, workspace_id ON customers
WHEN (NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id)
 AND EXISTS (SELECT 1 FROM customer_sync_investigations i WHERE i.customer_id=OLD.id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_SCOPE_IMMUTABLE'); END;
CREATE TRIGGER customer_sync_investigations_log_identity_update BEFORE UPDATE OF id, workspace_id, customer_id, idempotency_key, operation, actor_user_id, request_id, detail, created_at, is_sandbox ON customer_myob_sync_log
WHEN (NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.customer_id IS NOT OLD.customer_id
 OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.operation IS NOT OLD.operation
 OR NEW.actor_user_id IS NOT OLD.actor_user_id OR NEW.request_id IS NOT OLD.request_id OR NEW.detail IS NOT OLD.detail
 OR NEW.created_at IS NOT OLD.created_at OR NEW.is_sandbox IS NOT OLD.is_sandbox)
 AND EXISTS (SELECT 1 FROM customer_sync_investigations i WHERE i.sync_log_id=OLD.id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_LOG_IMMUTABLE'); END;
CREATE TRIGGER customer_sync_investigations_customer_no_replace BEFORE INSERT ON customers
WHEN EXISTS (SELECT 1 FROM customer_sync_investigations i WHERE i.customer_id=NEW.id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_PARENT_EXISTS'); END;
CREATE TRIGGER customer_sync_investigations_log_no_replace BEFORE INSERT ON customer_myob_sync_log
WHEN EXISTS (SELECT 1 FROM customer_sync_investigations i WHERE i.sync_log_id=NEW.id)
BEGIN SELECT RAISE(ABORT, 'CUSTOMER_INVESTIGATION_PARENT_EXISTS'); END;
