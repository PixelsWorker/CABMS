import React, { useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { completeIntegrationOAuth } from '../services/integrationsClient.ts';
import { integrationOAuthProviderForPath, OAUTH_RETURN_WORKSPACE_KEY } from '../services/oauthCallbackRouting.ts';

type Provider = 'google_calendar' | 'gmail';
type CapturedCallback = { provider: Provider; workspaceId: string | null; state: string | null; code: string | null; denied: boolean };
type ViewState = { phase: 'loading' | 'success' | 'error'; message: string };

/** Same-origin browser relay. Code/state live in component memory only and are immediately removed from the address bar. */
export function IntegrationsOAuthCallback() {
  const session = useG01Session();
  const captured = useRef<CapturedCallback | null>(null);
  const submitted = useRef(false);
  const [view, setView] = useState<ViewState>({ phase: 'loading', message: 'Checking the Google authorization response…' });

  useEffect(() => {
    if (!captured.current) {
      const url = new URL(window.location.href);
      const params = url.searchParams;
      const provider = integrationOAuthProviderForPath(url.pathname);
      // Remove sensitive callback parameters before touching potentially unavailable storage.
      window.history.replaceState(null, '', url.pathname);
      let workspaceId: string | null = null;
      try {
        workspaceId = sessionStorage.getItem('cabms.integration.oauth.workspace');
        sessionStorage.removeItem('cabms.integration.oauth.workspace');
      } catch { workspaceId = null; }
      captured.current = provider ? {
        provider, workspaceId, state: params.get('state'), code: params.get('code'), denied: params.has('error'),
      } : null;
    }
    if (submitted.current || session?.loading) return;
    submitted.current = true;
    const callback = captured.current;
    const membership = callback?.workspaceId && session?.profile
      ? session.profile.memberships.find(item => item.workspace_id === callback.workspaceId)
      : undefined;
    if (!callback || !session?.profile || !callback.workspaceId || membership?.role !== 'super_admin') {
      setView({ phase: 'error', message: 'The signed-in Super Admin does not have current membership in the initiating workspace. Restart from the owning workspace.' });
      return;
    }
    if (callback.denied) {
      setView({ phase: 'error', message: 'Google authorization was cancelled or denied. No connection was completed.' });
      return;
    }
    if (!callback.state || !callback.code) {
      setView({ phase: 'error', message: 'Google returned an incomplete authorization response. Restart the connection flow.' });
      return;
    }
    void (async () => {
      try {
        const bearer = await session.token();
        await completeIntegrationOAuth(callback.workspaceId!, bearer, callback.provider, callback.state!, callback.code!);
        setView({ phase: 'success', message: 'Google authorization response was accepted. Review the connection status in Integration management.' });
      } catch {
        setView({ phase: 'error', message: 'Google authorization could not be completed. The server rejected or could not confirm the one-time callback; check connection status before retrying.' });
      }
    })();
  }, [session]);

  return <main className="mx-auto max-w-xl space-y-3 p-6" data-testid="integration-oauth-callback" aria-labelledby="oauth-callback-heading">
    <h1 id="oauth-callback-heading" className="text-xl font-bold">Google account authorization</h1>
    <p role={view.phase === 'error' ? 'alert' : 'status'}>{view.message}</p>
    <a className="inline-block rounded border px-3 py-2" href="/" onClick={() => {
      const targetWorkspace = captured.current?.workspaceId;
      const latestMembership = targetWorkspace ? session?.profile?.memberships.find(item => item.workspace_id === targetWorkspace) : undefined;
      if (targetWorkspace && latestMembership?.role === 'super_admin') {
        // Write only at the actual return navigation so an intervening Firebase
        // refresh on this page cannot consume the hint before the full reload.
        try { sessionStorage.setItem(OAUTH_RETURN_WORKSPACE_KEY, targetWorkspace); } catch { /* return navigation still works */ }
      }
    }}>Return to CABMS</a>
  </main>;
}
