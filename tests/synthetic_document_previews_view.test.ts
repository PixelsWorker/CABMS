import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SyntheticDocumentPreviewsView } from '../src/views/SyntheticDocumentPreviewsView.tsx';
import { waitForReact } from './support/waitForReact.ts';

async function selectPreviewInputs(container: HTMLElement, dom: JSDOM, source = { revisionId: 'revision-1', jobId: 'job-1' }) {
  const selections = [
    ['#synthetic-document-type', 'cotc'],
    ['#synthetic-template-revision', source.revisionId],
    ['#synthetic-compliance-record', [source.jobId, 'cotc', '1'].join('\0')],
  ] as const;
  for (const [selector, value] of selections) {
    const input = container.querySelector(selector) as HTMLSelectElement | null;
    assert.ok(input, `expected ${selector}`);
    if (input.value === value) continue;
    await act(async () => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  }
}

function generateButton(container: HTMLElement) {
  return container.querySelector('[data-testid="generate-private-preview"]') as HTMLButtonElement | null;
}

test('synthetic preview UI gates non-admin users and completes authenticated preview journey', async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) });
    if (url.endsWith('/options')) return Response.json({ workspace_id: 'solarcell', status: 'SYNTHETIC_PREVIEW_MODE', notice: 'Preview only',
      template_revisions: [{ template_revision_id: 'revision-1', template_version: 'v1', template_id: 'template-1', template_name: 'CoTC', document_type_id: 'cotc', document_type_code: 'COTC', document_title: 'Certificate' }],
      completed_signoffs: [{ job_id: 'job-1', job_title: 'Synthetic job', occurrence_key: 'cotc', answer_version: 1 }] });
    if (method === 'POST') return Response.json({ receipt_id: '11111111-1111-4111-8111-111111111111', workspace_id: 'solarcell', job_id: 'job-1', template_revision_id: 'revision-1', document_type_id: 'cotc', issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', source_sha256: 'a'.repeat(64), content_sha256: 'b'.repeat(64), byte_length: 8, status: 'PREVIEW_ONLY', preview_state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: Date.UTC(2031, 11, 13), content_path: '/api/v1/workspaces/solarcell/documents/previews/11111111-1111-4111-8111-111111111111/content' }, { status: 201 });
    return new Response(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), { status: 200, headers: { 'X-Preview-Status': 'PREVIEW_ONLY' } });
  };
  Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:synthetic-preview', configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, configurable: true });
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId: 'solarcell', role: 'office_staff', token: async () => 'fixture' })); });
    assert.match(container.textContent ?? '', /Access denied/);
    assert.equal(calls.length, 0, 'non-admin UI makes no API call');
    await act(async () => { root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId: 'solarcell', role: 'owner_admin', token: async () => 'fixture' })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.ok(container.textContent?.includes('Published compliance template revision'));
    await selectPreviewInputs(container, dom);
    assert.match(container.textContent ?? '', /does not confirm that they are compatible/i);
    const button = generateButton(container);
    assert.ok(button);
    await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(container.textContent ?? '', /Verified preview details/);
    assert.match(container.textContent ?? '', /Private synthetic preview verified/);
    assert.equal(container.querySelector('iframe')?.getAttribute('src'), 'blob:synthetic-preview');
    const download = container.querySelector('a[download]') as HTMLAnchorElement | null;
    assert.equal(download?.href, 'blob:synthetic-preview', 'download uses the authenticated private-retrieval blob');
    assert.match(download?.download || '', /^synthetic-preview-.*\.pdf$/);
    const post = calls.find(call => call.method === 'POST');
    assert.equal(post?.body?.template_revision_id, 'revision-1');
    assert.equal(post?.body?.job_id, 'job-1');
    assert.match(String(post?.body?.idempotency_key), /^[0-9a-f-]{36}$/);
    assert.equal(calls.length, 3, 'options, one idempotent create, and private content retrieval only');
  } finally {
    await act(async () => { root.unmount(); }); dom.window.close();
    globalThis.fetch = originalFetch;
    Object.defineProperty(URL, 'createObjectURL', { value: originalCreate, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: originalRevoke, configurable: true });
  }
});

