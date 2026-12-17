import type { Env } from '../../../types.ts';
import type { AccountingInvoiceProvider } from '../provider.ts';
import { MYOB_SHARED_SANDBOX_04_GUID, normalizeGuid } from './security.ts';

type D1Database = Env['DB'];

export const PRODUCTION_MYOB_SCOPES = ['sme-company-file', 'sme-contacts-customer', 'sme-general-ledger', 'offline_access'] as const;

export interface ProductionMyobEnvironment {
  MYOB_ACCOUNTING_MODE?: string;
  MYOB_PRODUCTION_WORKSPACES?: string;
  MYOB_PRODUCTION_WRITES_ENABLED?: string;
  MYOB_CLIENT_ID?: string;
  MYOB_CLIENT_SECRET?: string;
  MYOB_CALLBACK_URI?: string;
  MYOB_TOKEN_ENCRYPTION_KEY?: string;
}

export interface ProductionOAuthAccountingConfig {
  mode: 'production';
  workspaceIds: readonly string[];
  readOnlyVerificationRequired: true;
  writesEnabled: false;
}

export interface ValidatedProductionOAuthConfig {
  accounting: ProductionOAuthAccountingConfig;
  clientId: string;
  clientSecret: string;
  callbackUri: string;
  encryptionKeyMaterial: string;
}

export interface ValidatedProductionDiscoveryConfig {
  workspaceIds: readonly string[];
  clientId: string;
  clientSecret: string;
  callbackUri: string;
}

export class ProductionMyobError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isValidProductionCallbackUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'https:' && parsed.pathname === '/oauth/myob' &&
      parsed.hostname !== 'oauth.pstmn.io' && !parsed.hostname.endsWith('getpostman.com') &&
      !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

function productionOAuthAccountingConfig(env: ProductionMyobEnvironment): ProductionOAuthAccountingConfig | null {
  if (env.MYOB_ACCOUNTING_MODE !== 'production' || env.MYOB_PRODUCTION_WRITES_ENABLED === 'true') return null;
  const workspaceIds = env.MYOB_PRODUCTION_WORKSPACES?.split(',').map(id => id.trim()) ?? [];
  if (workspaceIds.length !== 3 || new Set(workspaceIds).size !== 3 ||
      workspaceIds.some(id => !/^[\w-]{1,128}$/.test(id))) return null;
  return {
    mode: 'production', workspaceIds,
    readOnlyVerificationRequired: true, writesEnabled: false,
  };
}

export function validateProductionOAuthConfig(env: ProductionMyobEnvironment): ValidatedProductionOAuthConfig | null {
  const accounting = productionOAuthAccountingConfig(env);
  if (!accounting) return null;
  const clientId = env.MYOB_CLIENT_ID?.trim();
  const clientSecret = env.MYOB_CLIENT_SECRET?.trim();
  const callbackUri = env.MYOB_CALLBACK_URI?.trim();
  const encryptionKeyMaterial = env.MYOB_TOKEN_ENCRYPTION_KEY?.trim();
  if (!clientId || !clientSecret || !callbackUri || !isValidProductionCallbackUri(callbackUri) || !encryptionKeyMaterial) return null;
  return { accounting, clientId, clientSecret, callbackUri, encryptionKeyMaterial };
}

export function validateProductionDiscoveryConfig(env: ProductionMyobEnvironment): ValidatedProductionDiscoveryConfig | null {
  if (env.MYOB_ACCOUNTING_MODE !== 'production' || env.MYOB_PRODUCTION_WRITES_ENABLED === 'true') return null;
  const clientId = env.MYOB_CLIENT_ID?.trim();
  const clientSecret = env.MYOB_CLIENT_SECRET?.trim();
  const callbackUri = env.MYOB_CALLBACK_URI?.trim();
  const workspaceIds = env.MYOB_PRODUCTION_WORKSPACES?.split(',').map(id => id.trim()) ?? [];
  if (!clientId || !clientSecret || !callbackUri || !isValidProductionCallbackUri(callbackUri) ||
      workspaceIds.length !== 3 || new Set(workspaceIds).size !== 3 ||
      workspaceIds.some(id => !/^[\w-]{1,128}$/.test(id))) return null;
  return { workspaceIds, clientId, clientSecret, callbackUri };
}

