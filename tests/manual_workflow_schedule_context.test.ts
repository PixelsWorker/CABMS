import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { isValidCalendarDate, manualDraftOpenConflictMessage, ScheduleView } from '../src/views/ScheduleView.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';
import { JobError, jobsClient, type Job } from '../src/services/complianceJobsClient.ts';
import { ManualWorkflowView } from '../src/views/ManualWorkflowView.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { formatDateOnly } from '../src/components/DatePicker.tsx';
import { chooseCalendarDate } from './support/datePickerInteraction.ts';

test('Manual Workflow keeps schedule-origin appointment only for its originating job', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const names = ['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, { configurable:true,writable:true,
    value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name] });
  const appointments: Array<{date:string;time:string}|undefined> = [];
  const StubSchedule = (props:any) => { appointments.push(props.initialAppointment); return null; };
  const StubCompliance = (props:any):React.ReactElement => props.screen==='jobs' ? React.createElement('div',null,
    React.createElement('button',{onClick:()=>props.onWorkOrderSelected({id:'JOB-2',workspace_id:'solarcell'})},'Choose another job'),
    React.createElement('button',{onClick:()=>props.onWorkOrderSelected(null)},'Clear job'),
    React.createElement('button',{onClick:()=>props.onWorkOrderSelected({id:'JOB-1',workspace_id:'solarcell'})},'Reselect first job')) : React.createElement('div');
  const session:Session={profile:{user:{id:'schedule-owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const[name,descriptor]of prior){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}});
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,
    React.createElement(ManualWorkflowView,{entry:{source:'schedule',workspaceId:'solarcell',jobId:'JOB-1',date:'2026-12-24',time:'14:30'},scheduleComponent:StubSchedule,complianceComponent:StubCompliance})))));
  assert.deepEqual(appointments.at(-1),{date:'2026-12-24',time:'14:30'});
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Choose another job')!.click());
  assert.equal(appointments.at(-1),undefined,'another selected job must not inherit schedule-origin appointment');
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Clear job')!.click());
  assert.equal(appointments.at(-1),undefined,'cleared selection must not retain schedule-origin appointment');
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Reselect first job')!.click());
  assert.equal(appointments.at(-1),undefined,'cleared appointment must not return when the original job is reselected');
});

test('Manual Workflow carries a schedule appointment to a job created from a handoff with no job ID', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url:'http://localhost' });
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const appointments:Array<{date:string;time:string}|undefined>=[];
  const StubSchedule=(props:any)=>{appointments.push(props.initialAppointment);return null;};
  const StubCompliance=(props:any):React.ReactElement=>props.screen==='jobs'?React.createElement('button',{onClick:()=>props.onWorkOrderCreated({id:'CREATED-JOB',workspace_id:'solarcell',appointment:null})},'Create first job'):React.createElement('div');
  const session:Session={profile:{user:{id:'schedule-owner-no-job',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const[key,descriptor]of prior){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}});
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ManualWorkflowView,{entry:{source:'schedule',workspaceId:'solarcell',date:'2026-12-25',time:'09:15'},scheduleComponent:StubSchedule,complianceComponent:StubCompliance})))));
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Create first job')!.click());
  assert.deepEqual(appointments.at(-1),{date:'2026-12-25',time:'09:15'},'a job created from a schedule handoff retains its appointment');
});

