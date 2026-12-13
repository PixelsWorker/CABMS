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
    if (url.endsWith('/customers/CUST-UI/myob/status')) return Response.json({ operation: null, enabled: true });
    if (url.endsWith('/myob/status')) return Response.json({ configured: true,
      connection_status: 'DISCONNECTED', writes_enabled: true });
    if (url.endsWith('/myob/sync')) return Response.json({ operation: { status: 'CONFIRMED',
      customer_version: 4, provider_uid: '22222222-2222-4222-8222-222222222222', error_code: null } });
    throw new Error(`Unexpected MYOB UI request: ${method} ${url}`);
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  const token = async () => 'disposable-ui-token';
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token }));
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
    if (url.endsWith('/myob/status')) return Response.json({ configured: true,
      connection_status: 'REAUTH_REQUIRED', writes_enabled: false });
    if (url.endsWith('/myob/authorize')) return Response.json({ authorization_url:
      'https://secure.myob.com/oauth2/account/authorize?scope=sme-company-file' });
    throw new Error(`Unexpected MYOB reconnect request: ${method} ${url}`);
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(React.createElement(MyobSandboxSettings, { workspace: 'solarcell', token: async () => 'fixture-token' }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(dom.window.document.body.textContent ?? '', /Authorisation required/);
    const reconnect = [...dom.window.document.querySelectorAll('button')]
      .find(button => button.textContent?.trim() === 'Reconnect MYOB');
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
