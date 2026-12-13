import type { D1Database } from '../../../db/d1.ts';
import { actorBindings, assertAccountingModeReady, calculateDraft, invoicePolicy, InvoiceProblem, membershipGuard, providerIdentityMatches,
  type Actor, type InvoiceDependencies, type InvoiceRow, type Snapshot } from './repository.ts';
import { billingStorageReady } from '../billingCustomer.ts';

const rejectionProofs = new Set(['MYOB_HTTP_400_SERIALIZATION','MYOB_HTTP_400_REQUIRED','MYOB_HTTP_400_NOT_FOUND']);

export function hasInvoiceRejectionProof(row: Pick<InvoiceRow, 'status' | 'submission_proof'>) {
  return row.status === 'REJECTED' && row.submission_proof !== null && rejectionProofs.has(row.submission_proof);
}

export async function invoiceRecoveryReason(request: Request) {
  const invalid = new InvoiceProblem('INVOICE_RECOVERY_REASON_REQUIRED', 400);
  if (!request.body || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) throw invalid;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let bytes = 0;
  let data = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 4096) {
        void reader.cancel().catch(() => undefined);
        throw invalid;
      }
      data += decoder.decode(chunk.value,{stream:true});
    }
    const body = JSON.parse(data + decoder.decode());
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || typeof body.reason !== 'string') throw invalid;
    const reason = body.reason.trim();
    if (reason.length < 1 || reason.length > 500 || /[\u0000-\u001f\u007f]/u.test(reason)) throw invalid;
    return reason;
  } catch {
    throw invalid;
  } finally {
    reader.releaseLock();
  }
}

export async function recoverRejectedInvoice(db: D1Database, row: InvoiceRow, actor: Actor,
  dependencies: InvoiceDependencies, reason: string, now: Date) {
  assertAccountingModeReady(dependencies);
  if (!hasInvoiceRejectionProof(row)) throw new InvoiceProblem('INVOICE_RECOVERY_NOT_AVAILABLE', 409);
  const {source,config,identity,quote,priceVersion,snapshot} =
    await calculateDraft(db, row.workspace_id, row.job_id, dependencies, now);
  const original = JSON.parse(row.snapshot_json) as Snapshot;
  if (source.customer_id !== row.customer_id || source.policy_id !== row.job_policy_id || (quote?.id ?? null) !== row.quote_id ||
      snapshot.brand !== original.brand ||
      !providerIdentityMatches(row, identity, dependencies.provider.mode)) {
    throw new InvoiceProblem('INVOICE_RECOVERY_IDENTITY_CHANGED', 409);
  }
  const saved = await db.prepare(`UPDATE accounting_invoices SET status='DRAFT',
    configuration_version=?, direct_price_version=?, snapshot_json=?,
    financial_revision=financial_revision+1, recovery_reason=?, submission_proof=NULL,
    claimed_at=NULL, issue_code=NULL, version=version+1, updated_at=?, updated_by=?
    WHERE workspace_id=? AND job_id=? AND id=? AND version=? AND status='REJECTED' AND submission_proof=?
      AND ${membershipGuard}
      AND EXISTS(SELECT 1 FROM accounting_invoice_policy p JOIN legal_issuers l
        ON l.workspace_id=p.workspace_id AND l.id=p.legal_issuer_id AND l.version=p.legal_issuer_version
        AND replace(l.abn,' ','')=p.issuer_abn
        WHERE p.workspace_id=accounting_invoices.workspace_id AND p.enabled=1 AND p.version=?)
    RETURNING *`).bind(config.version, priceVersion, JSON.stringify(snapshot), reason, now.toISOString(), actor.userId,
      row.workspace_id, row.job_id, row.id, row.version, row.submission_proof,
      ...actorBindings(row.workspace_id, actor), config.version).first<InvoiceRow>();
  if (!saved) throw new InvoiceProblem('INVOICE_VERSION_CHANGED', 412);
  return saved;
}

async function hasOnlyDefinitiveLocalNonDispatchAttempts(db: D1Database, row: InvoiceRow) {
  const unsafe = await db.prepare(`SELECT 1 AS unsafe FROM accounting_invoice_attempts a
    LEFT JOIN accounting_invoice_attempt_outcomes o
      ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
    WHERE a.workspace_id=? AND a.invoice_id=?
      AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED'
        OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL)
    LIMIT 1`).bind(row.workspace_id, row.id).first('unsafe');
  return !unsafe;
}

