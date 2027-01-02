import { buildApiUrl } from './g01Client.ts';

export type IntegrationProvider = 'google_calendar' | 'gmail' | 'smtp';
export type MappingKind = 'calendar_target' | 'sender_identity';
export interface IntegrationConnection {
  connection_id: string; provider: IntegrationProvider;
  display_label: string | null; authorized_workspace_id: string;
  state: 'ACTIVE' | 'REAUTH_REQUIRED' | 'DISCONNECTED'; revision: number;
  created_at_ms: number; updated_at_ms: number;
  provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN' | 'NONE';
  provider_operation_id: string | null;
  provider_operation_claimed_at_ms: number | null;
}
export interface IntegrationMapping {
  workspace_id: string; provider: 'google_calendar' | 'gmail'; mapping_kind: MappingKind;
  provider_resource_id: string; display_label: string | null; connection_id: string;
  enabled: boolean; connection_state: 'ACTIVE' | 'REAUTH_REQUIRED' | 'DISCONNECTED';
  provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN' | 'NONE';
  provider_operation_id: string | null; provider_operation_claimed_at_ms: number | null;
  version: number; updated_at_ms: number;
}
export interface IntegrationRecoveryAcknowledgement {
  connection_id: string;
  recovery_acknowledgement: { event_id: string; operation_id: string; claimed_at_ms: number; outcome: 'ACKNOWLEDGED' };
  provider_may_still_be_processing: true;
}
export interface IntegrationOAuthStart { authorization_url: string; expires_at_ms: number; simulated: boolean; }
export interface IntegrationOAuthCompletion { connection_id: string; state: string; verification: string; simulated: boolean; }
export class IntegrationApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message); this.name = 'IntegrationApiError'; this.status = status; this.code = code;
  }
}
const endpoint = (workspaceId: string, suffix = '') =>
  buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/integrations${suffix}`);
async function request<T>(workspaceId: string, token: string, suffix: string, init: RequestInit = {}): Promise<T> {
  if (!workspaceId || !token) throw new IntegrationApiError('An authenticated workspace session is required.', 401);
  const response = await fetch(endpoint(workspaceId, suffix), {
    ...init, cache: 'no-store', signal: init.signal ?? AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, application/problem+json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...init.headers },
  });
  if (!response.ok) {
    let body: { detail?: string; title?: string; code?: string } = {};
    try { body = await response.json() as typeof body; } catch { /* use safe status text */ }
    throw new IntegrationApiError(body.detail || body.title || `Integration request failed (${response.status}).`, response.status, body.code);
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}
export function listIntegrationConnections(workspaceId: string, token: string) {
  return request<{ connections: IntegrationConnection[] }>(workspaceId, token, '/connections');
}
export function createIntegrationConnection(workspaceId: string, token: string, provider: IntegrationProvider, displayLabel: string) {
  return request<{ connection_id: string; provider: IntegrationProvider; state: IntegrationConnection['state']; revision: number }>(
    workspaceId, token, '/connections', { method: 'POST', body: JSON.stringify({ provider, display_label: displayLabel.trim() || null }) });
}
export function startIntegrationOAuth(workspaceId: string, token: string, provider: 'google_calendar' | 'gmail', connectionId: string) {
  return request<IntegrationOAuthStart>(workspaceId, token, `/oauth/${provider}/start`, {
    method: 'POST', body: JSON.stringify({ connection_id: connectionId }),
  });
}
export function completeIntegrationOAuth(workspaceId: string, token: string, provider: 'google_calendar' | 'gmail', state: string, code: string) {
  return request<IntegrationOAuthCompletion>(workspaceId, token, `/oauth/${provider}/callback`, {
    method: 'POST', body: JSON.stringify({ state, code }),
  });
}
/** Accept only Google authorization URLs whose registered redirect returns to this exact app origin and provider callback path. */
export function validateIntegrationOAuthAuthorizationUrl(value: string, provider: 'google_calendar' | 'gmail', appOrigin: string): URL | null {
  try {
    const url = new URL(value);
    const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
    const expectedPath = `/oauth/${provider}`;
    if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' || url.username || url.password || url.hash
      || url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256'
      || !url.searchParams.get('state') || !url.searchParams.get('code_challenge')
      || callback.origin !== appOrigin || callback.pathname !== expectedPath || callback.username || callback.password || callback.search || callback.hash) return null;
    return url;
  } catch { return null; }
}
export function acknowledgeIntegrationRecovery(workspaceId: string, token: string, connectionId: string, operationId: string, claimedAtMs: number) {
  return request<IntegrationRecoveryAcknowledgement>(
    workspaceId, token, `/connections/${encodeURIComponent(connectionId)}/recover`, {
      method: 'POST', body: JSON.stringify({ provider_may_still_be_processing: true, operation_id: operationId, claimed_at_ms: claimedAtMs }),
    });
}
export function listIntegrationMappings(workspaceId: string, token: string) {
  return request<{ mappings: IntegrationMapping[]; provider_status: string; mapping_status?: 'AVAILABLE'|'UNAVAILABLE_OWNER_AUTHORITY' }>(workspaceId, token, '');
}
export function saveIntegrationMapping(workspaceId: string, token: string, mapping: {
  provider: 'google_calendar' | 'gmail'; kind: MappingKind; resourceId: string; label: string;
  connectionId: string; enabled: boolean; version: number;
}) {
  return request<void>(workspaceId, token, `/mappings/${mapping.provider}/${mapping.kind}`, {
    method: 'PUT', headers: { 'If-Match': `"${mapping.version}"` },
    body: JSON.stringify({ provider_resource_id: mapping.resourceId, display_label: mapping.label.trim() || null,
      connection_id: mapping.connectionId, enabled: mapping.enabled }),
  });
}
