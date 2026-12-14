import React from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowRight, faCircleCheck, faFileLines, faTriangleExclamation } from '@fortawesome/free-solid-svg-icons';
import { syntheticDocumentPreviewsClient, type SyntheticPreviewOptions, type SyntheticPreviewReceipt } from '../services/syntheticDocumentPreviewsClient.ts';

type PreviewDestination = 'templates' | 'compliance' | 'jobs';

const workflowSteps = ['Select document', 'Verify details', 'Generate', 'Preview'] as const;

export function SyntheticDocumentPreviewsView({
  workspaceId, role, token, onNavigate,
}: {
  workspaceId: string;
  role: string | undefined;
  token: () => Promise<string>;
  onNavigate?: (destination: PreviewDestination) => void;
}) {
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
  const [documentTypeId, setDocumentTypeId] = React.useState('');
  const [templateId, setTemplateId] = React.useState('');
  const [signoffKey, setSignoffKey] = React.useState('');
  const [receiptState, setReceiptState] = React.useState<{ scopeKey: string; value: SyntheticPreviewReceipt } | null>(null);
  const [previewState, setPreviewState] = React.useState<{ scopeKey: string; url: string } | null>(null);
  const [serverValidatedState, setServerValidatedState] = React.useState<{ scopeKey: string; value: boolean }>({ scopeKey: '', value: false });
  const [busyState, setBusyState] = React.useState<{ scopeKey: string; value: boolean }>({ scopeKey: '', value: false });
  const [messageState, setMessageState] = React.useState<{ scopeKey: string; value: string }>({ scopeKey: '', value: '' });
  const [reloadVersion, setReloadVersion] = React.useState(0);
  const idempotency = React.useRef<{ selection: string; key: string } | null>(null);

  const allowed = role === 'owner_admin' || role === 'super_admin';
  const options = optionsState?.scopeKey === scopeKey ? optionsState.value : null;
  const receipt = receiptState?.scopeKey === scopeKey ? receiptState.value : null;
  const previewUrl = previewState?.scopeKey === scopeKey ? previewState.url : '';
  const serverValidated = serverValidatedState.scopeKey === scopeKey && serverValidatedState.value;
  const busy = busyState.scopeKey === scopeKey && busyState.value;
  const message = messageState.scopeKey === scopeKey ? messageState.value : '';
  const templateRevisions = options?.template_revisions.filter(item => item.document_type_id === documentTypeId) ?? [];
  const documentTypes = Array.from(new Map((options?.template_revisions ?? []).map(item => [item.document_type_id, {
    id: item.document_type_id,
    code: item.document_type_code,
    title: item.document_title,
  }])).values());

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
    setOptionsState(null);
    setDocumentTypeId('');
    setTemplateId('');
    setSignoffKey('');
    setReceiptState(null);
    setPreviewState(null);
    setServerValidatedState({ scopeKey, value: false });
    setBusyState({ scopeKey, value: false });
    setMessageState({ scopeKey, value: '' });
    idempotency.current = null;
    if (!allowed) return () => { active = false; };
    void syntheticDocumentPreviewsClient.options(token, workspaceId).then(value => {
      if (!active || !currentScope()) return;
      setOptionsState({ scopeKey, value });
    }).catch(error => {
      if (active && currentScope()) setMessageState({
        scopeKey,
        value: error instanceof Error ? error.message : 'Document preview options could not be loaded.',
      });
    });
    return () => { active = false; };
  }, [allowed, token, workspaceId, scopeKey, reloadVersion]);

  React.useEffect(() => () => {
    if (previewState?.url && activePreviewUrl.current === previewState.url) {
      URL.revokeObjectURL(previewState.url);
      activePreviewUrl.current = null;
    }
  }, [previewState]);

  const selectedSignoff = options?.completed_signoffs.find(item =>
    `${item.job_id}\0${item.occurrence_key}\0${item.answer_version}` === signoffKey);
  const selectionReady = Boolean(documentTypeId && templateId && selectedSignoff);
  const activeStep = previewUrl ? 4 : busy ? 3 : selectionReady && serverValidated ? 3 :
    (documentTypeId || templateId || signoffKey) ? 2 : 1;
  const hasPublishedRevisions = (options?.template_revisions.length ?? 0) > 0;
  const hasSignedRecords = (options?.completed_signoffs.length ?? 0) > 0;

  const resetGeneratedState = () => {
    setReceiptState(null);
    setPreviewState(null);
    setServerValidatedState({ scopeKey, value: false });
    setMessageState({ scopeKey, value: '' });
    idempotency.current = null;
  };

  const changeDocumentType = (nextType: string) => {
    setDocumentTypeId(nextType);
    setTemplateId('');
    resetGeneratedState();
  };

  const changeTemplate = (nextTemplate: string) => {
    setTemplateId(nextTemplate);
    resetGeneratedState();
  };

  const changeSignoff = (nextSignoff: string) => {
    setSignoffKey(nextSignoff);
    resetGeneratedState();
  };

  const retryOptions = () => {
    setMessageState({ scopeKey, value: '' });
    setReloadVersion(value => value + 1);
  };

  const createPreview = async () => {
    if (!selectedSignoff || !documentTypeId || !templateId || busy) return;
    const currentScope = captureScope();
    const selection = JSON.stringify([workspaceId, documentTypeId, templateId, selectedSignoff.job_id, selectedSignoff.occurrence_key, selectedSignoff.answer_version]);
    if (!idempotency.current || idempotency.current.selection !== selection) {
      idempotency.current = { selection, key: crypto.randomUUID() };
    }
    setBusyState({ scopeKey, value: true });
    setMessageState({ scopeKey, value: '' });
    setReceiptState(null);
    setPreviewState(null);
    setServerValidatedState({ scopeKey, value: false });
    try {
      const created = await syntheticDocumentPreviewsClient.create(token, workspaceId, {
        job_id: selectedSignoff.job_id,
        occurrence_key: selectedSignoff.occurrence_key,
        answer_version: selectedSignoff.answer_version,
        template_revision_id: templateId,
        idempotency_key: idempotency.current.key,
      });
      if (!currentScope()) return;
      setServerValidatedState({ scopeKey, value: true });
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
      setMessageState({ scopeKey, value: 'Private synthetic preview verified. This PDF is marked PREVIEW_ONLY and has not been issued or delivered.' });
    } catch (error) {
      if (currentScope()) setMessageState({
        scopeKey,
        value: error instanceof Error ? error.message : 'The private preview could not be verified. Retry to reconcile the same request.',
      });
    } finally {
      if (currentScope()) setBusyState({ scopeKey, value: false });
    }
  };

  if (!allowed) return <section className="cabms-card p-5" role="alert" aria-labelledby="synthetic-preview-denied-title"><h1 id="synthetic-preview-denied-title">Access denied</h1><p>Synthetic document previews require workspace administrator access.</p></section>;

  return <section className="space-y-5" aria-labelledby="synthetic-preview-title">
    <header className="space-y-3">
      <div className="flex items-start gap-3">
        <span className="cabms-card-subtle flex h-11 w-11 shrink-0 items-center justify-center" aria-hidden="true">
          <FontAwesomeIcon icon={faFileLines} className="h-5 w-5 cabms-brand-accent-text" />
        </span>
        <div className="min-w-0">
          <h1 id="synthetic-preview-title" className="text-xl font-bold text-(--cabms-text-primary)">Compliance Documents</h1>
          <p className="mt-1 text-sm text-(--cabms-text-secondary)">Generate and review document previews from workspace compliance records.</p>
        </div>
      </div>
      <p className="cabms-card-subtle px-4 py-3 text-sm font-semibold">SYNTHETIC TEST ISSUER (NO LEGAL ENTITY) <span aria-hidden="true">·</span> PREVIEW ONLY</p>
    </header>

    <ol className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Document preview workflow">
      {workflowSteps.map((step, index) => {
        const number = index + 1;
        const complete = number < activeStep;
        const current = number === activeStep;
        return <li key={step} className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-sm font-bold ${complete ? 'cabms-badge-completed' : current ? 'cabms-tab-active' : 'cabms-card-subtle'}`} aria-hidden="true">
              {complete ? <FontAwesomeIcon icon={faCircleCheck} className="h-4 w-4" /> : number}
            </span>
            {index < workflowSteps.length - 1 && <span className="hidden h-px flex-1 bg-(--cabms-border-base) sm:block" aria-hidden="true" />}
          </div>
          <span className={`mt-2 block text-xs font-semibold ${current ? 'text-(--cabms-text-primary)' : 'text-(--cabms-text-secondary)'}`} aria-current={current ? 'step' : undefined}>{step}</span>
        </li>;
      })}
    </ol>

    {message && <div role={previewUrl ? 'status' : 'alert'} className={`cabms-card flex items-start gap-3 p-4 text-sm ${previewUrl ? 'cabms-badge-completed' : ''}`}>
      <FontAwesomeIcon icon={previewUrl ? faCircleCheck : faTriangleExclamation} className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p>{message}</p>
    </div>}

    {!options && !message && <div className="cabms-card p-5" role="status" aria-live="polite">
      <p className="font-semibold">Loading document options…</p>
      <p className="mt-1 text-sm text-(--cabms-text-secondary)">Checking published revisions and completed signed records for this workspace.</p>
    </div>}

    {message && !options && <div className="cabms-card p-5">
      <p className="text-sm text-(--cabms-text-secondary)">Document options are unavailable. Your workspace data has not been changed.</p>
      <button type="button" className="cabms-btn-primary mt-4 rounded-md px-4 py-2" onClick={retryOptions}>Retry loading options</button>
    </div>}

    {options && <>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="cabms-card min-w-0 p-5" aria-labelledby="document-configuration-title">
          <h2 id="document-configuration-title" className="text-base font-bold">Document configuration</h2>
          <div className="mt-5 space-y-4">
            <div>
              <label htmlFor="synthetic-document-type" className="mb-1.5 block text-sm font-semibold">Document type</label>
              <select id="synthetic-document-type" className="cabms-input min-h-11 w-full rounded-md px-3 py-2" value={documentTypeId} disabled={busy || documentTypes.length === 0} onChange={event => changeDocumentType(event.target.value)}>
                <option value="">{documentTypes.length ? 'Select document type' : 'No published document types'}</option>
                {documentTypes.map(item => <option key={item.id} value={item.id}>{item.title} ({item.code})</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="synthetic-template-revision" className="mb-1.5 block text-sm font-semibold">Published template revision</label>
              <select id="synthetic-template-revision" className="cabms-input min-h-11 w-full rounded-md px-3 py-2" value={templateId} disabled={busy || !documentTypeId || templateRevisions.length === 0} onChange={event => changeTemplate(event.target.value)}>
                <option value="">{!documentTypeId ? 'Select a document type first' : templateRevisions.length ? 'Select published revision' : 'No published revisions for this type'}</option>
                {templateRevisions.map(item => <option key={item.template_revision_id} value={item.template_revision_id}>{item.template_name} · {item.template_version}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="synthetic-compliance-record" className="mb-1.5 block text-sm font-semibold">Completed signed compliance record</label>
              <select id="synthetic-compliance-record" className="cabms-input min-h-11 w-full rounded-md px-3 py-2" value={signoffKey} disabled={busy || !hasSignedRecords} onChange={event => changeSignoff(event.target.value)}>
                <option value="">{hasSignedRecords ? 'Select completed record' : 'No completed signed records'}</option>
                {options.completed_signoffs.map(item => <option key={`${item.job_id}-${item.occurrence_key}-${item.answer_version}`} value={`${item.job_id}\0${item.occurrence_key}\0${item.answer_version}`}>{item.job_title} · {item.occurrence_key} · answer {item.answer_version}</option>)}
              </select>
            </div>
          </div>

          <div className="cabms-card-subtle mt-5 space-y-3 p-4" aria-labelledby="preview-prerequisites-title" role="status">
            <h3 id="preview-prerequisites-title" className="font-semibold">Required before generation</h3>
            <ul className="space-y-2 text-sm">
              <li className="flex items-start gap-2">
                <FontAwesomeIcon icon={hasPublishedRevisions ? faCircleCheck : faTriangleExclamation} className={`mt-0.5 h-4 w-4 shrink-0 ${hasPublishedRevisions ? 'cabms-accent-success' : 'cabms-accent-warning'}`} aria-hidden="true" />
                <span>{hasPublishedRevisions ? 'Published compliance template revision available' : 'Publish an eligible compliance template revision'}</span>
              </li>
              <li className="flex items-start gap-2">
                <FontAwesomeIcon icon={hasSignedRecords ? faCircleCheck : faTriangleExclamation} className={`mt-0.5 h-4 w-4 shrink-0 ${hasSignedRecords ? 'cabms-accent-success' : 'cabms-accent-warning'}`} aria-hidden="true" />
                <span>{hasSignedRecords ? 'Completed signed compliance record available' : 'Complete and authorize a compliance sign-off'}</span>
              </li>
            </ul>
            {(!hasPublishedRevisions || !hasSignedRecords) && <div className="flex flex-wrap gap-2 border-t border-(--cabms-border-base) pt-3">
              {!hasPublishedRevisions && <button type="button" className="cabms-btn-primary inline-flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm" disabled={!onNavigate || busy} onClick={() => onNavigate?.('templates')}>Open Templates &amp; Content <FontAwesomeIcon icon={faArrowRight} className="h-3 w-3" aria-hidden="true" /></button>}
              {!hasSignedRecords && <>
                <button type="button" className="cabms-btn-primary inline-flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm" disabled={!onNavigate || busy} onClick={() => onNavigate?.('compliance')}>Open Compliance &amp; Forms <FontAwesomeIcon icon={faArrowRight} className="h-3 w-3" aria-hidden="true" /></button>
                <button type="button" className="cabms-input inline-flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold" disabled={!onNavigate || busy} onClick={() => onNavigate?.('jobs')}>Open Jobs <FontAwesomeIcon icon={faArrowRight} className="h-3 w-3" aria-hidden="true" /></button>
              </>}
            </div>}
          </div>

          {selectionReady && <div className="cabms-card-subtle mt-4 p-4 text-sm" role="note">
            <h3 className="font-semibold">Verify details</h3>
            <p className="mt-1 text-(--cabms-text-secondary)">The published revision and signed record are listed independently. Selecting one of each does not confirm that they are compatible; the server validates the request when you generate.</p>
            {serverValidated && <p className="mt-2 flex items-center gap-2 font-semibold cabms-accent-success"><FontAwesomeIcon icon={faCircleCheck} className="h-4 w-4" aria-hidden="true" />The server accepted this preview request.</p>}
          </div>}
        </section>

        <section className="cabms-card min-w-0 p-5" aria-labelledby="document-preview-panel-title">
          <h2 id="document-preview-panel-title" className="text-base font-bold">Document preview</h2>
          <div className="cabms-card-subtle mt-4 flex min-h-[20rem] flex-col items-center justify-center overflow-hidden p-4 text-center sm:min-h-[26rem]">
            {previewUrl && receipt ? <iframe title="Private synthetic compliance PDF preview" src={previewUrl} className="h-[65vh] min-h-[20rem] w-full rounded-md border border-(--cabms-border-base) bg-white" /> : <div className="max-w-sm">
              <FontAwesomeIcon icon={faFileLines} className="h-8 w-8 cabms-brand-accent-text" aria-hidden="true" />
              <p className="mt-4 font-semibold">Your generated PDF will appear here</p>
              <p className="mt-2 text-sm text-(--cabms-text-secondary)">No document is shown until the Worker confirms the request and private PDF retrieval succeeds.</p>
              {busy && <p className="mt-4 flex items-center justify-center gap-2 text-sm font-semibold" role="status"><span className="h-4 w-4 animate-spin rounded-full border-2 border-(--cabms-border-base) border-t-(--cabms-brand-primary)" aria-hidden="true" />Generating and verifying private document…</p>}
            </div>}
          </div>
          {receipt && previewUrl && <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-(--cabms-text-secondary)">Private preview verified · PREVIEW_ONLY</p>
            <a className="cabms-btn-primary inline-flex min-h-11 items-center justify-center rounded-md px-4 py-2" href={previewUrl} download={`synthetic-preview-${receipt.receipt_id}.pdf`}>Download preview PDF</a>
          </div>}
        </section>
      </div>

      {receipt && <section className="cabms-card p-5" aria-label="Verified synthetic preview receipt">
        <h2 className="text-base font-bold">Verified preview details</h2>
        <dl className="mt-4 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div><dt className="text-(--cabms-text-secondary)">Receipt</dt><dd className="mt-1 break-all font-mono">{receipt.receipt_id}</dd></div>
          <div><dt className="text-(--cabms-text-secondary)">Template revision</dt><dd className="mt-1 break-all font-mono">{receipt.template_revision_id}</dd></div>
          <div><dt className="text-(--cabms-text-secondary)">Content SHA-256</dt><dd className="mt-1 break-all font-mono">{receipt.content_sha256}</dd></div>
          <div><dt className="text-(--cabms-text-secondary)">PDF size</dt><dd className="mt-1">{receipt.byte_length.toLocaleString()} bytes</dd></div>
          <div><dt className="text-(--cabms-text-secondary)">Retention metadata</dt><dd className="mt-1">Until {new Date(receipt.retention_until_ms).toLocaleDateString('en-AU', { timeZone: 'Australia/Brisbane' })}</dd></div>
          <div><dt className="text-(--cabms-text-secondary)">Issuer</dt><dd className="mt-1">{receipt.issuer_label}</dd></div>
        </dl>
        <p className="mt-4 text-sm font-semibold">PREVIEW ONLY. This synthetic document is not a legal certificate and has not been issued or delivered.</p>
      </section>}

      <footer className="cabms-card flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="font-semibold">Development preview only</p>
          <p className="mt-1 text-sm text-(--cabms-text-secondary)">Synthetic issuer · no legal issue, email send, or external delivery.</p>
        </div>
        <button type="button" className="cabms-btn-primary min-h-11 w-full rounded-md px-5 py-2 sm:w-auto" data-testid="generate-private-preview" disabled={!selectionReady || busy} onClick={() => void createPreview()}>
          {busy ? 'Generating preview…' : receipt ? 'Generate another preview' : 'Generate preview'}
        </button>
      </footer>
    </>}
  </section>;
}
