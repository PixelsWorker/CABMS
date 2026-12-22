import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvedGmailSender, dispatchViaGoogleGmail, encodeGmailRawMessage, gmailLiveSendingEnabled, GmailProviderError } from '../backend/services/googleGmailAdapter.ts';

const scope = 'https://www.googleapis.com/auth/gmail.send';
const configured = {
  GOOGLE_OAUTH_CLIENT_ID: 'synthetic-oauth-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-oauth-secret',
  GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN: 'synthetic-gmail-refresh-token',
  GOOGLE_GMAIL_LIVE_ENABLED: 'true',
  GOOGLE_GMAIL_DELIVERY_SCHEMA_READY: 'true',
  GOOGLE_GMAIL_WORKSPACES_JSON: JSON.stringify({ solarcell: true }),
};
const message = { fromName: 'Solarcell Business Name', fromEmail: 'admin@solarcell.au', toEmail: 'recipient@example.invalid', subject: 'Synthetic quote reminder', bodyText: 'Synthetic content' };

test('Gmail adapter fails closed for missing config, disallowed workspace, sandbox mode and Calendar-only consent', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return Response.json({ access_token: 'unused', scope }); };
  assert.equal(gmailLiveSendingEnabled({} as never, 'solarcell'), false);
  const missing = await dispatchViaGoogleGmail({} as never, 'solarcell', message, transport);
  assert.equal(missing.status, 'FAILED'); assert.equal(missing.errorCode, 'GMAIL_NOT_CONFIGURED');
  const unauthorizedWorkspace = await dispatchViaGoogleGmail({ DB: {} as never, ...configured }, 'smart_home', message, transport);
  assert.equal(unauthorizedWorkspace.errorCode, 'GMAIL_NOT_CONFIGURED');
  const sandbox = await dispatchViaGoogleGmail({ DB: {} as never, ...configured, EMAIL_SANDBOX_ONLY: 'true' }, 'solarcell', message, transport);
  assert.equal(sandbox.errorCode, 'SANDBOX_ONLY');
  const noGmailScope: typeof fetch = async () => { calls++; return Response.json({ access_token: 'synthetic-access', scope: 'https://www.googleapis.com/auth/calendar.events' }); };
  const consent = await dispatchViaGoogleGmail({ DB: {} as never, ...configured }, 'solarcell', message, noGmailScope);
  assert.equal(consent.errorCode, 'GMAIL_SEND_CONSENT_REQUIRED');
  assert.equal(calls, 1, 'OAuth rejection does not proceed to Gmail message dispatch');
});

test('Gmail adapter preserves shared sender/workspace display name and classifies receipt uncertainty without exposing credentials', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const transport: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    if (String(input) === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access-token', scope });
    return Response.json({ id: 'synthetic-gmail-id' });
  };
  const result = await dispatchViaGoogleGmail({ DB: {} as never, ...configured }, 'solarcell', message, transport);
  assert.equal(result.status, 'SENT'); assert.equal(result.providerMessageId, 'synthetic-gmail-id');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[1].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(new Headers(calls[1].init?.headers).get('Authorization'), 'Bearer synthetic-access-token');
  const raw = JSON.parse(String(calls[1].init?.body)).raw as string;
  const decoded = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((raw.length + 3) % 4));
  assert.match(decoded, /From: "Solarcell Business Name" <admin@solarcell\.au>/);
  assert.match(decoded, /To: recipient@example\.invalid/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-(?:oauth-secret|gmail-refresh-token|access-token)/);

  const throttled = await dispatchViaGoogleGmail({ DB: {} as never, ...configured }, 'solarcell', message, async input =>
    String(input) === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'synthetic', scope })
      : new Response('private provider response', { status: 429 }));
  assert.equal(throttled.status, 'UNCERTAIN');
  assert.equal(throttled.errorMessage?.includes('private provider response'), false);
  const rejected = await dispatchViaGoogleGmail({ DB: {} as never, ...configured }, 'solarcell', message, async input =>
    String(input) === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'synthetic', scope })
      : new Response('private provider response', { status: 400 }));
  assert.equal(rejected.status, 'FAILED');
  assert.equal(rejected.errorMessage?.includes('private provider response'), false);
});

test('Gmail raw message rejects caller sender changes and header injection', () => {
  assert.throws(() => encodeGmailRawMessage({ ...message, fromEmail: 'other@example.invalid' }), (error: unknown) => error instanceof GmailProviderError && error.code === 'INVALID_MESSAGE');
  assert.throws(() => encodeGmailRawMessage({ ...message, subject: 'Synthetic\r\nBcc: injected@example.invalid' }), (error: unknown) => error instanceof GmailProviderError && error.code === 'INVALID_MESSAGE');
});

