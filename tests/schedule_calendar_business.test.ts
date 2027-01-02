import { test } from 'node:test';
import assert from 'node:assert/strict';
import React, { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import {
  ScheduleView,
  isValidCalendarDate,
  normalizeCalendarDate,
  buildCalendarDays,
  buildMonthGrid,
  monthLength,
  parseVisitDateTimeIso,
} from '../src/views/ScheduleView.tsx';
import { ComplianceWork } from '../src/views/ComplianceWork.tsx';
import { JobsView } from '../src/views/JobsView.tsx';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { setApiBase, resetApiBase } from '../src/services/g01Client.ts';
import { chooseCalendarDate } from './support/datePickerInteraction.ts';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost',
  });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLDialogElement',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[k],
    });
  }
  if (!(dom.window.HTMLDialogElement.prototype as any).showModal) {
    (dom.window.HTMLDialogElement.prototype as any).showModal = function () {
      this.setAttribute('open', '');
    };
    (dom.window.HTMLDialogElement.prototype as any).close = function () {
      this.removeAttribute('open');
    };
  }
  return {
    dom,
    cleanup: () => {
      dom.window.close();
      for (const k of keys) {
        const d = saved.get(k);
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as any)[k];
      }
    },
  };
}

function triggerReactChange(el: HTMLElement, value: string) {
  const propsKey = Object.keys(el).find(k => k.startsWith('__reactProps$'));
  assert.ok(propsKey, 'Expected React props on element');
  (el as any)[propsKey].onChange({ target: { value } });
}

test('ScheduleView date helpers reject invalid, empty, and 5+ digit year dates without throwing RangeError', () => {
  assert.equal(isValidCalendarDate('2026-11-02'), true);
  assert.equal(isValidCalendarDate('2024-02-29'), true);
  assert.equal(isValidCalendarDate(''), false);
  assert.equal(isValidCalendarDate('invalid'), false);
  assert.equal(isValidCalendarDate('20260-11-02'), false);
  assert.equal(isValidCalendarDate('12026-01-01'), false);
  assert.equal(isValidCalendarDate('2026-02-30'), false);
  assert.equal(isValidCalendarDate('2026-13-01'), false);

  assert.equal(normalizeCalendarDate('', '2026-11-02'), '2026-11-02');
  assert.equal(normalizeCalendarDate('20260-11-02', '2026-11-02'), '2026-11-02');
  assert.equal(normalizeCalendarDate('2026-11-05', '2026-11-02'), '2026-11-05');

  assert.deepEqual(buildCalendarDays('2026-12-30', 4), [
    '2026-12-30',
    '2026-12-31',
    '2027-01-01',
    '2027-01-02',
  ]);
  assert.deepEqual(buildCalendarDays('', 4, '2026-11-02'), [
    '2026-11-02',
    '2026-11-03',
    '2026-11-04',
    '2026-11-05',
  ]);
  assert.deepEqual(buildCalendarDays('20260-11-02', 4, '2026-11-02'), [
    '2026-11-02',
    '2026-11-03',
    '2026-11-04',
    '2026-11-05',
  ]);
  assert.equal(monthLength('2024-02-10'),29);
  assert.equal(monthLength('2026-02-10'),28);
  assert.equal(buildMonthGrid('2026-12-17').length,42);
  assert.equal(buildMonthGrid('2026-12-17')[0],'2026-11-30');

  assert.equal(parseVisitDateTimeIso('2026-11-02', '09:00'), '2026-11-01T23:00:00.000Z');
  assert.equal(parseVisitDateTimeIso('20260-11-02', '09:00'), null);
  assert.equal(parseVisitDateTimeIso('', '09:00'), null);
  assert.equal(parseVisitDateTimeIso('2026-02-30', '09:00'), null);
  assert.equal(parseVisitDateTimeIso('2026-11-02', '25:00'), null);
});

