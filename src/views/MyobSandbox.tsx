import React, { useEffect, useRef, useState } from 'react';
import { useCabms } from '../context/CabmsContext.tsx';
import { useG01Session } from '../context/G01Session.tsx';
import { buildApiUrl } from '../services/g01Client.ts';
import type { BrandId } from '../types/cabms.ts';

const workspaceKey = 'cabms-myob-oauth-workspace';
const oauthStateKey = 'cabms-myob-oauth-state';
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
  AUTHORIZATION_REQUIRED: 'Your account does not have permission to manage this MYOB connection.',
  COMPANY_NOT_AUTHORIZED: 'The selected company is not authorized for this MYOB environment.',
  COMPANY_IDENTITY_MISMATCH: 'The selected company does not match the verified production company.',
  COMPANY_NAME_MISMATCH: 'The selected company does not match the verified production company.',
  INVALID_OAUTH_STATE: 'This authorization session is invalid or expired. Start a fresh authorization.',
  OAUTH_SESSION_ALREADY_CLAIMED: 'This authorization session was already used. Start a fresh authorization.',
  OAUTH_ACTOR_MISMATCH: 'Only the Super Admin who started production authorization can complete it.',
  WORKSPACE_NOT_GRANTED: 'This workspace is not approved for production MYOB access.',
  ACCESS_DENIED: 'Your current role does not permit this MYOB authorization.',
  FORBIDDEN_PRODUCTION_SCOPE: 'Production MYOB access is read-only and does not request sales permissions.',
  MISSING_PRODUCTION_SCOPE: 'MYOB did not grant the required read-only company and customer permissions.',
  DISCONNECTED: 'MYOB is not connected. Check the saved connection status before reconnecting.',
  REFRESH_IN_PROGRESS: 'MYOB is refreshing its connection. Try again shortly.',
  RATE_LIMITED: 'MYOB is rate limiting requests. Wait before trying again.',
  INVALID_REQUEST: 'Check the saved customer details and try again.',
  WRITE_DISABLED: 'Writing to MYOB is disabled for this connection.',
  CONFLICT: 'The saved record changed, another operation is unresolved, or the customer is already linked. Refresh and check the operation.',
  PROVIDER_UNAVAILABLE: 'MYOB availability could not be confirmed.',
  CUSTOMER_LINK_NOT_FOUND: 'No verified MYOB customer link is available for this CABMS customer.',
  PROVIDER_READ_FAILED: 'MYOB read access could not be verified.',
  PRODUCTION_MYOB_NOT_CONFIGURED: 'Production MYOB connection settings are unavailable.',
  REAUTH_REQUIRED: 'The MYOB connection requires administrator authorization.',
  RECONCILIATION_REQUIRED: 'Check the prior result with MYOB. There will be no automatic resend.',
};

class MyobRequestError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(failureMessages[code] ?? 'MYOB request could not be completed.');
    this.name = 'MyobRequestError';
  }
}

