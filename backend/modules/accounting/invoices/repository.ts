import type { D1Database } from '../../../db/d1.ts';
import { approvedMembership } from '../../../workers/privilegedApproval.ts';
import { expectedTotals, invoiceBusinessDate, isProviderUid, type TaxTreatment } from './pricing.ts';
import { billingStorageReady } from '../billingCustomer.ts';

import type { AccountingInvoiceProvider, AccountingProviderMode, InvoiceLineInput, VerifiedAccountingCustomer } from '../provider.ts';

export type Actor = {userId: string; providerSubjectId: string; role: string};
export type InvoiceDependencies = {
  provider: AccountingInvoiceProvider;
  executionMode?: 'sandbox' | 'production';
  productionReadiness?: {schema: boolean; identity: boolean; mappings: boolean; writeAuthorization: boolean};
  resolveCustomerIdentity(workspaceId: string, customerId: string): Promise<VerifiedAccountingCustomer | null>;
  now?: () => Date;
  allowSandboxMutation?(workspaceId: string, jobId: string, customerId: string): boolean | Promise<boolean>;
  prepareIssue?(): Promise<void>;
};

export type Snapshot = {
  customerName: string; issuerName: string; issuerAbn: string; issuerVersion: number; brand: string;
  issueDate: string; dueDate: string; currency: 'AUD'; lines: InvoiceLineInput[];
  subtotalMinor: number; taxMinor: number; totalMinor: number;
};
export type InvoiceRow = {
  id: string; workspace_id: string; job_id: string; customer_id: string; company_guid: string; customer_uid: string;
  provider_mode: AccountingProviderMode; quote_id: string | null; job_policy_id: string; configuration_version: number;
  direct_price_version: number | null; reference: string; snapshot_json: string;
  version: number; status: 'DRAFT' | 'SUBMITTING' | 'UNCERTAIN' | 'REJECTED' | 'ISSUED';
  provider_receipt_json: string | null; issue_code: string | null; claimed_at: string | null; updated_at: string;
  financial_revision: number; submission_proof: string | null;
};

type JobSource = {
  customer_id: string; name: string; brand_id: string; policy_id: string;
  is_direct_to_invoice: 0 | 1; status: string;
};
type ConfigRow = {
  company_guid: string; issuer_abn: string; legal_issuer_version: number; timezone: string; due_days: number;
  sales_account_uid: string; gst_tax_code_uid: string; gst_free_tax_code_uid: string | null;
  version: number; legal_issuer_name: string;
};
type Quote = {id: string; customer_id: string; brand_id: string; subtotal_cents: number; gst_cents: number; total_cents: number; frozen_issuer_snapshot: string | null};

export const membershipGuard = `EXISTS (
 SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role=?
 AND wm.role IN ('owner_admin','super_admin') AND ${approvedMembership}
)`;

export const actorBindings = (workspace: string, actor: Actor) => [workspace, actor.userId, actor.providerSubjectId, actor.role];

export class InvoiceProblem extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

export function assertAccountingModeReady(dependencies: InvoiceDependencies) {
  if (dependencies.executionMode !== 'production') return;
  const readiness = dependencies.productionReadiness;
  const ready = dependencies.provider.mode === 'production' && readiness?.schema === true && readiness.identity === true &&
    readiness.mappings === true && readiness.writeAuthorization === true;
  if (!ready) throw new InvoiceProblem('PRODUCTION_ACCOUNTING_NOT_PROVISIONED', 503);
}

export async function requireSandboxAuthorization(dependencies: InvoiceDependencies, workspace: string, job: string, customer: string) {
  if (dependencies.provider.mode === 'sandbox' && !await dependencies.allowSandboxMutation?.(workspace, job, customer)) {
    throw new InvoiceProblem('SANDBOX_RECORD_NOT_APPROVED', 403);
  }
}

export function invoiceRow(db: D1Database, workspace: string, job: string) {
  return db.prepare('SELECT * FROM accounting_invoices WHERE workspace_id=? AND job_id=?').bind(workspace, job).first<InvoiceRow>();
}

export function invoicePolicy(db: D1Database, workspace: string) {
  return db.prepare(`SELECT p.*, l.legal_issuer_name FROM accounting_invoice_policy p
    JOIN legal_issuers l ON l.id=p.legal_issuer_id AND l.workspace_id=p.workspace_id
      AND l.version=p.legal_issuer_version AND replace(l.abn,' ','')=p.issuer_abn
    WHERE p.workspace_id=? AND p.enabled=1`).bind(workspace).first<ConfigRow>();
}

export function providerIdentityMatches(row: InvoiceRow, identity: VerifiedAccountingCustomer | null, mode: AccountingProviderMode) {
  return identity && row.provider_mode === mode &&
    row.company_guid.toLowerCase() === identity.companyGuid.toLowerCase() &&
    row.customer_uid.toLowerCase() === identity.customerUid.toLowerCase();
}

