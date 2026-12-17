/**
 * Area A: Shared Shell & Operational Dashboard
 * Real-time operational overview across the three brands with quick actions and stats
 */

import React from 'react';
import { useCabms } from '../context/CabmsContext.tsx';
import { useG01Session } from '../context/G01Session.tsx';
import { demoDataMessage, useWorkspaceDemoData } from '../hooks/useWorkspaceDemoData.ts';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowRight,
  faBriefcase,
  faBuilding,
  faCalendar,
  faCircleCheck,
  faClock,
  faDatabase,
  faFileLines,
  faInbox,
  faTriangleExclamation,
} from '@fortawesome/free-solid-svg-icons';
import { JobStatus } from '../types/cabms.ts';

export function OperationalJobsPanel({heading,description,onViewAll,action='View All',children}:{heading:string;description:string;onViewAll:()=>void;action?:string;children:React.ReactNode}){
 return (
          <div className="cabms-card p-6" data-testid="operational-jobs-panel">
          <div className="flex items-center justify-between mb-5">
            <div>
              <h2 className="text-base font-bold text-(--cabms-text-primary) uppercase tracking-wider">
                {heading}
              </h2>
              <p className="text-sm text-(--cabms-text-secondary) mt-1">{description}</p>
            </div>
            <button
              onClick={onViewAll}
              className="text-sm text-sky-400 hover:text-sky-300 flex items-center gap-1.5 font-semibold cursor-pointer"
            >
              <span>{action}</span>
              <FontAwesomeIcon icon={faArrowRight} className="w-4 h-4" />
            </button>
          </div>

{children}</div>);}

function SavedWorkspaceDataPanel({ onRetry }: { onRetry: () => void }) {
  const saved = useWorkspaceDemoData(true);
  const savedMessage = demoDataMessage(saved);
  const canRetry = saved.status === 'unavailable' || saved.status === 'error';

  return (
    <section className="cabms-card p-4 space-y-2" aria-label="Saved demo data">
      <h2 className="font-bold">Saved demo data — current workspace</h2>
      {savedMessage && <p role={saved.status === 'loading' ? 'status' : 'alert'}>{savedMessage}</p>}
      {canRetry && <button type="button" onClick={onRetry} className="text-sm font-semibold underline underline-offset-2">Try again</button>}
      {saved.status === 'ready' && <p>Saved enquiries: <strong>{saved.enquiries.length}</strong> · Saved jobs: <strong>{saved.jobs.length}</strong></p>}
    </section>
  );
}

