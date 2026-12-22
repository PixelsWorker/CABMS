import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { renderToString } from 'react-dom/server';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { CORE_DESTINATIONS, canAccessDestination } from '../src/components/Navigation.tsx';
import { ManualWorkflowView, manualWorkflowInvoiceAvailable, manualWorkflowOrderAfterVisit, mergeManualWorkflowOrderSelection } from '../src/views/ManualWorkflowView.tsx';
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

test('manual workflow embeds authenticated customer, form, job, schedule, compliance and document controls in one page', () => {
  const session: Session = {
    profile: { user: { id: 'workflow-owner', email: 'owner@example.invalid', display_name: 'Owner' },
      memberships: [{ workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' }] },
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