test('Manual Workflow clears a saved visit and pending appointment attempt when the job is cleared', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url:'http://localhost' });
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const scheduleProps:Array<any>=[];
  const workflowStates:Array<any>=[];
  const StubSchedule=(props:any)=>{scheduleProps.push(props);return null;};
  const StubCompliance=(props:any):React.ReactElement=>props.screen==='jobs'?React.createElement('div',null,
    React.createElement('button',{onClick:()=>props.onWorkOrderCreated({id:'DRAFT-1',workspace_id:'solarcell',appointment:{date:'2026-12-26',time:'10:45'}})},'Create scheduled job'),
    React.createElement('button',{onClick:()=>props.onWorkOrderSelected(null)},'Clear selected job'),
    React.createElement('button',{onClick:()=>props.onWorkOrderSelected({id:'DRAFT-1',workspace_id:'solarcell'})},'Reselect cleared job')):React.createElement('div');
  const session:Session={profile:{user:{id:'schedule-owner-clear',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const[key,descriptor]of prior){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}});
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(ManualWorkflowView,{entry:{source:'sidebar',workspaceId:'solarcell'},scheduleComponent:StubSchedule,complianceComponent:StubCompliance,onWorkflowStateForTest:(state:any)=>workflowStates.push(state)})))));
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Create scheduled job')!.click());
  assert.deepEqual(scheduleProps.at(-1)?.initialAppointment,{date:'2026-12-26',time:'10:45'});
  assert.ok(scheduleProps.at(-1)?.autoSaveAttempt,'created appointment has a pending save attempt');
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Clear selected job')!.click());
  assert.equal(workflowStates.at(-1)?.workOrder,null);
  assert.equal(workflowStates.at(-1)?.visit,null,'clear immediately removes the saved visit');
  assert.equal(workflowStates.at(-1)?.appointment,null,'clear immediately removes the pending appointment');
  assert.equal(workflowStates.at(-1)?.appointmentAttempt,null,'clear immediately removes the pending save attempt');
  assert.equal(dom.window.document.querySelectorAll('button').length>0,true,'workflow remains mounted after clear');
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Reselect cleared job')!.click());
  assert.equal(scheduleProps.at(-1)?.initialAppointment,undefined,'clearing and reselecting does not restore appointment state');
  assert.equal(scheduleProps.at(-1)?.autoSaveAttempt,undefined,'clearing and reselecting does not restore the pending save attempt');
  await act(async()=>scheduleProps.at(-1)?.onVisitSaved({visit_id:'VISIT-1',job_id:'DRAFT-1',workspace_id:'solarcell'}));
  assert.ok(scheduleProps.at(-1)?.initialJobId==='DRAFT-1','saved visit is associated with the selected job');
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Clear selected job')!.click());
  await act(async()=>Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Reselect cleared job')!.click());
  assert.equal(scheduleProps.at(-1)?.initialAppointment,undefined,'clearing a job with saved visit state drops it');
});

test('manual draft lifecycle conflict gives conditional baseline setup guidance', () => {
  const message = manualDraftOpenConflictMessage(new JobError(409, {
    code: 'JOB_STATE_CONFLICT', detail: "This action is unavailable in the job's current state.",
  }));
  assert.match(message ?? '', /Refresh to check whether its status changed/);
  assert.match(message ?? '', /approved manual requirements baseline/);
  assert.equal(manualDraftOpenConflictMessage(new JobError(409, { code: 'VERSION_CONFLICT' })), null,
    'unrelated scheduling conflicts keep their existing error handling');
});

test('manual job client creates an untyped draft with its owning business and stable request key', async () => {
  const originalFetch = globalThis.fetch;
  const captured: { url: string; method: string | undefined; body: unknown; key: string | null }[] = [];
  try {
    globalThis.fetch = async (input, init = {}) => {
      captured.push({ url: String(input), method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
        key: new Headers(init.headers).get('Idempotency-Key') });
      return Response.json({ job_id: 'manual-draft-1', operation_id: 'create-op-1', status: 'DRAFT', version: 1 });
    };
    const client = jobsClient(async () => 'synthetic-token');
    const body = { workflow_kind: 'MANUAL' as const, brand_id: 'solarcell', customer_id: 'customer-1', customer_name: 'Test Customer',
      title: 'Replace switchboard', site_address: '1 Example Street', assignee_id: null };
    const receipt = await client.createManual('solarcell', body, 'create-key-1');
    assert.equal(receipt.status, 'DRAFT');
    assert.equal(captured[0]?.method, 'POST');
    assert.match(captured[0]?.url ?? '', /\/workspaces\/solarcell\/compliance-jobs$/);
    assert.deepEqual(captured[0]?.body, body);
    assert.equal(captured[0]?.key, 'create-key-1');
  } finally { globalThis.fetch = originalFetch; }
});