async function request<T>(url: string, token: TokenSource, payload?: object) {
  const headers = new Headers({ Authorization: `Bearer ${await token()}` });
  if (payload) headers.set('Content-Type', 'application/json');
  const response = await fetch(buildApiUrl(url), {
    method: payload ? 'POST' : 'GET', headers, cache: 'no-store',
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const data = await response.json().catch(() => null) as { code?: unknown } | null;
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : 'MYOB_REQUEST_FAILED';
    throw new MyobRequestError(code, response.status);
  }
  return data as T;
}

export function MyobSandboxSettings({ workspace, token, canReconnect, canAuthorizeProduction }: {
  workspace: string; token: TokenSource; canReconnect: boolean; canAuthorizeProduction?: boolean;
}) {
  const session = useG01Session();
  const isSuperAdmin = canAuthorizeProduction !== false && Boolean(session?.profile?.memberships.some(
    membership => membership.workspace_id === workspace && membership.role === 'super_admin',
  ));
  const [status, setStatus] = useState<{
    mode?: 'sandbox' | 'production';
    configured: boolean;
    connection_status: string;
    writes_enabled: boolean;
    company_name?: string | null;
    workspace_granted?: boolean;
    company_discovery_available?: boolean;
  }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const requestSeqRef = React.useRef(0);
  const url = path(workspace) + '/myob';
  const refreshStatus = async () => {
    const seq = ++requestSeqRef.current;
    setStatusLoading(true);
    setError('');
    try {
      const next = await request<NonNullable<typeof status>>(url + '/status', token);
      if (seq === requestSeqRef.current) setStatus(next);
    } catch (reason) {
      if (seq === requestSeqRef.current) {
        setError(safeMyobError(reason, 'Unable to verify connection.'));
      }
    } finally {
      if (seq === requestSeqRef.current) setStatusLoading(false);
    }
  };
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    setStatus(undefined);
    setError('');
    setStatusLoading(true);
    request<NonNullable<typeof status>>(url + '/status', token)
      .then(
        value => { if (seq === requestSeqRef.current) { setStatus(value); setStatusLoading(false); } },
        () => { if (seq === requestSeqRef.current) { setError('Unable to verify connection'); setStatusLoading(false); } },
      );
    return () => { requestSeqRef.current += 1; };
  }, [url, token]);
  async function authorize() {
    setBusy(true);
    setError('');
    try {
      const { authorization_url } = await request<{ authorization_url: string }>(url + '/authorize', token, {});
      const target = new URL(authorization_url);
      if (target.origin !== 'https://secure.myob.com' || target.pathname !== '/oauth2/account/authorize' ||
          target.username || target.password) throw new Error('MYOB approval link was invalid.');
      const state = target.searchParams.get('state');
      if (!state) throw new Error('MYOB approval link did not contain a secure state.');
      sessionStorage.setItem(oauthStateKey, state);
      sessionStorage.setItem(workspaceKey, workspace);
      window.location.assign(target);
    } catch (reason) {
      setError(safeMyobError(reason, 'MYOB connection could not start.'));
      setBusy(false);
    }
  }
  const isProduction = status?.mode === 'production';
  const isSandbox = status?.mode === 'sandbox';
  const canManageConnection = isProduction ? isSuperAdmin : isSandbox && canReconnect;
  const statusLabel = statusLoading
    ? (status ? 'Refreshing status…' : 'Checking connection…')
    : error
      ? 'Unable to verify connection'
      : status?.connection_status === 'CONNECTED_SANDBOX'
        ? 'Connected — Sandbox'
        : status?.connection_status === 'CONNECTED_PRODUCTION'
          ? 'Connected — Production (Read-Only)'
          : status?.connection_status === 'EXPIRED'
            ? 'Authorization saved — renews on next use'
            : status?.connection_status === 'REAUTH_REQUIRED'
              ? 'Reconnect required'
              : status?.connection_status === 'DISCONNECTED'
                ? 'Not connected'
                : status
                  ? 'Unable to verify connection'
                  : 'Checking connection…';
  const companyIdentity = status?.company_name || (status?.configured
    ? (isProduction ? 'Company identity unavailable' : isSandbox ? 'Shared Sandbox 04' : 'Unknown company')
    : isProduction && status?.company_discovery_available ? 'Needs identity verification'
      : error ? 'Unable to verify' : status?.mode ? 'Not configured for this workspace' : 'Unknown until connection status is verified');
  const reconnectRequired = status?.connection_status === 'REAUTH_REQUIRED' || status?.connection_status === 'DISCONNECTED';
  const environmentLabel = isProduction ? 'Production (Read-Only)' : isSandbox ? 'Development Sandbox' : 'Unknown (not verified)';
  const companyCardTitle = isProduction ? 'MYOB Production (Central Connection)' : isSandbox ? 'MYOB Shared Sandbox 04' : 'MYOB connection status';
  return <section className="cabms-card-subtle p-3 space-y-2 text-xs" aria-label={isProduction ? 'MYOB Production connection' : isSandbox ? 'MYOB Shared Sandbox 04 connection' : 'MYOB connection status'}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-semibold">{companyCardTitle}</h4>
      <span className="text-(--cabms-text-secondary)">Workspace: <strong className="text-(--cabms-text-primary)">{workspace}</strong></span>
    </div>
    <p>Environment: <strong>{environmentLabel}</strong> · Company: <strong>{companyIdentity}</strong></p>
    {isProduction && (
      <p>Central workspace access: <strong>{status?.workspace_granted ? 'Granted (read-only)' : 'Not granted'}</strong></p>
    )}
    <p role="status">{statusLabel}</p>
    {status?.connection_status === 'EXPIRED' && <p>Saved authorization renews automatically on next use; existing connection remains active until replaced.</p>}
    {(isProduction || isSandbox) && status && !status.configured && <p>{isProduction ? 'Production company identity and callback configuration are required.' : 'Sandbox identity and callback configuration are required.'}</p>}
    {(isProduction || isSandbox) && status && !status.writes_enabled && <p>{isProduction ? 'Production writes are disabled (read-only mode).' : 'Sandbox writes are disabled.'}</p>}
    {status?.mode && !canManageConnection && <p>{isProduction
      ? 'Only a Super Admin can authorize or reconnect the central production MYOB connection.'
      : "Only this workspace's Owner Admin or a Super Admin can connect or reconnect the shared MYOB account."}</p>}
    <div className="space-y-2 pt-1">
      {canManageConnection && (isSandbox && status?.configured || isProduction && (status?.configured || status?.company_discovery_available)) && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-(--cabms-text-secondary)">Manage Connection:</span>
          <button
            type="button"
            className={reconnectRequired
              ? 'px-3 py-1.5 rounded bg-purple-600 text-white font-semibold hover:bg-purple-700 disabled:opacity-50'
              : 'px-3 py-1.5 rounded border cabms-border cabms-surface-subtle font-medium hover:opacity-90 disabled:opacity-50'}
            disabled={busy}
            onClick={() => void authorize()}
          >
            {status.company_discovery_available ? 'Verify Production Company' : status.connection_status === 'DISCONNECTED' ? 'Connect MYOB for this workspace' : 'Reconnect Account'}
          </button>
          <button
            type="button"
            className="px-3 py-1.5 rounded border cabms-border cabms-surface-subtle font-medium hover:opacity-90 disabled:opacity-50"
            disabled={busy}
            onClick={() => void authorize()}
          >
            Change MYOB Account
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Refresh MYOB status" className="px-3 py-1.5 rounded border cabms-border cabms-surface-subtle font-medium hover:opacity-90 disabled:opacity-50" disabled={statusLoading} onClick={() => void refreshStatus()}>
          {statusLoading ? 'Refreshing status…' : 'Refresh Status'}
        </button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    {isProduction && status?.configured && status.workspace_granted && ['CONNECTED_PRODUCTION', 'EXPIRED'].includes(status.connection_status) &&
      <ProductionAccountingPolicySettings workspace={workspace} token={token} canEdit={canReconnect} />}
  </section>;
}

