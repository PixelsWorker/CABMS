export const SANDBOX_COMPANY_NAME = 'MYOB Shared Sandbox 04';
export const MYOB_SHARED_SANDBOX_04_GUID = 'ed1538a2-94c4-4188-81c6-c21ee5bff73c';
const AUTHORIZE_URL = 'https://secure.myob.com/oauth2/account/authorize';
const TOKEN_URL = 'https://secure.myob.com/oauth2/v1/authorize';
const CUSTOMER_SCOPES = ['sme-company-file', 'sme-contacts-customer'];
export const PERMITTED_EXTRA_SCOPES = new Set(['openid', 'offline_access']);
export const ALLOWLISTED_LOG_SCOPES = new Set([...CUSTOMER_SCOPES, 'sme-sales', ...PERMITTED_EXTRA_SCOPES]);

export type MyobScopeOutcome =
  | 'scope_absent'
  | 'scope_invalid'
  | 'scope_missing'
  | 'scope_extra'
  | 'scope_accepted';

export interface MyobScopeDiagnostic {
  outcome: MyobScopeOutcome;
  requiredPresent: string[];
  recognizedExtra: string[];
  unexpectedCount: number;
}

export interface MyobSandboxSettings {
  workspaceId: string;
  companyGuid: string;
  forbiddenGuid?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  enableSalesScope: boolean;
  allowSandboxWrites: boolean;
  approvedCustomerIds: ReadonlySet<string>;
  companyFileToken?: string;
}

export interface MyobTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export type MyobFailure =
  | 'DISCONNECTED' | 'EXPIRED' | 'AUTHORIZATION_REQUIRED' | 'RATE_LIMITED'
  | 'INVALID_REQUEST' | 'CONFLICT' | 'PROVIDER_UNAVAILABLE' | 'WRITE_DISABLED'
  | 'RECONCILIATION_REQUIRED' | 'REFRESH_IN_PROGRESS' | 'COMPANY_NOT_AUTHORIZED' | 'INVALID_OAUTH_STATE';

export type MyobFailureKind =
  | 'local_exception'
  | 'fetch_rejected'
  | 'upstream_redirect'
  | 'upstream_http_error'
  | 'response_validation_failed';

export function safeExceptionName(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
    ? error.name
    : 'UnknownError';
}

export function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

export function redirectUpstreamStatus(response: Response): number | undefined {
  return response.status >= 300 && response.status < 400 ? response.status : undefined;
}

export type MyobExceptionHint =
  | 'illegal_invocation'
  | 'invalid_header'
  | 'invalid_url'
  | 'timeout'
  | 'other';

export function hasControlOrCrlf(value: string): boolean {
  return /[\r\n\u0000]/.test(value);
}

export function classifyExceptionHint(error: unknown): MyobExceptionHint {
  if (!(error instanceof Error)) return 'other';
  const name = error.name.toLowerCase();
  const message = error.message.toLowerCase();
  if (name === 'timeouterror' || name === 'aborterror' || message.includes('timeout')) return 'timeout';
  if (message.includes('illegal invocation') || message.includes('incorrect `this`') || message.includes('incorrect this')) {
    return 'illegal_invocation';
  }
  if (message.includes('invalid header') || message.includes('crlf')) return 'invalid_header';
  if (message.includes('invalid url')) return 'invalid_url';
  return 'other';
}

export class MyobError extends Error {
  readonly code: MyobFailure;
  readonly retryAfterSeconds?: number;
  readonly upstreamStatus?: number;
  readonly failureKind?: MyobFailureKind;
  readonly exceptionName?: string;
  readonly scopeDiagnostic?: MyobScopeDiagnostic;
  readonly exceptionHint?: MyobExceptionHint;

  constructor(
    code: MyobFailure,
    retryAfterSeconds?: number,
    upstreamStatus?: number,
    failureKind?: MyobFailureKind,
    exceptionName?: string,
    scopeDiagnostic?: MyobScopeDiagnostic,
    exceptionHint?: MyobExceptionHint,
  ) {
    super(code);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.upstreamStatus = upstreamStatus;
    this.failureKind = failureKind;
    this.exceptionName = exceptionName;
    this.scopeDiagnostic = scopeDiagnostic;
    this.exceptionHint = exceptionHint;
  }
}

export function normalizeGuid(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}

