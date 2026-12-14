import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { Navigation } from '../src/components/Navigation.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { resetApiBase, resetApiFetchHandler, setApiBase, setApiFetchHandler } from '../src/services/g01Client.ts';

test('account switching failures use the in-app accessible error notification', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  const old = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  };
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let nativeAlertCalls = 0;
  dom.window.alert = () => { nativeAlertCalls++; };
  setApiBase('http://localhost');
  setApiFetchHandler(async () => Response.json([]));
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const session = {
    profile: { user: { id: 'user-1', email: 'staff@example.invalid', display_name: null }, memberships: [{ workspace_id: 'solarcell', role: 'owner_admin', name: 'Solarcell' }] },
    loading: false,
    error: '',
    login: async () => {},
    switchAccount: async () => { throw new Error('Account selection was cancelled.'); },
    logout: async () => {},
    token: async () => 'synthetic-token',
    workspaceId: 'solarcell',
    selectWorkspace: () => {},
    invalidate: () => {},
  } as Session;

  try {
    await act(async () => {
      root.render(React.createElement(SessionContext.Provider, { value: session },
        React.createElement(CabmsProvider, null, React.createElement(Navigation))));
    });
    const switchButton = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('Switch account'));
    assert.ok(switchButton, 'authenticated navigation exposes account switching');
    await act(async () => { switchButton.click(); await new Promise(resolve => setTimeout(resolve, 0)); });

    assert.equal(nativeAlertCalls, 0, 'failure must not invoke a native blocking alert');
    const notification = container.querySelector('[role="status"][aria-live="polite"][data-tone="error"]');
    assert.ok(notification, 'failure is exposed through the existing accessible notification');
    assert.match(notification.textContent || '', /Account selection was cancelled\./);
    assert.equal(session.workspaceId, 'solarcell', 'a failed account switch leaves the active workspace unchanged');
    assert.equal(session.profile?.user.id, 'user-1', 'a failed account switch leaves the authenticated identity unchanged');
  } finally {
    await act(async () => { root.unmount(); });
    resetApiFetchHandler();
    resetApiBase();
    dom.window.close();
    for (const [key, descriptor] of Object.entries(old)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});
