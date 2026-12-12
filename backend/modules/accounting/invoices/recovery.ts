import type { D1Database } from '../../../db/d1.ts';
import { actorBindings, calculateDraft, InvoiceProblem, membershipGuard, providerIdentityMatches,
  type Actor, type InvoiceDependencies, type InvoiceRow, type Snapshot } from './repository.ts';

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
