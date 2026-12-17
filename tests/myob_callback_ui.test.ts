import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { MyobOAuthCallback, MyobSandboxSettings } from '../src/views/MyobSandbox.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

test('production MYOB settings detect Super Admin from session profile memberships', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://cabms.test/settings' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'Event', 'MouseEvent', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'sessionStorage' ? dom.window.sessionStorage : (dom.window as any)[key] });
  }
  const originalFetch = globalThis.fetch;
  setApiBase('https://cabms.test');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'https://cabms.test');
    if (url.pathname.endsWith('/myob/status')) return Response.json({ mode: 'production', configured: true,
      connection_status: 'CONNECTED_PRODUCTION', writes_enabled: false, company_name: 'Verified Company', workspace_granted: true });
    if (url.pathname.endsWith('/myob/accounting-policy')) return Response.json({ policy: null, legal_issuers: [], company_guid: '11111111-2222-3333-4444-555555555555' });
    if (url.pathname.endsWith('/myob/catalog/accounts') || url.pathname.endsWith('/myob/catalog/tax-codes')) return Response.json({ items: [] });
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const session: Session = {
    profile: { user: { id: 'super', email: 'super@example.invalid', display_name: 'Super Admin' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'super_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'fixture-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(SessionContext.Provider, { value: session },
        React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: session.token, canReconnect: false })));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Manage Connection:/);
    assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(button => button.textContent?.includes('Reconnect Account')));
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});

test('unknown or unauthorized MYOB status never falls back to sandbox or exposes production controls', async () => {
  const unknown = await mountSettingsCard({ configured: false, connection_status: 'DISCONNECTED', writes_enabled: false }, 'owner_admin');
  try {
    const text = unknown.dom.window.document.body.textContent ?? '';
    assert.match(text, /Unknown \(not verified\)/);
    assert.match(text, /Unknown until connection status is verified/);
    assert.doesNotMatch(text, /Development Sandbox|Shared Sandbox 04/);
    assert.equal(unknown.dom.window.document.querySelectorAll('button').length, 1, 'only Refresh Status is available');
  } finally { await unknown.cleanup(); }

  const unauthorized = await mountSettingsCard({ mode: 'production', configured: true, connection_status: 'CONNECTED_PRODUCTION',
    writes_enabled: false, company_name: 'Verified Company', workspace_granted: true }, 'owner_admin');
  try {
    const text = unauthorized.dom.window.document.body.textContent ?? '';
    assert.match(text, /Production \(Read-Only\)/);
    assert.doesNotMatch(text, /Development Sandbox|Shared Sandbox 04/);
    assert.match(text, /Only a Super Admin can authorize or reconnect/);
    assert.equal(Array.from(unauthorized.dom.window.document.querySelectorAll('button')).some(button =>
      /Reconnect Account|Change MYOB Account|Verify Production Company|Connect MYOB/.test(button.textContent ?? '')), false);
  } finally { await unauthorized.cleanup(); }

  const error = await mountSettingsCard({}, 'owner_admin', true);
  try {
    const text = error.dom.window.document.body.textContent ?? '';
    assert.match(text, /Unknown \(not verified\)/);
    assert.doesNotMatch(text, /Development Sandbox|Shared Sandbox 04/);
    assert.equal(error.dom.window.document.querySelectorAll('button').length, 1, 'error status leaves only Refresh Status available');
  } finally { await error.cleanup(); }
});

