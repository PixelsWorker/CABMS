import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { MyobCustomerSync, MyobSandboxSettings } from '../src/views/MyobSandbox.tsx';

test('MYOB settings and customer controls call the workspace-scoped Worker routes', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://cabms.test/' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: unknown; authorization: string | null }> = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined,
      authorization: new Headers(init.headers).get('Authorization') });
    if (url.endsWith('/customers/CUST-UI/myob/status')) return Response.json({ operation: null, enabled: true, mode: 'sandbox', read_access_verified: false });
    if (url.endsWith('/myob/status')) return Response.json({ mode: 'sandbox', configured: true,
      connection_status: 'DISCONNECTED', writes_enabled: true });
    if (url.endsWith('/myob/sync')) return Response.json({ operation: { status: 'CONFIRMED',
      customer_version: 4, provider_uid: '22222222-2222-4222-8222-222222222222', error_code: null } });
    throw new Error(`Unexpected MYOB UI request: ${method} ${url}`);
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  const token = async () => 'disposable-ui-token';
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token, canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /MYOB Shared Sandbox 04/);
    assert.match(dom.window.document.body.textContent ?? '', /Connect MYOB/);
    assert.equal(calls[0].url, 'https://cabms.test/api/v1/workspaces/solarcell/myob/status');
    assert.equal(calls[0].authorization, 'Bearer disposable-ui-token');

    await act(async () => {
      root.render(React.createElement(MyobCustomerSync, { workspace: 'solarcell',
        customer: { id: 'CUST-UI', name: 'CABMS QA Example', version: 4 }, token, onStatus: () => undefined }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Shared Sandbox 04 customer sync/);
    const sync = [...dom.window.document.querySelectorAll('button')].find(button => button.textContent?.includes('Sync saved customer'));
    assert.ok(sync);
    await act(async () => {
      sync!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const post = calls.find(call => call.method === 'POST');
    assert.equal(post?.url, 'https://cabms.test/api/v1/workspaces/solarcell/customers/CUST-UI/myob/sync');
    assert.deepEqual(post?.body, { expected_version: 4, identity: { kind: 'company', name: 'CABMS QA Example' } });
    assert.equal(post?.authorization, 'Bearer disposable-ui-token');
    assert.match(dom.window.document.body.textContent ?? '', /CONFIRMED/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('EXPIRED status shows auto-renewal copy and hides Reconnect; DISCONNECTED and failed status show accurate identity', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let mode: 'expired' | 'disconnected' | 'error' = 'expired';
  globalThis.fetch = (async () => {
    if (mode === 'error') throw new Error('provider trace secret');
    if (mode === 'disconnected') {
      return Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false });
    }
    return Response.json({ mode: 'sandbox', configured: true, connection_status: 'EXPIRED', writes_enabled: false });
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Authorization saved — renews on next use/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Reconnect MYOB for this workspace/);

    mode = 'disconnected';
    const refresh = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Refresh MYOB status"]')!;
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.match(dom.window.document.body.textContent ?? '', /Not configured for this workspace/);

    mode = 'error';
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Unable to verify connection/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /provider trace secret/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('workspace switch ignores stale out-of-order MYOB status responses', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let resolveSlow!: (res: Response) => void;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/solarcell/')) {
      return new Promise<Response>(resolve => { resolveSlow = resolve; });
    }
    return Promise.resolve(Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false }));
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
    });
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'smart_home', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    await act(async () => {
      resolveSlow(Response.json({ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Connected — Sandbox/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('scope reauthorization status keeps an administrator reconnect action visible', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://cabms.test/' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method });
    if (url.endsWith('/myob/status')) return Response.json({ mode: 'sandbox', configured: true,
      connection_status: 'REAUTH_REQUIRED', writes_enabled: false });
    if (url.endsWith('/myob/authorize')) return Response.json({ authorization_url:
      'https://secure.myob.com/oauth2/account/authorize?scope=sme-company-file' });
    throw new Error(`Unexpected MYOB reconnect request: ${method} ${url}`);
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'fixture-token', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Reconnect required/);
    const reconnect = [...dom.window.document.querySelectorAll('button')]
      .find(button => button.textContent?.trim().startsWith('Reconnect Account'));
    assert.ok(reconnect, 'reconnect remains available when required scopes changed');
    assert.equal((reconnect as HTMLButtonElement).disabled, false);
    assert.equal(calls[0].url, 'https://cabms.test/api/v1/workspaces/solarcell/myob/status');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('EXPIRED status shows auto-renewal copy and hides Reconnect; DISCONNECTED and failed status show accurate identity', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let mode: 'expired' | 'disconnected' | 'error' = 'expired';
  globalThis.fetch = (async () => {
    if (mode === 'error') return new Response('unavailable', { status: 503 });
    if (mode === 'disconnected') {
      return Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false });
    }
    return Response.json({ mode: 'sandbox', configured: true, connection_status: 'EXPIRED', writes_enabled: false });
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Authorization saved — renews on next use/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Reconnect MYOB for this workspace/);

    mode = 'disconnected';
    const refresh = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Refresh MYOB status"]')!;
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.match(dom.window.document.body.textContent ?? '', /Not configured for this workspace/);

    mode = 'error';
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Unable to verify connection/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('workspace switch ignores stale out-of-order MYOB status responses', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let resolveSlow!: (res: Response) => void;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/solarcell/')) {
      return new Promise<Response>(resolve => { resolveSlow = resolve; });
    }
    return Promise.resolve(Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false }));
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
    });
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'smart_home', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    await act(async () => {
      resolveSlow(Response.json({ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Connected — Sandbox/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('workspace staff can refresh real status but cannot reconnect the shared MYOB account', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://cabms.test/' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input);
    calls.push(url);
    return Response.json({ mode: 'sandbox', configured: true, connection_status: 'REAUTH_REQUIRED', writes_enabled: false });
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, {
        workspace: 'smart_home', token: async () => 'fixture-staff-token', canReconnect: false,
      }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Only this workspace's Owner Admin or a Super Admin/);
    assert.equal([...dom.window.document.querySelectorAll('button')].some(button => /Connect MYOB|Reconnect MYOB/.test(button.textContent ?? '')), false);
    const refresh = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Refresh MYOB status"]')!;
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(calls.length, 2, 'initial load and manual refresh both read the workspace status route');
    assert.ok(calls.every(url => url.endsWith('/api/v1/workspaces/smart_home/myob/status')));
    assert.match(dom.window.document.body.textContent ?? '', /Reconnect required/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('EXPIRED status shows auto-renewal copy and hides Reconnect; DISCONNECTED and failed status show accurate identity', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let mode: 'expired' | 'disconnected' | 'error' = 'expired';
  globalThis.fetch = (async () => {
    if (mode === 'error') return new Response('unavailable', { status: 503 });
    if (mode === 'disconnected') {
      return Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false });
    }
    return Response.json({ mode: 'sandbox', configured: true, connection_status: 'EXPIRED', writes_enabled: false });
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Authorization saved — renews on next use/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Reconnect MYOB for this workspace/);

    mode = 'disconnected';
    const refresh = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Refresh MYOB status"]')!;
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.match(dom.window.document.body.textContent ?? '', /Not configured for this workspace/);

    mode = 'error';
    await act(async () => { refresh.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(dom.window.document.body.textContent ?? '', /Unable to verify connection/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});

test('workspace switch ignores stale out-of-order MYOB status responses', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000/' });
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  const originalFetch = globalThis.fetch;
  let resolveSlow!: (res: Response) => void;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/solarcell/')) {
      return new Promise<Response>(resolve => { resolveSlow = resolve; });
    }
    return Promise.resolve(Response.json({ mode: 'sandbox', configured: false, connection_status: 'DISCONNECTED', writes_enabled: false }));
  }) as typeof fetch;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { MyobSandboxSettings } = await import('../src/views/MyobSandbox.tsx');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'token-1', canReconnect: true }));
    });
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'smart_home', token: async () => 'token-1', canReconnect: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    await act(async () => {
      resolveSlow(Response.json({ mode: 'sandbox', configured: true, connection_status: 'CONNECTED_SANDBOX', writes_enabled: false }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Not connected/);
    assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Connected — Sandbox/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
    dom.window.close();
  }
});