export async function canRebuildStaleDraft(db: D1Database, row: InvoiceRow) {
  if (row.status !== 'DRAFT' || row.provider_receipt_json !== null ||
      !await hasOnlyDefinitiveLocalNonDispatchAttempts(db, row)) return false;
  const config = await invoicePolicy(db, row.workspace_id);
  if (!config) return false;
  if (config.version !== row.configuration_version) return true;
  if (row.direct_price_version === null) return false;
  const price = await db.prepare(`SELECT version,enabled FROM accounting_direct_prices
    WHERE workspace_id=? AND job_policy_id=?`).bind(row.workspace_id,row.job_policy_id)
    .first<{version:number;enabled:number}>();
  return Boolean(price?.enabled === 1 && price.version !== row.direct_price_version);
}

export async function rebuildStaleDraft(db: D1Database, row: InvoiceRow, actor: Actor,
  dependencies: InvoiceDependencies, reason: string, now: Date) {
  assertAccountingModeReady(dependencies);
  if (row.status !== 'DRAFT' || row.provider_receipt_json !== null ||
      !await hasOnlyDefinitiveLocalNonDispatchAttempts(db, row)) {
    throw new InvoiceProblem('INVOICE_REBUILD_NOT_AVAILABLE', 409);
  }
  const {source,config,identity,quote,priceVersion,snapshot} =
    await calculateDraft(db,row.workspace_id,row.job_id,dependencies,now);
  const original = JSON.parse(row.snapshot_json) as Snapshot;
  if (source.customer_id !== row.customer_id || source.policy_id !== row.job_policy_id ||
      (quote?.id ?? null) !== row.quote_id || snapshot.brand !== original.brand ||
      !providerIdentityMatches(row,identity,dependencies.provider.mode)) {
    throw new InvoiceProblem('INVOICE_REBUILD_IDENTITY_CHANGED', 409);
  }
  if (config.version === row.configuration_version && priceVersion === row.direct_price_version) {
    throw new InvoiceProblem('INVOICE_REBUILD_NOT_STALE', 409);
  }

  const billingGuard = await billingStorageReady(db)
    ? `EXISTS(SELECT 1 FROM accounting_job_billing_customer b
      WHERE b.workspace_id=accounting_invoices.workspace_id AND b.job_id=accounting_invoices.job_id
      AND b.state='LINKED' AND b.customer_id=accounting_invoices.customer_id)`
    : `EXISTS(SELECT 1 FROM compliance_jobs j LEFT JOIN website_enquiries e ON e.workspace_id=j.workspace_id
      AND e.converted_job_id=j.id AND e.status='CONVERTED_TO_JOB'
      JOIN job_types t ON t.id=j.job_type_id AND t.workspace_id=j.workspace_id
      JOIN customer_brand_affiliations a ON a.workspace_id=j.workspace_id AND a.customer_id=accounting_invoices.customer_id AND a.brand_id=t.brand_id
      WHERE j.workspace_id=accounting_invoices.workspace_id AND j.id=accounting_invoices.job_id AND j.status='COMPLETED'
        AND (accounting_invoices.quote_id IS NOT NULL AND e.id IS NULL OR e.matched_customer_id=accounting_invoices.customer_id)
        AND (SELECT count(*) FROM website_enquiries links WHERE links.workspace_id=j.workspace_id
          AND links.converted_job_id=j.id AND links.status='CONVERTED_TO_JOB')<=1)`;
  const currentPrice = snapshot.lines[0];
  const saved = await db.prepare(`UPDATE accounting_invoices SET status='DRAFT',
    configuration_version=?,direct_price_version=?,snapshot_json=?,financial_revision=financial_revision+1,
    recovery_reason=?,submission_proof=NULL,claimed_at=NULL,issue_code=NULL,version=version+1,updated_at=?,updated_by=?
    WHERE workspace_id=? AND job_id=? AND id=? AND version=? AND status='DRAFT'
      AND provider_receipt_json IS NULL AND customer_id=? AND company_guid=? AND customer_uid=?
      AND provider_mode=? AND quote_id IS ? AND job_policy_id=?
      AND (accounting_invoices.configuration_version IS NOT ? OR accounting_invoices.direct_price_version IS NOT ?)
      AND ${membershipGuard}
      AND EXISTS(SELECT 1 FROM accounting_invoice_policy p JOIN legal_issuers l
        ON l.workspace_id=p.workspace_id AND l.id=p.legal_issuer_id AND l.version=p.legal_issuer_version
          AND replace(l.abn,' ','')=p.issuer_abn
        WHERE p.workspace_id=accounting_invoices.workspace_id AND p.enabled=1
          AND p.version=? AND p.legal_issuer_version=? AND lower(p.company_guid)=lower(?))
      AND ${billingGuard}
      AND EXISTS(SELECT 1 FROM compliance_jobs j JOIN job_types t
        ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
        WHERE j.workspace_id=accounting_invoices.workspace_id AND j.id=accounting_invoices.job_id
          AND j.status='COMPLETED' AND j.policy_id=accounting_invoices.job_policy_id
          AND t.brand_id=json_extract(?, '$.brand'))
      AND ((accounting_invoices.quote_id IS NULL AND NOT EXISTS(SELECT 1 FROM quotations q
            WHERE q.workspace_id=accounting_invoices.workspace_id AND q.job_id=accounting_invoices.job_id))
        OR EXISTS(SELECT 1 FROM quotations q WHERE q.workspace_id=accounting_invoices.workspace_id
          AND q.id=accounting_invoices.quote_id AND q.job_id=accounting_invoices.job_id
          AND q.customer_id=accounting_invoices.customer_id
          AND q.brand_id=json_extract(?, '$.brand') AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL
          AND q.subtotal_cents=? AND q.gst_cents=? AND q.total_cents=?
          AND NOT EXISTS(SELECT 1 FROM quotations other WHERE other.workspace_id=q.workspace_id AND other.job_id=q.job_id
            AND other.id<>q.id AND other.acceptance_status='ACCEPTED' AND other.accepted_at IS NOT NULL)))
      AND (accounting_invoices.direct_price_version IS NULL OR EXISTS(
        SELECT 1 FROM accounting_direct_prices p WHERE p.workspace_id=accounting_invoices.workspace_id
          AND p.job_policy_id=accounting_invoices.job_policy_id AND p.enabled=1 AND p.version=?
          AND p.description=? AND p.unit_cents=? AND p.tax_treatment=?))
      AND (accounting_invoices.provider_mode='synthetic' OR EXISTS(
        SELECT 1 FROM myob_customer_links l JOIN myob_sandbox_connections c
          ON c.workspace_id=l.workspace_id AND c.company_guid=l.company_guid
        JOIN customers a ON a.workspace_id=l.workspace_id AND a.id=l.customer_id
        WHERE l.workspace_id=accounting_invoices.workspace_id AND l.customer_id=accounting_invoices.customer_id
          AND l.company_guid=accounting_invoices.company_guid AND l.provider_uid=accounting_invoices.customer_uid
          AND c.status='CONNECTED' AND c.sales_scope=1 AND a.version=l.customer_version
          AND a.sync_status='SYNCED' AND a.myob_customer_id=l.provider_uid))
      AND NOT EXISTS(SELECT 1 FROM accounting_invoice_attempts a
        LEFT JOIN accounting_invoice_attempt_outcomes o
          ON o.workspace_id=a.workspace_id AND o.invoice_id=a.invoice_id AND o.claim_version=a.claim_version
        WHERE a.workspace_id=accounting_invoices.workspace_id AND a.invoice_id=accounting_invoices.id
          AND (o.claim_version IS NULL OR o.outcome IS NOT 'NOT_DISPATCHED'
            OR o.proof IS NOT 'LOCAL_NO_REQUEST' OR o.issue_code IS NULL))
    RETURNING *`).bind(config.version,priceVersion,JSON.stringify(snapshot),reason,now.toISOString(),actor.userId,
      row.workspace_id,row.job_id,row.id,row.version,row.customer_id,row.company_guid,row.customer_uid,
      row.provider_mode,row.quote_id,row.job_policy_id,config.version,priceVersion,
      ...actorBindings(row.workspace_id,actor),config.version,config.legal_issuer_version,config.company_guid,
      JSON.stringify(snapshot),JSON.stringify(snapshot),snapshot.subtotalMinor,snapshot.taxMinor,snapshot.totalMinor,
      priceVersion,currentPrice?.description ?? null,currentPrice?.unitAmountMinor ?? null,currentPrice?.taxTreatment ?? null)
    .first<InvoiceRow>();
  if (!saved) {
    const current = await db.prepare('SELECT version,status FROM accounting_invoices WHERE workspace_id=? AND job_id=? AND id=?')
      .bind(row.workspace_id,row.job_id,row.id).first<{version:number;status:string}>();
    if (!current) throw new InvoiceProblem('INVOICE_DRAFT_REQUIRED',404);
    if (current.version !== row.version) throw new InvoiceProblem('INVOICE_VERSION_CHANGED',412);
    const access = await db.prepare(`SELECT 1 WHERE ${membershipGuard}`)
      .bind(...actorBindings(row.workspace_id,actor)).first();
    if (!access) throw new InvoiceProblem('ACTION_DENIED',403);
    throw new InvoiceProblem('INVOICE_REBUILD_INPUTS_CHANGED',409);
  }
  return saved;
}