async function productionDiscoveryStateKey(clientSecret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(clientSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function beginProductionCompanyDiscovery(
  config: ValidatedProductionDiscoveryConfig,
  workspaceId: string,
  actorUserId: string,
  nowMs = Date.now(),
): Promise<{ authorization_url: string }> {
  if (!config.workspaceIds.includes(workspaceId)) {
    throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not allowlisted for production company discovery.');
  }
  const payload = Buffer.from(JSON.stringify({
    workspaceId,
    actorHash: await sha256Hex(actorUserId),
    issuedAt: nowMs,
    nonce: crypto.randomUUID(),
  })).toString('base64url');
  const signature = await crypto.subtle.sign('HMAC', await productionDiscoveryStateKey(config.clientSecret), new TextEncoder().encode(payload));
  const state = `${payload}.${Buffer.from(signature).toString('base64url')}`;
  const url = new URL('https://secure.myob.com/oauth2/account/authorize');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.callbackUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'sme-company-file');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return { authorization_url: url.toString() };
}

export async function completeProductionCompanyDiscovery(
  config: ValidatedProductionDiscoveryConfig,
  workspaceId: string,
  actorUserId: string,
  state: string,
  code: string,
  callbackBusinessId: string,
  callbackBusinessName: string,
  exchangeToken: (code: string) => Promise<ProductionTokenResponse>,
  nowMs = Date.now(),
  apiBaseUrl = 'https://api.myob.com',
): Promise<{ discovery_status: 'VERIFIED'; company_guid: string; company_name: string; tokens_persisted: false; confirmation_receipt: string }> {
  if (!config.workspaceIds.includes(workspaceId)) throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not allowlisted for production company discovery.');
  const [payload, signature] = state.split('.');
  let decoded: { workspaceId?: string; actorHash?: string; issuedAt?: number; nonce?: string };
  try {
  if (!payload || !signature) throw new Error('invalid state');
    const isValid = await crypto.subtle.verify('HMAC', await productionDiscoveryStateKey(config.clientSecret),
      Buffer.from(signature, 'base64url'), new TextEncoder().encode(payload));
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!isValid) throw new Error('invalid signature');
  } catch {
    throw new ProductionMyobError('INVALID_OAUTH_STATE', 400, 'Company discovery state is invalid or expired.');
  }
  const stateAge = nowMs - Number(decoded.issuedAt);
  if (decoded.workspaceId !== workspaceId || decoded.actorHash !== await sha256Hex(actorUserId) ||
      !decoded.nonce || !Number.isFinite(stateAge) || stateAge < -60_000 || stateAge > 10 * 60_000) {
    throw new ProductionMyobError('INVALID_OAUTH_STATE', 400, 'Company discovery state is invalid or expired.');
  }
  const companyGuid = normalizeGuid(callbackBusinessId);
  const companyName = callbackBusinessName.trim();
  if (!companyGuid || companyGuid === MYOB_SHARED_SANDBOX_04_GUID || !companyName || companyName.length > 200 || !code.trim()) {
    throw new ProductionMyobError('COMPANY_IDENTITY_MISMATCH', 403, 'MYOB callback did not contain a valid production company identity.');
  }
  const tokens = await exchangeToken(code);
  if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token.trim() ||
      typeof tokens.scope !== 'string' || !tokens.scope.trim() ||
      !tokens.scope.split(/\s+/).includes('sme-company-file') ||
      tokens.scope.split(/\s+/).some(scope => scope !== 'sme-company-file' && scope !== 'openid' && scope !== 'offline_access')) {
    throw new ProductionMyobError('INVALID_PRODUCTION_SCOPE', 400, 'MYOB did not grant the required company-only discovery scope.');
  }
  const response = await fetch(`${apiBaseUrl}/accountright/${companyGuid}/Company`, {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${tokens.access_token}`, 'x-myobapi-key': config.clientId, 'x-myobapi-version': 'v2' },
  });
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new ProductionMyobError('PROVIDER_PROBE_REDIRECT', 502, 'MYOB company identity probe redirected unexpectedly.');
  }
  if (!response.ok) throw new ProductionMyobError('PROVIDER_PROBE_FAILED', 502, 'MYOB company identity probe failed.');
  const provider = await response.json() as { CompanyName?: unknown };
  if (String(provider.CompanyName ?? '').trim() !== companyName) {
    throw new ProductionMyobError('COMPANY_IDENTITY_MISMATCH', 403, 'MYOB callback company name did not match the provider company record.');
  }
  const receiptPayload = Buffer.from(JSON.stringify({
    purpose: 'production-company-confirmation', workspaceId,
    actorHash: await sha256Hex(actorUserId), companyGuid, companyName,
    issuedAt: nowMs, nonce: crypto.randomUUID(),
  })).toString('base64url');
  const receiptSignature = await crypto.subtle.sign('HMAC', await productionDiscoveryStateKey(config.clientSecret), new TextEncoder().encode(receiptPayload));
  const confirmationReceipt = `${receiptPayload}.${Buffer.from(receiptSignature).toString('base64url')}`;
  return { discovery_status: 'VERIFIED', company_guid: companyGuid, company_name: companyName, tokens_persisted: false, confirmation_receipt: confirmationReceipt };
}

export async function confirmProductionCompanyIdentity(
  db: D1Database,
  config: ValidatedProductionDiscoveryConfig,
  workspaceId: string,
  actorUserId: string,
  receipt: string,
  nowMs = Date.now(),
): Promise<{ identity_status: 'CONFIRMED'; company_guid: string; company_name: string }> {
  const [payload, signature] = receipt.split('.');
  let decoded: { purpose?: string; workspaceId?: string; actorHash?: string; companyGuid?: string; companyName?: string; issuedAt?: number; nonce?: string };
  try {
    if (!payload || !signature) throw new Error('invalid receipt');
    const valid = await crypto.subtle.verify('HMAC', await productionDiscoveryStateKey(config.clientSecret),
      Buffer.from(signature, 'base64url'), new TextEncoder().encode(payload));
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!valid) throw new Error('invalid receipt');
  } catch {
    throw new ProductionMyobError('INVALID_COMPANY_CONFIRMATION', 400, 'Company confirmation receipt is invalid or expired.');
  }
  const age = nowMs - Number(decoded.issuedAt);
  const companyGuid = normalizeGuid(decoded.companyGuid);
  const companyName = decoded.companyName?.trim();
  if (!config.workspaceIds.includes(workspaceId) || decoded.purpose !== 'production-company-confirmation' ||
      decoded.workspaceId !== workspaceId || decoded.actorHash !== await sha256Hex(actorUserId) || !decoded.nonce ||
      !Number.isFinite(age) || age < -60_000 || age > 10 * 60_000 || !companyGuid ||
      companyGuid === MYOB_SHARED_SANDBOX_04_GUID || !companyName || companyName.length > 200) {
    throw new ProductionMyobError('INVALID_COMPANY_CONFIRMATION', 400, 'Company confirmation receipt is invalid or expired.');
  }
  if (await db.prepare(`SELECT singleton_id FROM accounting_production_company WHERE singleton_id=1`).first()) {
    throw new ProductionMyobError('COMPANY_IDENTITY_ALREADY_CONFIRMED', 409, 'Production company identity was already confirmed and is immutable.');
  }
  await db.prepare(
    `INSERT INTO accounting_production_company(singleton_id,company_guid,expected_company_name,identity_verified_by,identity_verified_in_workspace,identity_verified_at)
     VALUES(1,?,?,?,?,?)`,
  ).bind(companyGuid, companyName, actorUserId, workspaceId, new Date(nowMs).toISOString()).run();
  return { identity_status: 'CONFIRMED', company_guid: companyGuid, company_name: companyName };
}

export function assertValidProductionScopes(scopes: readonly string[]): void {
  const normalized = scopes.map(s => s.trim()).filter(Boolean);
  if (normalized.some(s => s === 'sme-sales' || s.startsWith('sme-sales.'))) {
    throw new ProductionMyobError('FORBIDDEN_PRODUCTION_SCOPE', 403, 'Sales scopes are not authorized in read-only production mode.');
  }
  const allowed = new Set<string>([...PRODUCTION_MYOB_SCOPES, 'openid', 'offline_access']);
  if (normalized.some(s => !allowed.has(s))) {
    throw new ProductionMyobError('INVALID_PRODUCTION_SCOPE', 400, 'Unexpected MYOB production scope.');
  }
  if (!PRODUCTION_MYOB_SCOPES.every(req => normalized.includes(req))) {
    throw new ProductionMyobError('MISSING_PRODUCTION_SCOPE', 400, 'Required read-only MYOB production scopes are missing.');
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export interface ProductionCompanyIdentity {
  companyGuid: string;
  companyName: string;
}

async function loadProductionCompanyIdentity(db: D1Database): Promise<ProductionCompanyIdentity | null> {
  const row = await db.prepare(
    `SELECT company_guid, expected_company_name FROM accounting_production_company WHERE singleton_id = 1`,
  ).first<{ company_guid: string; expected_company_name: string }>();
  const companyGuid = normalizeGuid(row?.company_guid);
  const companyName = row?.expected_company_name.trim();
  if (!companyGuid || companyGuid === MYOB_SHARED_SANDBOX_04_GUID || !companyName) return null;
  return { companyGuid, companyName };
}

async function deriveProductionAesKey(masterKey: string, usage: KeyUsage[]): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(masterKey);
  const baseKey = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('cabms-myob-prod-salt-v1'),
      info: new TextEncoder().encode('myob-production'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

export async function encryptProductionTokens(
  masterKey: string,
  companyGuid: string,
  payload: { access_token: string; refresh_token: string },
): Promise<string> {
  const key = await deriveProductionAesKey(masterKey, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(JSON.stringify(['cabms-myob-prod-v1', companyGuid]));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext);
  return JSON.stringify({
    v: 1,
    iv: Buffer.from(iv).toString('base64'),
    ct: Buffer.from(ciphertext).toString('base64'),
  });
}

export async function decryptProductionTokens(
  masterKey: string,
  companyGuid: string,
  sealed: string,
): Promise<{ access_token: string; refresh_token: string }> {
  const parsed = JSON.parse(sealed) as { v: number; iv: string; ct: string };
  const key = await deriveProductionAesKey(masterKey, ['decrypt']);
  const iv = Buffer.from(parsed.iv, 'base64');
  const ct = Buffer.from(parsed.ct, 'base64');
  const aad = new TextEncoder().encode(JSON.stringify(['cabms-myob-prod-v1', companyGuid]));
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
  return JSON.parse(new TextDecoder().decode(plaintext)) as { access_token: string; refresh_token: string };
}

export async function beginProductionOAuth(
  db: D1Database,
  config: ValidatedProductionOAuthConfig,
  workspaceId: string,
  actorUserId: string,
  nowMs = Date.now(),
): Promise<{ authorization_url: string; state: string }> {
  if (!config.accounting.workspaceIds.includes(workspaceId)) {
    throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not granted for production MYOB access.');
  }
  const company = await db.prepare(`SELECT company_guid FROM accounting_production_company WHERE singleton_id = 1`).first<{ company_guid: string }>();
  if (!company || !normalizeGuid(company.company_guid) || normalizeGuid(company.company_guid) === MYOB_SHARED_SANDBOX_04_GUID) {
    throw new ProductionMyobError('COMPANY_IDENTITY_NOT_CONFIGURED', 409, 'Production company identity must be confirmed before authorization.');
  }
  const grant = await db.prepare(
    `SELECT enabled FROM accounting_production_workspaces WHERE workspace_id = ? AND enabled = 1`,
  ).bind(workspaceId).first<{ enabled: number }>();
  if (!grant) {
    throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace grant is not active in D1.');
  }
  const id = crypto.randomUUID();
  const state = crypto.randomUUID();
  const stateHash = await sha256Hex(state);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
  await db.batch([
    db.prepare(`UPDATE myob_production_oauth_sessions SET status = 'EXPIRED', completed_at = ? WHERE status = 'PENDING'`).bind(createdAt),
    db.prepare(
      `INSERT INTO myob_production_oauth_sessions (id, state_hash, created_by, created_at, expires_at, status)
       VALUES (?, ?, ?, ?, ?, 'PENDING')`,
    ).bind(id, stateHash, actorUserId, createdAt, expiresAt),
  ]);

  const url = new URL('https://secure.myob.com/oauth2/account/authorize');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.callbackUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', PRODUCTION_MYOB_SCOPES.join(' '));
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return { authorization_url: url.toString(), state };
}

export interface ProductionTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
}

export async function completeProductionOAuth(
  db: D1Database,
  config: ValidatedProductionOAuthConfig,
  workspaceId: string,
  actorUserId: string,
  state: string,
  code: string,
  callbackBusinessId: string,
  callbackBusinessName: string,
  exchangeToken: (code: string) => Promise<ProductionTokenResponse>,
  verifyProviderIdentity?: (accessToken: string, companyGuid: string) => Promise<{ companyGuid: string; companyName: string }>,
  nowMs = Date.now(),
  apiBaseUrl = 'https://api.myob.com',
): Promise<{ connection_status: 'CONNECTED_PRODUCTION'; company_guid: string; company_name: string }> {
  const probeIdentity = verifyProviderIdentity ?? (async (accessToken: string, companyGuid: string) => {
    const res = await fetch(`${apiBaseUrl}/accountright/${companyGuid}/Company`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${accessToken}`, 'x-myobapi-key': config.clientId, 'x-myobapi-version': 'v2' },
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ProductionMyobError('PROVIDER_PROBE_REDIRECT', 502, 'MYOB company probe redirected unexpectedly.');
    }
    if (!res.ok) throw new ProductionMyobError('PROVIDER_PROBE_FAILED', 502, 'MYOB company identity probe failed.');
    const data = await res.json() as { CompanyName?: string; SerialNumber?: string };
    const custRes = await fetch(`${apiBaseUrl}/accountright/${companyGuid}/Contact/Customer?$top=1`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${accessToken}`, 'x-myobapi-key': config.clientId, 'x-myobapi-version': 'v2' },
    });
    if (custRes.type === 'opaqueredirect' || (custRes.status >= 300 && custRes.status < 400) || !custRes.ok) {
      throw new ProductionMyobError('PROVIDER_CUSTOMER_PROBE_FAILED', 502, 'MYOB customer read access probe failed.');
    }
    return { companyGuid, companyName: String(data.CompanyName ?? '').trim() };
  });
  if (!config.accounting.workspaceIds.includes(workspaceId)) {
    throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace is not granted for production MYOB access.');
  }
  const company = await loadProductionCompanyIdentity(db);
  if (!company) {
    throw new ProductionMyobError('COMPANY_IDENTITY_NOT_CONFIGURED', 409, 'Production company identity must be confirmed before authorization.');
  }
  const grant = await db.prepare(
    `SELECT enabled FROM accounting_production_workspaces WHERE workspace_id = ? AND enabled = 1`,
  ).bind(workspaceId).first<{ enabled: number }>();
  if (!grant) {
    throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace grant is not active in D1.');
  }
  const stateHash = await sha256Hex(state);
  const nowIso = new Date(nowMs).toISOString();
  const session = await db.prepare(
    `SELECT id, created_by, expires_at, status FROM myob_production_oauth_sessions WHERE state_hash = ?`,
  ).bind(stateHash).first<{ id: string; created_by: string; expires_at: string; status: string }>();

  if (!session || session.status !== 'PENDING' || session.expires_at < nowIso) {
    throw new ProductionMyobError('INVALID_OAUTH_STATE', 400, 'OAuth session is invalid or expired.');
  }
  if (session.created_by !== actorUserId) {
    throw new ProductionMyobError('OAUTH_ACTOR_MISMATCH', 403, 'OAuth callback actor does not match initiating Super Admin.');
  }
  const normalizedBiz = normalizeGuid(callbackBusinessId);
  if (!normalizedBiz || normalizedBiz === MYOB_SHARED_SANDBOX_04_GUID || normalizedBiz !== company.companyGuid) {
    throw new ProductionMyobError('COMPANY_IDENTITY_MISMATCH', 403, 'Callback company GUID does not match pinned production company.');
  }
  if (callbackBusinessName.trim() !== company.companyName) {
    throw new ProductionMyobError('COMPANY_NAME_MISMATCH', 403, 'Callback company name does not match pinned production company.');
  }

  // Atomically claim the OAuth session BEFORE external token exchange to prevent replay/concurrent callbacks.
  const claimed = await db.prepare(
    `UPDATE myob_production_oauth_sessions
     SET status = 'COMPLETED', completed_at = ?
     WHERE id = ? AND status = 'PENDING' AND created_by = ? AND expires_at >= ?`,
  ).bind(nowIso, session.id, actorUserId, nowIso).run();
  if (claimed.meta.changes !== 1) {
    throw new ProductionMyobError('OAUTH_SESSION_ALREADY_CLAIMED', 409, 'OAuth session was already claimed.');
  }

  const tokens = await exchangeToken(code);
    if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token.trim() ||
        typeof tokens.refresh_token !== 'string' || !tokens.refresh_token.trim() ||
        typeof tokens.expires_in !== 'number' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0 ||
        typeof tokens.scope !== 'string' || !tokens.scope.trim()) {
      throw new ProductionMyobError('INVALID_TOKEN_RESPONSE', 502, 'MYOB token response missing required fields or scopes.');
    }
    const scopes = tokens.scope.split(/\s+/);
    assertValidProductionScopes(scopes);

    const probed = await probeIdentity(tokens.access_token, company.companyGuid);
    if (normalizeGuid(probed.companyGuid) !== company.companyGuid ||
        probed.companyName !== company.companyName) {
      throw new ProductionMyobError('COMPANY_IDENTITY_MISMATCH', 403, 'Provider company probe did not match pinned production company.');
    }

    const scopeFingerprint = await sha256Hex(scopes.slice().sort().join(' '));
    const sealed = await encryptProductionTokens(config.encryptionKeyMaterial, company.companyGuid, {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
    });
    const expiresAtIso = new Date(nowMs + Math.max(60, tokens.expires_in) * 1000).toISOString();
    const existing = await db.prepare(`SELECT token_revision FROM myob_production_connection WHERE singleton_id = 1`).first<{ token_revision: number }>();
    const nextRevision = (existing?.token_revision ?? 0) + 1;

    await db.prepare(
      `INSERT INTO myob_production_connection (singleton_id, company_singleton_id, encrypted_tokens, token_expires_at, token_revision, scope_fingerprint, connection_status, updated_by, updated_at)
       VALUES (1, 1, ?, ?, ?, ?, 'CONNECTED', ?, ?)
       ON CONFLICT(singleton_id) DO UPDATE SET
         encrypted_tokens = excluded.encrypted_tokens,
         token_expires_at = excluded.token_expires_at,
         token_revision = excluded.token_revision,
         scope_fingerprint = excluded.scope_fingerprint,
         connection_status = 'CONNECTED',
         refresh_claim_id = NULL,
         refresh_claim_expires_at = NULL,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    ).bind(sealed, expiresAtIso, nextRevision, scopeFingerprint, actorUserId, nowIso).run();

    return {
      connection_status: 'CONNECTED_PRODUCTION',
      company_guid: company.companyGuid,
      company_name: company.companyName,
    };
}

