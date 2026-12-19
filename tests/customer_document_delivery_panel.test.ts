import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { Session } from '../src/context/G01Session.tsx';
import { CustomerDocumentDeliveryPanel } from '../src/components/documents/CustomerDocumentDeliveryPanel.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

test('customer document panel keeps the mock-only boundary visible through an audited simulation', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:3000' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT'];
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const oldFetch = globalThis.fetch;
  setApiBase('http://localhost');
  const calls: Array<{ path: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path: url.pathname, body });
    if (init?.method === 'POST') return Response.json({ mode: 'MOCK_ONLY', delivery_status: 'SIMULATED_NOT_DELIVERED', simulated_outcome: 'SENT', delivery_id: 'mock-delivery-1', idempotent_replay: false, live_delivery_enabled: false, attachment_manifest: [{ artifact_id: 'artifact-1', sha256: 'b'.repeat(64), byte_length: 68 }], attachments_transmitted: false, note: 'The verified PDF was inspected, but no email or attachment was transmitted.' });
    return Response.json({ mode: 'MOCK_ONLY', live_delivery_enabled: false, blocked_reason: null, documents: [{
      job_id: 'job-1', job_title: 'Synthetic completed job', customer_id: 'customer-1', customer_name: 'Test Customer',
      customer_email_masked: 'c***@example.invalid', artifact_id: 'artifact-1', document_type_id: 'doc-1',
      document_title: 'Test certificate', sha256: 'b'.repeat(64), byte_length: 68,
    }] });
  }) as typeof fetch;
  const session: Session = {
    profile: { user: { id: 'office-1', email: 'office@example.invalid', display_name: 'Office' }, memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture-token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  };
  const wait = async (condition: () => boolean, label: string) => {
    for (let i = 0; i < 100 && !condition(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
    assert.ok(condition(), label);
  };
  const props = (element: Element) => {
    const key = Object.keys(element).find(value => value.startsWith('__reactProps$'));
    return (element as any)[key!];
  };
  try {
    await act(async () => root.render(React.createElement(CustomerDocumentDeliveryPanel, { session, workspace: 'solarcell' })));
    await wait(() => !!container.querySelector('button'), 'mock action rendered after eligible document load');
    assert.match(container.textContent || '', /SIMULATED — NOT DELIVERED/);
    assert.match(container.textContent || '', /No customer email or PDF attachment is sent/);
    assert.doesNotMatch(container.textContent || '', /c\*\*\*@example\.invalid/);
    const checkbox = container.querySelector('input[type="checkbox"]')!;
    await act(async () => props(checkbox).onChange({ target: { checked: true } }));
    assert.match(container.textContent || '', /c\*\*\*@example.invalid/);
    const button = container.querySelector('button')!;
    await act(async () => props(button).onClick());
    await wait(() => (container.textContent || '').includes('Mock outcome: SENT'), 'simulation receipt displayed');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].path, '/api/v1/workspaces/solarcell/customer-document-delivery');
    assert.equal(calls[1].path, calls[0].path);
    assert.equal(calls[1].body.job_id, 'job-1');
    assert.deepEqual(calls[1].body.artifact_ids, ['artifact-1']);
    assert.ok(calls[1].body.idempotency_key);
    assert.match(container.textContent || '', /no email or attachment was transmitted/i);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});
