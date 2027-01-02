import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  acknowledgeIntegrationRecovery, createIntegrationConnection, IntegrationApiError, IntegrationConnection, IntegrationMapping,
  IntegrationProvider, listIntegrationConnections, listIntegrationMappings, MappingKind, saveIntegrationMapping,
  startIntegrationOAuth, validateIntegrationOAuthAuthorizationUrl,
} from '../services/integrationsClient.ts';

type MappingForm = { resourceId: string; label: string; connectionId: string; enabled: boolean; version: number; connectionState?: IntegrationMapping['connection_state'] };
const emptyForm = (): MappingForm => ({ resourceId: '', label: '', connectionId: '', enabled: true, version: 0 });
const providerName = (provider: IntegrationProvider) => ({ google_calendar: 'Google Calendar', gmail: 'Gmail', smtp: 'SMTP' })[provider];
const stateLabel = (state: IntegrationConnection['state']) => ({ ACTIVE: 'Active (stored authorization)', REAUTH_REQUIRED: 'Reauthorization required', DISCONNECTED: 'Disconnected' })[state];
const mappingDetails = (rows: IntegrationMapping[], kind: MappingKind): IntegrationMapping | undefined => rows.find(row => row.mapping_kind === kind);

export function IntegrationsView({ workspaceId, identityId = '', token, isActive = true }: {
  workspaceId: string | null; identityId?: string; token: () => Promise<string>; isActive?: boolean;
}) {
  return <ScopedIntegrationsView key={`${workspaceId ?? ''}:${identityId}`} workspaceId={workspaceId} identityId={identityId} token={token} isActive={isActive} />;
}

