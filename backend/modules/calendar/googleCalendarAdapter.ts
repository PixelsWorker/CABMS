import type { Env } from '../../types.ts';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_ROOT = 'https://www.googleapis.com/calendar/v3';
const REQUEST_TIMEOUT_MS = 10_000;

export type CalendarFailureKind = 'config' | 'permission' | 'transport' | 'provider_response' | 'invalid_response';

function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

export class CalendarProviderError extends Error {
  constructor(
    readonly code: 'DISABLED' | 'NOT_CONFIGURED' | 'WORKSPACE_CALENDAR_MISSING' | 'WORKSPACE_CALENDAR_INVALID' | 'INVALID_RESOURCE' | 'OAUTH_FAILED' | 'PROVIDER_FAILED',
    readonly providerStatus?: number,
    readonly failureKind?: CalendarFailureKind,
  ) {
    super(code);
    this.name = 'CalendarProviderError';
  }
}

export function calendarProviderEnabled(env: Env): boolean {
  return env.CALENDAR_SYNC_ENABLED === 'true' && env.GOOGLE_CALENDAR_LIVE_ENABLED === 'true';
}

/** Calendar IDs are supplied by the owner as a server-side workspace map; none are embedded in code. */
export function resolveWorkspaceCalendarId(env: Env, workspaceId: string): string {
  let map: unknown;
  try { map = JSON.parse(env.GOOGLE_CALENDAR_IDS_JSON ?? ''); } catch { throw new CalendarProviderError('WORKSPACE_CALENDAR_MISSING'); }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new CalendarProviderError('WORKSPACE_CALENDAR_MISSING');
  const entries = Object.entries(map as Record<string, unknown>);
  const ids: string[] = [];
  for (const [workspace, value] of entries) {
    if (!workspace.trim() || typeof value !== 'string' || !value.trim()) throw new CalendarProviderError('WORKSPACE_CALENDAR_INVALID');
    ids.push(value.trim());
  }
  if (new Set(ids).size !== ids.length) throw new CalendarProviderError('WORKSPACE_CALENDAR_INVALID');
  const id = (map as Record<string, unknown>)[workspaceId];
  if (typeof id !== 'string' || !id.trim()) throw new CalendarProviderError('WORKSPACE_CALENDAR_MISSING');
  return id.trim();
}

function requireOAuthConfiguration(env: Env) {
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_REFRESH_TOKEN) {
    throw new CalendarProviderError('NOT_CONFIGURED');
  }
  if (!['https://www.googleapis.com/auth/calendar.events.owned', 'https://www.googleapis.com/auth/calendar.events'].includes(env.GOOGLE_CALENDAR_OAUTH_SCOPE ?? '')) {
    throw new CalendarProviderError('NOT_CONFIGURED');
  }
}