type PolicyOption = {uid: string; name?: string; display_id?: string; code?: string; description?: string};
type PolicyRecord = {
  workspace_id: string; company_guid: string; legal_issuer_id: string; legal_issuer_version: number; issuer_abn: string;
  timezone: string; due_days: number; sales_account_uid: string; gst_tax_code_uid: string;
  gst_free_tax_code_uid: string | null; version: number; enabled: number;
};

function ProductionAccountingPolicySettings({workspace, token, canEdit}: {workspace: string; token: TokenSource; canEdit: boolean}) {
  const [issuers, setIssuers] = useState<Array<{id: string; legal_issuer_name: string; abn: string}>>([]);
  const [accounts, setAccounts] = useState<PolicyOption[]>([]);
  const [taxCodes, setTaxCodes] = useState<PolicyOption[]>([]);
  const [policy, setPolicy] = useState<PolicyRecord | null>(null);
  const [draft, setDraft] = useState({legal_issuer_id: '', sales_account_uid: '', gst_tax_code_uid: '', gst_free_tax_code_uid: '', timezone: 'Australia/Brisbane', due_days: 14, enabled: false});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const bearer = `Bearer ${await token()}`;
        const base = path(workspace);
        const [policyResponse, accountResponse, taxResponse] = await Promise.all([
          fetch(buildApiUrl(base + '/myob/accounting-policy'), {headers: {Authorization: bearer}, cache: 'no-store'}),
          fetch(buildApiUrl(base + '/myob/catalog/accounts'), {headers: {Authorization: bearer}, cache: 'no-store'}),
          fetch(buildApiUrl(base + '/myob/catalog/tax-codes'), {headers: {Authorization: bearer}, cache: 'no-store'}),
        ]);
        if (!policyResponse.ok || !accountResponse.ok || !taxResponse.ok) throw new Error('Accounting settings and MYOB catalogs could not be loaded.');
        const [policyData, accountData, taxData] = await Promise.all([policyResponse.json(), accountResponse.json(), taxResponse.json()]) as [
          {policy: PolicyRecord | null; legal_issuers: Array<{id: string; legal_issuer_name: string; abn: string}>},
          {items: PolicyOption[]}, {items: PolicyOption[]}
        ];
        if (!current) return;
        setPolicy(policyData.policy);
        setIssuers(policyData.legal_issuers);
        setAccounts(accountData.items);
        setTaxCodes(taxData.items);
        if (policyData.policy) setDraft({
          legal_issuer_id: policyData.policy.legal_issuer_id,
          sales_account_uid: policyData.policy.sales_account_uid,
          gst_tax_code_uid: policyData.policy.gst_tax_code_uid,
          gst_free_tax_code_uid: policyData.policy.gst_free_tax_code_uid ?? '',
          timezone: policyData.policy.timezone, due_days: policyData.policy.due_days, enabled: policyData.policy.enabled === 1,
        });
        else if (policyData.legal_issuers[0]) setDraft(value => ({...value, legal_issuer_id: policyData.legal_issuers[0].id}));
      } catch (reason) { if (current) setMessage(reason instanceof Error ? reason.message : 'Accounting settings could not be loaded.'); }
    })();
    return () => { current = false; };
  }, [workspace, token]);
  const save = async () => {
    if (!canEdit) return;
    setBusy(true); setMessage('');
    try {
      const response = await fetch(buildApiUrl(path(workspace) + '/myob/accounting-policy'), {
        method: 'PUT', headers: {Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({...draft, gst_free_tax_code_uid: draft.gst_free_tax_code_uid || null, expected_version: policy?.version ?? null}),
      });
      const data = await response.json() as {policy?: PolicyRecord; code?: string};
      if (!response.ok || !data.policy) throw new Error(data.code === 'ACCOUNTING_POLICY_CONFLICT' ? 'Settings changed. Reload and review before saving.' : 'Accounting settings were not saved.');
      setPolicy(data.policy); setMessage('Workspace accounting settings saved. Invoice policy validation remains active.');
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : 'Accounting settings were not saved.'); }
    finally { setBusy(false); }
  };
  return <div className="mt-3 border-t cabms-border pt-3 space-y-2" aria-label="Production accounting policy settings">
    <h5 className="font-semibold">Workspace accounting settings</h5>
    <p>Choose this workspace’s legal issuer and MYOB account/tax mappings. Saving changes CABMS policy only; it does not write to MYOB.</p>
    <label className="block">Legal issuer<select className="ml-2 cabms-input" value={draft.legal_issuer_id} onChange={event => setDraft({...draft, legal_issuer_id: event.target.value})}>
      {issuers.map(item => <option key={item.id} value={item.id}>{item.legal_issuer_name} · ABN {item.abn}</option>)}</select></label>
    <label className="block">Sales account<select className="ml-2 cabms-input" value={draft.sales_account_uid} onChange={event => setDraft({...draft, sales_account_uid: event.target.value})}>
      <option value="">Select an account</option>{accounts.map(item => <option key={item.uid} value={item.uid}>{item.display_id} · {item.name}</option>)}</select></label>
    <label className="block">GST tax code<select className="ml-2 cabms-input" value={draft.gst_tax_code_uid} onChange={event => setDraft({...draft, gst_tax_code_uid: event.target.value})}>
      <option value="">Select a tax code</option>{taxCodes.map(item => <option key={item.uid} value={item.uid}>{item.code} · {item.description}</option>)}</select></label>
    <label className="block">GST free tax code<select className="ml-2 cabms-input" value={draft.gst_free_tax_code_uid} onChange={event => setDraft({...draft, gst_free_tax_code_uid: event.target.value})}>
      <option value="">Not configured</option>{taxCodes.map(item => <option key={item.uid} value={item.uid}>{item.code} · {item.description}</option>)}</select></label>
    <div className="flex flex-wrap gap-3"><label>Timezone<input className="ml-2 cabms-input" value={draft.timezone} onChange={event => setDraft({...draft, timezone: event.target.value})} /></label>
      <label>Due days<input type="number" min={0} max={90} className="ml-2 cabms-input w-20" value={draft.due_days} onChange={event => setDraft({...draft, due_days: Number(event.target.value)})} /></label>
      <label><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({...draft, enabled: event.target.checked})} /> Enable invoice policy</label></div>
    <button type="button" disabled={!canEdit || busy || !issuers.length || !accounts.length || !taxCodes.length} onClick={() => void save()} className="px-3 py-1.5 rounded border cabms-border cabms-surface-subtle font-semibold disabled:opacity-50">
      {busy ? 'Saving…' : 'Save workspace accounting settings'}
    </button>
    {message && <p role="status">{message}</p>}
  </div>;
}

