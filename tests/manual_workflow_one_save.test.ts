import { test } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CreateJob } from '../src/views/ComplianceWork.tsx';
import { ScheduleView } from '../src/views/ScheduleView.tsx';
import { createManualDraftAttempt, JobError, jobsClient, saveManualDraftWithForms, type Detail } from '../src/services/complianceJobsClient.ts';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';
import { chooseCalendarDate } from './support/datePickerInteraction.ts';

test('manual draft scope change retains a known create receipt and blocks dependent detail/attachment writes', async () => {
  let current = true, created = 0, detailed = 0;
  const attempt = createManualDraftAttempt({ workflow_kind: 'MANUAL', brand_id: 'solarcell', customer_id: 'customer-1',
    customer_name: 'Synthetic customer', title: 'Scope switch test', site_address: '1 Example St', assignee_id: null }, [], 'stable-create-key');
  const api = {
    createManual: async () => { created++; current = false; return { job_id: 'durable-job', operation_id: 'create-op', status: 'DRAFT' as const, version: 1 }; },
    detail: async () => { detailed++; return {} as Detail; },
    updateJob: async () => ({}) as never,
  };
  await assert.rejects(saveManualDraftWithForms(api, 'solarcell', attempt, () => current), error => error instanceof JobError && error.problem.code === 'WORKFLOW_SCOPE_CHANGED');
  assert.equal(created, 1);
  assert.equal(detailed, 0, 'scope is checked before the first dependent detail request');
  assert.equal(attempt.workspace, 'solarcell');
  assert.equal(attempt.receipt?.job_id, 'durable-job', 'the successful create receipt is retained for safe recovery');
});