async function accessToken(env: Env, transport: typeof fetch): Promise<string> {
  const body = new URLSearchParams({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID!,
    client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
    refresh_token: env.GOOGLE_OAUTH_REFRESH_TOKEN!,
    grant_type: 'refresh_token',
  });
  let response: Response;
  try {
    response = await transport(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CalendarProviderError('OAUTH_FAILED', undefined, 'transport');
  }
  if (isRedirectResponse(response)) {
    throw new CalendarProviderError('OAUTH_FAILED', response.status >= 300 && response.status < 400 ? response.status : undefined, 'transport');
  }
  if (!response.ok) throw new CalendarProviderError('OAUTH_FAILED', response.status, 'provider_response');
  let result: { access_token?: unknown; scope?: unknown };
  try {
    result = await response.json() as { access_token?: unknown; scope?: unknown };
  } catch {
    throw new CalendarProviderError('OAUTH_FAILED', response.status, 'invalid_response');
  }
  if (typeof result.access_token !== 'string' || !result.access_token) {
    throw new CalendarProviderError('OAUTH_FAILED', response.status, 'invalid_response');
  }
  if (typeof result.scope !== 'string' || !result.scope.split(/\s+/).includes(env.GOOGLE_CALENDAR_OAUTH_SCOPE!)) {
    throw new CalendarProviderError('OAUTH_FAILED', response.status, 'permission');
  }
  return result.access_token;
}

/**
 * Minimal Google Calendar REST transport. Callers must first apply application RBAC
 * and provide owner-approved event fields; writes require a separate runtime gate.
 */
export async function googleCalendarRequest(
  env: Env,
  workspaceId: string,
  resource: string,
  init: RequestInit = {},
  transport: typeof fetch = fetch,
  query?: URLSearchParams,
): Promise<Response> {
  if (!calendarProviderEnabled(env)) throw new CalendarProviderError('DISABLED');
  return requestCalendar(env, workspaceId, resource, init, transport, query);
}

async function requestCalendar(
  env: Env,
  workspaceId: string,
  resource: string,
  init: RequestInit,
  transport: typeof fetch,
  query?: URLSearchParams,
): Promise<Response> {
  requireOAuthConfiguration(env);
  if (!/^[A-Za-z0-9_/-]+$/.test(resource) || resource.startsWith('/') || resource.includes('..')) {
    throw new CalendarProviderError('INVALID_RESOURCE');
  }
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && env.GOOGLE_CALENDAR_WRITES_ENABLED !== 'true') {
    throw new CalendarProviderError('DISABLED');
  }
  const calendarId = resolveWorkspaceCalendarId(env, workspaceId);
  const token = await accessToken(env, transport);
  const url = `${API_ROOT}/calendars/${encodeURIComponent(calendarId)}/${resource}${query && [...query].length ? `?${query}` : ''}`;
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  let response: Response;
  try {
    response = await transport(url, {
      ...init,
      method,
      headers,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CalendarProviderError('PROVIDER_FAILED', undefined, 'transport');
  }
  if (isRedirectResponse(response)) {
    throw new CalendarProviderError('PROVIDER_FAILED', response.status >= 300 && response.status < 400 ? response.status : undefined, 'transport');
  }
  if (!response.ok && !((method === 'GET' && response.status === 404) || (method === 'DELETE' && response.status === 404) || (method === 'POST' && response.status === 409))) {
    throw new CalendarProviderError('PROVIDER_FAILED', response.status, 'provider_response');
  }
  return response;
}

/** Read-only, bounded Google event listing. Query parameters are constructed here, never accepted as a URL. */
export async function googleCalendarListEvents(
  env: Env,
  workspaceId: string,
  from: string,
  to: string,
  transport: typeof fetch = fetch,
): Promise<unknown[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new CalendarProviderError('INVALID_RESOURCE');
  }
  const canonicalStart = Date.parse(`${from}T00:00:00.000Z`);
  const canonicalEnd = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isFinite(canonicalStart) && new Date(canonicalStart).toISOString().slice(0, 10) !== from ||
      Number.isFinite(canonicalEnd) && new Date(canonicalEnd).toISOString().slice(0, 10) !== to) {
    throw new CalendarProviderError('INVALID_RESOURCE');
  }
  // Schedule dates are local Queensland business dates (AEST, no daylight-saving).
  const start = Date.parse(`${from}T00:00:00+10:00`);
  const end = Date.parse(`${to}T00:00:00+10:00`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 31 * 86_400_000) {
    throw new CalendarProviderError('INVALID_RESOURCE');
  }
  // Listing is read-only and uses the live provider switch independently of sync.
  if (env.GOOGLE_CALENDAR_LIVE_ENABLED !== 'true') throw new CalendarProviderError('DISABLED');
  const events: unknown[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 3 && events.length < 500; page++) {
    const query = new URLSearchParams({
      timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(),
      singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
      fields: 'items(id,summary,status,start,end),nextPageToken',
    });
    if (pageToken) query.set('pageToken', pageToken);
    const response = await requestCalendar(env, workspaceId, 'events', { method: 'GET' }, transport, query);
    let payload: { items?: unknown; nextPageToken?: unknown };
    try { payload = await response.json() as typeof payload; }
    catch { throw new CalendarProviderError('PROVIDER_FAILED', response.status, 'invalid_response'); }
    if (!Array.isArray(payload.items)) throw new CalendarProviderError('PROVIDER_FAILED', response.status, 'invalid_response');
    events.push(...payload.items.slice(0, 500 - events.length));
    pageToken = typeof payload.nextPageToken === 'string' && payload.nextPageToken.length <= 2048 ? payload.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return events;
}