async function mountSettingsCard(status: Record<string, unknown>, role: 'owner_admin' | 'super_admin', unauthorized = false) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://cabms.test/settings' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'Event', 'MouseEvent', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'sessionStorage' ? dom.window.sessionStorage : (dom.window as any)[key] });
  }
  const originalFetch = globalThis.fetch;
  setApiBase('https://cabms.test');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'https://cabms.test');
    if (url.pathname.endsWith('/myob/status')) return unauthorized
      ? Response.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }) : Response.json(status);
    if (url.pathname.endsWith('/myob/accounting-policy')) return Response.json({ policy: null, legal_issuers: [], company_guid: null });
    if (url.pathname.endsWith('/myob/catalog/accounts') || url.pathname.endsWith('/myob/catalog/tax-codes')) return Response.json({ items: [] });
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const session: Session = {
    profile: { user: { id: role, email: `${role}@example.invalid`, display_name: role },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'fixture-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  await act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: session.token, canReconnect: true })));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return { dom, cleanup: async () => {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  } };
}

test('MYOB callback UI reports a 403 permission denial and preserves the existing sandbox connection', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://cabms.test/myob/callback?code=one-time-fixture-code&state=one-time-fixture-state',
  });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'Event', 'MouseEvent', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'sessionStorage' ? dom.window.sessionStorage : (dom.window as any)[key],
    });
  }
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  let callbackCalls = 0;
  setApiBase('https://cabms.test');
  dom.window.sessionStorage.setItem('cabms-myob-oauth-workspace', 'solarcell');
  dom.window.sessionStorage.setItem('cabms-myob-oauth-state', 'one-time-fixture-state');
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'https://cabms.test');
    const method = init.method ?? 'GET';
    calls.push({ path: url.pathname, method, ...(typeof init.body === 'string' ? { body: init.body } : {}) });
    if (url.pathname.endsWith('/myob/status')) return Response.json({
      mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false,
      company_name: 'Shared Sandbox 04',
    });
    if (url.pathname.endsWith('/myob/callback')) {
      callbackCalls++;
      return Response.json({ code: 'AUTHORIZATION_REQUIRED', request_id: 'req_fixture' }, { status: 403 });
    }
    return Response.json([]);
  }) as typeof fetch;

  const profile = {
    user: { id: 'owner', email: 'owner@example.invalid', display_name: 'Owner' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' as const }],
  };
  const session: Session = {
    profile, workspaceId: 'solarcell', selectWorkspace: () => undefined,
    token: async () => 'fixture-token', login: async () => undefined, logout: async () => undefined,
    invalidate: () => undefined, loading: false, error: '',
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(SessionContext.Provider, { value: session },
        React.createElement(CabmsProvider, null, React.createElement(MyobOAuthCallback))));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const body = dom.window.document.body.textContent ?? '';
    assert.match(body, /MYOB authorization is not permitted/);
    assert.match(body, /Active and preserved/);
    assert.match(body, /Shared Sandbox 04/);
    assert.equal(callbackCalls, 1, 'the one-time callback is submitted once');
    assert.equal(calls.filter(call => call.path.endsWith('/myob/status')).length, 2,
      'the saved connection is checked before and after the denied callback');
    assert.equal(dom.window.location.search, '', 'callback query parameters are scrubbed from the address bar');
    assert.equal(dom.window.sessionStorage.getItem('cabms-myob-oauth-workspace'), null,
      'the workspace marker is consumed before callback processing');
    assert.equal(dom.window.sessionStorage.getItem('cabms-myob-oauth-state'), null,
      'the one-use OAuth state is consumed before callback processing');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});

async function mountCallbackScenario(options: {
  url: string;
  role: 'owner_admin' | 'office_staff' | 'technician' | 'super_admin';
  statuses: Array<Record<string, unknown>>;
  callbackResponse?: Response;
}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: options.url });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'Event', 'MouseEvent', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'sessionStorage' ? dom.window.sessionStorage : (dom.window as any)[key],
    });
  }
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  let callbackCalls = 0;
  let statusCalls = 0;
  let callbackArrivedAfterStateAndUrlScrub = true;
  setApiBase('https://cabms.test');
  dom.window.sessionStorage.setItem('cabms-myob-oauth-workspace', 'solarcell');
  dom.window.sessionStorage.setItem('cabms-myob-oauth-state', 'fixture-state');
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'https://cabms.test');
    const method = init.method ?? 'GET';
    calls.push({ path: url.pathname, method, ...(typeof init.body === 'string' ? { body: init.body } : {}) });
    if (url.pathname.endsWith('/myob/status')) {
      const value = options.statuses[Math.min(statusCalls++, options.statuses.length - 1)];
      return Response.json(value);
    }
    if (url.pathname.endsWith('/myob/callback')) {
      callbackCalls++;
      callbackArrivedAfterStateAndUrlScrub = dom.window.location.search === '' &&
        dom.window.sessionStorage.getItem('cabms-myob-oauth-state') === null;
      return options.callbackResponse ?? Response.json({ connection_status: 'CONNECTED_PRODUCTION' });
    }
    if (url.pathname.endsWith('/myob/authorize') && method === 'POST') return Response.json({ identity_status: 'CONFIRMED' });
    return Response.json([]);
  }) as typeof fetch;

  const profile = {
    user: { id: 'operator', email: 'operator@example.invalid', display_name: 'Operator' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: options.role }],
  };
  const session: Session = {
    profile, workspaceId: 'solarcell', selectWorkspace: () => undefined,
    token: async () => 'fixture-token', login: async () => undefined, logout: async () => undefined,
    invalidate: () => undefined, loading: false, error: '',
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  await act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(MyobOAuthCallback))));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return {
    dom,
    calls,
    get callbackCalls() { return callbackCalls; },
    get callbackArrivedAfterStateAndUrlScrub() { return callbackArrivedAfterStateAndUrlScrub; },
    get body() { return dom.window.document.body.textContent ?? ''; },
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = originalFetch;
      resetApiBase();
      dom.window.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as any)[key];
      }
    },
  };
}