test('one Create New Work Order Save with valid appointment creates one job, opens it, and saves one visit', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLDialogElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  (dom.window.HTMLDialogElement.prototype as any).showModal = function (this: HTMLDialogElement) { this.open = true; };
  (dom.window.HTMLDialogElement.prototype as any).close = function (this: HTMLDialogElement) { this.open = false; };
  const workspace = 'solarcell', actorId = 'one-save-owner', jobId = 'one-save-job';
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const expectedStart = new Date(`${date}T10:45:00+10:00`).toISOString();
  const counts = { create: 0, open: 0, visit: 0 };
  const usedKeys = { create: [] as string[], open: [] as string[], visit: [] as string[] };
  let visitBody: Record<string, unknown> | null = null;
  const history: Detail['history'] = [];
  const detail = (status: 'DRAFT' | 'OPEN'): Detail => ({ job: { id: jobId, workspace_id: workspace, title: 'Switchboard repair', status,
    version: status === 'OPEN' ? 2 : 1, workflow_kind: 'MANUAL', brand_id: workspace, manual_context: 'GENERAL', manual_baseline_id: 'baseline-1',
    manual_baseline_version: 1, policy_id: null, assignee_id: 'tech-1', technician: 'Synthetic technician', photo_cap: null, photo_count: 0 },
    requirements: [], history: [...history], manual_baseline_revision_ids: [] });
  globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input, init); const url = new URL(request.url);
    if (url.pathname.endsWith('/form-definitions') || url.pathname.includes('/forms/catalog')) return Response.json([]);
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: false, provider: null, enabled: false, syncEnabled: false, liveEnabled: false, writesEnabled: false });
    if (url.pathname.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'technicians') return Response.json([{ id: 'tech-1', display_name: 'Synthetic technician' }]);
    if (url.pathname.endsWith('/compliance-jobs') && url.searchParams.get('view') === 'creation-options') return Response.json([]);
    if (url.pathname.endsWith('/compliance-jobs') && request.method === 'POST') {
      counts.create++; usedKeys.create.push(request.headers.get('Idempotency-Key')??''); const body = await request.json() as Record<string, unknown>;
      assert.equal(body.assignee_id, 'tech-1');
      return Response.json({ job_id: jobId, operation_id: 'create-op', status: 'DRAFT', version: 1 });
    }
    if (url.pathname.endsWith('/compliance-jobs') && request.method === 'GET') return Response.json({ jobs: [detail(counts.open ? 'OPEN' : 'DRAFT').job], after: null });
    if (url.pathname.endsWith(`/compliance-jobs/${jobId}`) && url.searchParams.get('operation') === 'OPEN' && request.method === 'POST') {
      counts.open++; usedKeys.open.push(request.headers.get('Idempotency-Key')??''); history.push({ operation_id: 'open-op', action: 'OPEN', actor: actorId, occurred_at: new Date().toISOString() });
      return Response.json({ job_id: jobId, operation_id: 'open-op', status: 'OPEN', version: 2 });
    }
    if (url.pathname.endsWith(`/compliance-jobs/${jobId}`) && request.method === 'GET') return Response.json(detail(counts.open ? 'OPEN' : 'DRAFT'));
    if (url.pathname.endsWith('/visits') && request.method === 'GET') return Response.json([]);
    if (url.pathname.endsWith('/visits') && request.method === 'POST') {
      counts.visit++; usedKeys.visit.push(request.headers.get('Idempotency-Key')??''); visitBody = await request.json() as Record<string, unknown>;
      return Response.json({ visit_id: visitBody.visit_id, job_id: jobId, starts_at: expectedStart });
    }
    return Response.json({ detail: `Unexpected ${request.method} ${url.pathname}${url.search}` }, { status: 404 });
  };
  setApiBase('http://localhost');
  const session: Session = { profile: { user: { id: actorId, email: 'owner@example.invalid', display_name: 'Owner' },
    memberships: [{ workspace_id: workspace, name: 'Solarcell', role: 'office_staff' }] }, workspaceId: workspace, selectWorkspace: () => undefined,
    token: async () => 'synthetic-token', login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '' };
  const api = jobsClient(async () => 'synthetic-token');
  const customer = { id: 'customer-1', name: 'Synthetic customer', workspaceId: workspace, billingAddress: '1 Example St' };
  const root = createRoot(dom.window.document.getElementById('root')!);
  const created: { value: { id: string; workspace_id: string; title: string; appointment?: { date: string; time: string } } | null } = { value: null };
  const props = { workspace, businessName: 'Solarcell', canSubmit: true, canManageFormDefinitions: false, api, close: () => undefined,
    created: (job: NonNullable<typeof created.value>) => { created.value = job; }, initialCustomer: customer, workflowEmbedded: true };
  t.after(async () => { await act(async () => root.unmount()); resetApiBase(); dom.window.close();
    for (const key of globals) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(CreateJob, props))));
  await flush();
  const set = async (selector: string, value: string) => {
    const element = dom.window.document.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
    assert.ok(element, `expected ${selector}`);
    const reactKey = Object.keys(element).find(key => key.startsWith('__reactProps$'))!;
    await act(async () => (element as any)[reactKey].onChange({ target: { value } }));
  };
  await set('input[maxlength="500"]', 'Switchboard repair');
  await set('select', 'tech-1');
  await chooseCalendarDate(dom.window.document, 'cw-appointment-date', date);
  const save = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Save work order');
  assert.ok(save && !save.disabled);
  await act(async () => save.click());
  await flush();
  assert.equal(counts.create, 0, 'partial appointment fields are rejected before creating a draft');
  assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent??'',/Enter both an appointment date and time/);
  await set('input[type="time"]', '10:45');
  await act(async () => save.click());
  await act(async () => save.click());
  await flush();
  assert.ok(created.value, 'the actual modal Save invokes its durable work-order callback');
  assert.deepEqual(created.value?.appointment,{date,time:'10:45'});
  const visitId = 'stable-test-visit', visitKey = 'stable-test-visit-key';
  const attempt = { identity: `${workspace}|${actorId}|office_staff|${jobId}|${date}|10:45`, workspaceId: workspace, actorId, role: 'office_staff',
    jobId, date, time: '10:45', visitId, key: visitKey, openKey: 'stable-test-open-key' };
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { embedded: true, initialJobId: jobId, initialAppointment: { date, time: '10:45' }, autoSaveAttempt: attempt }))));
  await flush(); await flush();
  assert.deepEqual(counts, { create: 1, open: 1, visit: 1 }, 'one modal Save yields one draft, approved OPEN operation, and one visit write');
  assert.equal(new Set([...usedKeys.create,...usedKeys.open,...usedKeys.visit]).size,3,'create, OPEN and visit use distinct stable operation keys');
  assert.equal(usedKeys.open[0],'stable-test-open-key');
  assert.equal(usedKeys.visit[0],visitKey);
  assert.deepEqual(visitBody, { visit_id: visitId, version: 1, job_id: jobId, technician_id: 'tech-1', starts_at: expectedStart,
    duration_minutes: 60, status: 'SCHEDULED', reason: '' });
});

