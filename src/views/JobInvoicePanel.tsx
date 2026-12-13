import { useEffect, useRef, useState } from 'react';
import { invoiceProblemLabel, type invoicesClient, type JobInvoice } from '../services/invoicesClient.ts';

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

  return <section className="cabms-card cw-panel" aria-label="Job invoice">
    <h2>Invoice</h2>
    <button type="button" disabled={busy || offline} onClick={() => load()}>Reload invoice</button>
    {busy && <p role="status">Checking invoice status…</p>}
    {error && <p role="alert">{error}</p>}
    {invoice === null && <p>No invoice has been saved for this job.</p>}
    {invoice === null && canManage && <button type="button" disabled={busy || offline} onClick={() => load('draft')}>Prepare invoice draft</button>}
    {invoice && <>
      <p>{statusText[invoice.status]} · {invoice.provider_mode === 'synthetic' ? 'Synthetic MYOB fixture' : 'MYOB sandbox'}</p>
      <dl className="cw-toolbar">
        <div><dt>Customer</dt><dd>{invoice.customer_name}</dd></div>
        <div><dt>Issuer</dt><dd>{invoice.issuer_name} · ABN {invoice.issuer_abn}</dd></div>
        <div><dt>Source</dt><dd>{invoice.quote_id ? 'Accepted quotation' : 'Approved direct service price'}</dd></div>
        <div><dt>Reference</dt><dd>{invoice.reference}</dd></div>
        <div><dt>Due date</dt><dd>{invoice.due_date}</dd></div>
        {invoice.provider_number && <div><dt>MYOB invoice</dt><dd>{invoice.provider_number}</dd></div>}
      </dl>
      <table>
        <thead><tr><th scope="col">Description</th><th scope="col">Quantity</th><th scope="col">Amount ex GST</th></tr></thead>
        <tbody>{invoice.lines.map((line, index) => <tr key={index}><td>{line.description}</td><td>{line.quantity}</td><td>{aud.format(line.total_cents / 100)}</td></tr>)}</tbody>
      </table>
      <dl className="cw-toolbar">
        <div><dt>Subtotal</dt><dd>{aud.format(invoice.subtotal_cents / 100)}</dd></div>
        <div><dt>GST</dt><dd>{aud.format(invoice.gst_cents / 100)}</dd></div>
        <div><dt>Total AUD</dt><dd>{aud.format(invoice.total_cents / 100)}</dd></div>
        {invoice.payment_state && invoice.balance_due_cents !== null && <div><dt>Payment status</dt>
          <dd>{paymentLabel[invoice.payment_state]} · {aud.format(invoice.balance_due_cents / 100)}</dd></div>}
      </dl>
      {invoice.issue_code && <p role="alert">{invoiceProblemLabel(invoice.issue_code)}</p>}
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
      {canManage && invoice.status === 'DRAFT' && !invoice.can_rebuild && <button type="button" disabled={busy || offline || Boolean(error)} onClick={() => load('issue')}>Create MYOB invoice</button>}
      {canManage && (invoice.can_reconcile || invoice.status === 'ISSUED') && <button type="button" disabled={busy || offline || Boolean(error)} onClick={() => load('refresh')}>
        {invoice.status === 'ISSUED' ? 'Refresh payment status' : 'Check MYOB for invoice'}
      </button>}
    </>}
  </section>;
}