test('MYOB production callback confirms verified company identity after mocked success', async () => {
  const app = await mountCallbackScenario({
    url: 'https://cabms.test/myob/callback?code=fixture-code&state=fixture-state',
    role: 'super_admin',
    statuses: [
      { mode: 'production', configured: true, connection_status: 'DISCONNECTED', writes_enabled: false, workspace_granted: true },
      { mode: 'production', configured: true, connection_status: 'CONNECTED_PRODUCTION', writes_enabled: false,
        workspace_granted: true, company_name: 'Verified Client Pty Ltd' },
    ],
  });
  try {
    assert.match(app.body, /MYOB connection verified/);
    assert.match(app.body, /Verified Client Pty Ltd/);
    assert.match(app.body, /Active and preserved/);
    assert.equal(app.callbackCalls, 1);
    assert.equal(app.dom.window.location.search, '');
  } finally {
    await app.cleanup();
  }
});

test('MYOB company discovery shows verified identity and requires explicit local confirmation without claiming a connection', async () => {
  const app = await mountCallbackScenario({
    url: 'https://cabms.test/oauth/myob?code=fixture-code&state=fixture-state',
    role: 'super_admin',
    statuses: [{ mode: 'production', configured: false, company_discovery_available: true,
      connection_status: 'DISCONNECTED', writes_enabled: false, workspace_granted: false }],
  callbackResponse: Response.json({ discovery_status: 'VERIFIED', company_guid: '11111111-2222-3333-4444-555555555555',
      company_name: 'Verified Client Pty Ltd', tokens_persisted: false, confirmation_receipt: 'signed-receipt-fixture' }),
  });
  try {
    assert.match(app.body, /Production company identity verified/);
    assert.match(app.body, /No access or tokens were saved/);
    assert.match(app.body, /11111111-2222-3333-4444-555555555555/);
    assert.equal(app.body.includes('Connected â€” Production'), false);
    assert.equal(app.callbackArrivedAfterStateAndUrlScrub, true);
    const confirm = Array.from(app.dom.window.document.querySelectorAll('button')).find(button => button.textContent?.includes('Confirm this production company'));
    assert.ok(confirm);
    await act(async () => { confirm!.click(); });
    assert.match(app.body, /Company identity confirmed/);
    assert.ok(app.calls.some(call => call.path.endsWith('/myob/authorize') && call.method === 'POST' &&
      call.body?.includes('signed-receipt-fixture')));
    assert.equal(app.calls.filter(call => call.path.endsWith('/myob/status')).length, 2);
  } finally {
    await app.cleanup();
  }
});

test('MYOB cancelled callback reports cancellation and does not POST', async () => {
  const app = await mountCallbackScenario({
    url: 'https://cabms.test/myob/callback?error=access_denied&error_description=fixture',
    role: 'owner_admin',
    statuses: [{ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false,
      company_name: 'Shared Sandbox 04' }],
  });
  try {
    assert.match(app.body, /Authorization cancelled/);
    assert.match(app.body, /No new connection was saved/);
    assert.match(app.body, /Active and preserved/);
    assert.equal(app.callbackCalls, 0);
    assert.equal(app.calls.filter(call => call.path.endsWith('/myob/status')).length, 1);
    assert.equal(app.dom.window.location.search, '');
  } finally {
    await app.cleanup();
  }
});

test('MYOB wrong-company 403 reports mismatch and preserves the previous sandbox connection', async () => {
  const app = await mountCallbackScenario({
    url: 'https://cabms.test/myob/callback?code=fixture-code&state=fixture-state',
    role: 'owner_admin',
    statuses: [{ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false,
      company_name: 'Shared Sandbox 04' }],
    callbackResponse: Response.json({ code: 'COMPANY_IDENTITY_MISMATCH' }, { status: 403 }),
  });
  try {
    assert.match(app.body, /Company not authorized for this environment/);
    assert.match(app.body, /Active and preserved/);
    assert.match(app.body, /Shared Sandbox 04/);
    assert.equal(app.callbackCalls, 1);
    assert.equal(app.calls.filter(call => call.path.endsWith('/myob/status')).length, 2);
  } finally {
    await app.cleanup();
  }
});

test('unauthorized MYOB role cannot submit the callback', async () => {
  const app = await mountCallbackScenario({
    url: 'https://cabms.test/myob/callback?code=fixture-code&state=fixture-state',
    role: 'office_staff',
    statuses: [{ mode: 'sandbox', configured: true, connection_status: 'DISCONNECTED', writes_enabled: false }],
  });
  try {
    assert.match(app.body, /Authorization session expired or already used/);
    assert.equal(app.callbackCalls, 0);
    assert.equal(app.calls.some(call => call.path.endsWith('/myob/callback')), false);
    assert.equal(app.calls.some(call => call.path.endsWith('/myob/status')), false);
  } finally {
    await app.cleanup();
  }
});
