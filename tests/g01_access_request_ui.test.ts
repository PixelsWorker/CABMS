import React, { act } from 'react';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User } from 'firebase/auth';
import { G01SessionProvider } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SignInScreen } from '../src/components/SignInScreen.tsx';
import { resetApiFetchHandler, setApiFetchHandler } from '../src/services/g01Client.ts';

test('unmapped signed-in Firebase identity can submit a workspace request without receiving access', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://cabms.local/' });
  (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
  (globalThis as unknown as { document: Document }).document = dom.window.document;
  (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const requests: Request[] = [];
  setApiFetchHandler(async request => {
    requests.push(request);
    return Response.json({ request_id: 'enr_fixture', status: 'PENDING', business_access: false }, { status: 202 });
  });
  const user = { uid: 'firebase-unmapped-fixture', getIdToken: async () => 'verified-firebase-token-fixture' } as never;
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(G01SessionProvider, {
        dependencies: {
          onIdTokenChanged: (callback: (user: User | null) => void | Promise<void>) => { void callback(user); return () => {}; },
          currentUser: () => user,
          signIn: async () => {},
          signOut: async () => {},
          getCurrentUser: async () => ({ ok: false, status: 401 }),
        } as never,
        children: React.createElement(CabmsProvider, null, React.createElement(SignInScreen)),
      }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    assert.match(container.textContent || '', /Request workspace access/);
    assert.equal(container.querySelector('[data-business-content]'), null);
    const form = container.querySelector('form');
    assert.ok(form, 'request form is shown for authenticated user without a CABMS profile');
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url).pathname, '/api/v1/access-requests');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers.get('Authorization'), 'Bearer verified-firebase-token-fixture');
    assert.deepEqual(await requests[0].json(), { workspace_id: 'solarcell', requested_role: 'office_staff' });
    assert.match(container.textContent || '', /A workspace administrator must approve it before you can access CABMS/);
    assert.equal(container.querySelector('[data-business-content]'), null);
  } finally {
    await act(async () => root.unmount());
    resetApiFetchHandler();
    dom.window.close();
  }
});
