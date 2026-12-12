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
  const render = (workspace: string) => root.render(React.createElement(BillingCustomerPicker, {
    api, workspace, brand: 'solarcell', value: '', select: () => {}, disabled: false,
  }));
  try {
    await act(async () => { render('solarcell'); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Private Solarcell Customer/);
    await act(async () => { render('cctv'); await Promise.resolve(); });
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Private Solarcell Customer/);
    releaseSecond({ customers: [{ id: 'new-customer', name: 'CCTV Customer' }] });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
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
