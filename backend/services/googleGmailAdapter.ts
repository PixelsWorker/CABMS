import type { Env } from '../types.ts';

const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const APPROVED_SHARED_SENDER = 'admin@solarcell.au';
const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const validEmail = (value: string) => value.length <= 254 && EMAIL_RE.test(value.trim());
type GmailGateEnv = Pick<Env, 'ENVIRONMENT' | 'GOOGLE_GMAIL_LIVE_ENABLED' | 'GOOGLE_GMAIL_WORKSPACES_JSON' | 'GOOGLE_GMAIL_DELIVERY_SCHEMA_READY' | 'GOOGLE_GMAIL_SENDER_EMAIL' | 'GOOGLE_OAUTH_CLIENT_ID' | 'GOOGLE_OAUTH_CLIENT_SECRET' | 'GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN'>;

export function approvedGmailSender(env: Pick<Env, 'ENVIRONMENT' | 'GOOGLE_GMAIL_SENDER_EMAIL'>): string | null {
  if (env.ENVIRONMENT !== 'development') return APPROVED_SHARED_SENDER;
  const candidate = env.GOOGLE_GMAIL_SENDER_EMAIL?.trim().toLowerCase() ?? '';
  return candidate && safeHeader(candidate) && validEmail(candidate) ? candidate : null;
}

const REQUEST_TIMEOUT_MS = 10_000;
const isRedirectResponse = (response: Response) => response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);

export type GmailDispatchOutcome = {
  status: 'SENT' | 'FAILED' | 'UNCERTAIN';
  providerMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  upstreamStatus?: number;
};