type MyobConnectionSnapshot = {
  mode?: 'sandbox' | 'production';
  configured: boolean;
  connection_status: string;
  writes_enabled: boolean;
  company_name?: string | null;
  workspace_granted?: boolean;
  company_discovery_available?: boolean;
};

type CallbackPhase = 'loading' | 'connected' | 'discovered' | 'wrong_company' | 'cancelled' | 'expired' | 'permission_denied' | 'provider_unavailable';

type CallbackViewState = {
  phase: CallbackPhase;
  workspace: string | null;
  status?: MyobConnectionSnapshot;
  discoveredCompany?: { guid: string; name: string };
  companyConfirmationReceipt?: string;
  identityConfirmed?: boolean;
};

type PendingOAuthCallback = {
  callbackUrl: string;
  workspace: string | null;
  providerError: boolean;
  hasCodeAndState: boolean;
};

function callbackFailurePhase(error: unknown): Exclude<CallbackPhase, 'loading' | 'connected' | 'cancelled'> {
  if (!(error instanceof MyobRequestError)) return 'provider_unavailable';
  if (error.code === 'COMPANY_NOT_AUTHORIZED' || error.code === 'COMPANY_IDENTITY_MISMATCH' || error.code === 'COMPANY_NAME_MISMATCH') {
    return 'wrong_company';
  }
  if (error.code === 'ACCESS_DENIED' || error.code === 'WORKSPACE_NOT_GRANTED' || error.code === 'OAUTH_ACTOR_MISMATCH' ||
      error.code === 'AUTHORIZATION_REQUIRED' || error.code === 'FORBIDDEN_PRODUCTION_SCOPE' || error.code === 'MISSING_PRODUCTION_SCOPE') {
    return 'permission_denied';
  }
  if (error.status === 401 || error.code === 'INVALID_OAUTH_STATE' || error.code === 'OAUTH_SESSION_ALREADY_CLAIMED' ||
      error.code === 'INVALID_CALLBACK_URL') return 'expired';
  return 'provider_unavailable';
}

