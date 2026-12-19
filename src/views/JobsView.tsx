import { demoJourneyRequest, DemoJourneyError } from '../services/demoJourneyClient.ts';
/**
 * Area D & G: Operational Jobs & Completion Action
 * Structured work orders, site details, MYOB invoice panel,
 * technician assignment & job-type selector (G00-013),
 * separate appointment vs whole-job cancellation & reopen action (G00-014),
 * direct-to-invoice immediate completion (G00-015),
 * and activity history audit trail (G00-018).
 */

import React, { useState, useEffect, useRef } from 'react';
import { useCabms } from '../context/CabmsContext.tsx';
import { useG01Session } from '../context/G01Session.tsx';
import { TemplateModal } from './TemplatesSettingsView.tsx';
import { demoDataMessage, useWorkspaceDemoData } from '../hooks/useWorkspaceDemoData.ts';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowRight,
  faArrowUpRightFromSquare,
  faBriefcase,
  faCircleCheck,
  faCircleXmark,
  faClock,
  faClockRotateLeft,
  faDollarSign,
  faFileCircleCheck,
  faFileLines,
  faLocationDot,
  faMagnifyingGlass,
  faPaperPlane,
  faPhone,
  faPlus,
  faRotateLeft,
  faShieldHalved,
  faTriangleExclamation,
  faUser,
} from '@fortawesome/free-solid-svg-icons';
import { BrandId, Job, JobStatus, ActivityLogEntry } from '../types/cabms.ts';
import { CompletionValidationResult } from '../utils/cabmsLogic.ts';

export function JobSearch({searchQuery,setSearchQuery}:{searchQuery:string;setSearchQuery:(q:string)=>void}){return (
            <div className="relative">
              <FontAwesomeIcon icon={faMagnifyingGlass} className="w-4 h-4 text-(--cabms-text-secondary) absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                aria-label="Search jobs" placeholder="Search jobs..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                style={{ paddingInlineStart: '2.25rem' }}
                className="cabms-job-search w-full pl-9 pr-3 py-1.5 cabms-card-subtle text-xs text-(--cabms-text-primary) placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>
);}

export function WorkOrdersHeader({onCreate,onStartManualWorkflow,operational=false,embedded=false}:{onCreate?:()=>void;onStartManualWorkflow?:()=>void;operational?:boolean;embedded?:boolean}){return (
      <div className="cabms-card p-5 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-2">
            <FontAwesomeIcon icon={faBriefcase} className="w-5 h-5 cabms-brand-icon" />
            {embedded ? <h3 className="text-base font-bold text-(--cabms-text-primary)">Work Order</h3> : <h1 className="text-xl font-bold text-(--cabms-text-primary) tracking-tight">Operational Work Orders &amp; Compliance Journey</h1>}
          </div>
          <p className="text-xs text-(--cabms-text-secondary) mt-1">
            {embedded?'Create a work order for the selected customer and business.':operational?'Dispatch, technician execution, form validation and authorized job completion.':'Dispatch, technician execution, structured form validation, and direct-to-invoice completion.'}
          </p>
        </div>

        {(onCreate || onStartManualWorkflow) && <div className="flex flex-wrap gap-2">
        {onStartManualWorkflow && (
          <button type="button" onClick={onStartManualWorkflow} className="flex items-center space-x-1.5 px-4 py-2 cabms-btn-primary text-xs font-bold rounded-lg transition shadow-sm cursor-pointer self-start sm:self-auto">
            <FontAwesomeIcon icon={faPlus} className="w-4 h-4" />
            <span>Complete Workflow</span>
          </button>
        )}
        {onCreate && (
          <button
            onClick={onCreate}
            className="flex items-center space-x-1.5 px-4 py-2 cabms-btn-primary text-xs font-bold rounded-lg transition shadow-sm cursor-pointer self-start sm:self-auto"
          >
            <FontAwesomeIcon icon={faPlus} className="w-4 h-4" />
            <span>Create New Job</span>
          </button>
        )}
        </div>}
      </div>

  );}