function parseWorkspaceAllowlist(env: GmailGateEnv): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(env.GOOGLE_GMAIL_WORKSPACES_JSON ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export function gmailLiveSendingEnabled(env: GmailGateEnv, workspaceId: string): boolean {
  return gmailWorkspaceOptedIn(env, workspaceId) && env.GOOGLE_GMAIL_DELIVERY_SCHEMA_READY === 'true'
    && Boolean(approvedGmailSender(env))
    && Boolean(env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() && env.GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN?.trim());
}

export function gmailWorkspaceOptedIn(env: GmailGateEnv, workspaceId: string): boolean {
  return env.GOOGLE_GMAIL_LIVE_ENABLED === 'true' && parseWorkspaceAllowlist(env)?.[workspaceId] === true;
}

export class GmailProviderError extends Error {
  constructor(readonly code: 'DISABLED' | 'NOT_CONFIGURED' | 'CONSENT_SCOPE_MISSING' | 'INVALID_MESSAGE') {
    super(code);
    this.name = 'GmailProviderError';
  }
}

function safeHeader(value: string): boolean {
  return !/[\r\n\u0000-\u001f\u007f]/.test(value);
}

function encodedHeader(value: string): string {
  if (!safeHeader(value)) throw new GmailProviderError('INVALID_MESSAGE');
  if (/^[\x20-\x7e]*$/.test(value)) return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const encoded = btoa(Array.from(new TextEncoder().encode(value), byte => String.fromCharCode(byte)).join(''));
  return `=?UTF-8?B?${encoded}?=`;
}

function base64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function normalizeBody(value: string): string {
  return value.replace(/\r?\n/g, '\r\n');
}

export function encodeGmailRawMessage(input: {
  fromName: string; fromEmail: string; replyTo?: string | null; toEmail: string; toName?: string | null;
  subject: string; bodyText: string; bodyHtml?: string | null;
}, allowedSender: string = APPROVED_SHARED_SENDER): string {
  const normalizedAllowed = allowedSender.trim().toLowerCase();
  if (!safeHeader(normalizedAllowed) || !validEmail(normalizedAllowed)
    || input.fromEmail.trim().toLowerCase() !== normalizedAllowed || !validEmail(input.toEmail)
    || !input.subject.trim() || !input.bodyText.trim() || !safeHeader(input.fromName) || !safeHeader(input.toEmail)
    || !safeHeader(input.subject) || (input.replyTo && (!safeHeader(input.replyTo) || !validEmail(input.replyTo)))) {
    throw new GmailProviderError('INVALID_MESSAGE');
  }
  const headers = [
    `From: ${encodedHeader(input.fromName)} <${normalizedAllowed}>`,
    `To: ${input.toName && safeHeader(input.toName) ? `${encodedHeader(input.toName)} <${input.toEmail}>` : input.toEmail}`,
    ...(input.replyTo ? [`Reply-To: ${input.replyTo}`] : []),
    `Subject: ${encodedHeader(input.subject)}`,
    'MIME-Version: 1.0',
  ];
  let mime: string;
  if (input.bodyHtml) {
    const boundary = `cabms_${crypto.randomUUID().replace(/-/g, '')}`;
    mime = `${headers.join('\r\n')}\r\nContent-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n`
      + `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizeBody(input.bodyText)}\r\n`
      + `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizeBody(input.bodyHtml)}\r\n--${boundary}--\r\n`;
  } else {
    mime = `${headers.join('\r\n')}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizeBody(input.bodyText)}\r\n`;
  }
  return base64Url(mime);
}

/** Uses a separately authorized Gmail send refresh token; Calendar consent is never reused. */
export async function dispatchViaGoogleGmail(
  env: Env,
  workspaceId: string,
  input: Parameters<typeof encodeGmailRawMessage>[0],
  transport: typeof fetch = fetch,
): Promise<GmailDispatchOutcome> {
  if (env.EMAIL_SANDBOX_ONLY === 'true' || env.EMAIL_SANDBOX_ONLY === '1') {
    return { status: 'FAILED', providerMessageId: null, errorCode: 'SANDBOX_ONLY', errorMessage: 'Live Gmail delivery is disabled by EMAIL_SANDBOX_ONLY.' };
  }
  if (!gmailLiveSendingEnabled(env, workspaceId)) {
    return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_NOT_CONFIGURED', errorMessage: 'Gmail delivery is not configured for this workspace.' };
  }
  const allowedSender = approvedGmailSender(env);
  if (!allowedSender || input.fromEmail.trim().toLowerCase() !== allowedSender) {
    return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_SENDER_MISMATCH', errorMessage: 'Workspace sender does not match the approved shared sender.' };
  }
  const raw = encodeGmailRawMessage(input, allowedSender);
  let tokenResponse: Response;
  try {
    tokenResponse = await transport(TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_OAUTH_CLIENT_ID!, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
        refresh_token: env.GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN!, grant_type: 'refresh_token',
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_OAUTH_UNAVAILABLE', errorMessage: 'Gmail OAuth token exchange failed before message dispatch.' };
  }
  if (isRedirectResponse(tokenResponse)) {
    const status = tokenResponse.status >= 300 && tokenResponse.status < 400 ? tokenResponse.status : undefined;
    return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_OAUTH_REJECTED', errorMessage: 'Gmail OAuth token exchange was redirected.', ...(status ? { upstreamStatus: status } : {}) };
  }
  if (!tokenResponse.ok) return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_OAUTH_REJECTED', errorMessage: 'Gmail OAuth token exchange was rejected.', upstreamStatus: tokenResponse.status };
  let token: string | undefined;
  let scopes: string | undefined;
  try {
    const json = await tokenResponse.json() as { access_token?: unknown; scope?: unknown };
    token = typeof json.access_token === 'string' && json.access_token ? json.access_token : undefined;
    scopes = typeof json.scope === 'string' ? json.scope : undefined;
  } catch { /* invalid token response remains opaque */ }
  if (!token) return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_OAUTH_INVALID', errorMessage: 'Gmail OAuth token response was invalid.', upstreamStatus: tokenResponse.status };
  if (!scopes || !scopes.split(/\s+/).includes(SEND_SCOPE)) {
    return { status: 'FAILED', providerMessageId: null, errorCode: 'GMAIL_SEND_CONSENT_REQUIRED', errorMessage: 'A separately authorized Gmail send scope is required.', upstreamStatus: tokenResponse.status };
  }
  try {
    const response = await transport(SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (isRedirectResponse(response)) {
      const status = response.status >= 300 && response.status < 400 ? response.status : undefined;
      return { status: 'UNCERTAIN', providerMessageId: null, errorCode: 'GMAIL_SEND_UNCERTAIN', errorMessage: 'Gmail send response was redirected; delivery outcome is uncertain.', ...(status ? { upstreamStatus: status } : {}) };
    }
    if (response.ok) {
      let id: string | null = null;
      try { const json = await response.json() as { id?: unknown }; if (typeof json.id === 'string') id = json.id; } catch { /* accepted response without parsed id */ }
      return { status: 'SENT', providerMessageId: id, errorCode: null, errorMessage: null };
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return { status: 'UNCERTAIN', providerMessageId: null, errorCode: `GMAIL_HTTP_${response.status}`, errorMessage: 'Gmail API response did not establish whether the message was accepted.', upstreamStatus: response.status };
    }
    return { status: 'FAILED', providerMessageId: null, errorCode: `GMAIL_HTTP_${response.status}`, errorMessage: 'Gmail API rejected the message.', upstreamStatus: response.status };
  } catch {
    return { status: 'UNCERTAIN', providerMessageId: null, errorCode: 'GMAIL_NETWORK_ERROR', errorMessage: 'Gmail API connection failed after message dispatch may have started.' };
  }
}