test('opening a manual draft uses the same job version, operation key and no job-type fields', async () => {
  const originalFetch = globalThis.fetch;
  const captured: { url: string; method: string | undefined; body: unknown; key: string | null; ifMatch: string | null }[] = [];
  try {
    globalThis.fetch = async (input, init = {}) => {
      captured.push({ url: String(input), method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
        key: new Headers(init.headers).get('Idempotency-Key'), ifMatch: new Headers(init.headers).get('If-Match') });
      return Response.json({ job_id: 'manual-draft-1', operation_id: 'open-op-1', status: 'OPEN', version: 2 });
    };
    const client = jobsClient(async () => 'synthetic-token');
    const draft: Job = { id: 'manual-draft-1', workspace_id: 'solarcell', title: 'Replace switchboard', status: 'DRAFT', version: 1,
      workflow_kind: 'MANUAL', brand_id: 'solarcell', job_type_id: null, policy_id: null, assignee_id: 'tech-1', technician: 'Synthetic tech',
      photo_cap: null, photo_count: 0 };
    const receipt = await client.openManual(draft, 'open-key-1');
    assert.equal(receipt.status, 'OPEN');
    assert.equal(captured[0]?.method, 'POST');
    assert.match(captured[0]?.url ?? '', /\/compliance-jobs\/manual-draft-1\?operation=OPEN$/);
    assert.deepEqual(captured[0]?.body, {});
    assert.equal(captured[0]?.key, 'open-key-1');
    assert.equal(captured[0]?.ifMatch, '"1"');
  } finally { globalThis.fetch = originalFetch; }
});

test('lost visit response with missing receipt verifies the OPEN same-workspace job and retries the frozen key and payload', async () => {
  const originalFetch = globalThis.fetch;
  const writes: { body: unknown; key: string | null }[] = [];
  let first = true;
  try {
    globalThis.fetch = async (input, init = {}) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith('/visits') && request.method === 'POST') {
        writes.push({ body: await request.json(), key: request.headers.get('Idempotency-Key') });
        if (first) { first = false; return Response.json({ detail: 'synthetic lost response' }, { status: 503 }); }
        return Response.json({ visit_id: 'visit-recovered', job_id: 'job-recovered' });
      }
      if (url.pathname.endsWith('/visits') && request.method === 'GET') return Response.json({ detail: 'receipt absent' }, { status: 404 });
      if (url.pathname.endsWith('/compliance-jobs/job-recovered') && request.method === 'GET') return Response.json({
        job: { id: 'job-recovered', workspace_id: 'solarcell', workflow_kind: 'MANUAL', status: 'OPEN', assignee_id: 'tech-1' },
        requirements: [], history: [],
      });
      return Response.json({ detail: 'unexpected request' }, { status: 404 });
    };
    const client = jobsClient(async () => 'synthetic-token');
    const payload = { visit_id: 'stable-visit', version: 1, job_id: 'job-recovered', technician_id: 'tech-1',
      starts_at: '2026-12-20T00:45:00.000Z', duration_minutes: 60, status: 'SCHEDULED' as const, reason: '' };
    const error = await (async () => { try { await client.saveVisit('solarcell', payload, 'stable-visit-key', true); return null; } catch (e) { return e; } })();
    assert.ok(error instanceof JobError);
    await error.reconcile?.();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0], 'retry reuses the original request body and idempotency key');
    assert.equal(writes[0]?.key, 'stable-visit-key');
  } finally { globalThis.fetch = originalFetch; }
});

