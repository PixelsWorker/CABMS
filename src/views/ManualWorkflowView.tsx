import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useCabms } from '../context/CabmsContext.tsx';
import { useG01Session } from '../context/G01Session.tsx';
import { CustomersView } from './CustomersView.tsx';
import { ComplianceWork } from './ComplianceWork.tsx';
import { ScheduleView } from './ScheduleView.tsx';
import { SyntheticDocumentPreviewsView } from './SyntheticDocumentPreviewsView.tsx';
import { jobsClient } from '../services/complianceJobsClient.ts';
import { invoicesClient } from '../services/invoicesClient.ts';
import type { BrandId, Persona } from '../types/cabms.ts';
import type { ManualWorkflowCustomerSelection } from '../components/ManualWorkflowCustomerSearch.tsx';
import type { BusinessScope } from '../components/BusinessScopeSelector.tsx';
import { WorkflowHelpTooltip } from '../components/WorkflowHelpTooltip.tsx';
import { AccessibleConfirmDialog } from '../components/AccessibleConfirmDialog.tsx';
import { ManualTechnicianDeclarations,type ManualTechnicianDeclarationsProps } from '../components/ManualTechnicianDeclarations.tsx';
import { JobInvoicePanel } from './JobInvoicePanel.tsx';
import { generateUuid } from '../utils/uuid.ts';

type WorkOrderSelection = { id: string; workspace_id: string; title?: string; status?: string; version?: number; workflow_kind?: 'TYPED'|'MANUAL' };
type SavedVisitSelection = { visit_id: string; job_id: string; workspace_id: string };
type PendingManualBack = { scope: string; entryKey: string; entry: ManualWorkflowEntryContext; onBack: (entry: ManualWorkflowEntryContext) => void };
type WorkflowState = {
  scope: string;
  customer: ManualWorkflowCustomerSelection | null;
  jobTypeId: string | null;
  workOrder: WorkOrderSelection | null;
  visit: SavedVisitSelection | null;
  appointment: { date: string; time: string } | null;
  appointmentAttempt: { identity: string; workspaceId: string; actorId: string; role: string; jobId: string; date: string; time: string; visitId: string; key: string; openKey: string } | null;
};

export type ManualWorkflowEntryContext = {
  source: 'jobs' | 'website_inbox' | 'schedule' | 'sidebar';
  workspaceId: string;
  enquiryId?: string;
  customerId?: string;
  jobId?: string;
  jobTypeId?: string;
  customerName?: string;
  email?: string;
  phone?: string;
  siteAddress?: string | null;
  serviceRequested?: string;
  notes?: string | null;
  date?: string;
  time?: string;
  savedVisitId?: string;
};

export function manualWorkflowBackConfirmationIsCurrent(
  pending: Pick<PendingManualBack, 'scope' | 'entryKey'> | null,
  scope: string,
  entryKey: string,
): boolean {
  return !!pending && pending.scope === scope && pending.entryKey === entryKey;
}

function emptyWorkflow(scope: string): WorkflowState {
  return { scope, customer: null, jobTypeId: null, workOrder: null, visit: null, appointment: null, appointmentAttempt: null };
}

export function manualWorkflowOrderAfterVisit(visit: SavedVisitSelection, current: WorkOrderSelection | null): WorkOrderSelection {
  const sameOrder = current?.id === visit.job_id && current.workspace_id === visit.workspace_id;
  return { id: visit.job_id, workspace_id: visit.workspace_id,
    ...(sameOrder ? { title: current.title, status: current.status, workflow_kind: current.workflow_kind } : {}) };
}

export function mergeManualWorkflowOrderSelection(
  current: WorkOrderSelection | null,
  incoming: WorkOrderSelection | null,
): WorkOrderSelection | null {
  if (!incoming) return null;
  const sameOrder = current?.id === incoming.id && current.workspace_id === incoming.workspace_id;
  if (sameOrder && current.version !== undefined && incoming.version !== undefined && incoming.version < current.version) return current;
  const merged: WorkOrderSelection = sameOrder
    ? { ...current, id: incoming.id, workspace_id: incoming.workspace_id }
    : { id: incoming.id, workspace_id: incoming.workspace_id };
  if (incoming.title !== undefined) merged.title = incoming.title;
  if (incoming.status !== undefined) merged.status = incoming.status;
  if (incoming.version !== undefined) merged.version = incoming.version;
  if (incoming.workflow_kind !== undefined) merged.workflow_kind = incoming.workflow_kind;
  return merged;
}