test('Persistent Schedule uses workspace Calendar config and compact CABMS appointments only', async t => {
  const {dom,cleanup}=setupDom();
  const originalFetch=globalThis.fetch;
  const calls:Array<{url:string;method:string}> = [];
  setApiBase('http://localhost');
  const businesses=[
    ['solarcell','Solarcell Electrical & Solar'],
    ['smart_home','Gold Coast Smart Home Solutions'],
    ['cctv','Gold Coast CCTV'],
  ] as const;
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const req=new Request(input,init),url=new URL(req.url);calls.push({url:url.pathname+url.search,method:req.method});
    if(url.pathname.endsWith('/calendar-config')){
      const workspace=url.pathname.split('/').at(-2);
      return Response.json({mapped:true,provider:'google_calendar',enabled:false,syncEnabled:true,liveEnabled:false,writesEnabled:false,calendarId:`${workspace}@example.invalid`,calendarUrl:'https://calendar.google.com/calendar/u/0/r',embedUrl:`https://calendar.google.com/calendar/embed?src=${workspace}`});
    }
    if(url.pathname.endsWith('/visits'))return Response.json([{visit_id:'visit-1',version:1,job_id:'job-1',technician_id:'tech-1',starts_at:'2026-12-19T23:30:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:'',title:'Solar Service',job_status:'OPEN',technician:'Dave'}]);
    if(url.pathname.endsWith('/compliance-jobs')&&url.searchParams.get('view')==='technicians')return Response.json([]);
    if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs:[],after:null});
    return Response.json({});
  }) as typeof fetch;
  t.after(()=>{globalThis.fetch=originalFetch;resetApiBase();cleanup();});
  const container=dom.window.document.getElementById('root')!,root=createRoot(container);
  const tokenCalls:string[]=[];
  for(const [workspace,label] of businesses){
    const session:Session={profile:{user:{id:'office',email:'office@example.invalid',display_name:'Office'},memberships:[{workspace_id:workspace,name:label,role:'office_staff'}]},workspaceId:workspace,selectWorkspace:()=>{},token:async()=>{tokenCalls.push(workspace);return 'fixture-token';},login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ScheduleView,{onJob:()=>{}})))));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25));});
    assert.equal(container.querySelector('iframe[title="Google Calendar"]'),null,'private Google Calendar iframe is replaced by native display');
    assert.match(container.textContent??'',/Calendar display mapping: configured/);
    assert.match(container.textContent??'',/Appointment synchronization: not verified/);
    const appointmentDate=container.querySelector<HTMLInputElement>('#cabms-appointment-date-filter')!;
    assert.ok(appointmentDate && appointmentDate.closest('[hidden]')===null,'CABMS appointment date filter is visible');
    assert.equal(container.querySelector('[data-testid="calendar-view-day"]')?.closest('[hidden]'),null,'custom date-view toolbar is visible');
    assert.equal(container.querySelector('[data-testid="calendar-date-strip"]')?.closest('[hidden]'),null,'custom date grid is visible');
    assert.equal(container.querySelector('[data-testid="calendar-view-week"]')?.getAttribute('aria-pressed'),'true','persistent calendar opens in week view by default');
    await chooseCalendarDate(container,'cabms-appointment-date-filter','2026-12-20');
    assert.match(container.textContent??'',/20 Dec 2026 · 09:30 Queensland · Solar Service/,'appointment card shows date and Brisbane time');
    assert.match(container.textContent??'',/Dave/);
    assert.match(container.textContent??'',/Scheduled/);
    for(const control of ['Open Job','Reschedule','Cancel Visit'])assert.ok(Array.from(container.querySelectorAll('button')).some(button=>button.textContent===control),`${control} control remains available`);
    await chooseCalendarDate(container,'cabms-appointment-date-filter','2026-12-21');
    assert.doesNotMatch(container.textContent??'',/Solar Service/,'visible CABMS date filter filters the appointment list');
    await chooseCalendarDate(container,'cabms-appointment-date-filter','2026-12-20');
    await act(async()=>root.render(React.createElement('div')));
  }
  for(const [workspace] of businesses)assert.ok(tokenCalls.includes(workspace),'each authorized business obtains a session token for its read-only request');
  assert.equal(calls.filter(call=>call.url.includes('source=google')).length,0,'the frontend makes no provider event-read requests');
  assert.equal(calls.filter(call=>call.method!=='GET').length,0,'rendering the native calendar sends no writes');
  for(const [workspace] of businesses)assert.ok(calls.some(call=>call.url.includes(`/workspaces/${workspace}/calendar-config`)));
  await act(async()=>root.unmount());
});

