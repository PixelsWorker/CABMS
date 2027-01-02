import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { createIntegrationConnection, IntegrationApiError, listIntegrationConnections, saveIntegrationMapping, validateIntegrationOAuthAuthorizationUrl } from '../src/services/integrationsClient.ts';
import { IntegrationsView } from '../src/views/IntegrationsView.tsx';
import { IntegrationsOAuthCallback } from '../src/views/IntegrationsOAuthCallback.tsx';
import { G01SessionProvider, SessionContext, useG01Session } from '../src/context/G01Session.tsx';
import { OAUTH_RETURN_WORKSPACE_KEY, publicQuoteTokenForLocation } from '../src/services/oauthCallbackRouting.ts';

async function withDom(run: (dom: JSDOM, container: HTMLElement, root: ReturnType<typeof createRoot>) => Promise<void>) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as unknown as Record<string, unknown>)[key] });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try { await run(dom, container, root); }
  finally {
    await act(async () => root.unmount()); dom.window.close();
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
const waitForUi = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('connection list is bearer authenticated, workspace encoded, and no-store', async () => {
  const originalFetch = globalThis.fetch;
  let captured: Request | undefined;
  globalThis.fetch = async (input, init) => {
    captured = input instanceof Request ? input : new Request(input, init);
    return Response.json({ connections: [] });
  };
  try {
    await listIntegrationConnections('brand / west', 'short-lived-token');
    assert.equal(new URL(captured!.url).pathname, '/api/v1/workspaces/brand%20%2F%20west/integrations/connections');
    assert.equal(captured!.headers.get('Authorization'), 'Bearer short-lived-token');
    assert.equal(captured!.cache, 'no-store');
  } finally { globalThis.fetch = originalFetch; }
});

test('connection create sends metadata only and does not imply provider credentials', async () => {
  const originalFetch = globalThis.fetch;
  let captured: Request | undefined;
  globalThis.fetch = async (input, init) => {
    captured = input instanceof Request ? input : new Request(input, init);
    return Response.json({ connection_id: 'conn-1', provider: 'gmail', state: 'REAUTH_REQUIRED', revision: 1 }, { status: 201 });
  };
  try {
    await createIntegrationConnection('solarcell', 'token', 'gmail', 'Operations');
    assert.equal(captured!.method, 'POST');
    assert.deepEqual(await captured!.json(), { provider: 'gmail', display_label: 'Operations' });
    assert.equal(captured!.headers.get('Authorization'), 'Bearer token');
  } finally { globalThis.fetch = originalFetch; }
});

test('mapping update sends exact version precondition and workspace-scoped metadata', async () => {
  const originalFetch = globalThis.fetch;
  let captured: Request | undefined;
  globalThis.fetch = async (input, init) => {
    captured = input instanceof Request ? input : new Request(input, init);
    return new Response(null, { status: 204 });
  };
  try {
    await saveIntegrationMapping('solarcell', 'token', { provider: 'google_calendar', kind: 'calendar_target',
      resourceId: 'primary-calendar', label: 'Dispatch', connectionId: 'conn-1', enabled: true, version: 4 });
    assert.equal(captured!.method, 'PUT');
    assert.equal(captured!.headers.get('If-Match'), '"4"');
    assert.equal(new URL(captured!.url).pathname, '/api/v1/workspaces/solarcell/integrations/mappings/google_calendar/calendar_target');
    assert.deepEqual(await captured!.json(), { provider_resource_id: 'primary-calendar', display_label: 'Dispatch', connection_id: 'conn-1', enabled: true });
  } finally { globalThis.fetch = originalFetch; }
});

test('server denial and disabled OAuth response remain visible as API errors', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 'INTEGRATION_OAUTH_DISABLED_PENDING_SECURITY_VERIFICATION', detail: 'OAuth unavailable.' }, { status: 503 });
  try {
    await assert.rejects(() => listIntegrationConnections('solarcell', 'token'), (error: unknown) =>
      error instanceof IntegrationApiError && error.status === 503 && error.code === 'INTEGRATION_OAUTH_DISABLED_PENDING_SECURITY_VERIFICATION');
  } finally { globalThis.fetch = originalFetch; }
});

