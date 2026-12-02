-- WP03: durable quotation dispatch identity and audited reconciliation.
-- Existing quotations, links, delivery records and unresolved claims are not rewritten.
CREATE TABLE quotation_dispatch_operations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  quote_id TEXT NOT NULL REFERENCES quotations(id),
  operation_id TEXT NOT NULL CHECK(length(operation_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK(action IN ('SEND','RESEND')),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  delivery_id TEXT REFERENCES email_deliveries(id),
  phase TEXT NOT NULL CHECK(phase IN ('CLAIMED','DISPATCHING','SENT','FAILED','UNCERTAIN')),
  transport TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, quote_id, operation_id)
);
CREATE UNIQUE INDEX quotation_dispatch_one_unresolved
  ON quotation_dispatch_operations(workspace_id, quote_id)
  WHERE phase IN ('CLAIMED','DISPATCHING','UNCERTAIN');
CREATE UNIQUE INDEX quotation_dispatch_delivery_unique
  ON quotation_dispatch_operations(delivery_id) WHERE delivery_id IS NOT NULL;
CREATE TRIGGER quotation_dispatch_no_replace BEFORE INSERT ON quotation_dispatch_operations
WHEN EXISTS (SELECT 1 FROM quotation_dispatch_operations o
  WHERE (o.workspace_id=NEW.workspace_id AND o.quote_id=NEW.quote_id AND o.operation_id=NEW.operation_id)
     OR (NEW.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND o.workspace_id=NEW.workspace_id AND o.quote_id=NEW.quote_id AND o.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN'))
     OR (NEW.delivery_id IS NOT NULL AND o.delivery_id=NEW.delivery_id))
BEGIN SELECT RAISE(ABORT, 'DISPATCH_OPERATION_EXISTS'); END;
CREATE TRIGGER quotation_dispatch_quote_scope BEFORE INSERT ON quotation_dispatch_operations
WHEN NOT EXISTS (SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'QUOTATION_SCOPE_MISMATCH'); END;
CREATE TRIGGER quotation_dispatch_identity_immutable BEFORE UPDATE ON quotation_dispatch_operations
WHEN NEW.workspace_id<>OLD.workspace_id OR NEW.quote_id<>OLD.quote_id OR NEW.operation_id<>OLD.operation_id
 OR NEW.action<>OLD.action OR NEW.payload_hash<>OLD.payload_hash OR NEW.actor_user_id<>OLD.actor_user_id
 OR NEW.request_id<>OLD.request_id OR NEW.created_at<>OLD.created_at
BEGIN SELECT RAISE(ABORT, 'DISPATCH_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER quotation_dispatch_delivery_scope_insert BEFORE INSERT ON quotation_dispatch_operations
WHEN NEW.delivery_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=NEW.delivery_id AND d.workspace_id=NEW.workspace_id AND d.category='QUOTE' AND d.request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_DELIVERY_SCOPE_MISMATCH'); END;
CREATE TRIGGER quotation_dispatch_delivery_scope_update BEFORE UPDATE OF delivery_id ON quotation_dispatch_operations
WHEN NEW.delivery_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=NEW.delivery_id AND d.workspace_id=NEW.workspace_id AND d.category='QUOTE' AND d.request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_DELIVERY_SCOPE_MISMATCH'); END;
CREATE TABLE quotation_dispatch_reconciliations (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  quote_id TEXT NOT NULL REFERENCES quotations(id),
  operation_id TEXT,
  historical_reference TEXT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('SENT','FAILED','UNRESOLVED')),
  evidence_reference TEXT NOT NULL CHECK(length(trim(evidence_reference)) > 0),
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK((operation_id IS NOT NULL) <> (historical_reference IS NOT NULL)),
  FOREIGN KEY(workspace_id,quote_id,operation_id) REFERENCES quotation_dispatch_operations(workspace_id,quote_id,operation_id)
);
CREATE TRIGGER quotation_reconciliation_scope BEFORE INSERT ON quotation_dispatch_reconciliations
WHEN NOT EXISTS (SELECT 1 FROM quotations q WHERE q.id=NEW.quote_id AND q.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT, 'QUOTATION_SCOPE_MISMATCH'); END;
CREATE TRIGGER quotation_reconciliation_no_replace BEFORE INSERT ON quotation_dispatch_reconciliations
WHEN EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_EXISTS'); END;
CREATE TRIGGER quotation_reconciliation_no_update BEFORE UPDATE ON quotation_dispatch_reconciliations
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_IMMUTABLE'); END;
CREATE TRIGGER quotation_reconciliation_no_delete BEFORE DELETE ON quotation_dispatch_reconciliations
BEGIN SELECT RAISE(ABORT, 'RECONCILIATION_IMMUTABLE'); END;
CREATE TRIGGER quotation_dispatch_no_delete BEFORE DELETE ON quotation_dispatch_operations
BEGIN SELECT RAISE(ABORT, 'DISPATCH_OPERATION_IMMUTABLE'); END;
CREATE TRIGGER quotation_dispatch_terminal_receipt_immutable BEFORE UPDATE ON quotation_dispatch_operations
WHEN OLD.phase IN ('SENT','FAILED') AND (NEW.phase IS NOT OLD.phase OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.transport IS NOT OLD.transport)
BEGIN SELECT RAISE(ABORT, 'DISPATCH_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER quotation_dispatch_phase_guard BEFORE UPDATE OF phase ON quotation_dispatch_operations
WHEN NEW.phase <> OLD.phase AND NOT (
  (OLD.phase='CLAIMED' AND NEW.phase IN ('DISPATCHING','UNCERTAIN')) OR
  (OLD.phase='DISPATCHING' AND NEW.phase IN ('SENT','FAILED','UNCERTAIN')) OR
  (OLD.phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND NEW.phase IN ('SENT','FAILED')
    AND (OLD.phase <> 'CLAIMED' OR NEW.phase <> 'SENT')
    AND EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations r
      WHERE r.workspace_id=OLD.workspace_id AND r.quote_id=OLD.quote_id
        AND r.operation_id=OLD.operation_id AND r.outcome=NEW.phase))
)
BEGIN SELECT RAISE(ABORT, 'INVALID_DISPATCH_PHASE'); END;
