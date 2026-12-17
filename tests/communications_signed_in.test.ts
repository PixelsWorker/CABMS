import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CommunicationsView } from '../src/views/CommunicationsView.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

test('signed-in staff see provider safety and submit a workspace-scoped test email', async () => {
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
  let postUrl = '';
  let payload: any = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost');
    if (url.pathname.endsWith('/communications/test-email')) {
      postUrl = url.pathname;
      payload = JSON.parse(String(init?.body));
      if (payload.recipient_email === 'failure@example.invalid') return Response.json({ detail: 'Synthetic provider failure' }, { status: 503 });
      return Response.json({ delivery: { id: 'fixture-test', subject: 'Fixture', status: 'SENT' }, transport_mode: 'SANDBOX_SYNTHETIC', is_synthetic: true });
    }
    if (url.pathname.endsWith('/communications/operations')) return Response.json({ configured: true, policies: [], operations: [], templates: [], artifacts: [] });
    if (url.pathname.endsWith('/communications/deliveries')) return Response.json({ deliveries: [] });
    if (url.pathname.endsWith('/customer-document-delivery')) return Response.json({
      mode: 'MOCK_ONLY', live_delivery_enabled: false, documents: [], blocked_reason: 'No approved documents in this workspace.',
    });
    if (url.pathname.endsWith('/communications/status')) return Response.json({
      transport_status: { is_synthetic: true, mode: 'SANDBOX_SYNTHETIC', reason: 'Synthetic test transport' },
      sender_identity: { workspace_id: url.pathname.includes('/solarcell/') ? 'solarcell' : 'cctv', sender_name: 'Fixture',
        sender_email: 'sender@example.invalid', review_url: url.pathname.includes('/solarcell/')
          ? 'https://reviews.example.invalid/solarcell' : 'https://reviews.example.invalid/cctv', is_synthetic_sender: true },
    });
    return Response.json([]);
  }) as typeof fetch;
  const session: Session = {
    profile: { user: { id: 'owner', email: 'owner@example.invalid', display_name: 'Owner' }, memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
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
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(CommunicationsView)))));
    await wait(() => !!container.querySelector('input[aria-label="Test email recipient"]'), 'test email input available after sign-in');
    await wait(() => container.textContent?.includes('Sandbox mode — no real emails sent') ?? false, 'provider safety note appears after status loads');
    await wait(() => !!container.querySelector('[data-testid="customer-document-delivery-panel"]'), 'safe document simulation panel is available');
    const reviewLink = container.querySelector('section[aria-label="Workspace review link"] a');
    assert.equal(reviewLink?.getAttribute('href'), 'https://reviews.example.invalid/solarcell');
    assert.match(container.textContent ?? '', /Review policies only stage eligible operations/);
    const input = container.querySelector('input[aria-label="Test email recipient"]')!;
    await act(async () => props(input).onChange({ target: { value: 'ops@example.invalid' } }));
    await act(async () => props(input.closest('form')!).onSubmit({ preventDefault() {} }));
    await wait(() => !!postUrl, 'test submitted');
    assert.equal(postUrl, '/api/v1/workspaces/solarcell/communications/test-email');
    assert.equal(payload.recipient_email, 'ops@example.invalid');
    await wait(() => !!container.textContent?.includes('Synthetic sandbox recorded test email SENT'), 'synthetic receipt displayed');
    await act(async () => props(input).onChange({ target: { value: 'failure@example.invalid' } }));
    await act(async () => props(input.closest('form')!).onSubmit({ preventDefault() {} }));
    await wait(() => !!container.textContent?.includes('Synthetic provider failure'), 'provider failure displayed');
    const otherWorkspace: Session = { ...session, workspaceId: 'cctv', profile: { ...session.profile!, memberships: [
      ...session.profile!.memberships, { workspace_id: 'cctv', name: 'CCTV', role: 'owner_admin' },
    ] } };
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: otherWorkspace },
      React.createElement(CabmsProvider, null, React.createElement(CommunicationsView)))));
    await wait(() => container.querySelector('section[aria-label="Workspace review link"] a')?.getAttribute('href') === 'https://reviews.example.invalid/cctv',
      'review link refreshes to the newly authorized workspace');
    assert.equal(container.querySelector('section[aria-label="Workspace review link"]')?.textContent?.includes('solarcell'), false,
      'previous workspace review link is not shown after a workspace change');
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
