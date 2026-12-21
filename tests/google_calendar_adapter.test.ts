import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CalendarProviderError, googleCalendarListEvents, googleCalendarRequest, resolveWorkspaceCalendarId } from '../backend/modules/calendar/googleCalendarAdapter.ts';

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

test('Google Calendar display reads the mapped business independently of synchronization', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    return url === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'synthetic-access-token', scope: configured.GOOGLE_CALENDAR_OAUTH_SCOPE })
      : Response.json({ items: [{ id: 'calendar-display-fixture' }] });
  };
  const env = { DB: {} as never, ...configured, CALENDAR_SYNC_ENABLED: 'false', GOOGLE_CALENDAR_WRITES_ENABLED: 'false' };
  const list = (target = env, workspace = 'solarcell') =>
    googleCalendarListEvents(target, workspace, '2026-12-01', '2026-12-02', transport);
  const development = await list({ ...env, CALENDAR_SYNC_ENABLED: 'true' });
  assert.deepEqual(await list(), development);
  assert.deepEqual(development, [{ id: 'calendar-display-fixture' }]);
  assert.deepEqual(calls.map(({ url, method }) => [url.split('?')[0], method]), [
    ['https://oauth2.googleapis.com/token', 'POST'],
    ['https://www.googleapis.com/calendar/v3/calendars/solarcell-calendar.synthetic.invalid/events', 'GET'],
    ['https://oauth2.googleapis.com/token', 'POST'],
    ['https://www.googleapis.com/calendar/v3/calendars/solarcell-calendar.synthetic.invalid/events', 'GET'],
  ]);
  await assert.rejects(list({ ...env, GOOGLE_CALENDAR_LIVE_ENABLED: 'false' }), { code: 'DISABLED' });
  await assert.rejects(list(env, 'unmapped'), { code: 'WORKSPACE_CALENDAR_MISSING' });
  await assert.rejects(googleCalendarRequest(env, 'solarcell', 'events', {}, transport), { code: 'DISABLED' });
  await assert.rejects(googleCalendarRequest(env, 'solarcell', 'events', { method: 'POST' }, transport), { code: 'DISABLED' });
  assert.equal(calls.length, 4);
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

test('Google Calendar list is bounded, read-only, and caps pagination before returning provider payloads', async () => {
  const calls: Array<{url:string;method:string}> = [];
  const transport: typeof fetch = async (input, init) => {
    const url=String(input),method=init?.method??'GET';calls.push({url,method});
    if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'synthetic-access-token',scope:configured.GOOGLE_CALENDAR_OAUTH_SCOPE});
    const query=new URL(url).searchParams;
    assert.equal(method,'GET');
    assert.equal(query.get('maxResults'),'250');
    assert.equal(query.get('singleEvents'),'true');
    assert.equal(query.get('timeMin'),'2026-11-30T14:00:00.000Z','Queensland date starts at Brisbane midnight');
    return Response.json({items:[{id:`e${calls.length}`}],...(query.has('pageToken')?{}:{nextPageToken:'next-page'})});
  };
  const events=await googleCalendarListEvents({DB:{} as never,...configured},'solarcell','2026-12-01','2026-12-10',transport);
  assert.equal(events.length,2);
  const providerCalls=calls.filter(call=>call.url.startsWith('https://www.googleapis.com/'));
  assert.equal(providerCalls.length,2);
  assert.ok(providerCalls[1].url.includes('pageToken=next-page'));
  assert.ok(providerCalls.every(call=>call.method==='GET'));
  assert.ok(calls.every(call=>call.method==='GET'||call.url==='https://oauth2.googleapis.com/token'));
  const before=calls.length;
  await assert.rejects(()=>googleCalendarListEvents({DB:{} as never,...configured},'solarcell','2026-12-01','2027-01-02',transport),
    (error:unknown)=>error instanceof CalendarProviderError&&error.code==='INVALID_RESOURCE');
  await assert.rejects(()=>googleCalendarListEvents({DB:{} as never,...configured},'unauthorized','2026-12-01','2026-12-02',transport),
    (error:unknown)=>error instanceof CalendarProviderError&&error.code==='WORKSPACE_CALENDAR_MISSING');
  await assert.rejects(()=>googleCalendarListEvents({DB:{} as never,...configured},'solarcell','2026-02-30','2026-03-01',transport),
    (error:unknown)=>error instanceof CalendarProviderError&&error.code==='INVALID_RESOURCE');
  assert.equal(calls.length,before,'invalid range and unmapped business fail before OAuth/provider I/O');
});

test('Google Calendar adapter classifies OAuth HTTP, invalid JSON, transport, permission, and 302 redirect failures', async () => {
  const mkInit = (fn: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch =>
    (input, init) => fn(String(input), init);

  // 1. OAuth HTTP 401 -> providerStatus: 401, failureKind: 'provider_response'
  await assert.rejects(
    () => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, mkInit(async (_u, init) => {
      assert.equal(init?.redirect, 'manual');
      return new Response('unauthorized', { status: 401 });
    })),
    (err: unknown) => err instanceof CalendarProviderError && err.code === 'OAUTH_FAILED' && err.providerStatus === 401 && err.failureKind === 'provider_response',
  );

  // 2. OAuth invalid JSON -> providerStatus: 200, failureKind: 'invalid_response'
  await assert.rejects(
    () => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, mkInit(async () =>
      new Response('not-json', { status: 200 }),
    )),
    (err: unknown) => err instanceof CalendarProviderError && err.code === 'OAUTH_FAILED' && err.providerStatus === 200 && err.failureKind === 'invalid_response',
  );

  // 3. OAuth network throw -> failureKind: 'transport'
  await assert.rejects(
    () => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, mkInit(async () => {
      throw new TypeError('network down');
    })),
    (err: unknown) => err instanceof CalendarProviderError && err.code === 'OAUTH_FAILED' && err.providerStatus === undefined && err.failureKind === 'transport',
  );

  // 4. OAuth 302 redirect -> failureKind: 'transport', providerStatus: 302
  await assert.rejects(
    () => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, mkInit(async () =>
      new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }),
    )),
    (err: unknown) => err instanceof CalendarProviderError && err.code === 'OAUTH_FAILED' && err.providerStatus === 302 && err.failureKind === 'transport',
  );

  // 5. OAuth missing scope -> failureKind: 'permission', providerStatus: 200
  await assert.rejects(
    () => googleCalendarRequest({ DB: {} as never, ...configured }, 'solarcell', 'events', {}, mkInit(async () =>
      Response.json({ access_token: 'tok', scope: 'https://www.googleapis.com/auth/calendar.readonly' }),
    )),
    (err: unknown) => err instanceof CalendarProviderError && err.code === 'OAUTH_FAILED' && err.providerStatus === 200 && err.failureKind === 'permission',
  );
});
