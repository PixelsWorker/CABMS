/**
 * Persistent D1-Backed Website Enquiries & Triage View
 *
 * Connects to /api/v1/workspaces/:workspaceId/enquiries for:
 * - Persistent enquiry list with status filters & workspace isolation
 * - Manual / simulated enquiry intake with idempotency key & validation
 * - Customer matching/creation and atomic enquiry-to-job conversion
 * - Enquiry dismissal and acknowledgement email status display
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowRight,
  faCircleCheck,
  faClock,
  faEnvelope,
  faFileCircleCheck,
  faInbox,
  faLocationDot,
  faPhone,
  faPlus,
  faRotateRight,
  faTriangleExclamation,
} from '@fortawesome/free-solid-svg-icons';
import { useG01Session } from '../context/G01Session.tsx';
import { useCabms } from '../context/CabmsContext.tsx';
import { AccessDeniedView } from '../components/AccessDeniedView.tsx';
import { AccessibleConfirmDialog } from '../components/AccessibleConfirmDialog.tsx';
import { buildApiUrl } from '../services/g01Client.ts';
import { publishEnquiryCount, invalidateOtherTabs } from '../services/enquiryCount.ts';

export interface PersistentEnquiry {
  id: string;
  workspace_id: string;
  source_website: string;
  customer_name: string;
  email: string;
  phone: string;
  site_address: string | null;
  service_requested: string;
  notes: string | null;
  status: 'PENDING_REVIEW' | 'CONVERTED_TO_JOB' | 'DISMISSED' | 'SPAM_BLOCKED';
  intake_channel: 'PUBLIC_FORM' | 'STAFF_MANUAL' | 'SIMULATED';
  matched_customer_id: string | null;
  converted_job_id: string | null;
  converted_job_type_id: string | null;
  acknowledgement_status: 'PENDING' | 'SENT' | 'SANDBOX_SIMULATED' | 'FAILED' | 'SKIPPED' | 'UNCERTAIN';
  acknowledgement_operation_state?: PersistentEnquiry['acknowledgement_status'] | 'QUEUED' | 'CLAIMED' | null;
  acknowledgement_message_id: string | null;
  acknowledgement_error: string | null;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface EnquiriesListResponse {
  enquiries: PersistentEnquiry[];
  counts: {
    pending: number;
    converted: number;
    dismissed: number;
    archived: number;
    total: number;
  };
}

async function enquiryApiRequest<T>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown; idempotencyKey?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  const response = await fetch(buildApiUrl(path), {
    method: options.method ?? 'GET',
    signal: AbortSignal.timeout(10000),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const problem = (await response.json()) as { detail?: string; request_id?: string };
      if (typeof problem.detail === 'string') {
        detail = problem.request_id ? `${problem.detail} (Ref: ${problem.request_id})` : problem.detail;
      }
    } catch {
      // keep fallback detail
    }
    const err = new Error(detail) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }

  return response.json() as Promise<T>;
}

export type EnquiryManualWorkflowContext = {
  workspaceId: string;
  enquiryId: string;
  customerId?: string;
  jobId?: string;
  jobTypeId?: string;
  customerName?: string;
  email?: string;
  phone?: string;
  siteAddress?: string | null;
  serviceRequested?: string;
  notes?: string | null;
};

type EnquiriesViewProps = {
  onStartManualWorkflow?: (context: EnquiryManualWorkflowContext) => void;
  onLinkedRecord?: (target: { kind: 'customer'|'job'; workspace_id: string; record_id: string }) => void;
};

export const EnquiriesView: React.FC<EnquiriesViewProps> = ({ onStartManualWorkflow, onLinkedRecord }) => {
  const session = useG01Session();
  const { persona, setActiveTab } = useCabms();

  const [enquirySnapshot, setEnquirySnapshot] = useState<{
    scopeKey: string;
    archivedMode: 'exclude'|'include'|'only';
    enquiries: PersistentEnquiry[];
    counts: EnquiriesListResponse['counts'];
  }>({ scopeKey: '', archivedMode: 'exclude', enquiries: [], counts: { pending: 0, converted: 0, dismissed: 0, archived: 0, total: 0 } });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | PersistentEnquiry['status']>('ALL');
  const [processedPage, setProcessedPage] = useState(0);
  const [archivedMode, setArchivedMode] = useState<'exclude'|'include'|'only'>('exclude');
  const [lifecycleBusyId, setLifecycleBusyId] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<{kind:'archive'|'restore'|'dismiss';enquiryId:string}|null>(null);
  const [auditTarget, setAuditTarget] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<Array<{id:string;event_type:string;actor_user_id?:string;request_id:string;created_at:string;details:Record<string,unknown>|null}>>([]);
  const [auditNextCursor, setAuditNextCursor] = useState<string|null>(null);
  const [auditLoadingCursor, setAuditLoadingCursor] = useState<string|null>(null);
  const auditGeneration = useRef(0);
  const auditCursorRequest = useRef<string|null>(null);

  // Manual intake form state
  const [customerName, setCustomerName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [siteAddress, setSiteAddress] = useState('');
  const [serviceRequested, setServiceRequested] = useState('');
  const [notes, setNotes] = useState('');
  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<string>(() => `enq_${crypto.randomUUID()}`);

  // Conversion modal state
  const mutationInFlight = useRef<{scope: string} | null>(null);
  const [convertTarget, setConvertTarget] = useState<PersistentEnquiry | null>(null);
  const [convertTargetScopeKey, setConvertTargetScopeKey] = useState('');
  const [customerMode, setCustomerMode] = useState<'matched' | 'existing' | 'new'>('new');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [conversionSiteAddress, setConversionSiteAddress] = useState('');
  const [workspaceCustomers, setWorkspaceCustomers] = useState<Array<{ id: string; name: string; email: string }>>([]);
  const [conversionOutcomeUncertain, setConversionOutcomeUncertain] = useState(false);

  const generation = useRef(0);
  const creationReqGen = useRef(0);
  const [startWorkflowAfterConversion, setStartWorkflowAfterConversion] = useState(false);
  const workspaceId = session?.workspaceId ?? '';
  const userId = session?.profile?.user.id;
  const workspaceName = session?.profile?.memberships.find(m => m.workspace_id === workspaceId)?.name ?? workspaceId;
  const scopeRef = useRef({key: '', revision: 0, mounted: false});
  const currentMembership = session?.profile?.memberships.find(m => m.workspace_id === workspaceId);
  const scopeKey = JSON.stringify([workspaceId, userId, currentMembership?.role ?? null]);
  if (scopeRef.current.key !== scopeKey) {
    scopeRef.current.key = scopeKey;
    scopeRef.current.revision++;
  }
  useEffect(() => {
    scopeRef.current.mounted = true;
    return () => { scopeRef.current.mounted = false; scopeRef.current.revision++; };
  }, []);
  useEffect(() => { setProcessedPage(0); }, [searchQuery, statusFilter, scopeKey, enquirySnapshot.enquiries]);
  useEffect(() => { auditGeneration.current++; auditCursorRequest.current=null; setAuditLoadingCursor(null); setAuditTarget(null); setAuditEvents([]); setAuditNextCursor(null); setLifecycleBusyId(null); setPendingConfirmation(null); }, [scopeKey]);
  const captureScope = () => {
    const revision = scopeRef.current.revision;
    return () => scopeRef.current.mounted && scopeRef.current.revision === revision;
  };
  // Never render a previous identity's private rows during the render before
  // the next effect starts its workspace-scoped request.
  const scopeMatchesSnapshot = enquirySnapshot.scopeKey === scopeKey && enquirySnapshot.archivedMode === archivedMode;
  const enquiries = scopeMatchesSnapshot ? enquirySnapshot.enquiries : [];
  const counts = scopeMatchesSnapshot ? enquirySnapshot.counts : { pending: 0, converted: 0, dismissed: 0, archived: 0, total: 0 };

  const hasOfficeAccess = !!session && !!currentMembership && ['super_admin','owner_admin','office_staff'].includes(currentMembership.role);
  const isTechnician = !hasOfficeAccess || persona === 'technician';

  const loadEnquiries = useCallback(async () => {
    if (!session || !workspaceId || isTechnician) return;
    const reqId = ++generation.current;
    const currentScope = captureScope();
    const requestScopeKey = scopeKey;
    setLoading(true);
    setError('');
    try {
      const token = await session.token();
      const data = await enquiryApiRequest<EnquiriesListResponse>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries${archivedMode === 'exclude' ? '' : `?archived=${archivedMode}`}`,
        token
      );
      if (generation.current !== reqId || !currentScope()) return;
      setEnquirySnapshot({ scopeKey: requestScopeKey, archivedMode, enquiries: data.enquiries, counts: data.counts });
      if (userId) {
        publishEnquiryCount({ workspace: workspaceId, userId, count: data.counts.pending });
      }
    } catch (err) {
      if (generation.current !== reqId || !currentScope()) return;
      setError(err instanceof Error ? err.message : 'Unable to load website enquiries.');
    } finally {
      if (generation.current === reqId && currentScope()) {
        setLoading(false);
      }
    }
  }, [session, workspaceId, userId, isTechnician, scopeKey, archivedMode]);

  const mutateLifecycle = async (enquiry: PersistentEnquiry, action: 'archive'|'restore') => {
    if (!session || !workspaceId || lifecycleBusyId) return;
    setPendingConfirmation({kind:action,enquiryId:enquiry.id});
  };
  const executeLifecycle = async (enquiryId: string, action: 'archive'|'restore') => {
    if (!session || !workspaceId || lifecycleBusyId) return;
    const current = captureScope(); setLifecycleBusyId(enquiryId); setError('');
    try {
      const token = await session.token(); if (!current()) return;
      await enquiryApiRequest(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries/${encodeURIComponent(enquiryId)}/${action}`, token, {method:'POST'});
      if (!current()) return;
      setStatusMessage(`Enquiry ${enquiryId} ${action === 'archive' ? 'archived' : 'restored'}.`);
      await loadEnquiries(); if (current() && userId) invalidateOtherTabs(workspaceId);
    } catch (err) { if (current()) setError(err instanceof Error ? err.message : `Unable to ${action} enquiry.`); }
    finally { if (current()) setLifecycleBusyId(null); }
  };
  const loadLifecycleAudit = async (enquiryId: string, cursor?: string) => {
    if (!session || !workspaceId || !hasOfficeAccess) return;
    if (cursor && auditCursorRequest.current === cursor) return;
    if (cursor) { auditCursorRequest.current = cursor; setAuditLoadingCursor(cursor); }
    const requestId = ++auditGeneration.current; const current = captureScope(); setAuditTarget(enquiryId); if(!cursor){setAuditEvents([]);setAuditNextCursor(null);} setError('');
    try { const token = await session.token(); const query=cursor?`?cursor=${encodeURIComponent(cursor)}`:''; const result = await enquiryApiRequest<{events: typeof auditEvents;next_cursor:string|null}>(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries/${encodeURIComponent(enquiryId)}/lifecycle-audit${query}`,token); if(current() && auditGeneration.current === requestId){setAuditEvents(existing=>cursor?[...existing,...result.events]:result.events);setAuditNextCursor(result.next_cursor);} }
    catch(err){if(current() && auditGeneration.current === requestId)setError(err instanceof Error?err.message:'Unable to load lifecycle audit.');}
    finally { if(cursor && auditCursorRequest.current===cursor){auditCursorRequest.current=null;setAuditLoadingCursor(null);} }
  };

  const loadCustomerOptions = useCallback(async (targetEnquiry: PersistentEnquiry) => {
    if (!session || !workspaceId || isTechnician) return;
    const reqId = ++creationReqGen.current;
    const currentScope = captureScope();
    try {
      const token = await session.token();
      if (creationReqGen.current !== reqId || !currentScope()) return;
      const custRes = await enquiryApiRequest<{ customers: Array<{ id: string; name: string; email: string }> }>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/customers`,
        token
      );
      if (creationReqGen.current === reqId && currentScope() && Array.isArray(custRes.customers)) {
        setWorkspaceCustomers(custRes.customers);
        if (!targetEnquiry.matched_customer_id && custRes.customers.length > 0) {
          setSelectedCustomerId(prev => prev || custRes.customers[0].id);
        }
      }
    } catch {
      // Manual Customer ID entry remains available when customers list is unavailable.
    }
  }, [session, workspaceId, isTechnician]);

  useEffect(() => {
    void loadEnquiries();
    return () => {
      generation.current++;
    };
  }, [loadEnquiries]);

  useEffect(() => {
    creationReqGen.current++;
    setEnquirySnapshot({ scopeKey, archivedMode, enquiries: [], counts: { pending: 0, converted: 0, dismissed: 0, archived: 0, total: 0 } });
    setBusy(false);
    setError('');
    setStatusMessage('');
    setConvertTarget(null);
    setStartWorkflowAfterConversion(false);
    setConversionOutcomeUncertain(false);
    setSelectedCustomerId('');
    setWorkspaceCustomers([]);
    return () => {
      creationReqGen.current++;
    };
  }, [workspaceId, userId, scopeKey]);

  if (isTechnician) {
    return (
      <AccessDeniedView
        resourceName="Website Lead Inbox & Conversion"
        requiredRoleDescription="Super Admin, Admin, or Office Staff"
        customExplanation="Technicians do not triage incoming website leads, perform customer record linkage, or generate initial job types."
      />
    );
  }

  if (!session) {
    return (
      <div className="cabms-card p-6 space-y-2">
        <div className="flex items-center space-x-2">
          <FontAwesomeIcon icon={faInbox} className="w-5 h-5 text-purple-400" />
          <h1 className="text-lg font-bold text-(--cabms-text-primary)">Website Enquiries</h1>
        </div>
        <p className="text-xs text-(--cabms-text-secondary)">
          Sign in with an authenticated staff session to view and triage persistent D1 website enquiries.
        </p>
      </div>
    );
  }

  const continueLinkedJob = (enquiry: PersistentEnquiry) => {
    if (enquiry.status !== 'CONVERTED_TO_JOB' || !enquiry.converted_job_id || !onStartManualWorkflow) return;
    onStartManualWorkflow({
      workspaceId, enquiryId: enquiry.id, jobId: enquiry.converted_job_id,
      customerId: enquiry.matched_customer_id ?? undefined,
      jobTypeId: enquiry.converted_job_type_id ?? undefined,
      customerName: enquiry.customer_name, email: enquiry.email, phone: enquiry.phone,
      siteAddress: enquiry.site_address, serviceRequested: enquiry.service_requested, notes: enquiry.notes,
    });
  };

  const openLinkedRecord = (enquiry: PersistentEnquiry, kind: 'customer'|'job') => {
    const record_id = kind === 'customer' ? enquiry.matched_customer_id : enquiry.converted_job_id;
    if (record_id && onLinkedRecord) onLinkedRecord({kind, workspace_id: enquiry.workspace_id, record_id});
  };

  const handleCreate = async (e: React.FormEvent, shouldStartJob = false) => {
    e.preventDefault();
    if (!workspaceId || busy || mutationInFlight.current?.scope === scopeKey) return;
    const current = captureScope();
    const attempt = { scope: scopeKey };
    mutationInFlight.current = attempt;
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const token = await session.token();
      if (!current()) return;
      const result = await enquiryApiRequest<{ enquiry: PersistentEnquiry; deduplicated: boolean }>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries`,
        token,
        {
          method: 'POST',
          idempotencyKey: pendingIdempotencyKey,
          body: {
            customer_name: customerName,
            email,
            phone,
            site_address: siteAddress || undefined,
            service_requested: serviceRequested,
            notes: notes || undefined,
            source_website: `${workspaceId}.portal.local`,
          },
        }
      );
      if (!current()) return;
      setCustomerName('');
      setEmail('');
      setPhone('');
      setSiteAddress('');
      setServiceRequested('');
      setNotes('');
      setPendingIdempotencyKey(`enq_${crypto.randomUUID()}`);
      setStatusMessage(
        result.deduplicated
          ? `Duplicate submission detected; returned existing enquiry ${result.enquiry.id}.`
          : `Enquiry ${result.enquiry.id} saved (${result.enquiry.acknowledgement_status}).`
      );
      if (shouldStartJob && result.enquiry.status === 'PENDING_REVIEW') {
        openConvertModal(result.enquiry, true);
      } else if (shouldStartJob) {
        continueLinkedJob(result.enquiry);
      }
      await loadEnquiries();
      if (current() && userId) invalidateOtherTabs(workspaceId);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : 'Failed to create enquiry.');
    } finally {
      if (mutationInFlight.current === attempt) mutationInFlight.current = null;
      if (current()) setBusy(false);
    }
  };

  const checkAcknowledgement = async (enquiryId: string) => {
    if (!workspaceId || busy) return;
    const current = captureScope();
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const token = await session.token();
      if (!current()) return;
      await enquiryApiRequest(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries/${encodeURIComponent(enquiryId)}/check-acknowledgement`,
        token, { method: 'POST' }
      );
      if (!current()) return;
      await loadEnquiries();
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : 'Failed to check the acknowledgement.');
    } finally {
      if (current()) setBusy(false);
    }
  };

  const acknowledgement = (enquiry: PersistentEnquiry) => {
    const state = enquiry.acknowledgement_operation_state;
    const label = state === 'QUEUED' ? 'Pending dispatch' : state === 'CLAIMED' ? 'Dispatch in progress'
      : state === 'UNCERTAIN' ? 'Delivery unconfirmed' : enquiry.acknowledgement_status;
    return <span>
      Ack email: <strong>{label}</strong>
      {(state === 'QUEUED' || state === 'CLAIMED' || state === 'UNCERTAIN') && (
        <button type="button" disabled={busy} className="ml-2 underline"
          onClick={() => void checkAcknowledgement(enquiry.id)}>
          {state === 'QUEUED' ? 'Dispatch pending acknowledgement' : 'Check acknowledgement'}
        </button>
      )}
    </span>;
  };

  const handleDismiss = async (enquiryId: string) => {
    if (!workspaceId || busy) return;
    setPendingConfirmation({kind:'dismiss',enquiryId});
  };
  const executeDismiss = async (enquiryId: string) => {
    if (!workspaceId || busy) return;
    const current = captureScope();
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const token = await session.token();
      if (!current()) return;
      await enquiryApiRequest(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries/${encodeURIComponent(enquiryId)}/dismiss`,
        token,
        { method: 'POST' }
      );
      if (!current()) return;
      setStatusMessage(`Enquiry ${enquiryId} dismissed.`);
      await loadEnquiries();
      if (current() && userId) invalidateOtherTabs(workspaceId);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : 'Failed to dismiss enquiry.');
    } finally {
      if (current()) setBusy(false);
    }
  };

  const openConvertModal = (enq: PersistentEnquiry, startWorkflow = false) => {
    setError('');
    setStatusMessage('');
    setConversionOutcomeUncertain(false);
    setStartWorkflowAfterConversion(startWorkflow);
    setConvertTarget(enq);
    setConvertTargetScopeKey(scopeKey);
    setConversionSiteAddress(enq.site_address ?? '');
    setCustomerMode(enq.matched_customer_id ? 'matched' : 'new');
    setSelectedCustomerId(enq.matched_customer_id ?? '');
    setWorkspaceCustomers([]);
    void loadCustomerOptions(enq);
  };

  const handoffConvertedEnquiry = (enquiry: PersistentEnquiry, jobId: string, customerId: string) => {
    setConvertTarget(null);
    setConversionOutcomeUncertain(false);
    setStatusMessage(`Converted ${enquiry.id} to job ${jobId} (Customer ${customerId}).`);
    if (startWorkflowAfterConversion && onStartManualWorkflow) {
      onStartManualWorkflow({
        workspaceId,
        enquiryId: enquiry.id,
        customerId,
        jobId,
        jobTypeId: enquiry.converted_job_type_id ?? undefined,
        customerName: enquiry.customer_name,
        email: enquiry.email,
        phone: enquiry.phone,
        siteAddress: enquiry.site_address || conversionSiteAddress.trim(),
        serviceRequested: enquiry.service_requested,
        notes: enquiry.notes,
      });
    }
    setStartWorkflowAfterConversion(false);
  };

  const checkConversionOutcome = async (enquiryId: string) => {
    if (!workspaceId || !session || busy) return;
    const current = captureScope();
    setBusy(true);
    setError('');
    try {
      const token = await session.token();
      if (!current()) return;
      const response = await enquiryApiRequest<EnquiriesListResponse>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries`, token
      );
      if (!current()) return;
      const saved = response.enquiries.find(item => item.id === enquiryId);
      if (saved?.converted_job_id) {
        handoffConvertedEnquiry(saved, saved.converted_job_id, saved.matched_customer_id ?? '');
        await loadEnquiries();
        return;
      }
      setConversionOutcomeUncertain(false);
      setError('No job is currently linked to this enquiry. It is safe to retry conversion.');
    } catch (err) {
      if (current()) {
        setConversionOutcomeUncertain(true);
        setError(`Conversion status could not be verified. Do not retry yet. ${err instanceof Error ? err.message : ''}`.trim());
      }
    } finally {
      if (current()) setBusy(false);
    }
  };

  const handleConvert = async () => {
    if (!workspaceId || !convertTarget || convertTargetScopeKey !== scopeKey || busy || mutationInFlight.current?.scope === scopeKey) return;
    const current = captureScope();
    if (!conversionSiteAddress.trim() || conversionSiteAddress.trim().length > 500) {
      setError('Enter a site address of at most 500 characters before conversion.');
      return;
    }
    const customerIdForRequest =
      customerMode === 'matched'
        ? (convertTarget.matched_customer_id || '')
        : customerMode === 'existing'
          ? selectedCustomerId.trim()
          : '';
    if (customerMode !== 'new' && !customerIdForRequest) {
      setError('Select or enter a valid customer ID before converting this enquiry.');
      return;
    }

    const attempt = { scope: scopeKey };
    mutationInFlight.current = attempt;
    setBusy(true);
    setError('');
    setStatusMessage('');
    try {
      const token = await session.token();
      if (!current()) return;
      const res = await enquiryApiRequest<{ enquiry: PersistentEnquiry; customer_id: string; job_id: string }>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries/${encodeURIComponent(convertTarget.id)}/convert`,
        token,
        {
          method: 'POST',
          body: {
            customer_mode: customerMode,
            ...(customerMode !== 'new' && customerIdForRequest ? { customer_id: customerIdForRequest } : {}),
            workflow_kind: 'MANUAL',
            ...(!convertTarget.site_address?.trim() ? { site_address: conversionSiteAddress.trim() } : {}),
          },
        }
      );
      if (!current()) return;
      handoffConvertedEnquiry(res.enquiry, res.job_id, res.customer_id);
      await loadEnquiries();
      if (current() && userId) invalidateOtherTabs(workspaceId);
    } catch (err) {
      if (!current()) return;
      setConversionOutcomeUncertain(true);
      setError('Conversion response was not confirmed. Checking whether a job was linked…');
      try {
        const token = await session.token();
        if (!current()) return;
        const response = await enquiryApiRequest<EnquiriesListResponse>(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/website-enquiries`, token
        );
        if (!current()) return;
        const saved = response.enquiries.find(item => item.id === convertTarget.id);
        if (saved?.converted_job_id) {
          handoffConvertedEnquiry(saved, saved.converted_job_id, saved.matched_customer_id ?? customerIdForRequest);
          await loadEnquiries();
          if (current() && userId) invalidateOtherTabs(workspaceId);
        } else {
          setConversionOutcomeUncertain(false);
          setError('No job is currently linked to this enquiry. It is safe to retry conversion.');
        }
      } catch (statusError) {
        if (current()) {
          setConversionOutcomeUncertain(true);
          setError(`Could not verify whether a job was created. Do not retry yet. ${statusError instanceof Error ? statusError.message : ''}`.trim());
        }
      }
    } finally {
      if (mutationInFlight.current === attempt) mutationInFlight.current = null;
      if (current()) setBusy(false);
    }
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredEnquiries = enquiries.filter(enquiry => {
    const matchesStatus = statusFilter === 'ALL' || enquiry.status === statusFilter;
    const matchesSearch = !normalizedQuery || [enquiry.id, enquiry.customer_name, enquiry.email, enquiry.phone,
      enquiry.service_requested, enquiry.site_address ?? ''].some(value => value.toLowerCase().includes(normalizedQuery));
    return matchesStatus && matchesSearch;
  });
  const pendingEnquiries = filteredEnquiries.filter(e => e.status === 'PENDING_REVIEW');
  const processedEnquiries = filteredEnquiries.filter(e => e.status !== 'PENDING_REVIEW');
  const processedPageCount = Math.ceil(processedEnquiries.length / 5);
  const safeProcessedPage = Math.min(processedPage, Math.max(0, processedPageCount - 1));
  const visibleProcessedEnquiries = processedEnquiries.slice(safeProcessedPage * 5, safeProcessedPage * 5 + 5);
  const conversionCustomerInvalid = customerMode === 'existing' && !selectedCustomerId.trim();
  const canSubmitConversion =
    !busy &&
    Boolean(conversionSiteAddress.trim()) && conversionSiteAddress.trim().length <= 500 &&
    !conversionCustomerInvalid;

  return (
    <div className="space-y-6">
      <div className="cabms-card p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center space-x-2">
              <FontAwesomeIcon icon={faInbox} className="w-5 h-5 text-purple-400" />
              <h1 className="text-xl font-bold text-(--cabms-text-primary)">
                Website Enquiries ({workspaceName})
              </h1>
            </div>
            <p className="text-xs text-(--cabms-text-secondary) mt-1">
              Persistent D1-backed enquiry intake, duplicate protection, acknowledgement email status, and job conversion.
            </p>
          </div>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void loadEnquiries()}
            className="flex items-center space-x-1.5 px-3 py-1.5 cabms-surface-subtle border cabms-border rounded text-xs font-semibold text-(--cabms-text-primary) cursor-pointer disabled:opacity-50"
          >
            <FontAwesomeIcon icon={faRotateRight} className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>

        {error && (
          <div role="alert" className="p-3 rounded bg-red-950/60 border border-red-800 text-red-200 text-xs flex items-center space-x-2">
            <FontAwesomeIcon icon={faTriangleExclamation} className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {statusMessage && (
          <div role="status" className="p-3 rounded bg-emerald-950/60 border border-emerald-800 text-emerald-200 text-xs flex items-center space-x-2">
            <FontAwesomeIcon icon={faCircleCheck} className="w-4 h-4 shrink-0" />
            <span>{statusMessage}</span>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 rounded-lg cabms-card-subtle p-3 sm:grid-cols-2">
          <label htmlFor="enquiries-search" className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Search enquiries
            <input id="enquiries-search" type="search" value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
              placeholder="Name, email, phone, address, service or enquiry ID" className="cabms-input rounded px-3 py-2 text-xs text-(--cabms-text-primary)" />
          </label>
          <label htmlFor="enquiries-status-filter" className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Status
            <select id="enquiries-status-filter" value={statusFilter} onChange={e => setStatusFilter(e.target.value as typeof statusFilter)}
              className="cabms-input rounded px-3 py-2 text-xs text-(--cabms-text-primary)">
              <option value="ALL">All statuses</option>
              <option value="PENDING_REVIEW">Pending review</option>
              <option value="CONVERTED_TO_JOB">Converted to job</option>
              <option value="DISMISSED">Dismissed</option>
              <option value="SPAM_BLOCKED">Spam blocked</option>
            </select>
          </label>
          <label htmlFor="enquiries-archive-filter" className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">Archived enquiries
            <select id="enquiries-archive-filter" value={archivedMode} onChange={e => setArchivedMode(e.target.value as typeof archivedMode)} className="cabms-input rounded px-3 py-2 text-xs text-(--cabms-text-primary)">
              <option value="exclude">Hide archived</option><option value="include">Show all</option><option value="only">Archived only</option>
            </select>
          </label>
          <p className="text-xs text-(--cabms-text-secondary) sm:col-span-2" role="status">Showing {filteredEnquiries.length} of {counts.total} enquiries in this workspace.</p>
        </div>

        <form onSubmit={e => {
          const submitter = (e.nativeEvent as SubmitEvent).submitter;
          void handleCreate(e, Boolean(submitter && (submitter as HTMLButtonElement).dataset.action === 'save-start-job'));
        }} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-2 border-t border-slate-800">
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Customer name
            <input
              required
              maxLength={120}
              value={customerName}
              onChange={e => setCustomerName(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="e.g. Jordan Lee"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Email
            <input
              required
              type="email"
              maxLength={254}
              value={email}
              onChange={e => setEmail(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="jordan@example.com"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Phone
            <input
              required
              minLength={4}
              maxLength={40}
              value={phone}
              onChange={e => setPhone(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="0412 345 678"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Requested service
            <input
              required
              maxLength={500}
              value={serviceRequested}
              onChange={e => setServiceRequested(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="Solar inverter inspection"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Site address
            <input
              maxLength={500}
              value={siteAddress}
              onChange={e => setSiteAddress(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="42 Reef Rd, Southport QLD"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-(--cabms-text-secondary)">
            Notes
            <input
              maxLength={2000}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              className="cabms-input rounded px-3 py-1.5 text-xs text-(--cabms-text-primary)"
              placeholder="Optional enquiry details"
            />
          </label>
          <div className="sm:col-span-2 lg:col-span-3 flex flex-wrap justify-end gap-2">
            <button
              type="submit"
              disabled={busy}
              className="flex items-center space-x-1.5 px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold rounded cursor-pointer disabled:opacity-50"
            >
              <FontAwesomeIcon icon={faPlus} className="w-3.5 h-3.5" />
              <span>Save Enquiry</span>
            </button>
            {onStartManualWorkflow && <button
              type="submit"
              data-action="save-start-job"
              disabled={busy}
              className="flex items-center space-x-1.5 px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold rounded cursor-pointer disabled:opacity-50"
            >
              <span>Save &amp; Start Job</span>
              <FontAwesomeIcon icon={faArrowRight} className="w-3 h-3" />
            </button>}
          </div>
        </form>
      </div>

      {/* Pending Queue */}
      <div className="space-y-3">
        <h2 className="text-sm font-bold text-(--cabms-text-primary) uppercase tracking-wider flex items-center space-x-2">
          <span>Pending Enquiries</span>
          <span className="bg-purple-950 text-purple-300 border border-purple-800 text-xs px-2 py-0.5 rounded-full">
            {counts.pending} Pending
          </span>
        </h2>

        {pendingEnquiries.length === 0 ? (
          <div className="cabms-card p-6 text-center text-xs text-(--cabms-text-secondary)">
            {filteredEnquiries.some(e => e.status === 'PENDING_REVIEW')
              ? 'No pending enquiries match the current search.'
              : statusFilter === 'ALL' || statusFilter === 'PENDING_REVIEW'
                ? 'No pending enquiries in this workspace.'
                : 'No pending enquiries match the selected status.'}
          </div>
        ) : (
          <div className="space-y-3">
            {pendingEnquiries.map(enq => (
              <div key={enq.id} className="cabms-card p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center space-x-2">
                      <span className="font-mono text-xs font-bold text-purple-400">{enq.id}</span>
                      <span className="font-bold text-sm text-(--cabms-text-primary)">{enq.customer_name}</span>
                    </div>
                    <div className="text-[11px] text-(--cabms-text-secondary) mt-1 flex flex-wrap gap-3">
                      <span className="flex items-center gap-1">
                        <FontAwesomeIcon icon={faClock} className="w-3 h-3" />
                        <time dateTime={enq.created_at}>
                          {Number.isNaN(Date.parse(enq.created_at)) ? enq.created_at : new Date(enq.created_at).toLocaleString('en-AU')}
                        </time>
                      </span>
                      <span>Source: {enq.source_website}</span>
                      {acknowledgement(enq)}
                    </div>
                  </div>
                  <div className="text-xs">
                    {enq.matched_customer_id ? (
                      <span className="inline-flex items-center gap-2 bg-sky-950/80 border border-sky-800 text-sky-300 px-2.5 py-1 rounded">
                        Matched Customer: {enq.matched_customer_id}
                        {onLinkedRecord && <button type="button" onClick={() => openLinkedRecord(enq,'customer')} className="underline font-semibold">Open Customer</button>}
                      </span>
                    ) : (
                      <span className="cabms-card-subtle text-(--cabms-text-secondary) px-2.5 py-1 rounded">
                        New Customer Lead
                      </span>
                    )}
                  </div>
                </div>

                <div className="cabms-card-subtle p-3 text-xs space-y-1.5">
                  <div className="font-bold text-(--cabms-text-primary)">{enq.service_requested}</div>
                  {enq.notes && <p className="text-(--cabms-text-secondary)">{enq.notes}</p>}
                  <div className="flex flex-wrap gap-4 text-[11px] text-(--cabms-text-secondary)">
                    <span className="flex items-center gap-1">
                      <FontAwesomeIcon icon={faEnvelope} className="w-3 h-3" />
                      {enq.email}
                    </span>
                    <span className="flex items-center gap-1">
                      <FontAwesomeIcon icon={faPhone} className="w-3 h-3" />
                      {enq.phone}
                    </span>
                    {enq.site_address && (
                      <span className="flex items-center gap-1">
                        <FontAwesomeIcon icon={faLocationDot} className="w-3 h-3" />
                        {enq.site_address}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end space-x-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDismiss(enq.id)}
                    className="px-3 py-1.5 cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) text-xs font-semibold rounded cursor-pointer disabled:opacity-50"
                  >
                    Cancel Pending Enquiry
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openConvertModal(enq)}
                    className="flex items-center space-x-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold rounded cursor-pointer disabled:opacity-50"
                  >
                    <span>Convert to Job</span>
                    <FontAwesomeIcon icon={faArrowRight} className="w-3 h-3" />
                  </button>
                  {onStartManualWorkflow && (
                    <button
                      type="button"
                      onClick={() => openConvertModal(enq, true)}
                      className="px-3 py-1.5 cabms-button-secondary text-xs font-semibold rounded cursor-pointer"
                    >
                      Start Job
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Processed Enquiries */}
      {processedEnquiries.length > 0 && (
        <div className="cabms-card p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-(--cabms-text-secondary)">
              Processed Enquiries ({processedEnquiries.length})
            </h3>
            <button
              type="button"
              onClick={() => setActiveTab('jobs')}
              className="text-xs text-purple-400 hover:underline cursor-pointer"
            >
              Open Jobs
            </button>
          </div>
          <div className="space-y-1.5 text-xs">
            {visibleProcessedEnquiries.map(enq => (
              <div key={enq.id} className="cabms-card-subtle p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold">{enq.id}</span> • {enq.customer_name}
                  {enq.converted_job_id && (
                    <span className="ml-2 font-mono text-emerald-400">↳ Job: {enq.converted_job_id}</span>
                  )}
                  <div className="mt-1">{acknowledgement(enq)}</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {enq.matched_customer_id && onLinkedRecord && <button type="button" onClick={() => openLinkedRecord(enq,'customer')} className="cabms-button-secondary min-h-10 rounded px-3 text-xs font-semibold">Open Customer</button>}
                  {enq.status === 'CONVERTED_TO_JOB' && enq.converted_job_id && onLinkedRecord && <button type="button" onClick={() => openLinkedRecord(enq,'job')} className="cabms-button-secondary min-h-10 rounded px-3 text-xs font-semibold">Open Job</button>}
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded border cabms-border">{enq.status}</span>
                  {enq.status === 'CONVERTED_TO_JOB' && enq.converted_job_id && onStartManualWorkflow && (
                    <button type="button" disabled={busy} onClick={() => continueLinkedJob(enq)}
                      className="cabms-button-secondary min-h-10 rounded px-3 text-xs font-semibold">
                      Continue Job
                    </button>
                  )}
                  <button type="button" disabled={lifecycleBusyId===enq.id} onClick={()=>void mutateLifecycle(enq,enq.archived_at?'restore':'archive')} className="cabms-button-secondary min-h-10 rounded px-3 text-xs font-semibold disabled:opacity-50">{lifecycleBusyId===enq.id?'Saving…':enq.archived_at?'Restore':'Archive'}</button>
                  <button type="button" onClick={()=>void loadLifecycleAudit(enq.id)} className="cabms-button-secondary min-h-10 rounded px-3 text-xs font-semibold">Lifecycle Audit</button>
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3 text-xs">
            <button type="button" disabled={safeProcessedPage === 0} onClick={() => setProcessedPage(page => Math.max(0, page - 1))} className="cabms-button-secondary rounded px-3 py-1.5 disabled:opacity-50">Previous</button>
            <span aria-live="polite">Page {processedPageCount ? safeProcessedPage + 1 : 0} of {processedPageCount}</span>
            <button type="button" disabled={safeProcessedPage >= processedPageCount - 1} onClick={() => setProcessedPage(page => Math.min(processedPageCount - 1, page + 1))} className="cabms-button-secondary rounded px-3 py-1.5 disabled:opacity-50">Next</button>
          </div>
        </div>
      )}
      {auditTarget && <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4"><div className="cabms-card max-w-xl w-full p-5 space-y-3"><div className="flex justify-between"><h2 className="font-bold">Lifecycle audit · {auditTarget}</h2><button type="button" onClick={()=>setAuditTarget(null)}>Close</button></div>{auditEvents.length===0?<p role="status">No lifecycle events found.</p>:auditEvents.map(event=><div key={event.id} className="cabms-card-subtle p-2 text-xs"><strong>{event.event_type}</strong> · {event.created_at}<div>Actor: {event.actor_user_id || 'Unavailable'}</div>{event.details&&<pre className="whitespace-pre-wrap">{JSON.stringify(event.details,null,2)}</pre>}<div>Request {event.request_id}</div></div>)}{auditNextCursor&&<button type="button" disabled={auditLoadingCursor===auditNextCursor} onClick={()=>void loadLifecycleAudit(auditTarget,auditNextCursor)} className="cabms-button-secondary rounded px-3 py-2 text-xs disabled:opacity-50">{auditLoadingCursor===auditNextCursor?'Loading…':'Load more audit events'}</button>}</div></div>}

      {/* Conversion Modal */}
      {convertTarget && convertTargetScopeKey === scopeKey && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="enquiry-conversion-title" className="cabms-card rounded-xl max-w-md w-full max-h-[calc(100dvh-2rem)] overflow-y-auto p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <div className="flex items-center space-x-2">
                <FontAwesomeIcon icon={faFileCircleCheck} className="w-4 h-4 text-purple-400" />
                <h3 id="enquiry-conversion-title" className="text-sm font-bold text-(--cabms-text-primary)">Convert Enquiry {convertTarget.id}</h3>
              </div>
              <button
                type="button"
                onClick={() => { setConvertTarget(null); setStartWorkflowAfterConversion(false); setConversionOutcomeUncertain(false); }}
                className="text-xs text-(--cabms-text-secondary) cursor-pointer"
              >
                ✕
              </button>
            </div>

            {startWorkflowAfterConversion && <p className="text-xs text-(--cabms-text-secondary)">This creates a draft job. Select its compliance forms manually before opening it.</p>}
            <div className="space-y-2 text-xs">
              {!convertTarget.site_address?.trim() && <label className="block font-bold text-(--cabms-text-secondary)">
                Site address required
                <input aria-label="Conversion site address" value={conversionSiteAddress} maxLength={500}
                  onChange={e => setConversionSiteAddress(e.target.value)} className="w-full cabms-input rounded p-2 text-xs text-(--cabms-text-primary)" />
              </label>}
              <label className="block font-bold text-(--cabms-text-secondary)">Customer Resolution</label>
              <select
                aria-label="Customer resolution mode"
                value={customerMode}
                onChange={e => setCustomerMode(e.target.value as 'matched' | 'existing' | 'new')}
                className="w-full cabms-input rounded p-2 text-xs text-(--cabms-text-primary)"
              >
                {convertTarget.matched_customer_id && (
                  <option value="matched">Use Matched Customer ({convertTarget.matched_customer_id})</option>
                )}
                <option value="new">Create New Customer Record</option>
                <option value="existing">Link Existing Customer ID</option>
              </select>

              {customerMode === 'existing' && (
                <div className="space-y-2">
                  {workspaceCustomers.length > 0 && (
                    <select
                      aria-label="Select existing customer"
                      value={workspaceCustomers.some(c => c.id === selectedCustomerId) ? selectedCustomerId : ''}
                      onChange={e => setSelectedCustomerId(e.target.value)}
                      className="w-full cabms-input rounded p-2 text-xs text-(--cabms-text-primary)"
                    >
                      <option value="">Choose a persisted customer…</option>
                      {workspaceCustomers.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.email}) — {c.id}
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    aria-label="Customer ID"
                    value={selectedCustomerId}
                    onChange={e => setSelectedCustomerId(e.target.value)}
                    placeholder="Customer ID"
                    className="w-full cabms-input rounded p-2 text-xs text-(--cabms-text-primary)"
                  />
                </div>
              )}

            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-slate-800 text-xs">
              <button
                type="button"
                onClick={() => setConvertTarget(null)}
                className="px-3 py-1.5 cabms-surface-subtle border cabms-border rounded cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!canSubmitConversion || conversionOutcomeUncertain}
                onClick={() => void handleConvert()}
                className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 text-white font-bold rounded cursor-pointer disabled:opacity-50"
              >
                {startWorkflowAfterConversion ? 'Convert & Start Job' : 'Start Manual Job'}
              </button>
              {conversionOutcomeUncertain && <button type="button" disabled={busy}
                onClick={() => void checkConversionOutcome(convertTarget.id)}
                className="px-3 py-1.5 cabms-surface-subtle border cabms-border rounded cursor-pointer disabled:opacity-50">
                Check conversion status
              </button>}
            </div>
          </div>
        </div>
      )}
      <AccessibleConfirmDialog
        open={pendingConfirmation !== null}
        title={pendingConfirmation?.kind === 'dismiss' ? 'Cancel pending enquiry?' : `${pendingConfirmation?.kind === 'archive' ? 'Archive' : 'Restore'} enquiry?`}
        description={pendingConfirmation?.kind === 'dismiss'
          ? `Cancel pending enquiry ${pendingConfirmation.enquiryId}? It will be marked dismissed.`
          : `${pendingConfirmation?.kind === 'archive' ? 'Archive' : 'Restore'} enquiry ${pendingConfirmation?.enquiryId}?`}
        confirmLabel={pendingConfirmation?.kind === 'dismiss' ? 'Cancel enquiry' : pendingConfirmation?.kind === 'archive' ? 'Archive enquiry' : 'Restore enquiry'}
        confirmTone={pendingConfirmation?.kind === 'archive' || pendingConfirmation?.kind === 'dismiss' ? 'danger' : 'primary'}
        onCancel={() => setPendingConfirmation(null)}
        onConfirm={async () => {
          const confirmation = pendingConfirmation;
          setPendingConfirmation(null);
          if (!confirmation) return;
          if (confirmation.kind === 'dismiss') await executeDismiss(confirmation.enquiryId);
          else await executeLifecycle(confirmation.enquiryId, confirmation.kind);
        }}
      />
    </div>
  );
};
