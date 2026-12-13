-- PROPOSAL ONLY. Do not apply until exact migration and inventory approval.
-- Additive forward migration: 0032_accounting_invoice_draft_rebuild.sql
-- Recreates the invoice transition guard; it does not rewrite rows or history.
DROP TRIGGER accounting_invoice_update;
CREATE TRIGGER accounting_invoice_update BEFORE UPDATE ON accounting_invoices
WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.job_id IS NOT OLD.job_id
 OR NEW.customer_id IS NOT OLD.customer_id OR NEW.quote_id IS NOT OLD.quote_id OR NEW.provider_mode IS NOT OLD.provider_mode
 OR NEW.company_guid IS NOT OLD.company_guid OR NEW.customer_uid IS NOT OLD.customer_uid OR NEW.reference IS NOT OLD.reference
 OR NEW.job_policy_id IS NOT OLD.job_policy_id OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR json_extract(NEW.snapshot_json,'$.brand') IS NOT json_extract(OLD.snapshot_json,'$.brand')
 OR (NOT (
      (OLD.status='REJECTED' AND NEW.status='DRAFT')
      OR (OLD.status='DRAFT' AND NEW.status='DRAFT'
        AND NEW.financial_revision=OLD.financial_revision+1 AND NEW.recovery_reason IS NOT NULL
        AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL AND NEW.claimed_at IS NULL
        AND (NEW.configuration_version IS NOT OLD.configuration_version
          OR NEW.direct_price_version IS NOT OLD.direct_price_version)
        AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
        AND NOT EXISTS(
          SELECT 1 FROM accounting_invoice_attempts a
          LEFT JOIN accounting_invoice_attempt_outcomes o
            ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
          WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
            AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)
        )
      )
    ) AND (
     NEW.configuration_version IS NOT OLD.configuration_version OR NEW.direct_price_version IS NOT OLD.direct_price_version
     OR NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.financial_revision IS NOT OLD.financial_revision
     OR NEW.recovery_reason IS NOT OLD.recovery_reason))
 OR NOT (
    (OLD.status='DRAFT' AND NEW.status='SUBMITTING' AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL)
    OR (OLD.status='SUBMITTING' AND NEW.status='DRAFT' AND NEW.submission_proof IS 'LOCAL_NO_REQUEST' AND NEW.issue_code IS NOT NULL)
    OR (OLD.status='SUBMITTING' AND NEW.status='REJECTED' AND NEW.claimed_at IS OLD.claimed_at
      AND NEW.submission_proof IS NOT NULL AND NEW.submission_proof IN ('MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND')
      AND NEW.issue_code IS 'INVALID_REQUEST')
    OR (OLD.status='REJECTED' AND NEW.status='DRAFT' AND NEW.claimed_at IS NULL
      AND NEW.financial_revision=OLD.financial_revision+1 AND NEW.recovery_reason IS NOT NULL
      AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL
      AND EXISTS(SELECT 1 FROM accounting_invoice_attempt_outcomes o
        WHERE o.workspace_id=OLD.workspace_id AND o.invoice_id=OLD.id AND o.claim_version=OLD.version-1
          AND o.outcome='REJECTED' AND o.proof=OLD.submission_proof)
      AND NOT EXISTS(SELECT 1 FROM accounting_invoice_attempts a LEFT JOIN accounting_invoice_attempt_outcomes o
        ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id AND o.claim_version IS NULL))
    OR (OLD.status='DRAFT' AND NEW.status='DRAFT'
      AND NEW.claimed_at IS NULL AND NEW.financial_revision=OLD.financial_revision+1
      AND NEW.recovery_reason IS NOT NULL AND NEW.submission_proof IS NULL AND NEW.issue_code IS NULL
      AND (NEW.configuration_version IS NOT OLD.configuration_version
        OR NEW.direct_price_version IS NOT OLD.direct_price_version)
      AND OLD.provider_receipt_json IS NULL AND NEW.provider_receipt_json IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM accounting_invoice_attempts a
        LEFT JOIN accounting_invoice_attempt_outcomes o
          ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=OLD.workspace_id AND a.invoice_id=OLD.id
          AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED' OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)
      ))
    OR (OLD.status='SUBMITTING' AND NEW.status IN ('ISSUED','UNCERTAIN')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='UNCERTAIN' AND NEW.status IN ('UNCERTAIN','ISSUED')
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL)
    OR (OLD.status='ISSUED' AND NEW.status='ISSUED'
      AND NEW.claimed_at IS OLD.claimed_at AND NEW.submission_proof IS NULL
      AND json_extract(NEW.provider_receipt_json,'$.uid') IS json_extract(OLD.provider_receipt_json,'$.uid')))
BEGIN SELECT RAISE(ABORT,'INVOICE_TRANSITION_INVALID'); END;