test('manual OPEN receipt and detail mismatches never create a visit', async t => {
  const cases = [
    ['missing receipt operation id', '', 'OPEN', {}],
    ['wrong receipt operation id', 'different-op', 'OPEN', {}],
    ['wrong history action', 'open-op', 'MANUAL OPEN', {}],
    ['wrong job', 'open-op', 'OPEN', { job: { id: 'other-job' } }],
    ['wrong workspace', 'open-op', 'OPEN', { job: { workspace_id: 'other-workspace' } }],
    ['wrong workflow', 'open-op', 'OPEN', { job: { workflow_kind: 'STANDARD' } }],
    ['wrong status', 'open-op', 'OPEN', { job: { status: 'DRAFT' } }],
    ['wrong assignee', 'open-op', 'OPEN', { job: { assignee_id: 'other-tech' } }],
  ] as const;
  for (const [label, receiptOperation, historyAction, detailOverride] of cases) await t.test(label, async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
    const globals = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
    const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
    let visits = 0, openCalls = 0, detailReads = 0;
    const originalFetch = globalThis.fetch;
    const workspace = 'solarcell', jobId = 'guard-job';
    const baseJob = { id: jobId, workspace_id: workspace, workflow_kind: 'MANUAL', status: 'DRAFT', version: 1, assignee_id: 'tech-1' };
    const openedJob = { ...baseJob, status: 'OPEN', version: 2 };
    globalThis.fetch = async (input, init = {}) => {
      const request = new Request(input, init), url = new URL(request.url);
      if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: false, provider: null, enabled: false });
      if (url.pathname.endsWith('/visits') && request.method === 'GET') return Response.json([]);
      if (url.pathname.endsWith('/visits') && request.method === 'POST') { visits++; return Response.json({ ok: true }); }
      if (url.searchParams.get('view') === 'technicians') return Response.json([{ id: 'tech-1', display_name: 'Tech' }]);
      if (url.pathname.endsWith('/compliance-jobs') && request.method === 'GET') return Response.json({ jobs: [baseJob], after: null });
      if (url.searchParams.get('operation') === 'OPEN' && request.method === 'POST') {
        openCalls++;
        assert.equal(request.headers.get('If-Match'), '"1"', `${label}: open retains version precondition`);
        return Response.json({ job_id: jobId, operation_id: receiptOperation, status: 'OPEN', version: 2 });
      }
      if (url.pathname.endsWith('/compliance-jobs/' + jobId)) {
        detailReads++;
        if (!openCalls) return Response.json({ job: baseJob, requirements: [], history: [] });
        const job = { ...openedJob, ...(detailOverride as { job?: Record<string, string> }).job };
        return Response.json({ job, requirements: [], history: [{ operation_id: 'open-op', action: historyAction }] });
      }
      return Response.json({}, { status: 404 });
    };
    setApiBase('http://localhost');
    const session: Session = { profile: { user: { id: 'guard-owner', email: 'guard@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: workspace, name: workspace, role: 'office_staff' }] }, workspaceId: workspace,
      selectWorkspace: () => undefined, token: async () => 'synthetic-token', login: async () => undefined, logout: async () => undefined,
      invalidate: () => undefined, loading: false, error: '' };
    const root = createRoot(dom.window.document.getElementById('root')!);
    const attempt = { identity: label, workspaceId: workspace, actorId: 'guard-owner', role: 'office_staff', jobId,
      date: '2026-12-21', time: '10:45', visitId: 'guard-visit', key: 'guard-visit-key', openKey: 'guard-open-key' };
    try {
      await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session }, React.createElement(ScheduleView,
        { embedded: true, initialJobId: jobId, initialAppointment: { date: attempt.date, time: attempt.time }, autoSaveAttempt: attempt }))));
      const deadline = Date.now() + 2000;
      while (!(openCalls === 1 && detailReads === 2 && /could not be verified|could not be opened/.test(dom.window.document.body.textContent ?? '')) && Date.now() < deadline) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      }
      assert.equal(openCalls, 1, `${label}: expected one completed OPEN request`);
      assert.equal(detailReads, 2, `${label}: valid DRAFT preflight and one post-OPEN receipt verification`);
      assert.match(dom.window.document.body.textContent ?? '', /could not be verified|could not be opened/, `${label}: expected terminal rejection notice`);
      assert.equal(visits, 0, `${label}: invalid receipt/detail must not post a visit`);
    } finally {
      await act(async () => root.unmount()); globalThis.fetch = originalFetch; resetApiBase(); dom.window.close();
      for (const key of globals) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
    }
  });
});

