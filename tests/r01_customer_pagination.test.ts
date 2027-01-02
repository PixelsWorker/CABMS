import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';
import { CustomersView } from '../src/views/CustomersView.tsx';

function makeSession(workspaceId: 'solarcell' | 'smart_home', userId = 'pagination-user'): Session {
  return {
    profile: { user: { id: userId, email: `${userId}@example.invalid`, display_name: userId }, memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
      { workspace_id: 'smart_home', name: 'Smart Home', role: 'owner_admin' },
    ] } as Session['profile'],
    workspaceId, selectWorkspace: () => undefined, token: async () => 'fixture-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined,
    loading: false, error: '',
  };
}

test('customer pagination resets on scope changes and clamps when filtered results shrink to zero or fewer pages', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[name],
  });
  const oldFetch = globalThis.fetch;
  const root = createRoot(dom.window.document.getElementById('root')!);
  const requests: Array<{ workspace: string; page: string }> = [];
  let totalPages = 3;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost');
    if (url.pathname.endsWith('/customers')) {
      requests.push({ workspace: url.pathname.split('/')[4], page: url.searchParams.get('page') ?? '' });
      return Response.json({ customers: [], pagination: { page: Number(url.searchParams.get('page') ?? 1), page_size: 10, total: totalPages * 10, total_pages: totalPages } });
    }
    return Response.json({});
  }) as typeof fetch;
  setApiBase('http://localhost');
  const render = (workspace: 'solarcell' | 'smart_home', userId = 'pagination-user') =>
    React.createElement(SessionContext.Provider, { value: makeSession(workspace, userId) },
      React.createElement(CabmsProvider, null, React.createElement(CustomersView)));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const clickPage = async (page: number) => {
    const button = dom.window.document.querySelector<HTMLButtonElement>(`[aria-label="Page ${page}"]`);
    assert.ok(button, `page ${page} control is visible`);
    await act(async () => { button.click(); await settle(); });
  };
  try {
    await act(async () => { root.render(render('solarcell')); await settle(); });
    await clickPage(3);
    assert.equal(requests.at(-1)?.page, '3');

    await act(async () => { root.render(render('smart_home')); await settle(); });
    assert.equal(requests.at(-1)?.workspace, 'smart_home');
    assert.equal(requests.at(-1)?.page, '1', 'workspace changes restart at page one');
    await clickPage(2);
    await act(async () => { root.render(render('smart_home', 'another-account')); await settle(); });
    assert.equal(requests.at(-1)?.page, '1', 'account changes restart at page one');

    totalPages = 3;
    await clickPage(3);
    totalPages = 1;
    await clickPage(2);
    assert.equal(requests.at(-1)?.page, '1', 'a page beyond a shrunken result set is clamped to page one');
    assert.equal(dom.window.document.querySelector('[aria-label="Customer pages"]'), null, 'a single-page result hides pagination controls');

    totalPages = 3;
    await act(async () => { root.render(render('smart_home', 'third-account')); await settle(); });
    await clickPage(3);
    totalPages = 0;
    await clickPage(2);
    assert.equal(requests.at(-1)?.page, '1', 'zero-result responses clamp back to page one');
    assert.equal(dom.window.document.querySelector('[aria-label="Customer pages"]'), null, 'zero results do not show stale pagination controls');

    totalPages = 10000;
    await act(async () => { root.render(render('solarcell', 'large-result-account')); await settle(); });
    const nav = dom.window.document.querySelector('[aria-label="Customer pages"]')!;
    assert.ok(nav.querySelectorAll('button[aria-label^="Page "]').length <= 7, 'large page counts render a bounded numbered window');
    assert.ok(nav.querySelector('[aria-label="Page 1"]'));
    assert.ok(nav.querySelector('[aria-label="Page 10000"]'));
    assert.ok(nav.textContent?.includes('Page 1 of 10000'), 'current and total page are announced');
    assert.ok(nav.textContent?.includes('…'), 'gaps are shown as ellipses');
    assert.ok(nav.querySelector('button')?.textContent === 'Previous');
    assert.equal(Array.from(nav.querySelectorAll('button')).at(-1)?.textContent, 'Next');
    await clickPage(2);
    assert.ok(dom.window.document.querySelector('[aria-label="Customer pages"]')?.textContent?.includes('Page 2 of 10000'));
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    resetApiBase();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    dom.window.close();
  }
});