test('Gmail adapter preserves upstreamStatus, rejects missing/malformed scope, and fails closed on 302 redirects', async () => {
  const env = { DB: {} as never, ...configured };
  const msg = { fromName: 'SolarCell', fromEmail: 'admin@solarcell.au', toEmail: 'customer@example.com', subject: 'Test', bodyText: 'Hello' };

  // 1. OAuth HTTP 400 -> FAILED + upstreamStatus: 400
  const oauthRejected = await dispatchViaGoogleGmail(env, 'solarcell', msg, async (_u, init) => {
    assert.equal(init?.redirect, 'manual');
    return new Response('bad_request', { status: 400 });
  });
  assert.equal(oauthRejected.status, 'FAILED');
  assert.equal(oauthRejected.errorCode, 'GMAIL_OAUTH_REJECTED');
  assert.equal(oauthRejected.upstreamStatus, 400);

  // 2. OAuth 302 redirect -> FAILED + upstreamStatus: 302
  const oauthRedirect = await dispatchViaGoogleGmail(env, 'solarcell', msg, async () =>
    new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }),
  );
  assert.equal(oauthRedirect.status, 'FAILED');
  assert.equal(oauthRedirect.errorCode, 'GMAIL_OAUTH_REJECTED');
  assert.equal(oauthRedirect.upstreamStatus, 302);

  // 3. Missing/non-string scope -> FAILED + GMAIL_SEND_CONSENT_REQUIRED
  const missingScope = await dispatchViaGoogleGmail(env, 'solarcell', msg, async () =>
    Response.json({ access_token: 'tok', scope: 123 }),
  );
  assert.equal(missingScope.status, 'FAILED');
  assert.equal(missingScope.errorCode, 'GMAIL_SEND_CONSENT_REQUIRED');

  // 4. Send 302 redirect -> UNCERTAIN + GMAIL_SEND_UNCERTAIN + upstreamStatus: 302
  const sendRedirect = await dispatchViaGoogleGmail(env, 'solarcell', msg, async (input, init) => {
    assert.equal(init?.redirect, 'manual');
    return String(input).includes('oauth2.googleapis.com')
      ? Response.json({ access_token: 'tok', scope: 'https://www.googleapis.com/auth/gmail.send' })
      : new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
  });
  assert.equal(sendRedirect.status, 'UNCERTAIN');
  assert.equal(sendRedirect.errorCode, 'GMAIL_SEND_UNCERTAIN');
  assert.equal(sendRedirect.upstreamStatus, 302);
});

test('Gmail sender gate allows configured DEV sender only in development and fails closed otherwise', async () => {
  const devSender = 'chinedigitaldeveloper@gmail.com';
  const transport: typeof fetch = async (input) => {
    if (String(input) === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access', scope });
    return Response.json({ id: 'synthetic-dev-id' });
  };

  assert.equal(approvedGmailSender({ ENVIRONMENT: 'production', GOOGLE_GMAIL_SENDER_EMAIL: devSender }), 'admin@solarcell.au');
  assert.equal(approvedGmailSender({ ENVIRONMENT: 'staging', GOOGLE_GMAIL_SENDER_EMAIL: devSender }), 'admin@solarcell.au');
  assert.equal(approvedGmailSender({ GOOGLE_GMAIL_SENDER_EMAIL: devSender }), 'admin@solarcell.au');
  assert.equal(approvedGmailSender({ ENVIRONMENT: 'development' }), null);
  assert.equal(approvedGmailSender({ ENVIRONMENT: 'development', GOOGLE_GMAIL_SENDER_EMAIL: 'not-an-email' }), null);
  assert.equal(approvedGmailSender({ ENVIRONMENT: 'development', GOOGLE_GMAIL_SENDER_EMAIL: devSender }), devSender);

  assert.equal(gmailLiveSendingEnabled({ ...configured, ENVIRONMENT: 'development' } as never, 'solarcell'), false);
  assert.equal(gmailLiveSendingEnabled({ ...configured, ENVIRONMENT: 'development', GOOGLE_GMAIL_SENDER_EMAIL: 'bad' } as never, 'solarcell'), false);
  assert.equal(gmailLiveSendingEnabled({ ...configured, ENVIRONMENT: 'development', GOOGLE_GMAIL_SENDER_EMAIL: devSender } as never, 'solarcell'), true);

  const devOk = await dispatchViaGoogleGmail(
    { DB: {} as never, ...configured, ENVIRONMENT: 'development', GOOGLE_GMAIL_SENDER_EMAIL: devSender },
    'solarcell',
    { ...message, fromEmail: devSender },
    transport,
  );
  assert.equal(devOk.status, 'SENT');

  const prodReject = await dispatchViaGoogleGmail(
    { DB: {} as never, ...configured, ENVIRONMENT: 'production', GOOGLE_GMAIL_SENDER_EMAIL: devSender },
    'solarcell',
    { ...message, fromEmail: devSender },
    transport,
  );
  assert.equal(prodReject.errorCode, 'GMAIL_SENDER_MISMATCH');
});
