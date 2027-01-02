/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * CABMS — Complete G00 Full-Application UI/UX Demo
 * Coordinates jobs, automation, and compliance across:
 * - Solarcell
 * - Gold Coast Smart Home Solutions
 * - Gold Coast CCTV
 */

import React from 'react';
import { G01SessionProvider, useG01Session } from './context/G01Session.tsx';
import { config } from '@fortawesome/fontawesome-svg-core';
import { CabmsProvider, useCabms } from './context/CabmsContext.tsx';
import { DemoBanner } from './components/DemoBanner.tsx';
import { DemoControlsBar } from './components/DemoControlsBar.tsx';
import { Navigation, CORE_DESTINATIONS, canAccessDestination } from './components/Navigation.tsx';
import { AuthenticatedCompliance } from './views/AuthenticatedCompliance.tsx';
import { DashboardView } from './views/DashboardView.tsx';
import { JobsView } from './views/JobsView.tsx';
import { ScheduleView } from './views/ScheduleView.tsx';
import { ComplianceFormsView } from './views/ComplianceFormsView.tsx';
import { CustomersView } from './views/CustomersView.tsx';
import { QuotesAcceptanceView } from './views/QuotesAcceptanceView.tsx';
import { CommunicationsView } from './views/CommunicationsView.tsx';
import { WebsiteInboxView } from './views/WebsiteInboxView.tsx';
import { EnquiriesView } from './views/EnquiriesView.tsx';
import { TemplatesSettingsView } from './views/TemplatesSettingsView.tsx';
import { SystemWorkspaceSettingsView } from './views/SystemWorkspaceSettingsView.tsx';
import { MyobOAuthCallback } from './views/MyobSandbox.tsx';
import { IntegrationsOAuthCallback } from './views/IntegrationsOAuthCallback.tsx';
import { SyntheticDocumentPreviewsView } from './views/SyntheticDocumentPreviewsView.tsx';
import { ManualWorkflowView } from './views/ManualWorkflowView.tsx';
import type { ManualWorkflowEntryContext } from './views/ManualWorkflowView.tsx';
import type { EnquiryManualWorkflowContext } from './views/EnquiriesView.tsx';
import type { ScheduleWorkflowContext } from './views/ScheduleView.tsx';
import type { BusinessScope } from './components/BusinessScopeSelector.tsx';

import { SignInScreen } from './components/SignInScreen.tsx';
import { AccessDeniedView } from './components/AccessDeniedView.tsx';
import { PublicQuotationPortal } from './components/PublicQuotationPortal.tsx';
import { complianceResumeScreen, inspectComplianceResume } from './services/complianceResume.ts';
import { integrationOAuthProviderForPath, publicQuoteTokenForLocation } from './services/oauthCallbackRouting.ts';

function isMyobCallback(): boolean {
  return typeof window !== 'undefined' && window.location.pathname === '/oauth/myob';
}
function isIntegrationsOAuthCallback(): boolean {
  return typeof window !== 'undefined' && integrationOAuthProviderForPath(window.location.pathname) !== null;
}

function getQuoteTokenFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  return publicQuoteTokenForLocation(window.location.pathname, window.location.search);
}

export function isCurrentLinkedJobTarget(target: {workspace_id:string;record_id:string;actor_id:string}|null, actorId:string|undefined, workspaceId:string|undefined, memberships:readonly {workspace_id:string}[]): boolean {
  return !!target && !!actorId && target.actor_id===actorId && !!workspaceId && target.workspace_id===workspaceId && memberships.some(m=>m.workspace_id===target.workspace_id);
}