test('deferred OPEN for a switched work order cannot save or publish a stale visit and does not latch the new attempt', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const workspace = 'solarcell', actorId = 'race-owner', jobA = 'job-A', jobB = 'job-B';
  let resolveOpenA!: (response: Response) => void, openAStarted!: () => void;
  const openStarted = new Promise<void>(resolve => { openAStarted = resolve; });
  const delayedOpenA = new Promise<Response>(resolve => { resolveOpenA = resolve; });
  const visitPosts: Record<string, unknown>[] = [], callbacks: string[] = [];
  const openOps: string[] = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.pathname.endsWith('/calendar-config')) return Response.json({ mapped: false, provider: null, enabled: false });
    if (url.pathname.endsWith('/visits') && request.method === 'GET') return Response.json([]);
    if (url.pathname.endsWith('/visits') && request.method === 'POST') { visitPosts.push(await request.json() as Record<string, unknown>); return Response.json({ ok: true }); }
    if (url.searchParams.get('view') === 'technicians') return Response.json([{ id: 'tech-race', display_name: 'Synthetic tech' }]);
    if (url.pathname.endsWith('/compliance-jobs') && request.method === 'GET') return Response.json({ jobs: [jobA, jobB].map(id => ({ id, workspace_id: workspace, title: id,
      status: 'DRAFT', workflow_kind: 'MANUAL', version: 1, assignee_id: 'tech-race' })), after: null });
    if (url.searchParams.get('operation') === 'OPEN') {
      const id = url.pathname.endsWith('/'+jobA) ? jobA : jobB;
      openOps.push(id);
      if (id === jobA) { openAStarted(); return delayedOpenA; }
      return Response.json({ job_id: id, operation_id: 'open-B', status: 'OPEN', version: 2 });
    }
    const id = url.pathname.endsWith('/'+jobA) ? jobA : jobB;
    const opened = openOps.includes(id);
    return Response.json({ job: { id, workspace_id: workspace, workflow_kind: 'MANUAL', status: opened ? 'OPEN' : 'DRAFT',
      version: opened ? 2 : 1, assignee_id: 'tech-race' },
      requirements: [], history: opened ? [{ operation_id: id === jobA ? 'open-A' : 'open-B', action: 'OPEN' }] : [], manual_baseline_revision_ids: [] });
  };
  setApiBase('http://localhost');
  const session: Session = { profile: { user: { id: actorId, email: 'race@example.invalid', display_name: 'Race User' }, memberships: [{ workspace_id: workspace, name: workspace, role: 'office_staff' }] },
    workspaceId: workspace, selectWorkspace: () => undefined, token: async () => 'synthetic-token', login: async () => undefined, logout: async () => undefined,
    invalidate: () => undefined, loading: false, error: '' };
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => { await act(async () => root.unmount()); resetApiBase(); dom.window.close();
    for (const key of globals) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const appointment = { date: '2026-12-21', time: '10:45' };
  const attempt = (jobId: string) => ({ identity: `${actorId}|${jobId}`, workspaceId: workspace, actorId, role: 'office_staff', jobId,
    ...appointment, visitId: `visit-${jobId}`, key: `visit-key-${jobId}`, openKey: `open-key-${jobId}` });
  const render = (jobId: string) => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { embedded: true, initialJobId: jobId, initialAppointment: appointment, autoSaveAttempt: attempt(jobId), onVisitSaved: visit => callbacks.push(visit.job_id) })));
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => render(jobA)); await flush();
  await Promise.race([openStarted, new Promise((_, reject) => setTimeout(() => reject(new Error('job A OPEN did not start')), 1500))]);
  await act(async () => render(jobB)); await flush(); await flush();
  resolveOpenA(Response.json({ job_id: jobA, operation_id: 'open-A', status: 'OPEN', version: 2 }));
  await flush(); await flush();
  assert.deepEqual(openOps, [jobA, jobB]);
  assert.deepEqual(visitPosts.map(item => item.job_id), [jobB], 'the stale job A continuation must not POST after job B becomes current');
  assert.deepEqual(callbacks, [jobB], 'only the current job may publish visit success');
});

