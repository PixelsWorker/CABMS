import React, { useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { buildApiUrl } from '../services/g01Client.ts';

const workspaceKey = 'cabms-myob-oauth-workspace';
const path = (workspace: string) => `/api/v1/workspaces/${encodeURIComponent(workspace)}`;

type TokenSource = () => Promise<string>;
type Operation = {
  status: 'CLAIMED' | 'CONFIRMED' | 'REJECTED' | 'UNCERTAIN';
  customer_version: number;
  provider_uid: string | null;
  error_code: string | null;
};

const failureMessages: Record<string, string> = {
  AUTHENTICATION_REQUIRED: 'Sign in to CABMS first.',
  AUTHORIZATION_REQUIRED: 'An authorised workspace administrator must reconnect MYOB.',
  DISCONNECTED: 'Connect Shared Sandbox 04 in Workspace Settings.',
  REFRESH_IN_PROGRESS: 'MYOB is refreshing its connection. Try again shortly.',
  RATE_LIMITED: 'MYOB is rate limiting requests. Wait before trying again.',
  INVALID_REQUEST: 'Check the saved customer details and use a clearly marked synthetic sandbox customer.',
  WRITE_DISABLED: 'Sandbox writes are awaiting owner approval.',
  CONFLICT: 'The saved record changed, another operation is unresolved, or the customer is already linked. Refresh and check the operation.',
  PROVIDER_UNAVAILABLE: 'MYOB could not confirm availability.',
  RECONCILIATION_REQUIRED: 'Check the prior result with MYOB. There will be no automatic resend.',
};

async function request<T>(url: string, token: TokenSource, payload?: object) {
  const headers = new Headers({ Authorization: `Bearer ${await token()}` });
  if (payload) headers.set('Content-Type', 'application/json');
  const response = await fetch(buildApiUrl(url), {
    method: payload ? 'POST' : 'GET', headers, cache: 'no-store',
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(failureMessages[data?.code] ?? 'MYOB request could not be completed.');
  return data as T;
}

export function MyobSandboxSettings({ workspace, token }: { workspace: string; token: TokenSource }) {
  const [status, setStatus] = useState<{ configured: boolean; connection_status: string; writes_enabled: boolean }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const url = path(workspace) + '/myob';
  useEffect(() => {
    let active = true;
    request<NonNullable<typeof status>>(url + '/status', token)
      .then(value => { if (active) setStatus(value); }, () => { if (active) setError('MYOB settings are unavailable.'); });
    return () => { active = false; };
  }, [url, token]);
  async function authorize() {
    setBusy(true);
    setError('');
    try {
      const { authorization_url } = await request<{ authorization_url: string }>(url + '/authorize', token, {});
      const target = new URL(authorization_url);
      if (target.origin !== 'https://secure.myob.com' || target.pathname !== '/oauth2/account/authorize' ||
          target.username || target.password) throw new Error('MYOB approval link was invalid.');
      sessionStorage.setItem(workspaceKey, workspace);
      window.location.assign(target);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'MYOB connection could not start.');
      setBusy(false);
    }
  }
  return <section className="cabms-card-subtle p-3 space-y-2 text-xs" aria-label="MYOB Shared Sandbox 04 connection">
    <h4 className="font-semibold">MYOB Shared Sandbox 04</h4>
    <p>{status ? (status.connection_status === 'CONNECTED_SANDBOX' ? 'Connected to MYOB Shared Sandbox 04' :
      status.connection_status === 'REAUTH_REQUIRED' ? 'Authorisation required' :
      status.connection_status === 'EXPIRED' ? 'Access expired. The server refreshes it on demand.' :
      'Disconnected') : 'Checking connection'}</p>
    {status && !status.configured && <p>Sandbox identity and callback configuration are required.</p>}
    {status && !status.writes_enabled && <p>Sandbox writes are disabled.</p>}
    {status?.configured && <button type="button" className="underline" disabled={busy} onClick={() => void authorize()}>
      {status.connection_status === 'CONNECTED_SANDBOX' || status.connection_status === 'REAUTH_REQUIRED'
        ? 'Reconnect MYOB' : 'Connect MYOB'}
    </button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function MyobOAuthCallback() {
  const session = useG01Session();
  const pending = useRef<{ callbackUrl: string; workspace: string | null } | null>(null);
  const started = useRef(false);
  const [message, setMessage] = useState('Verifying MYOB authorisation');
  useEffect(() => {
    if (!pending.current && !started.current) {
      pending.current = { callbackUrl: window.location.href, workspace: sessionStorage.getItem(workspaceKey) };
      // Keep the one-time URL only in memory. Remove it before making any additional request.
      sessionStorage.removeItem(workspaceKey);
      window.history.replaceState(null, '', window.location.pathname);
    }
    if (started.current || session?.loading) return;
    const captured = pending.current;
    pending.current = null;
    started.current = true;
    if (!captured?.workspace || !session?.profile || !session.profile.memberships.some(
      item => item.workspace_id === captured.workspace && (item.role === 'owner_admin' || item.role === 'super_admin'),
    )) {
      setMessage('Open Workspace Settings in the same signed-in tab and restart the connection.');
      return;
    }
    void request(path(captured.workspace) + '/myob/callback', session.token, { callback_url: captured.callbackUrl })
      .then(() => setMessage('Shared Sandbox 04 connected.'), () => setMessage('MYOB could not verify this authorisation. Start again from Workspace Settings.'));
  }, [session]);
  return <main className="cabms-card p-6 space-y-3">
    <h1 className="font-semibold">MYOB Sandbox connection</h1>
    <p role="status">{message}</p>
    <a href="/" className="underline">Return to CABMS</a>
  </main>;
}

export function MyobCustomerSync({ workspace, customer, token, onStatus }: {
  workspace: string; customer: { id: string; name: string; version: number }; token: TokenSource;
  onStatus: () => void;
}) {
  const [operation, setOperation] = useState<Operation | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [kind, setKind] = useState<'company' | 'individual'>('company');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const base = path(workspace) + `/customers/${encodeURIComponent(customer.id)}/myob`;
  useEffect(() => {
    let active = true;
    request<{ operation: Operation | null; enabled: boolean }>(base + '/status', token)
      .then(result => { if (active) { setOperation(result.operation); setEnabled(result.enabled); } },
        () => { if (active) setError('Shared Sandbox 04 status is unavailable.'); });
    return () => { active = false; };
  }, [base, token]);
  async function submit(reconcile: boolean) {
    setError('');
    setBusy(true);
    try {
      const response = await request<{ operation: Operation }>(base + (reconcile ? '/reconcile' : '/sync'), token,
        reconcile ? {} : { expected_version: customer.version, identity: kind === 'company' ? { kind, name: customer.name } :
          { kind, first_name: first, last_name: last } });
      setOperation(response.operation);
      onStatus();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'MYOB operation could not be completed.');
    } finally { setBusy(false); }
  }
  if (!enabled && !operation) return null;
  const pending = operation?.status === 'UNCERTAIN' || operation?.status === 'CLAIMED';
  const savedVersionAttempted = operation?.customer_version === customer.version;
  return <section className="cabms-card-subtle p-3 space-y-2 text-xs" aria-label="MYOB customer sync">
    <h4 className="font-semibold">Shared Sandbox 04 customer sync</h4>
    <p>Save local changes first. Use a CABMS QA customer name and a synthetic .test email address.</p>
    {operation && <p role="status">{operation.status}{operation.provider_uid && ` · ${operation.provider_uid}`}</p>}
    {operation?.error_code && <p>{failureMessages[operation.error_code] ?? 'MYOB rejected the recorded operation.'}</p>}
    {pending && <button type="button" className="underline" disabled={busy} onClick={() => void submit(true)}>Check prior operation</button>}
    {enabled && !pending && !savedVersionAttempted && <>
      <label>Customer kind <select value={kind} onChange={event => setKind(event.target.value === 'individual' ? 'individual' : 'company')}>
        <option value="company">Company</option><option value="individual">Individual</option>
      </select></label>
      {kind === 'individual' && <div>
        <label>First name <input value={first} maxLength={20} onChange={event => setFirst(event.target.value)} /></label>
        <label>Last name <input value={last} maxLength={30} onChange={event => setLast(event.target.value)} /></label>
      </div>}
      <button type="button" className="underline" disabled={busy || (kind === 'individual' && (!first.trim() || !last.trim()))} onClick={() => void submit(false)}>Sync saved customer to MYOB</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