function redirectUrl(settings: MyobSandboxSettings) {
  let url: URL;
  try { url = new URL(settings.redirectUri); } catch { throw new MyobError('INVALID_REQUEST'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.hostname === 'oauth.pstmn.io') throw new MyobError('INVALID_REQUEST');
  return url;
}

export function assertSandboxSettings(settings: MyobSandboxSettings) {
  const verified = normalizeGuid(settings.companyGuid);
  const suppliedForbidden = settings.forbiddenGuid?.trim();
  const forbidden = suppliedForbidden ? normalizeGuid(suppliedForbidden) : null;
  if (!verified || verified !== MYOB_SHARED_SANDBOX_04_GUID ||
      (suppliedForbidden && (!forbidden || verified === forbidden)) ||
      !settings.workspaceId || !settings.clientId || !settings.clientSecret) {
    throw new MyobError('DISCONNECTED');
  }
  redirectUrl(settings);
  return verified;
}

function scopes(settings: MyobSandboxSettings) {
  return settings.enableSalesScope ? [...CUSTOMER_SCOPES, 'sme-sales'] : CUSTOMER_SCOPES;
}

export function createMyobAuthorizationUrl(settings: MyobSandboxSettings, state: string): string {
  assertSandboxSettings(settings);
  if (hasControlOrCrlf(settings.clientId) || hasControlOrCrlf(settings.clientSecret) ||
      (settings.companyFileToken !== undefined && hasControlOrCrlf(settings.companyFileToken))) {
    throw new MyobError('INVALID_REQUEST', undefined, undefined, 'local_exception', undefined, undefined, 'invalid_header');
  }
  if (!/^[a-f0-9]{64}$/.test(state)) throw new MyobError('INVALID_REQUEST');
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: settings.clientId,
    redirect_uri: settings.redirectUri,
    response_type: 'code',
    scope: scopes(settings).join(' '),
    prompt: 'consent',
    state,
  }).toString();
  return url.href;
}

export function parseMyobCallback(settings: MyobSandboxSettings, callback: URL) {
  const companyGuid = assertSandboxSettings(settings);
  const expected = redirectUrl(settings);
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname ||
      callback.username || callback.password || callback.hash || callback.searchParams.has('error')) {
    throw new MyobError('AUTHORIZATION_REQUIRED');
  }
  const params = callback.searchParams;
  function read(name: string) {
    const values = params.getAll(name);
    if (values.length !== 1 || !values[0] || values[0].length > 4096) {
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    return values[0];
  }
  if (normalizeGuid(read('businessId')) !== companyGuid || read('businessName') !== SANDBOX_COMPANY_NAME) {
    throw new MyobError('COMPANY_NOT_AUTHORIZED');
  }
  const state = read('state');
  if (!/^[a-f0-9]{64}$/.test(state)) throw new MyobError('INVALID_OAUTH_STATE');
  return { state, code: read('code'), companyGuid };
}

function fromHex(value: string) {
  return Uint8Array.from({ length: value.length / 2 }, (_, index) => Number.parseInt(value.slice(index * 2, index * 2 + 2), 16));
}

export function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value: string) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

export class MyobTokenVault {
  private readonly key: Promise<CryptoKey>;

  constructor(keyHex: string) {
    if (!/^[a-f0-9]{64}$/i.test(keyHex)) throw new MyobError('DISCONNECTED');
    this.key = crypto.subtle.importKey('raw', fromHex(keyHex), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  private context(workspace: string, company: string) {
    return new TextEncoder().encode(JSON.stringify(['cabms-myob-v1', workspace, company]));
  }

  async seal(workspace: string, company: string, value: MyobTokens) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: this.context(workspace, company),
    }, await this.key, new TextEncoder().encode(JSON.stringify(value)));
    return `${toHex(iv)}.${toHex(new Uint8Array(encrypted))}`;
  }

  async open(workspace: string, company: string, ciphertext: string): Promise<MyobTokens> {
    const [iv, encrypted] = ciphertext.split('.');
    if (!/^[a-f0-9]{24}$/.test(iv) || !/^(?:[a-f0-9]{2}){16,}$/.test(encrypted ?? '')) {
      throw new MyobError('DISCONNECTED');
    }
    const decrypted = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: fromHex(iv), additionalData: this.context(workspace, company),
    }, await this.key, fromHex(encrypted));
    return JSON.parse(new TextDecoder().decode(decrypted)) as MyobTokens;
  }
}

export function providerRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function retrySeconds(response: Response) {
  const header = response.headers.get('Retry-After') ?? '';
  return /^\d{1,6}$/.test(header) ? Number(header) : undefined;
}