test('switching from pending job A to job B without appointment clears A editor and preserves B manual scheduling', async t => {
  const originalFetch=globalThis.fetch;
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
  const globals=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];const saved=new Map(globals.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  for(const key of globals)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const workspace='solarcell',actorId='switch-owner',jobA='switch-A',jobB='switch-B';let resolveA!:(r:Response)=>void,startedA!:()=>void;const started=new Promise<void>(r=>{startedA=r;});
  const delayed=new Promise<Response>(r=>{resolveA=r;});const posts:Record<string,unknown>[]=[];let callback=0,openStarted=false;
  globalThis.fetch=async(input,init={})=>{const request=new Request(input,init),url=new URL(request.url);if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:false});
    if(url.pathname.endsWith('/visits')&&request.method==='GET')return Response.json([]);if(url.pathname.endsWith('/visits')&&request.method==='POST'){posts.push(await request.json() as Record<string,unknown>);return Response.json({ok:true});}
    if(url.searchParams.get('view')==='technicians')return Response.json([{id:'tech-switch',display_name:'Tech'}]);
    if(url.pathname.endsWith('/compliance-jobs')&&request.method==='GET')return Response.json({jobs:[jobA,jobB].map(id=>({id,workspace_id:workspace,title:id,status:'DRAFT',workflow_kind:'MANUAL',version:1,assignee_id:'tech-switch'})),after:null});
    if(url.searchParams.get('operation')==='OPEN'){openStarted=true;startedA();return delayed;}
    return Response.json({job:{id:jobA,workspace_id:workspace,status:openStarted?'OPEN':'DRAFT',workflow_kind:'MANUAL',
      assignee_id:'tech-switch',version:openStarted?2:1},requirements:[],history:openStarted?[{operation_id:'open-A',action:'OPEN'}]:[]});};
  setApiBase('http://localhost');const session:Session={profile:{user:{id:actorId,email:'switch@example.invalid',display_name:'Owner'},memberships:[{workspace_id:workspace,name:workspace,role:'office_staff'}]},workspaceId:workspace,selectWorkspace:()=>undefined,token:async()=>'token',login:async()=>undefined,logout:async()=>undefined,invalidate:()=>undefined,loading:false,error:''};
  const root=createRoot(dom.window.document.getElementById('root')!);t.after(async()=>{resolveA?.(Response.json({job_id:jobA,operation_id:'open-A',status:'OPEN',version:2}));await act(async()=>root.unmount());globalThis.fetch=originalFetch;resetApiBase();dom.window.close();for(const key of globals){const d=saved.get(key);if(d)Object.defineProperty(globalThis,key,d);else Reflect.deleteProperty(globalThis,key);}});
  const date='2026-12-21';
  const renderA=()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(ScheduleView,{embedded:true,initialJobId:jobA,initialAppointment:{date,time:'10:45'},onVisitSaved:()=>callback++})));
  const renderB=()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(ScheduleView,{embedded:true,initialJobId:jobB,onVisitSaved:()=>callback++})));
  const flush=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});await act(async()=>renderA());await flush();
  const saveA=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save visit');assert.ok(saveA);await act(async()=>saveA.click());
  await Promise.race([started,new Promise((_,reject)=>setTimeout(()=>reject(new Error('job A OPEN did not start')),1500))]);
  await act(async()=>renderB());await flush();assert.ok(!dom.window.document.querySelector('form input[type="date"]'),'job A editor is not carried onto job B');
  resolveA(Response.json({job_id:jobA,operation_id:'open-A',status:'OPEN',version:2}));await flush();
  assert.equal(posts.length,0,'stale job A cannot write after switching to B');assert.equal(callback,0);assert.match(dom.window.document.body.textContent??'',/switch-B/);
  const schedule=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Schedule visit');assert.ok(schedule&&!schedule.disabled);
  await act(async()=>schedule.click());assert.match(dom.window.document.querySelector('form legend')?.textContent??'',/Schedule visit/,'B can still start its own manual scheduling form');
});