export function chooseInitialJob(explicit:{id:string;workspace_id:string}|null, document:{id:string;workspace_id:string}|undefined, calendar:{id:string;workspace_id:string}|undefined, workspaceId:string|undefined):{id:string;workspace_id:string}|undefined {
  if(explicit?.workspace_id===workspaceId)return explicit ?? undefined;
  if(document?.workspace_id===workspaceId)return document;
  if(calendar?.workspace_id===workspaceId)return calendar;
  return undefined;
}
export function resolveJobNavigationTarget(resumeReady:boolean,target:{kind:'customer'|'job';workspace_id:string;record_id:string;actor_id:string}|null,actorId:string|undefined,workspaceId:string|undefined,memberships:readonly {workspace_id:string}[],document:{id:string;workspace_id:string}|undefined,calendar:{id:string;workspace_id:string}|undefined){
  if(resumeReady)return undefined;
  const valid=isCurrentLinkedJobTarget(target,actorId,workspaceId,memberships);
  return chooseInitialJob(target?.kind==='job'&&valid?{id:target.record_id,workspace_id:target.workspace_id}:null,document,calendar,workspaceId);
}
export function clearAdoptedLinkedJobTarget<T extends {kind:'customer'|'job';nonce:string}|null>(current:T, adoptedNonce:string):T|null {
  return current?.kind==='job' && current.nonce===adoptedNonce ? null : current;
}

config.autoAddCss = false;