test('OAuth authorization URL accepts only Google with same-origin provider callback path', () => {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({ response_type: 'code', state: 'synthetic-state', code_challenge: 'synthetic-challenge',
    code_challenge_method: 'S256', redirect_uri: 'https://cabms.invalid/oauth/gmail' }).toString();
  assert.equal(validateIntegrationOAuthAuthorizationUrl(url.href, 'gmail', 'https://cabms.invalid')?.href, url.href);
  for (const redirect of ['https://attacker.invalid/oauth/gmail', 'https://cabms.invalid/oauth/google_calendar',
    'https://cabms.invalid/oauth/gmail?workspace=solarcell', 'https://cabms.invalid.evil/oauth/gmail']) {
    url.searchParams.set('redirect_uri', redirect);
    assert.equal(validateIntegrationOAuthAuthorizationUrl(url.href, 'gmail', 'https://cabms.invalid'), null);
  }
  assert.equal(validateIntegrationOAuthAuthorizationUrl('https://attacker.invalid/collect?code=x', 'gmail', 'https://cabms.invalid'), null);
});

test('integration callback paths take precedence over quote-token routing', () => {
  assert.equal(publicQuoteTokenForLocation('/oauth/gmail', '?code=synthetic&state=opaque&quote_token=not-a-quote'), null);
  assert.equal(publicQuoteTokenForLocation('/oauth/google_calendar', '?quote_token=not-a-quote'), null);
  assert.equal(publicQuoteTokenForLocation('/', '?quote_token=public-quote-token'), 'public-quote-token');
});