export function validateTokenScopes(
  settings: MyobSandboxSettings,
  rawScope: unknown,
  isExchange: boolean,
): { ok: boolean; diagnostic: MyobScopeDiagnostic } | null {
  if (!isExchange && rawScope === undefined) return null;
  if (isExchange && rawScope === undefined) {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_absent', requiredPresent: [], recognizedExtra: [], unexpectedCount: 0 },
    };
  }
  if (typeof rawScope !== 'string') {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_invalid', requiredPresent: [], recognizedExtra: [], unexpectedCount: 0 },
    };
  }
  const trimmed = rawScope.trim();
  if (!trimmed) {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_invalid', requiredPresent: [], recognizedExtra: [], unexpectedCount: 0 },
    };
  }
  const tokens = trimmed.split(/\s+/);
  if (tokens.some(token => !/^[A-Za-z0-9._:-]{1,64}$/.test(token))) {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_invalid', requiredPresent: [], recognizedExtra: [], unexpectedCount: 0 },
    };
  }
  const actual = new Set(tokens);
  const expected = scopes(settings);
  const expectedSet = new Set(expected);
  const requiredPresent = expected.filter(s => actual.has(s) && ALLOWLISTED_LOG_SCOPES.has(s));
  const recognizedExtra = ['openid', 'offline_access'].filter(s => actual.has(s) && !expectedSet.has(s));
  const missingCount = expected.length - requiredPresent.length;
  const unexpectedCount = [...actual].filter(s => !expectedSet.has(s) && !PERMITTED_EXTRA_SCOPES.has(s)).length;
  if (missingCount > 0) {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_missing', requiredPresent, recognizedExtra, unexpectedCount },
    };
  }
  if (unexpectedCount > 0) {
    return {
      ok: false,
      diagnostic: { outcome: 'scope_extra', requiredPresent, recognizedExtra, unexpectedCount },
    };
  }
  return {
    ok: true,
    diagnostic: { outcome: 'scope_accepted', requiredPresent, recognizedExtra, unexpectedCount: 0 },
  };
}

export async function requestTokens(
  settings: MyobSandboxSettings,
  credentials: { code: string } | { refreshToken: string },
  fetcher: typeof fetch,
  now: number,
  onResponseStatus?: (status: number) => void,
  onScopeDiagnostic?: (detail: MyobScopeDiagnostic) => void,
): Promise<MyobTokens> {
  assertSandboxSettings(settings);
  if (hasControlOrCrlf(settings.clientId) || hasControlOrCrlf(settings.clientSecret) ||
      (settings.companyFileToken !== undefined && hasControlOrCrlf(settings.companyFileToken))) {
    throw new MyobError('INVALID_REQUEST', undefined, undefined, 'local_exception', undefined, undefined, 'invalid_header');
  }
  const exchange = 'code' in credentials;
  const body = new URLSearchParams({ client_id: settings.clientId, client_secret: settings.clientSecret });
  if (exchange) {
    body.set('grant_type', 'authorization_code');
    body.set('code', credentials.code);
    body.set('redirect_uri', settings.redirectUri);
  } else {
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', credentials.refreshToken);
  }
  let signal: AbortSignal;
  try {
    signal = AbortSignal.timeout(10_000);
  } catch (error) {
    throw new MyobError('PROVIDER_UNAVAILABLE', undefined, undefined, 'local_exception', safeExceptionName(error), undefined, classifyExceptionHint(error));
  }
  let response: Response;
  try {
    response = await fetcher(TOKEN_URL, {
      method: 'POST', body, redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal,
    });
  } catch (error) {
    throw new MyobError('PROVIDER_UNAVAILABLE', undefined, undefined, 'fetch_rejected', safeExceptionName(error), undefined, classifyExceptionHint(error));
  }
  if (response.status >= 100 && response.status <= 599) {
    try { onResponseStatus?.(response.status); } catch { /* diagnostics must not affect OAuth */ }
  }
  if (isRedirectResponse(response)) {
    throw new MyobError('PROVIDER_UNAVAILABLE', undefined, redirectUpstreamStatus(response), 'upstream_redirect');
  }
  if (response.status === 429) {
    throw new MyobError('RATE_LIMITED', retrySeconds(response), response.status, 'upstream_http_error');
  }
  if (response.status === 503) {
    throw new MyobError('PROVIDER_UNAVAILABLE', retrySeconds(response), response.status, 'upstream_http_error');
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new MyobError('AUTHORIZATION_REQUIRED', undefined, response.status, 'upstream_http_error');
  }
  if (!response.ok) throw new MyobError('PROVIDER_UNAVAILABLE', undefined, response.status, 'upstream_http_error');
  const data = providerRecord(await response.json().catch(() => null));
  const expires = typeof data.expires_in === 'string' && /^\d+$/.test(data.expires_in)
    ? Number(data.expires_in) : data.expires_in;
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' ||
      !data.refresh_token || !Number.isSafeInteger(expires) || Number(expires) < 1 || Number(expires) > 86_400) {
    throw new MyobError('PROVIDER_UNAVAILABLE', undefined, response.status, 'response_validation_failed');
  }
  const scopeCheck = validateTokenScopes(settings, data.scope, exchange);
  if (scopeCheck) {
    try { onScopeDiagnostic?.(scopeCheck.diagnostic); } catch { /* diagnostics must not affect OAuth */ }
    if (!scopeCheck.ok) {
      throw new MyobError('AUTHORIZATION_REQUIRED', undefined, response.status, 'response_validation_failed', undefined, scopeCheck.diagnostic);
    }
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: now + Number(expires) * 1000 };
}
