import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { G01SessionProvider, useG01Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SignInScreen } from '../src/components/SignInScreen.tsx';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://cabms.local/' });
  (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
  (globalThis as unknown as { document: Document }).document = dom.window.document;
  (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
  return dom;
}

test('SignInScreen catches Firebase login rejections and renders recoverable error messages without unhandledRejection', async () => {
  const dom = installDom();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  let nextError: unknown = Object.assign(new Error('Popup closed'), { code: 'auth/popup-closed-by-user' });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        React.createElement(
          G01SessionProvider,
          {
            dependencies: {
              onIdTokenChanged: (cb) => { cb(null); return () => {}; },
              currentUser: () => null,
              signIn: () => Promise.reject(nextError),
              signOut: async () => {},
              getCurrentUser: async () => { throw new Error('unused'); },
            },
            children: React.createElement(CabmsProvider, null, React.createElement(SignInScreen)),
          },
        ),
      );
    });

    const cases: Array<{ code?: string; expected: string }> = [
      { code: 'auth/popup-closed-by-user', expected: 'Sign-in was cancelled before completing. Click "Sign in with Google" to try again.' },
      { code: 'auth/popup-blocked', expected: 'The sign-in popup was blocked by your browser. Allow popups for this site and try again.' },
      { code: 'auth/network-request-failed', expected: 'Network error while contacting Google Sign-In. Check your connection and try again.' },
      { code: 'auth/user-disabled', expected: 'This Google account has been disabled. Contact your administrator.' },
      { code: 'auth/internal-error', expected: 'Google sign-in was not completed. Please try again.' },
    ];

    for (const c of cases) {
      nextError = Object.assign(new Error('FirebaseError'), c.code ? { code: c.code } : {});
      const button = container.querySelector('button') as HTMLButtonElement | null;
      assert.ok(button, 'Sign in with Google button should be rendered');
      await act(async () => {
        button.click();
        await new Promise((r) => setTimeout(r, 10));
      });
      const alert = container.querySelector('[role="alert"]');
      assert.equal(alert?.textContent, c.expected);
      assert.equal(button.disabled, false, 'Button should be re-enabled for retry');
    }

    assert.equal(unhandled.length, 0, 'No unhandledRejection should be emitted');
  } finally {
    await act(async () => { root.unmount(); });
    process.off('unhandledRejection', onUnhandled);
    dom.window.close();
  }
});

test('reauthentication failure keeps an already authorized session mounted and leaves inline error handling to the current view', async () => {
  const dom = installDom();
  const user = { uid: 'reauth-owner', getIdToken: async () => 'synthetic-id-token' } as any;
  let onUser: ((user: any) => void | Promise<void>) | undefined;
  let loginError: unknown = Object.assign(new Error('blocked'), { code: 'auth/popup-blocked' });
  const profile = { user: { id: 'owner-1', email: 'owner@example.invalid' }, memberships: [
    { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
  ] };
  function Probe() {
    const session = useG01Session()!;
    return React.createElement(React.Fragment, null,
      React.createElement('button', { onClick: () => { void session.login().catch(() => {}); } }, 'Re-authenticate'),
      React.createElement('p', { 'data-testid': 'session-state' }, `${session.loading ? 'loading' : 'ready'}:${session.profile ? 'authorized' : 'anonymous'}:${session.error}`),
    );
  }
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(G01SessionProvider, {
        dependencies: {
          onIdTokenChanged: callback => { onUser = callback; void callback(user); return () => {}; },
          currentUser: () => user,
          signIn: async () => { throw loginError; },
          signOut: async () => {},
          getCurrentUser: async () => ({ ok: true, data: profile } as any),
        },
        children: React.createElement(Probe),
      }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(container.querySelector('[data-testid="session-state"]')?.textContent ?? '', /^ready:authorized:/);
    await act(async () => {
      container.querySelector('button')!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(container.querySelector('[data-testid="session-state"]')?.textContent ?? '', /^ready:authorized:/,
      'a blocked re-auth popup must not send AppContent through its sign-in/unmount branch');
    assert.equal(onUser !== undefined, true);
    loginError = Object.assign(new Error('cancelled'), { code: 'auth/popup-closed-by-user' });
  } finally {
    await act(async () => { root.unmount(); });
    dom.window.close();
  }
});

test('transient CABMS verification outage retains a previously verified UI identity, while explicit denial clears it', async () => {
  const dom = installDom();
  const user = { uid: 'verified-owner', getIdToken: async () => 'synthetic-id-token' } as any;
  const profile = { user: { id: 'owner-verified', email: 'owner@example.invalid' }, memberships: [
    { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
  ] };
  let onUser: ((user: any) => void | Promise<void>) | undefined;
  let getCurrentUser: () => Promise<any> = async () => ({ ok: true, data: profile });
  function Probe() {
    const session = useG01Session()!;
    return React.createElement('p', { 'data-testid': 'identity-state' },
      `${session.loading ? 'loading' : 'ready'}:${session.profile ? session.profile.user.id : 'anonymous'}:${session.error}`);
  }
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(G01SessionProvider, {
        dependencies: {
          onIdTokenChanged: callback => { onUser = callback; void callback(user); return () => {}; },
          currentUser: () => user, signIn: async () => {}, signOut: async () => {},
          getCurrentUser: async () => getCurrentUser(),
        }, children: React.createElement(Probe),
      }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.match(container.querySelector('[data-testid="identity-state"]')?.textContent ?? '', /^ready:owner-verified:/);

    let releaseSecond!: (value: any) => void;
    let calls = 0;
    getCurrentUser = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503 };
      return await new Promise(resolve => { releaseSecond = resolve; });
    };
    let verification!: Promise<void>;
    await act(async () => {
      verification = Promise.resolve(onUser?.(user)).then(() => undefined);
      for (let i = 0; i < 10 && !releaseSecond; i++) await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(calls, 2, 'the existing one-retry verification policy is preserved');
    assert.match(container.querySelector('[data-testid="identity-state"]')?.textContent ?? '', /^ready:owner-verified:CABMS is temporarily unavailable\. Retrying/,
      'the last verified app shell remains available while the retry is in flight');
    await act(async () => {
      releaseSecond({ ok: false, status: 503 });
      await verification;
    });
    assert.match(container.querySelector('[data-testid="identity-state"]')?.textContent ?? '', /^ready:owner-verified:CABMS is temporarily unavailable\./,
      'after a transient outage, only the already verified UI identity is retained for continuity');

    getCurrentUser = async () => ({ ok: false, status: 403 });
    await act(async () => { await onUser?.(user); });
    assert.match(container.querySelector('[data-testid="identity-state"]')?.textContent ?? '', /^ready:anonymous:CABMS access was denied/,
      'explicit server authorization denial still clears identity and workspace access');
  } finally {
    await act(async () => { root.unmount(); });
    dom.window.close();
  }
});
