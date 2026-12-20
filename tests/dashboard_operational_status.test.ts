import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext } from '../src/context/G01Session.tsx';
import { DashboardView } from '../src/views/DashboardView.tsx';
import { ComplianceWork } from '../src/views/ComplianceWork.tsx';

async function mount(view: React.ReactNode, run: (container: HTMLDivElement, ctx: ReturnType<typeof useCabms>) => Promise<void>) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let current!: ReturnType<typeof useCabms>;
  function Observer() { current = useCabms(); return React.createElement(React.Fragment, null, view); }
  await act(async () => { root.render(React.createElement(CabmsProvider, null, React.createElement(Observer))); });
  try { await run(container, new Proxy({} as ReturnType<typeof useCabms>, { get: (_, key) => (current as any)[key] })); }
  finally { await act(async () => { root.unmount(); }); dom.window.close(); }
}

test('dashboard identifies MYOB figures as simulated and scopes sample sync attention to the active brand', async () => {
  await mount(React.createElement(DashboardView), async (container, ctx) => {
    assert.ok(container.textContent?.includes('MYOB Demo Connection'));
    assert.ok(container.textContent?.includes('Simulation'));
    assert.match(container.textContent ?? '', /Simulated: Connected/,
      'the context status must be identified as simulated, not as a live MYOB connection');
    await act(async () => {
      ctx.simulateCustomerWriteThrough({
        name: 'Synthetic CCTV customer', contactPerson: '', email: 'cctv@example.invalid', phone: '',
        billingAddress: '', brandAffiliations: ['cctv'], notes: '',
      }, 'FAILURE');
    });
    assert.ok(container.textContent?.includes('No sample sync issues'), 'other-brand pending record is excluded');
    await act(async () => { ctx.setActiveBrandId('cctv'); });
    assert.ok(container.textContent?.includes('1 sample customer record need sync attention'));
  });
});

test('operations dashboard omits unavailable external metric placeholder cards', async () => {
  const api = { list: async () => [] } as any;
  await mount(React.createElement(ComplianceWork, {
    actorId: 'dashboard-owner', api,
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }],
    screen: 'dashboard', onJobs: () => {}, onLogin: async () => {},
  } as any), async (container) => {
    assert.equal(container.querySelector('[aria-label="Unavailable external metrics"]'), null);
    assert.equal(container.querySelector('[aria-label="MYOB metric unavailable"]'), null);
    assert.equal(container.querySelector('[aria-label="Communications metric unavailable"]'), null);
    assert.equal(container.querySelector('[aria-label="Enquiries metric unavailable"]'), null);
    assert.equal(container.querySelectorAll('[data-testid^="dashboard-status-card-"]').length, 3,
      'functional job status metrics remain available');
  });
});

test('saved workspace data error exposes retry and retries the existing read API', async () => {
  const session = {
    profile: { user: { id: 'dashboard-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'synthetic-token',
    login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  } as any;
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return requests <= 2
      ? Response.json({ detail: 'Synthetic temporary failure' }, { status: 503 })
      : Response.json([]);
  };
  try {
    const view = React.createElement(SessionContext.Provider, { value: session }, React.createElement(DashboardView));
    await mount(view, async (container) => {
      for (let i = 0; i < 8 && !container.textContent?.includes('temporarily unavailable'); i++) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      }
      assert.ok(container.textContent?.includes('temporarily unavailable'));
      const retry = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Try again');
      assert.ok(retry, 'retry control appears for a transient unavailable response');
      await act(async () => { retry!.click(); });
      for (let i = 0; i < 8 && !container.textContent?.includes('Saved enquiries:'); i++) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      }
      assert.ok(container.textContent?.includes('Saved enquiries:'));
      assert.equal(requests, 4, 'both existing resource reads are repeated once');
    });
  } finally { globalThis.fetch = originalFetch; }
});
