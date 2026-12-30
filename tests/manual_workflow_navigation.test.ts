import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { renderToString } from 'react-dom/server';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { CORE_DESTINATIONS, canAccessDestination } from '../src/components/Navigation.tsx';
import { ManualWorkflowView, manualWorkflowBackConfirmationIsCurrent, manualWorkflowInvoiceAvailable, manualWorkflowOrderAfterVisit, mergeManualWorkflowOrderSelection } from '../src/views/ManualWorkflowView.tsx';
import { ComplianceWork } from '../src/views/ComplianceWork.tsx';
import { workOrderSelectionReportKey } from '../src/views/ComplianceWork.tsx';

test('verified status transitions re-report the same order and only completion unlocks the invoice panel', () => {
  const base = { id: 'job-1', workspace_id: 'solarcell', title: 'Replace switchboard' };
  assert.notEqual(workOrderSelectionReportKey({ ...base, status: 'OPEN' }),
    workOrderSelectionReportKey({ ...base, status: 'COMPLETED' }), 'same order status change is not deduped');
  assert.notEqual(workOrderSelectionReportKey({ ...base, status: 'OPEN', version: 1 }),
    workOrderSelectionReportKey({ ...base, status: 'OPEN', version: 2 }), 'assignment revisions refresh the appointment work order');
  assert.notEqual(workOrderSelectionReportKey({ ...base, status: 'OPEN', workflow_kind: 'MANUAL' }),
    workOrderSelectionReportKey({ ...base, status: 'OPEN', workflow_kind: 'TYPED' }), 'workflow kind changes must refresh the Complete Job Workflow selection');
  assert.equal(manualWorkflowInvoiceAvailable('OPEN', true), false);
  assert.equal(manualWorkflowInvoiceAvailable(undefined, true), false);
  assert.equal(manualWorkflowInvoiceAvailable('COMPLETED', false), false);
  assert.equal(manualWorkflowInvoiceAvailable('COMPLETED', true), true, 'verified completion plus invoice API shows the gated panel');
});

test('saving a visit preserves only known work-order status and never infers completion', () => {
  const visit = { visit_id: 'visit-1', job_id: 'job-1', workspace_id: 'solarcell' };
  const completed = manualWorkflowOrderAfterVisit(visit, { id: 'job-1', workspace_id: 'solarcell', title: 'Replace switchboard', status: 'COMPLETED' });
  assert.equal(completed.status, 'COMPLETED');
  const draft = manualWorkflowOrderAfterVisit(visit, { id: 'job-1', workspace_id: 'solarcell', title: 'Replace switchboard', status: 'DRAFT' });
  assert.equal(draft.status, 'DRAFT');
  assert.equal(manualWorkflowOrderAfterVisit(visit, { id: 'job-1', workspace_id: 'solarcell', status: 'OPEN', workflow_kind: 'MANUAL' }).workflow_kind, 'MANUAL',
    'saving a visit preserves the verified manual workflow kind');
  assert.equal(manualWorkflowOrderAfterVisit(visit, null).status, undefined, 'a visit receipt alone cannot assert work-order status');
});