const SimulatedJobsView: React.FC<{ onStartManualWorkflow?: (context: { workspaceId: string }) => void }> = ({ onStartManualWorkflow }) => {
  // Hooks called unconditionally at top (G00-008)
  const {
    jobs,
    selectedJobId,
    setSelectedJobId,
    activeBrandId,
    setActiveBrandId,
    brands,
    persona,
    customers,
    jobTypes,
    technicians,
    createJob,
    updateJobStatus,
    attemptCompleteJob,
    cancelJobAppointment,
    cancelWholeJob,
    reopenCancelledJob,
    prepareInvoiceForJob,
    setActiveTab,
    triggerReviewRequest,
    reconcileReviewRequest,
    demoClock,
  } = useCabms();

  const [businessFilter, setBusinessFilter] = useState<'all' | BrandId>(activeBrandId);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  useEffect(() => {
    setBusinessFilter(activeBrandId);
  }, [activeBrandId]);

  // Resolve selection only inside the filtered business/persona boundary. A stale id
  // after a brand or persona switch must never select an out-of-scope record.
  const authorizedJobs = jobs.filter(j =>
    (businessFilter === 'all' || j.brandId === businessFilter) &&
    (persona !== 'technician' || j.assignedTechId === 'TECH-001')
  );

  const [statusFilter, setStatusFilter] = useState<string>(() => {
    const initialJob = authorizedJobs.find(j => j.id === selectedJobId);
    return initialJob && (initialJob.status === 'COMPLETED' || initialJob.status === 'CANCELLED') ? 'all' : 'open';
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [validationModalResult, setValidationModalResult] = useState<CompletionValidationResult | null>(null);
  const [isNewJobModalOpen, setIsNewJobModalOpen] = useState(false);
  const [activeJobDetailTab, setActiveJobDetailTab] = useState<'details' | 'history'>('details');

  const lastSelectedJobIdRef = useRef<string | null>(selectedJobId);
  const previousSelectionRef = useRef({
    id: selectedJobId,
    status: authorizedJobs.find(j => j.id === selectedJobId)?.status,
    brandId: activeBrandId,
    persona,
    statusFilter,
    searchQuery,
  });

  // New Job Form State
  const [newTitle, setNewTitle] = useState('');
  const [newCustId, setNewCustId] = useState(customers[0]?.id || '');
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false);
  const brandCustomers = customers.filter(customer => customer.brandAffiliations.includes(activeBrandId));
  const selectedCustomerId = brandCustomers.some(customer => customer.id === newCustId)
    ? newCustId
    : '';
  const selectedCustomer = brandCustomers.find(customer => customer.id === selectedCustomerId);
  const filteredBrandCustomers = brandCustomers.filter(customer => {
    const query = customerSearch.trim().toLocaleLowerCase();
    return !query || [customer.name, customer.id, customer.email, customer.phone]
      .some(value => value?.toLocaleLowerCase().includes(query));
  });
  const [selectedJobTypeId, setSelectedJobTypeId] = useState<string>(jobTypes[0]?.id || '');
  const brandJobTypes = jobTypes.filter(jobType => jobType.brandId === activeBrandId);
  const selectedJobType = brandJobTypes.find(jobType => jobType.id === selectedJobTypeId) || brandJobTypes[0];

  useEffect(() => {
    const firstCustomer = brandCustomers[0];
    setNewCustId(firstCustomer?.id || '');
    setCustomerSearch(firstCustomer?.name || '');
    setCustomerPickerOpen(false);
  }, [activeBrandId]);

  useEffect(() => {
    if (selectedJobType) {
      setNewIsDirectToInvoice(selectedJobType.isDirectToInvoice);
      setNewForms(selectedJobType.isDirectToInvoice ? [] : selectedJobType.formsRequired);
      if (!newTitle) {
        setNewTitle(selectedJobType.name);
      }
    }
  }, [activeBrandId, selectedJobType]);
  const [newSiteAddress, setNewSiteAddress] = useState('[Fictional] 50 Cavill Avenue, Surfers Paradise QLD 4217');
  const [newSiteContact, setNewSiteContact] = useState('John Citizen');
  const [newSitePhone, setNewSitePhone] = useState('0400 000 001');
  const [newDescription, setNewDescription] = useState('');
  const [newAssignedTechId, setNewAssignedTechId] = useState<string | null>('TECH-001');
  const [newIsDirectToInvoice, setNewIsDirectToInvoice] = useState(false);
  const [newForms, setNewForms] = useState<('JSA' | 'ELECTRICAL' | 'SMOKE_ALARM' | 'TCA1' | 'TCA2')[]>(['JSA']);

  // Filter jobs by active brand & status
  const filteredJobs = authorizedJobs.filter(j => {
    const matchesStatus = statusFilter === 'all' ? true : statusFilter === 'open' ? (j.status !== 'COMPLETED' && j.status !== 'CANCELLED') : j.status === statusFilter;
    const matchesSearch =
      j.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
      j.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      j.siteContact.toLowerCase().includes(searchQuery.toLowerCase()) ||
      j.siteAddress.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesStatus && matchesSearch;
  });

  const selectedJob = (selectedJobId ? filteredJobs.find(j => j.id === selectedJobId) : undefined) || filteredJobs[0];

  useEffect(() => {
    const target = authorizedJobs.find(j => j.id === selectedJobId);
    const previous = previousSelectionRef.current;
    previousSelectionRef.current = {
      id: selectedJobId, status: target?.status, brandId: activeBrandId, persona, statusFilter, searchQuery,
    };
    if (
      target && previous.id === selectedJobId && previous.brandId === activeBrandId && previous.persona === persona &&
      previous.status && previous.status !== 'COMPLETED' && previous.status !== 'CANCELLED' &&
      (target.status === 'COMPLETED' || target.status === 'CANCELLED') &&
      statusFilter === 'open' && previous.statusFilter === statusFilter && previous.searchQuery === searchQuery &&
      [target.id, target.title, target.siteContact, target.siteAddress].some(value => value.toLowerCase().includes(searchQuery.toLowerCase()))
    ) {
      setStatusFilter('all');
      return;
    }
    // If selectedJobId just changed to an authorized job that is outside the current filter or search,
    // widen statusFilter to 'all' and clear search query so the newly selected job remains visible and selected.
    if (selectedJobId && selectedJobId !== lastSelectedJobIdRef.current) {
      lastSelectedJobIdRef.current = selectedJobId;
      const target = authorizedJobs.find(j => j.id === selectedJobId);
      if (target) {
        const matchesFilter =
          statusFilter === 'all'
            ? true
            : statusFilter === 'open'
            ? target.status !== 'COMPLETED' && target.status !== 'CANCELLED'
            : target.status === statusFilter;
        const matchesSearch =
          !searchQuery ||
          target.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
          target.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          target.siteContact.toLowerCase().includes(searchQuery.toLowerCase()) ||
          target.siteAddress.toLowerCase().includes(searchQuery.toLowerCase());
        if (!matchesFilter || !matchesSearch) {
          if (!matchesFilter) setStatusFilter('all');
          if (!matchesSearch) setSearchQuery('');
          return;
        }
      }
    }
    lastSelectedJobIdRef.current = selectedJobId;

    // Synchronize context state with fallback job if current selection is not in filtered list
    if (selectedJob && selectedJob.id !== selectedJobId) {
      setSelectedJobId(selectedJob.id);
    }
  }, [selectedJob?.id, selectedJobId, statusFilter, searchQuery, authorizedJobs, setSelectedJobId]);

  const handleCompleteAttempt = () => {
    if (!selectedJob) return;
    const result = attemptCompleteJob(selectedJob.id);
    setValidationModalResult(result);
  };

  const handleJobTypeChange = (typeId: string) => {
    setSelectedJobTypeId(typeId);
    const jt = brandJobTypes.find(t => t.id === typeId);
    if (jt) {
      setNewIsDirectToInvoice(jt.isDirectToInvoice);
      setNewForms(jt.isDirectToInvoice ? [] : jt.formsRequired);
      if (!newTitle) {
        setNewTitle(jt.name);
      }
    }
  };

  const handleCreateJob = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle) return;

    const matchedCust = brandCustomers.find(c => c.id === selectedCustomerId);
    const tech = technicians.find(t => t.id === newAssignedTechId);
    const selectedJt = selectedJobType;
    if (!selectedJt || !matchedCust) return;

    const created = createJob({
      brandId: activeBrandId,
      customerId: matchedCust.id,
      title: newTitle,
      jobType: selectedJt.id,
      jobTypeVersion: selectedJt.version,
      description: newDescription || `${newTitle} for ${matchedCust.name}`,
      assignedTechId: newAssignedTechId,
      assignedTechName: tech ? tech.name : null,
      siteAddress: newSiteAddress,
      siteContact: newSiteContact,
      sitePhone: newSitePhone,
      isDirectToInvoice: selectedJt.isDirectToInvoice,
      formsRequired: selectedJt.isDirectToInvoice
        ? []
        : Array.from(new Set([...(selectedJt.formsRequired || []), ...newForms])),
      unresolvedWarnings: [],
    });

    setIsNewJobModalOpen(false);
    setSelectedJobId(created.id);
  };

  const getStatusBadge = (status: JobStatus) => {
    switch (status) {
      case 'NEW':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-info">NEW / POOL</span>;
      case 'SCHEDULED':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-info">SCHEDULED</span>;
      case 'IN_PROGRESS':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-warning">IN PROGRESS</span>;
      case 'NEEDS_REVISIT':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-danger">NEEDS REVISIT</span>;
      case 'COMPLETED':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-completed">COMPLETED</span>;
      case 'CANCELLED':
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-badge-danger">CANCELLED</span>;
      default:
        return <span className="px-2.5 py-1 rounded text-xs font-bold cabms-surface-subtle text-(--cabms-text-secondary) border cabms-border">{status}</span>;
    }
  };

  if (authorizedJobs.length === 0) {
    return (
      <div role="status" className="cabms-card p-6 text-sm text-(--cabms-text-secondary)">
        No work orders are available for this business and your current access.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <WorkOrdersHeader onCreate={persona !== 'technician' ? ()=>setIsNewJobModalOpen(true) : undefined}
        onStartManualWorkflow={persona !== 'technician' && onStartManualWorkflow ? () => onStartManualWorkflow({ workspaceId: activeBrandId }) : undefined}/>
      {/* Main Two-Pane Layout: Job List & Job Detail */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Pane: Job Directory / List (5 cols) */}
        <div className={`${mobileDetailOpen && selectedJob ? 'hidden lg:block ' : ''}lg:col-span-5 space-y-3`}>
          {/* Search, Business Switcher/Filter, and Status Filter */}
          <div className="cabms-card p-3 space-y-2">
            <JobSearch searchQuery={searchQuery} setSearchQuery={setSearchQuery}/>
            <div className="flex flex-col gap-2 text-xs text-(--cabms-text-secondary) sm:flex-row sm:items-center sm:justify-between">
              <label htmlFor="jobs-active-business">Active business:</label>
              <select
                id="jobs-active-business"
                aria-label="Active business"
                title="Switch active business (updates header, theme, and new-job destination)"
                value={activeBrandId}
                onChange={e => setActiveBrandId(e.target.value as BrandId)}
                className="cabms-input w-full max-w-full rounded px-2 py-1 text-(--cabms-text-primary) text-xs font-medium cursor-pointer sm:w-auto"
              >
                {Object.values(brands).map(b => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-2 text-xs text-(--cabms-text-secondary) sm:flex-row sm:items-center sm:justify-between">
              <label htmlFor="jobs-filter-business">Filter jobs by business:</label>
              <select
                id="jobs-filter-business"
                aria-label="Filter jobs by business"
                title="Filter displayed jobs by business"
                value={businessFilter}
                onChange={e => setBusinessFilter(e.target.value as 'all' | BrandId)}
                className="cabms-input w-full max-w-full rounded px-2 py-1 text-(--cabms-text-primary) text-xs font-medium cursor-pointer sm:w-auto"
              >
                <option value="all">All authorized businesses</option>
                {Object.values(brands).map(b => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-2 text-xs text-(--cabms-text-secondary) sm:flex-row sm:items-center sm:justify-between">
              <label htmlFor="jobs-status-filter">Status:</label>
              <select
                id="jobs-status-filter"
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value)}
                className="cabms-card-subtle w-full max-w-full rounded px-2 py-1 text-(--cabms-text-primary) text-xs font-medium cursor-pointer sm:w-auto"
              >
                <option value="open">Open (Active &amp; Scheduled)</option>
                <option value="all">All Statuses</option>
                <option value="NEW">New (Unassigned Pool)</option>
                <option value="SCHEDULED">Scheduled</option>
                <option value="IN_PROGRESS">In Progress</option>
                <option value="NEEDS_REVISIT">Needs Revisit</option>
                <option value="COMPLETED">Completed</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
            </div>
          </div>

          {/* Job List Items */}
          <div className="space-y-2 max-h-175 overflow-y-auto pr-1">
            {filteredJobs.map(job => {
              const isSelected = selectedJob?.id === job.id;
              return (
                <button
                  type="button"
                  key={job.id}
                  onClick={() => { setSelectedJobId(job.id); setMobileDetailOpen(true); }}
                  aria-pressed={isSelected}
                  className={`cabms-card w-full p-4 text-left transition cursor-pointer ${
                    isSelected
                      ? 'border-amber-500 shadow-md ring-1 ring-amber-500/50'
                      : 'hover:border-(--cabms-border-focus)'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="font-mono text-sm font-bold text-amber-400">{job.id}</span>
                        {getStatusBadge(job.status)}
                      </div>
                      <h3 className="font-bold text-(--cabms-text-primary) text-sm md:text-base mt-1.5">{job.title}</h3>
                    </div>
                  </div>

                  <div className="text-xs md:text-sm text-(--cabms-text-secondary) mt-2 space-y-1.5 leading-relaxed">
                    <div>Site: {job.siteAddress}</div>
                    <div className="flex items-center justify-between text-(--cabms-text-secondary)">
                      <span>Tech: {job.assignedTechName || 'Unassigned (Pool)'}</span>
                      <span className="font-mono text-(--cabms-text-secondary)">
                        {job.scheduledDate ? `${job.scheduledDate} ${job.scheduledTime || ''}` : 'Unscheduled'}
                      </span>
                    </div>
                  </div>

                  <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center gap-2">
                    {job.appointmentStatus && job.appointmentStatus !== 'SCHEDULED' && (
                      <span className="text-xs cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) px-2 py-0.5 rounded font-mono">
                        {job.appointmentStatus}
                      </span>
                    )}
                    {job.isDirectToInvoice ? (
                      <span className="text-xs cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) px-2 py-0.5 rounded">
                        Direct-to-Invoice (No Forms)
                      </span>
                    ) : (
                      job.formsRequired.map(f => (
                        <span key={f} className="text-xs bg-amber-950/80 text-amber-300 px-2 py-0.5 rounded border border-amber-800">
                          {f}
                        </span>
                      ))
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Pane: Selected Job Detail (7 cols) */}
        {selectedJob ? (
          <div className={`${!mobileDetailOpen ? 'hidden lg:block ' : ''}lg:col-span-7 cabms-card p-6 space-y-6`}>
            <button
              type="button"
              onClick={() => setMobileDetailOpen(false)}
              className="lg:hidden cabms-surface-subtle border cabms-border px-3 py-1.5 rounded text-xs font-medium"
            >
              ← Back to jobs
            </button>
            {/* Top Job Action Bar */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-slate-800 gap-3">
              <div>
                <div className="flex items-center space-x-2.5">
                  <span className="font-mono text-base font-bold text-amber-400">{selectedJob.id}</span>
                  {getStatusBadge(selectedJob.status)}
                  {selectedJob.appointmentStatus && (
                    <span className={`px-2.5 py-1 rounded text-xs font-bold border ${
                      selectedJob.appointmentStatus === 'SCHEDULED'
                        ? 'bg-sky-950 text-sky-400 border-sky-800'
                        : selectedJob.appointmentStatus === 'RESCHEDULED'
                        ? 'bg-amber-950 text-amber-400 border-amber-800'
                        : selectedJob.appointmentStatus === 'UNSCHEDULED'
                        ? 'cabms-surface-subtle border cabms-border text-(--cabms-text-secondary)'
                        : 'bg-red-950 text-red-400 border-red-800'
                    }`}>
                      {selectedJob.appointmentStatus}
                    </span>
                  )}
                </div>
                <h2 className="text-xl md:text-2xl font-bold text-(--cabms-text-primary) mt-1.5">{selectedJob.title}</h2>
              </div>

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center gap-2.5">
                {selectedJob.status === 'CANCELLED' ? (
                  <button
                    onClick={() => reopenCancelledJob(selectedJob.id)}
                    className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white text-sm font-bold rounded-lg transition shadow-sm cursor-pointer flex items-center space-x-1.5"
                  >
                    <FontAwesomeIcon icon={faRotateLeft} className="w-4 h-4" />
                    <span>Reopen Cancelled Job</span>
                  </button>
                ) : selectedJob.status !== 'COMPLETED' ? (
                  <>
                    <button
                      onClick={handleCompleteAttempt}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-slate-950 text-sm font-bold rounded-lg transition shadow-sm cursor-pointer flex items-center space-x-1.5"
                    >
                      <FontAwesomeIcon icon={faCircleCheck} className="w-4 h-4" />
                      <span>Complete Work Order</span>
                    </button>

                    {persona !== 'technician' && (
                      <>
                        <button
                          onClick={() => cancelJobAppointment(selectedJob.id, 'Rescheduling requested')}
                          className="px-3.5 py-2 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) text-sm font-medium rounded-lg transition cursor-pointer"
                          title="Cancels appointment visit while keeping work order active"
                        >
                          Cancel Visit
                        </button>
                        <button
                          onClick={() => cancelWholeJob(selectedJob.id, 'Order cancelled by customer')}
                          className="px-3.5 py-2 bg-red-950/60 hover:bg-red-900 text-red-300 border border-red-800 text-sm font-medium rounded-lg transition cursor-pointer"
                          title="Cancels entire work order"
                        >
                          Cancel Job
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  <div className="flex items-center space-x-2 text-emerald-400 text-sm font-bold bg-emerald-950/80 border border-emerald-800 px-3.5 py-2 rounded-lg">
                    <FontAwesomeIcon icon={faCircleCheck} className="w-4 h-4" />
                    <span>Work Order Completed</span>
                  </div>
                )}
              </div>
            </div>

            {/* Tab Selector: Details vs Audit History (G00-018) */}
            <div className="flex space-x-2 border-b border-slate-800 pb-2">
              <button
                onClick={() => setActiveJobDetailTab('details')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition ${
                  activeJobDetailTab === 'details'
                    ? 'bg-amber-600 text-slate-950'
                    : 'cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) hover:text-(--cabms-text-primary)'
                }`}
              >
                Work Order Details
              </button>
              <button
                onClick={() => setActiveJobDetailTab('history')}
                className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition ${
                  activeJobDetailTab === 'history'
                    ? 'bg-amber-600 text-slate-950'
                    : 'cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) hover:text-(--cabms-text-primary)'
                }`}
              >
                <FontAwesomeIcon icon={faClockRotateLeft} className="w-3.5 h-3.5" />
                <span>Audit Trail ({selectedJob.activityHistory?.length || 0})</span>
              </button>
            </div>

            {activeJobDetailTab === 'history' ? (
              /* Activity & Audit History Trail (G00-018) */
              <div className="cabms-card-subtle p-4 space-y-3">
                <h3 className="text-xs font-bold text-(--cabms-text-secondary) uppercase tracking-wider flex items-center space-x-1.5">
                  <FontAwesomeIcon icon={faClockRotateLeft} className="w-3.5 h-3.5 text-sky-400" />
                  <span>Activity & Status Change History</span>
                </h3>
                <div className="space-y-2">
                  {selectedJob.activityHistory && selectedJob.activityHistory.length > 0 ? (
                    selectedJob.activityHistory.map((entry: ActivityLogEntry, idx: number) => (
                      <div
                        key={idx}
                        className="p-2.5 rounded cabms-card text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-bold text-(--cabms-text-primary)">{entry.action}</span>
                          <span className="font-mono text-slate-500">{entry.timestamp}</span>
                        </div>
                        {entry.notes && <p className="text-(--cabms-text-secondary) text-[11px]">{entry.notes}</p>}
                        <div className="text-[10px] text-slate-500">By: {entry.actor}</div>
                      </div>
                    ))
                  ) : (
                    <div className="text-slate-500 text-xs py-4 text-center">
                      No prior activity entries recorded.
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* Work Order Details Tab */
              <div className="space-y-6">
                {/* Site & Contact Information */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  <div className="cabms-card-subtle p-5 space-y-3">
                    <h3 className="font-bold text-(--cabms-text-secondary) uppercase tracking-wider text-xs">
                      Site Information (Physical Location)
                    </h3>
                    <div className="flex items-start space-x-2.5 text-(--cabms-text-primary) font-medium text-sm md:text-base leading-relaxed">
                      <FontAwesomeIcon icon={faLocationDot} className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                      <span>{selectedJob.siteAddress}</span>
                    </div>
                    <div className="pt-2">
                      <a
                        href="https://www.google.com/maps/dir/?api=1&destination=Sydney+Opera+House"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center space-x-1.5 text-sky-400 hover:text-sky-300 text-xs md:text-sm font-semibold"
                      >
                        <span>Navigate via Google Maps (Public Demo)</span>
                        <FontAwesomeIcon icon={faArrowUpRightFromSquare} className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  </div>

                  <div className="cabms-card-subtle p-5 space-y-3">
                    <h3 className="font-bold text-(--cabms-text-secondary) uppercase tracking-wider text-xs">
                      Site Contact Details
                    </h3>
                    <div className="space-y-1.5 text-(--cabms-text-primary)">
                      <div className="font-bold text-base">{selectedJob.siteContact}</div>
                      <div className="flex items-center space-x-2 text-(--cabms-text-secondary) text-sm">
                        <FontAwesomeIcon icon={faPhone} className="w-4 h-4 text-slate-500" />
                        <span>{selectedJob.sitePhone}</span>
                      </div>
                    </div>
                    <div className="text-(--cabms-text-secondary) text-xs md:text-sm pt-2 leading-relaxed">
                      Technician assigned: <strong className="text-(--cabms-text-primary)">{selectedJob.assignedTechName || 'Unassigned (Dispatch Pool)'}</strong>
                    </div>
                  </div>
                </div>

                {/* Scope Description */}
                <div className="cabms-card-subtle p-5 space-y-2">
                  <span className="font-bold text-(--cabms-text-secondary) uppercase tracking-wider text-xs block">
                    Job Scope / Work Instructions
                  </span>
                  <p className="text-(--cabms-text-primary) text-sm leading-relaxed">{selectedJob.description}</p>
                </div>

                {/* Required Forms Badge Panel */}
                <div className="cabms-card-subtle p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-(--cabms-text-secondary) uppercase tracking-wider text-xs">
                      Compliance Requirements
                    </span>
                    <button
                      onClick={() => setActiveTab('compliance')}
                      className="text-amber-400 hover:text-amber-300 text-sm font-semibold flex items-center space-x-1 cursor-pointer"
                    >
                      <span>Open Forms Tab</span>
                      <FontAwesomeIcon icon={faArrowRight} className="w-4 h-4" />
                    </button>
                  </div>

                  {selectedJob.isDirectToInvoice ? (
                    <div className="text-(--cabms-text-secondary) text-sm cabms-card-subtle p-3 leading-relaxed">
                      ✓ <strong>Direct-to-Invoice Service:</strong> This work order does not require statutory compliance certificates. Complete anytime to bill customer.
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-2.5 pt-1">
                      {selectedJob.formsRequired.map(f => (
                        <div
                          key={f}
                          className="flex items-center space-x-2 px-3 py-1.5 rounded-lg cabms-card text-sm text-(--cabms-text-primary)"
                        >
                          <FontAwesomeIcon icon={faFileCircleCheck} className="w-4 h-4 text-amber-400" />
                          <span>{f} Form</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* MYOB Invoice Panel */}
                <div className="cabms-card-subtle p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-(--cabms-text-primary) uppercase tracking-wider flex items-center space-x-2">
                      <FontAwesomeIcon icon={faDollarSign} className="w-4 h-4 text-emerald-400" />
                      <span>Synthetic MYOB Invoice Preview</span>
                    </h3>
                    {selectedJob.invoice ? (
                      <span className="text-sm md:text-base font-bold text-emerald-400 font-mono">
                        ${selectedJob.invoice.amount.toFixed(2)} AUD
                      </span>
                    ) : (
                      <button
                        onClick={() => prepareInvoiceForJob(selectedJob.id, 1450)}
                        className="px-3.5 py-1.5 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-xs font-bold cursor-pointer"
                      >
                        Prepare synthetic invoice ($1,450.00)
                      </button>
                    )}
                  </div>

                  {selectedJob.invoice ? (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="cabms-card-subtle p-3 space-y-1">
                        <span className="text-xs text-(--cabms-text-secondary) block font-medium">Synthetic invoice reference:</span>
                        <span className="font-mono text-sky-400 font-bold text-sm">{selectedJob.invoice.externalMyobRef}</span>
                      </div>
                      <div className="cabms-card-subtle p-3 space-y-1">
                        <span className="text-xs text-(--cabms-text-secondary) block font-medium">Status:</span>
                        <span className="font-semibold text-(--cabms-text-primary) text-sm">{selectedJob.invoice.status}</span>
                      </div>
                      <div className="cabms-card-subtle p-3 space-y-1">
                        <span className="text-xs text-(--cabms-text-secondary) block font-medium">Issued:</span>
                        <span className="text-(--cabms-text-primary) text-sm font-mono">{selectedJob.invoice.issuedDate}</span>
                      </div>
                      <div className="cabms-card-subtle p-3 space-y-1">
                        <span className="text-xs text-(--cabms-text-secondary) block font-medium">Due:</span>
                        <span className="text-(--cabms-text-primary) text-sm font-mono">{selectedJob.invoice.dueDate}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-(--cabms-text-secondary) text-sm leading-relaxed">
                      No synthetic invoice is prepared yet. This preview does not write an invoice to MYOB.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="lg:col-span-7 cabms-card p-8 text-center text-sm text-(--cabms-text-secondary) flex items-center justify-center min-h-75">
            No work order matches the selected filter.
          </div>
        )}
      </div>

      {/* Structured Completion Validation Dialog (Area G) */}
      {validationModalResult && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="cabms-card max-w-lg w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center space-x-3">
              {validationModalResult.canComplete ? (
                <div className="w-10 h-10 bg-emerald-950 text-emerald-400 rounded-full flex items-center justify-center border border-emerald-800">
                  <FontAwesomeIcon icon={faCircleCheck} className="w-6 h-6" />
                </div>
              ) : (
                <div className="w-10 h-10 bg-red-950 text-red-400 rounded-full flex items-center justify-center border border-red-800">
                  <FontAwesomeIcon icon={faShieldHalved} className="w-6 h-6" />
                </div>
              )}

              <div>
                <h3 className="text-base font-bold text-(--cabms-text-primary)">
                  {validationModalResult.canComplete
                    ? 'Job Completion Approved & Recorded in Preview'
                    : 'Job Completion Blocked — Requirements Missing'}
                </h3>
                <p className="text-xs text-(--cabms-text-secondary)">
                  {validationModalResult.canComplete
                    ? 'All compliance rules satisfied. Status updated to COMPLETED.'
                    : 'Status remains unchanged until all required forms are executed and signed.'}
                </p>
              </div>
            </div>

            {/* Missing Requirements List */}
            {!validationModalResult.canComplete && (
              <div className="bg-red-950/40 border border-red-800/60 rounded-lg p-3 space-y-2 text-xs">
                <span className="font-bold text-red-300 block">Missing Sign-Offs or Documents:</span>
                <ul className="space-y-1 text-red-200">
                  {validationModalResult.missingRequirements.map((req, idx) => (
                    <li key={idx} className="flex items-start space-x-2">
                      <span className="text-red-400 font-bold">•</span>
                      <span>{req}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Warnings List */}
            {validationModalResult.warnings.length > 0 && (
              <div className="bg-amber-950/40 border border-amber-800/60 rounded-lg p-3 space-y-1 text-xs">
                <span className="font-bold text-amber-300 block">Compliance Notices & Disclosures:</span>
                {validationModalResult.warnings.map((warn, idx) => (
                  <p key={idx} className="text-amber-200 text-[11px] leading-relaxed">{warn}</p>
                ))}
              </div>
            )}

            <div className="flex items-center justify-end space-x-2 pt-2 border-t border-slate-800">
              {!validationModalResult.canComplete && (
                <button
                  onClick={() => {
                    setValidationModalResult(null);
                    setActiveTab('compliance');
                  }}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-slate-950 text-xs font-bold rounded-lg transition cursor-pointer"
                >
                  Go to Compliance Forms →
                </button>
              )}
              <button
                onClick={() => setValidationModalResult(null)}
                className="px-4 py-2 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) text-xs font-semibold rounded-lg transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Job Modal with Job Type & Tech Selection (G00-013) */}
      {isNewJobModalOpen && (
        <TemplateModal onClose={() => setIsNewJobModalOpen(false)} titleId="demo-create-work-order-title" maxWidthClass="max-w-lg">
            <div className="flex items-center justify-between border-b cabms-border pb-3">
              <div>
                <h3 id="demo-create-work-order-title" className="text-base font-bold text-(--cabms-text-primary)">Create New Work Order</h3>
                <p className="text-xs text-(--cabms-text-secondary)">Destination business: <strong>{brands[activeBrandId]?.name}</strong></p>
              </div>
              <button
                type="button"
                aria-label="Close dialog"
                onClick={() => setIsNewJobModalOpen(false)}
                className="text-(--cabms-text-secondary) hover:text-(--cabms-text-primary) text-lg font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateJob} className="space-y-3 text-xs">
              <div>
                <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Standard Job Type (Template)</label>
                <select
                  value={selectedJobType?.id || ''}
                  onChange={e => handleJobTypeChange(e.target.value)}
                  className="w-full p-2 cabms-input rounded text-(--cabms-text-primary) cursor-pointer"
                >
                  {brandJobTypes.map(jt => (
                    <option key={jt.id} value={jt.id}>
                      {jt.name} ({jt.isDirectToInvoice ? 'Direct to Invoice' : jt.formsRequired.join('+')})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Job Title *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. 5kW Solar Array Inverter Replacement"
                  value={newTitle}
                  onChange={e => setNewTitle(e.target.value)}
                  className="w-full p-2 cabms-input rounded text-(--cabms-text-primary) focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="job-billing-customer-search" className="block text-(--cabms-text-secondary) font-semibold mb-1">Billing customer</label>
                  <div className="relative">
                    <input
                      id="job-billing-customer-search"
                      type="search"
                      role="combobox"
                      aria-autocomplete="list"
                      aria-controls="job-billing-customer-options"
                      aria-expanded={customerPickerOpen}
                      autoComplete="off"
                      value={customerSearch}
                      onFocus={() => setCustomerPickerOpen(true)}
                      onChange={event => {
                        const query = event.target.value;
                        setCustomerSearch(query);
                        const exactMatch = brandCustomers.find(customer => customer.name.toLocaleLowerCase() === query.trim().toLocaleLowerCase());
                        setNewCustId(exactMatch?.id || '');
                        setCustomerPickerOpen(true);
                      }}
                      placeholder="Search this business's customers"
                      className="w-full min-h-11 p-2 cabms-input rounded text-(--cabms-text-primary)"
                    />
                    {customerPickerOpen && brandCustomers.length > 0 && (
                      <ul id="job-billing-customer-options" role="listbox" aria-label="Billing customer results" className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded border cabms-border cabms-surface shadow-xl">
                        {filteredBrandCustomers.length ? filteredBrandCustomers.map(customer => (
                          <li key={customer.id} role="presentation">
                            <button
                              type="button"
                              role="option"
                              aria-selected={customer.id === selectedCustomerId}
                              onMouseDown={event => event.preventDefault()}
                              onClick={() => {
                                setNewCustId(customer.id);
                                setCustomerSearch(customer.name);
                                setCustomerPickerOpen(false);
                              }}
                              className="w-full min-h-11 px-3 py-2 text-left text-(--cabms-text-primary) hover:bg-(--cabms-surface-raised) focus:bg-(--cabms-surface-raised)"
                            >
                              <span className="block font-medium">{customer.name}</span>
                              <span className="block text-sm text-(--cabms-text-secondary)">{customer.email || customer.id}</span>
                            </button>
                          </li>
                        )) : <li role="option" aria-disabled="true" className="px-3 py-3 text-sm text-(--cabms-text-secondary)">No matching customers in this business.</li>}
                      </ul>
                    )}
                  </div>
                  {selectedCustomer && <p className="mt-1 text-sm text-(--cabms-text-secondary)">Selected: {selectedCustomer.name}</p>}
                  {brandCustomers.length === 0 && (
                    <p role="status" className="mt-1 text-amber-300">No customers are available for this business. Add a customer before creating a work order.</p>
                  )}
                </div>

                <div>
                  <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Assigned Technician</label>
                  <select
                    value={newAssignedTechId || ''}
                    onChange={e => setNewAssignedTechId(e.target.value ? e.target.value : null)}
                    className="w-full p-2 cabms-input rounded text-(--cabms-text-primary) cursor-pointer"
                  >
                    <option value="">Unassigned (Dispatch Pool)</option>
                    {technicians.map(t => (
                      <option key={t.id} value={t.id}>{t.name} ({t.role})</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Site Address (Physical Location)</label>
                <input
                  type="text"
                  required
                  value={newSiteAddress}
                  onChange={e => setNewSiteAddress(e.target.value)}
                  className="w-full p-2 cabms-input rounded text-(--cabms-text-primary)"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Site Contact</label>
                  <input
                    type="text"
                    value={newSiteContact}
                    onChange={e => setNewSiteContact(e.target.value)}
                    className="w-full p-2 cabms-input rounded text-(--cabms-text-primary)"
                  />
                </div>
                <div>
                  <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Site Phone</label>
                  <input
                    type="text"
                    value={newSitePhone}
                    onChange={e => setNewSitePhone(e.target.value)}
                    className="w-full p-2 cabms-input rounded text-(--cabms-text-primary)"
                  />
                </div>
              </div>

              <div className="cabms-card-subtle p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-(--cabms-text-primary) font-semibold">Job Type Compliance Policy</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    selectedJobType?.isDirectToInvoice
                      ? 'cabms-badge-info'
                      : 'cabms-badge-completed'
                  }`}>
                    {selectedJobType?.isDirectToInvoice ? 'Direct to Invoice' : 'Compliance Documents Required'}
                  </span>
                </div>

                {selectedJobType?.isDirectToInvoice ? (
                  <p className="text-(--cabms-text-secondary) text-[11px]">
                    Direct-to-invoice service: no compliance documentation required for operational completion.
                  </p>
                ) : (
                  <div className="space-y-2">
                    <span className="block text-(--cabms-text-secondary) font-semibold">
                      Compliance Forms Checklist (Job Type Mandatory + Optional):
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      {(('JSA,ELECTRICAL,SMOKE_ALARM,TCA1,TCA2').split(',') as ('JSA' | 'ELECTRICAL' | 'SMOKE_ALARM' | 'TCA1' | 'TCA2')[]).map(formType => {
                        const isMandatory = selectedJobType?.formsRequired.includes(formType);
                        const isChecked = isMandatory || newForms.includes(formType);
                        return (
                          <label
                            key={formType}
                            className={`flex items-center space-x-2 p-2 rounded border text-xs cursor-pointer ${
                              isMandatory
                                ? 'bg-slate-900/80 border-sky-800/60 text-sky-300'
                                : isChecked
                                ? 'bg-amber-950/40 border-amber-700/60 text-amber-200'
                                : 'bg-slate-950 border-slate-800 text-slate-400'
                            }`}
                          >
                            <input
                              type="checkbox"
                              data-testid={`form-checkbox-${formType}`}
                              checked={isChecked}
                              disabled={isMandatory}
                              onChange={e => {
                                if (isMandatory) return;
                                if (e.target.checked) {
                                  setNewForms(prev => [...prev, formType]);
                                } else {
                                  setNewForms(prev => prev.filter(f => f !== formType));
                                }
                              }}
                              className="rounded border-slate-700 text-amber-500 focus:ring-amber-500"
                            />
                            <div className="flex-1 min-w-0">
                              <span className="font-mono font-bold">{formType}</span>
                              {isMandatory && (
                                <span className="ml-1.5 text-[10px] uppercase font-bold text-sky-400 bg-sky-950/60 px-1.5 py-0.5 rounded border border-sky-800/40">
                                  Mandatory
                                </span>
                              )}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end space-x-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsNewJobModalOpen(false)}
                  className="px-4 py-2 cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) rounded font-semibold transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!selectedCustomerId}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-slate-950 rounded font-bold transition shadow-sm cursor-pointer"
                >
                  Create Work Order
                </button>
              </div>
            </form>
        </TemplateModal>
      )}
    </div>
  );
};

export const JobsView: React.FC<{ onStartManualWorkflow?: (context: { workspaceId: string }) => void }> = ({ onStartManualWorkflow }) => {
 const session = useG01Session();
 return (
   <div className="space-y-6">
     {session && <PersistentJobs key={JSON.stringify([session.workspaceId, session.profile?.user.id])} />}
     <SimulatedJobsView onStartManualWorkflow={onStartManualWorkflow} />
   </div>
 );
};
function PersistentJobs() {
 const state = useWorkspaceDemoData(false);
 const session = useG01Session()!;
 const [selected, setSelected] = React.useState<string | null>(null);
 const message = demoDataMessage(state);
 return <section className="cabms-card p-5 space-y-4"><h1>Jobs - saved demo data</h1><p>These jobs were created from saved synthetic enquiries. Scheduling, quotes and completion remain simulations.</p>
  {message && <p role={state.status === 'loading' ? 'status' : 'alert'}>{message}</p>}
  {state.status === 'ready' && (state.jobs.length === 0 ? <p>No saved jobs in this workspace.</p> : <ul>{state.jobs.map(job=><li key={job.id}>{job.title} - job {job.id} - enquiry {job.enquiry_id} <button type="button" className="rounded border px-3 py-1" onClick={()=>setSelected(previous => previous === job.id ? null : job.id)}>Open job</button></li>)}</ul>)}
  {state.status === 'ready' && selected && state.jobs.some(job => job.id === selected) && session.workspaceId && <SavedJobDetails key={JSON.stringify([session.workspaceId, selected])} workspace={session.workspaceId} id={selected} token={session.token} />}
 </section>;
}
function SavedJobDetails({workspace, id, token}: {workspace: string; id: string; token: () => Promise<string>}) {
 const [details, setDetails] = React.useState<{job: {title: string; enquiry_id: string}; steps: Array<{id: string; label: string; state: string; required: number}>} | null>(null);
 const [error, setError] = React.useState('');
 const [busy, setBusy] = React.useState(false);
 const [uncertain, setUncertain] = React.useState(false);
 React.useEffect(()=>{ let active = true; void token().then(t=>demoJourneyRequest<typeof details>(workspace,t,`jobs/${encodeURIComponent(id)}`)).then(data=>{if(active)setDetails(data);}).catch(()=>{if(active)setError('Could not load this job.');}); return ()=>{active=false;}; },[workspace,id]);
 const complete = async (step: string) => { setBusy(true); setError(''); try { const t=await token(); setDetails(await demoJourneyRequest(workspace,t,`jobs/${encodeURIComponent(id)}/steps/${encodeURIComponent(step)}`,'PATCH',{state:'done'})); } catch (error) { if (error instanceof DemoJourneyError && error.status === 409) { setDetails(null); setError(error.message + ' Reopen the job to see its current state.'); } else { setUncertain(true); setError('Update could not be confirmed. Reopen the job to check its saved state.'); } } finally { setBusy(false); } };
 return <div className="cabms-card-subtle rounded p-4"><h2>Job details</h2>{error && <p role="alert">{error}</p>}{!details && !error && <p role="status">Loading job details...</p>}{details && <><p>{details.job.title} - enquiry {details.job.enquiry_id}</p>{details.steps.map(step=><div key={step.id}>{step.label} - {step.state === 'done' ? 'Completed' : step.state === 'pending' ? 'Pending' : step.state === 'skipped' ? 'Skipped' : step.state === 'n/a' ? 'Not applicable' : 'Unknown state'} {step.required ? '(required)' : '(optional)'} {step.state === 'pending' && <button type="button" disabled={busy || uncertain} className="rounded border px-3 py-1" onClick={()=>void complete(step.id)}>Mark step complete</button>}</div>)}</>}</div>;
}