test('browser callback scrubs code/state and relays once using the current bearer session', async () => {
  await withDom(async (dom, container, root) => {
    dom.window.history.pushState(null, '', '/oauth/gmail?code=synthetic-code&state=synthetic-state&quote_token=not-a-quote');
    dom.window.sessionStorage.setItem('cabms.integration.oauth.workspace', 'smart_home');
    const originalFetch = globalThis.fetch; let request: Request | undefined; let calls = 0;
    globalThis.fetch = async (input, init) => {
      calls++;
      request = input instanceof Request ? input : new Request(input, init);
      return Response.json({ connection_id: 'conn', state: 'REAUTH_REQUIRED', verification: 'SIMULATED_NOT_CONNECTED', simulated: true });
    };
    // After reload the session defaults to its first membership, not necessarily the workspace that started OAuth.
    const selected: string[] = [];
    const session = { loading: false, profile: { memberships: [
      { workspace_id: 'solarcell', role: 'super_admin' }, { workspace_id: 'smart_home', role: 'super_admin' },
    ] }, workspaceId: 'solarcell', selectWorkspace: (id: string) => selected.push(id), token: async () => 'synthetic-bearer' };
    try {
      await act(async () => { root.render(createElement(SessionContext.Provider, { value: session as never }, createElement(IntegrationsOAuthCallback))); await waitForUi(); });
      await act(async () => { root.render(createElement(SessionContext.Provider, { value: { ...session, workspaceId: 'smart_home' } as never }, createElement(IntegrationsOAuthCallback))); await waitForUi(); });
      assert.ok(request);
      assert.equal(calls, 1, 'callback relay is at-most-once across session/provider rerenders');
      assert.deepEqual(selected, [], 'callback must not rely on an in-memory selection that can be lost on navigation');
      assert.equal(dom.window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY), null, 'provider refreshes cannot consume a return hint before navigation');
      assert.equal(request!.method, 'POST');
      assert.equal(new URL(request!.url).pathname, '/api/v1/workspaces/smart_home/integrations/oauth/gmail/callback');
      assert.equal(request!.headers.get('Authorization'), 'Bearer synthetic-bearer');
      assert.deepEqual(await request!.json(), { state: 'synthetic-state', code: 'synthetic-code' });
      assert.equal(dom.window.location.search, '', 'one-time provider response is removed from address bar before relay');
      assert.equal(dom.window.sessionStorage.getItem('cabms.integration.oauth.workspace'), null);
      assert.doesNotMatch(container.textContent ?? '', /synthetic-code|synthetic-state/);
      assert.match(container.textContent ?? '', /authorization response was accepted/);
      assert.equal(container.querySelector('a')?.getAttribute('href'), '/', 'return link reloads the app after recording the workspace hint');
      const returnLink = container.querySelector('a')!;
      returnLink.addEventListener('click', event => event.preventDefault(), { once: true });
      await act(async () => { returnLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
      assert.equal(dom.window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY), 'smart_home', 'verified hint is written synchronously only when return navigation is clicked');

      // Exercise the real session provider as it would run after the link's full
      // navigation: a fresh profile response decides whether the hint is valid.
      let observedWorkspace: string | null = null;
      const Probe = () => { observedWorkspace = useG01Session()?.workspaceId ?? null; return null; };
      const user = { uid: 'firebase-user', getIdToken: async () => 'fresh-bearer' };
      await act(async () => {
        root.render(createElement(G01SessionProvider, { dependencies: {
          currentUser: () => user as never,
          onIdTokenChanged: callback => { void callback(user as never); return () => {}; },
          signIn: async () => {}, signOut: async () => {},
          getCurrentUser: async () => ({ ok: true, status: 200, data: { user: { id: 'actor', email: 'actor@example.test', display_name: 'Actor' }, memberships: [
            { workspace_id: 'solarcell', name: 'Solarcell', role: 'super_admin' }, { workspace_id: 'smart_home', name: 'Smart Home', role: 'super_admin' },
          ] } }) as never,
        }, children: createElement(Probe) }));
        await waitForUi();
      });
      assert.equal(observedWorkspace, 'smart_home', 'freshly authorized provider restores initiating workspace through the real provider state');
      assert.equal(dom.window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY), null, 'provider consumes the one-time workspace hint');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('callback with revoked initiating workspace membership never selects workspace or relays', async () => {
  await withDom(async (dom, container, root) => {
    dom.window.history.pushState(null, '', '/oauth/gmail?code=synthetic-code&state=synthetic-state');
    dom.window.sessionStorage.setItem('cabms.integration.oauth.workspace', 'smart_home');
    const originalFetch = globalThis.fetch; let calls = 0; let selections = 0;
    globalThis.fetch = async () => { calls++; return Response.json({}); };
    const session = { loading: false, profile: { memberships: [{ workspace_id: 'solarcell', role: 'super_admin' }] },
      workspaceId: 'solarcell', selectWorkspace: () => { selections++; }, token: async () => 'synthetic-bearer' };
    try {
      await act(async () => { root.render(createElement(SessionContext.Provider, { value: session as never }, createElement(IntegrationsOAuthCallback))); await waitForUi(); });
      assert.equal(calls, 0, 'callback for a workspace no longer in the current profile is not submitted');
      assert.equal(selections, 0, 'membership is checked before attempting workspace selection');
      assert.equal(dom.window.location.search, '', 'provider response is scrubbed even when membership is revoked');
      assert.equal(dom.window.sessionStorage.getItem('cabms.integration.oauth.workspace'), null, 'initiating workspace marker is consumed');
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /does not have current membership/);
      assert.doesNotMatch(container.textContent ?? '', /synthetic-code|synthetic-state/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('fresh session provider ignores and consumes a return workspace absent from current membership', async () => {
  await withDom(async (_dom, container, root) => {
    window.sessionStorage.setItem(OAUTH_RETURN_WORKSPACE_KEY, 'smart_home');
    let observedWorkspace: string | null = null;
    const Probe = () => { observedWorkspace = useG01Session()?.workspaceId ?? null; return null; };
    const user = { uid: 'firebase-user', getIdToken: async () => 'fresh-bearer' };
    await act(async () => {
      root.render(createElement(G01SessionProvider, { dependencies: {
        currentUser: () => user as never,
        onIdTokenChanged: callback => { void callback(user as never); return () => {}; },
        signIn: async () => {}, signOut: async () => {},
        getCurrentUser: async () => ({ ok: true, status: 200, data: { user: { id: 'actor', email: 'actor@example.test', display_name: 'Actor' }, memberships: [
          { workspace_id: 'solarcell', name: 'Solarcell', role: 'super_admin' },
        ] } }) as never,
      }, children: createElement(Probe) }));
      await waitForUi();
    });
    assert.equal(observedWorkspace, 'solarcell', 'a stale hint cannot override the authorized profile');
    assert.equal(window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY), null, 'invalid hint is removed after fresh authorization');
    assert.equal(container.textContent, '');
  });
});

test('denied callback scrubs provider and quote parameters without sending an API request', async () => {
  await withDom(async (dom, container, root) => {
    dom.window.history.pushState(null, '', '/oauth/gmail?error=access_denied&state=synthetic-state&quote_token=not-a-quote');
    dom.window.sessionStorage.setItem('cabms.integration.oauth.workspace', 'smart_home');
    const originalFetch = globalThis.fetch; let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({}); };
    const session = { loading: false, profile: { memberships: [{ workspace_id: 'smart_home', role: 'super_admin' }] }, workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'synthetic-bearer' };
    try {
      await act(async () => { root.render(createElement(SessionContext.Provider, { value: session as never }, createElement(IntegrationsOAuthCallback))); await waitForUi(); });
      assert.equal(calls, 0, 'provider denial must not be relayed');
      assert.equal(dom.window.location.search, '', 'callback query is removed even on denial');
      assert.equal(dom.window.sessionStorage.getItem('cabms.integration.oauth.workspace'), null);
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /cancelled or denied/);
      assert.doesNotMatch(container.textContent ?? '', /synthetic-state|not-a-quote/);
      const returnLink = container.querySelector('a')!;
      returnLink.addEventListener('click', event => event.preventDefault(), { once: true });
      await act(async () => { returnLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
      assert.equal(dom.window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY), 'smart_home', 'denied users can return to the still-authorized initiating workspace');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mounted panel ignores pending token results after workspace switch and logout', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch;
    const tokenA = deferred<string>(); const tokenB = deferred<string>(); let tokenCalls = 0;
    const token = () => (++tokenCalls === 1 ? tokenA.promise : tokenB.promise);
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const workspace = url.pathname.split('/')[4];
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{
        connection_id: workspace, provider: 'gmail', display_label: `${workspace} only`,
        authorized_workspace_id: workspace, state: 'REAUTH_REQUIRED', revision: 1, created_at_ms: 1, updated_at_ms: 1,
      }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token })));
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'smart_home', token })); await waitForUi(); });
      await act(async () => { tokenB.resolve('workspace-b-token'); await tokenB.promise; await waitForUi(); });
      await act(async () => { tokenA.resolve('workspace-a-token'); await tokenA.promise; await waitForUi(); });
      assert.match(container.textContent ?? '', /smart_home only/);
      assert.doesNotMatch(container.textContent ?? '', /solarcell only/);
      await act(async () => root.render(createElement(IntegrationsView, { workspaceId: null, token, isActive: false })));
      assert.equal(container.querySelector('[data-testid="integration-management"]'), null);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('REAUTH_REQUIRED connection is labeled by workspace ownership, not authorization status', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{
        connection_id: 'needs-reauth', provider: 'gmail', authorized_workspace_id: 'solarcell',
        state: 'REAUTH_REQUIRED', revision: 1, created_at_ms: 1, updated_at_ms: 1,
      }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token: async () => 'token' })); await waitForUi(); });
      assert.match(container.textContent ?? '', /Reauthorization required/);
      assert.match(container.textContent ?? '', /Owned by this workspace/);
      assert.doesNotMatch(container.textContent ?? '', /Authorized in this workspace/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('stranded provider claim is visibly uncertain and offers explicit recovery acknowledgement', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{
        connection_id: 'gmail-stranded', provider: 'gmail', display_label: 'Mail', authorized_workspace_id: 'solarcell',
        state: 'ACTIVE', revision: 4, created_at_ms: 1, updated_at_ms: 2, provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN',
      }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'admin', token: async () => 'token' })); await waitForUi(); });
      assert.match(container.textContent || '', /Do not assume the provider stopped/);
      assert.ok([...container.querySelectorAll('button')].some(button => button.textContent?.includes('Acknowledge risk and require fresh authorization')));
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('shared stranded provider claim hides recovery and directs user to owning workspace', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    let recoveryCalls = 0;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/recover')) recoveryCalls++;
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{
        connection_id: 'shared-stranded', provider: 'gmail', display_label: 'Shared Mail', authorized_workspace_id: 'owner-workspace',
        state: 'ACTIVE', revision: 1, created_at_ms: 1, updated_at_ms: 2,
        provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN', provider_operation_id: 'operation-A', provider_operation_claimed_at_ms: 120,
      }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'shared-workspace', token: async () => 'token' })); await waitForUi(); });
      assert.match(container.textContent ?? '', /Select the owning workspace to acknowledge recovery/);
      assert.doesNotMatch(container.textContent ?? '', /Acknowledge risk and require fresh authorization/);
      assert.equal(recoveryCalls, 0);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('same-workspace identity change synchronously hides prior data and blocks stale mutation after token', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch; const mutationToken = deferred<string>(); let tokenCalls = 0; let writes = 0; let listCalls = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/connections') && (input instanceof Request ? input.method : init?.method) === 'POST') { writes++; return Response.json({ connection_id: 'created' }, { status: 201 }); }
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{ connection_id: 'gmail-1', provider: 'gmail', display_label: ++listCalls === 1 ? 'Old identity record' : 'New identity record', authorized_workspace_id: 'solarcell', state: 'ACTIVE', revision: 1, created_at_ms: 1, updated_at_ms: 1 }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    const token = () => (++tokenCalls === 1 ? Promise.resolve('load-token') : mutationToken.promise);
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'actor-a', token })); await waitForUi(); });
      assert.match(container.textContent ?? '', /Old identity record/);
      const form = container.querySelector('form')!;
      await act(async () => { form.dispatchEvent(new _dom.window.Event('submit', { bubbles: true, cancelable: true })); await waitForUi(); });
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'actor-b', token: async () => 'token-b' })); });
      assert.doesNotMatch(container.textContent ?? '', /Old identity record/);
      assert.match(container.textContent ?? '', /New identity record/);
      mutationToken.resolve('actor-a-token');
      await act(async () => { await mutationToken.promise; await waitForUi(); });
      assert.equal(writes, 0);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mapping PUT is not sent when identity changes while mutation token is pending', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch; const mutationToken = deferred<string>(); let tokenCalls = 0; let puts = 0;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'PUT') puts++;
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [{ connection_id: 'cal-1', provider: 'google_calendar', display_label: 'Calendar', authorized_workspace_id: 'solarcell', state: 'ACTIVE', revision: 1, created_at_ms: 1, updated_at_ms: 1 }] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    const token = () => (++tokenCalls === 1 ? Promise.resolve('load-token') : mutationToken.promise);
    const setInput = (input: HTMLInputElement | HTMLSelectElement, value: string) => {
      const prototype = input instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event(input instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'actor-a', token })); await waitForUi(); });
      await act(async () => {
        setInput(container.querySelector('select[aria-label="Calendar target connection"]')!, 'cal-1');
        setInput(container.querySelector('input[aria-label="Calendar target resource identifier"]')!, 'calendar-1');
      });
      await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Save calendar target')!.click(); await waitForUi(); });
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'actor-b', token: async () => 'token-b' })); await waitForUi(); });
      mutationToken.resolve('actor-a-token');
      await act(async () => { await mutationToken.promise; await waitForUi(); });
      assert.equal(puts, 0);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('owner-business authorization loss hides mapping editor data and gives the safe denial', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED', mapping_status: 'UNAVAILABLE_OWNER_AUTHORITY' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'smart_home', token: async () => 'token' })); await waitForUi(); });
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Mapping unavailable — owner-business authorization required\./);
      assert.doesNotMatch(container.textContent ?? '', /protected-resource-id|protected-connection-label/);
      assert.equal((container.querySelector('[data-testid="mapping-calendar_target"] button') as HTMLButtonElement).disabled, true);
      assert.equal((container.querySelector('[data-testid="mapping-sender_identity"] button') as HTMLButtonElement).disabled, true);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('failed refresh does not present confirmed empty state and disables mapping edits', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch; let fail = false;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (fail) return Response.json({ detail: 'refresh failed' }, { status: 503 });
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token: async () => 'token' })); await waitForUi(); });
      fail = true;
      await act(async () => { (container.querySelector('button') as HTMLButtonElement).click(); await waitForUi(); });
      assert.match(container.textContent ?? '', /refresh failed/);
      assert.doesNotMatch(container.textContent ?? '', /No accessible connections in this workspace/);
      assert.equal((container.querySelector('input[aria-label="Calendar target resource identifier"]') as HTMLInputElement).disabled, true);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mutation success status remains visible after its follow-up reload', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = input instanceof Request ? input.method : init?.method ?? 'GET';
      if (method === 'POST' && url.pathname.endsWith('/connections')) return Response.json({ connection_id: 'created', provider: 'google_calendar', state: 'REAUTH_REQUIRED', revision: 1 }, { status: 201 });
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token: async () => 'token' })); await waitForUi(); });
      await act(async () => { container.querySelector('form')!.dispatchEvent(new _dom.window.Event('submit', { bubbles: true, cancelable: true })); await waitForUi(); });
      assert.match(container.querySelector('[role="status"]')?.textContent ?? '', /Connection record created/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mounted panel ignores create response after switching workspaces', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch; const createResponse = deferred<Response>(); let createStarted!: () => void;
    let oldWorkspaceListReads = 0;
    const started = new Promise<void>(resolve => { createStarted = resolve; });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const request = input instanceof Request ? input : new Request(url, init);
      if (request.method === 'POST' && url.pathname.endsWith('/connections')) { createStarted(); return createResponse.promise; }
      if (url.pathname.endsWith('/connections')) { if (url.pathname.includes('/solarcell/')) oldWorkspaceListReads++; return Response.json({ connections: [] }); }
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    const token = async () => 'fixture-token';
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token })); await waitForUi(); });
      const form = container.querySelector('form')!;
      await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await started; });
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'smart_home', token })); await waitForUi(); });
      const oldWorkspaceReadsAtSwitch = oldWorkspaceListReads;
      await act(async () => { createResponse.resolve(Response.json({ connection_id: 'old', provider: 'google_calendar', state: 'REAUTH_REQUIRED', revision: 1 }, { status: 201 })); await waitForUi(); });
      assert.equal(oldWorkspaceListReads, oldWorkspaceReadsAtSwitch, 'late mutation completion must not reload the previous workspace');
      assert.doesNotMatch(container.textContent ?? '', /Connection record created/);
      assert.doesNotMatch(container.textContent ?? '', /solarcell/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('shared connections stay visible and are offered for workspace mappings', async () => {
  await withDom(async (_dom, container, root) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [
        { connection_id: 'owned-calendar', provider: 'google_calendar', display_label: 'Owned calendar', authorized_workspace_id: 'solarcell', state: 'ACTIVE', revision: 1, created_at_ms: 1, updated_at_ms: 1 },
        { connection_id: 'shared-calendar', provider: 'google_calendar', display_label: 'Shared calendar', authorized_workspace_id: 'other-workspace', state: 'ACTIVE', revision: 1, created_at_ms: 1, updated_at_ms: 1 },
      ] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token: async () => 'token' })); await waitForUi(); });
      const select = container.querySelector('select[aria-label="Calendar target connection"]') as HTMLSelectElement;
      assert.ok([...select.options].some(option => option.value === 'owned-calendar'));
      assert.ok([...select.options].some(option => option.value === 'shared-calendar'));
      assert.match(container.textContent ?? '', /Shared calendar/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('disconnected current mapping shows state and can only be safely disabled without replacement', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch; let mappingWrite: Request | undefined;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'PUT') { mappingWrite = request; return new Response(null, { status: 204 }); }
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [
        { connection_id: 'disconnected-calendar', provider: 'google_calendar', display_label: 'Old calendar', authorized_workspace_id: 'solarcell', state: 'DISCONNECTED', revision: 2, created_at_ms: 1, updated_at_ms: 2 },
      ] });
      return Response.json({ mappings: [{ workspace_id: 'solarcell', provider: 'google_calendar', mapping_kind: 'calendar_target',
        provider_resource_id: 'old-resource', display_label: 'Old target', connection_id: 'disconnected-calendar', enabled: true,
        connection_state: 'DISCONNECTED', provider_operation_status: 'NONE', provider_operation_id: null,
        provider_operation_claimed_at_ms: null, version: 3, updated_at_ms: 2 }], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', token: async () => 'token' })); await waitForUi(); });
      assert.match(container.textContent ?? '', /Mapped connection state: DISCONNECTED/);
      const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
      assert.equal(checkbox.checked, true);
      await act(async () => { checkbox.click(); await waitForUi(); });
      await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Save calendar target')!.click(); await waitForUi(); });
      assert.ok(mappingWrite);
      assert.deepEqual(await mappingWrite!.json(), { provider_resource_id: 'old-resource', display_label: 'Old target', connection_id: 'disconnected-calendar', enabled: false });
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mounted recovery confirms and submits the exact observed operation generation; stale claim conflict stays visible', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch;
    const connection = (operationId: string, claimedAt: number) => ({
      connection_id: 'gmail-stranded', provider: 'gmail', display_label: 'Mail', authorized_workspace_id: 'solarcell',
      state: 'ACTIVE', revision: 4, created_at_ms: 1, updated_at_ms: 2,
      provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN', provider_operation_id: operationId,
      provider_operation_claimed_at_ms: claimedAt,
    });
    let recoveryRequest: Request | undefined; let listCount = 0;
    dom.window.confirm = () => true;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/recover')) {
        recoveryRequest = request;
        return Response.json({ code: 'OAUTH_RECOVERY_CONFLICT' }, { status: 409 });
      }
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: [
        ++listCount === 1 ? connection('operation-A', 120) : connection('operation-B', 240),
      ] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'admin', token: async () => 'synthetic-token' })); await waitForUi(); });
      const recover = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk and require fresh authorization'))!;
      await act(async () => { recover.click(); await waitForUi(); });
      assert.ok(recoveryRequest, 'confirmed recovery should call the scoped endpoint');
      assert.equal(recoveryRequest!.method, 'POST');
      assert.equal(new URL(recoveryRequest!.url).pathname, '/api/v1/workspaces/solarcell/integrations/connections/gmail-stranded/recover');
      assert.deepEqual(await recoveryRequest!.json(), { provider_may_still_be_processing: true, operation_id: 'operation-A', claimed_at_ms: 120 });
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /operation changed since this page loaded.*Refresh the connection list.*before retrying recovery/);
      await act(async () => { (container.querySelector('button') as HTMLButtonElement).click(); await waitForUi(); });
      assert.doesNotMatch(container.querySelector('[role="status"]')?.textContent ?? '', /Recovery acknowledged/);
      const refreshedRecover = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk and require fresh authorization'))!;
      await act(async () => { refreshedRecover.click(); await waitForUi(); });
      assert.deepEqual(await recoveryRequest!.json(), { provider_may_still_be_processing: true, operation_id: 'operation-B', claimed_at_ms: 240 },
        'after refresh, UI acknowledges only the newly observed claim generation');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mounted recovery does not submit a confirmation from a stale workspace scope and shows denied response', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch;
    const tokenPending = deferred<string>(); let tokenCalls = 0; let recoveryCalls = 0;
    const operation = { connection_id: 'gmail-stranded', provider: 'gmail', display_label: 'Mail', authorized_workspace_id: 'solarcell',
      state: 'ACTIVE', revision: 4, created_at_ms: 1, updated_at_ms: 2,
      provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN', provider_operation_id: 'operation-A', provider_operation_claimed_at_ms: 120 };
    dom.window.confirm = () => true;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/recover')) { recoveryCalls++; return Response.json({ detail: 'Current authority denied recovery.' }, { status: 403 }); }
      if (url.pathname.endsWith('/connections')) return Response.json({ connections: url.pathname.includes('/solarcell/') ? [operation] : [] });
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    const token = () => (++tokenCalls === 1 ? Promise.resolve('load-token') : tokenPending.promise);
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'admin', token })); await waitForUi(); });
      await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk'))!.click(); await waitForUi(); });
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'other-workspace', identityId: 'admin', token: async () => 'other-token' })); await waitForUi(); });
      tokenPending.resolve('old-scope-token');
      await act(async () => { await tokenPending.promise; await waitForUi(); });
      assert.equal(recoveryCalls, 0, 'workspace switch before token resolution must suppress recovery');
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'admin', token: async () => 'fresh-token' })); await waitForUi(); });
      await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk'))!.click(); await waitForUi(); });
      assert.equal(recoveryCalls, 1);
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Current authority denied recovery/);
      assert.doesNotMatch(container.querySelector('[role="status"]')?.textContent ?? '', /Recovery acknowledged/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('mounted recovery treats ambiguous POST outcome as possibly committed and blocks stale retry until status reload', async () => {
  await withDom(async (dom, container, root) => {
    const originalFetch = globalThis.fetch;
    const connection = (operationId: string, claimedAt: number) => ({
      connection_id: 'gmail-stranded', provider: 'gmail', display_label: 'Mail', authorized_workspace_id: 'solarcell',
      state: 'REAUTH_REQUIRED', revision: 5, created_at_ms: 1, updated_at_ms: 2,
      provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN', provider_operation_id: operationId,
      provider_operation_claimed_at_ms: claimedAt,
    });
    const reload = deferred<Response>(); let recoveryRequest: Request | undefined; let listCount = 0; let reloadStarted!: () => void;
    const isReloading = new Promise<void>(resolve => { reloadStarted = resolve; });
    dom.window.confirm = () => true;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/recover')) {
        recoveryRequest = request;
        return Response.json({ code: 'OAUTH_RECOVERY_OUTCOME_UNKNOWN' }, { status: 503 });
      }
      if (url.pathname.endsWith('/connections')) {
        listCount++;
        if (listCount === 2) { reloadStarted(); return reload.promise; }
        return Response.json({ connections: [listCount === 1 ? connection('operation-A', 120) : connection('operation-B', 240)] });
      }
      return Response.json({ mappings: [], provider_status: 'NOT_VERIFIED' });
    };
    try {
      await act(async () => { root.render(createElement(IntegrationsView, { workspaceId: 'solarcell', identityId: 'admin', token: async () => 'synthetic-token' })); await waitForUi(); });
      const recover = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk and require fresh authorization'))!;
      await act(async () => { recover.click(); await isReloading; await waitForUi(); });
      assert.ok(recoveryRequest, 'recovery POST was sent');
      assert.match(container.querySelector('[role="status"]')?.textContent ?? '', /may have committed.*Do not retry from stale data.*reloading the current connection status/i);
      const blockedButton = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk and require fresh authorization')) as HTMLButtonElement | undefined;
      assert.ok(!blockedButton || blockedButton.disabled, 'old operation cannot be retried while fresh status is pending');
      await act(async () => { reload.resolve(Response.json({ connections: [connection('operation-B', 240)] })); await waitForUi(); });
      assert.match(container.querySelector('[role="status"]')?.textContent ?? '', /status was reloaded after an uncertain recovery result/i);
      const refreshedButton = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Acknowledge risk and require fresh authorization')) as HTMLButtonElement;
      assert.equal(refreshedButton.disabled, false, 'a retry may be considered only after fresh status has been loaded');
      await act(async () => { refreshedButton.click(); await waitForUi(); });
      assert.deepEqual(await recoveryRequest!.json(), { provider_may_still_be_processing: true, operation_id: 'operation-B', claimed_at_ms: 240 },
        'subsequent acknowledgement uses only the newly observed generation');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('callback scrubs authorization parameters when browser storage is unavailable', async () => {
  await withDom(async (dom, container, root) => {
    dom.window.history.pushState(null, '', '/oauth/gmail?code=secret-code&state=secret-state');
    const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('storage unavailable'); } });
    try {
      await act(async () => { root.render(createElement(SessionContext.Provider, { value: { loading: false, profile: { memberships: [] } } as never }, createElement(IntegrationsOAuthCallback))); await waitForUi(); });
      assert.equal(dom.window.location.search, '');
      assert.match(container.textContent ?? '', /initiating workspace/);
    } finally { if (original) Object.defineProperty(globalThis, 'sessionStorage', original); }
  });
});