test('partial same-order schedule callback preserves metadata while ID or workspace changes clear it', () => {
  const known = { id: 'job-1', workspace_id: 'solarcell', title: 'Replace switchboard', status: 'COMPLETED' };
  const scheduleCallback = { id: 'job-1', workspace_id: 'solarcell' };
  assert.deepEqual(mergeManualWorkflowOrderSelection(known, scheduleCallback), known,
    'schedule callback containing only the order key retains verified title and status');
  assert.deepEqual(mergeManualWorkflowOrderSelection({ ...known, status: 'DRAFT' }, scheduleCallback),
    { ...known, status: 'DRAFT' }, 'a partial callback never infers COMPLETED');
  assert.deepEqual(mergeManualWorkflowOrderSelection(known, { ...scheduleCallback, title: 'Updated title' }),
    { ...known, title: 'Updated title' }, 'defined incoming metadata replaces only that field');
  assert.deepEqual(mergeManualWorkflowOrderSelection(known, { id: 'job-2', workspace_id: 'solarcell' }),
    { id: 'job-2', workspace_id: 'solarcell' }, 'a different job cannot inherit prior metadata');
  assert.deepEqual(mergeManualWorkflowOrderSelection(known, { id: 'job-1', workspace_id: 'cctv' }),
    { id: 'job-1', workspace_id: 'cctv' }, 'same ID in a different workspace cannot inherit prior metadata');
  assert.equal(mergeManualWorkflowOrderSelection(null, { id: 'job-3', workspace_id: 'solarcell', workflow_kind: 'MANUAL' })?.workflow_kind, 'MANUAL',
    'a newly selected job retains its verified workflow kind');
  assert.deepEqual(mergeManualWorkflowOrderSelection(null, scheduleCallback), scheduleCallback,
    'a new workflow scope starts without metadata from a prior scope');
});

test('manual workflow back confirmation is invalidated by actor/workspace scope or entry replacement', () => {
  const pending = { scope: '["owner-a","solarcell","owner_admin"]', entryKey: '{"source":"jobs","workspaceId":"solarcell","jobId":"job-a"}' };
  assert.equal(manualWorkflowBackConfirmationIsCurrent(pending, pending.scope, pending.entryKey), true,
    'the exact originating entry remains confirmable');
  assert.equal(manualWorkflowBackConfirmationIsCurrent(pending, '["owner-b","solarcell","owner_admin"]', pending.entryKey), false,
    'an actor switch invalidates pending navigation');
  assert.equal(manualWorkflowBackConfirmationIsCurrent(pending, '["owner-a","cctv","owner_admin"]', pending.entryKey), false,
    'a workspace switch invalidates pending navigation');
  assert.equal(manualWorkflowBackConfirmationIsCurrent(pending, pending.scope, '{"source":"jobs","workspaceId":"solarcell","jobId":"job-b"}'), false,
    'a replacement entry cannot receive the previous confirmation');
  assert.equal(manualWorkflowBackConfirmationIsCurrent(null, pending.scope, pending.entryKey), false);
});