export async function getProductionStatus(
  db: D1Database,
  config: ValidatedProductionOAuthConfig | null,
  workspaceId: string,
  nowMs = Date.now(),
) {
  const company = await loadProductionCompanyIdentity(db);
  const grant = await db.prepare(
    `SELECT enabled FROM accounting_production_workspaces WHERE workspace_id = ?`,
  ).bind(workspaceId).first<{ enabled: number }>();
  const conn = await db.prepare(
    `SELECT token_expires_at, connection_status FROM myob_production_connection WHERE singleton_id = 1`,
  ).first<{ token_expires_at: string | null; connection_status: string }>();

  const workspaceGranted = Boolean(config && grant?.enabled === 1 && config.accounting.workspaceIds.includes(workspaceId));
  const nowIso = new Date(nowMs).toISOString();
  let connectionStatus = 'DISCONNECTED';
  if (conn) {
    if (conn.connection_status === 'REAUTH_REQUIRED') connectionStatus = 'REAUTH_REQUIRED';
    else if (conn.token_expires_at && conn.token_expires_at <= nowIso) connectionStatus = 'EXPIRED';
    else if (conn.connection_status === 'CONNECTED') connectionStatus = 'CONNECTED_PRODUCTION';
  }

  return {
    mode: 'production' as const,
    configured: Boolean(company),
    company_guid: company?.companyGuid ?? null,
    company_name: company?.companyName ?? null,
    workspace_granted: workspaceGranted,
    connection_status: connectionStatus,
    writes_enabled: false as const,
  };
}