test('PersistentCalendar renders native Google Calendar interface and retains Schedule Visit form', async t => {
  const { dom, cleanup } = setupDom();
  const origFetch = globalThis.fetch;
  let saveCalls = 0;
  let calendarConfigCalls = 0;
  setApiBase('http://localhost');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.endsWith('/calendar-config')) {
      calendarConfigCalls++;
      return Response.json({
        mapped: true,
        enabled: true,
        syncEnabled: true,
        liveEnabled: true,
        writesEnabled: false,
        provider: 'google_calendar_sandbox',
        calendarId: 'solarcell-calendar.example.invalid',
        calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=solarcell-calendar.example.invalid',
        embedUrl: 'https://calendar.google.com/calendar/embed?src=solarcell-calendar.example.invalid&ctz=Australia%2FBrisbane',
      });
    }
    if (path.endsWith('/visits') && req.method === 'GET' && url.searchParams.get('source') === 'google') {
      return Response.json({
        status: 'available',
        events: [{
          id: 'evt-demo-1',
          title: 'CABMS DEMO — Calendar Connectivity Test',
          starts_at: '2026-12-23T00:00:00.000Z',
          ends_at: '2026-12-23T00:30:00.000Z',
        }],
      });
    }
    if (path.endsWith('/visits') && req.method === 'GET') {
      return Response.json([{visit_id:'visit-1',version:1,job_id:'JOB-2026-101',technician_id:'tech-1',starts_at:'2026-11-10T01:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:'',title:'Inverter Service',job_status:'OPEN',technician:'Dave'}]);
    }
    if (path.endsWith('/visits') && req.method === 'POST') {
      saveCalls += 1;
      return Response.json({ ok: true });
    }
    if (path.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'technicians') {
      return Response.json([{ id: 'tech-1', display_name: 'Dave' }]);
    }
    if (path.endsWith('/compliance-jobs')) {
      return Response.json({
        jobs: [
          {
            id: 'job-1',
            workspace_id: 'solarcell',
            title: 'Inverter Service',
            status: 'OPEN',
            assignee_id: 'tech-1',
            technician: 'Dave',
            customer_name: 'Alice',
            site_address: '10 Solar Way',
          },
        ],
        after: null,
      });
    }
    return Response.json({});
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = origFetch;
    resetApiBase();
    cleanup();
  });

  const session: Session = {
    profile: {
      user: { id: 'u1', email: 'office@solarcell.test', display_name: 'Office' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }],
    },
    workspaceId: 'solarcell',
    selectWorkspace: () => {},
    token: async () => 'test-token',
    login: async () => {},
    logout: async () => {},
    invalidate: () => {},
    loading: false,
    error: '',
  };

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = async () => act(async () => { await new Promise(r => setTimeout(r, 20)); });

  await act(async () => {
    root.render(
      React.createElement(
        SessionContext.Provider,
        { value: session },
        React.createElement(CabmsProvider, null, React.createElement(ScheduleView))
      )
    );
  });
  await flush();

  // Calendar config is fetched for the workspace
  assert.equal(calendarConfigCalls, 1, 'calendar config endpoint is called for the workspace');

  // Native Google Calendar display renders without private iframe when configured
  assert.equal(container.querySelector('iframe[title="Google Calendar"]'), null, 'private Google Calendar iframe is not rendered');
  assert.match(container.textContent || '', /Google Calendar:/, 'native Google Calendar status is rendered');
  await chooseCalendarDate(container, 'cabms-appointment-date-filter', '2026-12-23');
  await flush();
  assert.match(container.textContent || '', /CABMS DEMO — Calendar Connectivity Test/, 'non-empty Google event renders in CABMS');
  assert.match(container.textContent || '', /10:00 – 10:30 Queensland/, 'Google event renders in Australia/Brisbane time');
  assert.match(container.textContent || '', /Google Calendar · Read-only/, 'Google event is labeled read-only');

  // Open in Google Calendar link renders optionally
  const openLink = Array.from(container.querySelectorAll('a')).find(a => a.textContent?.includes('Open in Google Calendar'));
  assert.ok(openLink, 'Open in Google Calendar link renders');
  assert.ok(openLink!.href.includes('calendar.google.com/calendar/u/0/r'), 'link uses Google Calendar URL');

  // Schedule Visit button still renders
  const scheduleBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Schedule visit');
  assert.ok(scheduleBtn, 'Schedule visit button renders');

  // Click Schedule Visit opens the form
  await act(async () => { scheduleBtn!.click(); });
  await flush();
  const form = container.querySelector('form')!;
  assert.ok(form, 'Schedule visit form opens');

  // Required date is cleared through the accessible picker action: submit must explain the omission and never save.
  await act(async () => form.querySelector<HTMLButtonElement>('.cw-date-picker-trigger')?.click());
  const clearDate = Array.from(form.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === 'Clear date');
  assert.ok(clearDate, 'required date picker exposes an accessible clear action for validation testing');
  await act(async () => clearDate.click());
  await act(async () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
  assert.equal(saveCalls, 0, 'empty required visit date does not call saveVisit');
  assert.match(container.textContent || '', /Choose a valid visit date and time before saving/);

  // Simulate malformed/stale component state to protect the submit boundary itself, not only picker UX.
  const pickerRoot = form.querySelector('.cw-date-picker')!;
  const fiberKey = Object.keys(pickerRoot).find(key => key.startsWith('__reactFiber$'))!;
  let fiber = (pickerRoot as any)[fiberKey];
  while (fiber && !(fiber.memoizedProps?.id === 'visit-date' && typeof fiber.memoizedProps.onChange === 'function')) fiber = fiber.return;
  assert.ok(fiber, 'mounted DatePicker exposes its controlled boundary callback');
  await act(async () => fiber.memoizedProps.onChange('20260-11-14'));
  await act(async () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
  assert.equal(saveCalls, 0, 'malformed five-digit-year date cannot reach saveVisit at submit');
  assert.match(container.textContent || '', /Choose a valid visit date and time before saving/);

  // The popup prevents malformed dates from entering state during normal user interaction.
  await chooseCalendarDate(form, 'visit-date', '2026-11-14');
  assert.equal(form.querySelector<HTMLInputElement>('#visit-date')?.value, '14-11-2026', 'the selected popup date is reflected in the visit form');
  assert.equal(saveCalls, 0, 'choosing a date alone does not submit the visit');

  await act(async () => {
    root.unmount();
  });
});

test('Google Calendar event remains visible when the independent CABMS visits request fails', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(new Request(input).url);
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: true, enabled: true, syncEnabled: true,
      liveEnabled: true, writesEnabled: false, provider: 'google_calendar', embedUrl: 'https://calendar.google.com/calendar/embed?src=test' });
    if (url.pathname.endsWith('/visits') && url.searchParams.get('source') === 'google') return Response.json({ status: 'available', events: [{ id: 'google-survivor',
      title: 'Independent Google event', starts_at: '2026-12-29T00:00:00.000Z', ends_at: '2026-12-29T00:30:00.000Z' }] });
    if (url.pathname.endsWith('/visits')) return Response.json({ detail: 'synthetic visits failure' }, { status: 500 });
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json([]);
    return Response.json({});
  }) as typeof fetch;
  const root = createRoot(dom.window.document.getElementById('root')!);
  const session: Session = { profile: { user: { id: 'calendar-owner', email: 'owner@example.invalid', display_name: 'Owner' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] }, workspaceId: 'solarcell',
    selectWorkspace: () => {}, token: async () => 'fixture-token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' };
  try {
    await act(async () => { root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null, React.createElement(ScheduleView, { onJob: () => {} }))));
      await new Promise(resolve => setTimeout(resolve, 60)); });
    await chooseCalendarDate(dom.window.document, 'cabms-appointment-date-filter', '2026-12-29');
    assert.match(dom.window.document.body.textContent ?? '', /Independent Google event/);
    assert.ok(dom.window.document.querySelector('[data-testid="google-calendar-event-card"]'));
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch; resetApiBase(); cleanup();
  }
});

