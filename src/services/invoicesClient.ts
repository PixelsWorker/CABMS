import { buildApiUrl } from './g01Client.ts';

export type JobInvoice = {
  id: string; job_id: string; quote_id: string | null; status: 'DRAFT' | 'SUBMITTING' | 'UNCERTAIN' | 'REJECTED' | 'ISSUED';
  version: number; reference: string; provider_mode: 'synthetic' | 'sandbox'; issue_date: string; due_date: string;
  financial_revision: number; can_recover: boolean; can_rebuild: boolean;
  currency: 'AUD'; subtotal_cents: number; gst_cents: number; total_cents: number; issuer_name: string; issuer_abn: string;
  customer_name: string; lines: {description: string; quantity: number; unit_amount_cents: number; tax_treatment: 'GST' | 'GST_FREE'; total_cents: number}[];
  provider_number: string | null; payment_state: 'unpaid' | 'partially_paid' | 'paid' | 'credit' | null;
  balance_due_cents: number | null; issue_code: string | null; can_reconcile: boolean;
};

const messages: Record<string, string> = {
  AUTHENTICATION_REQUIRED: 'Sign in again to continue.',
  SANDBOX_RECORD_NOT_APPROVED: 'This job is outside the approved MYOB sandbox test scope.',
  ACTION_DENIED: 'You do not have access to this invoice action.',
  JOB_CUSTOMER_LINK_REQUIRED: 'Link the completed job to its workspace customer before invoicing.',
  JOB_NOT_COMPLETED: 'Complete the job before preparing its invoice.',
  INVOICE_POLICY_REQUIRED: 'Accounting policy and legal issuer verification are required for this workspace.',
  MYOB_CUSTOMER_LINK_REQUIRED: 'Synchronize this customer with the verified MYOB company first.',
  MYOB_CONNECTION_CHANGED: 'The saved invoice belongs to a different MYOB connection or customer link.',
  ACCEPTED_QUOTE_REQUIRED: 'An accepted quotation is required for this job.',
  DIRECT_PRICE_APPROVAL_REQUIRED: 'This job policy requires an approved direct service price.',
  AMBIGUOUS_ACCEPTED_QUOTE: 'More than one accepted quotation exists. Review the job records.',
  QUOTE_CUSTOMER_MISMATCH: 'The accepted quotation does not match the job customer and business.',
  QUOTE_ISSUER_MISMATCH: 'The accepted quotation issuer differs from the current verified issuer.',
  QUOTE_TOTALS_MISMATCH: 'The quotation lines do not match its accepted totals.',
  INVOICE_POLICY_OR_ACCESS_CHANGED: 'The accounting policy or your access changed. Review the saved draft.',
  INVOICE_VERSION_CHANGED: 'The invoice changed. Reload before continuing.',
  INVOICE_STORAGE_NOT_READY: 'Invoice storage is unavailable in this environment.',
  INVOICE_LOOKUP_NOT_AVAILABLE: 'Check again after the current submission has had time to finish.',
  INVOICE_RECOVERY_NOT_AVAILABLE: 'This submission has no verified non-delivery receipt.',
  INVOICE_RECOVERY_IDENTITY_CHANGED: 'The invoice customer, job policy or quotation changed. Review the original invoice.',
  INVOICE_RECOVERY_REASON_REQUIRED: 'Enter an audit reason of 1 to 500 characters.',
  INVOICE_REBUILD_NOT_AVAILABLE: 'This draft has a provider attempt or receipt that cannot be safely rebuilt.',
  INVOICE_REBUILD_NOT_STALE: 'The draft already matches the current approved pricing and accounting policy.',
  INVOICE_REBUILD_IDENTITY_CHANGED: 'The billing customer, issuer, job policy or accepted quotation changed. Review the existing invoice.',
  INVOICE_REBUILD_INPUTS_CHANGED: 'Pricing, billing identity, permissions or accounting settings changed during rebuild. Reload and review the draft.',
  INVOICE_REBUILD_DRAFT_REQUIRED: 'Reload the saved invoice draft before rebuilding it.',
  INVOICE_REFRESH_UNVERIFIED: 'The provider result could not be verified. The last saved payment status is shown.',
  RECEIPT_NOT_FOUND: 'MYOB has not returned a matching receipt. Recheck later before taking further action.',
  RECEIPT_MISMATCH: 'The receipt does not match the saved invoice. Review this operation before continuing.',
  AUTHORIZATION_FAILED: 'MYOB rejected the authorization. Review the workspace connection.',
  AUTHORIZATION_REQUIRED: 'Reconnect the verified MYOB workspace before proceeding.',
  DISCONNECTED: 'Connect the workspace to the verified MYOB sandbox.',
  EXPIRED: 'The MYOB connection expired. Reconnect before proceeding.',
  REFRESH_IN_PROGRESS: 'MYOB is refreshing its connection. Check the workspace connection before proceeding.',
  WRITE_DISABLED: 'MYOB writes are disabled for this environment.',
  CONFLICT: 'MYOB reports a conflicting record. Review the saved invoice.',
  INVALID_REQUEST: 'MYOB did not accept the stored invoice details.',
  PROVIDER_UNAVAILABLE: 'MYOB was unavailable for this operation.',
  RATE_LIMITED: 'MYOB has temporarily limited requests.',
  INVALID_INVOICE: 'MYOB did not accept the stored invoice details.',
  PROVIDER_REJECTED: 'MYOB rejected the invoice request.',
  PROVIDER_OUTCOME_UNVERIFIED: 'The submission could not be verified. Check the existing invoice in MYOB.',
};

export const invoiceProblemLabel = (code: string) => messages[code] ?? 'The invoice result could not be confirmed. Reload before continuing.';

export function invoicesClient(token: () => Promise<string>) {
  return async (workspaceId: string, jobId: string, action?: 'draft' | 'issue' | 'refresh' | 'recover' | 'rebuild', version?: number, reason?: string) => {
    const path = '/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/compliance-jobs/' + encodeURIComponent(jobId) + '/invoice';
    const response = await fetch(buildApiUrl(path + (action ? '?action=' + action : '')), {
      method: action ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(25000),
      headers: {Authorization: 'Bearer ' + await token(), ...(version === undefined ? {} : {'If-Match': '"' + version + '"'}),
        ...(['recover','rebuild'].includes(action ?? '') ? {'Content-Type': 'application/json'} : {})},
      body: action === 'recover' || action === 'rebuild' ? JSON.stringify({reason}) : undefined,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || !Object.hasOwn(body, 'invoice')) {
      throw new Error(invoiceProblemLabel(body?.code ?? (response.status === 401 ? 'AUTHENTICATION_REQUIRED' : 'UNKNOWN')));
    }
    return body.invoice as JobInvoice | null;
  };
}