function isConnectedStatus(status?: MyobConnectionSnapshot) {
  return status?.connection_status === 'CONNECTED_SANDBOX' || status?.connection_status === 'CONNECTED_PRODUCTION';
}

function existingConnectionText(status?: MyobConnectionSnapshot) {
  if (!status) return 'Could not verify';
  if (status.connection_status === 'DISCONNECTED') return 'No previous connection';
  if (isConnectedStatus(status)) return 'Active and preserved';
  if (status.connection_status === 'EXPIRED') return 'Saved; renewal is attempted on the next read';
  if (status.connection_status === 'REAUTH_REQUIRED') return 'Saved; fresh authorization is required';
  return 'Present; status requires review';
}

function safeMyobError(error: unknown, fallback: string) {
  return error instanceof MyobRequestError ? error.message : fallback;
}

export function MyobOAuthCallback() {
  const session = useG01Session();
  const { setActiveBrandId, setActiveTab } = useCabms();
  const pending = useRef<PendingOAuthCallback | null>(null);
  const started = useRef(false);
  const [view, setView] = useState<CallbackViewState>({ phase: 'loading', workspace: null });
  const [retryBusy, setRetryBusy] = useState(false);
  const [confirmationBusy, setConfirmationBusy] = useState(false);
  const [confirmationError, setConfirmationError] = useState('');

  useEffect(() => {
    if (!pending.current && !started.current) {
      const callback = new URL(window.location.href);
      pending.current = {
        callbackUrl: callback.toString(),
        workspace: sessionStorage.getItem(workspaceKey),
        providerError: callback.searchParams.has('error'),
        hasCodeAndState: Boolean(callback.searchParams.get('code') && callback.searchParams.get('state') &&
          callback.searchParams.get('state') === sessionStorage.getItem(oauthStateKey)),
      };
      // Keep the one-time URL in memory only; scrub its query before any further UI or request.
      sessionStorage.removeItem(workspaceKey);
      sessionStorage.removeItem(oauthStateKey);
      window.history.replaceState(null, '', window.location.pathname);
    }
    if (started.current || session?.loading) return;
    const captured = pending.current;
    pending.current = null;
    started.current = true;

    const membership = captured?.workspace && session?.profile
      ? session.profile.memberships.find(item => item.workspace_id === captured.workspace)
      : undefined;
    if (!captured?.workspace || !session?.profile || !membership || !['owner_admin', 'super_admin'].includes(membership.role)) {
      setView({ phase: 'expired', workspace: captured?.workspace ?? null });
      return;
    }

    void (async () => {
      let before: MyobConnectionSnapshot | undefined;
      try {
        before = await request<MyobConnectionSnapshot>(path(captured.workspace!) + '/myob/status', session.token);
        setView({ phase: 'loading', workspace: captured.workspace, status: before });
        if (captured.providerError) {
          setView({ phase: 'cancelled', workspace: captured.workspace, status: before });
          return;
        }
        if (!captured.hasCodeAndState) {
          setView({ phase: 'expired', workspace: captured.workspace, status: before });
          return;
        }
        if (!before.mode) {
          setView({ phase: 'provider_unavailable', workspace: captured.workspace, status: before });
          return;
        }
        if (before.mode === 'production' && membership.role !== 'super_admin') {
          setView({ phase: 'permission_denied', workspace: captured.workspace, status: before });
          return;
        }
        const discoveryFlow = before.mode === 'production' && before.company_discovery_available === true && membership.role === 'super_admin';
        if (!discoveryFlow && (!before.configured || before.mode === 'production' && before.workspace_granted !== true)) {
          setView({ phase: 'provider_unavailable', workspace: captured.workspace, status: before });
          return;
        }

        const callbackResult = await request<{ discovery_status?: string; company_guid?: string; company_name?: string; confirmation_receipt?: string }>(
          path(captured.workspace!) + '/myob/callback', session.token, { callback_url: captured.callbackUrl });
        if (callbackResult.discovery_status === 'VERIFIED' && callbackResult.company_guid && callbackResult.company_name && callbackResult.confirmation_receipt) {
          setView({ phase: 'discovered', workspace: captured.workspace, status: before,
            discoveredCompany: { guid: callbackResult.company_guid, name: callbackResult.company_name },
            companyConfirmationReceipt: callbackResult.confirmation_receipt, identityConfirmed: false });
          return;
        }
        const after = await request<MyobConnectionSnapshot>(path(captured.workspace!) + '/myob/status', session.token);
        const expectedStatus = after.mode === 'production' ? 'CONNECTED_PRODUCTION' : 'CONNECTED_SANDBOX';
        setView({
          phase: after.mode === before.mode && after.connection_status === expectedStatus ? 'connected' : 'provider_unavailable',
          workspace: captured.workspace,
          status: after,
        });
      } catch (error) {
        let current = before;
        try {
          current = await request<MyobConnectionSnapshot>(path(captured.workspace!) + '/myob/status', session.token);
        } catch { /* Keep the last verified server status for the preservation message. */ }
        setView({ phase: callbackFailurePhase(error), workspace: captured.workspace, status: current });
      }
    })();
  }, [session]);

  const membership = view.workspace && session?.profile
    ? session.profile.memberships.find(item => item.workspace_id === view.workspace)
    : undefined;
  const canOpenSettings = Boolean(membership && ['owner_admin', 'super_admin'].includes(membership.role));
  const canRetry = Boolean(view.status?.configured && membership &&
    (view.status.mode === 'production'
      ? membership.role === 'super_admin' && view.status.workspace_granted === true
      : ['owner_admin', 'super_admin'].includes(membership.role)) &&
    ['cancelled', 'expired', 'provider_unavailable'].includes(view.phase));
  const environment = view.status?.mode === 'production'
    ? 'Production (read-only)'
    : view.status?.mode === 'sandbox' ? 'Development Sandbox' : 'Could not verify';
  const title: Record<CallbackPhase, string> = {
    loading: 'Verifying MYOB authorization',
    connected: 'MYOB connection verified',
    discovered: 'Production company identity verified',
    wrong_company: 'Company not authorized for this environment',
    cancelled: 'Authorization cancelled',
    expired: 'Authorization session expired or already used',
    permission_denied: 'MYOB authorization is not permitted',
    provider_unavailable: 'MYOB connection could not be verified',
  };
  const message: Record<CallbackPhase, string> = {
    loading: 'Checking the selected environment and confirming the saved connection.',
    connected: 'The selected MYOB company and read access were verified for this workspace.',
    discovered: 'The company identity was verified against MYOB. No access or tokens were saved. Review the details and confirm the company before production setup.',
    wrong_company: `The selected company does not match the company authorized for ${environment}. The previous connection status is shown below.`,
    cancelled: 'MYOB authorization was cancelled. No new connection was saved.',
    expired: 'This one-time authorization could not be used again. Start a fresh authorization from Integration Settings.',
    permission_denied: 'Your role, workspace grant, or MYOB permissions do not allow this authorization. Contact a Super Admin if you need access.',
    provider_unavailable: 'MYOB or the connection status service is temporarily unavailable. Do not replay this callback; check the saved status before trying again.',
  };

  async function retryAuthorization() {
    if (!view.workspace || !session || !canRetry) return;
    setRetryBusy(true);
    try {
      const result = await request<{ authorization_url: string }>(path(view.workspace) + '/myob/authorize', session.token, {});
      const target = new URL(result.authorization_url);
      if (target.origin !== 'https://secure.myob.com' || target.pathname !== '/oauth2/account/authorize' || target.username || target.password) {
        throw new Error('Authorization destination could not be verified.');
      }
      const state = target.searchParams.get('state');
      if (!state) throw new Error('Authorization state could not be verified.');
      sessionStorage.setItem(oauthStateKey, state);
      sessionStorage.setItem(workspaceKey, view.workspace);
      window.location.assign(target.href);
    } catch {
      setView(current => ({ ...current, phase: 'provider_unavailable' }));
      setRetryBusy(false);
    }
  }

  function returnTo(tab: 'dashboard' | 'super_admin_setup') {
    if (tab === 'super_admin_setup' && view.workspace) setActiveBrandId(view.workspace as BrandId);
    window.history.replaceState(null, '', '/');
    setActiveTab(tab);
  }

  const connectionIdentity = view.status?.company_name && view.status.connection_status !== 'DISCONNECTED'
    ? view.status.company_name
    : null;

  async function confirmDiscoveredCompany() {
    if (!view.workspace || !view.companyConfirmationReceipt || !session || membership?.role !== 'super_admin' || confirmationBusy) return;
    setConfirmationBusy(true);
    setConfirmationError('');
    try {
      await request(path(view.workspace) + '/myob/authorize', session.token, {
        company_confirmation_receipt: view.companyConfirmationReceipt,
      });
      setView(current => ({ ...current, identityConfirmed: true, companyConfirmationReceipt: undefined }));
      const status = await request<MyobConnectionSnapshot>(path(view.workspace) + '/myob/status', session.token);
      setView(current => ({ ...current, status }));
    } catch (error) {
      setConfirmationError(safeMyobError(error, 'Company identity could not be recorded.'));
    } finally {
      setConfirmationBusy(false);
    }
  }

  return <main className="cabms-app-shell min-h-[60vh] flex items-center justify-center px-4 py-8 sm:px-6">
    <section className="cabms-card w-full max-w-xl space-y-4 p-5 sm:p-7" aria-labelledby="myob-callback-title">
      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wide text-(--cabms-text-secondary)">CABMS · System &amp; Integrations</p>
        <h1 id="myob-callback-title" className="text-xl font-semibold sm:text-2xl">{title[view.phase]}</h1>
        <p role={view.phase === 'loading' || view.phase === 'connected' ? 'status' : 'alert'} aria-live="polite">{message[view.phase]}</p>
      </div>
      <dl className="grid grid-cols-1 gap-3 border-y border-(--cabms-border) py-4 text-sm sm:grid-cols-2">
        <div><dt className="text-(--cabms-text-secondary)">Workspace</dt><dd className="font-medium">{view.workspace ?? 'Not verified'}</dd></div>
        <div><dt className="text-(--cabms-text-secondary)">Environment</dt><dd className="font-medium">{environment}</dd></div>
        <div><dt className="text-(--cabms-text-secondary)">Previous connection</dt><dd className="font-medium">{existingConnectionText(view.status)}</dd></div>
        {(view.discoveredCompany || connectionIdentity) && <div><dt className="text-(--cabms-text-secondary)">Verified company</dt><dd className="font-medium">{view.discoveredCompany?.name ?? connectionIdentity}</dd>{view.discoveredCompany && <dd className="break-all font-mono text-xs">{view.discoveredCompany.guid}</dd>}</div>}
      </dl>
      {view.phase === 'discovered' && <div className="rounded border border-(--cabms-border) p-3 space-y-2">
        <p>Confirming records this verified company identity and the confirming Super Admin in CABMS. It does not save OAuth tokens, create workspace grants, or enable invoice policy.</p>
        <button type="button" className="rounded-md border border-(--cabms-border) px-4 py-2 font-medium hover:opacity-90 disabled:opacity-50" disabled={view.identityConfirmed || confirmationBusy}
          onClick={() => void confirmDiscoveredCompany()}>
          {confirmationBusy ? 'Recording verified identity…' : view.identityConfirmed ? 'Company identity confirmed' : 'Confirm this production company'}
        </button>
        {confirmationError && <p role="alert">{confirmationError}</p>}
      </div>}
      <div className="flex flex-col gap-2 sm:flex-row">
        {canOpenSettings && <button type="button" className="w-full rounded-md bg-(--cabms-brand-primary) px-4 py-3 font-medium text-(--cabms-brand-text) hover:opacity-90" onClick={() => returnTo('super_admin_setup')}>
          Return to Integration Settings
        </button>}
        {canRetry && <button type="button" className="w-full rounded-md border border-(--cabms-border) px-4 py-3 font-medium hover:opacity-90 disabled:opacity-50" disabled={retryBusy} onClick={() => void retryAuthorization()}>
          {retryBusy ? 'Starting safe retry…' : 'Retry Authorization'}
        </button>}
        <button type="button" className="w-full rounded-md border border-(--cabms-border) px-4 py-3 font-medium hover:opacity-90" onClick={() => returnTo('dashboard')}>
          Return to Dashboard
        </button>
      </div>
    </section>
  </main>;
}