test('one-save visit recovery stops after scope changes while receipt read is pending', async () => {
  const originalFetch=globalThis.fetch;let current=true,posts=0,reads=0,details=0,resolveReceipt!:(r:Response)=>void,receiptRead!:(()=>void);
  const receiptStarted=new Promise<void>(resolve=>{receiptRead=resolve;});
  try{
    setApiBase('http://localhost');
    globalThis.fetch=async(input,init={})=>{const request=new Request(input,init),url=new URL(request.url);
      if(url.pathname.endsWith('/visits')&&request.method==='POST'){posts++;return Response.json({}, {status:503});}
      if(url.pathname.endsWith('/visits')&&request.method==='GET'){reads++;if(reads===2)return new Promise<Response>(resolve=>{resolveReceipt=resolve;receiptRead();});return Response.json({}, {status:404});}
      if(url.pathname.endsWith('/job-recovery')){details++;return Response.json({job:{id:'job-recovery',workspace_id:'solarcell',workflow_kind:'MANUAL',status:'OPEN',assignee_id:'tech-1'},requirements:[],history:[]});}
      return Response.json({}, {status:404});};
    const api=jobsClient(async()=>'synthetic-token');const payload={visit_id:'stable-recovery-visit',version:1,job_id:'job-recovery',technician_id:'tech-1',
      starts_at:'2026-12-20T00:45:00.000Z',duration_minutes:60,status:'SCHEDULED' as const,reason:''};
    let failure:unknown;try{await api.saveVisit('solarcell',payload,'stable-recovery-key',true,()=>current);}catch(error){failure=error;}
    assert.ok(failure instanceof JobError&&failure.reconcile);const recovery=failure as JobError;
    const checking=recovery.reconcile!();await receiptStarted;current=false;resolveReceipt(Response.json({}, {status:404}));
    await assert.rejects(checking,error=>error instanceof JobError&&error.problem.code==='WORKFLOW_SCOPE_CHANGED');
    assert.equal(posts,1,'the stale receipt continuation cannot issue a retry POST');assert.equal(details,0,'target verification is also skipped after scope changes');
  }finally{globalThis.fetch=originalFetch;resetApiBase();}
});

test('unmount during deferred manual create retains its receipt but performs no stale detail read or callback', async t => {
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
  const globals=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLDialogElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(globals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of globals)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  (dom.window.HTMLDialogElement.prototype as any).showModal=function(this:HTMLDialogElement){this.open=true;};
  (dom.window.HTMLDialogElement.prototype as any).close=function(this:HTMLDialogElement){this.open=false;};
  let resolveCreate!:(response:Response)=>void,createStarted!:()=>void;const started=new Promise<void>(resolve=>{createStarted=resolve;});
  let detailReads=0,callbacks=0;
  globalThis.fetch=async(input,init={})=>{const request=new Request(input,init),url=new URL(request.url);
    if(url.pathname.endsWith('/form-definitions'))return Response.json([]);
    if(url.searchParams.get('view')==='technicians')return Response.json([{id:'tech-1',display_name:'Synthetic tech'}]);
    if(url.searchParams.get('view')==='creation-options')return Response.json([]);
    if(url.pathname.endsWith('/compliance-jobs')&&request.method==='POST')return new Promise<Response>(resolve=>{resolveCreate=resolve;createStarted();});
    if(url.pathname.endsWith('/compliance-jobs')){detailReads++;return Response.json({detail:'stale read'});}
    return Response.json({}, {status:404});};
  setApiBase('http://localhost');
  const session:Session={profile:{user:{id:'unmount-owner',email:'unmount@example.invalid',display_name:'Synthetic Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'office_staff'}]},
    workspaceId:'solarcell',selectWorkspace:()=>undefined,token:async()=>'synthetic-token',login:async()=>undefined,logout:async()=>undefined,invalidate:()=>undefined,loading:false,error:''};
  const root=createRoot(dom.window.document.getElementById('root')!);let unmounted=false;t.after(async()=>{if(!unmounted)await act(async()=>root.unmount());resetApiBase();dom.window.close();for(const key of globals){const descriptor=saved.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}});
  const api=jobsClient(async()=>'synthetic-token');const props={workspace:'solarcell',businessName:'Solarcell',canSubmit:true,canManageFormDefinitions:false,api,close:()=>undefined,
    created:()=>{callbacks++;},initialCustomer:{id:'customer-1',name:'Synthetic customer',workspaceId:'solarcell',billingAddress:'1 Example Street'},workflowEmbedded:true};
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CreateJob,props))));
  const flush=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});await flush();
  const title=dom.window.document.querySelector<HTMLInputElement>('input[maxlength="500"]')!;const titleProps=Object.keys(title).find(k=>k.startsWith('__reactProps$'))!;
  await act(async()=>(title as any)[titleProps].onChange({target:{value:'Deferred create'}}));
  const save=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save work order')!;
  await act(async()=>save.click());await started;await act(async()=>root.unmount());unmounted=true;
  resolveCreate(Response.json({job_id:'deferred-created-job',operation_id:'create-op',status:'DRAFT',version:1}));await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(detailReads,0,'unmounted request does not continue with job detail/form attachment');assert.equal(callbacks,0,'stale create cannot publish to workflow');
});

