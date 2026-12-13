import React from 'react';
import { syntheticDocumentPreviewsClient, type SyntheticPreviewOptions, type SyntheticPreviewReceipt } from '../services/syntheticDocumentPreviewsClient.ts';

export function SyntheticDocumentPreviewsView({
  workspaceId, role, token,
}: { workspaceId: string; role: string | undefined; token: () => Promise<string> }) {
  const [options, setOptions] = React.useState<SyntheticPreviewOptions | null>(null);
  const [templateId, setTemplateId] = React.useState('');
  const [signoffKey, setSignoffKey] = React.useState('');
  const [receipt, setReceipt] = React.useState<SyntheticPreviewReceipt | null>(null);
  const [previewUrl, setPreviewUrl] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const idempotency = React.useRef<{ selection: string; key: string } | null>(null);
  const allowed = role === 'owner_admin' || role === 'super_admin';

  React.useEffect(() => {
    let active = true;
    setOptions(null); setTemplateId(''); setSignoffKey(''); setReceipt(null); setMessage('');
    if (!allowed) return () => { active = false; };
    void syntheticDocumentPreviewsClient.options(token, workspaceId).then(value => {
      if (!active) return;
      setOptions(value); setTemplateId(value.template_revisions[0]?.template_revision_id ?? '');
      const signoff = value.completed_signoffs[0];
      setSignoffKey(signoff ? `${signoff.job_id}\0${signoff.occurrence_key}\0${signoff.answer_version}` : '');
    }).catch(error => { if (active) setMessage(error instanceof Error ? error.message : 'Synthetic preview is unavailable in this environment.'); });
    return () => { active = false; };
  }, [allowed, token, workspaceId]);

  React.useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const selectedSignoff = options?.completed_signoffs.find(item =>
    `${item.job_id}\0${item.occurrence_key}\0${item.answer_version}` === signoffKey);

  const createPreview = async () => {
    if (!selectedSignoff || !templateId || busy) return;
    const selection = JSON.stringify([workspaceId, templateId, selectedSignoff.job_id, selectedSignoff.occurrence_key, selectedSignoff.answer_version]);
    if (!idempotency.current || idempotency.current.selection !== selection) {
      idempotency.current = { selection, key: crypto.randomUUID() };
    }
    setBusy(true); setMessage(''); setReceipt(null);
    if (previewUrl) { URL.revokeObjectURL(previewUrl); setPreviewUrl(''); }
    try {
      const created = await syntheticDocumentPreviewsClient.create(token, workspaceId, {
        job_id: selectedSignoff.job_id,
        occurrence_key: selectedSignoff.occurrence_key,
        answer_version: selectedSignoff.answer_version,
        template_revision_id: templateId,
        idempotency_key: idempotency.current.key,
      });
      setReceipt(created);
      idempotency.current = null;
      const pdf = await syntheticDocumentPreviewsClient.retrieve(token, workspaceId, created.receipt_id);
      setPreviewUrl(URL.createObjectURL(pdf));
      setMessage('Private synthetic preview verified. It has not been issued or delivered.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Synthetic preview could not be verified.');
    } finally { setBusy(false); }
  };

  if (!allowed) return <section className="cabms-card p-5" role="alert"><h1>Access denied</h1><p>Synthetic document previews require workspace administrator access.</p></section>;
  return <section className="space-y-4" aria-labelledby="synthetic-preview-title">
    <header className="cabms-card p-5 space-y-2">
      <h1 id="synthetic-preview-title" className="text-xl font-bold">Synthetic compliance document preview</h1>
      <p>This local or sandbox preview uses a synthetic issuer and verified private storage. It does not issue a legal document, send email, or deliver anything externally.</p>
      <p className="font-semibold">SYNTHETIC TEST ISSUER (NO LEGAL ENTITY) — PREVIEW ONLY</p>
      <p className="text-sm">Retention metadata follows the selected document type: CoTC at least five years; TCA2 at least twelve months.</p>
    </header>
    {message && <p role="status" className="cabms-card p-3">{message}</p>}
    {!options && !message && <p role="status">Loading eligible revisions and completed signoffs…</p>}
    {options && <section className="cabms-card p-5 space-y-3">
      <label className="block">Published compliance template revision
        <select className="block w-full mt-1" value={templateId} onChange={event => { setTemplateId(event.target.value); setReceipt(null); idempotency.current = null; }}>
          {options.template_revisions.length === 0 && <option value="">No published compliance revisions</option>}
          {options.template_revisions.map(item => <option key={item.template_revision_id} value={item.template_revision_id}>{item.document_title} — {item.template_name} ({item.template_version})</option>)}
        </select>
      </label>
      <label className="block">Completed signed occurrence
        <select className="block w-full mt-1" value={signoffKey} onChange={event => { setSignoffKey(event.target.value); setReceipt(null); idempotency.current = null; }}>
          {options.completed_signoffs.length === 0 && <option value="">No completed signoffs in this workspace</option>}
          {options.completed_signoffs.map(item => <option key={`${item.job_id}-${item.occurrence_key}-${item.answer_version}`} value={`${item.job_id}\0${item.occurrence_key}\0${item.answer_version}`}>{item.job_title} — {item.occurrence_key} (answer {item.answer_version})</option>)}
        </select>
      </label>
      <button type="button" className="cw-primary" disabled={busy || !templateId || !selectedSignoff} onClick={() => void createPreview()}>
        {busy ? 'Generating and verifying…' : 'Generate private preview'}
      </button>
    </section>}
    {receipt && <section className="cabms-card p-5 space-y-2" aria-label="Verified synthetic preview receipt">
      <h2 className="font-semibold">PREVIEW_ONLY receipt</h2>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
        <div><dt>Receipt</dt><dd className="font-mono break-all">{receipt.receipt_id}</dd></div>
        <div><dt>Template revision</dt><dd className="font-mono break-all">{receipt.template_revision_id}</dd></div>
        <div><dt>SHA-256</dt><dd className="font-mono break-all">{receipt.content_sha256}</dd></div>
        <div><dt>Bytes</dt><dd>{receipt.byte_length}</dd></div>
        <div><dt>Retention until</dt><dd>{new Date(receipt.retention_until_ms).toLocaleDateString('en-AU', { timeZone: 'Australia/Brisbane' })}</dd></div>
        <div><dt>Issuer</dt><dd>{receipt.issuer_label}</dd></div>
      </dl>
      {previewUrl && <iframe title="Private synthetic compliance PDF preview" src={previewUrl} className="w-full h-[70vh] border rounded" />}
    </section>}
  </section>;
}