export function MyobCustomerSync({ workspace, customer, token, onStatus }: {
  workspace: string; customer: { id: string; name: string; version: number }; token: TokenSource;
  onStatus: () => void;
}) {
  const [operation, setOperation] = useState<Operation | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<'sandbox' | 'production'>();
  const [readAccessVerified, setReadAccessVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [kind, setKind] = useState<'company' | 'individual'>('company');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const base = path(workspace) + `/customers/${encodeURIComponent(customer.id)}/myob`;
  useEffect(() => {
    let active = true;
    request<{ operation?: Operation | null; enabled?: boolean; mode?: 'sandbox' | 'production'; read_access_verified?: boolean }>(base + '/status', token)
      .then(result => { if (active) {
        setOperation(result.operation ?? null); setEnabled(result.enabled === true); setMode(result.mode);
        setReadAccessVerified(result.read_access_verified === true);
      } },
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
      setError(safeMyobError(reason, 'MYOB operation could not be completed.'));
    } finally { setBusy(false); }
  }
  if (!enabled && !operation && mode !== 'production') return null;
  const pending = operation?.status === 'UNCERTAIN' || operation?.status === 'CLAIMED';
  const savedVersionAttempted = operation?.customer_version === customer.version;
  return <section className="cabms-card-subtle p-3 space-y-2 text-xs" aria-label="MYOB customer sync">
    <h4 className="font-semibold">{mode === 'sandbox' ? 'Shared Sandbox 04 customer sync' : mode === 'production' ? 'Production MYOB customer access' : 'MYOB customer sync'}</h4>
    {mode === 'production'
      ? <p>{readAccessVerified ? 'Production customer read access is verified. Writes are disabled.' : 'Production customer access is read-only; writes are disabled.'}</p>
      : mode === 'sandbox'
        ? <p>Save local changes first. Use a CABMS QA customer name and a synthetic .test email address.</p>
        : <p>Customer sync environment is not verified here. Check MYOB connection status before taking action.</p>}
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