test('open workflow back confirmation closes on entry/workspace replacement and cannot invoke stale navigation', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000' });
  const keys = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({});
  const root = createRoot(dom.window.document.getElementById('root')!);
  let activeEntry = { source: 'jobs' as const, workspaceId: 'solarcell', jobId: 'job-a' };
  let activeSession: Session = {
    profile: { user: { id: 'same-user', email: 'same@example.invalid', display_name: 'Same User' }, memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }, { workspace_id: 'cctv', name: 'CCTV', role: 'office_staff' },
    ] },
    workspaceId: 'solarcell', selectWorkspace: () => {}, token: async () => 'fixture', login: async () => {}, logout: async () => {}, invalidate: () => {}, loading: false, error: '',
  };
  let originalBacks = 0, replacementBacks = 0, workspaceBacks = 0;
  const DummyCompliance = (() => React.createElement('div')) as typeof ComplianceWork;
  const DummySchedule = (() => React.createElement('div')) as typeof import('../src/views/ScheduleView.tsx').ScheduleView;
  const render = async () => act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: activeSession }, React.createElement(CabmsProvider, null,
      React.createElement(ManualWorkflowView, { entry: activeEntry, onBack: activeEntry.jobId === 'job-a' ? () => { originalBacks++; }
        : activeEntry.jobId === 'job-b' ? () => { replacementBacks++; } : () => { workspaceBacks++; },
        complianceComponent: DummyCompliance, scheduleComponent: DummySchedule }))));
    await new Promise(resolve => setTimeout(resolve, 15));
  });
  const returnButton = () => Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Return');
  t.after(async () => {
    await act(async () => root.unmount()); globalThis.fetch = originalFetch; dom.window.close();
    for (const key of keys) { const descriptor = previous.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  await render();
  const backToJobs = () => Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Back to Jobs & Operations')!;
  await act(async () => backToJobs().click());
  assert.ok(returnButton(), 'back action opens its confirmation');
  activeEntry = { source: 'jobs', workspaceId: 'solarcell', jobId: 'job-b' };
  await render();
  assert.equal(returnButton(), undefined, 'replacement entry closes the old confirmation');
  assert.equal(originalBacks, 0, 'the old callback did not run');

  await act(async () => backToJobs().click());
  assert.ok(returnButton());
  activeSession = { ...activeSession, workspaceId: 'cctv' };
  activeEntry = { source: 'jobs', workspaceId: 'cctv', jobId: 'job-c' };
  await render();
  assert.equal(returnButton(), undefined, 'workspace change closes the old confirmation');
  assert.equal(replacementBacks, 0, 'the replaced Solarcell entry did not navigate');
  await act(async () => backToJobs().click());
  const confirm = returnButton();
  assert.ok(confirm);
  await act(async () => confirm.click());
  assert.equal(workspaceBacks, 1, 'only an explicitly reopened current confirmation may navigate');
  assert.equal(originalBacks + replacementBacks, 0);
});

test('archive confirmation cancel sends no mutation and confirm archives exactly once', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000' });
  const keys = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const root = createRoot(dom.window.document.getElementById('root')!);
  const job = { id: 'archive-job', workspace_id: 'solarcell', title: 'Closed synthetic job', status: 'COMPLETED', version: 2,
    policy_id: null, assignee_id: null, technician: null, photo_cap: null, photo_count: 0 };
  let archiveState: string | null = null;
  const archiveCalls: Array<{ action: string; version: number }> = [];
  const operational = () => ({ primary_workspace_id: 'solarcell', job_id: job.id, owner_workspace_id: 'solarcell',
    title: job.title, site_address: 'Synthetic site', detail_version: 1, archived_at: archiveState, archive_version: archiveCalls.length, notes: [] });
  const api: any = {
    list: async () => [],
    detail: async () => ({ job, requirements: [], history: [], visit_history: [] }),
    operationalData: async () => operational(),
    archiveJob: async (_job: unknown, action: string, version: number) => {
      archiveCalls.push({ action, version });
      archiveState = action === 'ARCHIVE' ? '2026-12-23T00:00:00.000Z' : null;
      return operational();
    },
  };
  t.after(async () => { await act(async () => root.unmount()); dom.window.close();
    for (const key of keys) { const descriptor = previous.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => {
    root.render(React.createElement(ComplianceWork, { actorId: 'archive-actor', initialJob: { workspace_id: 'solarcell', id: job.id },
      api, memberships: [{ workspace_id: 'solarcell', role: 'owner_admin', name: 'Solarcell' }], screen: 'compliance',
      onJobs: () => {}, onLogin: async () => {}, activeWorkspace: 'solarcell', isCurrentActor: () => true } as any));
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  const button = (label: string) => Array.from(dom.window.document.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
  const archive = button('Archive job');
  assert.ok(archive, 'closed work order exposes archive action');
  await act(async () => { archive.click(); });
  assert.ok(dom.window.document.querySelector('[role="alertdialog"]'), 'archive action asks for confirmation');
  const cancel = button('Cancel');
  assert.ok(cancel);
  await act(async () => { cancel.click(); });
  assert.equal(dom.window.document.querySelector('[role="alertdialog"]'), null);
  assert.equal(archiveCalls.length, 0, 'cancel leaves the closed job unchanged');

  await act(async () => { button('Archive job')!.click(); });
  const confirm = button('Archive work order');
  assert.ok(confirm);
  await act(async () => { confirm.click(); await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.deepEqual(archiveCalls, [{ action: 'ARCHIVE', version: 0 }], 'confirm submits exactly one archive mutation at the loaded version');
});

test('manual workflow is office/admin-only and keeps section routes behind existing access policy', () => {
  const destination = CORE_DESTINATIONS.find(item => item.id === 'manual_workflow');
  assert.ok(destination);
  assert.equal(destination.label, 'Complete Job Workflow');
  assert.deepEqual(destination.roles, ['super_admin', 'owner_admin', 'office_staff']);
  assert.equal(canAccessDestination('technician', 'manual_workflow'), false);
  for (const id of ['customers', 'jobs', 'compliance', 'schedule']) {
    assert.equal(canAccessDestination('office_staff', id), true, `office staff can continue to ${id}`);
  }
  assert.equal(canAccessDestination('office_staff', 'templates'), false);
  assert.equal(canAccessDestination('office_staff', 'synthetic_documents'), false);
  assert.equal(canAccessDestination('owner_admin', 'synthetic_documents'), true);
});

test('closed work orders expose an explicit status notice and accessible archive confirmation', () => {
  const source = fs.readFileSync(new URL('../src/views/ComplianceWork.tsx', import.meta.url), 'utf8');
  assert.match(source, /role="status"[^>]*>This \{job\.status==='COMPLETED'\?'completed':'cancelled'\} work order is closed/);
  assert.match(source, /<AccessibleConfirmDialog open=\{archiveConfirmationOpen\}/);
  assert.match(source, /confirmLabel="Archive work order"/);
});

test('manual workflow embeds authenticated customer, form, job, schedule, compliance and document controls in one page', () => {
  const session: Session = {
    profile: { user: { id: 'workflow-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const html = renderToString(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(ManualWorkflowView))));
  assert.match(html, /Search for an existing customer or add one for this business/);
  assert.match(html, /Add customer/);
  assert.match(html, /Owning business for Complete Job Workflow/);
  assert.match(html, /Work Order &amp; Appointment/);
  assert.match(html, /Appointment scheduling is available only for this saved work order/);
  assert.match(html, /Complete the applicable forms for this work order/);
  assert.match(html, /Review applicable watermarked previews for this work order/);
  assert.doesNotMatch(html, /Form Definitions|Required Compliance Documents by Job Type|Choose a document template/);
  assert.doesNotMatch(html, /Required Compliance Documents by Job Type/);
  assert.doesNotMatch(html, /Select .* for workflow/);
  assert.match(html, /Create the work order in one business, then set an appointment for that same work order/);
  assert.match(html, /Complete the applicable forms for this work order/);
  assert.match(html, /Preview output is synthetic, not a legal certificate or customer document/);
  assert.match(html, /aria-label="Complete Job Workflow steps"/);
  assert.match(html, /class="cabms-card overflow-x-auto p-3"/);
  for (const label of ['Customer', 'Work Order &amp; Appointment', 'Compliance Forms', 'Documents']) {
    assert.match(html, new RegExp(`>${label}<\\/a>`), `stepper links to ${label}`);
  }
  assert.match(html, /aria-current="step"/);
  assert.match(html, /tabindex="-1"/);
  assert.match(html, /role="tooltip"/);
  assert.match(html, /<details[^>]*>/, 'help uses a native disclosure that supports keyboard and touch toggling');
  assert.doesNotMatch(html, /Selected Form Definition IDs|Selected job type ID/);
  assert.doesNotMatch(html, /Saved workflow context|Forms status|Appointment status/);
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1, 'embedded controls do not add competing page-level headings');
  assert.doesNotMatch(html, /Open customers|Open work orders|Schedule &amp; Technician|Available Documents/);
  assert.equal((html.match(/id="manual-(?:customer|work-order|compliance|documents)-section"/g) ?? []).length, 4);
  assert.doesNotMatch(html, /manual-schedule-section/);
});

test('manual workflow fails closed instead of showing demo business data without an authenticated workspace', () => {
  const html = renderToString(React.createElement(CabmsProvider, null, React.createElement(ManualWorkflowView)));
  assert.match(html, /Sign in to an authorized office or administrator account/);
  assert.doesNotMatch(html, /Sample Data|Demo customer|Add Customer/);
});

test('office staff can use Manual Workflow without receiving Form Definition or template administration controls', () => {
  const officeSession: Session = {
    profile: { user: { id: 'workflow-office', email: 'office@example.invalid', display_name: 'Office Staff' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const html = renderToString(React.createElement(SessionContext.Provider, { value: officeSession },
    React.createElement(CabmsProvider, null, React.createElement(ManualWorkflowView))));
  assert.doesNotMatch(html, /Form Definitions|Add Form|Add Template|Choose a document template|Required Compliance Documents by Job Type/);
  assert.match(html, /Create the work order in one business, then set an appointment for that same work order/);
});

test('manual workflow waits for session and workspace hydration before rendering API-backed controls', () => {
  const session: Session = {
    profile: { user: { id: 'workflow-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined,
    loading: true, error: '',
  };
  const html = renderToString(React.createElement(SessionContext.Provider, { value: session },
    React.createElement(CabmsProvider, null, React.createElement(ManualWorkflowView))));
  assert.match(html, /Loading your workspace/);
  assert.match(html, /aria-busy="true"/);
  assert.doesNotMatch(html, /New Customer|Form Definitions|Create or select a work order/);
  assert.doesNotMatch(html, /Ã|Â/);
});

test('mounted workflow allows customer replacement before save, then preserves the saved job customer identity', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:3000' });
  const keys = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input).includes('/customers') ? Response.json({ customers: [{
    id: 'customer-a', workspace_id: 'solarcell', myob_customer_id: 'synthetic-a', name: 'Aster Customer',
    contact_person: '', email: '', phone: '', billing_address: '', brand_affiliations: ['solarcell'], sync_status: 'SYNCED',
    is_recoverable_draft: false, notes: null, myob_sandbox_mode: true, sandbox_label: 'SYNTHETIC', version: 1, created_at: '2026-01-01T00:00:00Z',
  }, {
    id: 'customer-b', workspace_id: 'solarcell', myob_customer_id: 'synthetic-b', name: 'Birch Customer',
    contact_person: '', email: '', phone: '', billing_address: '', brand_affiliations: ['solarcell'], sync_status: 'SYNCED',
    is_recoverable_draft: false, notes: null, myob_sandbox_mode: true, sandbox_label: 'SYNTHETIC', version: 1, created_at: '2026-01-01T00:00:00Z',
  }] }) : Response.json({});
  const root = createRoot(dom.window.document.getElementById('root')!);
  const session: Session = {
    profile: { user: { id: 'workflow-customer-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: false, error: '',
  };
  const TestCompliance = ((props: any) => React.createElement('div', { 'data-testid': 'workflow-job-test' },
    React.createElement('span', { 'data-testid': 'initial-customer' }, props.initialCustomer?.id ?? 'none'),
    React.createElement('button', { type: 'button', onClick: () => {
      props.onWorkOrderCreated({ id: 'job-linked-to-b', workspace_id: 'solarcell', title: 'Synthetic work order' });
    } }, 'Save synthetic work order')
  )) as typeof ComplianceWork;
  const TrackingCompliance = ((props: any) => {
    return React.createElement(TestCompliance, props);
  }) as typeof ComplianceWork;
  const button = (label: string) => Array.from(dom.window.document.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; dom.window.close();
    for (const key of keys) { const descriptor = previous.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => {
    root.render(React.createElement(SessionContext.Provider, { value: session },
      React.createElement(CabmsProvider, null,
        React.createElement(ManualWorkflowView, { complianceComponent: TrackingCompliance }))));
    await new Promise(resolve => setTimeout(resolve, 35));
  });

  const selectCustomer = (rowName: string) => {
    const row = Array.from(dom.window.document.querySelectorAll('tr')).find(item => item.textContent?.includes(rowName));
    assert.ok(row, `customer row ${rowName} is mounted`);
    return Array.from(row.querySelectorAll('button')).find(item => item.textContent?.trim() === 'Select')!;
  };
  await act(async () => { selectCustomer('Aster Customer').click(); });
  assert.match(dom.window.document.body.textContent ?? '', /Selected customer: Aster Customer/);
  assert.ok(button('Change customer'), 'selection can be cleared before a work order exists');
  await act(async () => { button('Change customer')!.click(); });
  assert.doesNotMatch(dom.window.document.body.textContent ?? '', /Selected customer: Aster Customer/);
  await act(async () => { selectCustomer('Birch Customer').click(); });
  assert.match(dom.window.document.body.textContent ?? '', /Selected customer: Birch Customer/);
  assert.equal(dom.window.document.querySelector('[data-testid="initial-customer"]')?.textContent, 'customer-b',
    'the selected replacement customer reaches the embedded work-order creator');

  await act(async () => { button('Save synthetic work order')!.click(); });
  assert.match(dom.window.document.body.textContent ?? '', /this work order remains linked to its original customer/);
  assert.equal(button('Change customer'), undefined, 'saved job disables customer replacement');
  assert.match(dom.window.document.body.textContent ?? '', /Selected customer: Birch Customer/,
    'saving the job keeps the original customer selection visible');
});

test('step observer attaches after authorized sections mount and tracks manual scrolling', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const globals = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT','IntersectionObserver'];
  const previous = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const observers: Array<{ callback: (entries: any[]) => void; observed: Element[]; trigger: (target: Element) => void }> = [];
  class TestIntersectionObserver {
    observed: Element[] = [];
    constructor(readonly callback: (entries: any[]) => void) { observers.push(this as any); }
    observe(target: Element) { this.observed.push(target); }
    disconnect() {}
    trigger(target: Element) { this.callback([{ target, isIntersecting: true, boundingClientRect: { top: 0 } }]); }
  }
  const values: Record<string, unknown> = { ...Object.fromEntries(globals.map(key => [key, (dom.window as any)[key]])),
    IS_REACT_ACT_ENVIRONMENT: true, IntersectionObserver: TestIntersectionObserver };
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
  (dom.window.HTMLElement.prototype as any).scrollIntoView = () => undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes('/customers')) return Response.json({ customers: [] });
    if (url.includes('/compliance-jobs') && url.includes('view=technicians')) return Response.json([]);
    if (url.includes('/compliance-jobs')) return Response.json({ jobs: [], after: null });
    return Response.json({});
  };
  const root = createRoot(dom.window.document.getElementById('root')!);
  const session: Session = {
    profile: { user: { id: 'observer-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' }] },
    workspaceId: 'solarcell', selectWorkspace: () => undefined, token: async () => 'synthetic-test-token',
    login: async () => undefined, logout: async () => undefined, invalidate: () => undefined, loading: true, error: '',
  };
  const render = (current: Session) => React.createElement(SessionContext.Provider, { value: current },
    React.createElement(CabmsProvider, null, React.createElement(ManualWorkflowView)));
  t.after(async () => {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of globals) { const descriptor = previous.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  await act(async () => root.render(render(session)));
  assert.equal(observers.length, 0, 'loading shell does not bind an empty observer');
  await act(async () => root.render(render({ ...session, loading: false })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const observer = observers.at(-1);
  assert.ok(observer);
  assert.equal(observer.observed.length, 4, 'all authorized sections receive observation after hydration');
  const compliance = dom.window.document.getElementById('manual-compliance-section');
  assert.ok(compliance);
  await act(async () => observer.trigger(compliance));
  const complianceLink = dom.window.document.querySelector<HTMLAnchorElement>('a[href="#manual-compliance-section"]');
  assert.equal(complianceLink?.getAttribute('aria-current'), 'step', 'scrolling updates the active step');
});
