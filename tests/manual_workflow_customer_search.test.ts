import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { ManualWorkflowCustomerSearch } from '../src/components/ManualWorkflowCustomerSearch.tsx';

function makeSession(actorId: string, workspaceId: string, role: string = 'office_staff'): Session {
  return {
    profile: { user: { id: actorId, email: `${actorId}@example.test` }, memberships: [{ workspace_id: workspaceId, role, name: workspaceId }] } as never,
    loading: false, error: '', login: async () => undefined, logout: async () => undefined,
    token: async () => `token-${actorId}`, workspaceId: workspaceId as never,
    selectWorkspace: () => undefined, invalidate: () => undefined,
  };
}

function customer(id: string, workspaceId: string) {
  return { id, name: `Customer ${id}`, workspace_id: workspaceId, contact_person: 'Contact', email: `${id}@example.test` };
}

function response(customers: unknown[]) {
  return new Response(JSON.stringify({ customers }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function mount(session: Session, onNavigate: (destination: 'customers' | 'jobs') => void = () => undefined, onCustomerSelected: (customer: { id: string; name: string; workspaceId: string } | null) => void = () => undefined) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const previous = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, fetch: globalThis.fetch };
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const render = (value: Session) => root.render(React.createElement(SessionContext.Provider, { value }, React.createElement(ManualWorkflowCustomerSearch, { onNavigate, onCustomerSelected })));
  await act(async () => { render(session); await new Promise(resolve => setImmediate(resolve)); });
  return {
    dom, container, root, render,
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, value] of Object.entries(previous)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

test('manual workflow customer lookup is authenticated, workspace-scoped and selection is explicitly transient', async () => {
  const previousFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return response([customer('solar-1', 'solarcell')]);
  }) as typeof fetch;
  const navigated: string[] = [];
  const selectionEvents: Array<{ id: string; name: string; workspaceId: string } | null> = [];
  const app = await mount(makeSession('actor-a', 'solarcell'), destination => navigated.push(destination), value => selectionEvents.push(value));
  try {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/api\/v1\/workspaces\/solarcell\/customers$/);
    assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, 'Bearer token-actor-a');
    const select = app.container.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!;
    assert.ok(select);
    await act(async () => select.click());
    assert.match(app.container.textContent || '', /Selected on this screen: Customer solar-1/);
    assert.match(app.container.textContent || '', /can prefill authorized work-order creation only within this active Complete Job Workflow and the same actor and workspace/);
    assert.deepEqual(selectionEvents[0], { id: 'solar-1', name: 'Customer solar-1', workspaceId: 'solarcell' });
    const search = app.container.querySelector<HTMLInputElement>('#manual-workflow-customer-query')!;
    const propsKey = Object.keys(search).find(key => key.startsWith('__reactProps$'))!;
    await act(async () => { (search as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[propsKey].onChange({ target: { value: 'changed search' } }); await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(calls.length, 2, 'a changed search issues exactly one new request');
    assert.equal(new URL(calls[1].url).searchParams.get('q'), 'changed search');
    assert.equal((calls[1].init?.headers as Record<string, string>).Authorization, 'Bearer token-actor-a');
    assert.equal(selectionEvents.at(-1), null, 'changing the query clears the upward selection callback');
    assert.doesNotMatch(app.container.textContent || '', /Selected on this screen/);
    const buttons = Array.from(app.container.querySelectorAll('button'));
    await act(async () => buttons.find(button => button.textContent === 'Open work orders')!.click());
    assert.deepEqual(navigated, ['jobs']);

    await act(async () => { app.render(makeSession('actor-b', 'cctv')); await new Promise(resolve => setImmediate(resolve)); });
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /\/api\/v1\/workspaces\/cctv\/customers$/);
    assert.equal((calls[2].init?.headers as Record<string, string>).Authorization, 'Bearer token-actor-b');
    assert.doesNotMatch(app.container.textContent || '', /Customer solar-1/);
    assert.doesNotMatch(app.container.textContent || '', /Selected on this screen/);
    assert.equal(selectionEvents.at(-1), null, 'actor/workspace scope change clears the parent selection');
  } finally {
    await app.close();
    globalThis.fetch = previousFetch;
  }
});

test('workspace switch aborts the old lookup and ignores a late result from the previous scope', async () => {
  const previousFetch = globalThis.fetch;
  const pending: Array<{ signal?: AbortSignal; resolve: (value: Response) => void }> = [];
  globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(resolve => pending.push({ signal: init?.signal as AbortSignal, resolve }))) as typeof fetch;
  const app = await mount(makeSession('actor-a', 'solarcell'));
  try {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(pending.length, 1);
    await act(async () => { app.render(makeSession('actor-b', 'smart_home')); await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(pending.length, 2);
    assert.equal(pending[0].signal?.aborted, true);
    await act(async () => { pending[0].resolve(response([customer('old', 'solarcell')])); await new Promise(resolve => setImmediate(resolve)); });
    assert.doesNotMatch(app.container.textContent || '', /Customer old/);
    await act(async () => { pending[1].resolve(response([customer('new', 'smart_home')])); await new Promise(resolve => setImmediate(resolve)); });
    assert.match(app.container.textContent || '', /Customer new/);
    assert.doesNotMatch(app.container.textContent || '', /Customer old/);
  } finally {
    await app.close();
    globalThis.fetch = previousFetch;
  }
});

test('customer search timeout clears loading, shows retry feedback, and a new query can succeed', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) return await new Promise<Response>(() => undefined);
    return response([customer('retry', 'solarcell')]);
  }) as typeof fetch;
  const app = await mount(makeSession('actor-a', 'solarcell'));
  try {
    assert.match(app.container.textContent || '', /Loading workspace customers/);
    await act(async () => { context.mock.timers.tick(10000); await Promise.resolve(); });
    assert.match(app.container.textContent || '', /Customer search timed out\. Try again\./);
    assert.doesNotMatch(app.container.textContent || '', /Loading workspace customers/);
    const search = app.container.querySelector<HTMLInputElement>('#manual-workflow-customer-query');
    assert.ok(search);
    const setter = Object.getOwnPropertyDescriptor(app.dom.window.HTMLInputElement.prototype, 'value')?.set;
    assert.ok(setter);
    const propsKey = Object.keys(search).find(key => key.startsWith('__reactProps$'));
    assert.ok(propsKey);
    await act(async () => {
      setter.call(search, 'retry');
      (search as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[propsKey].onChange({ target: { value: 'retry' } });
      await new Promise(resolve => setImmediate(resolve));
    });
    assert.equal(calls, 2);
    assert.match(app.container.textContent || '', /Customer retry/);
    assert.doesNotMatch(app.container.textContent || '', /Customer search timed out/);
  } finally {
    await app.close();
    globalThis.fetch = previousFetch;
    context.mock.timers.reset();
  }
});

test('unauthorized technician has no customer-list fallback or API request', async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return response([]); }) as typeof fetch;
  const app = await mount(makeSession('actor-tech', 'solarcell', 'technician'));
  try {
    assert.match(app.container.textContent || '', /authorized office or administrator account/);
    assert.equal(calls, 0);
    assert.doesNotMatch(app.container.textContent || '', /Sample|Demo customer/);
  } finally {
    await app.close();
    globalThis.fetch = previousFetch;
  }
});