test('CABMS visit rows and actions are hidden across same-account role downgrade while Google events remain independent', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  let visitsMode: 'ready' | 'pending' = 'ready';
  let resolvePendingVisits!: (response: Response) => void;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(new Request(input).url);
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: true, enabled: true, syncEnabled: true,
      liveEnabled: true, writesEnabled: false, provider: 'google_calendar' });
    if (url.pathname.endsWith('/visits') && url.searchParams.get('source') === 'google') return Response.json({ status: 'available', events: [{ id: 'scope-google',
      title: 'Independent Google event', starts_at: '2026-12-29T00:00:00.000Z', ends_at: '2026-12-29T00:30:00.000Z' }] });
    if (url.pathname.endsWith('/visits')) {
      if (visitsMode === 'pending') return await new Promise<Response>(resolve => { resolvePendingVisits = resolve; });
      return Response.json([{ visit_id: 'old-scope-visit', version: 1, job_id: 'old-job', technician_id: 'tech-1', starts_at: '2026-12-29T00:00:00.000Z',
        duration_minutes: 60, status: 'SCHEDULED', reason: '', title: 'Old-scope CABMS visit', job_status: 'OPEN', technician: 'Dave' }]);
    }
    if (url.pathname.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'technicians') return Response.json([{id:'tech-1',display_name:'Dave'}]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json({ jobs: [{id:'old-job',workspace_id:'solarcell',title:'Old Job',status:'OPEN',assignee_id:'tech-1'}], after: null });
    return Response.json({});
  }) as typeof fetch;
  const root = createRoot(dom.window.document.getElementById('root')!);
  const makeSession = (role: 'office_staff' | 'technician'): Session => ({ profile: { user: { id: 'scope-owner', email: 'owner@example.invalid', display_name: 'Owner' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role }] }, workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture-token',
    login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' });
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  let committedDowngradeText=''; let committedDowngradeActions:string[]=[];
  const CommitProbe:React.FC<{role:'office_staff'|'technician'}>=({role})=>{useLayoutEffect(()=>{if(role==='technician'){committedDowngradeText=dom.window.document.body.textContent??'';committedDowngradeActions=Array.from(dom.window.document.querySelectorAll('button')).map(button=>button.textContent?.trim()??'');}},[role]);return React.createElement(ScheduleView,{onJob:()=>{}});};
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; resetApiBase(); cleanup(); });
  await act(async () => { root.render(React.createElement(SessionContext.Provider, { value: makeSession('office_staff') },
    React.createElement(CabmsProvider, null, React.createElement(CommitProbe,{role:'office_staff'})))); });
  await flush();
  await chooseCalendarDate(dom.window.document, 'cabms-appointment-date-filter', '2026-12-29');
  await flush();
  assert.match(dom.window.document.body.textContent ?? '', /Old-scope CABMS visit/);
  assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Open Job'), 'authorized action exists before downgrade');
  assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Reschedule'), 'reschedule is authorized before downgrade');
  assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Cancel Visit'), 'cancel is authorized before downgrade');
  assert.match(dom.window.document.body.textContent ?? '', /Independent Google event/, 'authorized Google event is visible before downgrade');
  visitsMode = 'pending';
  await act(async () => { root.render(React.createElement(SessionContext.Provider, { value: makeSession('technician') },
    React.createElement(CabmsProvider, null, React.createElement(CommitProbe,{role:'technician'})))); });
  assert.notEqual(committedDowngradeText,'','layout-effect probe ran on the role downgrade commit');
  assert.doesNotMatch(committedDowngradeText, /Old-scope CABMS visit|old-job|Independent Google event/,
    'layout-effect probe confirms first committed downgrade DOM is clean before passive effects');
  assert.equal(committedDowngradeActions.some(action=>['Open Job','Reschedule','Cancel Visit'].includes(action)),false,
    'prior CABMS actions are absent at the downgrade commit');
  await flush();
  assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Old-scope CABMS visit|old-job/);
  assert.equal(Array.from(dom.window.document.querySelectorAll('button')).some(button => ['Open Job', 'Reschedule', 'Cancel Visit'].includes(button.textContent?.trim() ?? '')), false,
    'old CABMS actions are not rendered for the new authorization scope');
  assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Independent Google event/, 'the downgraded role cannot see Google event data');
  assert.equal(typeof resolvePendingVisits, 'function', 'new-scope visit request is pending');
  resolvePendingVisits(Response.json([]));
  await flush();
  assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Old-scope CABMS visit|old-job|Independent Google event/);
});

test('same-scope failed CABMS refresh hides prior visit rows and actions while authorized Google remains visible', async t => {
  const {dom,cleanup}=setupDom(); const originalFetch=globalThis.fetch; setApiBase('http://localhost'); let visitsCalls=0;
  globalThis.fetch=(async(input:RequestInfo|URL)=>{const url=new URL(new Request(input).url);
    if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:true,liveEnabled:true,provider:'google_calendar'});
    if(url.pathname.endsWith('/visits')&&url.searchParams.get('source')==='google')return Response.json({status:'available',events:[{id:'failure-independent',title:'Independent Google event',starts_at:'2026-12-29T00:00:00.000Z',ends_at:'2026-12-29T00:30:00.000Z'}]});
    if(url.pathname.endsWith('/visits')){visitsCalls++;return visitsCalls===1?Response.json([{visit_id:'kept-old',version:1,job_id:'job-old',technician_id:'tech',starts_at:'2026-12-29T00:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:'',title:'Prior CABMS visit',job_status:'OPEN',technician:'Dave'}]):new Response('failure',{status:503});}
    if(url.pathname.endsWith('/compliance-jobs')&&url.searchParams.get('view')==='technicians')return Response.json([{id:'tech',display_name:'Dave'}]);
    if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs:[{id:'job-old',workspace_id:'solarcell',title:'Old Job',status:'OPEN',assignee_id:'tech'}],after:null}); return Response.json({});
  }) as typeof fetch;
  const root=createRoot(dom.window.document.getElementById('root')!); t.after(async()=>{await act(async()=>root.unmount());globalThis.fetch=originalFetch;resetApiBase();cleanup();});
  const session:Session={profile:{user:{id:'failure-owner',email:'x@example.invalid',display_name:'X'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'office_staff'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  const render=(version:number)=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ScheduleView,{onJob:()=>{},workOrderVersion:version}))));
  const flush=()=>act(async()=>{await new Promise(r=>setTimeout(r,50));});
  await act(async()=>render(1)); await flush();
  await chooseCalendarDate(dom.window.document,'cabms-appointment-date-filter','2026-12-29'); await flush();
  assert.match(dom.window.document.body.textContent??'',/Prior CABMS visit/);
  assert.match(dom.window.document.body.textContent??'',/Independent Google event/);
  for(const action of ['Open Job','Reschedule','Cancel Visit'])assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(b=>b.textContent?.trim()===action),`${action} exists before same-scope refresh`);
  assert.equal(visitsCalls,1,'initial CABMS visits request succeeded');
  await act(async()=>render(2)); await flush();
  assert.equal(visitsCalls,2,'workOrderVersion initiated the second CABMS visits request under the same actor, workspace, and role');
  assert.match(dom.window.document.body.textContent??'',/compliance service is unavailable/i,'safe CABMS failure is visible');
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Prior CABMS visit|Open Job|Reschedule|Cancel Visit/,'stale CABMS rows and actions are hidden after same-scope failure');
  assert.match(dom.window.document.body.textContent??'',/Independent Google event/,'authorized Google event remains visible after CABMS failure');
});

