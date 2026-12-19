import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session } from '../../context/G01Session.tsx';
import { customerDocumentDeliveryClient, type CustomerDocumentDeliveryCandidate, type CustomerDocumentDeliveryOptions, type CustomerDocumentDeliveryResult } from '../../services/customerDocumentDeliveryClient.ts';

export interface CustomerDocumentDeliveryPanelProps {
  session: Session;
  workspace: string;
}

export function CustomerDocumentDeliveryPanel({ session, workspace }: CustomerDocumentDeliveryPanelProps) {
  const [options, setOptions] = useState<CustomerDocumentDeliveryOptions | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [operationKey, setOperationKey] = useState(() => crypto.randomUUID());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CustomerDocumentDeliveryResult | null>(null);
  const load = useCallback(async () => {
    setLoading(true); setError(''); setResult(null);
    try {
      const next = await customerDocumentDeliveryClient.options(() => session.token(), workspace);
      setOptions(next);
      setSelectedKeys(current => current.filter(key => next.documents.some(item => `${item.job_id}:${item.artifact_id}` === key)));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load customer documents.');
      setOptions(null);
    } finally { setLoading(false); }
  }, [session, workspace]);
  useEffect(() => { void load(); }, [load]);

  const selected = useMemo<CustomerDocumentDeliveryCandidate[]>(() =>
    options?.documents.filter(item => selectedKeys.includes(`${item.job_id}:${item.artifact_id}`)) ?? [], [options, selectedKeys]);
  const sameRecipient = selected.length > 0 && selected.every(item => item.job_id === selected[0].job_id && item.customer_id === selected[0].customer_id);

  function toggle(item: CustomerDocumentDeliveryCandidate, checked: boolean) {
    const key = `${item.job_id}:${item.artifact_id}`;
    if (!checked) setSelectedKeys(current => current.filter(value => value !== key));
    else if (selected.length && (selected[0].job_id !== item.job_id || selected[0].customer_id !== item.customer_id)) {
      setError('Choose PDFs from the same job and customer in one email.');
      return;
    } else setSelectedKeys(current => current.includes(key) ? current : [...current, key]);
    setError(''); setResult(null); setOperationKey(crypto.randomUUID());
  }

  async function simulate() {
    if (!selected.length || !sameRecipient || busy) return;
    setBusy(true); setError(''); setResult(null);
    try {
      const simulation = await customerDocumentDeliveryClient.simulate(() => session.token(), workspace, {
        job_id: selected[0].job_id, artifact_ids: selected.map(item => item.artifact_id), idempotency_key: operationKey,
      });
      setResult(simulation);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to simulate document delivery.');
    } finally { setBusy(false); }
  }

  return <section className="cabms-card space-y-4 p-4" aria-labelledby="customer-document-delivery-title" data-testid="customer-document-delivery-panel">
    <header className="space-y-1">
      <h2 id="customer-document-delivery-title" className="text-lg font-semibold">Customer document delivery</h2>
      <p className="text-sm text-slate-400">Development simulation only. No customer email or PDF attachment is sent.</p>
    </header>
    <div role="status" className="rounded border border-amber-700/70 bg-amber-950/30 p-3 text-sm">
      <strong>SIMULATED — NOT DELIVERED.</strong> Only verified, approved PDFs for completed jobs may be listed. Synthetic preview PDFs are never selectable.
    </div>
    {options?.sender && <p className="text-sm">Prepared sender: <strong>{options.sender.sender_name}</strong> &lt;{options.sender.sender_email}&gt;</p>}
    {loading ? <p role="status">Loading eligible customer documents…</p> : error ? <p role="alert">{error}</p> : !options?.documents.length ?
      <p role="status">{options?.blocked_reason || 'No customer-eligible issued documents are available.'}</p> : <>
        <fieldset className="max-h-72 space-y-2 overflow-y-auto rounded border border-slate-700 p-3">
          <legend className="px-1 font-medium">Select approved PDFs for one job</legend>
          {options.documents.map(item => {
            const key = `${item.job_id}:${item.artifact_id}`;
            const checked = selectedKeys.includes(key);
            const disabled = selected.length > 0 && !checked && (selected[0].job_id !== item.job_id || selected[0].customer_id !== item.customer_id);
            return <label key={key} className="flex min-h-11 items-start gap-3 rounded border border-slate-800 p-3 text-sm">
              <input type="checkbox" className="mt-1 size-5" checked={checked} disabled={disabled} onChange={event => toggle(item, event.target.checked)} />
              <span><strong>{item.document_title}</strong><span className="block text-(--cabms-text-secondary)">{item.job_title} — {item.customer_name}</span></span>
            </label>;
          })}
        </fieldset>
        {selected.length > 0 && <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="font-medium">Customer</dt><dd>{selected[0].customer_name}</dd></div>
          <div><dt className="font-medium">Recipient</dt><dd>{selected[0].customer_email_masked}</dd></div>
          <div><dt className="font-medium">PDFs selected</dt><dd>{selected.length}</dd></div>
          <div><dt className="font-medium">Total verified size</dt><dd>{selected.reduce((sum, item) => sum + item.byte_length, 0).toLocaleString()} bytes</dd></div>
        </dl>}
        <button type="button" className="cabms-btn-primary min-h-11 rounded px-4 py-2" disabled={!selected.length || !sameRecipient || busy} onClick={() => void simulate()}>
          {busy ? 'Running simulation…' : result?.simulated_outcome === 'FAILED' ? 'Retry failed simulation (not sent)' : 'Simulate delivery (not sent)'}
        </button>
      </>}
    {result && <p role="status" className="rounded border border-emerald-700/70 bg-emerald-950/20 p-3 text-sm">
      <strong>SIMULATED — NOT DELIVERED.</strong> Mock outcome: {result.simulated_outcome}. {result.attachment_manifest.length} PDF(s) were supplied to the mock contract; no email or attachment was transmitted. Delivery audit: {result.delivery_id}.
    </p>}
  </section>;
}
