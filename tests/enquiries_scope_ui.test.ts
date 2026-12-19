import { test } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { EnquiriesView } from '../src/views/EnquiriesView.tsx';
import { setApiBase, resetApiBase } from '../src/services/g01Client.ts';
import { waitForReact } from './support/waitForReact.ts';
import type { BrandId } from '../src/types/cabms.ts';

type ScopeChange = 'workspace' | 'user';
const row = (id: string, workspaceId: string, customerName: string) => ({
  id, workspace_id: workspaceId, source_website: `${workspaceId}.example.invalid`, customer_name: customerName,
  email: `${id}@example.invalid`, phone: '0400000000', site_address: null, service_requested: 'Synthetic inspection',
  notes: null, status: 'PENDING_REVIEW' as const, intake_channel: 'SIMULATED' as const, matched_customer_id: null,
  converted_job_id: null, converted_job_type_id: null, acknowledgement_status: 'SKIPPED' as const,
  acknowledgement_message_id: null, acknowledgement_error: null, created_at: '2026-01-01', updated_at: '2026-01-01',
});
const payload = (enquiry: ReturnType<typeof row>, pending: number) => ({
  enquiries: [enquiry], counts: { pending, converted: 0, dismissed: 0, total: pending },
});

for (const change of ['workspace', 'user'] as const) test(`EnquiriesView clears scoped rows/counts and ignores stale responses after ${change} change`, async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:3000' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const oldFetch = globalThis.fetch;
  setApiBase('http://localhost:3000');
  let oldListRequests = 0;
  let releaseOld!: (response: Response) => void;
  let releaseNew!: (response: Response) => void;
  let oldRequestHeld = false;
  let newRequestHeld = false;
  const oldWorkspace: BrandId = 'solarcell';
  const oldUser = 'user-old';
  const newWorkspace: BrandId = change === 'workspace' ? 'cctv' : 'solarcell';
  const newUser = change === 'user' ? 'user-new' : oldUser;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith('/website-enquiries')) return Response.json([]);
    const workspace = url.pathname.split('/')[4];
    const token = new Headers(init?.headers).get('Authorization');
    if (workspace === oldWorkspace && token === `Bearer token-${oldUser}`) {
      oldListRequests++;
      if (oldListRequests > 1 && !oldRequestHeld) {
        oldRequestHeld = true;
        return new Promise<Response>(resolve => { releaseOld = resolve; });
      }
      return Response.json(payload(row('old-row', oldWorkspace, 'Old private Solarcell row'), 7));
    }
    if (workspace === newWorkspace && token === `Bearer token-${newUser}`) {
      newRequestHeld = true;
      return new Promise<Response>(resolve => { releaseNew = resolve; });
    }
    return Response.json(payload(row('unexpected', workspace, 'Unexpected scope'), 0));
  };
  const session = (userId: string, workspaceId: BrandId): Session => ({
    profile: { user: { id: userId, email: `${userId}@example.invalid`, display_name: userId }, memberships: [{ workspace_id: workspaceId, name: workspaceId, role: 'office_staff' }] },
    workspaceId, selectWorkspace: () => {}, token: async () => `token-${userId}`, login: async () => {}, logout: async () => {},
    invalidate: () => {}, loading: false, error: '',
  });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = async (value: Session) => act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value }, React.createElement(CabmsProvider, null, React.createElement(EnquiriesView))));
    await Promise.resolve();
  });
  try {
    await render(session(oldUser, oldWorkspace));
    await waitForReact(() => assert.match(container.textContent ?? '', /Old private Solarcell row/));
    assert.match(container.textContent ?? '', /7 Pending/);

    const refresh = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Refresh');
    assert.ok(refresh);
    await act(async () => { refresh.click(); await Promise.resolve(); });
    await waitForReact(() => assert.equal(oldRequestHeld, true));

    await render(session(newUser, newWorkspace));
    await waitForReact(() => assert.equal(newRequestHeld, true));
    assert.doesNotMatch(container.textContent ?? '', /Old private Solarcell row/);
    assert.match(container.textContent ?? '', /0 Pending/, 'old scoped counts are cleared before the new response arrives');

    releaseNew(Response.json(payload(row('new-row', newWorkspace, 'Current scoped row'), 1)));
    await waitForReact(() => assert.match(container.textContent ?? '', /Current scoped row/));
    assert.match(container.textContent ?? '', /1 Pending/);

    releaseOld(Response.json(payload(row('late-old-row', oldWorkspace, 'Late stale private row'), 9)));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(container.textContent ?? '', /Current scoped row/);
    assert.match(container.textContent ?? '', /1 Pending/);
    assert.doesNotMatch(container.textContent ?? '', /Late stale private row|Old private Solarcell row|9 Pending/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = oldFetch; resetApiBase(); dom.window.close();
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});