export function manualWorkflowInvoiceAvailable(status: string | undefined, hasInvoiceApi: boolean): boolean {
  return status === 'COMPLETED' && hasInvoiceApi;
}

function isManualWorkflowRole(role: string | undefined): role is Persona {
  return role === 'super_admin' || role === 'owner_admin' || role === 'office_staff';
}

function isBrandId(id: string): id is BrandId {
  return id === 'solarcell' || id === 'smart_home' || id === 'cctv';
}

const workflowSteps = [
  ['manual-customer-section', 'Customer'], ['manual-work-order-section', 'Work Order & Appointment'],
  ['manual-compliance-section', 'Compliance Forms'], ['manual-documents-section', 'Documents'],
] as const;

export const ManualWorkflowView: React.FC<{entry?:ManualWorkflowEntryContext|null;businessScope?:BusinessScope;onBack?:(entry:ManualWorkflowEntryContext)=>void;onScheduleComplete?:(visit:SavedVisitSelection)=>void;scheduleComponent?:typeof ScheduleView;complianceComponent?:typeof ComplianceWork;technicianDeclarationsComponent?:React.ComponentType<ManualTechnicianDeclarationsProps>;onWorkflowStateForTest?:(state:Readonly<WorkflowState>)=>void}> = ({entry,businessScope='all',onBack,onScheduleComplete,scheduleComponent:ScheduleComponent=ScheduleView,complianceComponent:ComplianceComponent=ComplianceWork,technicianDeclarationsComponent:TechnicianDeclarationsComponent=ManualTechnicianDeclarations,onWorkflowStateForTest}) => {
  const { setActiveBrandId } = useCabms();
  const session = useG01Session();
  const workspaceId = session?.workspaceId ?? '';
  const actorId = session?.profile?.user.id ?? '';
  const membership = session?.profile?.memberships.find(item => item.workspace_id === workspaceId);
  const role = membership?.role;
  const authorized = !!session?.profile && !!workspaceId && !!actorId && isManualWorkflowRole(role);
  const scope = JSON.stringify([actorId, workspaceId, role ?? null]);
  const entryKey = JSON.stringify(entry ?? null);
  const [workflow, setWorkflow] = useState<WorkflowState>(() => emptyWorkflow(''));
  const [activeStep, setActiveStep] = useState<string>(workflowSteps[0][0]);
  const [pendingBack, setPendingBack] = useState<PendingManualBack | null>(null);
  const appliedEntryKey = React.useRef('');
  const scheduleOriginJob = React.useRef<{workspace_id:string;id:string}|null>(null);
  const scheduleContextAvailable = React.useRef(false);
  const jobsApi = useMemo(() => session ? jobsClient(session.token) : null, [session?.token]);
  const invoiceApi = useMemo(() => session ? invoicesClient(session.token) : null, [session?.token]);

  useEffect(() => { setWorkflow(emptyWorkflow(scope)); appliedEntryKey.current=''; setPendingBack(null); }, [scope]);
  useEffect(() => { setPendingBack(null); }, [entryKey]);
  useEffect(() => {
    if (!authorized || session?.loading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(item => item.isIntersecting)
        .sort((left, right) => left.boundingClientRect.top - right.boundingClientRect.top)[0];
      if (visible) setActiveStep(visible.target.id);
    }, { rootMargin: '-15% 0px -70% 0px', threshold: 0 });
    workflowSteps.forEach(([id]) => {
      const section = document.getElementById(id);
      if (section) observer.observe(section);
    });
    return () => observer.disconnect();
  }, [authorized, session?.loading, scope]);
  useEffect(() => {
    if (!entry || session?.loading || entry.workspaceId !== workspaceId) return;
    const key=JSON.stringify([actorId,scope,entry.source,entry.enquiryId,entry.jobId,entry.customerId,entry.date,entry.time,entry.savedVisitId]);
    if (appliedEntryKey.current===key) return;
    appliedEntryKey.current=key;
    scheduleContextAvailable.current = entry.source === 'schedule' && !!entry.date && !!entry.time;
    scheduleOriginJob.current = scheduleContextAvailable.current && entry.jobId
      ? { workspace_id: entry.workspaceId, id: entry.jobId } : null;
    const customer=entry.customerId&&entry.customerName
      ? {id:entry.customerId,name:entry.customerName,workspaceId:entry.workspaceId}
      : null;
    setWorkflow(current=>({...(current.scope===scope?current:emptyWorkflow(scope)),scope,
      ...(customer?{customer}:{}),
      ...(entry.jobTypeId?{jobTypeId:entry.jobTypeId}:{}),
      ...(entry.jobId?{workOrder:{id:entry.jobId,workspace_id:entry.workspaceId,title:entry.serviceRequested||entry.customerName||'Enquiry work order'}}:{}),
      ...(entry.savedVisitId&&entry.jobId?{visit:{visit_id:entry.savedVisitId,job_id:entry.jobId,workspace_id:entry.workspaceId}}:{})}));
  },[entry,session?.loading,workspaceId,actorId,scope]);

  const updateWorkflow = useCallback((changes: Partial<WorkflowState>) => {
    setWorkflow(current => ({ ...(current.scope === scope ? current : emptyWorkflow(scope)), ...changes, scope }));
  }, [scope]);
  const selectCustomer = useCallback((customer: ManualWorkflowCustomerSelection | null) => {
    updateWorkflow({ customer: customer?.workspaceId === workspaceId ? customer : null });
  }, [updateWorkflow, workspaceId]);
  const selectWorkOrder = useCallback((job: WorkOrderSelection | null) => {
    const currentWorkOrder = workflow.scope === scope ? workflow.workOrder : null;
    const orderChanged = !!job && (!currentWorkOrder || currentWorkOrder.id !== job.id || currentWorkOrder.workspace_id !== job.workspace_id);
    if (scheduleContextAvailable.current && !scheduleOriginJob.current && job) scheduleOriginJob.current = {workspace_id:job.workspace_id,id:job.id};
    else if (!job || orderChanged) scheduleOriginJob.current = null;
    if (!job || orderChanged && currentWorkOrder) scheduleContextAvailable.current = false;
    updateWorkflow({ workOrder: mergeManualWorkflowOrderSelection(currentWorkOrder, job), ...(!job || orderChanged ? { visit: null, appointment: null, appointmentAttempt: null } : {}) });
  }, [scope, updateWorkflow, workflow]);
  const saveWorkOrder = useCallback((job: WorkOrderSelection & { appointment?: { date: string; time: string } }) => {
    if (scheduleContextAvailable.current && !scheduleOriginJob.current) scheduleOriginJob.current = {workspace_id:job.workspace_id,id:job.id};
    else if (scheduleOriginJob.current && (scheduleOriginJob.current.id !== job.id || scheduleOriginJob.current.workspace_id !== job.workspace_id)) scheduleOriginJob.current = null;
    scheduleContextAvailable.current = false;
    const appointment=job.appointment??null;
    const pending=appointment?{identity:`${scope}|${job.workspace_id}|${job.id}|${appointment.date}|${appointment.time}`,workspaceId:workspaceId,actorId,role:role??'',jobId:job.id,date:appointment.date,time:appointment.time,visitId:generateUuid(),key:generateUuid(),openKey:generateUuid()}:null;
    updateWorkflow({ workOrder: { ...job, status: 'DRAFT' }, appointment, appointmentAttempt: pending });
  }, [updateWorkflow,scope,workspaceId,actorId,role]);
  const saveVisit = useCallback((visit: SavedVisitSelection) => {
    updateWorkflow({
    visit,
    appointment: null,
    appointmentAttempt: null,
    workOrder: manualWorkflowOrderAfterVisit(visit, workflow.scope === scope ? workflow.workOrder : null),
    });
    if(entry?.source==='schedule') onScheduleComplete?.(visit);
  }, [scope, updateWorkflow, workflow, entry, onScheduleComplete]);
  const clearCustomer = useCallback(() => updateWorkflow({ customer: null }), [updateWorkflow]);
  const current = authorized && workflow.scope === scope ? workflow : emptyWorkflow(scope);
  onWorkflowStateForTest?.(current);
  const declarationJob = current.workOrder?.workflow_kind === 'MANUAL' ? current.workOrder : null;
  const declarationWorkspaceId = declarationJob?.workspace_id ?? '';
  const declarationJobId = declarationJob?.id ?? '';
  const declarationContextIsCurrent = useCallback(() =>
    !!authorized && !!session?.profile && session.workspaceId === declarationWorkspaceId &&
    session.profile.user.id === actorId && isManualWorkflowRole(role) && workflow.scope === scope &&
    workflow.workOrder?.id === declarationJobId && workflow.workOrder?.workspace_id === declarationWorkspaceId,
  [authorized,session?.profile,session?.workspaceId,declarationWorkspaceId,declarationJobId,actorId,role,workflow.scope,scope,workflow.workOrder?.id,workflow.workOrder?.workspace_id]);
  const scheduleAppointment = entry?.source === 'schedule' && scheduleOriginJob.current?.id === current.workOrder?.id && scheduleOriginJob.current?.workspace_id === current.workOrder?.workspace_id && entry.date && entry.time
    ? { date: entry.date, time: entry.time } : undefined;
  const initialJob = current.workOrder ? { id: current.workOrder.id, workspace_id: current.workOrder.workspace_id } : undefined;
  const documentJob = current.workOrder?.title ? { id: current.workOrder.id, workspace_id: current.workOrder.workspace_id, title: current.workOrder.title } : undefined;
  const backToOrigin = () => {
    if (!entry || !onBack) return;
    setPendingBack({ scope, entryKey, entry, onBack });
  };
  const jumpToStep = (id: string) => {
    setActiveStep(id);
    const target = document.getElementById(id);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    target?.focus({ preventScroll: true });
  };

  if (session?.loading) {
    return <section className="cabms-card p-6" aria-labelledby="manual-workflow-title" aria-busy="true">
      <h1 id="manual-workflow-title" className="text-2xl font-bold">Complete Job Workflow</h1>
      <p role="status" className="mt-3">Loading your workspace...</p>
    </section>;
  }

  if (!authorized || !session || !session.profile || !jobsApi || !invoiceApi || !membership) {
    return <section className="cabms-card p-6" aria-labelledby="manual-workflow-title">
      <h1 id="manual-workflow-title" className="text-2xl font-bold">Complete Job Workflow</h1>
      <p role="alert" className="mt-3">Sign in to an authorized office or administrator account and select an approved workspace to use persistent Complete Job Workflow controls.</p>
    </section>;
  }

  const handleWorkspace = (id: string) => {
    const target = session.profile?.memberships.find(item => item.workspace_id === id);
    if (!target || !isBrandId(target.workspace_id)) return;
    setActiveBrandId(target.workspace_id);
    void session.selectWorkspace(target.workspace_id);
  };

  return <div className="space-y-4" data-testid="manual-workflow-page">
    <header className="flex flex-wrap items-center justify-between gap-3">
      {entry && entry.source!=='sidebar' && onBack && <button type="button" className="cabms-button-secondary min-h-10 px-3" onClick={backToOrigin}>Back to {entry.source==='website_inbox'?'Website Enquiries':entry.source==='schedule'?'Schedule':'Jobs & Operations'}</button>}
      <div className="flex min-w-0 items-center gap-2">
        <h1 id="manual-workflow-title" className="text-xl font-bold text-(--cabms-text-primary)">Complete Job Workflow</h1>
        <WorkflowHelpTooltip label="Complete Job Workflow">Work through the sections in any order. You can return to earlier sections; the step navigation does not lock progress.</WorkflowHelpTooltip>
      </div>
    </header>

    <nav aria-label="Complete Job Workflow steps" className="cabms-card overflow-x-auto p-3">
      <ol className="flex min-w-max items-center gap-2">
        {workflowSteps.map(([id, label], index) => <li key={id} className="flex shrink-0 items-center gap-2">
          <a href={`#${id}`} onClick={event => { event.preventDefault(); jumpToStep(id); }} aria-current={activeStep === id ? 'step' : undefined}
            className={`flex min-h-10 items-center gap-2 rounded-full px-3 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${activeStep === id ? 'cabms-tab-active text-(--cabms-text-primary)' : 'text-(--cabms-text-secondary) hover:bg-(--cabms-surface-raised)'}`}>
            <span className="flex h-6 w-6 items-center justify-center rounded-full border text-xs" aria-hidden="true">{index + 1}</span>{label}
          </a>
          {index < workflowSteps.length - 1 && <span className="h-px w-4 bg-(--cabms-border)" aria-hidden="true" />}
        </li>)}
      </ol>
    </nav>
    <section id="manual-customer-section" tabIndex={-1} className="space-y-3 scroll-mt-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400" aria-labelledby="manual-customer-title">
      <header><div className="flex items-center gap-2"><h2 id="manual-customer-title" className="text-xl font-bold">1. Customer</h2><WorkflowHelpTooltip label="Customer">Select an existing customer or add a new customer record in the selected business.</WorkflowHelpTooltip></div><p className="text-sm text-(--cabms-text-secondary)">Search for an existing customer or add one for this business.</p></header>
      <CustomersView manualWorkflow onCustomerSelected={selectCustomer} selectedCustomerId={current.customer?.id} />
      {current.customer && <div className="cabms-card flex flex-wrap items-center justify-between gap-3 p-3" aria-label="Selected workflow customer">
        <p role="status" className="min-w-0 text-sm">Selected customer: <strong>{current.customer.name}</strong>{current.workOrder && <span> — this work order remains linked to its original customer.</span>}</p>
        {!current.workOrder && <button type="button" className="cabms-button-secondary min-h-10 px-3" onClick={() => selectCustomer(null)}>Change customer</button>}
      </div>}
    </section>

    <section id="manual-work-order-section" tabIndex={-1} className="space-y-3 scroll-mt-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400" aria-labelledby="manual-work-order-title">
      <header><div className="flex items-center gap-2"><h2 id="manual-work-order-title" className="text-xl font-bold">2. Work Order &amp; Appointment</h2><WorkflowHelpTooltip label="Work order and appointment">Choose one authorized owning business, then create the customer-linked manual work order. Appointment scheduling is available only for this saved work order and remains subject to its technician and approved requirements baseline.</WorkflowHelpTooltip></div><p className="text-sm text-(--cabms-text-secondary)">Create the work order in one business, then set an appointment for that same work order.</p></header>
      {businessScope === 'all' ? <label className="block max-w-sm text-sm font-semibold text-(--cabms-text-secondary)">Owning business
        <select aria-label="Owning business for Complete Job Workflow" className="cabms-input min-h-10 w-full" value={workspaceId}
          onChange={event => handleWorkspace(event.target.value)}>
          {session.profile.memberships.filter(item => item.role !== 'technician' && isBrandId(item.workspace_id)).map(item =>
            <option key={item.workspace_id} value={item.workspace_id}>{item.name}</option>)}
        </select>
      </label> : <p className="text-sm font-semibold text-(--cabms-text-secondary)">Owning business: {membership.name}</p>}
      <ComplianceComponent actorId={actorId} api={jobsApi} invoiceApi={invoiceApi} memberships={session.profile.memberships} screen="jobs" workflowEmbedded
        activeWorkspace={workspaceId} initialCustomer={current.customer ?? undefined} onCustomerSelectionRejected={clearCustomer}
        initialJob={initialJob} onWorkOrderSelected={selectWorkOrder} onWorkOrderCreated={saveWorkOrder}
        onJobs={() => undefined} onLogin={session.login} />
      {current.workOrder && <ScheduleComponent embedded initialJobId={current.workOrder.id} workOrderVersion={current.workOrder.version} initialAppointment={current.visit?undefined:(current.appointment ?? scheduleAppointment)} autoSaveAttempt={current.appointmentAttempt?.workspaceId===workspaceId&&current.appointmentAttempt?.actorId===actorId&&current.appointmentAttempt?.role===role&&current.appointmentAttempt?.jobId===current.workOrder.id?current.appointmentAttempt:undefined} onJob={job => selectWorkOrder(job)} onVisitSaved={saveVisit} />}
      {declarationJob && <TechnicianDeclarationsComponent key={JSON.stringify([declarationWorkspaceId,declarationJobId])} workspaceId={declarationWorkspaceId} jobId={declarationJobId} api={jobsApi} isCurrent={declarationContextIsCurrent} readOnly={declarationJob.status !== 'OPEN'} />}
    </section>

    <section id="manual-compliance-section" tabIndex={-1} className="space-y-3 scroll-mt-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400" aria-labelledby="manual-compliance-title">
      <header><div className="flex items-center gap-2"><h2 id="manual-compliance-title" className="text-xl font-bold">3. Compliance Forms</h2><WorkflowHelpTooltip label="Compliance forms">Required forms stay attached to the current work order. Add only applicable published forms, then complete required occurrences, attach evidence and sign when authorized.</WorkflowHelpTooltip></div><p className="text-sm text-(--cabms-text-secondary)">Complete the applicable forms for this work order.</p></header>
      <ComplianceComponent actorId={actorId} api={jobsApi} invoiceApi={invoiceApi} memberships={session.profile.memberships} screen="compliance" workflowEmbedded
        activeWorkspace={workspaceId} initialJob={initialJob} onWorkOrderSelected={selectWorkOrder}
        onJobs={() => undefined} onLogin={session.login} />
    </section>

    <section id="manual-documents-section" tabIndex={-1} className="space-y-3 scroll-mt-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400" aria-labelledby="manual-documents-title">
      <header><div className="flex items-center gap-2"><h2 id="manual-documents-title" className="text-xl font-bold">4. Documents</h2><WorkflowHelpTooltip label="Available documents">Choose an approved template for this business when generating a private preview. Preview output is synthetic, not a legal certificate or customer document.</WorkflowHelpTooltip></div><p className="text-sm text-(--cabms-text-secondary)">Review applicable watermarked previews for this work order. Invoicing remains subject to its existing eligibility gates.</p></header>
      {(role === 'owner_admin' || role === 'super_admin')
        ? <SyntheticDocumentPreviewsView workspaceId={workspaceId} role={role} token={session.token} initialJob={documentJob} embedded />
        : <p role="note" className="cabms-card p-4">Synthetic document preview is restricted to authorized administrators.</p>}
      {current.workOrder && manualWorkflowInvoiceAvailable(current.workOrder.status, !!invoiceApi) && invoiceApi
        ? <JobInvoicePanel workspaceId={workspaceId} jobId={current.workOrder.id} api={invoiceApi} canManage={role === 'owner_admin' || role === 'super_admin'} offline={typeof navigator !== 'undefined' && !navigator.onLine} />
        : <p role="note" className="cabms-card p-4">Invoice actions are available only after this work order is completed and any invoice policy checks pass.</p>}
    </section>
    <AccessibleConfirmDialog open={manualWorkflowBackConfirmationIsCurrent(pendingBack, scope, entryKey) && pendingBack?.onBack === onBack} title="Return to the previous screen?"
      description="Any unsaved section input may be lost."
      confirmLabel="Return" confirmTone="danger" onCancel={() => setPendingBack(null)}
      onConfirm={() => {
        const confirmation = pendingBack;
        setPendingBack(null);
        if (confirmation && manualWorkflowBackConfirmationIsCurrent(confirmation, scope, entryKey) && confirmation.onBack === onBack) confirmation.onBack(confirmation.entry);
      }} />
  </div>;
};
