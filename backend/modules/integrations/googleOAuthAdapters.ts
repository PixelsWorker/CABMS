import type { Env } from '../../types.ts';
import type { IntegrationRuntime, OAuthAdapter } from '../../workers/routes/integrations.ts';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const IDENTITY_SCOPE = 'openid';
const CALENDAR_SCOPE_ALLOWLIST = new Set([
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.events',
]);
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

type GoogleProvider = 'google_calendar' | 'gmail';
type TokenResult = { access_token?: unknown; refresh_token?: unknown; scope?: unknown };

function configuredRedirect(value: string | undefined, allowlist: ReadonlySet<string>): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash
      && url.toString() === value && allowlist.has(value) ? value : null;
  } catch { return null; }
}

function createAdapter(provider: GoogleProvider, clientId: string, clientSecret: string,
  redirectUri: string, scopes: readonly string[], transport: typeof fetch): OAuthAdapter {
  const configDigest = `google-oauth-v1:${provider}:${clientId}:${redirectUri}:${[...scopes].sort().join(' ')}`;
  const callTokenEndpoint = async (form: URLSearchParams): Promise<{ accessToken: string; refreshToken?: string; scopes: readonly string[]; providerAccountId: string }> => {
    const response = await transport(TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) throw new Error('Google OAuth token exchange failed');
    const payload = await response.json() as TokenResult;
    if (Object.hasOwn(payload, 'refresh_token') && (typeof payload.refresh_token !== 'string' || !payload.refresh_token.trim())) {
      throw new Error('Google OAuth response invalid');
    }
    if (typeof payload.access_token !== 'string' || !payload.access_token || typeof payload.scope !== 'string') throw new Error('Google OAuth response invalid');
    const grantedScopes = payload.scope.split(/\s+/).filter(Boolean);
    if (new Set(grantedScopes).size !== grantedScopes.length || JSON.stringify([...grantedScopes].sort()) !== JSON.stringify([...scopes].sort())) throw new Error('Google OAuth scopes mismatch');
    const profileResponse = await transport(USERINFO_URL, {
      headers: { Authorization: `Bearer ${payload.access_token}` }, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    if (!profileResponse.ok || profileResponse.type === 'opaqueredirect' || (profileResponse.status >= 300 && profileResponse.status < 400)) throw new Error('Google OAuth identity lookup failed');
    const profile = await profileResponse.json() as { sub?: unknown };
    if (typeof profile.sub !== 'string' || !profile.sub) throw new Error('Google OAuth identity invalid');
    return { accessToken: payload.access_token, ...(typeof payload.refresh_token === 'string' ? { refreshToken: payload.refresh_token } : {}), scopes: grantedScopes, providerAccountId: profile.sub };
  };
  return {
    provider, redirectUri, requiredScopes: scopes, configDigest, simulated: false,
    authorizationUrl: async ({ state, codeChallenge, redirectUri: callback, scopes: requested }) => {
      if (callback !== redirectUri || JSON.stringify([...requested].sort()) !== JSON.stringify([...scopes].sort())) throw new Error('Google OAuth request configuration mismatch');
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '),
        state, code_challenge: codeChallenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' }).toString();
      return url.toString();
    },
    exchange: async ({ code, codeVerifier, redirectUri: callback }) => {
      if (callback !== redirectUri) throw new Error('Google OAuth redirect mismatch');
      return callTokenEndpoint(new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: codeVerifier,
        redirect_uri: redirectUri, grant_type: 'authorization_code' }));
    },
    refresh: async ({ refreshToken }) => callTokenEndpoint(new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
      refresh_token: refreshToken, grant_type: 'refresh_token' })),
  };
}

/** Build only explicitly configured adapters. This factory never reads or resolves vault keys. */
export function createGoogleOAuthAdapters(env: Env, transport: typeof fetch = fetch): Partial<Record<GoogleProvider, OAuthAdapter>> {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return {};
  const redirectAllowlist = new Set((env.GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST ?? '').split(',').map(value => value.trim()).filter(Boolean));
  const adapters: Partial<Record<GoogleProvider, OAuthAdapter>> = {};
  const calendarRedirect = configuredRedirect(env.GOOGLE_CALENDAR_OAUTH_REDIRECT_URI, redirectAllowlist);
  const calendarScope = env.GOOGLE_CALENDAR_OAUTH_SCOPE?.trim();
  if (calendarRedirect && calendarScope && CALENDAR_SCOPE_ALLOWLIST.has(calendarScope)) {
    adapters.google_calendar = createAdapter('google_calendar', clientId, clientSecret, calendarRedirect, [IDENTITY_SCOPE, calendarScope], transport);
  }
  const gmailRedirect = configuredRedirect(env.GOOGLE_GMAIL_OAUTH_REDIRECT_URI, redirectAllowlist);
  if (gmailRedirect) adapters.gmail = createAdapter('gmail', clientId, clientSecret, gmailRedirect, [IDENTITY_SCOPE, GMAIL_SCOPE], transport);
  return adapters;
}

/** Production adapter wiring only; vault remains unavailable until a reviewed key binding is supplied. */
export function createProductionIntegrationRuntime(env: Env): IntegrationRuntime {
  return { oauthAdapters: createGoogleOAuthAdapters(env) };
}
