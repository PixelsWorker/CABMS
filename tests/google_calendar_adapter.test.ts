import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CalendarProviderError, googleCalendarRequest, resolveWorkspaceCalendarId } from '../backend/modules/calendar/googleCalendarAdapter.ts';

const configured = {
  CALENDAR_SYNC_ENABLED: 'true',
  GOOGLE_CALENDAR_LIVE_ENABLED: 'true',
  GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
  GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-refresh-token',
  GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'solarcell-calendar.synthetic.invalid', cctv: 'cctv-calendar.synthetic.invalid' }),
};

test('Google Calendar adapter fails closed without owner enablement or OAuth configuration', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return Response.json({ access_token: 'unused' }); };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'DISABLED');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured, GOOGLE_OAUTH_REFRESH_TOKEN: undefined }, 'solarcell', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'NOT_CONFIGURED');
  assert.equal(calls, 0, 'disabled and unconfigured paths make no OAuth/provider calls');
});

test('Google Calendar adapter scopes requests to the configured workspace calendar and keeps writes disabled', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access-token' });
    return Response.json({ items: [] });
  };
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', { method: 'POST', body: '{}' }, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'DISABLED');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'unknown-workspace', 'events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'WORKSPACE_CALENDAR_MISSING');
  assert.equal(calls.length, 0, 'writes and unmapped workspaces are rejected before OAuth');
  await googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, transport);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[1].url, 'https://www.googleapis.com/calendar/v3/calendars/solarcell-calendar.synthetic.invalid/events');
  assert.equal(new Headers(calls[1].init?.headers).get('Authorization'), 'Bearer synthetic-access-token');
  assert.equal(resolveWorkspaceCalendarId({ DB: {} as never, ...configured }, 'cctv'), 'cctv-calendar.synthetic.invalid');
  await assert.rejects(() => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', '../cctv/events', {}, transport), (error: unknown) => error instanceof CalendarProviderError && error.code === 'INVALID_RESOURCE');
});
