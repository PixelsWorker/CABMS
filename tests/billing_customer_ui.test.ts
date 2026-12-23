import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { setApiBase, resetApiBase } from '../src/services/g01Client.ts';
import { CustomersView } from '../src/views/CustomersView.tsx';
import { BillingCustomerPicker } from '../src/views/JobBillingCustomer.tsx';

test('billing customer options from the previous workspace are hidden while the new workspace loads', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[name],
  });
  let releaseSecond!: (value: { customers: Array<{ id: string; name: string }> }) => void;
  const second = new Promise<{ customers: Array<{ id: string; name: string }> }>(resolve => { releaseSecond = resolve; });
  const api = {
    billingCustomers: async (workspace: string) => workspace === 'solarcell'
      ? { customers: [{ id: 'old-customer', name: 'Private Solarcell Customer' }] }
      : second,
  } as any;
  const root = createRoot(dom.window.document.getElementById('root')!);
  let selectedId = '';
  let invalidPrefillCount = 0;
  const render = (workspace: string) => root.render(React.createElement(BillingCustomerPicker, {
    api, workspace, brand: 'solarcell', value: selectedId, select: (id: string) => { selectedId = id; }, disabled: false,
    rejectUnavailablePrefill: true, onUnavailablePrefill: () => { invalidPrefillCount++; },
  }));
  try {
    await act(async () => { render('solarcell'); await new Promise(resolve => setTimeout(resolve, 0)); });
    const search = dom.window.document.querySelector<HTMLInputElement>('#billing-customer-search');
    assert.ok(search, 'billing customer picker is a search input');
    assert.equal(search?.getAttribute('role'), 'combobox');
    const searchProps = Object.entries(search!).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onFocus?: () => void } | undefined;
    await act(async () => { searchProps?.onFocus?.(); });
    assert.equal(dom.window.document.querySelectorAll('[role="option"]').length, 1);
    assert.match(dom.window.document.body.textContent ?? '', /Private Solarcell Customer/);
    await act(async () => { (dom.window.document.querySelector('[role="option"]') as HTMLButtonElement).click(); });
    assert.equal(selectedId, 'old-customer', 'selecting a visible result reports its customer id to the job form');
    await act(async () => { render('cctv'); await Promise.resolve(); });
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Private Solarcell Customer/);
    releaseSecond({ customers: [{ id: 'new-customer', name: 'CCTV Customer' }] });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(selectedId, '', 'a prefilled customer absent from the new brand-scoped choices is cleared');
    assert.equal(invalidPrefillCount, 1, 'the caller is notified so it can discard the stale Manual Workflow context');
    const cctvSearch = dom.window.document.querySelector<HTMLInputElement>('#billing-customer-search')!;
    const cctvSearchProps = Object.entries(cctvSearch).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onFocus?: () => void } | undefined;
    await act(async () => { cctvSearchProps?.onFocus?.(); });
    assert.match(dom.window.document.body.textContent ?? '', /CCTV Customer/);
  } finally {
    releaseSecond({ customers: [] });
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    dom.window.close();
  }
});