test('overlapping Google refreshes keep the newest response when the older request resolves last', async t => {
  const { dom, cleanup } = setupDom(); const originalFetch = globalThis.fetch; setApiBase('http://localhost');
  const pending: Array<(response: Response) => void> = []; let googleReads = 0; let holdReads = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(new Request(input).url);
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped:true, enabled:true, syncEnabled:true, liveEnabled:true, writesEnabled:false, provider:'google_calendar' });
    if (url.pathname.endsWith('/visits') && url.searchParams.get('source') === 'google') {
      googleReads++;
      if(holdReads)return await new Promise<Response>(resolve => pending.push(resolve));
      return Response.json({status:'available',events:[{id:'baseline',title:'Baseline Google event',starts_at:'2026-12-29T00:00:00.000Z',ends_at:'2026-12-29T00:30:00.000Z'}]});
    }
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json([]);
    return Response.json({});
  }) as typeof fetch;
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{await act(async()=>root.unmount());globalThis.fetch=originalFetch;resetApiBase();cleanup();});
  const session: Session = {profile:{user:{id:'refresh-owner',email:'x@example.invalid',display_name:'X'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'office_staff'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ScheduleView))));await new Promise(r=>setTimeout(r,50));});
  const initialReads=googleReads;
  await chooseCalendarDate(dom.window.document,'cabms-appointment-date-filter','2026-12-29');
  await act(async()=>{await new Promise(r=>setTimeout(r,30));});
  holdReads=true;
  const baselineReads=googleReads;
  const refresh=()=>Array.from(dom.window.document.querySelectorAll('button')).find(b=>/^(Refresh|Refreshing).*Google Calendar|^Refreshing\.\.\.$/.test(b.textContent?.trim()??''));
  assert.equal(googleReads,baselineReads,'fixed-date initial read completed before the refresh race');
  await act(async()=>{refresh()!.click();await new Promise(r=>setTimeout(r,20));});
  assert.equal(pending.length,1,'first manual refresh request is pending');
  await act(async()=>{refresh()!.click();await new Promise(r=>setTimeout(r,20));});
  assert.equal(pending.length,2,'second manual refresh request is pending before responses resolve');
  assert.equal(googleReads,baselineReads+2,'both manual refreshes started distinct reads');
  const response=(title:string)=>Response.json({status:'available',events:[{id:title,title,starts_at:'2026-12-29T00:00:00.000Z',ends_at:'2026-12-29T00:30:00.000Z'}]});
  await act(async()=>{pending[1](response('Newer Google event'));await new Promise(r=>setTimeout(r,20));});
  assert.match(dom.window.document.body.textContent??'',/Newer Google event/);
  await act(async()=>{pending[0](response('Stale Google event'));await new Promise(r=>setTimeout(r,20));});
  assert.match(dom.window.document.body.textContent??'',/Newer Google event/);
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Stale Google event/);
});

test('Google disabled response clears previously displayed event cards and calendar markers', async t => {
  const {dom,cleanup}=setupDom(); const originalFetch=globalThis.fetch; setApiBase('http://localhost'); let refreshDisabled=false;
  globalThis.fetch=(async(input:RequestInfo|URL)=>{const url=new URL(new Request(input).url);
    if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:true,enabled:true,syncEnabled:true,liveEnabled:true,writesEnabled:false,provider:'google_calendar'});
    if(url.pathname.endsWith('/visits')&&url.searchParams.get('source')==='google'){
      return refreshDisabled?Response.json({status:'disabled',events:[]}):Response.json({status:'available',events:[{id:'event-to-clear',title:'Event to clear',starts_at:'2026-12-29T00:00:00.000Z',ends_at:'2026-12-29T00:30:00.000Z'}]});
    }
    if(url.pathname.endsWith('/visits'))return Response.json([]); if(url.pathname.endsWith('/compliance-jobs'))return Response.json([]); return Response.json({});
  }) as typeof fetch;
  const root=createRoot(dom.window.document.getElementById('root')!); t.after(async()=>{await act(async()=>root.unmount());globalThis.fetch=originalFetch;resetApiBase();cleanup();});
  const session:Session={profile:{user:{id:'clear-owner',email:'x@example.invalid',display_name:'X'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'office_staff'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ScheduleView))));await new Promise(r=>setTimeout(r,40));});
  await chooseCalendarDate(dom.window.document,'cabms-appointment-date-filter','2026-12-29');
  assert.ok(dom.window.document.querySelector('[data-testid="google-calendar-event-card"]'),'available response displays Google event');
  refreshDisabled=true;
  const refresh=Array.from(dom.window.document.querySelectorAll('button')).find(b=>b.textContent?.trim()==='Refresh Google Calendar' || b.textContent?.trim()==='Refreshing...');
  assert.ok(refresh); await act(async()=>{refresh!.click();await new Promise(r=>setTimeout(r,30));});
  assert.equal(dom.window.document.querySelector('[data-testid="google-calendar-event-card"]'),null,'disabled response clears the event card');
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Event to clear/);
  assert.match(dom.window.document.body.textContent??'',/Google Calendar live read is disabled/);
});

test('Calendar config failure and missing mapping do not invent a provider or claim appointment sync', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  let configMode: 'missing' | 'failure' | 'network' = 'missing';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendar-config')) {
      if (configMode === 'failure') return new Response('Unavailable', { status: 503 });
      if (configMode === 'network') throw new Error('synthetic network failure');
      return Response.json({ mapped: false, provider: null, enabled: false, syncEnabled: false, liveEnabled: false, writesEnabled: false,
        calendarId: null, calendarUrl: null, embedUrl: null });
    }
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json(url.searchParams.has('view') ? [] : { jobs: [], after: null });
    return Response.json({});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; resetApiBase(); cleanup(); });
  const session: Session = { profile: { user: { id: 'u1', email: 'office@example.invalid', display_name: 'Office' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] }, workspaceId: 'solarcell',
    selectWorkspace: () => {}, token: async () => 'token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  assert.equal(container.querySelector('iframe[title="Google Calendar"]'), null);
  assert.match(container.textContent ?? '', /Provider: unavailable/);
  assert.match(container.textContent ?? '', /Calendar display mapping: not configured/);
  assert.match(container.textContent ?? '', /Appointment synchronization: not verified/);

  configMode = 'failure';
  await act(async () => root.render(React.createElement('div')));
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  assert.match(container.textContent ?? '', /HTTP 503/);
  assert.equal(container.querySelector('iframe[title="Google Calendar"]'), null);
  configMode = 'network';
  await act(async () => root.render(React.createElement('div')));
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  assert.match(container.textContent ?? '', /Calendar configuration unavailable/);
  assert.match(container.textContent ?? '', /Appointment synchronization: not verified/);
  await act(async () => root.unmount());
});

