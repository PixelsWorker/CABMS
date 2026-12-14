import { useEffect, useRef, useState } from 'react';
import { invoiceProblemLabel, type invoicesClient, type JobInvoice } from '../services/invoicesClient.ts';
import { apiGetLegalDetails } from '../services/g01Client.ts';
import { useG01Session } from '../context/G01Session.tsx';
import { AccessibleConfirmDialog } from '../components/AccessibleConfirmDialog.tsx';

type InvoiceClient = ReturnType<typeof invoicesClient>;
const statusText: Record<JobInvoice['status'], string> = {
  DRAFT: 'Draft', SUBMITTING: 'Submitting', UNCERTAIN: 'Needs reconciliation', REJECTED: 'Rejected', ISSUED: 'Issued',
};
const paymentLabel = {unpaid: 'Unpaid', partially_paid: 'Partially paid', paid: 'No balance due', credit: 'Credit'};
const aud = new Intl.NumberFormat('en-AU', {style: 'currency', currency: 'AUD'});

export function JobInvoicePanel(props: {workspaceId: string; jobId: string; api: InvoiceClient; canManage: boolean; offline: boolean}) {
  return <InvoicePanel key={props.workspaceId + '/' + props.jobId} {...props} />;
}

function InvoicePanel({workspaceId, jobId, api, canManage, offline}: {workspaceId: string; jobId: string; api: InvoiceClient; canManage: boolean; offline: boolean}) {
  const [invoice, setInvoice] = useState<JobInvoice | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [recoveryReason, setRecoveryReason] = useState('');
  const [rebuildReason, setRebuildReason] = useState('');
  const [issueReviewOpen, setIssueReviewOpen] = useState(false);
  const [issueAcknowledged, setIssueAcknowledged] = useState(false);
  const [issuerDetails, setIssuerDetails] = useState<{workspaceId: string; state: 'loading' | 'ready' | 'missing' | 'unauthenticated' | 'restricted' | 'unavailable'; name: string | null; abn: string | null} | null>(null);
  const session = useG01Session();
  const membership = session?.profile?.memberships.find(item => item.workspace_id === workspaceId);
  const canReadLegalDetails = membership?.role === 'super_admin';
  const revision = useRef(0);
  const running = useRef(false);
  const apiRef = useRef(api);
  apiRef.current = api;

  function load(action?: 'draft' | 'issue' | 'refresh' | 'recover' | 'rebuild', clearError = true) {
    if (running.current || (action && offline)) return;
    const sequence = ++revision.current;
    running.current = true;
    setBusy(true);
    if (clearError) setError('');
    const reason = action === 'rebuild' ? rebuildReason : recoveryReason;
    void apiRef.current(workspaceId, jobId, action, action && action !== 'draft' ? invoice?.version : undefined, reason)
      .then(result => {
        if (sequence !== revision.current) return;
        setInvoice(result);
        if (action === 'recover') setRecoveryReason('');
        if (action === 'rebuild') setRebuildReason('');
      })
      .catch(problem => { if (sequence === revision.current) setError(problem instanceof Error ? problem.message : invoiceProblemLabel('UNKNOWN')); })
      .finally(() => { if (sequence === revision.current) {running.current = false; setBusy(false);} });
  }
  useEffect(() => {
    load(undefined, false);
    return () => {revision.current++; running.current = false;};
  }, [workspaceId, jobId]);

  useEffect(() => {
    if (invoice !== null || !canManage) return;
    if (!canReadLegalDetails || !session) {
      setIssuerDetails({workspaceId, state: 'restricted', name: null, abn: null});
      return;
    }
    let current = true;
    setIssuerDetails({workspaceId, state: 'loading', name: null, abn: null});
    void session.token().then(token => apiGetLegalDetails(workspaceId, token)).then(response => {
      if (!current) return;
      if (response.ok && response.data?.workspace_id === workspaceId) {
        setIssuerDetails({workspaceId, state: 'ready', name: response.data.legal_issuer_name, abn: response.data.abn});
      } else if (response.status === 404) {
        setIssuerDetails({workspaceId, state: 'missing', name: null, abn: null});
      } else if (response.status === 401) {
        setIssuerDetails({workspaceId, state: 'unauthenticated', name: null, abn: null});
        session.invalidate();
      } else if (response.status === 403) {
        setIssuerDetails({workspaceId, state: 'restricted', name: null, abn: null});
      } else {
        setIssuerDetails({workspaceId, state: 'unavailable', name: null, abn: null});
      }
    }).catch(() => {
      if (current) setIssuerDetails({workspaceId, state: 'unavailable', name: null, abn: null});
    });
    return () => { current = false; };
  }, [workspaceId, invoice === null, canManage, canReadLegalDetails, session?.token]);

  useEffect(() => {
    setIssueReviewOpen(false);
    setIssueAcknowledged(false);
  }, [invoice?.id, invoice?.version, invoice?.status]);

  const policyBlocked = error === invoiceProblemLabel('INVOICE_POLICY_REQUIRED');
  const issuerNamePresent = !!issuerDetails?.name?.trim();
  const issuerAbnPresent = /^\d{11}$/.test((issuerDetails?.abn ?? '').replace(/\s/g, ''));
  const showIssuerDetails = invoice === null && canManage && issuerDetails?.workspaceId === workspaceId;

  return <section className="cabms-card cw-panel" aria-label="Job invoice">
    <h2>Invoice</h2>
    <button type="button" disabled={busy || offline} onClick={() => load()}>Reload invoice</button>
    {busy && <p role="status">Checking invoice status…</p>}
    {error && <p role="alert">{error}</p>}
    {invoice === null && <p>No invoice has been saved for this job.</p>}
    {showIssuerDetails && <section className="cabms-card-subtle p-3 space-y-2" aria-label="Invoice setup prerequisites" data-testid="invoice-setup-prerequisites">
      <h3 className="font-semibold">Invoice setup prerequisites</h3>
      {issuerDetails.state === 'loading' && <p role="status">Checking saved legal issuer fields…</p>}
      {issuerDetails.state === 'missing' && <p role="alert">No legal issuer record is configured for this workspace. A Super Admin must add the issuer name and ABN in Legal Details before invoice preparation.</p>}
      {issuerDetails.state === 'unauthenticated' && <p role="alert">Your session could not read legal issuer details. Sign in again before continuing.</p>}
      {issuerDetails.state === 'restricted' && <p role="alert">Access to legal issuer details was denied. Confirm that your workspace membership has Super Admin access.</p>}
      {issuerDetails.state === 'unavailable' && <p role="status">Legal issuer details could not be checked. Reload before relying on this setup information.</p>}
      {issuerDetails.state === 'ready' && <>
        <ul className="list-disc pl-5">
          <li>Legal issuer name: {issuerNamePresent ? 'present' : 'missing'}.</li>
          <li>ABN: {issuerAbnPresent ? '11 digits present' : 'missing or not 11 digits'}.</li>
        </ul>
        <p className="text-xs">This checks saved field presence only. It does not verify the issuer or licences with an external authority.</p>
      </>}
      <p className="text-xs">Invoice preparation also requires an enabled policy tied to the current issuer, MYOB company identity, sales account, and GST tax code. This view cannot inspect or change those protected policy fields.</p>
    </section>}
    {policyBlocked && <p className="cabms-card-subtle p-3" role="note">Invoice setup is incomplete or does not match the current issuer. Review the issuer fields above and have an authorized administrator check the enabled invoice policy, company identity, sales account, and GST tax code before retrying.</p>}
    {invoice === null && canManage && <button type="button" disabled={busy || offline} onClick={() => load('draft')}>Prepare invoice draft</button>}
    {invoice && <>
      <p>{statusText[invoice.status]} · {invoice.provider_mode === 'synthetic' ? 'Synthetic MYOB fixture' : 'MYOB sandbox'}</p>
      <dl className="cw-toolbar">
        <div><dt>Customer</dt><dd>{invoice.customer_name}</dd></div>
        <div><dt>Issuer</dt><dd>{invoice.issuer_name} · ABN {invoice.issuer_abn}</dd></div>
        <div><dt>Source</dt><dd>{invoice.quote_id ? 'Accepted quotation' : 'Approved direct service price'}</dd></div>
        <div><dt>Financial revision</dt><dd>{invoice.financial_revision}</dd></div>
        <div><dt>Reference</dt><dd>{invoice.reference}</dd></div>
        <div><dt>Due date</dt><dd>{invoice.due_date}</dd></div>
        {invoice.provider_number && <div><dt>MYOB invoice</dt><dd>{invoice.provider_number}</dd></div>}
      </dl>
      <table aria-label="Invoice line items">
        <caption className="sr-only">Invoice line items for financial revision {invoice.financial_revision}</caption>
        <thead><tr><th scope="col">Description</th><th scope="col">Quantity</th><th scope="col">Unit price</th><th scope="col">Tax treatment</th><th scope="col">Line total ex GST</th></tr></thead>
        <tbody>{invoice.lines.map((line, index) => <tr key={`${line.description}-${index}`}>
          <th scope="row">{line.description}</th><td>{line.quantity}</td><td>{aud.format(line.unit_amount_cents / 100)}</td>
          <td>{line.tax_treatment === 'GST' ? 'GST' : 'GST-free'}</td><td>{aud.format(line.total_cents / 100)}</td>
        </tr>)}</tbody>
      </table>
      <dl className="cw-toolbar" aria-label="Invoice totals">
        <div><dt>Subtotal</dt><dd>{aud.format(invoice.subtotal_cents / 100)}</dd></div>
        <div><dt>GST</dt><dd>{aud.format(invoice.gst_cents / 100)}</dd></div>
        <div><dt>Total AUD</dt><dd>{aud.format(invoice.total_cents / 100)}</dd></div>
        {invoice.payment_state && invoice.balance_due_cents !== null && <div><dt>Payment status</dt>
          <dd>{paymentLabel[invoice.payment_state]} · {aud.format(invoice.balance_due_cents / 100)}</dd></div>}
      </dl>
      {invoice.issue_code && <p role="alert">{invoiceProblemLabel(invoice.issue_code)}</p>}
      {invoice.status === 'UNCERTAIN' && <p role="alert">The MYOB outcome is uncertain. Do not submit this invoice again. Check the existing MYOB invoice before using the reconciliation action.</p>}
      {canManage && invoice.can_recover && <div>
        <p>MYOB confirmed non-delivery. Preparing a corrected draft preserves the invoice reference and submission history.</p>
        <label>Reason for correction
          <textarea value={recoveryReason} maxLength={500} disabled={busy || offline}
            onChange={event => setRecoveryReason(event.target.value)} />
        </label>
        <button type="button" disabled={busy || offline || Boolean(error) || !recoveryReason.trim()}
          onClick={() => load('recover')}>Prepare corrected invoice draft</button>
      </div>}
      {canManage && invoice.status === 'DRAFT' && invoice.can_rebuild && <div>
        <p>Approved pricing or accounting settings changed. Rebuild the saved draft to refresh its financial revision. This does not submit an invoice to MYOB.</p>
        <label>Reason for rebuilding this invoice draft
          <textarea value={rebuildReason} maxLength={500} disabled={busy || offline}
            onChange={event => setRebuildReason(event.target.value)} />
        </label>
        <button type="button" disabled={busy || offline || Boolean(error) || !rebuildReason.trim()}
          onClick={() => load('rebuild')}>Rebuild invoice draft</button>
      </div>}
      {canManage && invoice.status === 'DRAFT' && !invoice.can_rebuild && !issueReviewOpen && <button type="button" disabled={busy || offline || Boolean(error)} onClick={() => {setIssueAcknowledged(false);setIssueReviewOpen(true);}}>Review invoice before sending</button>}
      {canManage && invoice.status === 'DRAFT' && !invoice.can_rebuild && <AccessibleConfirmDialog
        open={issueReviewOpen}
        title="Review invoice before sending"
        confirmLabel="Confirm and send invoice"
        busy={busy}
        confirmDisabled={offline || Boolean(error) || !issueAcknowledged}
        onConfirm={() => {setIssueReviewOpen(false);load('issue');}}
        onCancel={() => {setIssueReviewOpen(false);setIssueAcknowledged(false);}}
        description={<div className="space-y-3">
          <p>Check the customer, issuer, invoice lines, tax treatment, due date, and total before sending this saved invoice to {invoice.provider_mode === 'synthetic' ? 'the synthetic MYOB fixture' : 'the MYOB sandbox'}.</p>
          <dl className="cw-toolbar">
            <div><dt>Customer</dt><dd>{invoice.customer_name}</dd></div>
            <div><dt>Issuer</dt><dd>{invoice.issuer_name} · ABN {invoice.issuer_abn}</dd></div>
            <div><dt>Reference</dt><dd>{invoice.reference}</dd></div>
            <div><dt>Financial revision</dt><dd>{invoice.financial_revision}</dd></div>
            <div><dt>Total AUD</dt><dd>{aud.format(invoice.total_cents / 100)}</dd></div>
          </dl>
          <label className="flex items-start gap-2"><input type="checkbox" checked={issueAcknowledged} disabled={busy || offline}
            onChange={event => setIssueAcknowledged(event.target.checked)} />
            <span>I reviewed this invoice and authorize sending this saved revision.</span>
          </label>
        </div>}
      />}
      {canManage && (invoice.can_reconcile || invoice.status === 'ISSUED') && <button type="button" disabled={busy || offline || Boolean(error)} onClick={() => load('refresh')}>
        {invoice.status === 'ISSUED' ? 'Refresh payment status' : 'Check MYOB for invoice'}
      </button>}
    </>}
  </section>;
}
