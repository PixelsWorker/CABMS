import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { EnquiriesView, type PersistentEnquiry } from '../src/views/EnquiriesView.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

const enquiry = (id: string, status: PersistentEnquiry['status'], customer_name: string, service_requested: string): PersistentEnquiry => ({
  id, workspace_id: 'solarcell', source_website: 'fixture.local', customer_name,
  email: `${id}@example.invalid`, phone: '0400000000', site_address: 'Synthetic site', service_requested, notes: null,
  status, intake_channel: 'STAFF_MANUAL', matched_customer_id: null, converted_job_id: null, converted_job_type_id: null,
  acknowledgement_status: 'SKIPPED', acknowledgement_message_id: null, acknowledgement_error: null,
  created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z',
});

test('authenticated enquiries search and status filters only the current workspace list', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const globalKeys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const originalFetch = globalThis.fetch;
  for (const key of globalKeys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as unknown as Record<string, unknown>)[key],
  });
  setApiBase('http://localhost');
  const urls: string[] = [];
  globalThis.fetch = async input => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    assert.match(url, /\/api\/v1\/workspaces\/solarcell\/website-enquiries$/);
    return Response.json({
      enquiries: [
        enquiry('ENQ-PENDING', 'PENDING_REVIEW', 'Riley Pending', 'Solar inspection'),
        enquiry('ENQ-CONVERTED', 'CONVERTED_TO_JOB', 'Morgan Converted', 'Rooftop battery service'),
        enquiry('ENQ-DISMISSED', 'DISMISSED', 'Taylor Dismissed', 'Gate repair'),
      ],
      counts: { pending: 1, converted: 1, dismissed: 1, total: 3 },
    });
  };
  const actor = { id: 'owner', email: 'owner@example.invalid', display_name: 'Owner' };
  const session: Session = {
    profile: { user: actor, memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
      { workspace_id: 'cctv', name: 'CCTV', role: 'owner_admin' },
    ] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'synthetic-token',
    login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  function MismatchedDemoBrandEnquiries() {
    const { setActiveBrandId } = useCabms();
    React.useEffect(() => setActiveBrandId('cctv'), [setActiveBrandId]);
    return React.createElement(EnquiriesView);
  }
  const wait = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(predicate(), 'expected rendered enquiry state');
  };
  const setValue = async (selector: string, value: string) => {
    const element = dom.window.document.querySelector(selector) as HTMLInputElement | HTMLSelectElement;
    assert.ok(element, `found ${selector}`);
    const propsKey = Object.keys(element).find(key => key.startsWith('__reactProps$'))!;
    const handler = (element as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey]?.onChange;
    assert.ok(handler, `${selector} has a React change handler`);
    await act(async () => handler({ target: { value } }));
  };
  try {
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(MismatchedDemoBrandEnquiries)))));
    await wait(() => dom.window.document.body.textContent?.includes('ENQ-PENDING') === true);
    assert.match(dom.window.document.body.textContent ?? '', /Website Enquiries \(Solarcell\)/,
      'the heading follows the authenticated workspace even when the demo brand selector differs');
    assert.ok(urls.length >= 1);
    const initialRequestCount = urls.length;
    assert.match(dom.window.document.body.textContent ?? '', /Showing 3 of 3 enquiries in this workspace/);
    assert.ok(dom.window.document.querySelector('label[for="enquiries-search"]'));
    assert.ok(dom.window.document.querySelector('label[for="enquiries-status-filter"]'));

    await setValue('#enquiries-status-filter', 'CONVERTED_TO_JOB');
    assert.match(dom.window.document.body.textContent ?? '', /ENQ-CONVERTED/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /ENQ-PENDING|ENQ-DISMISSED/);

    await setValue('#enquiries-search', 'Rooftop battery');
    assert.match(dom.window.document.body.textContent ?? '', /Morgan Converted/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Riley Pending|Taylor Dismissed/);

    await setValue('#enquiries-search', 'no matching enquiry');
    assert.match(dom.window.document.body.textContent ?? '', /Showing 0 of 3 enquiries/);
    assert.equal(urls.length, initialRequestCount, 'search and status filter the already workspace-scoped list without extra requests');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
