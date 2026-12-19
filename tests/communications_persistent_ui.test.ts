import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { Session } from '../src/context/G01Session.tsx';
import { PersistentCommunications } from '../src/views/PersistentCommunications.tsx';

const session: Session = {
  profile: { user: { id: 'admin', email: 'admin@example.invalid', display_name: 'Admin' }, memberships: [] },
  workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture-token',
  login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
};

async function withDom(run: (dom: JSDOM, root: ReturnType<typeof createRoot>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:3000' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT'];
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try { await run(dom, root, container); }
  finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
}

function reactProps(element: Element) {
  const key = Object.keys(element).find(value => value.startsWith('__reactProps$'));
  return (element as any)[key!];
}

test('persistent Review Requests recovers from load errors and explains its read-only staged state', async () => {
  await withDom(async (dom, root, container) => {
    let call = 0;
    let rejectFirst!: (error: Error) => void;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) return new Promise<Response>((_resolve, reject) => { rejectFirst = reject; });
      return Response.json({
        configured: true, can_configure: false,
        policies: [{ kind: 'REVIEW', enabled: 1, template_revision_id: 'review-v3', version: 3, timezone: 'Australia/Brisbane' }],
        operations: [], templates: [], artifacts: [],
      });
    }) as typeof fetch;
    try {
      await act(async () => root.render(React.createElement(PersistentCommunications, {
        session, workspace: 'solarcell', history: [], historyError: null, historyLoading: false,
      })));
      assert.ok(container.textContent?.includes('Loading communications…'));
      await act(async () => { rejectFirst(new Error('Synthetic operations read failure')); });
      assert.ok(container.querySelector('[role="alert"]')?.textContent?.includes('Synthetic operations read failure'));
      const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'Try again')!;
      await act(async () => reactProps(retry).onClick());
      assert.ok(container.textContent?.includes('Review requests'));
      assert.ok(container.textContent?.includes('No review requests have been staged'));
      assert.ok(container.textContent?.includes('Background dispatch is not active'));
      assert.ok(container.textContent?.includes('saving a policy does not send email'));
      assert.ok(container.textContent?.includes('Policy controls are read-only'));
      assert.equal([...container.querySelectorAll('button')].some(button => button.textContent?.includes('Save policy')), false);
      assert.ok(container.querySelector('[role="region"][aria-label="Review requests operation history"]'));
    } finally { globalThis.fetch = oldFetch; }
  });
});

test('persistent Review Requests policy form saves the existing version contract responsively', async () => {
  await withDom(async (_dom, root, container) => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost');
      requests.push({ path: url.pathname, init: init ?? {} });
      if (init?.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        configured: true, can_configure: true,
        policies: [{ kind: 'REVIEW', enabled: 1, template_revision_id: 'review-v4', version: 4, timezone: 'Australia/Brisbane' }],
        operations: [{ operation_id: 'op-review-1', job_id: 'JOB-1', kind: 'REVIEW', due_at_ms: Date.parse('2026-12-14T10:00:00Z'),
          display_state: 'QUEUED', template_revision_id: 'review-v4', attempts: [] }],
        templates: [{ id: 'review-v3', name: 'Review email', version: 'Revision 3' }, { id: 'review-v4', name: 'Review email', version: 'Revision 4' }],
        artifacts: [],
      });
    }) as typeof fetch;
    try {
      await act(async () => root.render(React.createElement(PersistentCommunications, {
        session, workspace: 'solarcell', history: [], historyError: null, historyLoading: false,
      })));
      const wait = async () => { for (let i = 0; i < 30 && !container.textContent?.includes('JOB-1'); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); };
      await wait();
      const select = container.querySelector('select')!;
      await act(async () => reactProps(select).onChange({ target: { value: 'review-v3' } }));
      const form = container.querySelector('form')!;
      await act(async () => reactProps(form).onSubmit({ preventDefault() {} }));
      assert.equal(requests.length, 3, 'one read, one policy update, and one refresh are issued');
      assert.deepEqual(JSON.parse(String(requests[1].init.body)), {
        kind: 'REVIEW', enabled: true, template_revision_id: 'review-v3', expected_version: 4,
      });
      assert.ok(container.querySelector('form')?.className.includes('sm:grid-cols-'));
      assert.ok(container.querySelector('[role="region"]')?.className.includes('overflow-x-auto'));
      assert.ok(container.textContent?.includes('Policy saved.'));
      assert.ok(container.textContent?.includes('QUEUED'));
    } finally { globalThis.fetch = oldFetch; }
  });
});