export async function calculateDraft(db: D1Database, workspace: string, jobId: string, dependencies: InvoiceDependencies, now: Date) {
  const accepted = await db.prepare(`SELECT id,customer_id,brand_id,subtotal_cents,gst_cents,total_cents,frozen_issuer_snapshot FROM quotations
    WHERE workspace_id=? AND job_id=? AND acceptance_status='ACCEPTED' AND accepted_at IS NOT NULL LIMIT 2`)
    .bind(workspace, jobId).all<Quote>();
  if (accepted.results.length > 1) throw new InvoiceProblem('AMBIGUOUS_ACCEPTED_QUOTE', 409);
  const quote = accepted.results[0];
  const job = await billingStorageReady(db)
    ? await db.prepare(`SELECT c.id AS customer_id,c.name,b.brand_id,j.policy_id,p.is_direct_to_invoice,j.status
      FROM accounting_job_billing_customer b JOIN customers c ON c.workspace_id=b.workspace_id AND c.id=b.customer_id
      JOIN compliance_jobs j ON j.workspace_id=b.workspace_id AND j.id=b.job_id
      JOIN job_type_compliance_policies p ON p.id=j.policy_id AND p.job_type_id=j.job_type_id
      WHERE b.workspace_id=? AND b.job_id=? AND b.state='LINKED'`).bind(workspace,jobId).first<JobSource>()
    : (await db.prepare(`SELECT c.id AS customer_id,c.name,t.brand_id,j.policy_id,p.is_direct_to_invoice,j.status
    FROM compliance_jobs j JOIN job_types t ON t.id=j.job_type_id AND t.workspace_id=j.workspace_id
    JOIN job_type_compliance_policies p ON p.id=j.policy_id AND p.job_type_id=t.id
    LEFT JOIN website_enquiries e ON e.workspace_id=j.workspace_id AND e.converted_job_id=j.id AND e.status='CONVERTED_TO_JOB'
    JOIN customers c ON c.workspace_id=j.workspace_id AND c.id=CASE WHEN e.id IS NULL THEN ? ELSE e.matched_customer_id END
    JOIN customer_brand_affiliations a ON a.customer_id=c.id AND a.workspace_id=c.workspace_id AND a.brand_id=t.brand_id
    WHERE j.workspace_id=? AND j.id=? AND (SELECT count(*) FROM website_enquiries e
      WHERE e.workspace_id=j.workspace_id AND e.converted_job_id=j.id AND e.status='CONVERTED_TO_JOB')<=1
    LIMIT 2`).bind(quote?.customer_id ?? null, workspace, jobId).all<JobSource>()).results[0];
  if (!job) throw new InvoiceProblem('JOB_CUSTOMER_LINK_REQUIRED', 409);
  const source = job;
  if (source.status !== 'COMPLETED') throw new InvoiceProblem('JOB_NOT_COMPLETED', 409);

  const config = await invoicePolicy(db, workspace);
  if (!config || !config.legal_issuer_name.trim() || !isProviderUid(config.company_guid) ||
      !isProviderUid(config.sales_account_uid) || !isProviderUid(config.gst_tax_code_uid) ||
      !/^\d{11}$/.test(config.issuer_abn)) throw new InvoiceProblem('INVOICE_POLICY_REQUIRED', 409);
  await requireSandboxAuthorization(dependencies, workspace, jobId, source.customer_id);
  const identity = await dependencies.resolveCustomerIdentity(workspace, source.customer_id);
  if (!identity || !isProviderUid(identity.customerUid) || identity.companyGuid.toLowerCase() !== config.company_guid.toLowerCase()) {
    throw new InvoiceProblem('MYOB_CUSTOMER_LINK_REQUIRED', 409);
  }
  let priceVersion: number | null = null;
  let rawLines: {description: string; quantity: number; unit_price_cents: number; total_cents?: number; taxTreatment: TaxTreatment}[];
  if (quote) {
    if (quote.brand_id !== source.brand_id || quote.customer_id !== source.customer_id) throw new InvoiceProblem('QUOTE_CUSTOMER_MISMATCH', 409);
    const [issuerName, issuerAbn] = quote.frozen_issuer_snapshot?.split(' \u2022 ') ?? [];
    if (issuerName !== config.legal_issuer_name || issuerAbn?.replaceAll(' ', '') !== 'ABN' + config.issuer_abn) {
      throw new InvoiceProblem('QUOTE_ISSUER_MISMATCH', 409);
    }
    const lines = await db.prepare(`SELECT description,quantity,unit_price_cents,total_cents FROM quotation_line_items
      WHERE workspace_id=? AND quote_id=? ORDER BY line_order,id LIMIT 201`).bind(workspace, quote.id)
      .all<{description: string; quantity: number; unit_price_cents: number; total_cents: number}>();
    rawLines = lines.results.map(line => ({...line, taxTreatment: 'GST'}));
  } else {
    const quoteExists = await db.prepare('SELECT 1 FROM quotations WHERE workspace_id=? AND job_id=? LIMIT 1').bind(workspace, jobId).first();
    if (!source.is_direct_to_invoice || quoteExists) throw new InvoiceProblem('ACCEPTED_QUOTE_REQUIRED', 409);
    const price = await db.prepare(`SELECT p.description,p.unit_cents,p.tax_treatment,p.version FROM accounting_direct_prices p
      JOIN job_type_compliance_policies cp ON cp.id=p.job_policy_id AND cp.status='PUBLISHED' AND cp.is_direct_to_invoice=1
      WHERE p.workspace_id=? AND p.job_policy_id=? AND p.enabled=1`).bind(workspace, source.policy_id)
      .first<{description: string; unit_cents: number; tax_treatment: TaxTreatment; version: number}>();
    if (!price) throw new InvoiceProblem('DIRECT_PRICE_APPROVAL_REQUIRED', 409);
    priceVersion = price.version;
    rawLines = [{description: price.description, quantity: 1, unit_price_cents: price.unit_cents, taxTreatment: price.tax_treatment}];
  }
  const lines = rawLines.map((line): Omit<InvoiceLineInput, 'lineTotalMinor'> => {
    const code = line.taxTreatment === 'GST' ? config.gst_tax_code_uid : config.gst_free_tax_code_uid;
    if (!isProviderUid(code)) throw new InvoiceProblem('TAX_MAPPING_REQUIRED', 409);
    return {description: line.description, quantity: line.quantity, unitAmountMinor: line.unit_price_cents,
      taxTreatment: line.taxTreatment, ledgerAccountUid: config.sales_account_uid, taxCodeUid: code};
  });
  let totals: ReturnType<typeof expectedTotals>;
  let dates: ReturnType<typeof invoiceBusinessDate>;
  try {
    totals = expectedTotals(lines);
    dates = invoiceBusinessDate(now, config.timezone, config.due_days);
  } catch {
    throw new InvoiceProblem('INVOICE_PRICING_INVALID', 409);
  }
  const {subtotalMinor, taxMinor, totalMinor, lineTotals} = totals;
  if (quote && (quote.subtotal_cents !== subtotalMinor || quote.gst_cents !== taxMinor || quote.total_cents !== totalMinor ||
      rawLines.some((line, index) => line.total_cents !== lineTotals[index]))) {
    throw new InvoiceProblem('QUOTE_TOTALS_MISMATCH', 409);
  }
  const snapshot: Snapshot = {customerName: source.name, issuerName: config.legal_issuer_name, issuerAbn: config.issuer_abn,
    issuerVersion: config.legal_issuer_version, brand: source.brand_id, ...dates, currency: 'AUD', subtotalMinor, taxMinor, totalMinor,
    lines: lines.map((line, index) => ({...line, lineTotalMinor: lineTotals[index]}))};
  return {source, config, identity, quote, priceVersion, snapshot};
}

