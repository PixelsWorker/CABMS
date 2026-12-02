export const SANDBOX_COMPANY_NAME = 'MYOB Shared Sandbox 04';
const AUTHORIZE_URL = 'https://secure.myob.com/oauth2/account/authorize';
const TOKEN_URL = 'https://secure.myob.com/oauth2/v1/authorize';
const CUSTOMER_SCOPES = ['sme-company-file', 'sme-contacts-customer'];

export interface MyobSandboxSettings {
  workspaceId: string;
  companyGuid: string;
  forbiddenGuid: string;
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
  | 'RECONCILIATION_REQUIRED' | 'REFRESH_IN_PROGRESS';

export class MyobError extends Error {
  constructor(readonly code: MyobFailure, readonly retryAfterSeconds?: number) {
    super(code);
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
  const forbidden = normalizeGuid(settings.forbiddenGuid);
  if (!verified || !forbidden || verified === forbidden || !settings.workspaceId || !settings.clientId || !settings.clientSecret) {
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
    throw new MyobError('AUTHORIZATION_REQUIRED');
  }
  const state = read('state');
  if (!/^[a-f0-9]{64}$/.test(state)) throw new MyobError('AUTHORIZATION_REQUIRED');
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

export async function requestTokens(
  settings: MyobSandboxSettings,
  credentials: { code: string } | { refreshToken: string },
  fetcher: typeof fetch,
  now: number,
): Promise<MyobTokens> {
  assertSandboxSettings(settings);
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
  let response: Response;
  try {
    response = await fetcher(TOKEN_URL, {
      method: 'POST', body, redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch { throw new MyobError('PROVIDER_UNAVAILABLE'); }
  if (response.status === 429) throw new MyobError('RATE_LIMITED', retrySeconds(response));
  if (response.status === 400 || response.status === 401 || response.status === 403) throw new MyobError('AUTHORIZATION_REQUIRED');
  if (!response.ok) throw new MyobError('PROVIDER_UNAVAILABLE');
  const data = providerRecord(await response.json().catch(() => null));
  const expires = typeof data.expires_in === 'string' && /^\d+$/.test(data.expires_in)
    ? Number(data.expires_in) : data.expires_in;
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' ||
      !data.refresh_token || !Number.isSafeInteger(expires) || Number(expires) < 1 || Number(expires) > 86_400) {
    throw new MyobError('PROVIDER_UNAVAILABLE');
  }
  if (exchange || data.scope !== undefined) {
    const actual = typeof data.scope === 'string' ? new Set(data.scope.trim().split(/\s+/)) : new Set();
    const expected = scopes(settings);
    if (actual.size !== expected.length || expected.some(scope => !actual.has(scope))) {
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: now + Number(expires) * 1000 };
}