function ScopedIntegrationsView({ workspaceId, identityId, token, isActive = true }: {
  workspaceId: string | null; identityId: string; token: () => Promise<string>; isActive?: boolean;
}) {
  const [connections, setConnections] = useState<IntegrationConnection[]>([]);
  const [mappings, setMappings] = useState<IntegrationMapping[]>([]);
  const [provider, setProvider] = useState<IntegrationProvider>('google_calendar');
  const [label, setLabel] = useState('');
  const [forms, setForms] = useState<Record<MappingKind, MappingForm>>({ calendar_target: emptyForm(), sender_identity: emptyForm() });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [mappingUnavailable, setMappingUnavailable] = useState(false);
  const [recoveryRefreshRequired, setRecoveryRefreshRequired] = useState<string | null>(null);
  const recoveryRefreshRequiredRef = useRef<string | null>(null);
  const [dataWorkspaceId, setDataWorkspaceId] = useState<string | null>(null);
  const [dataIdentityId, setDataIdentityId] = useState<string | null>(null);
  const generation = useRef(0);
  const currentWorkspace = useRef(workspaceId);
  const currentIdentity = useRef(identityId);
  const currentActive = useRef(isActive);
  currentWorkspace.current = workspaceId;
  currentIdentity.current = identityId;
  currentActive.current = isActive;

  const load = useCallback(async () => {
    const current = ++generation.current;
    if (!workspaceId || !isActive) { setDataWorkspaceId(null); return; }
    setLoading(true); setError(''); setMappingUnavailable(false); setConnections([]); setMappings([]);
    setForms({ calendar_target: emptyForm(), sender_identity: emptyForm() }); setDataWorkspaceId(null); setDataIdentityId(null); setBusy(false);
    try {
      const authToken = await token();
      if (generation.current !== current || currentWorkspace.current !== workspaceId || currentIdentity.current !== identityId || !currentActive.current) return;
      const [connectionResult, mappingResult] = await Promise.all([
        listIntegrationConnections(workspaceId, authToken), listIntegrationMappings(workspaceId, authToken),
      ]);
      if (generation.current !== current) return;
      setConnections(connectionResult.connections);
      const ownerAuthorityMissing=mappingResult.mapping_status==='UNAVAILABLE_OWNER_AUTHORITY';
      setMappingUnavailable(ownerAuthorityMissing);
      setMappings(ownerAuthorityMissing?[]:mappingResult.mappings);
      if(ownerAuthorityMissing)setError('Mapping unavailable — owner-business authorization required.');
      setDataWorkspaceId(workspaceId);
      setDataIdentityId(identityId);
      if (recoveryRefreshRequiredRef.current) {
        recoveryRefreshRequiredRef.current = null;
        setRecoveryRefreshRequired(null);
        setMessage('Current connection status was reloaded after an uncertain recovery result. Review that status before deciding whether to retry.');
      }
      setForms({
        calendar_target: formFrom(ownerAuthorityMissing?undefined:mappingDetails(mappingResult.mappings, 'calendar_target')),
        sender_identity: formFrom(ownerAuthorityMissing?undefined:mappingDetails(mappingResult.mappings, 'sender_identity')),
      });
    } catch (reason) {
      if (generation.current !== current) return;
      setError(reason instanceof Error ? reason.message : 'Integration settings could not be loaded.');
    } finally { if (generation.current === current) setLoading(false); }
  }, [workspaceId, identityId, token, isActive]);

  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);

  const stillCurrent = (requestGeneration: number, scope: string) =>
    generation.current === requestGeneration && currentWorkspace.current === scope && currentIdentity.current === identityId && currentActive.current;

  const createConnection = async (event: React.FormEvent) => {
    event.preventDefault(); if (!workspaceId || !isActive || busy) return;
    const scope = workspaceId; const requestGeneration = generation.current;
    setBusy(true); setError(''); setMessage('');
    try {
      const authToken = await token();
      if (!stillCurrent(requestGeneration, scope)) return;
      await createIntegrationConnection(scope, authToken, provider, label);
      if (!stillCurrent(requestGeneration, scope)) return;
      setBusy(false);
      setLabel(''); setMessage('Connection record created.');
      await load();
    } catch (reason) { if (stillCurrent(requestGeneration, scope)) setError(reason instanceof Error ? reason.message : 'Connection could not be created.'); }
    finally { if (stillCurrent(requestGeneration, scope)) setBusy(false); }
  };

  const startOAuth = async (connection: IntegrationConnection) => {
    if (!workspaceId || !isActive || busy || (connection.provider !== 'google_calendar' && connection.provider !== 'gmail')) return;
    const scope = workspaceId; const requestGeneration = generation.current;
    setBusy(true); setError(''); setMessage('');
    try {
      const authToken = await token();
      if (!stillCurrent(requestGeneration, scope)) return;
      const started = await startIntegrationOAuth(scope, authToken, connection.provider, connection.connection_id);
      if (!stillCurrent(requestGeneration, scope)) return;
      const target = validateIntegrationOAuthAuthorizationUrl(started.authorization_url, connection.provider, window.location.origin);
      if (!target) throw new IntegrationApiError('OAuth callback is not configured for this application origin.', 503, 'INTEGRATION_OAUTH_UNAVAILABLE');
      // Only the workspace selector is retained across the provider redirect. Never persist code, state, or tokens in browser storage.
      sessionStorage.setItem('cabms.integration.oauth.workspace', scope);
      window.location.assign(target.href);
    } catch (reason) {
      if (stillCurrent(requestGeneration, scope)) setError(reason instanceof Error ? reason.message : 'Google authorization could not be started.');
    } finally { if (stillCurrent(requestGeneration, scope)) setBusy(false); }
  };

  const saveMapping = async (kind: MappingKind) => {
    if (!workspaceId || !isActive || busy) return;
    const scope = workspaceId; const requestGeneration = generation.current;
    const current = forms[kind];
    const providerNameForMapping = kind === 'calendar_target' ? 'google_calendar' : 'gmail';
    const connection = connections.find(item => item.connection_id === current.connectionId);
    if (!current.resourceId.trim() || !connection || connection.provider !== providerNameForMapping || (connection.state === 'DISCONNECTED' && current.enabled)) {
      setError('Choose an available connection of the matching provider and enter a resource identifier.'); return;
    }
    setBusy(true); setError(''); setMessage('');
    try {
      const authToken = await token();
      if (!stillCurrent(requestGeneration, scope)) return;
      await saveIntegrationMapping(scope, authToken, { provider: providerNameForMapping, kind,
        resourceId: current.resourceId, label: current.label, connectionId: current.connectionId,
        enabled: current.enabled, version: current.version });
      if (!stillCurrent(requestGeneration, scope)) return;
      setBusy(false);
      setMessage(`${kind === 'calendar_target' ? 'Calendar' : 'Sender'} mapping saved.`);
      await load();
    } catch (reason) {
      if (stillCurrent(requestGeneration, scope)) setError(reason instanceof IntegrationApiError && reason.status === 412
        ? 'The server rejected this update because its precondition or authorization no longer holds. Refresh the workspace mappings and verify access before retrying.'
        : reason instanceof Error ? reason.message : 'Mapping could not be saved.');
    } finally { if (stillCurrent(requestGeneration, scope)) setBusy(false); }
  };

  const recoverProviderOperation = async (connection: IntegrationConnection) => {
    if (!workspaceId || !isActive || busy || connection.provider_operation_status !== 'IN_FLIGHT_OR_UNCERTAIN'
      || !connection.provider_operation_id || connection.provider_operation_claimed_at_ms === null) return;
    const accepted = window.confirm('The provider may still be processing the prior operation. Recovery will retire its local claim and require fresh provider authorization, but cannot stop or verify the remote operation. Continue?');
    if (!accepted) return;
    const scope = workspaceId; const requestGeneration = generation.current;
    setBusy(true); setError(''); setMessage('');
    let requestStarted = false;
    try {
      const authToken = await token();
      if (!stillCurrent(requestGeneration, scope)) return;
      requestStarted = true;
      const acknowledgement = await acknowledgeIntegrationRecovery(scope, authToken, connection.connection_id,
        connection.provider_operation_id, connection.provider_operation_claimed_at_ms);
      if (!stillCurrent(requestGeneration, scope)) return;
      setMessage(`Recovery acknowledgement ${acknowledgement.recovery_acknowledgement.event_id} recorded for the observed operation. The provider may still be processing; refreshing current connection status.`);
      await load();
    } catch (reason) {
      if (stillCurrent(requestGeneration, scope)) {
        const ambiguous = requestStarted && (!(reason instanceof IntegrationApiError) || reason.status >= 500 || reason.code === 'OAUTH_RECOVERY_OUTCOME_UNKNOWN');
        if (ambiguous) {
          recoveryRefreshRequiredRef.current = connection.connection_id;
          setRecoveryRefreshRequired(connection.connection_id);
          setMessage('The recovery request may have committed, but its result was not confirmed. Do not retry from stale data; reloading the current connection status now.');
          await load();
        } else setError(reason instanceof IntegrationApiError && reason.code === 'OAUTH_RECOVERY_CONFLICT'
          ? 'The provider operation changed since this page loaded. Refresh the connection list and verify its current state before retrying recovery.'
          : reason instanceof Error ? reason.message : 'Recovery acknowledgement failed.');
      }
    } finally { if (stillCurrent(requestGeneration, scope)) setBusy(false); }
  };

  const updateForm = (kind: MappingKind, patch: Partial<MappingForm>) => setForms(previous => ({ ...previous, [kind]: { ...previous[kind], ...patch } }));
  if (!isActive) return null;
  if (!workspaceId) return <section className="rounded border p-4" data-testid="integration-management"><h2 className="font-semibold">Integration management</h2><p role="status">Select an authenticated workspace to manage its integrations.</p></section>;
  const dataIsCurrent = dataWorkspaceId === workspaceId && dataIdentityId === identityId;
  const visibleConnections = dataIsCurrent ? connections : [];
  const visibleForms = dataIsCurrent ? forms : { calendar_target: emptyForm(), sender_identity: emptyForm() };

  return <section className="space-y-5 rounded border border-(--cabms-border-base) p-4" data-testid="integration-management" aria-labelledby="integrations-heading">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 id="integrations-heading" className="text-lg font-bold">Integration management</h2>
        <p className="text-sm text-(--cabms-text-secondary)">Changes are scoped to the selected workspace; server-side membership checks remain authoritative. Stored authorization is not a live provider health check.</p></div>
      <button type="button" disabled={loading || busy || !isActive} onClick={() => void load()} className="rounded border px-3 py-2">Refresh</button>
    </header>
    {error && <p role="alert" className="rounded border border-red-700 p-2 text-sm">{error}</p>}
    {message && <p role="status" className="rounded border p-2 text-sm">{message}</p>}

    <section className="space-y-3" aria-labelledby="connections-heading">
      <h3 id="connections-heading" className="font-semibold">API connections</h3>
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => void createConnection(event)}>
        <label className="text-sm">Provider<select aria-label="Integration provider" value={provider} disabled={busy} onChange={event => setProvider(event.target.value as IntegrationProvider)} className="ml-2 rounded border bg-transparent p-2">
          <option value="google_calendar">Google Calendar</option><option value="gmail">Gmail</option><option value="smtp">SMTP</option>
        </select></label>
        <label className="min-w-48 flex-1 text-sm">Connection label<input aria-label="Connection label" value={label} maxLength={160} disabled={busy} onChange={event => setLabel(event.target.value)} className="mt-1 w-full rounded border bg-transparent p-2" placeholder="Optional label" /></label>
        <button type="submit" disabled={busy || loading || !dataIsCurrent} className="rounded border px-3 py-2">Create connection record</button>
      </form>
      <p className="text-xs text-(--cabms-text-secondary)">Google sign-in requires an explicitly allowlisted same-origin callback and server-side key binding. Creating a record does not connect an account; missing configuration remains unavailable.</p>
      {loading ? <p role="status">Loading connections…</p> : !dataIsCurrent ? null : visibleConnections.length === 0 ? <p className="text-sm">No accessible connections in this workspace.</p> : <ul className="space-y-2">
        {visibleConnections.map(connection => <li key={connection.connection_id} className="rounded border px-3 py-2 text-sm" data-testid={`integration-connection-${connection.connection_id}`}>
          <div className="flex flex-wrap justify-between gap-2"><strong>{connection.display_label || providerName(connection.provider)}</strong><span>{stateLabel(connection.state)}</span></div>
          {connection.state !== 'DISCONNECTED' && connection.provider_operation_status === 'IN_FLIGHT_OR_UNCERTAIN' && <div className="mt-2 rounded border border-amber-700 p-2" role="status">
            Provider operation in flight or uncertain. Do not assume the provider stopped. Recovery requires explicit acknowledgement and fresh provider authorization.
            {connection.authorized_workspace_id === workspaceId
              ? <button type="button" disabled={busy || loading || !dataIsCurrent || recoveryRefreshRequired === connection.connection_id} onClick={() => void recoverProviderOperation(connection)} className="ml-2 rounded border px-2 py-1">Acknowledge risk and require fresh authorization</button>
              : <p className="mt-1">Select the owning workspace to acknowledge recovery. Shared workspaces cannot recover this connection.</p>}
          </div>}
          <p className="text-xs text-(--cabms-text-secondary)">{providerName(connection.provider)} · {connection.authorized_workspace_id === workspaceId ? 'Owned by this workspace' : 'Shared to this workspace'} · Provider account identifier is not shown in this panel.</p>
          {connection.authorized_workspace_id === workspaceId && connection.state !== 'DISCONNECTED' && (connection.provider === 'google_calendar' || connection.provider === 'gmail') &&
            <button type="button" disabled={busy || loading || !dataIsCurrent} onClick={() => void startOAuth(connection)} className="mt-2 rounded border px-3 py-1.5">
              {connection.state === 'ACTIVE' ? 'Reconnect Google account' : 'Connect Google account'}
            </button>}
        </li>)}
      </ul>}
    </section>

    <section className="space-y-4" aria-labelledby="mapping-heading">
      <div><h3 id="mapping-heading" className="font-semibold">Workspace mappings</h3><p className="text-xs text-(--cabms-text-secondary)">The current API supports one calendar target and one sender identity per workspace. Saving requires current approved Super Admin authority in this workspace and the selected connection’s owner workspace; replacing an existing mapping also requires authority in its current connection’s owner workspace. Resource identifiers must come from a provider through an authorized process; provider discovery is not available here.</p></div>
      <MappingEditor title="Calendar target" kind="calendar_target" provider="google_calendar" workspaceId={workspaceId} form={visibleForms.calendar_target} connections={visibleConnections} busy={busy || loading || !dataIsCurrent || mappingUnavailable} update={patch => updateForm('calendar_target', patch)} onSave={() => void saveMapping('calendar_target')} />
      <MappingEditor title="Sender identity" kind="sender_identity" provider="gmail" workspaceId={workspaceId} form={visibleForms.sender_identity} connections={visibleConnections} busy={busy || loading || !dataIsCurrent || mappingUnavailable} update={patch => updateForm('sender_identity', patch)} onSave={() => void saveMapping('sender_identity')} />
    </section>
  </section>;
}