test('synthetic preview UI explains both prerequisites when no eligible source records exist', async () => {
  const originalFetch = globalThis.fetch;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = async () => Response.json({ workspace_id: 'solarcell', status: 'SYNTHETIC_PREVIEW_MODE', notice: 'Preview only', template_revisions: [], completed_signoffs: [] });
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId: 'solarcell', role: 'owner_admin', token: async () => 'fixture' })); await new Promise(resolve => setTimeout(resolve, 0)); });
    const guidance = container.querySelector('[role="status"]')?.textContent || '';
    assert.match(guidance, /publish an eligible compliance template revision/i);
    assert.match(guidance, /complete and authorize a compliance sign-off/i);
    assert.equal(generateButton(container)?.hasAttribute('disabled'), true);
  } finally {
    await act(async () => { root.unmount(); }); dom.window.close(); globalThis.fetch = originalFetch; delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  }
});

test('preview receipt stays unverified until private retrieval succeeds and retry reuses the idempotency key', async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let retrievalAttempts = 0;
  const createBodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/options')) return Response.json({ workspace_id: 'solarcell', status: 'SYNTHETIC_PREVIEW_MODE', notice: 'Preview only',
      template_revisions: [{ template_revision_id: 'revision-1', template_version: 'v1', template_id: 'template-1', template_name: 'CoTC', document_type_id: 'cotc', document_type_code: 'COTC', document_title: 'Certificate' }],
      completed_signoffs: [{ job_id: 'job-1', job_title: 'Synthetic job', occurrence_key: 'cotc', answer_version: 1 }] });
    if (method === 'POST') {
      createBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ receipt_id: '11111111-1111-4111-8111-111111111111', workspace_id: 'solarcell', job_id: 'job-1', template_revision_id: 'revision-1', document_type_id: 'cotc', issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', source_sha256: 'a'.repeat(64), content_sha256: 'b'.repeat(64), byte_length: 8, status: 'PREVIEW_ONLY', preview_state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: Date.UTC(2031, 11, 13), content_path: '/api/v1/workspaces/solarcell/documents/previews/11111111-1111-4111-8111-111111111111/content' }, { status: 201 });
    }
    retrievalAttempts++;
    if (retrievalAttempts === 1) return Response.json({ detail: 'Private content verification unavailable.' }, { status: 503 });
    return new Response(new Blob(['%PDF-1.7 synthetic']), { status: 200, headers: { 'X-Preview-Status': 'PREVIEW_ONLY' } });
  };
  Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:synthetic-preview-retry', configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, configurable: true });
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const clickGenerate = async () => {
    await selectPreviewInputs(container, dom);
    const button = generateButton(container);
    assert.ok(button);
    await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
  };
  try {
    await act(async () => { root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId: 'solarcell', role: 'owner_admin', token: async () => 'fixture' })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await clickGenerate();
    assert.equal(container.querySelector('[aria-label="Verified synthetic preview receipt"]'), null, 'a create response alone is not a verified receipt');
    assert.doesNotMatch(container.textContent ?? '', /PREVIEW_ONLY receipt/);
    assert.doesNotMatch(container.textContent ?? '', /Private synthetic preview verified/);
    assert.equal(container.querySelector('iframe'), null, 'no PDF is shown before private content retrieval succeeds');
    assert.match(container.textContent ?? '', /Private content verification unavailable/);
    assert.equal(createBodies.length, 1);

    await clickGenerate();
    assert.equal(createBodies.length, 2);
    assert.equal(createBodies[1].idempotency_key, createBodies[0].idempotency_key, 'retry reuses the original idempotency key');
    assert.ok(container.querySelector('[aria-label="Verified synthetic preview receipt"]'));
    assert.match(container.textContent ?? '', /Private synthetic preview verified/);
    assert.equal(container.querySelector('iframe')?.getAttribute('src'), 'blob:synthetic-preview-retry');
    assert.equal(retrievalAttempts, 2);
  } finally {
    await act(async () => { root.unmount(); }); dom.window.close();
    globalThis.fetch = originalFetch;
    Object.defineProperty(URL, 'createObjectURL', { value: originalCreate, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: originalRevoke, configurable: true });
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  }
});

