import type { D1Database } from '../../../db/d1.ts';
import { actorBindings, assertAccountingModeReady, InvoiceProblem, invoiceRow, membershipGuard, providerIdentityMatches, requireSandboxAuthorization,
  type Actor, type InvoiceDependencies, type InvoiceRow, type Snapshot } from './repository.ts';
import type { InvoiceProviderResult } from '../provider.ts';
import { validateInvoiceReceipt, type InvoiceReceiptSnapshot } from './pricing.ts';
import { hasInvoiceRejectionProof } from './recovery.ts';
import { billingStorageReady } from '../billingCustomer.ts';

const RECONCILE_DELAY_MS = 120_000;
const providerCodes = new Set(['AUTHORIZATION_REQUIRED', 'AUTHORIZATION_FAILED', 'RATE_LIMITED', 'INVALID_INVOICE',
  'PROVIDER_REJECTED', 'PROVIDER_UNAVAILABLE', 'CONNECTION_CHANGED', 'CONFIGURATION_MISMATCH',
  'DISCONNECTED', 'EXPIRED', 'REFRESH_IN_PROGRESS', 'WRITE_DISABLED', 'CONFLICT', 'INVALID_REQUEST']);

function storedReceipt(row: InvoiceRow): InvoiceReceiptSnapshot | null {
  return row.provider_receipt_json === null ? null : JSON.parse(row.provider_receipt_json) as InvoiceReceiptSnapshot;
}

export function invoiceResponse(row: InvoiceRow, now: Date, canRebuild = false) {
  const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
  const receipt = storedReceipt(row);
  return {
    id: row.id, job_id: row.job_id, quote_id: row.quote_id, status: row.status, version: row.version,
    reference: row.reference, provider_mode: row.provider_mode, issue_date: snapshot.issueDate, due_date: receipt?.dueDate ?? snapshot.dueDate,
    financial_revision: row.financial_revision, can_recover: hasInvoiceRejectionProof(row), can_rebuild: canRebuild,
    currency: snapshot.currency, subtotal_cents: snapshot.subtotalMinor, gst_cents: snapshot.taxMinor, total_cents: snapshot.totalMinor,
    issuer_name: snapshot.issuerName, issuer_abn: snapshot.issuerAbn, customer_name: snapshot.customerName,
    lines: snapshot.lines.map(line => ({description: line.description, quantity: line.quantity, unit_amount_cents: line.unitAmountMinor,
      tax_treatment: line.taxTreatment, total_cents: line.lineTotalMinor})),
    provider_number: receipt?.number ?? null, payment_state: receipt?.paymentState ?? null,
    balance_due_cents: receipt?.balanceDueMinor ?? null, issue_code: row.issue_code,
    can_reconcile: row.status === 'UNCERTAIN' ||
      (row.status === 'SUBMITTING' && now.getTime() - Date.parse(row.claimed_at!) >= RECONCILE_DELAY_MS),
  };
}

async function checkedIdentity(db: D1Database, row: InvoiceRow, actor: Actor, dependencies: InvoiceDependencies) {
  await requireSandboxAuthorization(dependencies, row.workspace_id, row.job_id, row.customer_id);
  const identity = await dependencies.resolveCustomerIdentity(row.workspace_id, row.customer_id);
  if (!providerIdentityMatches(row, identity, dependencies.provider.mode)) throw new InvoiceProblem('MYOB_CONNECTION_CHANGED', 409);
  const access = await db.prepare(`SELECT 1 WHERE ${membershipGuard}`).bind(...actorBindings(row.workspace_id, actor)).first();
  if (!access) throw new InvoiceProblem('ACTION_DENIED', 403);
}