test('visit 412 keeps the same auto attempt and offers truthful explicit retry with frozen key and payload', async t => {
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
  const globals=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(globals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of globals)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const originalFetch=globalThis.fetch;const writes:{body:unknown;key:string|null}[]=[];let callback=0;
  try{
    setApiBase('http://localhost');globalThis.fetch=async(input,init={})=>{const request=new Request(input,init),url=new URL(request.url);
      if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:false,provider:null,enabled:false});
      if(url.pathname.endsWith('/visits')&&request.method==='GET')return Response.json([]);
      if(url.pathname.endsWith('/visits')&&request.method==='POST'){writes.push({body:await request.json(),key:request.headers.get('Idempotency-Key')});return writes.length===1?Response.json({detail:'synthetic precondition conflict'},{status:412}):Response.json({ok:true});}
      if(url.searchParams.get('view')==='technicians')return Response.json([{id:'tech-1',display_name:'Synthetic technician'}]);
      if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs:[{id:'retry-job',workspace_id:'solarcell',title:'Retry job',status:'OPEN',version:2,workflow_kind:'MANUAL',assignee_id:'tech-1'}],after:null});
      return Response.json({}, {status:404});};
    const session:Session={profile:{user:{id:'retry-owner',email:'retry@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'office_staff'}]},workspaceId:'solarcell',selectWorkspace:()=>undefined,
      token:async()=>'synthetic-token',login:async()=>undefined,logout:async()=>undefined,invalidate:()=>undefined,loading:false,error:''};
    const root=createRoot(dom.window.document.getElementById('root')!);t.after(async()=>{await act(async()=>root.unmount());globalThis.fetch=originalFetch;resetApiBase();dom.window.close();for(const key of globals){const descriptor=saved.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}});
    const attempt={identity:'retry-attempt',workspaceId:'solarcell',actorId:'retry-owner',role:'office_staff',jobId:'retry-job',date:'2026-12-21',time:'10:45',visitId:'retry-visit-stable',key:'retry-key-stable',openKey:'retry-open-stable'};
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(ScheduleView,{embedded:true,initialJobId:'retry-job',initialAppointment:{date:attempt.date,time:attempt.time},autoSaveAttempt:attempt,onVisitSaved:()=>callback++}))));
    const flush=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,15));});await flush();await flush();
    const duration=dom.window.document.querySelector<HTMLInputElement>('input[type="number"]');assert.ok(duration);assert.equal(duration.value,'60');assert.equal(duration.disabled,true,'the automatic attempt must display the immutable 60-minute payload');
    assert.equal(writes.length,1);assert.match(dom.window.document.body.textContent??'',/Visit was not confirmed/);assert.doesNotMatch(dom.window.document.body.textContent??'',/no eligible technician/);
    const retry=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Retry visit');assert.ok(retry);
    await act(async()=>retry.click());await flush();
    assert.equal(writes.length,2);assert.deepEqual(writes[1],writes[0],'retry preserves same visit ID, frozen payload and idempotency key');assert.equal(writes[0]?.key,attempt.key);assert.equal(callback,1);
  }finally{globalThis.fetch=originalFetch;resetApiBase();}
});

