import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { EnquiriesView, type PersistentEnquiry } from '../src/views/EnquiriesView.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

const row = (n: number): PersistentEnquiry => ({
  id: `ENQ-${n}`, workspace_id: 'solarcell', source_website: 'fixture.local', customer_name: `Customer ${n}`,
  email: `customer${n}@example.invalid`, phone: '0400000000', site_address: 'Synthetic site', service_requested: 'Service', notes: null,
  status: 'DISMISSED', intake_channel: 'STAFF_MANUAL', matched_customer_id: null, converted_job_id: null, converted_job_type_id: null,
  acknowledgement_status: 'SKIPPED', acknowledgement_message_id: null, acknowledgement_error: null,
  created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z',
});

test('processed enquiry pagination limits pages, disables boundaries, resets after filters and clamps after data changes', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const originalFetch = globalThis.fetch;
  let rows = Array.from({ length: 11 }, (_, index) => row(index + 1));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as unknown as Record<string, unknown>)[key] });
  setApiBase('http://localhost');
  globalThis.fetch = async () => Response.json({ enquiries: rows, counts: { pending: 0, converted: 0, dismissed: rows.length, total: rows.length } });
  const actor = { id: 'owner', email: 'owner@example.invalid', display_name: 'Owner' };
  const session: Session = { profile: { user: actor, memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' };
  const root = createRoot(dom.window.document.getElementById('root')!);
  const wait = async (predicate: () => boolean) => { for (let i = 0; i < 100 && !predicate(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); assert.ok(predicate()); };
  const click = async (button: HTMLButtonElement) => { await act(async () => button.click()); };
  const ids = () => [...dom.window.document.querySelectorAll('.cabms-card-subtle .font-mono.font-bold')].map(el => el.textContent);
  try {
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(EnquiriesView)))));
    await wait(() => ids().length === 5);
    const buttons = () => [...dom.window.document.querySelectorAll('button')].filter(button => ['Previous', 'Next'].includes(button.textContent?.trim() ?? '')) as HTMLButtonElement[];
    assert.equal(buttons()[0].disabled, true); assert.equal(buttons()[1].disabled, false);
    assert.deepEqual(ids(), ['ENQ-1', 'ENQ-2', 'ENQ-3', 'ENQ-4', 'ENQ-5']);
    await click(buttons()[1]); assert.deepEqual(ids(), ['ENQ-6', 'ENQ-7', 'ENQ-8', 'ENQ-9', 'ENQ-10']);
    await click(buttons()[1]); assert.deepEqual(ids(), ['ENQ-11']); assert.equal(buttons()[1].disabled, true);
    await click(buttons()[0]); assert.deepEqual(ids(), ['ENQ-6', 'ENQ-7', 'ENQ-8', 'ENQ-9', 'ENQ-10']);
    await click(buttons()[0]); assert.deepEqual(ids(), ['ENQ-1', 'ENQ-2', 'ENQ-3', 'ENQ-4', 'ENQ-5']);
    await click(buttons()[1]); await click(buttons()[1]);
    const status = dom.window.document.querySelector('#enquiries-status-filter') as HTMLSelectElement;
    await act(async () => { status.value = 'CONVERTED_TO_JOB'; status.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    assert.equal(ids().length, 0, 'status filtering can produce a zero-result processed list');
    assert.equal(buttons().length, 0, 'pagination controls are absent when there are no processed enquiries');
    await act(async () => { status.value = 'ALL'; status.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await wait(() => ids().length === 5);
    await click(buttons()[1]); await click(buttons()[1]);
    assert.deepEqual(ids(), ['ENQ-11']);
    rows = rows.slice(0, 6);
    const refresh = [...dom.window.document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Refresh') as HTMLButtonElement;
    await click(refresh);
    await wait(() => ids().length === 5 && (dom.window.document.body.textContent ?? '').includes('Page 1 of 2'));
    assert.deepEqual(ids(), ['ENQ-1', 'ENQ-2', 'ENQ-3', 'ENQ-4', 'ENQ-5'], 'successful data reload resets processed pagination to page one');
  } finally {
    await act(async () => root.unmount()); globalThis.fetch = originalFetch; resetApiBase(); dom.window.close();
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