export async function createDraft(db: D1Database, workspace: string, jobId: string, actor: Actor, dependencies: InvoiceDependencies, now: Date) {
  assertAccountingModeReady(dependencies);
  const existing = await invoiceRow(db, workspace, jobId);
  if (existing) return existing;
  const {source, config, identity, quote, priceVersion, snapshot} = await calculateDraft(db, workspace, jobId, dependencies, now);
  const id = crypto.randomUUID();
  const createdAt = now.toISOString();
  await db.prepare(`INSERT INTO accounting_invoices(id,workspace_id,job_id,customer_id,company_guid,customer_uid,
    provider_mode,quote_id,job_policy_id,configuration_version,direct_price_version,reference,snapshot_json,status,version,
    created_at,updated_at,updated_by)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,'DRAFT',1,?,?,? WHERE ${membershipGuard}
    ON CONFLICT(workspace_id,job_id) DO NOTHING`).bind(id, workspace, jobId, source.customer_id, identity.companyGuid.toLowerCase(),
    identity.customerUid.toLowerCase(), dependencies.provider.mode, quote?.id ?? null, source.policy_id, config.version, priceVersion,
    (dependencies.provider.mode === 'sandbox' ? 'CABMS-QA-' : 'CABMS-') + id,
    JSON.stringify(snapshot), createdAt, createdAt, actor.userId, ...actorBindings(workspace, actor)).run();
  const saved = await invoiceRow(db, workspace, jobId);
  if (!saved) throw new InvoiceProblem('ACTION_DENIED', 403);
  return saved;
}
