import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CalendarProviderError, googleCalendarRequest, resolveWorkspaceCalendarId } from '../backend/modules/calendar/googleCalendarAdapter.ts';

const configured = {
  CALENDAR_SYNC_ENABLED: 'true',
  GOOGLE_CALENDAR_LIVE_ENABLED: 'true',
  GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
  GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-refresh-token',
  GOOGLE_CALENDAR_OAUTH_SCOPE: 'https://www.googleapis.com/auth/calendar.events.owned',
  GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({
    solarcell: 'solarcell-calendar.synthetic.invalid',
    cctv: 'cctv-calendar.synthetic.invalid',
    smart_home: 'smart-home-calendar.synthetic.invalid',
  }),
};

test('Google Calendar adapter fails closed without owner enablement or OAuth configuration', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return Response.json({ access_token: 'unused' }); };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'DISABLED');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured, GOOGLE_OAUTH_REFRESH_TOKEN: undefined }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'NOT_CONFIGURED');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured, GOOGLE_CALENDAR_OAUTH_SCOPE: undefined }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'NOT_CONFIGURED');
  assert.equal(calls, 0, 'disabled and unconfigured paths make no OAuth/provider calls');
});

test('Google Calendar adapter scopes requests to the configured workspace calendar and keeps writes disabled', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access-token', scope: 'https://www.googleapis.com/auth/calendar.events.owned' });
    return Response.json({ items: [] });
  };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', { method: 'POST', body: '{}' }, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'DISABLED');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'unknown-workspace', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'WORKSPACE_CALENDAR_MISSING');
  const sharedCalendar = { ...configured, GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'shared-calendar.synthetic.invalid', cctv: 'shared-calendar.synthetic.invalid', smart_home: 'smart-home-calendar.synthetic.invalid' }) };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...sharedCalendar }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'WORKSPACE_CALENDAR_INVALID');
  assert.equal(calls.length, 0, 'writes and unmapped workspaces are rejected before OAuth');
  await googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, transport);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[1].url, 'https://www.googleapis.com/calendar/v3/calendars/solarcell-calendar.synthetic.invalid/events');
  assert.equal(new Headers(calls[1].init?.headers).get('Authorization'), 'Bearer synthetic-access-token');
  assert.equal(resolveWorkspaceCalendarId({ DB: {} as never, ...configured }, 'cctv'), 'cctv-calendar.synthetic.invalid');
  assert.equal(resolveWorkspaceCalendarId({ DB: {} as never, ...configured }, 'smart_home'), 'smart-home-calendar.synthetic.invalid');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', '../cctv/events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'INVALID_RESOURCE');
});

test('Google Calendar adapter rejects a refresh token response without the configured OAuth scope', async () => {
  const calls: string[] = [];
  const transport: typeof fetch = async input => {
    const url = String(input); calls.push(url);
    return url === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'synthetic-access-token', scope: 'https://www.googleapis.com/auth/calendar.readonly' })
      : Response.json({ ok: true });
  };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'OAUTH_FAILED');
  assert.deepEqual(calls, ['https://oauth2.googleapis.com/token'], 'scope mismatch is rejected before Calendar API access');
});