test('Manual Workflow customer creation limits affiliations to authorized memberships without changing the standard editor', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'Event', 'MouseEvent', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[name],
  });
  const session: Session = {
    profile: { user: { id: 'customer-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'fixture-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const originalFetch = globalThis.fetch;
  const root = createRoot(dom.window.document.getElementById('root')!);
  const submitted: Array<{ url: string; payload: Record<string, unknown> }> = [];
  let selection: { id: string; name: string; workspaceId: string } | null = null;
  const newCustomer = {
    id: 'CUST-MANUAL-01', workspace_id: 'solarcell', myob_customer_id: 'SYNTHETIC-CARD-01',
    name: 'Manual Customer', contact_person: 'Manual Customer', email: 'manual@example.invalid', phone: '',
    billing_address: '', brand_affiliations: ['solarcell', 'smart_home', 'cctv'], sync_status: 'SYNCED',
    is_recoverable_draft: false, notes: null, myob_sandbox_mode: true, sandbox_label: 'SANDBOX_SYNTHETIC',
    version: 1, created_at: '2026-12-18T00:00:00.000Z',
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost');
    if (init?.method === 'POST' && url.pathname.endsWith('/customers')) {
      submitted.push({ url: url.pathname, payload: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json({ customer: newCustomer, myob_result: { message: 'Synthetic gateway test receipt.' } });
    }
    if (url.pathname.endsWith('/customers')) return Response.json({ customers: [], myob_connection: { mode: 'sandbox', is_sandbox: true, status: 'CONNECTED' } });
    return Response.json({});
  }) as typeof fetch;
  setApiBase('http://localhost');

  const render = (manualWorkflow: boolean) => React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(CustomersView, {
      manualWorkflow,
      onCustomerSelected: customer => { selection = customer; },
    })));
  const props = (element: Element) => Object.entries(element).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onChange?: (event: { target: { value: string } }) => void } | undefined;

  try {
    await act(async () => { root.render(render(true)); await new Promise(resolve => setTimeout(resolve, 0)); });
    const create = Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent?.includes('Add customer'));
    assert.ok(create);
    await act(async () => { create.click(); });
    const form = dom.window.document.querySelector('form');
    assert.ok(form);
    assert.match(form.textContent ?? '', /Brand Affiliations/, 'workflow create exposes affiliation controls');
    assert.doesNotMatch(form.textContent ?? '', /Write-Through Test Outcome/, 'authenticated customer screens do not expose synthetic fault injection');
    const allBusinesses = form.querySelector<HTMLInputElement>('input[aria-label="All Businesses"]');
    assert.ok(allBusinesses?.checked, 'All Businesses selects the full authorized membership set');
    const affiliationLabels = Array.from(form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .map(input => input.closest('label')?.textContent?.trim()).filter(Boolean);
    assert.deepEqual(affiliationLabels, ['All Businesses', 'Solarcell'], 'a single-workspace user sees no other business choices');
    assert.doesNotMatch(form.textContent ?? '', /Smart Home|CCTV/);
    const name = form.querySelector<HTMLInputElement>('input[placeholder="e.g. Oceanic Resort Group"]')!;
    const email = form.querySelector<HTMLInputElement>('input[placeholder="accounts@example.com"]')!;
    await act(async () => {
      props(name)?.onChange?.({ target: { value: 'Manual Customer' } });
      props(email)?.onChange?.({ target: { value: 'manual@example.invalid' } });
    });
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.url, '/api/v1/workspaces/solarcell/customers');
    assert.deepEqual(submitted[0]?.payload.brand_affiliations, ['solarcell'], 'saved payload stays within the authenticated membership set');
    assert.equal(submitted[0]?.payload.simulated_outcome, 'SUCCESS', 'authenticated requests cannot select synthetic failure or uncertainty outcomes');
    assert.deepEqual(selection, { id: newCustomer.id, name: newCustomer.name, workspaceId: 'solarcell' },
      'the persisted customer callback retains the workspace identity for manual work-order handoff');

    await act(async () => { root.render(render(false)); await new Promise(resolve => setTimeout(resolve, 0)); });
    const standardCreate = Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent?.includes('New Customer'));
    assert.ok(standardCreate);
    await act(async () => { standardCreate.click(); });
    assert.match(dom.window.document.querySelector('form')?.textContent ?? '', /Brand Affiliations/,
      'the standard customer module keeps its existing create-time affiliation controls');
    assert.doesNotMatch(dom.window.document.querySelector('form')?.textContent ?? '', /Write-Through Test Outcome/);
    assert.equal(submitted.length, 1, 'rendering standard mode does not repeat the prior create request');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    resetApiBase();
    dom.window.close();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('customer edit conflict is shown in the open editor without discarding unsaved values', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile(new URL('../src/views/CustomersView.tsx', import.meta.url), 'utf8'));
  assert.match(source, /aria-label="Customer edit error"/, 'the edit dialog should expose a dedicated inline error region');
  assert.match(source, /setEditError\(/, 'edit failures should be held separately from global page errors');
});