test('Calendar request does not start after a stale workspace token resolves', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  let resolveSolarToken!: (token: string) => void;
  const solarToken = new Promise<string>(resolve => { resolveSolarToken = resolve; });
  const calendarWorkspaces: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendar-config')) {
      const workspace = url.pathname.split('/').at(-2)!;
      calendarWorkspaces.push(workspace);
      return Response.json({ mapped: true, provider: 'workspace_provider_b', enabled: false, syncEnabled: false, liveEnabled: false,
        writesEnabled: false, calendarId: 'b@example.invalid', calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=b', embedUrl: 'https://calendar.google.com/calendar/embed?src=business-b' });
    }
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json(url.searchParams.has('view') ? [] : { jobs: [], after: null });
    return Response.json({});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; resetApiBase(); cleanup(); });
  const makeSession = (workspaceId: Session['workspaceId']): Session => ({ profile: { user: { id: 'u1', email: 'office@example.invalid', display_name: 'Office' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }, { workspace_id: 'smart_home', name: 'Smart Home', role: 'office_staff' }] }, workspaceId,
    selectWorkspace: () => {}, token: workspaceId === 'solarcell' ? () => solarToken : async () => 'token-b', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('solarcell') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('smart_home') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  resolveSolarToken('stale-token');
  await flush();
  assert.deepEqual(calendarWorkspaces, ['smart_home'], 'the obsolete token completion cannot trigger a request for the prior workspace');
  assert.match(container.textContent ?? '', /workspace_provider_b/);
  await act(async () => root.unmount());
});

test('Calendar configuration timeout bounds token, fetch, and JSON phases', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  setApiBase('http://localhost');
  let phase: 'token' | 'fetch' | 'json' = 'token';
  let expire: (() => void) | null = null;
  (globalThis as any).setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 15000) expire = () => typeof callback === 'function' && callback(...args);
    return originalSetTimeout(callback as any, delay, ...args);
  }) as unknown as typeof setTimeout;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendar-config')) {
      if (phase === 'fetch') return new Promise<Response>(() => {});
      if (phase === 'json') return { ok: true, status: 200, json: () => new Promise(() => {}) } as Response;
      return Response.json({ mapped: true, provider: 'should-not-load', embedUrl: 'https://calendar.google.com/calendar/embed?src=late' });
    }
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json(url.searchParams.has('view') ? [] : { jobs: [], after: null });
    return Response.json({});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.setTimeout = originalSetTimeout; globalThis.clearTimeout = originalClearTimeout; resetApiBase(); cleanup(); });
  const session: Session = { profile: { user: { id: 'u1', email: 'office@example.invalid', display_name: 'Office' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] }, workspaceId: 'solarcell', selectWorkspace: () => {},
    token: () => phase === 'token' ? new Promise<string>(() => {}) : Promise.resolve('token'), login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = () => act(async () => { await new Promise(resolve => originalSetTimeout(resolve, 0)); });
  for (const nextPhase of ['token', 'fetch', 'json'] as const) {
    phase = nextPhase;
    expire = null;
    await act(async () => root.render(React.createElement('div')));
    await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
    await flush();
    assert.equal(typeof expire, 'function', `timeout is installed during ${phase}`);
    await act(async () => expire!());
    await flush();
    assert.match(container.textContent ?? '', /Calendar configuration request timed out/, `${phase} timeout is rendered`);
    assert.equal(container.querySelector('iframe[title="Google Calendar"]'), null);
  }
  await act(async () => root.unmount());
});

test('late rejected Calendar fetch after switching workspace cannot publish an error for the new business', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  let rejectOld!: (error: Error) => void;
  const oldRequest = new Promise<Response>((_resolve, reject) => { rejectOld = reject; });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendar-config') && url.pathname.includes('/solarcell/')) return oldRequest;
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: true, provider: 'workspace_provider_b', enabled: false, syncEnabled: false,
      liveEnabled: false, writesEnabled: false, calendarId: 'b@example.invalid', calendarUrl: null, embedUrl: 'https://calendar.google.com/calendar/embed?src=b' });
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json(url.searchParams.has('view') ? [] : { jobs: [], after: null });
    return Response.json({});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; resetApiBase(); cleanup(); });
  const makeSession = (workspaceId: Session['workspaceId']): Session => ({ profile: { user: { id: 'u1', email: 'office@example.invalid', display_name: 'Office' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }, { workspace_id: 'smart_home', name: 'Smart Home', role: 'office_staff' }] }, workspaceId,
    selectWorkspace: () => {}, token: async () => 'token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('solarcell') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('smart_home') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  assert.match(container.textContent ?? '', /workspace_provider_b/);
  rejectOld(new Error('obsolete request failed'));
  await flush();
  assert.match(container.textContent ?? '', /workspace_provider_b/);
  assert.doesNotMatch(container.textContent ?? '', /obsolete request failed|Calendar configuration unavailable/);
  await act(async () => root.unmount());
});

