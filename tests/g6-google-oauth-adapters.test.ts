import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleOAuthAdapters } from '../backend/modules/integrations/googleOAuthAdapters.ts';

const calendarServiceScope = 'https://www.googleapis.com/auth/calendar.events.owned';
const gmailServiceScope = 'https://www.googleapis.com/auth/gmail.send';
const identityScope = 'openid';
const calendarRedirect = 'https://cabms.invalid/calendar/callback';
const gmailRedirect = 'https://cabms.invalid/gmail/callback';
const clientId = 'synthetic-client';
const clientSecret = 'synthetic-secret';

function adapters(transport: typeof fetch = fetch) {
  return createGoogleOAuthAdapters({
    ENVIRONMENT: 'test',
    GOOGLE_OAUTH_CLIENT_ID: clientId,
    GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
    GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST: `${calendarRedirect},${gmailRedirect}`,
    GOOGLE_CALENDAR_OAUTH_REDIRECT_URI: calendarRedirect,
    GOOGLE_GMAIL_OAUTH_REDIRECT_URI: gmailRedirect,
    GOOGLE_CALENDAR_OAUTH_SCOPE: calendarServiceScope,
  } as never, transport);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Google OAuth adapters (synthetic transport only)', () => {
  it('adds openid as the minimum identity scope without changing provider service scopes', async () => {
    const result = adapters(async () => { throw new Error('URL generation must not call transport'); });
    assert.deepEqual(result.google_calendar?.requiredScopes, [identityScope, calendarServiceScope]);
    assert.deepEqual(result.gmail?.requiredScopes, [identityScope, gmailServiceScope]);

    for (const [provider, redirectUri] of [['gmail', gmailRedirect], ['google_calendar', calendarRedirect]] as const) {
      const adapter = result[provider]!;
      const url = new URL(await adapter.authorizationUrl({
        state: 'opaque-state-exact', codeChallenge: 'pkce-challenge-exact', redirectUri, scopes: adapter.requiredScopes,
      }));
      assert.equal(url.searchParams.get('state'), 'opaque-state-exact');
      assert.equal(url.searchParams.get('code_challenge'), 'pkce-challenge-exact');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
      assert.equal(url.searchParams.get('scope'), adapter.requiredScopes.join(' '));
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('access_type'), 'offline');
    }
  });

  it('exchanges a code using the configured callback and verifier, then resolves only stable sub identity', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/token')) return jsonResponse({
        access_token: 'synthetic-access', refresh_token: 'synthetic-refresh',
        scope: `${identityScope} ${gmailServiceScope}`,
      });
      if (url.endsWith('/userinfo')) {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-access');
        return jsonResponse({ sub: 'stable-provider-subject', email: 'not-used@example.invalid' });
      }
      throw new Error(`unexpected synthetic URL: ${url}`);
    };
    const adapter = adapters(transport).gmail!;
    const exchanged = await adapter.exchange({ code: 'synthetic-code', codeVerifier: 'synthetic-verifier', redirectUri: gmailRedirect });
    assert.deepEqual(exchanged, {
      accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
      scopes: [identityScope, gmailServiceScope], providerAccountId: 'stable-provider-subject',
    });
    assert.equal(calls.length, 2);
    const tokenRequest = calls[0]!;
    assert.equal(tokenRequest.url, 'https://oauth2.googleapis.com/token');
    assert.equal(tokenRequest.init?.method, 'POST');
    const tokenForm = new URLSearchParams(tokenRequest.init?.body as URLSearchParams);
    assert.equal(tokenForm.get('grant_type'), 'authorization_code');
    assert.equal(tokenForm.get('code'), 'synthetic-code');
    assert.equal(tokenForm.get('code_verifier'), 'synthetic-verifier');
    assert.equal(tokenForm.get('redirect_uri'), gmailRedirect);
    assert.equal(tokenForm.get('client_id'), clientId);
    assert.equal(tokenForm.get('client_secret'), clientSecret);
    assert.equal(tokenRequest.init?.redirect, 'manual');
    assert.equal(calls[1]?.init?.redirect, 'manual');
    await assert.rejects(adapter.exchange({ code: 'synthetic-code', codeVerifier: 'synthetic-verifier', redirectUri: calendarRedirect }), /redirect mismatch/);
  });

  it('refreshes through the same grant without requiring Google to return a replacement refresh token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/token')) return jsonResponse({ access_token: 'synthetic-refreshed-access', scope: `${identityScope} ${calendarServiceScope}` });
      if (url.endsWith('/userinfo')) return jsonResponse({ sub: 'stable-calendar-subject' });
      throw new Error(`unexpected synthetic URL: ${url}`);
    };
    const adapter = adapters(transport).google_calendar!;
    const refreshed = await adapter.refresh!({ refreshToken: 'synthetic-existing-refresh' });
    assert.deepEqual(refreshed, {
      accessToken: 'synthetic-refreshed-access', scopes: [identityScope, calendarServiceScope],
      providerAccountId: 'stable-calendar-subject',
    });
    const form = new URLSearchParams(calls[0]?.init?.body as URLSearchParams);
    assert.equal(form.get('grant_type'), 'refresh_token');
    assert.equal(form.get('refresh_token'), 'synthetic-existing-refresh');
    assert.equal(form.get('client_id'), clientId);
    assert.equal(form.get('client_secret'), clientSecret);
  });

  it('distinguishes an omitted refresh token from malformed present values', async () => {
    for (const refreshToken of [null, '', '   ', {}, 42, false]) {
      const adapter = adapters(async (input) => String(input).endsWith('/token')
        ? jsonResponse({ access_token: 'synthetic-access', refresh_token: refreshToken, scope: `${identityScope} ${gmailServiceScope}` })
        : jsonResponse({ sub: 'stable-gmail-subject' })).gmail!;
      await assert.rejects(adapter.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /response invalid/);
    }
    const omitted = adapters(async (input) => String(input).endsWith('/token')
      ? jsonResponse({ access_token: 'synthetic-access', scope: `${identityScope} ${gmailServiceScope}` })
      : jsonResponse({ sub: 'stable-gmail-subject' })).gmail!;
    const result = await omitted.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect });
    assert.equal(Object.hasOwn(result, 'refreshToken'), false);
  });

  it('rejects omitted, malformed, missing, narrowed, extra, and duplicate granted scopes', async () => {
    const invalidScopes: unknown[] = [undefined, null, {}, `${identityScope}`, `${identityScope} ${gmailServiceScope} email`,
      `${identityScope} ${identityScope} ${gmailServiceScope}`, ''];
    for (const scope of invalidScopes) {
      const adapter = adapters(async (input) => String(input).endsWith('/token')
        ? jsonResponse({ access_token: 'synthetic-access', scope })
        : jsonResponse({ sub: 'stable-gmail-subject' })).gmail!;
      await assert.rejects(adapter.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /response invalid|scopes mismatch/);
    }
  });

  it('fails closed on missing configuration, redirect, scope, token, transport, or identity errors', async () => {
    assert.deepEqual(createGoogleOAuthAdapters({ ENVIRONMENT: 'test' } as never), {});
    assert.deepEqual(createGoogleOAuthAdapters({
      ENVIRONMENT: 'test', GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
      GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST: gmailRedirect,
      GOOGLE_GMAIL_OAUTH_REDIRECT_URI: 'https://cabms.invalid/gmail/callback#fragment',
    } as never), {});
    assert.deepEqual(createGoogleOAuthAdapters({
      ENVIRONMENT: 'test', GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
      GOOGLE_GMAIL_OAUTH_REDIRECT_URI: gmailRedirect,
    } as never), {}, 'a configured callback cannot authorize itself without the explicit exact-URL allowlist');
    assert.deepEqual(createGoogleOAuthAdapters({
      ENVIRONMENT: 'test', GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
      GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST: 'https://attacker.invalid/callback',
      GOOGLE_GMAIL_OAUTH_REDIRECT_URI: gmailRedirect,
    } as never), {}, 'an arbitrary configured HTTPS host is rejected unless that exact URI is allowlisted');

    const wrongScopes = adapters(async (input) => String(input).endsWith('/token')
      ? jsonResponse({ access_token: 'synthetic-access', scope: gmailServiceScope })
      : jsonResponse({ sub: 'synthetic-sub' }));
    await assert.rejects(wrongScopes.gmail!.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /scopes mismatch/);

    const emptySub = adapters(async (input) => String(input).endsWith('/token')
      ? jsonResponse({ access_token: 'synthetic-access', scope: `${identityScope} ${gmailServiceScope}` })
      : jsonResponse({ sub: '' }));
    await assert.rejects(emptySub.gmail!.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /identity invalid/);

    const redirectResponse = adapters(async () => new Response(null, { status: 302, headers: { Location: 'https://attacker.invalid/' } }));
    await assert.rejects(redirectResponse.gmail!.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /token exchange failed/);

    const transportFailure = adapters(async () => { throw new Error('synthetic network failure'); });
    await assert.rejects(transportFailure.gmail!.exchange({ code: 'c', codeVerifier: 'v', redirectUri: gmailRedirect }), /synthetic network failure/);
  });
});