export async function refreshProductionTokenClaimLocked(
  db: D1Database,
  config: ValidatedProductionOAuthConfig,
  actorUserId: string,
  refreshFn: (refreshToken: string) => Promise<ProductionTokenResponse>,
  nowMs = Date.now(),
): Promise<{ refreshed: boolean }> {
  const company = await loadProductionCompanyIdentity(db);
  if (!company) throw new ProductionMyobError('COMPANY_IDENTITY_NOT_CONFIGURED', 409, 'Production company identity is not configured.');
  const claimId = crypto.randomUUID();
  const nowIso = new Date(nowMs).toISOString();
  const claimExpiresIso = new Date(nowMs + 30_000).toISOString();
  const claim = await db.prepare(
    `UPDATE myob_production_connection
     SET connection_status = 'REFRESHING', refresh_claim_id = ?, refresh_claim_expires_at = ?
     WHERE singleton_id = 1 AND connection_status IN ('CONNECTED', 'REFRESHING') AND (refresh_claim_id IS NULL OR refresh_claim_expires_at < ?)`,
  ).bind(claimId, claimExpiresIso, nowIso).run();

  if (claim.meta.changes !== 1) return { refreshed: false };

  try {
    const row = await db.prepare(
      `SELECT encrypted_tokens, token_revision FROM myob_production_connection WHERE singleton_id = 1 AND refresh_claim_id = ?`,
    ).bind(claimId).first<{ encrypted_tokens: string | null; token_revision: number }>();
    if (!row || !row.encrypted_tokens) return { refreshed: false };
    const tokens = await decryptProductionTokens(config.encryptionKeyMaterial, company.companyGuid, row.encrypted_tokens);
    const next = await refreshFn(tokens.refresh_token);
    if (!next || typeof next.access_token !== 'string' || !next.access_token.trim() ||
        typeof next.refresh_token !== 'string' || !next.refresh_token.trim() ||
        typeof next.expires_in !== 'number' || !Number.isFinite(next.expires_in) || next.expires_in <= 0 ||
        typeof next.scope !== 'string' || !next.scope.trim()) {
      throw new ProductionMyobError('INVALID_TOKEN_RESPONSE', 502, 'MYOB refresh response missing required fields or scopes.');
    }
    assertValidProductionScopes(next.scope.split(/\s+/));
    const sealed = await encryptProductionTokens(config.encryptionKeyMaterial, company.companyGuid, {
      access_token: next.access_token,
      refresh_token: next.refresh_token,
    });
    const expiresAtIso = new Date(nowMs + Math.max(60, next.expires_in) * 1000).toISOString();
    const updated = await db.prepare(
      `UPDATE myob_production_connection
       SET encrypted_tokens = ?, token_expires_at = ?, token_revision = ?, connection_status = 'CONNECTED',
           refresh_claim_id = NULL, refresh_claim_expires_at = NULL, updated_by = ?, updated_at = ?
       WHERE singleton_id = 1 AND refresh_claim_id = ? AND token_revision = ?`,
    ).bind(sealed, expiresAtIso, row.token_revision + 1, actorUserId, nowIso, claimId, row.token_revision).run();
    if (updated.meta.changes !== 1) {
      throw new ProductionMyobError('REFRESH_REVISION_CONFLICT', 409, 'Token revision changed during refresh.');
    }
    return { refreshed: true };
  } catch (err) {
    const isDefinitiveAuthError = err instanceof ProductionMyobError && (err.status === 400 || err.status === 401 || err.status === 403);
    if (isDefinitiveAuthError) {
      await db.prepare(
        `UPDATE myob_production_connection
         SET encrypted_tokens = NULL, token_revision = token_revision + 1, connection_status = 'REAUTH_REQUIRED',
             refresh_claim_id = NULL, refresh_claim_expires_at = NULL, updated_by = ?, updated_at = ?
         WHERE singleton_id = 1 AND refresh_claim_id = ?`,
      ).bind(actorUserId, nowIso, claimId).run();
    } else {
      await db.prepare(
        `UPDATE myob_production_connection
         SET connection_status = 'CONNECTED', refresh_claim_id = NULL, refresh_claim_expires_at = NULL,
             updated_by = ?, updated_at = ?
         WHERE singleton_id = 1 AND refresh_claim_id = ?`,
      ).bind(actorUserId, nowIso, claimId).run();
    }
    throw err;
  }
}