export const AppContent: React.FC = () => {
  const session = useG01Session();
  const [calendarJob,setCalendarJob]=React.useState<{id:string;workspace_id:string}>();
  const [documentJob,setDocumentJob]=React.useState<{id:string;workspace_id:string;title:string}>();
  const [linkedRecord,setLinkedRecord]=React.useState<{kind:'customer'|'job';workspace_id:string;record_id:string;actor_id:string;nonce:string}|null>(null);
  const [deferredJobLink,setDeferredJobLink]=React.useState<{kind:'customer'|'job';workspace_id:string;record_id:string;actor_id:string;nonce:string}|null>(null);
  const [manualWorkflowEntry,setManualWorkflowEntry]=React.useState<ManualWorkflowEntryContext | null>(null);
  const defaultBusinessScope = React.useCallback(():BusinessScope => {
    const memberships = session?.profile?.memberships ?? [];
    return memberships.length === 1 && ['solarcell','smart_home','cctv'].includes(memberships[0]!.workspace_id)
      ? memberships[0]!.workspace_id as BusinessScope : 'all';
  }, [session?.profile?.user.id]);
  const [businessScope,setBusinessScope]=React.useState<BusinessScope>(defaultBusinessScope);
  const prevUserIdRef = React.useRef<string | null>(session?.profile?.user.id ?? null);
  React.useEffect(() => {
    const nextId = session?.profile?.user.id ?? null;
    if (prevUserIdRef.current !== nextId) {
      prevUserIdRef.current = nextId;
      setCalendarJob(undefined);
      setDocumentJob(undefined);
      setLinkedRecord(null);
      setDeferredJobLink(null);
      setManualWorkflowEntry(null);
      setBusinessScope(defaultBusinessScope());
    }
  }, [session?.profile?.user.id, defaultBusinessScope]);
  const { activeTab, isSimulatedSignedIn, persona, activeBrandId,setActiveTab,setActiveBrandId } = useCabms();
  const templateDeepLinkHandled = React.useRef(false);
  const [templateWorkflowReturn, setTemplateWorkflowReturn] = React.useState(false);
  React.useEffect(() => {
    if (templateDeepLinkHandled.current || !session?.profile || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (window.location.pathname !== '/templates' || !params.has('scope') || params.get('return') !== 'manual_workflow') return;
    templateDeepLinkHandled.current = true;
    const workspace = params.get('scope');
    const membership = session.profile.memberships.find(item => item.workspace_id === workspace);
    if (!['solarcell', 'smart_home', 'cctv'].includes(workspace ?? '') || !membership || !['owner_admin', 'super_admin'].includes(membership.role) || !canAccessDestination(persona, 'templates')) return;
    setBusinessScope(workspace as BusinessScope);
    setActiveBrandId(workspace as typeof activeBrandId);
    void session.selectWorkspace(workspace as typeof activeBrandId);
    setTemplateWorkflowReturn(true);
    setActiveTab('templates');
  }, [session?.profile, session?.selectWorkspace, persona, setActiveBrandId, setActiveTab]);
  const openManualWorkflow = React.useCallback((entry: ManualWorkflowEntryContext) => {
    const membership = session?.profile?.memberships.find(item => item.workspace_id === entry.workspaceId);
    if (!membership || membership.role === 'technician') return;
    setActiveBrandId(membership.workspace_id as typeof activeBrandId);
    session?.selectWorkspace(membership.workspace_id as typeof activeBrandId);
    setManualWorkflowEntry(entry);
    setActiveTab('manual_workflow');
  },[session,setActiveBrandId,setActiveTab,activeBrandId]);
  const handleJobWorkflow = React.useCallback((context:{workspaceId:string}) => {
    openManualWorkflow({source:'jobs',workspaceId:context.workspaceId});
  },[openManualWorkflow]);
  const handleEnquiryWorkflow = React.useCallback((context:EnquiryManualWorkflowContext) => {
    openManualWorkflow({source:'website_inbox',...context});
  },[openManualWorkflow]);
  const handleScheduleWorkflow = React.useCallback((context:ScheduleWorkflowContext) => {
    openManualWorkflow({source:'schedule',...context});
  },[openManualWorkflow]);
  const handleBusinessScopeChange = React.useCallback((scope:BusinessScope) => {
    setBusinessScope(scope);
    if (scope !== 'all') {
      const membership=session?.profile?.memberships.find(item=>item.workspace_id===scope);
      if (membership) {
        setActiveBrandId(membership.workspace_id as typeof activeBrandId);
        session?.selectWorkspace(membership.workspace_id as typeof activeBrandId);
      }
    }
  },[session,setActiveBrandId,activeBrandId]);
  const returnFromManualWorkflow = React.useCallback((entry:ManualWorkflowEntryContext) => {
    setLinkedRecord(null);
    if (entry.source === 'schedule') {
      setManualWorkflowEntry({...entry,source:'schedule'});
      setActiveTab('schedule');
      return;
    }
    setManualWorkflowEntry(null);
    setActiveTab(entry.source === 'website_inbox' ? 'website_inbox' : 'jobs');
  },[setActiveTab]);
  const resume = session?.profile
    ? inspectComplianceResume(session.profile.user.id, session.profile.memberships.map(m => m.workspace_id))
    : { status: 'none' as const };
  const visibleTab = complianceResumeScreen(activeTab, resume);
  const resumeWorkspace = resume.status === 'ready' ? resume.target.workspaceId : undefined;
  React.useEffect(() => {
    if (resume.status === 'none') return;
    setActiveTab('compliance');
    if (resumeWorkspace) {
      const membership = session?.profile?.memberships.find(m => m.workspace_id === resumeWorkspace);
      if (membership) setActiveBrandId(membership.workspace_id as typeof activeBrandId);
    }
  }, [resume.status, resumeWorkspace, session?.profile, setActiveBrandId, setActiveTab]);
  React.useEffect(() => {
    if (!deferredJobLink) return;
    const stillAuthorized = !!session?.profile && isCurrentLinkedJobTarget(
      deferredJobLink,
      session.profile.user.id,
      session.workspaceId ?? undefined,
      session.profile.memberships,
    );
    if (resume.status === 'ready' || !stillAuthorized) {
      if (!stillAuthorized) setDeferredJobLink(null);
      return;
    }
    setLinkedRecord(deferredJobLink);
    setDeferredJobLink(null);
    setActiveTab('jobs');
  }, [resume.status, deferredJobLink, session?.profile, session?.workspaceId, setActiveTab]);
  React.useEffect(() => {
    if (!linkedRecord) return;
  const valid = isCurrentLinkedJobTarget(linkedRecord, session?.profile?.user.id, session?.workspaceId ?? undefined, session?.profile?.memberships ?? []);
    if (!valid) setLinkedRecord(null);
  }, [linkedRecord, session?.profile, session?.workspaceId]);
  React.useEffect(() => {
    if(linkedRecord?.kind==='job'&&activeTab!=='jobs')setLinkedRecord(null);
    if(linkedRecord?.kind==='customer'&&activeTab!=='customers')setLinkedRecord(null);
  },[activeTab,linkedRecord?.kind]);
  React.useEffect(() => {
    if(!deferredJobLink)return;
    const valid=isCurrentLinkedJobTarget(deferredJobLink,session?.profile?.user.id,session?.workspaceId ?? undefined,session?.profile?.memberships ?? []);
    if(!valid)setDeferredJobLink(null);
  },[deferredJobLink,session?.profile,session?.workspaceId]);
  const identityScopeKey = JSON.stringify([session?.profile?.user.id ?? null, session?.workspaceId ?? null]);
  const operational = !!session?.profile;
  const isLiveOperationalTab = operational && ['dashboard','manual_workflow','jobs','compliance','schedule','templates','super_admin_setup','customers','quotes','communications','website_inbox'].includes(visibleTab);
  const destination = CORE_DESTINATIONS.find(item => item.id === visibleTab);
  const permitted = canAccessDestination(persona, visibleTab);
  const publicQuoteToken = getQuoteTokenFromLocation();
  const isMyobOAuthCallback = typeof window !== 'undefined' && window.location.pathname === '/oauth/myob';

  const integrationsCallback=(()=>{try{return isIntegrationsOAuthCallback();}catch{return false;}})();
  if (integrationsCallback) return <IntegrationsOAuthCallback />;

  if (session && isMyobCallback()) {
    return <MyobOAuthCallback />;
  }

  if (publicQuoteToken !== null) {
    return <PublicQuotationPortal token={publicQuoteToken} />;
  }
  if (isMyobOAuthCallback) return <MyobOAuthCallback />;

  if (session ? session.loading || !session.profile : !isSimulatedSignedIn) {
    return (
      <div className="cabms-app-shell font-sans selection:bg-(--cabms-brand-primary) selection:text-(--cabms-brand-text)" data-company-panel={activeBrandId}>
        {!session && <DemoBanner />}
        {!session && <DemoControlsBar />}
        <main id="cabms-main-content" tabIndex={-1} className="cabms-main flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <SignInScreen />
        </main>
        <footer className="cabms-footer py-4 px-4 text-center text-xs">
          <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
            <span>
              CABMS Operations Console • Solarcell • Smart Home Solutions • Gold Coast CCTV
            </span>
            {!session && (
              <span className="font-mono text-[11px] text-(--cabms-text-secondary)">
                Sample Data · Preview Mode
              </span>
            )}
          </div>
        </footer>
      </div>
    );
  }

  return (
    <div className="cabms-app-shell font-sans selection:bg-(--cabms-brand-primary) selection:text-(--cabms-brand-text)" data-company-panel={activeBrandId}>
      <DemoBanner operational={isLiveOperationalTab} authenticated={operational} syntheticPreview={visibleTab === 'synthetic_documents'}/>
      {session?.error && <p role="alert" className="cabms-card p-3">{session.error}</p>}

      {/* 2. Interactive Demo Controls & Virtual Clock Bar */}
      <DemoControlsBar operational={operational}/>

      {/* 3. Header & Navigation */}
      <Navigation showSavedDemoEnquiries={!operational} businessScope={businessScope} onBusinessScopeChange={handleBusinessScopeChange}>
        {/* 4. Main Application Viewport */}
        <main id="cabms-main-content" tabIndex={-1} className="cabms-main flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
          {!permitted && <AccessDeniedView resourceName={destination?.label || 'Unknown destination'} requiredRoleDescription="An authorized signed-in persona for this application area" />}
          {permitted && visibleTab === 'manual_workflow' && <ManualWorkflowView entry={manualWorkflowEntry} businessScope={businessScope} onBack={returnFromManualWorkflow} onScheduleComplete={visit=>{const entry=manualWorkflowEntry??{source:'schedule' as const,workspaceId:visit.workspace_id};returnFromManualWorkflow({...entry,source:'schedule',workspaceId:visit.workspace_id,savedVisitId:visit.visit_id});}} />}
          {session && permitted && (visibleTab==='dashboard'||visibleTab==='jobs'||visibleTab==='compliance') && <AuthenticatedCompliance screen={visibleTab} onStartManualWorkflow={handleJobWorkflow} initialJob={visibleTab==='jobs' ? resolveJobNavigationTarget(resume.status==='ready',linkedRecord,session.profile?.user.id,session.workspaceId ?? undefined,session.profile?.memberships ?? [],documentJob,calendarJob) : undefined} initialJobNonce={visibleTab==='jobs'&&linkedRecord?.kind==='job'?linkedRecord.nonce:undefined} onInitialJobAdopted={nonce=>setLinkedRecord(current=>{const next=clearAdoptedLinkedJobTarget(current,nonce);if(current?.kind==='job'&&current.nonce===nonce){setDocumentJob(undefined);setCalendarJob(undefined);}return next;})} onOpenDocuments={job=>{setLinkedRecord(null);setDocumentJob(job);setActiveBrandId(job.workspace_id as typeof activeBrandId);setActiveTab('synthetic_documents');}}/>}
          {!session && permitted && visibleTab === 'dashboard' && <DashboardView />}
          {!session && permitted && visibleTab === 'jobs' && <JobsView />}
          {permitted && visibleTab === 'schedule' && <ScheduleView businessScope={businessScope} initialVisitId={manualWorkflowEntry?.source==='schedule'?manualWorkflowEntry.savedVisitId:undefined} initialAppointment={manualWorkflowEntry?.source==='schedule'&&manualWorkflowEntry.date&&manualWorkflowEntry.time?{date:manualWorkflowEntry.date,time:manualWorkflowEntry.time}:undefined} onStartManualWorkflow={handleScheduleWorkflow} onJob={job=>{setLinkedRecord(null);setDeferredJobLink(null);setDocumentJob(undefined);setCalendarJob(job);setActiveTab('jobs');}} />}
          {!session && permitted && visibleTab === 'compliance' && <ComplianceFormsView />}
          {permitted && visibleTab === 'customers' && <CustomersView key={identityScopeKey} recordTarget={linkedRecord?.kind==='customer'?linkedRecord:null} />}
          {permitted && visibleTab === 'quotes' && <QuotesAcceptanceView key={identityScopeKey} />}
          {permitted && visibleTab === 'communications' && <CommunicationsView />}
          {permitted && visibleTab === 'website_inbox' && (session ? <EnquiriesView key={identityScopeKey} onStartManualWorkflow={handleEnquiryWorkflow} onLinkedRecord={target=>{const actor=session.profile?.user.id;if(!actor||target.workspace_id!==session.workspaceId||!session.profile?.memberships.some(m=>m.workspace_id===target.workspace_id))return;const next={...target,actor_id:actor,nonce:crypto.randomUUID()};setLinkedRecord(null);if(target.kind==='job'){setDocumentJob(undefined);setCalendarJob(undefined);}if(target.kind==='job'&&resume.status==='ready'){setDeferredJobLink(next);return;}setDeferredJobLink(null);setLinkedRecord(next);setActiveTab(target.kind==='customer'?'customers':'jobs');}} /> : <WebsiteInboxView />)}
          {permitted && visibleTab === 'templates' && <TemplatesSettingsView businessScope={businessScope} workflowReturn={templateWorkflowReturn} onWorkflowReturn={() => { setTemplateWorkflowReturn(false); setActiveTab('manual_workflow'); }} />}
          {session && permitted && visibleTab === 'synthetic_documents' && <SyntheticDocumentPreviewsView
            workspaceId={activeBrandId} role={session.profile?.memberships.find(m => m.workspace_id === activeBrandId)?.role}
            token={session.token} onNavigate={setActiveTab} initialJob={documentJob?.workspace_id===activeBrandId?documentJob:undefined} key={`${session.profile?.user.id}-${activeBrandId}`} />}
          {session ? canAccessDestination(persona, 'super_admin_setup') && <div hidden={visibleTab !== 'super_admin_setup'}><SystemWorkspaceSettingsView key={identityScopeKey} isActive={visibleTab === 'super_admin_setup'} /></div> : permitted && visibleTab === 'super_admin_setup' && <SystemWorkspaceSettingsView />}
        </main>

        {/* 5. Footer with Persistent Isolation Disclosure */}
        <footer className="cabms-footer py-4 px-4 text-center text-xs">
          <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
            <span>
              CABMS Operations Console • Solarcell • Smart Home Solutions • Gold Coast CCTV
            </span>
            <span className="font-mono text-[11px] text-(--cabms-text-secondary)">
              {operational?'Authenticated workspace':'Sample Data · Preview Mode'}
            </span>
          </div>
        </footer>
      </Navigation>
    </div>
  );
};

export default function App({ demoMode = false }: { demoMode?: boolean }) {
  const publicQuoteToken = getQuoteTokenFromLocation();
  if (publicQuoteToken !== null && !isMyobCallback()) {
    return <PublicQuotationPortal token={publicQuoteToken} />;
  }
  const content = (
    <CabmsProvider>
      <AppContent />
    </CabmsProvider>
  );
  return demoMode ? content : <G01SessionProvider>{content}</G01SessionProvider>;
}