test('Manual Workflow schedule keeps fetched visit data across date views and preselects its work order', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key],
  });
  const cleanupDom = () => {
    dom.window.close();
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  const workspace = 'solarcell';
  const jobId = 'manual-workflow-job';
  const visitDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const visitStart = new Date(`${visitDate}T09:00:00+10:00`).toISOString();
  let visitSaveRequests = 0;
  let staleDraft = false;
  let staleOpenRequests = 0;
  let visitWriteBody: Record<string, unknown> | null = null;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (staleDraft && url.pathname.endsWith('/compliance-jobs/'+jobId)) {
      if (request.method === 'POST') {
        staleOpenRequests++;
        return Response.json({code:'JOB_STATE_CONFLICT'}, {status:409});
      }
      return Response.json({job:{id:jobId,workspace_id:workspace,workflow_kind:'MANUAL',status:'OPEN',
        version:3,assignee_id:'tech-manual',title:'Manual workflow work order'},requirements:[]});
    }
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: false, provider: null, enabled: false,
      syncEnabled: false, liveEnabled: false, writesEnabled: false, calendarId: null, calendarUrl: null, embedUrl: null });
    if (url.pathname.endsWith('/visits') && request.method === 'POST') {
      visitSaveRequests++;
      visitWriteBody = await request.json() as Record<string, unknown>;
      return Response.json({ visit_id: 'visit-manual-workflow', job_id: jobId, starts_at: visitStart });
    }
    if (url.pathname.endsWith('/visits')) return Response.json([{
      visit_id: 'visit-manual-workflow', version: 1, workspace_id: workspace, job_id: jobId,
      title: 'Manual workflow appointment', starts_at: visitStart, duration_minutes: 60,
      status: 'SCHEDULED', technician: 'Synthetic technician', technician_id: 'tech-manual', job_status: 'OPEN',
    }, {
      visit_id: 'visit-other-work-order', version: 1, workspace_id: workspace, job_id: 'other-job',
      title: 'Unrelated appointment', starts_at: visitStart, duration_minutes: 60,
      status: 'SCHEDULED', technician: 'Synthetic technician', technician_id: 'tech-manual', job_status: 'OPEN',
    }]);
    if (url.pathname.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'technicians') {
      return Response.json([{ id: 'tech-manual', display_name: 'Synthetic technician' }]);
    }
    if (url.pathname.endsWith('/compliance-jobs')) return Response.json({
      jobs: [{ id: jobId, workspace_id: workspace, title: 'Manual workflow work order', status: staleDraft ? 'DRAFT' : 'OPEN', workflow_kind: 'MANUAL', version: staleDraft ? 1 : 3, assignee_id: 'tech-manual' }],
      after: null,
    });
    return Response.json({ detail: 'Unexpected schedule request' }, { status: 404 });
  });
  setApiBase('http://localhost');

  const session: Session = {
    profile: { user: { id: 'manual-workflow-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: workspace, name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: workspace, selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const container = dom.window.document.getElementById('root') as HTMLDivElement;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    mock.restoreAll();
    resetApiBase();
    cleanupDom();
  });
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { initialJobId: jobId, initialAppointment: { date: visitDate, time: '10:45' } }))));
  await flush();

  assert.match(container.querySelector('[data-testid="manual-workflow-schedule-job-context"]')?.textContent ?? '', new RegExp(jobId));
  assert.equal(container.querySelector('[data-testid="calendar-view-month"]')?.closest('[hidden]'), null,
    'native month view remains available in the primary calendar');
  const visibleAppointmentDate = container.querySelector<HTMLInputElement>('#cabms-appointment-date-filter');
  assert.ok(visibleAppointmentDate && visibleAppointmentDate.closest('[hidden]') === null, 'CABMS appointment date filter remains visible');
  assert.equal(visibleAppointmentDate.value, formatDateOnly(visitDate));
  assert.match(container.textContent ?? '', /2 visits scheduled/, 'standalone schedule continues to show all workspace visits');

  const dateInput = container.querySelector<HTMLInputElement>('#schedule-calendar-date');
  const timeInput = container.querySelector<HTMLInputElement>('input[type="time"]');
  assert.equal(dateInput?.value, formatDateOnly(visitDate), 'the workflow appointment date is prefilled');
  assert.equal(timeInput?.value, '10:45', 'the workflow appointment time is prefilled');
  assert.equal(visitSaveRequests, 0, 'prefilling does not persist a visit before explicit confirmation');
  const workOrder = container.querySelector<HTMLSelectElement>('select[aria-label="Work order"]');
  assert.equal(workOrder?.value, jobId, 'the selected Manual Workflow job, not a different job, is preselected');
  const saveVisit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Save visit');
  assert.ok(saveVisit && !saveVisit.disabled, 'the user can explicitly confirm the prefilled appointment');
  assert.equal(visitSaveRequests, 0, 'the non-workflow schedule path still waits for explicit confirmation');
  await act(async () => saveVisit.click());
  assert.equal(visitSaveRequests, 1, 'the legacy non-workflow Save visit still works explicitly');

  const returnDate = new Date(`${visitDate}T12:00:00Z`);
  returnDate.setUTCDate(returnDate.getUTCDate() + 1);
  const nextDate = returnDate.toISOString().slice(0, 10);
  let workflowEntry: { workspaceId: string; date: string; time: string } | null = null;
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { initialAppointment: { date: nextDate, time: '13:20' }, onStartManualWorkflow: context => { workflowEntry = context; } }))));
  await flush();
  assert.equal(container.querySelector<HTMLInputElement>('#schedule-calendar-date')?.value, formatDateOnly(nextDate),
    'returning before a job exists restores the selected calendar day');
  const workflowDateInput = container.querySelector<HTMLInputElement>('#schedule-new-job-date')!;
  assert.equal(workflowDateInput.value, formatDateOnly(nextDate), 'Create New Job carries the selected appointment date');
  assert.match(container.querySelector('[data-testid="schedule-restored-appointment-context"]')?.textContent ?? '', /13:20/,
    'returning before a job exists retains the selected time');
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="schedule-new-job-time"]')?.value, '13:20',
    'the appointment time control is prefilled before starting a job');
  const startJob = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Create New Job');
  assert.ok(startJob && !startJob.disabled, 'the selected authorized business and appointment time enable the workflow handoff');
  assert.equal(isValidCalendarDate('20260-11-14'), false, 'an invalid five-digit year date cannot be submitted into the workflow');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('#schedule-new-job-date')?.closest('.cw-date-picker')?.querySelector<HTMLButtonElement>('.cw-date-picker-trigger')?.click();
  });
  const clearNewJobDate = Array.from(container.querySelectorAll<HTMLButtonElement>('#schedule-new-job-date-calendar button')).find(button => button.textContent === 'Clear date');
  assert.ok(clearNewJobDate, 'optional appointment date exposes its clear action');
  await act(async () => clearNewJobDate.click());
  assert.equal(container.querySelector<HTMLInputElement>('#schedule-new-job-date')?.value, '', 'clearing removes the appointment date');
  assert.ok(startJob.disabled, 'clearing the appointment date disables the handoff');
  await act(async () => startJob.click());
  assert.equal(workflowEntry, null, 'disabled handoff does not start the workflow');
  await chooseCalendarDate(container, 'schedule-new-job-date', nextDate);
  const validStartJob = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Create New Job');
  assert.ok(validStartJob && !validStartJob.disabled, 'restoring a valid date re-enables the workflow');
  await act(async () => validStartJob?.click());
  assert.deepEqual(workflowEntry, { workspaceId: workspace, date: nextDate, time: '13:20' },
    'Schedule carries the selected workspace, date and time into the shared workflow');
  assert.equal(container.querySelector('select[aria-label="Work order"]'), null,
    'the visit editor does not open until an eligible authorized work order exists');
  assert.equal(visitSaveRequests, 1, 'restoring selection without a job does not persist another visit');

  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { embedded: true, initialJobId: jobId, initialAppointment: { date: visitDate, time: '10:45' },
      autoSaveAttempt: { identity: `${workspace}|manual-workflow-owner|office_staff|${jobId}|${visitDate}|10:45`, workspaceId: workspace,
        actorId: 'manual-workflow-owner', role: 'office_staff', jobId, date: visitDate, time: '10:45', visitId: 'stable-one-save-visit', key: 'stable-one-save-key', openKey:'stable-one-save-open-key' } }))));
  await flush();
  assert.equal(visitSaveRequests, 2, 'one workflow Save automatically persists exactly one visit for the supplied appointment');
  assert.deepEqual(visitWriteBody, {
    visit_id: 'stable-one-save-visit', version: 1, job_id: jobId, technician_id: 'tech-manual',
    starts_at: new Date(`${visitDate}T10:45:00+10:00`).toISOString(), duration_minutes: 60, status: 'SCHEDULED', reason: '',
  }, 'the visit uses the verified job technician, exact Brisbane instant, and fixed 60-minute duration');
  assert.match(container.textContent ?? '', /Visit saved\./, 'the workflow reports the durable visit save');

  staleDraft = true;
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { key:'stale-draft', initialJobId:jobId,
      initialAppointment:{date:visitDate,time:'12:15'} }))));
  await flush();
  const saveStale = Array.from(container.querySelectorAll('button')).find(button=>button.textContent?.trim()==='Save visit');
  assert.ok(saveStale&&!saveStale.disabled);
  await act(async()=>saveStale.click());
  assert.equal(staleOpenRequests,0,'fresh detail prevents an obsolete OPEN after technician assignment');
  assert.equal(visitSaveRequests,3,'the already-open job can be scheduled once');

});