test('a delayed token for a guarded visit write is invalidated before the HTTP fetch', async () => {
  const originalFetch=globalThis.fetch;let current=true,fetches=0,resolveToken!:(value:string)=>void,tokenStarted!:()=>void;
  const started=new Promise<void>(resolve=>{tokenStarted=resolve;});
  try{
    setApiBase('http://localhost');globalThis.fetch=async()=>{fetches++;return Response.json({job_id:'created',operation_id:'create-op',status:'DRAFT',version:1});};
    const api=jobsClient(()=>new Promise(resolve=>{resolveToken=resolve;tokenStarted();}));
    const pending=api.createManual('solarcell',{workflow_kind:'MANUAL',brand_id:'solarcell',customer_id:'customer-1',customer_name:'Customer',title:'Test',site_address:'1 Example St',assignee_id:null},'stable-key',()=>current);
    await started;current=false;resolveToken('synthetic-token');
    await assert.rejects(pending,error=>error instanceof JobError&&error.problem.code==='WORKFLOW_SCOPE_CHANGED');
    assert.equal(fetches,0,'scope loss during token acquisition cannot issue even the initial HTTP request');
  }finally{globalThis.fetch=originalFetch;resetApiBase();}
});


test('schedule preflight skips redundant OPEN and refuses stale draft scheduling inputs', async t => {
  for (const state of ['already open', 'changed assignee', 'changed draft version'] as const) {
    await t.test(state, async () => {
      const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
      const globals = ['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
      const saved = new Map(globals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
      for (const key of globals) Object.defineProperty(globalThis,key,{configurable:true,writable:true,
        value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
      const originalFetch=globalThis.fetch;
      const ws='solarcell', id='preflight-job';
      const draft={id,workspace_id:ws,title:'Synthetic job',status:'DRAFT',workflow_kind:'MANUAL',version:1,assignee_id:'tech-1'};
      const latest={...draft,status:state==='already open'?'OPEN':'DRAFT',version:2,
        assignee_id:state==='changed assignee'?'tech-2':'tech-1'};
      const writes:Array<{path:string;key:string|null}>=[];
      let reads=0;
      globalThis.fetch=async (input,init)=>{
        const request=new Request(input,init),url=new URL(request.url);
        if(request.method==='POST'){
          writes.push({path:url.pathname,key:request.headers.get('Idempotency-Key')});
          return Response.json({ok:true});
        }
        if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:false});
        if(url.pathname.endsWith('/visits'))return Response.json([]);
        if(url.searchParams.get('view')==='technicians')return Response.json([{id:'tech-1',display_name:'Tech'}]);
        if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs:[draft],after:null});
        reads++;
        return Response.json({job:latest,requirements:[],history:[]});
      };
      setApiBase('http://localhost');
      const root=createRoot(dom.window.document.getElementById('root')!);
      const actorId='preflight-actor';
      const session:Session={profile:{user:{id:actorId,email:'synthetic@example.invalid',display_name:'Fixture'},
        memberships:[{workspace_id:ws,name:ws,role:'office_staff'}]},workspaceId:ws,selectWorkspace(){},
        token:async()=> 'synthetic-token',login:async()=>{},logout:async()=>{},invalidate(){},loading:false,error:''};
      const appointment={date:'2026-12-21',time:'10:45'};
      const attempt={identity:state,workspaceId:ws,actorId,role:'office_staff',jobId:id,...appointment,
        visitId:'preflight-visit',key:'stable-visit-key',openKey:'stable-open-key'};
      try {
        await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},
          React.createElement(ScheduleView,{embedded:true,initialJobId:id,initialAppointment:appointment,autoSaveAttempt:attempt}))));
        const expected=state==='already open'?/Visit saved/:/changed/;
        const deadline=Date.now()+2000;
        while(!expected.test(dom.window.document.body.textContent??'')&&Date.now()<deadline){
          await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
        }
        assert.match(dom.window.document.body.textContent??'',expected);
        assert.ok(reads>=1,'fresh detail must be fetched before scheduling');
        assert.deepEqual(writes,state==='already open'?[{path:`/api/v1/workspaces/${ws}/visits`,key:attempt.key}]:[]);
      } finally {
        await act(async()=>root.unmount());
        globalThis.fetch=originalFetch;
        resetApiBase();
        dom.window.close();
        for(const key of globals){const descriptor=saved.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
      }
    });
  }
});