export const DashboardView: React.FC = () => {
  const session = useG01Session();
  const [savedDataGeneration, setSavedDataGeneration] = React.useState(0);
  const {
    activeBrand,
    activeBrandId,
    setActiveBrandId,
    brands,
    persona,
    jobs,
    customers,
    websiteEnquiries,
    myobConnection,
    setActiveTab,
    setSelectedJobId,
    demoClock,
  } = useCabms();

  // Technicians only see site details and work assigned to their own account.
  const brandJobs = jobs.filter(j =>
    j.brandId === activeBrandId && (persona !== 'technician' || j.assignedTechId === 'TECH-001')
  );
  const pendingSyncs = customers.filter(c => c.brandAffiliations.includes(activeBrandId) && c.syncStatus !== 'SYNCED').length;
  const pendingEnquiries = websiteEnquiries.filter(e => e.brandId === activeBrandId && e.status === 'PENDING_REVIEW').length;
  const inProgressJobs = brandJobs.filter(j => j.status === 'IN_PROGRESS').length;
  const needsRevisitJobs = brandJobs.filter(j => j.status === 'NEEDS_REVISIT').length;
  const isTechnician = persona === 'technician';
  const outstandingJobs = jobs.filter(j =>
    j.status !== 'COMPLETED' &&
    j.status !== 'CANCELLED' &&
    (!isTechnician || j.assignedTechId === 'TECH-001') && !!brands[j.brandId]
  );

  const getStatusBadge = (status: JobStatus) => {
    switch (status) {
      case 'NEW':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-badge-info">New</span>;
      case 'SCHEDULED':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-badge-info">Scheduled</span>;
      case 'IN_PROGRESS':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-badge-warning">In Progress</span>;
      case 'NEEDS_REVISIT':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-badge-danger">Needs Revisit</span>;
      case 'COMPLETED':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-badge-completed">Completed</span>;
      case 'CANCELLED':
        return <span className="px-2.5 py-1 rounded text-xs font-semibold cabms-surface-subtle text-(--cabms-text-secondary) border cabms-border">Cancelled</span>;
    }
  };

  return (
    <div className="space-y-6">
      {session && <SavedWorkspaceDataPanel key={savedDataGeneration} onRetry={() => setSavedDataGeneration(value => value + 1)} />}
      <p className="cabms-card p-4 text-sm text-(--cabms-text-primary)">The operational figures, sample jobs and workflows below are simulated G00 data. Saved demo enquiries and jobs are shown in Website Enquiries and Jobs &amp; Operations.</p>
      {/* Metric Cards Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="cabms-card p-5">
          <div className="flex items-center justify-between text-(--cabms-text-secondary) text-sm font-medium">
            <span>In-Progress Jobs</span>
            <FontAwesomeIcon icon={faBriefcase} className="w-4 h-4 cabms-accent-warning" />
          </div>
          <div className="text-2xl lg:text-3xl font-black text-(--cabms-text-primary) mt-2">{inProgressJobs}</div>
        </div>

        <div className="cabms-card p-5">
          <div className="flex items-center justify-between text-(--cabms-text-secondary) text-sm font-medium">
            <span>Needs Revisit</span>
            <FontAwesomeIcon icon={faTriangleExclamation} className="w-4 h-4 cabms-accent-danger" />
          </div>
          <div className="text-2xl lg:text-3xl font-black cabms-accent-danger mt-2">{needsRevisitJobs}</div>
          <div className="text-xs text-(--cabms-text-secondary) mt-2 leading-normal">
            Cabling defect (TCA2) logged
          </div>
        </div>

        <div className="cabms-card p-5">
          <div className="flex items-center justify-between text-(--cabms-text-secondary) text-sm font-medium">
            <span>MYOB Demo Connection</span>
            <FontAwesomeIcon icon={faDatabase} className="w-4 h-4 cabms-accent-info" />
          </div>
          <div className="text-2xl lg:text-3xl font-black cabms-accent-info mt-2">
            Simulated: {myobConnection.status === 'CONNECTED' ? 'Connected' : myobConnection.status === 'FAILED' ? 'Failed' : 'Disconnected'}
          </div>
          <div className="text-xs text-(--cabms-text-secondary) mt-2 leading-normal">
            {pendingSyncs > 0 ? `${pendingSyncs} sample customer record${pendingSyncs === 1 ? '' : 's'} need sync attention` : 'No sample sync issues'} · Simulation
          </div>
        </div>

        <div className="cabms-card p-5">
          <div className="flex items-center justify-between text-(--cabms-text-secondary) text-sm font-medium">
            <span>Website Enquiries</span>
            <FontAwesomeIcon icon={faInbox} className="w-4 h-4 cabms-accent-success" />
          </div>
          <div className="text-2xl lg:text-3xl font-black cabms-accent-success mt-2">{pendingEnquiries}</div>
          <div className="text-xs text-(--cabms-text-secondary) mt-2 leading-normal">
            Section J website handoff inbox
          </div>
        </div>
      </div>

      {/* Operational Jobs & Cross-Company Queue */}
      <div className="space-y-6">
          <OperationalJobsPanel heading={activeBrand.name+' Sample Operational Jobs (Simulation)'} description="Simulated work orders and compliance requirements" onViewAll={()=>setActiveTab('jobs')}>
          <div className="space-y-4">
            {brandJobs.map(job => (
              <div
                key={job.id}
                onClick={() => {
                  if (session) return;
                  setSelectedJobId(job.id);
                  setActiveTab('jobs');
                }}
                className="cabms-card-subtle hover:bg-(--cabms-surface) transition p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-2">
                  <div className="flex items-center space-x-2.5">
                    <span className="font-mono text-sm font-bold text-(--cabms-text-secondary)">{job.id}</span>
                    <span className="text-(--cabms-text-primary) font-bold text-sm md:text-base">{job.title}</span>
                    {getStatusBadge(job.status)}
                  </div>
                  <div className="text-sm text-(--cabms-text-secondary) leading-relaxed">
                    Site: {job.siteAddress} • Contact: {job.siteContact}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {job.isDirectToInvoice ? (
                      <span className="text-xs cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) px-2.5 py-1 rounded font-mono">
                        Direct-to-Invoice (No Forms)
                      </span>
                    ) : (
                      job.formsRequired.map(f => (
                        <span key={f} className="text-xs bg-amber-950/60 text-amber-300 border border-amber-800/60 px-2 py-1 rounded font-mono">
                          Req: {f}
                        </span>
                      ))
                    )}
                    <span className="text-xs text-(--cabms-text-secondary)">
                      Tech: {job.assignedTechName || 'Unassigned'}
                    </span>
                  </div>
                </div>

                <div className="text-right sm:self-center shrink-0 space-y-1">
                  <div className="text-sm font-semibold text-(--cabms-text-primary)">
                    {job.scheduledDate} {job.scheduledTime}
                  </div>
                  <span className="text-xs font-semibold text-sky-400 hover:underline inline-block">
                    {session ? 'Simulated sample' : 'Open Job Details →'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </OperationalJobsPanel>

          {/* Consolidated Cross-Company Outstanding Jobs (Admin/Office/Super Admin only) */}
          {!isTechnician && (
          <div className="cabms-card p-6" data-testid="consolidated-jobs-panel">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="text-base font-bold text-(--cabms-text-primary) uppercase tracking-wider">
                  Cross-Company Outstanding Sample Jobs (Simulation)
                </h2>
                <p className="text-sm text-(--cabms-text-secondary) mt-1">
                  {Object.keys(brands).length >= 3
                    ? 'Consolidated queue across Solarcell, Smart Home, and CCTV'
                    : Object.keys(brands).length > 1
                      ? `Consolidated queue across ${Object.values(brands).map(b => b.name).join(' and ')}`
                      : `Consolidated queue for ${activeBrand.name}`}
                </p>
              </div>
              <span className="text-xs px-2.5 py-1 rounded-full font-mono font-semibold bg-sky-950/60 text-sky-300 border border-sky-800/60">
                {outstandingJobs.length} Outstanding
              </span>
            </div>

            <div className="space-y-3">
              {outstandingJobs.length === 0 ? (
                <div className="p-4 text-center text-sm text-(--cabms-text-secondary)">
                  No outstanding jobs at this time.
                </div>
              ) : (
                outstandingJobs.map(job => {
                  const jobBrand = brands[job.brandId];
                  if (!jobBrand) return null;
                  return (
                    <div
                      key={job.id}
                      data-testid={`consolidated-job-${job.id}`}
                      role={session ? undefined : 'button'}
                      tabIndex={session ? undefined : 0}
                      onClick={() => {
                        if (session) return;
                        if (job.brandId !== activeBrandId) {
                          setActiveBrandId(job.brandId);
                        }
                        setSelectedJobId(job.id);
                        setActiveTab('jobs');
                      }}
                      onKeyDown={e => {
                        if (session) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (job.brandId !== activeBrandId) {
                            setActiveBrandId(job.brandId);
                          }
                          setSelectedJobId(job.id);
                          setActiveTab('jobs');
                        }
                      }}
                      className="cabms-card-subtle hover:bg-(--cabms-surface) transition p-3.5 rounded-lg cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-3 border border-(--cabms-border-base) focus:outline-none focus-visible:ring-2 focus-visible:ring-(--cabms-border-focus)"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-sky-400">{job.id}</span>
                          <span
                            className="text-[11px] font-semibold px-2 py-0.5 rounded font-mono uppercase"
                            style={{ backgroundColor: `${jobBrand.primaryColor}22`, color: jobBrand.accentColor || jobBrand.primaryColor }}
                          >
                            {jobBrand.name}
                          </span>
                          <span className="min-w-0 break-words text-(--cabms-text-primary) font-bold text-sm">{job.title}</span>
                          {getStatusBadge(job.status)}
                        </div>
                        <div className="break-words text-xs text-(--cabms-text-secondary)">
                          {job.siteAddress} • Contact: {job.siteContact} • Tech: {job.assignedTechName || 'Unassigned'}
                        </div>
                      </div>

                      <div className="text-right sm:self-center shrink-0 space-y-0.5">
                        <div className="text-xs font-semibold text-(--cabms-text-primary)">
                          {job.scheduledDate} {job.scheduledTime}
                        </div>
                        <span className="text-xs font-semibold text-sky-400 hover:underline inline-block">
                          {session ? 'Simulated sample' : 'Switch & View →'}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
          )}
      </div>
    </div>
  );
};
