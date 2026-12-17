import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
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
  const render = (workspace: string) => root.render(React.createElement(BillingCustomerPicker, {
    api, workspace, brand: 'solarcell', value: selectedId, select: (id: string) => { selectedId = id; }, disabled: false,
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