async function recordResult(db: D1Database, row: InvoiceRow, actor: Actor, result: InvoiceProviderResult, now: Date, claim: boolean) {
  const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
  const prior = storedReceipt(row);
  const expected = {customerUid: row.customer_uid, reference: row.reference, ...snapshot};
  let status: InvoiceRow['status'];
  let code: string | null;
  let proof: string | null = null;
  let receipt: InvoiceReceiptSnapshot | null = null;
  if (result.kind === 'confirmed' && validateInvoiceReceipt(expected, result.receipt) &&
      (!prior || prior.uid.toLowerCase() === result.receipt.uid.toLowerCase())) {
    status = 'ISSUED';
    code = null;
    const verified = result.receipt;
    receipt = {
      uid: verified.uid.toLowerCase(), customerUid: verified.customerUid.toLowerCase(), reference: verified.reference,
      rowVersion: verified.rowVersion, number: verified.number, dueDate: verified.dueDate,
      paymentState: verified.paymentState, balanceDueMinor: verified.balanceDueMinor,
      subtotalMinor: verified.subtotalMinor, taxMinor: verified.taxMinor, totalMinor: verified.totalMinor,
    };
  } else if (row.status === 'ISSUED') {
    // A failed lookup must not replace an already captured receipt or payment status.
    throw new InvoiceProblem('INVOICE_REFRESH_UNVERIFIED', 409);
  } else {
    status = 'UNCERTAIN';
    if (claim && result.kind === 'not_dispatched') {
      status = 'DRAFT';
      proof = 'LOCAL_NO_REQUEST';
    } else if (claim && result.kind === 'rejected' && result.code === 'INVALID_REQUEST' &&
      hasInvoiceRejectionProof({status: 'REJECTED', submission_proof: result.proof ?? null})) {
      status = 'REJECTED';
      proof = result.proof!;
    }
    code = result.kind === 'confirmed' ? 'RECEIPT_MISMATCH' :
      result.kind === 'not_found' ? 'RECEIPT_NOT_FOUND' :
      providerCodes.has(result.code) ? result.code : 'PROVIDER_OUTCOME_UNVERIFIED';
  }
  await db.prepare(`UPDATE accounting_invoices SET status=?,issue_code=?,provider_receipt_json=?,updated_at=?,
    claimed_at=CASE WHEN ?='DRAFT' THEN NULL ELSE claimed_at END, submission_proof=?,
    updated_by=?,version=version+1 WHERE workspace_id=? AND job_id=? AND id=? AND version=? AND status=?`)
    .bind(status, code, receipt ? JSON.stringify(receipt) : null, now.toISOString(), status, proof, actor.userId,
      row.workspace_id, row.job_id, row.id, row.version, row.status).run();
  // If the provider accepted while the local write failed, no retry is permitted. Recovery is lookup-only.
  return await invoiceRow(db, row.workspace_id, row.job_id) ?? row;
}