export function createProductionMyobReadTransport(
  db: D1Database,
  config: ValidatedProductionOAuthConfig,
  workspaceId: string,
  actorUserId: string,
  refreshTokenFn?: (refreshToken: string) => Promise<ProductionTokenResponse>,
  urls?: { oauthBaseUrl?: string; apiBaseUrl?: string },
) {
  const oauthBaseUrl = urls?.oauthBaseUrl ?? 'https://secure.myob.com';
  const apiBaseUrl = urls?.apiBaseUrl ?? 'https://api.myob.com';
  const doRefresh = refreshTokenFn ?? (async (refreshToken: string) => {
    const res = await fetch(`${oauthBaseUrl}/oauth2/v1/authorize`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ProductionMyobError('TOKEN_REFRESH_REDIRECT', 502, 'MYOB token refresh redirected unexpectedly.');
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new ProductionMyobError('TOKEN_REFRESH_REJECTED', res.status, 'MYOB refresh token rejected.');
    }
    if (!res.ok) throw new ProductionMyobError('TOKEN_REFRESH_FAILED', 502, 'MYOB token refresh failed.');
    return res.json() as Promise<ProductionTokenResponse>;
  });

  async function fetchWithAutoRefresh(path: string, nowMs = Date.now(), fetchFn: typeof fetch = fetch): Promise<Response> {
    const validPath = path === '/Company' || path === '/Contact/Customer?$top=1' ||
      path === '/GeneralLedger/Account?$top=1000' || path === '/GeneralLedger/TaxCode' ||
      /^\/Contact\/Customer\/[\da-f-]{36}$/i.test(path);
    if (!validPath) throw new ProductionMyobError('PROVIDER_READ_NOT_ALLOWED', 403, 'This MYOB read path is not allowlisted.');
    const company = await loadProductionCompanyIdentity(db);
    if (!company) throw new ProductionMyobError('COMPANY_IDENTITY_NOT_CONFIGURED', 409, 'Production company identity is not configured.');
    const grant = await db.prepare(
      `SELECT enabled FROM accounting_production_workspaces WHERE workspace_id = ? AND enabled = 1`,
    ).bind(workspaceId).first<{ enabled: number }>();
    if (!grant) {
      throw new ProductionMyobError('WORKSPACE_NOT_GRANTED', 403, 'Workspace grant is not active in D1.');
    }
    const row = await db.prepare(
      `SELECT encrypted_tokens, token_expires_at, connection_status FROM myob_production_connection WHERE singleton_id = 1`,
    ).first<{ encrypted_tokens: string | null; token_expires_at: string | null; connection_status: string }>();
    if (!row || !row.encrypted_tokens || row.connection_status === 'REAUTH_REQUIRED') {
      throw new ProductionMyobError('REAUTH_REQUIRED', 409, 'Production MYOB connection requires Super Admin authorization.');
    }
    const nowIso = new Date(nowMs).toISOString();
    if (row.token_expires_at && row.token_expires_at <= nowIso) {
      await refreshProductionTokenClaimLocked(db, config, actorUserId, doRefresh, nowMs);
    }
    const latest = await db.prepare(
      `SELECT encrypted_tokens FROM myob_production_connection WHERE singleton_id = 1`,
    ).first<{ encrypted_tokens: string | null }>();
    if (!latest?.encrypted_tokens) {
      throw new ProductionMyobError('REAUTH_REQUIRED', 409, 'Production MYOB connection requires Super Admin authorization.');
    }
    const tokens = await decryptProductionTokens(config.encryptionKeyMaterial, company.companyGuid, latest.encrypted_tokens);
    const res = await fetchFn(`${apiBaseUrl}/accountright/${company.companyGuid}${path}`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'x-myobapi-key': config.clientId, 'x-myobapi-version': 'v2' },
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ProductionMyobError('PROVIDER_READ_REDIRECT', 502, 'MYOB read request redirected unexpectedly.');
    }
    return res;
  }

  return { fetchWithAutoRefresh };
}

export function createProductionReadOnlyProvider(
  db: D1Database,
  config: ValidatedProductionOAuthConfig | null,
  _workspaceId: string,
  _actorUserId: string,
): AccountingInvoiceProvider {
  return {
    mode: 'production',
    async createInvoice() {
      return { kind: 'rejected', code: 'WRITE_DISABLED' };
    },
    async lookupInvoice() {
      if (!config) return { kind: 'rejected', code: 'DISCONNECTED' };
      return { kind: 'rejected', code: 'WRITE_DISABLED' };
    },
  };
}