function formFrom(mapping?: IntegrationMapping): MappingForm {
  return mapping ? { resourceId: mapping.provider_resource_id, label: mapping.display_label ?? '', connectionId: mapping.connection_id, enabled: mapping.enabled, version: mapping.version, connectionState: mapping.connection_state } : emptyForm();
}
function MappingEditor({ title, kind, provider, workspaceId, form, connections, busy, update, onSave }: {
  title: string; kind: MappingKind; provider: 'google_calendar' | 'gmail'; workspaceId: string; form: MappingForm;
  connections: IntegrationConnection[]; busy: boolean; update: (patch: Partial<MappingForm>) => void; onSave: () => void;
}) {
  // The API checks current approved Super Admin authority in the destination,
  // existing-connection owner, and selected-connection owner workspaces.
  // Keep a disconnected current mapping selectable so it can be safely disabled.
  const candidates = connections.filter(connection => connection.provider === provider
    && (connection.state !== 'DISCONNECTED' || connection.connection_id === form.connectionId));
  return <fieldset className="space-y-2 rounded border p-3" data-testid={`mapping-${kind}`}>
    <legend className="px-1 text-sm font-semibold">{title}</legend>
    {form.connectionId && <p role="status" className="text-xs">Mapped connection state: {connections.find(item => item.connection_id === form.connectionId)?.state ?? form.connectionState ?? 'Unknown'}. A disconnected mapping must be disabled before it can be saved.</p>}
    <div className="grid gap-2 md:grid-cols-2">
      <label className="text-sm">Accessible connection<select aria-label={`${title} connection`} value={form.connectionId} disabled={busy} onChange={event => update({ connectionId: event.target.value })} className="mt-1 w-full rounded border bg-transparent p-2">
        <option value="">Select connection</option>{candidates.map(item => <option key={item.connection_id} value={item.connection_id}>{item.display_label || providerName(item.provider)} · {item.state}</option>)}
      </select></label>
      <label className="text-sm">Provider resource identifier<input aria-label={`${title} resource identifier`} value={form.resourceId} maxLength={512} disabled={busy} onChange={event => update({ resourceId: event.target.value })} className="mt-1 w-full rounded border bg-transparent p-2" /></label>
      <label className="text-sm">Display label<input aria-label={`${title} display label`} value={form.label} maxLength={160} disabled={busy} onChange={event => update({ label: event.target.value })} className="mt-1 w-full rounded border bg-transparent p-2" /></label>
      <label className="flex items-center gap-2 self-end text-sm"><input type="checkbox" checked={form.enabled} disabled={busy} onChange={event => update({ enabled: event.target.checked })} /> Mapping enabled</label>
    </div>
    <button type="button" disabled={busy || !candidates.length} onClick={onSave} className="rounded border px-3 py-2">Save {title.toLowerCase()}</button>
  </fieldset>;
}