export async function issueInvoice(db: D1Database, row: InvoiceRow, actor: Actor, dependencies: InvoiceDependencies, now: Date) {
  assertAccountingModeReady(dependencies);
  if (row.status !== 'DRAFT') return row;
  await checkedIdentity(db, row, actor, dependencies);
  // A refresh failure before dispatch must leave the existing draft available.
  await dependencies.prepareIssue?.();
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
  const current = await db.prepare(`UPDATE accounting_invoices SET status='SUBMITTING',claimed_at=?,updated_at=?,submission_proof=NULL,issue_code=NULL,
    updated_by=?,version=version+1 WHERE workspace_id=? AND job_id=? AND id=? AND version=? AND status='DRAFT'
    AND ${membershipGuard}
    AND EXISTS(SELECT 1 FROM accounting_invoice_policy p JOIN legal_issuers l ON l.id=p.legal_issuer_id
      AND l.workspace_id=p.workspace_id AND l.version=p.legal_issuer_version AND replace(l.abn,' ','')=p.issuer_abn
      WHERE p.workspace_id=accounting_invoices.workspace_id AND p.enabled=1
      AND p.version=accounting_invoices.configuration_version AND lower(p.company_guid)=accounting_invoices.company_guid)
    AND ${billingGuard}
    AND EXISTS(SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=accounting_invoices.workspace_id
      AND j.id=accounting_invoices.job_id AND j.status='COMPLETED' AND j.policy_id=accounting_invoices.job_policy_id)
    AND (
      (quote_id IS NULL AND NOT EXISTS(SELECT 1 FROM quotations q WHERE q.workspace_id=accounting_invoices.workspace_id AND q.job_id=accounting_invoices.job_id))
      OR EXISTS(SELECT 1 FROM quotations q WHERE q.workspace_id=accounting_invoices.workspace_id AND q.id=accounting_invoices.quote_id
        AND q.job_id=accounting_invoices.job_id AND q.customer_id=accounting_invoices.customer_id
        AND q.brand_id=json_extract(accounting_invoices.snapshot_json,'$.brand')
        AND q.acceptance_status='ACCEPTED' AND q.accepted_at IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM quotations other WHERE other.workspace_id=q.workspace_id AND other.job_id=q.job_id
          AND other.id<>q.id AND other.acceptance_status='ACCEPTED' AND other.accepted_at IS NOT NULL))
    )
    AND (direct_price_version IS NULL OR EXISTS(
      SELECT 1 FROM accounting_direct_prices p WHERE p.workspace_id=accounting_invoices.workspace_id
        AND p.job_policy_id=accounting_invoices.job_policy_id AND p.enabled=1 AND p.version=accounting_invoices.direct_price_version
    )) RETURNING *`).bind(now.toISOString(), now.toISOString(), actor.userId, row.workspace_id, row.job_id, row.id, row.version,
      ...actorBindings(row.workspace_id, actor)).first<InvoiceRow>();
  if (!current) {
    const saved = await invoiceRow(db, row.workspace_id, row.job_id);
    if (!saved) throw new InvoiceProblem('INVOICE_UNAVAILABLE', 404);
    if (saved.status !== 'DRAFT') return saved;
    throw new InvoiceProblem('INVOICE_POLICY_OR_ACCESS_CHANGED', 409);
  }
  const snapshot = JSON.parse(current.snapshot_json) as Snapshot;
  const {issueDate, dueDate, currency, subtotalMinor, taxMinor, totalMinor} = snapshot;
  let result: InvoiceProviderResult;
  try {
    result = await dependencies.provider.createInvoice(current.workspace_id, current.id, {
      companyGuid: current.company_guid, customerUid: current.customer_uid, reference: current.reference,
      issueDate, dueDate, currency, lines: snapshot.lines, subtotalMinor, taxMinor, totalMinor,
    });
  } catch {
    result = {kind: 'uncertain', code: 'PROVIDER_OUTCOME_UNVERIFIED'};
  }
  return recordResult(db, current, actor, result, dependencies.now?.() ?? new Date(), true);
}

export async function refreshInvoice(db: D1Database, row: InvoiceRow, actor: Actor, dependencies: InvoiceDependencies, now: Date) {
  assertAccountingModeReady(dependencies);
  if (row.status !== 'ISSUED' && row.status !== 'UNCERTAIN' &&
      !(row.status === 'SUBMITTING' && now.getTime() - Date.parse(row.claimed_at!) >= RECONCILE_DELAY_MS)) {
    throw new InvoiceProblem('INVOICE_LOOKUP_NOT_AVAILABLE', 409);
  }
  await checkedIdentity(db, row, actor, dependencies);
  const initial = storedReceipt(row);
  let result: InvoiceProviderResult;
  try {
    result = await dependencies.provider.lookupInvoice(row.workspace_id, initial ?
      {companyGuid: row.company_guid, uid: initial.uid} : {companyGuid: row.company_guid, reference: row.reference});
  } catch {
    result = {kind: 'uncertain', code: 'PROVIDER_OUTCOME_UNVERIFIED'};
  }
  return recordResult(db, row, actor, result, dependencies.now?.() ?? new Date(), false);
}
