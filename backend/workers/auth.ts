/**
 * CABMS Server-Side Identity and Authorization Verification
 *
 * Implements:
 * - Cryptographic signature and claims verification for Firebase ID tokens (RS256 via Web Crypto API)
 * - No synthetic credential or injected-key configuration in deployable authentication
 * - Mandatory email_verified check before any approved email-based identity linking
 * - Server-owned membership and role resolution via Cloudflare D1
 */

import { D1Database } from '../db/d1.ts';
import { AuthContext, WorkspaceAuthContext, Env } from '../types.ts';
import { approvedMembership } from './privilegedApproval.ts';

export interface DecodedToken {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  exp: number;
  iat: number;
  authTime: number;
  iss: string;
  aud?: string;
}

type AuthRejectReason = 'missing_bearer' | 'malformed_bearer' | 'synthetic_token_rejected' | 'project_not_configured' |
  'firebase_environment_mismatch' |
  'token_structure_invalid' | 'token_header_invalid' | 'token_payload_invalid' | 'token_time_invalid' |
  'firebase_provider_claim_invalid' | 'firebase_project_audience_mismatch' | 'firebase_project_issuer_mismatch' |
  'firebase_subject_invalid' | 'signing_key_unknown' | 'token_signature_invalid' | 'email_unverified' |
  'token_revoked' | 'account_disabled' | 'identity_mapping_missing' | 'user_inactive';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export class AuthenticationUnavailable extends Error {
  constructor(message: string, readonly category: AuthenticationFailureCategory = 'provider_unavailable') { super(message); }
}

type AuthenticationProviderStage = 'google_jwks' | 'firebase_accounts_lookup';
type AuthenticationFailureCategory = 'timeout' | 'network_error' | 'provider_unavailable' | 'provider_auth_rejected' | 'invalid_provider_response' | 'configuration_error';
type AuthRequestDiagnostics = { requestId: string; route: 'auth/me' | 'myob/status' | 'api' };
const requestDiagnostics = new WeakMap<Request, AuthRequestDiagnostics>();

function safeFailureCategory(error: unknown): AuthenticationFailureCategory {
  if (error instanceof AuthenticationUnavailable) return error.category;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  if (error instanceof Error && error.message === 'Invalid key response') return 'invalid_provider_response';
  if (error instanceof Error && error.message.startsWith('Failed to fetch Google JWKS:')) return 'provider_unavailable';
  return 'network_error';
}

function logProviderFailure(diagnostics: AuthRequestDiagnostics | undefined, stage: AuthenticationProviderStage,
  category: AuthenticationFailureCategory, startedAt: number): void {
  if (!diagnostics || !/^req_[0-9a-f-]{36}$/.test(diagnostics.requestId)) return;
  console.warn(JSON.stringify({ event: 'FIREBASE_VERIFICATION_PROVIDER_FAILURE', request_id: diagnostics.requestId,
    route: diagnostics.route, stage, category, duration_ms: Math.max(0, Date.now() - startedAt) }));
}

