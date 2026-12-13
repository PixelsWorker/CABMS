import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SyntheticDocumentPreviewsView } from '../src/views/SyntheticDocumentPreviewsView.tsx';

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
    const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent?.includes('Generate private preview'));
    assert.ok(button);
    await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(container.textContent ?? '', /PREVIEW_ONLY receipt/);
    assert.match(container.textContent ?? '', /Private synthetic preview verified/);
    assert.equal(container.querySelector('iframe')?.getAttribute('src'), 'blob:synthetic-preview');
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
