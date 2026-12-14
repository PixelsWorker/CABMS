import React from 'react';
import { syntheticDocumentPreviewsClient, type SyntheticPreviewOptions, type SyntheticPreviewReceipt } from '../services/syntheticDocumentPreviewsClient.ts';

export function SyntheticDocumentPreviewsView({
  workspaceId, role, token,
}: { workspaceId: string; role: string | undefined; token: () => Promise<string> }) {
  const scopeKey = JSON.stringify([workspaceId, role]);
  const scopeRevision = React.useRef({ key: scopeKey, revision: 0 });
  const mounted = React.useRef(false);
  const activePreviewUrl = React.useRef<string | null>(null);
  if (scopeRevision.current.key !== scopeKey) {
    scopeRevision.current = { key: scopeKey, revision: scopeRevision.current.revision + 1 };
  }
  const captureScope = () => {
    const revision = scopeRevision.current.revision;
    return () => mounted.current && scopeRevision.current.revision === revision;
  };
  const [optionsState, setOptionsState] = React.useState<{ scopeKey: string; value: SyntheticPreviewOptions } | null>(null);
  const [templateId, setTemplateId] = React.useState('');
  const [signoffKey, setSignoffKey] = React.useState('');
  const [receiptState, setReceiptState] = React.useState<{ scopeKey: string; value: SyntheticPreviewReceipt } | null>(null);
  const [previewState, setPreviewState] = React.useState<{ scopeKey: string; url: string } | null>(null);
  const [busyState, setBusyState] = React.useState<{ scopeKey: string; value: boolean }>({ scopeKey: '', value: false });
  const [messageState, setMessageState] = React.useState<{ scopeKey: string; value: string }>({ scopeKey: '', value: '' });
  const idempotency = React.useRef<{ selection: string; key: string } | null>(null);
  const allowed = role === 'owner_admin' || role === 'super_admin';
  const options = optionsState?.scopeKey === scopeKey ? optionsState.value : null;
  const receipt = receiptState?.scopeKey === scopeKey ? receiptState.value : null;
  const previewUrl = previewState?.scopeKey === scopeKey ? previewState.url : '';
  const busy = busyState.scopeKey === scopeKey && busyState.value;
  const message = messageState.scopeKey === scopeKey ? messageState.value : '';

  React.useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      scopeRevision.current.revision++;
      const url = activePreviewUrl.current;
      if (url) {
        URL.revokeObjectURL(url);
        activePreviewUrl.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    let active = true;
    const currentScope = captureScope();
    setOptionsState(null); setTemplateId(''); setSignoffKey(''); setReceiptState(null); setPreviewState(null);
    setBusyState({ scopeKey, value: false }); setMessageState({ scopeKey, value: '' });
    idempotency.current = null;
    if (!allowed) return () => { active = false; };
    void syntheticDocumentPreviewsClient.options(token, workspaceId).then(value => {
      if (!active || !currentScope()) return;
      setOptionsState({ scopeKey, value }); setTemplateId(value.template_revisions[0]?.template_revision_id ?? '');
      const signoff = value.completed_signoffs[0];
      setSignoffKey(signoff ? `${signoff.job_id}\0${signoff.occurrence_key}\0${signoff.answer_version}` : '');
    }).catch(error => { if (active && currentScope()) setMessageState({ scopeKey, value: error instanceof Error ? error.message : 'Synthetic preview is unavailable in this environment.' }); });
    return () => { active = false; };
  }, [allowed, token, workspaceId, scopeKey]);

  React.useEffect(() => () => {
    if (previewState?.url && activePreviewUrl.current === previewState.url) {
      URL.revokeObjectURL(previewState.url);
      activePreviewUrl.current = null;
    }
  }, [previewState]);

  const selectedSignoff = options?.completed_signoffs.find(item =>
    `${item.job_id}\0${item.occurrence_key}\0${item.answer_version}` === signoffKey);

  const createPreview = async () => {
    if (!selectedSignoff || !templateId || busy) return;
    const currentScope = captureScope();
    const selection = JSON.stringify([workspaceId, templateId, selectedSignoff.job_id, selectedSignoff.occurrence_key, selectedSignoff.answer_version]);
    if (!idempotency.current || idempotency.current.selection !== selection) {
      idempotency.current = { selection, key: crypto.randomUUID() };
    }
    setBusyState({ scopeKey, value: true }); setMessageState({ scopeKey, value: '' }); setReceiptState(null); setPreviewState(null);
    try {
      const created = await syntheticDocumentPreviewsClient.create(token, workspaceId, {
        job_id: selectedSignoff.job_id,
        occurrence_key: selectedSignoff.occurrence_key,
        answer_version: selectedSignoff.answer_version,
        template_revision_id: templateId,
        idempotency_key: idempotency.current.key,
      });
      if (!currentScope()) return;
      const pdf = await syntheticDocumentPreviewsClient.retrieve(token, workspaceId, created.receipt_id);
      if (!currentScope()) return;
      const url = URL.createObjectURL(pdf);
      if (!currentScope()) {
        URL.revokeObjectURL(url);
        return;
      }
      activePreviewUrl.current = url;
      setPreviewState({ scopeKey, url });
      setReceiptState({ scopeKey, value: created });
      idempotency.current = null;
      setMessageState({ scopeKey, value: 'Private synthetic preview verified. It has not been issued or delivered.' });
    } catch (error) {
      if (currentScope()) setMessageState({ scopeKey, value: error instanceof Error ? error.message : 'Synthetic preview could not be verified.' });
    } finally { if (currentScope()) setBusyState({ scopeKey, value: false }); }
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
      {(options.template_revisions.length === 0 || options.completed_signoffs.length === 0) && <p role="status" className="text-sm">Preview requires both a published compliance template revision and a completed signed occurrence in this workspace. {options.template_revisions.length === 0 && 'No eligible published revisions are available; publish an approved compliance template first. '} {options.completed_signoffs.length === 0 && 'No completed signed occurrences are available; complete and sign a compliant job first.'}</p>}
      <label className="block">Published compliance template revision
        <select className="block w-full mt-1" value={templateId} onChange={event => { setTemplateId(event.target.value); setReceiptState(null); setPreviewState(null); idempotency.current = null; }}>
          {options.template_revisions.length === 0 && <option value="">No published compliance revisions</option>}
          {options.template_revisions.map(item => <option key={item.template_revision_id} value={item.template_revision_id}>{item.document_title} — {item.template_name} ({item.template_version})</option>)}
        </select>
      </label>
      <label className="block">Completed signed occurrence
        <select className="block w-full mt-1" value={signoffKey} onChange={event => { setSignoffKey(event.target.value); setReceiptState(null); setPreviewState(null); idempotency.current = null; }}>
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
      {previewUrl && <a className="cw-primary inline-flex" href={previewUrl} download={`synthetic-preview-${receipt.receipt_id}.pdf`}>Download verified private preview</a>}
      {previewUrl && <iframe title="Private synthetic compliance PDF preview" src={previewUrl} className="w-full h-[70vh] border rounded" />}
    </section>}
  </section>;
}