function base64UrlToUint8Array(base64Url: string): Uint8Array {
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = base64.length % 4;
  const padded = pad ? base64 + '='.repeat(4 - pad) : base64;
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Each service owns its transport, JWKS cache and in-flight refresh. */
export function createAuthenticationService(transport: typeof fetch) {
  let cachedJwks: { keys: Record<string, JsonWebKey>; expiresAt: number } | null = null;
  let pendingJwks: Promise<Record<string, JsonWebKey>> | null = null;
  let lastUnknownKidRefresh = 0;
  let unknownKidRefreshFailed = false;
  async function getGoogleJwks(force = false): Promise<Record<string, JsonWebKey>> {
  const now = Date.now();
  if (!force && cachedJwks && cachedJwks.expiresAt > now) {
    return cachedJwks.keys;
  }
  if (!pendingJwks) {
    pendingJwks = fetchGoogleJwks()
      .catch((error: unknown) => { throw new AuthenticationUnavailable('Identity verification is temporarily unavailable', safeFailureCategory(error)); })
      .finally(() => { pendingJwks = null; });
  }
  return pendingJwks;
}

async function fetchGoogleJwks(): Promise<Record<string, JsonWebKey>> {
  const now = Date.now();

  const res = await transport(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google JWKS: ${res.status}`);
  }

  let maxAge = 3600;
  const cacheControl = res.headers.get('Cache-Control');
  if (cacheControl) {
    const match = /max-age=(\d+)/i.exec(cacheControl);
    if (match) {
      maxAge = Math.min(86400, parseInt(match[1], 10));
    }
  }

  const body = (await res.json()) as { keys: Array<JsonWebKey & { kid: string }> };
  if (!Array.isArray(body?.keys) || !body.keys.length) throw new Error('Invalid key response');
  const map: Record<string, JsonWebKey> = {};
  for (const k of body.keys) {
    if (k.kid) {
      map[k.kid] = k;
    }
  }

  cachedJwks = { keys: map, expiresAt: now + maxAge * 1000 };
  unknownKidRefreshFailed = false;
  return map;
}

/**
 * Verifies a real Firebase ID token against Google's public JWKS using standard Web Crypto API.
 */
async function verifyFirebaseToken(
  token: string,
  projectId: string,
  onReject?: (reason: AuthRejectReason) => void,
  onProviderFailure?: (stage: AuthenticationProviderStage, category: AuthenticationFailureCategory, startedAt: number) => void,
): Promise<DecodedToken | null> {
  const reject = (reason: AuthRejectReason): null => { onReject?.(reason); return null; };
  if (!projectId || !token || typeof token !== 'string') {
    return reject('project_not_configured');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return reject('token_structure_invalid');
  }

  const [headerB64, payloadB64, sigB64] = parts;

  // 1. Parse header
  let header: { alg?: string; kid?: string };
  try {
    const headerJson = new TextDecoder().decode(base64UrlToUint8Array(headerB64));
    header = JSON.parse(headerJson);
  } catch {
    return reject('token_header_invalid');
  }

  if (!header || typeof header !== 'object' || Array.isArray(header) || header.alg !== 'RS256' || !header.kid || typeof header.kid !== 'string') {
    return reject('token_header_invalid'); // Must be RS256 with key ID
  }

  // 2. Parse payload
  let payload: Record<string, unknown>;
  try {
    const payloadJson = new TextDecoder().decode(base64UrlToUint8Array(payloadB64));
    payload = JSON.parse(payloadJson);
  } catch {
    return reject('token_payload_invalid');
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return reject('token_payload_invalid');
  }

  const nowSec = Math.floor(Date.now() / 1000);

  // Expiration check: exp must be integer in the future
  if (typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp) || payload.exp <= 0 || payload.exp <= nowSec) {
    return reject('token_time_invalid');
  }

  // Issued at check: iat must be in the past (allow 300s clock skew)
  if (typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat) || payload.iat <= 0 || payload.iat > nowSec + 300) {
    return reject('token_time_invalid');
  }

  // Auth time check
  if (typeof payload.auth_time !== 'number' || !Number.isSafeInteger(payload.auth_time) || payload.auth_time <= 0 || payload.auth_time > nowSec + 300) {
    return reject('token_time_invalid');
  }
  if (payload.auth_time > payload.iat || payload.iat >= payload.exp) return reject('token_time_invalid');

  const firebase = payload.firebase as { sign_in_provider?: unknown } | undefined;
  if (!firebase || firebase.sign_in_provider !== 'google.com') return reject('firebase_provider_claim_invalid');

  // Audience check: must match Firebase Project ID
  if (payload.aud !== projectId) {
    return reject('firebase_project_audience_mismatch');
  }

  // Issuer check: must strictly match https://securetoken.google.com/<projectId>
  const expectedIss = `https://securetoken.google.com/${projectId}`;
  if (payload.iss !== expectedIss) {
    return reject('firebase_project_issuer_mismatch');
  }

  // Subject check: must be non-empty string <= 128 characters
  const sub = payload.sub;
  if (typeof sub !== 'string' || !sub.trim() || sub.length > 128) {
    return reject('firebase_subject_invalid');
  }

  // 3. Cryptographic signature check
  try {
    const hadCurrentCache = !!cachedJwks && cachedJwks.expiresAt > Date.now();
    const loadJwks = async (force = false) => {
      const startedAt = Date.now();
      try { return await getGoogleJwks(force); }
      catch (error) {
        onProviderFailure?.('google_jwks', safeFailureCategory(error), startedAt);
        throw error;
      }
    };
    const jwks = await loadJwks();
    let jwk = jwks[header.kid];
    if (!jwk && hadCurrentCache && (pendingJwks || Date.now() - lastUnknownKidRefresh >= (unknownKidRefreshFailed ? 5000 : 30000))) {
      if (!pendingJwks) lastUnknownKidRefresh = Date.now();
      try {
        const refreshed = await loadJwks(true);
        unknownKidRefreshFailed = false;
        jwk = refreshed[header.kid];
      } catch (error) {
        unknownKidRefreshFailed = true;
        throw error;
      }
    }
    if (!jwk && unknownKidRefreshFailed) throw new AuthenticationUnavailable('Identity verification is temporarily unavailable');
    if (!jwk) return reject('signing_key_unknown');

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = base64UrlToUint8Array(sigB64);

    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      signature as BufferSource,
      signedData
    );

    if (!valid) {
      return reject('token_signature_invalid');
    }
  } catch (error) {
    if (error instanceof AuthenticationUnavailable) throw error;
    return reject('token_signature_invalid');
  }

  return {
    uid: sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    exp: payload.exp as number,
    iat: payload.iat as number,
    authTime: payload.auth_time as number,
    iss: payload.iss as string,
    aud: payload.aud as string,
  };
}

/**
 * Validates request Bearer token.
 * Synthetic test tokens are always rejected. Tests mock network transport outside this module.
 */
async function decodeAndValidateToken(
  token: string,
  env?: Env,
  onReject?: (reason: AuthRejectReason) => void,
  onProviderFailure?: (stage: AuthenticationProviderStage, category: AuthenticationFailureCategory, startedAt: number) => void,
): Promise<DecodedToken | null> {
  if (!token || typeof token !== 'string') {
    onReject?.('malformed_bearer');
    return null;
  }

  // Test credentials never enter the deployable verification path.
  if (token.startsWith('test-token:')) { onReject?.('synthetic_token_rejected'); return null; }

  // Real tokens: fail closed if Firebase project ID is missing
  if (!env?.FIREBASE_PROJECT_ID) {
    onReject?.('project_not_configured');
    return null;
  }

  return verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID, onReject, onProviderFailure);
}

type FirebaseLookupUser = { localId?: string; disabled?: boolean; validSince?: string };
type FirebaseLookupOutcome =
  | { ok: true; user: FirebaseLookupUser }
  | { ok: false; reason: 'TOKEN_REVOKED' };

const ACCOUNT_LOOKUP_TIMEOUT_MS = 8000;
const ACCOUNT_LOOKUP_MAX_ATTEMPTS = 2;
const ACCOUNT_LOOKUP_RETRY_DELAY_MS = 100;
const inFlightAccountLookups = new Map<string, Promise<FirebaseLookupOutcome>>();

async function executeFirebaseAccountLookup(token: string, apiKey: string): Promise<FirebaseLookupOutcome> {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`;
  for (let attempt = 1; attempt <= ACCOUNT_LOOKUP_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await transport(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
        signal: AbortSignal.timeout(ACCOUNT_LOOKUP_TIMEOUT_MS),
      });
      if (res.status >= 500 || res.status === 429) {
        if (attempt < ACCOUNT_LOOKUP_MAX_ATTEMPTS) {
          await new Promise(resolve => setTimeout(resolve, ACCOUNT_LOOKUP_RETRY_DELAY_MS));
          continue;
        }
        throw new AuthenticationUnavailable('Identity provider verification temporarily unavailable', 'provider_unavailable');
      }
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new AuthenticationUnavailable('Firebase Identity Toolkit authentication failed', 'provider_auth_rejected');
        }
        try {
          const errJson = (await res.json()) as { error?: { message?: string } };
          const msg = errJson.error?.message;
          if (msg && (msg.startsWith('API_KEY_') || msg === 'PROJECT_NOT_FOUND')) {
            throw new AuthenticationUnavailable('Firebase configuration error', 'configuration_error');
          }
          if (msg === 'INVALID_ID_TOKEN' || msg === 'USER_NOT_FOUND' || msg === 'TOKEN_EXPIRED') {
            return { ok: false, reason: 'TOKEN_REVOKED' };
          }
        } catch (parseErr) {
          if (parseErr instanceof AuthenticationUnavailable) throw parseErr;
        }
        return { ok: false, reason: 'TOKEN_REVOKED' };
      }
      const data = (await res.json()) as { users?: FirebaseLookupUser[] };
      const user = data.users?.[0];
      if (!user || typeof user !== 'object') {
        return { ok: false, reason: 'TOKEN_REVOKED' };
      }
      return { ok: true, user };
    } catch (err) {
      if (err instanceof AuthenticationUnavailable) throw err;
      if (attempt < ACCOUNT_LOOKUP_MAX_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, ACCOUNT_LOOKUP_RETRY_DELAY_MS));
        continue;
      }
      throw new AuthenticationUnavailable('Account status verification unavailable', safeFailureCategory(err));
    }
  }
  throw new AuthenticationUnavailable('Account status verification unavailable', 'provider_unavailable');
}

function lookupFirebaseAccountDeduplicated(token: string, apiKey: string): Promise<FirebaseLookupOutcome> {
  const cacheKey = `${apiKey}:${token}`;
  const existing = inFlightAccountLookups.get(cacheKey);
  if (existing) return existing;

  const promise = executeFirebaseAccountLookup(token, apiKey).finally(() => {
    inFlightAccountLookups.delete(cacheKey);
  });
  inFlightAccountLookups.set(cacheKey, promise);
  return promise;
}

/**
 * Verifies live account status and token revocation against Google Identity Toolkit.
 * Compares auth_time against validSince to enforce revokeRefreshTokens().
 * Fail-closed on write operations if external Identity verification fails.
 */
async function checkFirebaseAccountStatus(
  token: string,
  authTime: number,
  apiKey: string,
  expectedUid?: string,
): Promise<{ valid: boolean; reason?: 'TOKEN_REVOKED' | 'ACCOUNT_DISABLED' }> {
  const outcome = await lookupFirebaseAccountDeduplicated(token, apiKey);
  if (!outcome.ok) {
    return { valid: false, reason: outcome.reason };
  }
  const { user } = outcome;
  if (expectedUid && (!user.localId || user.localId !== expectedUid)) {
    return { valid: false, reason: 'TOKEN_REVOKED' };
  }
  if (user.disabled === true) {
    return { valid: false, reason: 'ACCOUNT_DISABLED' };
  }
  if (user.validSince !== undefined) {
    if (typeof user.validSince !== 'string' || !/^\d+$/.test(user.validSince)) {
      throw new AuthenticationUnavailable('Malformed validSince timestamp from identity provider', 'invalid_provider_response');
    }
    const validSinceSec = parseInt(user.validSince, 10);
    if (!Number.isSafeInteger(validSinceSec) || validSinceSec <= 0) {
      throw new AuthenticationUnavailable('Invalid validSince timestamp from identity provider', 'invalid_provider_response');
    }
    if (authTime < validSinceSec) {
      return { valid: false, reason: 'TOKEN_REVOKED' };
    }
  }
  return { valid: true };
}

/**
 * Resolves trusted internal CABMS user from request headers.
 */
async function authenticateRequest(
  db: D1Database,
  request: Request,
  env?: Env,
  diagnostic?: AuthRequestDiagnostics
): Promise<AuthContext | null> {
  const requestDiagnostic = diagnostic ?? requestDiagnostics.get(request);
  const reject = (reason: AuthRejectReason) => {
    if (requestDiagnostic && /^req_[0-9a-f-]{36}$/.test(requestDiagnostic.requestId)) {
      console.info(JSON.stringify({
        event: 'AUTHENTICATION_REJECTED', request_id: requestDiagnostic.requestId,
        route: requestDiagnostic.route, reason,
        authorization_header_present: request.headers.has('Authorization'),
      }));
    }
    return null;
  };
  const accept = (auth: AuthContext): AuthContext => {
    if (requestDiagnostic && /^req_[0-9a-f-]{36}$/.test(requestDiagnostic.requestId)) {
      console.info(JSON.stringify({
        event: 'AUTHENTICATION_ACCEPTED', request_id: requestDiagnostic.requestId,
        route: requestDiagnostic.route, authorization_header_present: request.headers.has('Authorization'),
      }));
    }
    return auth;
  };
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) return reject('missing_bearer');
  if (!authHeader.startsWith('Bearer ')) return reject('malformed_bearer');

  const token = authHeader.substring(7).trim();
  if (!token) return reject('malformed_bearer');
  let tokenRejectReason: AuthRejectReason | undefined;
  const decoded = await decodeAndValidateToken(token, env, reason => { tokenRejectReason = reason; },
    (stage, category, startedAt) => logProviderFailure(requestDiagnostic, stage, category, startedAt));
  if (!decoded) return reject(tokenRejectReason ?? 'token_structure_invalid');
  if (!decoded.emailVerified) return reject('email_unverified');

  if (!env?.FIREBASE_PROJECT_ID || decoded.aud !== env.FIREBASE_PROJECT_ID) return reject('firebase_environment_mismatch');
  const pinnedProject = await db.prepare('SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1')
    .first<{firebase_project_id:string}>();
  if (!pinnedProject || pinnedProject.firebase_project_id !== env.FIREBASE_PROJECT_ID) return reject('firebase_environment_mismatch');

  // 0. Live provider account revocation & disabled check if API key configured (fail closed)
  if (env?.FIREBASE_API_KEY) {
    const startedAt = Date.now();
    let status: Awaited<ReturnType<typeof checkFirebaseAccountStatus>>;
    try { status = await checkFirebaseAccountStatus(token, decoded.authTime, env.FIREBASE_API_KEY, decoded.uid); }
    catch (error) {
      logProviderFailure(requestDiagnostic, 'firebase_accounts_lookup', safeFailureCategory(error), startedAt);
      throw error;
    }
    if (!status.valid) {
      return reject(status.reason === 'ACCOUNT_DISABLED' ? 'account_disabled' : 'token_revoked');
    }
  } else if (env?.ENVIRONMENT !== 'test') {
    // In staging/production environments, fail closed if FIREBASE_API_KEY is not configured
    throw new AuthenticationUnavailable('FIREBASE_API_KEY is required for live account status verification', 'configuration_error');
  }

  // 1. Find user from identity mappings
  const mappingStmt = db.prepare(
    'SELECT user_id FROM user_identity_mappings WHERE provider_id = ? AND provider_subject_id = ? AND firebase_project_id = ?'
  ).bind('firebase', decoded.uid, pinnedProject.firebase_project_id);

  const mapping = await mappingStmt.first<{ user_id: string }>();
  if (!mapping) return reject('identity_mapping_missing');
  const userId = mapping.user_id;

  // 2. Fetch user profile and verify active account status
  const userRow = await db.prepare(
    'SELECT id, email, display_name, disabled FROM users WHERE id = ?'
  ).bind(userId).first<{ id: string; email: string; display_name: string | null; disabled?: number }>();

  if (!userRow || userRow.disabled === 1) {
    return reject('user_inactive');
  }

  return accept({
    userId: userRow.id,
    email: userRow.email,
    displayName: userRow.display_name,
    providerId: 'firebase',
    providerSubjectId: decoded.uid,
  });
}

  const setRequestDiagnostics = (request: Request, requestId: string) => {
    if (/^req_[0-9a-f-]{36}$/.test(requestId)) requestDiagnostics.set(request, { requestId, route: 'api' });
  };
  return { getGoogleJwks, verifyFirebaseToken, decodeAndValidateToken, checkFirebaseAccountStatus, authenticateRequest, setRequestDiagnostics };
}

export type AuthenticationService = ReturnType<typeof createAuthenticationService>;
// The production transport delegates to the platform fetch; no key material comes from requests.
export const productionAuthenticationService = createAuthenticationService((input, init) => globalThis.fetch(input, init));
export const { getGoogleJwks, verifyFirebaseToken, decodeAndValidateToken, checkFirebaseAccountStatus, authenticateRequest } = productionAuthenticationService;

/**
 * Resolves user's membership and verified role within a specific workspace.
 */
export async function authorizeWorkspaceAccess(
  db: D1Database,
  workspaceId: string,
  auth: AuthContext
): Promise<WorkspaceAuthContext | null> {
  const membershipStmt = db.prepare(
    `SELECT wm.role FROM workspace_memberships wm
     JOIN users u ON u.id = wm.user_id AND u.disabled = 0
     JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
     WHERE wm.workspace_id = ? AND wm.user_id = ? AND im.provider_subject_id = ? AND ${approvedMembership}`
  ).bind(workspaceId, auth.userId, auth.providerSubjectId);

  const membership = await membershipStmt.first<{
    role: 'super_admin' | 'owner_admin' | 'office_staff' | 'technician';
  }>();

  if (!membership) {
    return null;
  }

  return {
    ...auth,
    workspaceId,
    role: membership.role,
  };
}