test('Calendar config response that finishes after a business switch cannot replace the current business mapping', async t => {
  const { dom, cleanup } = setupDom();
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  let resolveSolar!: (response: Response) => void;
  let resolveSolarJson!: (data: unknown) => void;
  let resolveSmart!: (response: Response) => void;
  let solarFetchSignal: AbortSignal | null = null;
  const solarFetch = new Promise<Response>(resolve => { resolveSolar = resolve; });
  const smartFetch = new Promise<Response>(resolve => { resolveSmart = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendar-config') && url.pathname.includes('/solarcell/')) {
      solarFetchSignal = init?.signal as AbortSignal;
      return solarFetch;
    }
    if (url.pathname.endsWith('/calendar-config')) return smartFetch;
    if (url.pathname.endsWith('/visits')) return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json(url.searchParams.has('view') ? [] : { jobs: [], after: null });
    return Response.json({});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; resetApiBase(); cleanup(); });
  const makeSession = (workspaceId: Session['workspaceId']): Session => ({ profile: { user: { id: 'u1', email: 'office@example.invalid', display_name: 'Office' },
    memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }, { workspace_id: 'smart_home', name: 'Smart Home', role: 'office_staff' }] }, workspaceId,
    selectWorkspace: () => {}, token: async () => 'token', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '' });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('solarcell') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  await flush();
  const solarResponse = { ok: true, status: 200, json: () => new Promise(resolve => { resolveSolarJson = resolve; }) } as Response;
  await act(async () => { resolveSolar(solarResponse); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(typeof resolveSolarJson, 'function', 'the first response has entered its pending JSON parse');
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: makeSession('smart_home') }, React.createElement(CabmsProvider, null, React.createElement(ScheduleView)))));
  assert.equal(container.querySelector('iframe[title="Google Calendar"]'), null, 'new workspace shows no prior iframe while its config is pending');
  assert.doesNotMatch(container.textContent ?? '', /stale_provider/);
  await act(async () => resolveSmart(Response.json({ mapped: true, provider: 'workspace_provider_b', enabled: false,
    syncEnabled: false, liveEnabled: false, writesEnabled: false, calendarId: 'b@example.invalid', calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=b', embedUrl: 'https://calendar.google.com/calendar/embed?src=business-b' })));
  await flush();
  assert.match(container.textContent ?? '', /workspace_provider_b/);
  assert.equal((solarFetchSignal as unknown as AbortSignal | null)?.aborted, true, 'the prior workspace request is aborted');

  await act(async () => { resolveSolarJson({ mapped: true, provider: 'stale_provider', enabled: true, calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=stale', embedUrl: 'https://calendar.google.com/calendar/embed?src=stale' }); await Promise.resolve(); });
  await flush();
  assert.match(container.textContent ?? '', /workspace_provider_b/);
  assert.doesNotMatch(container.textContent ?? '', /stale_provider/);
  await act(async () => root.unmount());
});

test('ComplianceWork Business filter scopes displayed jobs and new-job destination without switching activeWorkspace', async t => {
  const { dom, cleanup } = setupDom();
  t.after(cleanup);

  const jobsByWorkspace: Record<string, any[]> = {
    solarcell: [
      { id: 'j-solar', workspace_id: 'solarcell', title: 'Solar Job', status: 'OPEN', customer_name: 'Alice', site_address: '1 Sun St', technician: 'Dave' },
    ],
    smart_home: [
      { id: 'j-smart', workspace_id: 'smart_home', title: 'Smart Home Job', status: 'OPEN', customer_name: 'Bob', site_address: '2 Home Ave', technician: 'Eve' },
    ],
    cctv: [
      { id: 'j-cctv', workspace_id: 'cctv', title: 'CCTV Job', status: 'OPEN', customer_name: 'Cara', site_address: '3 Cam Rd', technician: 'Max' },
    ],
  };

  const api: any = {
    list: async (ws: string) => jobsByWorkspace[ws] ?? [],
    publishedTypes: async () => [
      { id: 'jt-1', name: 'Standard Service', current_policy_version_id: 'pol-1', missing_mandatory_forms: [], required_forms: [], optional_forms: [] },
    ],
    technicians: async () => [{ id: 't1', display_name: 'Dave' }],
  };

  const memberships = [
    { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
    { workspace_id: 'smart_home', name: 'Gold Coast Smart Home Solutions', role: 'owner_admin' },
    { workspace_id: 'cctv', name: 'Gold Coast CCTV', role: 'owner_admin' },
  ];

  const workspaceChanges: string[] = [];
  let currentWorkspace = 'solarcell';
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = async () => act(async () => { await new Promise(r => setTimeout(r, 20)); });

  const renderWork = async () => {
    await act(async () => {
      root.render(
        React.createElement(ComplianceWork as any, {
          actorId: 'u1',
          api,
          activeWorkspace: currentWorkspace,
          onWorkspace: (ws: string) => {
            workspaceChanges.push(ws);
            currentWorkspace = ws;
          },
          memberships,
          screen: 'jobs',
          onJobs: () => {},
          onForm: () => {},
          onLogin: async () => {},
        })
      );
    });
    await flush();
  };

  await renderWork();

  const businessSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Business"]')!;
  assert.ok(businessSelect, 'Business filter select is rendered');
  assert.equal(businessSelect.value, 'all');

  // Filtering by CCTV updates displayed records and Create New Job destination without calling onWorkspace
  await act(async () => {
    triggerReactChange(businessSelect, 'cctv');
  });
  await flush();
  assert.equal(workspaceChanges.length, 0, 'Business filter must not invoke onWorkspace');
  assert.match(container.textContent || '', /CCTV Job/);
  assert.doesNotMatch(container.textContent || '', /Solar Job/);

  const createBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Create New Job'))!;
  await act(async () => {
    createBtn.click();
  });
  await flush();
  assert.match(container.textContent || '', /Destination business:\s*Gold Coast CCTV/);

  const cancelBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;
  await act(async () => {
    cancelBtn.click();
  });

  // Resetting Business filter to 'all' uses activeWorkspace as destination
  await act(async () => {
    triggerReactChange(businessSelect, 'all');
  });
  await flush();
  assert.equal(workspaceChanges.length, 0, 'Resetting Business filter to all must not invoke onWorkspace');
  assert.match(container.textContent || '', /Solar Job/);
  assert.match(container.textContent || '', /CCTV Job/);

  const createBtn2 = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Create New Job'))!;
  await act(async () => {
    createBtn2.click();
  });
  await flush();
  assert.match(container.textContent || '', /Destination business:\s*Solarcell/);

  const cancelBtn2 = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;
  await act(async () => {
    cancelBtn2.click();
  });

  // When activeWorkspace changes while Business === 'all', new-job destination follows activeWorkspace
  currentWorkspace = 'smart_home';
  await renderWork();
  const createBtn3 = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Create New Job'))!;
  await act(async () => {
    createBtn3.click();
  });
  await flush();
  assert.match(container.textContent || '', /Destination business:\s*Gold Coast Smart Home Solutions/);

  await act(async () => {
    root.unmount();
  });
});

test('authenticated dashboard shows active-work cards only while retaining completed and cancelled history filters', async t => {
  const { dom, cleanup } = setupDom();
  t.after(cleanup);
  const memberships = [
    { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
    { workspace_id: 'smart_home', name: 'Smart Home', role: 'owner_admin' },
    { workspace_id: 'cctv', name: 'CCTV', role: 'owner_admin' },
  ];
  const api: any = { list: async () => [] };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ComplianceWork as any, {
      actorId: 'owner-1', api, activeWorkspace: 'solarcell', onWorkspace: () => {}, memberships,
      screen: 'dashboard', onJobs: () => {}, onForm: () => {}, onLogin: async () => {},
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const cards = Array.from(container.querySelectorAll('[data-testid^="dashboard-status-card-"]'))
    .map(card => card.getAttribute('data-testid'));
  assert.deepEqual(cards, [
    'dashboard-status-card-open',
    'dashboard-status-card-scheduled',
    'dashboard-status-card-in_progress',
  ]);
  const status = container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');
  assert.ok(status, 'status history filter remains available');
  assert.ok(Array.from(status.options).some(option => option.value === 'COMPLETED'));
  assert.ok(Array.from(status.options).some(option => option.value === 'CANCELLED'));
  await act(async () => root.unmount());
});

test('All Businesses dashboard shows authorized owning-business jobs once and filters by business', async t => {
  const { dom, cleanup } = setupDom();
  t.after(cleanup);
  const memberships = [
    { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
    { workspace_id: 'smart_home', name: 'Smart Home', role: 'owner_admin' },
    { workspace_id: 'cctv', name: 'CCTV', role: 'owner_admin' },
  ];
  const solarJob = {
    id: 'job-solar-1', workspace_id: 'solarcell', title: 'Solar Job', status: 'OPEN', version: 1,
    policy_id: null, assignee_id: null, technician: null, photo_cap: null, photo_count: 0,
  };
  const cctvJob = {
    id: 'job-cctv-1', workspace_id: 'cctv', title: 'CCTV Job', status: 'OPEN', version: 1,
    policy_id: null, assignee_id: null, technician: null, photo_cap: null, photo_count: 0,
  };
  const calls: string[] = [];
  const api: any = {
    list: async (workspace: string) => {
      calls.push(workspace);
      if (workspace === 'solarcell') return [solarJob];
      if (workspace === 'cctv') return [cctvJob, solarJob];
      return [];
    },
  };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  const flush = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => {
    root.render(React.createElement(ComplianceWork as any, {
      actorId: 'owner-1', api, activeWorkspace: 'solarcell', onWorkspace: () => {}, memberships,
      screen: 'dashboard', onJobs: () => {}, onForm: () => {}, onLogin: async () => {},
    }));
  });
  await flush();
  const panel = container.querySelector('[data-testid="operational-jobs-panel"]')!;
  assert.match(panel.textContent || '', /All Businesses Operational Jobs/);
  assert.equal(Array.from(panel.querySelectorAll('button')).filter(button => button.textContent?.includes('Solar Job')).length, 1);
  assert.equal(Array.from(panel.querySelectorAll('button')).filter(button => button.textContent?.includes('CCTV Job')).length, 1);
  assert.doesNotMatch(panel.textContent || '', /Cross-company work orders/);
  assert.deepEqual(calls.slice(0, 3).sort(), ['cctv', 'smart_home', 'solarcell']);

  const business = container.querySelector<HTMLSelectElement>('select[aria-label="Business"]')!;
  await act(async () => { triggerReactChange(business, 'cctv'); });
  await flush();
  const filteredPanel = container.querySelector('[data-testid="operational-jobs-panel"]')!;
  assert.match(filteredPanel.textContent || '', /CCTV Job/);
  assert.doesNotMatch(filteredPanel.textContent || '', /Solar Job/);
  await act(async () => root.unmount());
});

test('JobsView (Simulated) separates Active business (theme/destination) from Filter jobs by business (display only)', async t => {
  const { dom, cleanup } = setupDom();
  t.after(cleanup);

  let ctxRef!: ReturnType<typeof useCabms>;
  const Probe: React.FC = () => {
    ctxRef = useCabms();
    return React.createElement(JobsView);
  };

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(CabmsProvider, null, React.createElement(Probe)));
  });

  const activeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Active business"]')!;
  const filterSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Filter jobs by business"]')!;
  assert.ok(activeSelect && filterSelect);
  assert.equal(ctxRef.activeBrandId, 'solarcell');

  // Filter jobs by business -> all: shows CCTV & Smart Home jobs without changing activeBrandId
  await act(async () => {
    triggerReactChange(filterSelect, 'all');
  });
  assert.equal(ctxRef.activeBrandId, 'solarcell', 'Filter jobs by business must not change activeBrandId/theme');
  assert.match(container.textContent || '', /Emergency Aircon Automation Inverter Reset/);

  // Create New Job destination remains Solarcell
  const createBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Create New Job'))!;
  await act(async () => {
    createBtn.click();
  });
  assert.match(container.textContent || '', /Destination business:\s*Solarcell/);
  const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]')!;
  await act(async () => {
    closeBtn.click();
  });

  // Changing Active business -> smart_home updates activeBrandId/theme and Create New Job destination
  await act(async () => {
    triggerReactChange(activeSelect, 'smart_home');
  });
  assert.equal(ctxRef.activeBrandId, 'smart_home');
  const createBtn2 = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Create New Job'))!;
  await act(async () => {
    createBtn2.click();
  });
  assert.match(container.textContent || '', /Destination business:\s*Smart Home Solutions/);

  await act(async () => {
    root.unmount();
  });
});
