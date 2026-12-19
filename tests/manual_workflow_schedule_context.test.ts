import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { manualDraftOpenConflictMessage, ScheduleView } from '../src/views/ScheduleView.tsx';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';
import { JobError, jobsClient, type Job } from '../src/services/complianceJobsClient.ts';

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
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith('/visits') && request.method === 'POST') {
      visitSaveRequests++;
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
      jobs: [{ id: jobId, workspace_id: workspace, title: 'Manual workflow work order', status: 'OPEN', assignee_id: 'tech-manual' }],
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
  const month = container.querySelector<HTMLButtonElement>('[data-testid="calendar-view-month"]');
  assert.ok(month);
  assert.equal(month.getAttribute('aria-pressed'), 'true');
  const monthGrid = container.querySelector('[data-testid="calendar-date-strip"]');
  assert.ok(monthGrid?.querySelector('[aria-pressed="true"] [aria-hidden="true"]'), 'the month grid marks a date from the fetched persistent visit');
  assert.match(container.textContent ?? '', /2 visits scheduled/, 'standalone schedule continues to show all workspace visits');

  const week = container.querySelector<HTMLButtonElement>('[data-testid="calendar-view-week"]');
  assert.ok(week);
  await act(async () => week.click());
  assert.equal(container.querySelector('[data-testid="calendar-date-strip"]')?.querySelectorAll('button').length, 7);
  const day = container.querySelector<HTMLButtonElement>('[data-testid="calendar-view-day"]');
  assert.ok(day);
  await act(async () => day.click());
  assert.equal(container.querySelector('[data-testid="calendar-date-strip"]')?.querySelectorAll('button').length, 1);

  const dateInput = container.querySelector<HTMLInputElement>('input[type="date"]:not([aria-label="Calendar date"])');
  const timeInput = container.querySelector<HTMLInputElement>('input[type="time"]');
  assert.equal(dateInput?.value, visitDate, 'the workflow appointment date is prefilled');
  assert.equal(timeInput?.value, '10:45', 'the workflow appointment time is prefilled');
  assert.equal(visitSaveRequests, 0, 'prefilling does not persist a visit before explicit confirmation');
  const workOrder = container.querySelector<HTMLSelectElement>('select[aria-label="Work order"]');
  assert.equal(workOrder?.value, jobId, 'the selected Manual Workflow job, not a different job, is preselected');
  const saveVisit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Save visit');
  assert.ok(saveVisit && !saveVisit.disabled, 'the user can explicitly confirm the prefilled appointment');
  await act(async () => saveVisit.click());
  assert.equal(visitSaveRequests, 1, 'exactly one save request is made after explicit confirmation');

  const returnDate = new Date(`${visitDate}T12:00:00Z`);
  returnDate.setUTCDate(returnDate.getUTCDate() + 1);
  const nextDate = returnDate.toISOString().slice(0, 10);
  let workflowEntry: { workspaceId: string; date: string; time: string } | null = null;
  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { initialAppointment: { date: nextDate, time: '13:20' }, onStartManualWorkflow: context => { workflowEntry = context; } }))));
  await flush();
  assert.equal(container.querySelector<HTMLInputElement>('input[type="date"]')?.value, nextDate,
    'returning before a job exists restores the selected calendar day');
  assert.match(container.querySelector('[data-testid="schedule-restored-appointment-context"]')?.textContent ?? '', /13:20/,
    'returning before a job exists retains the selected time');
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="schedule-new-job-time"]')?.value, '13:20',
    'the appointment time control is prefilled before starting a job');
  const startJob = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Create New Job');
  assert.ok(startJob && !startJob.disabled, 'the selected authorized business and appointment time enable the workflow handoff');
  await act(async () => startJob.click());
  assert.deepEqual(workflowEntry, { workspaceId: workspace, date: nextDate, time: '13:20' },
    'Schedule carries the selected workspace, date and time into the shared workflow');
  assert.equal(container.querySelector('select[aria-label="Work order"]'), null,
    'the visit editor does not open until an eligible authorized work order exists');
  assert.equal(visitSaveRequests, 1, 'restoring selection without a job does not persist another visit');

  await act(async () => root.render(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(ScheduleView, { embedded: true, initialJobId: jobId, initialAppointment: { date: visitDate, time: '10:45' } }))));
  await flush();
  assert.match(container.textContent ?? '', /1 visit scheduled/, 'embedded workflow agenda filters to the current work order');
  assert.doesNotMatch(container.textContent ?? '', /other-job|Unrelated appointment/);
  assert.equal(container.querySelector('select[aria-label="Work order"]'), null,
    'embedded appointment editor cannot switch away from its current work order');
  assert.equal(visitSaveRequests, 1, 'opening the embedded editor does not persist or alter an appointment');
});