for (const deferredAt of ['create', 'retrieve'] as const) test(`old workspace ${deferredAt} completion cannot publish a verified preview`, async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let releaseCreate!: (response: Response) => void;
  let releaseRetrieve!: (response: Response) => void;
  let oldCreateStarted = false;
  let oldRetrieveStarted = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const workspace = url.pathname.split('/')[4];
    if (url.pathname.endsWith('/options')) return Response.json({ workspace_id: workspace, status: 'SYNTHETIC_PREVIEW_MODE', notice: 'Preview only',
      template_revisions: [{ template_revision_id: `${workspace}-revision`, template_version: 'v1', template_id: `${workspace}-template`, template_name: `${workspace} template`, document_type_id: 'cotc', document_type_code: 'COTC', document_title: 'Certificate' }],
      completed_signoffs: [{ job_id: `${workspace}-job`, job_title: `${workspace} job`, occurrence_key: 'cotc', answer_version: 1 }] });
    if (method === 'POST') {
      if (workspace === 'solarcell' && deferredAt === 'create') {
        oldCreateStarted = true;
        return new Promise<Response>(resolve => { releaseCreate = resolve; });
      }
      return Response.json({ receipt_id: `${workspace}-receipt`, workspace_id: workspace, job_id: `${workspace}-job`, template_revision_id: `${workspace}-revision`, document_type_id: 'cotc', issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', source_sha256: 'a'.repeat(64), content_sha256: 'b'.repeat(64), byte_length: 8, status: 'PREVIEW_ONLY', preview_state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: Date.UTC(2031, 11, 13), content_path: `/api/v1/workspaces/${workspace}/documents/previews/${workspace}-receipt/content` }, { status: 201 });
    }
    if (workspace === 'solarcell' && deferredAt === 'retrieve') {
      oldRetrieveStarted = true;
      return new Promise<Response>(resolve => { releaseRetrieve = resolve; });
    }
    return new Response(new Blob(['%PDF-1.7 synthetic']), { status: 200, headers: { 'X-Preview-Status': 'PREVIEW_ONLY' } });
  };
  Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stale-preview', configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, configurable: true });
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const token = async () => 'fixture';
  const render = async (workspaceId: string) => act(async () => {
    root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId, role: 'owner_admin', token }));
    await Promise.resolve();
  });
  const generate = async (source: { revisionId: string; jobId: string }) => {
    await selectPreviewInputs(container, dom, source);
    const button = generateButton(container);
    assert.ok(button);
    await act(async () => { button.click(); await Promise.resolve(); });
  };
  try {
    await render('solarcell');
    await waitForReact(() => assert.ok(container.querySelector('#synthetic-document-type option[value="cotc"]')));
    await selectPreviewInputs(container, dom, { revisionId: 'solarcell-revision', jobId: 'solarcell-job' });
    await generate({ revisionId: 'solarcell-revision', jobId: 'solarcell-job' });
    if (deferredAt === 'create') await waitForReact(() => assert.equal(oldCreateStarted, true));
    else await waitForReact(() => assert.equal(oldRetrieveStarted, true));

    await render('cctv');
    await waitForReact(() => assert.ok(container.querySelector('#synthetic-document-type option[value="cotc"]')));
    await selectPreviewInputs(container, dom, { revisionId: 'cctv-revision', jobId: 'cctv-job' });
    if (deferredAt === 'create') {
      releaseCreate(Response.json({ receipt_id: 'solarcell-receipt', workspace_id: 'solarcell', job_id: 'solarcell-job', template_revision_id: 'solarcell-revision', document_type_id: 'cotc', issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', source_sha256: 'a'.repeat(64), content_sha256: 'b'.repeat(64), byte_length: 8, status: 'PREVIEW_ONLY', preview_state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: Date.UTC(2031, 11, 13), content_path: '/api/v1/workspaces/solarcell/documents/previews/solarcell-receipt/content' }, { status: 201 }));
    } else {
      releaseRetrieve(new Response(new Blob(['%PDF-1.7 stale']), { status: 200, headers: { 'X-Preview-Status': 'PREVIEW_ONLY' } }));
    }
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.doesNotMatch(container.textContent ?? '', /Verified synthetic preview|PREVIEW_ONLY receipt|Private synthetic preview verified|solarcell-receipt/);
    assert.equal(container.querySelector('iframe'), null, 'old workspace PDF must not render in the new workspace');
    assert.equal(container.querySelector('[aria-label="Verified synthetic preview receipt"]'), null);
  } finally {
    await act(async () => { root.unmount(); }); dom.window.close();
    globalThis.fetch = originalFetch;
    Object.defineProperty(URL, 'createObjectURL', { value: originalCreate, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: originalRevoke, configurable: true });
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  }
});

test('deferred private retrieval after unmount does not allocate or leak an object URL', async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let releaseRetrieve!: (response: Response) => void;
  let retrievalStarted = false;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname.endsWith('/options')) return Response.json({ workspace_id: 'solarcell', status: 'SYNTHETIC_PREVIEW_MODE', notice: 'Preview only',
      template_revisions: [{ template_revision_id: 'revision-1', template_version: 'v1', template_id: 'template-1', template_name: 'CoTC', document_type_id: 'cotc', document_type_code: 'COTC', document_title: 'Certificate' }],
      completed_signoffs: [{ job_id: 'job-1', job_title: 'Synthetic job', occurrence_key: 'cotc', answer_version: 1 }] });
    if (method === 'POST') return Response.json({ receipt_id: 'receipt-1', workspace_id: 'solarcell', job_id: 'job-1', template_revision_id: 'revision-1', document_type_id: 'cotc', issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)', source_sha256: 'a'.repeat(64), content_sha256: 'b'.repeat(64), byte_length: 8, status: 'PREVIEW_ONLY', preview_state: 'READY_FOR_TEST_DELIVERY', retention_until_ms: Date.UTC(2031, 11, 13), content_path: '/api/v1/workspaces/solarcell/documents/previews/receipt-1/content' }, { status: 201 });
    retrievalStarted = true;
    return new Promise<Response>(resolve => { releaseRetrieve = resolve; });
  };
  Object.defineProperty(URL, 'createObjectURL', { value: () => { const value = `blob:private-preview-${createdUrls.length + 1}`; createdUrls.push(value); return value; }, configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: (value: string) => { revokedUrls.push(value); }, configurable: true });
  const container = dom.window.document.createElement('div'); dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SyntheticDocumentPreviewsView, { workspaceId: 'solarcell', role: 'owner_admin', token: async () => 'fixture' })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await selectPreviewInputs(container, dom);
    const generate = generateButton(container);
    assert.ok(generate);
    await act(async () => { generate.click(); await Promise.resolve(); });
    await waitForReact(() => assert.equal(retrievalStarted, true));
    await act(async () => { root.unmount(); });
    releaseRetrieve(new Response(new Blob(['%PDF-1.7 private']), { status: 200, headers: { 'X-Preview-Status': 'PREVIEW_ONLY' } }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(createdUrls, [], 'an unmounted view must not create an object URL for a late PDF');
    assert.deepEqual(revokedUrls, [], 'there must be no late object URL left for cleanup');
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(URL, 'createObjectURL', { value: originalCreate, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: originalRevoke, configurable: true });
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
});
