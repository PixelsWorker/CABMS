import { computeDisplayVersions } from '../../modules/forms/formRevisionLabels.ts';
import { validateFormAnswers } from '../../modules/forms/formAnswers.ts';
import { applicableFormAnswers } from '../../../contracts/applicableFormAnswers.ts';
import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { approvedMembership } from '../privilegedApproval.ts';
import { complianceProblem, complianceStorageProblem } from '../../modules/compliance/problems.ts';
import { detectPhotoMediaType, photoDigest } from '../../modules/compliance/photoEvidence.ts';
import { cancelQueuedReminders, communicationStorageReady } from '../../modules/communications/operations.ts';
import { billingCustomerState, billingStorageReady } from '../../modules/accounting/billingCustomer.ts';
import { handleCrossCompanyJobParticipation } from './crossCompanyJobs.ts';

export const currentMembership = `EXISTS (
 SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role=? AND ${approvedMembership}
)`;

interface Job {
  id: string;
  workspace_id: string;
  job_type_id: string;
  policy_id: string;
  title: string;
  status: string;
  version: number;
  assignee_id: string | null;
  customer_name?: string | null;
  site_address?: string | null;
  workflow_kind?: 'TYPED' | 'MANUAL';
  brand_id?: string | null;
  manual_context?: string | null;
  manual_baseline_id?: string | null;
  manual_baseline_version?: number | null;
}

const keyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const isKey = (value: unknown): value is string => typeof value === 'string' && keyPattern.test(value);
const hasColumn = async (db: Env['DB'], table: string, column: string) => Boolean(await db.prepare(
  `SELECT 1 FROM pragma_table_info(?) WHERE name=?`).bind(table,column).first());
async function eligibleJobAssignee(db: Env['DB'], workspace: string, candidateId: string, actorId: string, actorRole: string): Promise<boolean> {
  const hasProfiles = Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
  return Boolean(await db.prepare(`SELECT 1 FROM workspace_memberships m
    JOIN users u ON u.id=m.user_id AND u.disabled=0
    WHERE m.workspace_id=? AND m.user_id=? AND m.membership_status='ACTIVE'
      AND (m.role='technician' ${hasProfiles ? "OR EXISTS(SELECT 1 FROM workspace_technician_profiles p WHERE p.workspace_id=m.workspace_id AND p.user_id=m.user_id AND p.active=1)" : "OR (m.role IN ('owner_admin','super_admin') AND m.user_id=? AND m.role=?)"})`)
    .bind(...(hasProfiles ? [workspace,candidateId] : [workspace,candidateId,actorId,actorRole])).first());
}

export async function fingerprint(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join('');
}

export async function handleJobBillingCustomer(
  request: Request, env: Env, workspace: string, id: string, requestId: string, authentication: AuthenticationService,
) {
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return complianceProblem('AUTHENTICATION_REQUIRED', requestId);
  const member = await authorizeWorkspaceAccess(env.DB, workspace, auth);
  if (!member || member.role === 'technician') return complianceProblem('ACTION_DENIED', requestId);
  if (request.method !== 'GET' && request.method !== 'PUT') return new Response(null, {status: 405});
  if (!await billingStorageReady(env.DB)) return complianceProblem('OPERATIONAL_STORAGE_NOT_READY', requestId);
  const who = [workspace, auth.userId, auth.providerSubjectId, member.role];
  const current = await billingCustomerState(env.DB, workspace, id);
  if (!current) return complianceProblem('RESOURCE_NOT_FOUND', requestId);
  const respond = (value: typeof current) => Response.json(value, {
    headers: {'X-Request-Id': requestId, 'Cache-Control': 'no-store', ETag: '"' + value.version + '"'},
  });
  if (request.method === 'GET') return respond(current);
  const match = /^"(0|[1-9][0-9]*)"$/.exec(request.headers.get('If-Match') ?? '');
  if (!match) return complianceProblem('VERSION_REQUIRED', requestId);
  const expected = Number(match[1]);
  const input = await request.json().catch(() => null);
  if (!Number.isSafeInteger(expected) || !input || typeof input !== 'object' || Array.isArray(input) ||
      !isKey(input.customer_id) || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.trim().length > 500) {
    return complianceProblem('INVALID_FIELD', requestId);
  }
  if (current.version !== expected) return complianceProblem('VERSION_CONFLICT', requestId);
  // Staff can link a new manual job. Only a workspace administrator can replace an explicit choice.
  if (current.version > 0 && member.role === 'office_staff') return complianceProblem('ACTION_DENIED', requestId);
  const customerInJobBusiness = await env.DB.prepare(`SELECT 1 FROM customers c
    JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
    WHERE c.workspace_id=? AND c.id=? AND a.brand_id=?`)
    .bind(workspace,input.customer_id,current.brand_id).first();
  if (!customerInJobBusiness) return complianceProblem('INVALID_FIELD', requestId);
  try {
    const result = await env.DB.prepare(`INSERT INTO accounting_job_billing_events
      (workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
      SELECT ?,?,?,?,?,?,? WHERE ${currentMembership}
        AND EXISTS (SELECT 1 FROM customers c
          JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
          WHERE c.workspace_id=? AND c.id=? AND a.brand_id=?)
        AND coalesce((SELECT max(version) FROM accounting_job_billing_events WHERE workspace_id=? AND job_id=?),0)=?
      RETURNING version`)
      .bind(workspace,id,expected+1,input.customer_id,auth.userId,input.reason.trim(),new Date().toISOString(),
        ...who,workspace,input.customer_id,current.brand_id,workspace,id,expected).first();
    if (!result) return complianceProblem('VERSION_CONFLICT', requestId);
    const saved = await billingCustomerState(env.DB, workspace, id);
    return saved ? respond(saved) : complianceProblem('OPERATION_UNCONFIRMED', requestId);
  } catch (error) {
    return complianceProblem(String(error).includes('JOB_BILLING_LINK_CONFLICT') ?
      'VERSION_CONFLICT' : complianceStorageProblem(error), requestId);
  }
}

/** Cross-workspace job list. Every row is gated by the caller's current,
 * approved membership in that row's workspace, including technician assignment. */
async function handleAllBusinessComplianceJobs(
  request:Request,env:Env,auth:Awaited<ReturnType<AuthenticationService['authenticateRequest']>> extends infer T ? Exclude<T,null> : never,requestId:string,
):Promise<Response>{
  if(request.method!=='GET')return new Response(null,{status:405});
  const params=new URL(request.url).searchParams;
  const pageParam=params.get('page'),pageSizeParam=params.get('page_size');
  const page=pageParam===null?1:Number(pageParam),pageSize=pageSizeParam===null?10:Number(pageSizeParam);
  const q=params.get('q')?.trim()??'',status=params.get('status'),archived=params.get('include_archived');
  if((pageParam!==null&&!/^[1-9][0-9]*$/.test(pageParam))||(pageSizeParam!==null&&!/^[1-9][0-9]*$/.test(pageSizeParam))||
    !Number.isSafeInteger(page)||page>1000000||!Number.isSafeInteger(pageSize)||pageSize>100||q.length>200||
    (status!==null&&!['DRAFT','OPEN','SCHEDULED','IN_PROGRESS','CANCELLED','COMPLETED'].includes(status))||(archived!==null&&archived!=='1'))
    return complianceProblem('INVALID_FIELD',requestId);
  const hasCustomer=await hasColumn(env.DB,'compliance_jobs','customer_name');
  const hasSite=await hasColumn(env.DB,'compliance_jobs','site_address');
  const hasEffectiveDetail=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail'").first());
  const hasArchive=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_archive_state'").first());
  const hasVisits=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_visit_events_no_update'").first());
  const hasManual=await hasColumn(env.DB,'compliance_jobs','workflow_kind');
  const hasProfiles=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
  const title=hasEffectiveDetail?'(SELECT d.title FROM job_effective_detail d WHERE d.primary_workspace_id=compliance_jobs.workspace_id AND d.job_id=compliance_jobs.id)':'compliance_jobs.title';
  const site=hasEffectiveDetail?'(SELECT d.site_address FROM job_effective_detail d WHERE d.primary_workspace_id=compliance_jobs.workspace_id AND d.job_id=compliance_jobs.id)':hasSite?'compliance_jobs.site_address':'NULL';
  const customer=hasCustomer?'compliance_jobs.customer_name':'NULL';
  const technician=hasProfiles
    ?`coalesce((SELECT p.display_name FROM workspace_technician_profiles p WHERE p.workspace_id=compliance_jobs.workspace_id AND p.user_id=compliance_jobs.assignee_id AND p.active=1),(SELECT display_name FROM users WHERE users.id=compliance_jobs.assignee_id))`
    :`(SELECT display_name FROM users WHERE users.id=compliance_jobs.assignee_id)`;
  const scheduled=hasVisits?`EXISTS(SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=compliance_jobs.workspace_id AND v.job_id=compliance_jobs.id
    AND v.status='SCHEDULED' AND NOT EXISTS(SELECT 1 FROM compliance_visit_events later WHERE later.workspace_id=v.workspace_id AND later.visit_id=v.visit_id AND later.version>v.version))`:'NULL';
  const archiveColumns=hasArchive?`(SELECT a.archived_at FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS archived_at,
    (SELECT a.archive_version FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS archive_version`:'NULL AS archived_at,0 AS archive_version';
  const archiveFilter=hasArchive&&archived!=='1'?`AND NOT EXISTS(SELECT 1 FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id AND a.archived_at IS NOT NULL)`:'';
  const rowScope=`EXISTS(SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=compliance_jobs.workspace_id AND wm.user_id=? AND im.provider_subject_id=? AND ${approvedMembership}
      AND (wm.role<>'technician' OR compliance_jobs.assignee_id=?))`;
  const where=`${rowScope} ${archiveFilter}
    AND (?='' OR instr(lower(compliance_jobs.id),lower(?))>0 OR instr(lower(coalesce(${title},'')),lower(?))>0 OR instr(lower(coalesce(${customer},'')),lower(?))>0 OR instr(lower(coalesce(${site},'')),lower(?))>0
      OR instr(lower(coalesce((SELECT w.name FROM workspaces w WHERE w.id=compliance_jobs.workspace_id),'')),lower(?))>0 OR instr(lower(coalesce(${technician},'')),lower(?))>0)
    AND (? IS NULL OR compliance_jobs.status=? OR (?='SCHEDULED' AND compliance_jobs.status='OPEN' AND ${scheduled})
      OR (?='IN_PROGRESS' AND compliance_jobs.status='OPEN' AND EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id)))`;
  const bindings=[auth.userId,auth.providerSubjectId,auth.userId,q,q,q,q,q,q,q,status,status,status,status];
  const total=await env.DB.prepare(`SELECT count(*) AS total FROM compliance_jobs WHERE ${where}`).bind(...bindings).first<number>('total')??0;
  const rows=await env.DB.prepare(`WITH page_jobs AS (
    SELECT compliance_jobs.workspace_id,compliance_jobs.id FROM compliance_jobs WHERE ${where}
    ),created_receipt AS (
    SELECT created.workspace_id,created.target_id,MIN(receipt.occurred_at) AS occurred_at
    FROM compliance_operations created JOIN compliance_receipts receipt ON receipt.operation_id=created.id
    JOIN page_jobs visible ON visible.workspace_id=created.workspace_id AND visible.id=created.target_id
    WHERE created.action='CREATE' GROUP BY created.workspace_id,created.target_id
    )
    SELECT compliance_jobs.id,compliance_jobs.workspace_id,
    (SELECT w.name FROM workspaces w WHERE w.id=compliance_jobs.workspace_id) AS business_name,
    compliance_jobs.job_type_id,compliance_jobs.policy_id${hasManual?',workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version':''},
    ${title} AS title,compliance_jobs.status,compliance_jobs.version,${archiveColumns},compliance_jobs.assignee_id,
    ${hasCustomer?'compliance_jobs.customer_name':'NULL AS customer_name'},${hasSite||hasEffectiveDetail?`${site} AS site_address`:'NULL AS site_address'},
    EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS started,
    ${scheduled} AS scheduled,${technician} AS technician,
    (SELECT max_bytes FROM compliance_photo_limits WHERE workspace_id=compliance_jobs.workspace_id) AS photo_cap,
    (SELECT count(DISTINCT storage_key) FROM compliance_evidence WHERE workspace_id=compliance_jobs.workspace_id AND job_id=compliance_jobs.id) AS photo_count
    FROM compliance_jobs LEFT JOIN created_receipt ON created_receipt.workspace_id=compliance_jobs.workspace_id AND created_receipt.target_id=compliance_jobs.id
    WHERE ${where}
    ORDER BY (created_receipt.occurred_at) IS NULL ASC,created_receipt.occurred_at DESC,
      compliance_jobs.id DESC LIMIT ? OFFSET ?`).bind(...bindings,...bindings,pageSize,(page-1)*pageSize).all<Job & {business_name:string}>();
  const dashboard=await env.DB.prepare(`SELECT
    sum(CASE WHEN compliance_jobs.status='OPEN' THEN 1 ELSE 0 END) AS open,
    sum(CASE WHEN compliance_jobs.status='OPEN' AND ${scheduled} THEN 1 ELSE 0 END) AS scheduled,
    sum(CASE WHEN compliance_jobs.status='OPEN' AND EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) THEN 1 ELSE 0 END) AS in_progress
    FROM compliance_jobs WHERE ${rowScope} ${archiveFilter}`)
    .bind(auth.userId,auth.providerSubjectId,auth.userId).first<{open:number|null;scheduled:number|null;in_progress:number|null}>();
  return Response.json({jobs:rows.results,page,page_size:pageSize,total_count:total,total_pages:Math.ceil(total/pageSize),
    dashboard_totals:{open:dashboard?.open??0,scheduled:dashboard?.scheduled??0,in_progress:dashboard?.in_progress??0}},
    {headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
}

/** Separate operational namespace, to preserve the existing demo /jobs route. */
export async function handleComplianceJobs(
  request: Request, env: Env, workspace: string | undefined, id: string | undefined,
  requestId: string, authentication: AuthenticationService, communicationClock = Date.now,
): Promise<Response> {
  const respond = (data: unknown,status = 200) => Response.json(data,{status,headers:{'X-Request-Id':requestId}});
  const auth = await authentication.authenticateRequest(env.DB,request,env);
  if (!auth) return complianceProblem('AUTHENTICATION_REQUIRED',requestId);
  // A participant signer may discover only the canonical job reference when
  // its own current assignment, membership and participation epoch agree.
  const hasPerformersTable=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_compliance_performing_technicians'").first());
  const participantSignerDiscovery=`EXISTS(SELECT 1 FROM cross_company_compliance_assignment_current da
    JOIN compliance_active_requirements dq ON dq.workspace_id=da.primary_workspace_id AND dq.job_id=da.job_id
      AND dq.occurrence_key=da.occurrence_key AND dq.revision_id=da.revision_id
    WHERE da.primary_workspace_id=j.workspace_id AND da.job_id=j.id AND da.state='ASSIGNED'
      AND da.responsible_workspace_id=wm.workspace_id AND p.participant_workspace_id=wm.workspace_id
      AND p.state='ACTIVE' AND p.share_version=da.share_version
      AND (EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants dg WHERE dg.assignment_id=da.assignment_id AND dg.user_id=wm.user_id)${hasPerformersTable?`
        OR EXISTS(SELECT 1 FROM cross_company_compliance_performing_technicians dp WHERE dp.assignment_id=da.assignment_id AND dp.technician_user_id=wm.user_id)`:''}))`;
  const participationParams = new URL(request.url).searchParams;
  if (!id && participationParams.get('view') === 'participation') {
    if (request.method !== 'GET') return new Response(null,{status:405});
    const actingWorkspace = participationParams.get('acting_workspace_id') ?? workspace ?? '';
    const pageText=participationParams.get('page')??'1',sizeText=participationParams.get('page_size')??'20';
    if (!isKey(actingWorkspace)||!/^([1-9][0-9]*)$/.test(pageText)||!/^([1-9][0-9]*)$/.test(sizeText)) return complianceProblem('INVALID_FIELD',requestId);
    const page=Number(pageText),pageSize=Number(sizeText);
    if(!Number.isSafeInteger(page)||page>1000000||!Number.isSafeInteger(pageSize)||pageSize>100) return complianceProblem('INVALID_FIELD',requestId);
    const discoveryMembership=await authorizeWorkspaceAccess(env.DB,actingWorkspace,auth);
    if(!discoveryMembership)return complianceProblem('ACTION_DENIED',requestId);
    const membership=`EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND ${approvedMembership}
        AND (wm.role<>'technician' OR j.assignee_id=wm.user_id OR ${participantSignerDiscovery}))`;
    const where=`p.state='ACTIVE' AND (p.primary_workspace_id=? OR p.participant_workspace_id=?) AND ${membership}`;
    const bindings=[actingWorkspace,actingWorkspace,actingWorkspace,auth.userId,auth.providerSubjectId];
    const total=await env.DB.prepare(`SELECT count(DISTINCT p.primary_workspace_id||':'||p.job_id) AS total
      FROM cross_company_participation p JOIN compliance_jobs j ON j.workspace_id=p.primary_workspace_id AND j.id=p.job_id
      WHERE ${where}`).bind(...bindings).first<number>('total')??0;
    const rows=await env.DB.prepare(`SELECT DISTINCT p.primary_workspace_id,p.job_id,j.status,j.version AS job_version
      FROM cross_company_participation p JOIN compliance_jobs j ON j.workspace_id=p.primary_workspace_id AND j.id=p.job_id
      WHERE ${where}
      ORDER BY p.primary_workspace_id,p.job_id LIMIT ? OFFSET ?`)
      .bind(...bindings,pageSize,(page-1)*pageSize).all();
    return Response.json({participations:rows.results,page,page_size:pageSize,total_count:total,total_pages:Math.ceil(total/pageSize)},
      {headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
  }
  if (id && participationParams.get('view') === 'participation') {
    const primaryWorkspaceId = workspace!;
    const action = participationParams.get('action');
    if (action !== null) {
      if (!['add','reactivate','revoke'].includes(action)) return complianceProblem('INVALID_FIELD',requestId);
      const participant = participationParams.get('participant_workspace_id') ?? '';
      const actingWorkspace = participationParams.get('acting_workspace_id') ?? primaryWorkspaceId;
      return handleCrossCompanyJobParticipation(request,env,actingWorkspace,primaryWorkspaceId,id,participant,
        action as 'add'|'reactivate'|'revoke',requestId,authentication);
    }
    if (request.method !== 'GET') return new Response(null,{status:405});
    const actingWorkspace = participationParams.get('acting_workspace_id') ?? primaryWorkspaceId;
    if (!isKey(actingWorkspace)) return complianceProblem('INVALID_FIELD',requestId);
    const actorMembership = await authorizeWorkspaceAccess(env.DB,actingWorkspace,auth);
    if (!actorMembership) return complianceProblem('ACTION_DENIED',requestId);
    const rows = await env.DB.prepare(`SELECT p.primary_workspace_id,p.job_id,
        CASE WHEN p.primary_workspace_id=? THEN p.participant_workspace_id ELSE p.primary_workspace_id END AS other_workspace_id,
        j.status,j.version AS job_version,p.state,p.share_version AS version
      FROM cross_company_participation p JOIN compliance_jobs j
        ON j.workspace_id=p.primary_workspace_id AND j.id=p.job_id
      WHERE p.primary_workspace_id=? AND p.job_id=? AND p.state='ACTIVE'
        AND (p.primary_workspace_id=? OR p.participant_workspace_id=?)
        AND EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
          JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND ${approvedMembership}
            AND (wm.role<>'technician' OR j.assignee_id=wm.user_id OR ${participantSignerDiscovery}))`)
      .bind(actingWorkspace,primaryWorkspaceId,id,actingWorkspace,actingWorkspace,actingWorkspace,auth.userId,auth.providerSubjectId)
      .all();
    return Response.json({participations:rows.results},{headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
  }
  if(id && participationParams.get('view')==='participant-compliance-list'){
    if(request.method!=='GET')return new Response(null,{status:405});
    const acting=participationParams.get('acting_workspace_id')??'';
    if(!workspace||!isKey(acting)||acting===workspace)return complianceProblem('INVALID_FIELD',requestId);
    const rows=await env.DB.prepare(`SELECT a.occurrence_key,a.revision_id FROM cross_company_compliance_assignment_current a
      JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
      JOIN cross_company_compliance_performing_technicians pt ON pt.assignment_id=a.assignment_id
      JOIN users performer ON performer.id=pt.technician_user_id AND performer.disabled=0
      JOIN workspace_memberships pm ON pm.workspace_id=a.responsible_workspace_id AND pm.user_id=pt.technician_user_id AND pm.membership_status='ACTIVE'
      JOIN workspace_memberships wm ON wm.workspace_id=a.responsible_workspace_id AND wm.user_id=?
      JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
      JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase' AND im.provider_subject_id=?
      JOIN compliance_jobs j ON j.workspace_id=a.primary_workspace_id AND j.id=a.job_id AND j.status='OPEN'
      JOIN compliance_active_requirements q ON q.workspace_id=a.primary_workspace_id AND q.job_id=a.job_id AND q.occurrence_key=a.occurrence_key AND q.revision_id=a.revision_id
      WHERE a.primary_workspace_id=? AND a.job_id=? AND a.responsible_workspace_id=? AND a.state='ASSIGNED' AND ${approvedMembership}
      AND (pm.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles ep WHERE ep.workspace_id=pm.workspace_id AND ep.user_id=pm.user_id AND ep.active=1))
      AND (wm.role IN ('owner_admin','super_admin') OR pt.technician_user_id=wm.user_id OR EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants sg WHERE sg.assignment_id=a.assignment_id AND sg.user_id=wm.user_id)) ORDER BY a.occurrence_key`)
      .bind(auth.userId,auth.providerSubjectId,workspace,id,acting).all();
    return Response.json({requirements:rows.results},{headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
  }
  // Participant access is deliberately a separate, occurrence-scoped projection.
  // Never return the primary business's job/customer/history detail here.
  if(id && participationParams.get('view')==='participant-compliance'){
    if(request.method!=='GET'&&request.method!=='PATCH')return new Response(null,{status:405});
    const acting=participationParams.get('acting_workspace_id')??'';
    const occurrence=participationParams.get('occurrence_key')??'';
    if(!workspace||!isKey(acting)||acting===workspace||!occurrence.trim()||occurrence.length>200)return complianceProblem('INVALID_FIELD',requestId);
    if(request.method==='PATCH'){
      const match=/^"([1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'');
      const key=request.headers.get('Idempotency-Key');
      const input=await request.json().catch(()=>null);
      if(!match||!key||!isKey(key)||!input||typeof input!=='object'||Array.isArray(input)||
        Object.keys(input).some(k=>!['expected_answer_version','answers'].includes(k))||
        !Number.isSafeInteger(input.expected_answer_version)||input.expected_answer_version<0||!input.answers||typeof input.answers!=='object'||Array.isArray(input.answers)||
        new TextEncoder().encode(JSON.stringify(input.answers)).length>65536)return complianceProblem('INVALID_FIELD',requestId);
      const version=Number(match[1]);
      const guard=`FROM cross_company_compliance_assignment_current a
        JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
        JOIN cross_company_compliance_performing_technicians pt ON pt.assignment_id=a.assignment_id AND pt.technician_user_id=?
        JOIN workspace_memberships wm ON wm.workspace_id=a.responsible_workspace_id AND wm.user_id=pt.technician_user_id
        JOIN users u ON u.id=wm.user_id AND u.disabled=0
        JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase' AND im.provider_subject_id=?
        LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=wm.workspace_id AND tp.user_id=wm.user_id AND tp.active=1
        JOIN workspaces w ON w.id=a.responsible_workspace_id
        JOIN compliance_jobs j ON j.workspace_id=a.primary_workspace_id AND j.id=a.job_id AND j.status='OPEN'
        LEFT JOIN job_effective_detail d ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id
        JOIN compliance_active_requirements q ON q.workspace_id=a.primary_workspace_id AND q.job_id=a.job_id AND q.occurrence_key=a.occurrence_key AND q.revision_id=a.revision_id
        WHERE a.primary_workspace_id=? AND a.job_id=? AND a.occurrence_key=? AND a.responsible_workspace_id=? AND a.state='ASSIGNED'
          AND ${approvedMembership} AND (wm.role='technician' OR tp.active=1)`;
      const binds=[auth.userId,auth.providerSubjectId,workspace,id,occurrence,acting];
      const current=await env.DB.prepare(`SELECT a.assignment_id,q.revision_id,j.version,COALESCE(d.title,j.title) AS title,j.customer_name,COALESCE(d.site_address,j.site_address) AS site_address,w.name AS business_name,
        COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),'')) AS technician_name ${guard}`)
        .bind(...binds).first<{assignment_id:string;revision_id:string;version:number;title:string;customer_name:string;site_address:string;business_name:string;technician_name:string|null}>();
      if(!current)return complianceProblem('RESOURCE_NOT_FOUND',requestId);
      if(current.version!==version)return complianceProblem('VERSION_CONFLICT',requestId);
      const op=await fingerprint([workspace,auth.userId,'SAVE',key]);
      const digest=await fingerprint([id,occurrence,version,input.expected_answer_version,JSON.stringify(input.answers)]);
      const prior=await env.DB.prepare(`SELECT o.fingerprint,a.version FROM compliance_operations o JOIN compliance_receipts r ON r.operation_id=o.id JOIN compliance_answers a ON a.operation_id=o.id WHERE o.id=? AND o.workspace_id=? AND o.actor_id=? AND EXISTS(SELECT 1 ${guard})`)
        .bind(op,workspace,auth.userId,...binds).first<{fingerprint:string;version:number}>();
      if(prior)return prior.fingerprint===digest?respond({answer_version:prior.version,operation_id:op}):complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId);
      const answerVersion=await env.DB.prepare(`SELECT coalesce(max(version),0) AS version FROM compliance_answers WHERE workspace_id=? AND job_id=? AND occurrence_key=?`).bind(workspace,id,occurrence).first<number>('version');
      if(answerVersion!==input.expected_answer_version)return complianceProblem('VERSION_CONFLICT',requestId);
      const schema=await env.DB.prepare(`SELECT f.field_key AS key,f.field_type AS type,f.required,f.choices_json,f.validation_json,f.visible_when_json,f.autofill_source FROM form_fields f JOIN form_sections s ON s.id=f.section_id AND s.workspace_id=f.workspace_id WHERE s.workspace_id=? AND s.revision_id=? ORDER BY s.display_order,f.display_order,f.id`)
        .bind(workspace,current.revision_id).all<{key:string;type:string;required:number;choices_json:string;validation_json:string;visible_when_json:string|null;autofill_source:string|null}>();
      const fields=schema.results.map(f=>({key:f.key,type:f.type,required:!!f.required,choices:JSON.parse(f.choices_json),validation:JSON.parse(f.validation_json),visible_when:f.visible_when_json?JSON.parse(f.visible_when_json):undefined,autofill_source:f.autofill_source??undefined}));
      if(fields.some(f=>['PHOTO','FILE','SIGNATURE','READONLY_AUTOFILL'].includes(f.type)&&Object.hasOwn(input.answers,f.key))||
        validateFormAnswers(fields,input.answers).some(error=>! /:( required| signature required| evidence required)$/.test(error)))return complianceProblem('INVALID_FIELD',requestId);
      const {answers,applicable}=applicableFormAnswers(fields,input.answers);
      const values:Record<string,string|null>={'job.id':id,'job.title':current.title,'customer.name':current.customer_name,'site.address':current.site_address,'business.name':current.business_name,'technician.name':current.technician_name};
      const trusted:Record<string,string>={};
      for(const f of applicable)if(f.type==='READONLY_AUTOFILL'&&f.autofill_source){const value=values[f.autofill_source];if(typeof value==='string'&&value.trim())trusted[f.key]=value.trim();}
      const resolved={...answers,...trusted};
      const present=Object.fromEntries(Object.entries(resolved).filter(([,v])=>v!==undefined&&v!==null&&!(typeof v==='string'&&!v.trim())&&!(Array.isArray(v)&&v.length===0)));
      if(validateFormAnswers(fields,present).some(error=>! /:( required| signature required| evidence required)$/.test(error)))return complianceProblem('INVALID_FIELD',requestId);
      const priorEv=input.expected_answer_version>0?await env.DB.prepare(`SELECT e.byte_length,e.digest,e.storage_key,
        COALESCE(u.media_type,(SELECT u2.media_type FROM compliance_uploads u2 WHERE u2.workspace_id=e.workspace_id AND u2.job_id=e.job_id AND u2.occurrence_key=e.occurrence_key AND u2.digest=e.digest LIMIT 1)) AS media_type
        FROM compliance_evidence e LEFT JOIN compliance_uploads u ON u.id=e.id AND u.workspace_id=e.workspace_id AND u.job_id=e.job_id AND u.occurrence_key=e.occurrence_key
        WHERE e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND e.answer_version=?`).bind(workspace,id,occurrence,input.expected_answer_version).all<{byte_length:number;digest:string;storage_key:string;media_type:string|null}>():{results:[]};
      try{
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
            SELECT ?,?,?,'SAVE',?,?,? WHERE EXISTS(SELECT 1 ${guard} AND a.assignment_id=? AND j.version=?
              AND w.name IS ? AND COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),'')) IS ?
              AND (SELECT coalesce(max(v.version),0) FROM compliance_answers v WHERE v.workspace_id=a.primary_workspace_id AND v.job_id=a.job_id AND v.occurrence_key=a.occurrence_key)=?)`)
            .bind(op,workspace,auth.userId,id,version,digest,...binds,current.assignment_id,version,current.business_name,current.technician_name,input.expected_answer_version),
          env.DB.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
            SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=?)`)
            .bind(workspace,id,occurrence,input.expected_answer_version+1,JSON.stringify(resolved),op,op,workspace,auth.userId),
          ...priorEv.results.flatMap((pe,index)=>{
            const newEvId=crypto.randomUUID();
            const evOp=`${op}:evidence:${index}`;
            return [
              env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
                SELECT ?,?,?,'EVIDENCE',?,?,? WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=?)`)
                .bind(evOp,workspace,auth.userId,id,version,digest,op,workspace,auth.userId),
              env.DB.prepare(`INSERT INTO compliance_evidence(id,workspace_id,job_id,occurrence_key,answer_version,byte_length,digest,storage_key,operation_id)
                SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=?)`)
                .bind(newEvId,workspace,id,occurrence,input.expected_answer_version+1,pe.byte_length,pe.digest,pe.storage_key,evOp,evOp,workspace,auth.userId),
              env.DB.prepare(`INSERT INTO compliance_uploads(id,workspace_id,job_id,occurrence_key,actor_id,job_version,answer_version,media_type,byte_length,digest)
                SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=?)`)
                .bind(newEvId,workspace,id,occurrence,auth.userId,version,input.expected_answer_version+1,pe.media_type??'image/png',pe.byte_length,pe.digest,evOp,workspace,auth.userId),
            ];
          }),
        ]);
        const saved=await env.DB.prepare(`SELECT a.version FROM compliance_answers a JOIN compliance_receipts r ON r.operation_id=a.operation_id WHERE a.operation_id=?`).bind(op).first<{version:number}>();
        return saved?respond({answer_version:saved.version,operation_id:op}):complianceProblem('OPERATION_UNCONFIRMED',requestId);
      }catch(error){return complianceProblem(complianceStorageProblem(error),requestId);}
    }
    const row=await env.DB.prepare(`SELECT q.occurrence_key,q.revision_id,q.required,d.title,j.version AS job_version,
      j.id AS job_id,COALESCE(jed.title,j.title) AS job_title,j.customer_name,COALESCE(jed.site_address,j.site_address) AS site_address,
      rw.name AS business_name,COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(performer.display_name),''),NULLIF(TRIM(performer.email),'')) AS technician_name,
      a.responsible_workspace_id,pt.technician_user_id AS performing_technician_user_id,
      coalesce(ans.version,0) AS answer_version,ans.answers_json,
      (SELECT json_group_array(json_object('id',ev.id,'answer_version',ev.answer_version,'byte_length',ev.byte_length,
        'media_type',(SELECT up.media_type FROM compliance_uploads up WHERE up.workspace_id=ev.workspace_id AND up.job_id=ev.job_id AND up.occurrence_key=ev.occurrence_key AND (up.id=ev.id OR up.digest=ev.digest) ORDER BY (up.id=ev.id) DESC LIMIT 1)))
       FROM compliance_evidence ev
       WHERE ev.workspace_id=q.workspace_id AND ev.job_id=q.job_id AND ev.occurrence_key=q.occurrence_key AND ev.answer_version=ans.version) AS evidence_json,
      EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants sg WHERE sg.assignment_id=a.assignment_id AND sg.user_id=?) AS may_sign,
      (SELECT json_group_array(json_object('key',f.field_key,'label',f.label,'type',f.field_type,'required',f.required,'autofill_source',f.autofill_source,
        'choices',json(f.choices_json),'visible_when',json(f.visible_when_json),'validation',json(f.validation_json)) ORDER BY sec.display_order,f.display_order,f.id)
        FROM form_sections sec JOIN form_fields f ON f.section_id=sec.id AND f.workspace_id=sec.workspace_id
        WHERE sec.workspace_id=q.workspace_id AND sec.revision_id=q.revision_id) AS fields_json
      FROM cross_company_compliance_assignment_current a
      JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
      JOIN cross_company_compliance_performing_technicians pt ON pt.assignment_id=a.assignment_id
      JOIN users performer ON performer.id=pt.technician_user_id AND performer.disabled=0
      JOIN workspace_memberships pm ON pm.workspace_id=a.responsible_workspace_id AND pm.user_id=pt.technician_user_id AND pm.membership_status='ACTIVE'
      LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=pm.workspace_id AND tp.user_id=pm.user_id AND tp.active=1
      JOIN workspaces rw ON rw.id=a.responsible_workspace_id
      JOIN workspace_memberships wm ON wm.workspace_id=a.responsible_workspace_id AND wm.user_id=?
      JOIN users actor ON actor.id=wm.user_id AND actor.disabled=0
      JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase' AND im.provider_subject_id=?
      JOIN compliance_jobs j ON j.workspace_id=a.primary_workspace_id AND j.id=a.job_id AND j.status='OPEN'
      LEFT JOIN job_effective_detail jed ON jed.primary_workspace_id=j.workspace_id AND jed.job_id=j.id
      JOIN compliance_active_requirements q ON q.workspace_id=a.primary_workspace_id AND q.job_id=a.job_id AND q.occurrence_key=a.occurrence_key AND q.revision_id=a.revision_id
      JOIN form_revisions rev ON rev.workspace_id=q.workspace_id AND rev.id=q.revision_id
      JOIN form_definitions d ON d.workspace_id=rev.workspace_id AND d.id=rev.form_definition_id
      LEFT JOIN compliance_answers ans ON ans.workspace_id=q.workspace_id AND ans.job_id=q.job_id AND ans.occurrence_key=q.occurrence_key AND ans.version=(SELECT max(v.version) FROM compliance_answers v WHERE v.workspace_id=q.workspace_id AND v.job_id=q.job_id AND v.occurrence_key=q.occurrence_key)
      WHERE a.primary_workspace_id=? AND a.job_id=? AND a.occurrence_key=? AND a.responsible_workspace_id=? AND a.state='ASSIGNED' AND ${approvedMembership}
        AND (pm.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles ep WHERE ep.workspace_id=pm.workspace_id AND ep.user_id=pm.user_id AND ep.active=1))
        AND (wm.role IN ('owner_admin','super_admin') OR pt.technician_user_id=wm.user_id OR EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants sg WHERE sg.assignment_id=a.assignment_id AND sg.user_id=wm.user_id))`)
      .bind(auth.userId,auth.userId,auth.providerSubjectId,workspace,id,occurrence,acting).first<{fields_json:string;answers_json:string|null;evidence_json:string;job_id:string;job_title:string;customer_name:string;site_address:string;business_name:string;technician_name:string|null}>();
    if(!row)return complianceProblem('RESOURCE_NOT_FOUND',requestId);
    const {fields_json,answers_json,evidence_json,job_id,job_title,customer_name,site_address,business_name,technician_name,...scope}=row;
    const fields=JSON.parse(fields_json) as Array<{key:string;type:string;autofill_source?:string}>;
    const autofillValues:Record<string,string|null>={'job.id':job_id,'job.title':job_title,'customer.name':customer_name,'site.address':site_address,'business.name':business_name,'technician.name':technician_name};
    const autofill:Record<string,string>={};
    for(const f of fields)if(f.type==='READONLY_AUTOFILL'&&f.autofill_source){const v=autofillValues[f.autofill_source];if(typeof v==='string'&&v.trim())autofill[f.key]=v.trim();}
    return Response.json({requirement:{...scope,fields,answers:JSON.parse(answers_json??'{}'),evidence:JSON.parse(evidence_json),autofill}},{headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
  }
  if(workspace===undefined)return handleAllBusinessComplianceJobs(request,env,auth,requestId);
  const member = await authorizeWorkspaceAccess(env.DB,workspace,auth);
  if (!member) return complianceProblem('ACTION_DENIED',requestId);
  const schema = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='view' AND name='compliance_completion_blockers'").first();
  if (!schema) return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
  const who = [workspace,auth.userId,auth.providerSubjectId,member.role];
  const view=new URL(request.url).searchParams.get('view');

  // Assignment is the cross-business compliance boundary: it pins one active
  // occurrence to its published revision and snapshots the participant techs
  // who may sign that exact revision. Older assignments remain immutable.
  if (id && view === 'compliance-responsibility') {
    if (!['owner_admin','super_admin'].includes(member.role)) return complianceProblem('ACTION_DENIED',requestId);
    const ready=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='cross_company_compliance_assignment_current'").first()) &&
      Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_compliance_signer_grants'").first()) &&
      Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_compliance_performing_technicians'").first());
    if(!ready)return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    if(request.method==='GET'){
      const rows=await env.DB.prepare(`SELECT a.occurrence_key,a.revision_id,a.assignment_version,a.responsible_workspace_id,a.state,
        (SELECT pt.technician_user_id FROM cross_company_compliance_performing_technicians pt WHERE pt.assignment_id=a.assignment_id) AS performing_technician_user_id,
        coalesce((SELECT json_group_array(g.user_id) FROM cross_company_compliance_signer_grants g WHERE g.assignment_id=a.assignment_id),'[]') AS granted_user_ids
        FROM cross_company_compliance_assignment_current a WHERE a.primary_workspace_id=? AND a.job_id=? ORDER BY a.occurrence_key`)
        .bind(workspace,id).all<{granted_user_ids:string}>();
      return respond({assignments:rows.results.map(row=>({...row,granted_user_ids:JSON.parse(row.granted_user_ids)}))});
    }
    if(request.method!=='POST')return new Response(null,{status:405});
    const expectedMatch=/^(?:"(0|[1-9][0-9]*)")$/.exec(request.headers.get('If-Match')??'');
    const input=await request.json().catch(()=>null);
    if(!expectedMatch||!input||typeof input!=='object'||Array.isArray(input)||
      Object.keys(input).some(key=>!['occurrence_key','responsible_workspace_id','performing_technician_user_id','user_ids','state'].includes(key))||
      typeof input.occurrence_key!=='string'||!input.occurrence_key.trim()||input.occurrence_key.length>200||!isKey(input.responsible_workspace_id)||!Array.isArray(input.user_ids)||input.user_ids.length>50||
      input.user_ids.some((value:unknown)=>!isKey(value))||new Set(input.user_ids).size!==input.user_ids.length||
      (input.state!==undefined&&input.state!=='ASSIGNED'&&input.state!=='REVOKED'))return complianceProblem('INVALID_FIELD',requestId);
    const expected=Number(expectedMatch[1]),state=input.state??'ASSIGNED';
    if(state==='ASSIGNED'&&!isKey(input.performing_technician_user_id))return complianceProblem('INVALID_FIELD',requestId);
    if(state==='REVOKED'&&input.performing_technician_user_id!=null)return complianceProblem('INVALID_FIELD',requestId);
    if(!Number.isSafeInteger(expected))return complianceProblem('VERSION_REQUIRED',requestId);
    if(state==='REVOKED'&&input.user_ids.length!==0)return complianceProblem('INVALID_FIELD',requestId);
    const requirement=await env.DB.prepare(`SELECT q.revision_id FROM compliance_active_requirements q
      JOIN compliance_jobs j ON j.workspace_id=q.workspace_id AND j.id=q.job_id
      WHERE q.workspace_id=? AND q.job_id=? AND q.occurrence_key=? AND j.status='OPEN'`)
      .bind(workspace,id,input.occurrence_key).first<{revision_id:string}>();
    if(!requirement)return complianceProblem('RESOURCE_NOT_FOUND',requestId);
    const current=await env.DB.prepare(`SELECT assignment_version FROM cross_company_compliance_assignment_current
      WHERE primary_workspace_id=? AND job_id=? AND occurrence_key=?`)
      .bind(workspace,id,input.occurrence_key).first<{assignment_version:number}>();
    if((current?.assignment_version??0)!==expected)return complianceProblem('VERSION_CONFLICT',requestId);
    let shareVersion=0;
    if(state==='ASSIGNED'&&input.responsible_workspace_id!==workspace){
      const share=await env.DB.prepare(`SELECT share_version FROM cross_company_participation WHERE primary_workspace_id=? AND job_id=?
        AND participant_workspace_id=? AND state='ACTIVE'`).bind(workspace,id,input.responsible_workspace_id).first<{share_version:number}>();
      if(!share)return complianceProblem('ACTION_DENIED',requestId);
      shareVersion=share.share_version;
      for(const userId of input.user_ids){
        const eligible=await env.DB.prepare(`SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id AND u.disabled=0
          LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=m.workspace_id AND tp.user_id=m.user_id
          WHERE m.workspace_id=? AND m.user_id=? AND m.membership_status='ACTIVE' AND (m.role='technician' OR tp.active=1)`)
          .bind(input.responsible_workspace_id,userId).first();
        if(!eligible)return complianceProblem('INVALID_FIELD',requestId);
      }
      if(input.responsible_workspace_id===workspace&&input.user_ids.length>0)return complianceProblem('INVALID_FIELD',requestId);
    }
    const assignmentId=crypto.randomUUID(),at=Date.now(),next=expected+1;
    const batch=[env.DB.prepare(`INSERT INTO cross_company_compliance_assignments
      (assignment_id,primary_workspace_id,job_id,occurrence_key,revision_id,assignment_version,share_version,responsible_workspace_id,signer_grant_user_ids_json,state,assigned_by_user_id,assigned_at_ms)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${currentMembership} AND coalesce((SELECT max(assignment_version) FROM cross_company_compliance_assignments
        WHERE primary_workspace_id=? AND job_id=? AND occurrence_key=?),0)=?
        AND (?<>'ASSIGNED' OR ?=? OR EXISTS(SELECT 1 FROM cross_company_participation p
          WHERE p.primary_workspace_id=? AND p.job_id=? AND p.participant_workspace_id=?
            AND p.state='ACTIVE' AND p.share_version=?))`)
      .bind(assignmentId,workspace,id,input.occurrence_key,requirement.revision_id,next,shareVersion,input.responsible_workspace_id,JSON.stringify(input.user_ids),state,auth.userId,at,...who,workspace,id,input.occurrence_key,expected,
        state,input.responsible_workspace_id,workspace,workspace,id,input.responsible_workspace_id,shareVersion)];
    if(state==='ASSIGNED')batch.push(env.DB.prepare(`INSERT INTO cross_company_compliance_performing_technicians
      (assignment_id,technician_user_id,assigned_by_user_id,assigned_at_ms) VALUES (?,?,?,?)`)
      .bind(assignmentId,input.performing_technician_user_id,auth.userId,at));
    if(state==='ASSIGNED'&&input.responsible_workspace_id!==workspace)for(const userId of input.user_ids)batch.push(env.DB.prepare(`INSERT INTO cross_company_compliance_signer_grants
      (assignment_id,user_id,granted_by_user_id,granted_at_ms) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM cross_company_compliance_assignments
        WHERE assignment_id=? AND state='ASSIGNED')`).bind(assignmentId,userId,auth.userId,at,assignmentId));
    let batchResults;
    try{batchResults=await env.DB.batch(batch);}catch(error){
      // A dependent insert may fail after the assignment CAS selected no row.
      // Classify only a proven competing version as a conflict; all other
      // failures retain their storage/uncertain classification.
      const latest=await env.DB.prepare(`SELECT assignment_version FROM cross_company_compliance_assignment_current
        WHERE primary_workspace_id=? AND job_id=? AND occurrence_key=?`).bind(workspace,id,input.occurrence_key).first<{assignment_version:number}>();
      if((latest?.assignment_version??0)!==expected)return complianceProblem('VERSION_CONFLICT',requestId);
      if(state==='ASSIGNED'&&input.responsible_workspace_id!==workspace){
        const latestShare=await env.DB.prepare(`SELECT share_version FROM cross_company_participation WHERE primary_workspace_id=? AND job_id=? AND participant_workspace_id=? AND state='ACTIVE'`)
          .bind(workspace,id,input.responsible_workspace_id).first<{share_version:number}>();
        if(latestShare?.share_version!==shareVersion)return complianceProblem('VERSION_CONFLICT',requestId);
      }
      return complianceProblem(complianceStorageProblem(error),requestId);
    }
    // The assignment is the CAS root. A zero-row guarded insert means another
    // writer won the race or the actor lost authority; dependent audit/grants
    // are in the same D1 batch and must not be reported as a successful write.
    if(batchResults[0]?.meta?.changes!==1)return complianceProblem('VERSION_CONFLICT',requestId);
    return respond({occurrence_key:input.occurrence_key,revision_id:requirement.revision_id,assignment_version:next,share_version:shareVersion,
      responsible_workspace_id:input.responsible_workspace_id,performing_technician_user_id:state==='ASSIGNED'?input.performing_technician_user_id:null,state,granted_user_ids:input.user_ids},201);
  }

  if (id && view === 'manual-declarations') {
    if (!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_job_manual_declarations'").first())
      return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    const job = await env.DB.prepare(`SELECT workflow_kind,status,assignee_id FROM compliance_jobs
      WHERE workspace_id=? AND id=? AND ${currentMembership}`).bind(workspace,id,...who).first<{workflow_kind:string;status:string;assignee_id:string|null}>();
    if (!job) return complianceProblem('RESOURCE_NOT_FOUND',requestId);
    if (job.workflow_kind !== 'MANUAL' || (request.method !== 'GET' && job.status !== 'OPEN')) return complianceProblem('ACTION_DENIED',requestId);
    if (member.role === 'technician' && job.assignee_id !== auth.userId) return complianceProblem('ACTION_DENIED',requestId);
    if (request.method === 'GET') {
      const rows = await env.DB.prepare(`SELECT d.id,d.version,d.third_party_name,d.organization,d.declaration,d.actor_id,d.occurred_at
        FROM compliance_job_manual_declarations d
        WHERE d.workspace_id=? AND d.job_id=? AND ${currentMembership}
          AND EXISTS(SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=d.workspace_id AND j.id=d.job_id
            AND j.workflow_kind='MANUAL' AND (?<>'technician' OR j.assignee_id=?))
        ORDER BY d.id,d.version`)
        .bind(workspace,id,...who,member.role,auth.userId).all();
      return respond({declarations:rows.results});
    }
    if (request.method !== 'POST' && request.method !== 'PUT') return new Response(null,{status:405});
    const input=await request.json().catch(()=>null);
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(k=>!['id','third_party_name','organization','declaration'].includes(k)) ||
        !isKey(input.id) || typeof input.third_party_name !== 'string' || !input.third_party_name.trim() || input.third_party_name.trim().length>200 ||
        (input.organization!==undefined && input.organization!==null && (typeof input.organization!=='string'||input.organization.trim().length>200)) ||
        typeof input.declaration!=='string' || !input.declaration.trim() || input.declaration.trim().length>4000)
      return complianceProblem('INVALID_FIELD',requestId);
    const expected=request.method==='POST'?0:Number((/^"(0|[1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'')??[])[1]);
    if (!Number.isSafeInteger(expected) || (request.method==='PUT' && (!request.headers.has('If-Match') || expected < 1)))
      return complianceProblem('VERSION_REQUIRED',requestId);
    const next=expected+1;
    try {
      const saved=await env.DB.prepare(`INSERT INTO compliance_job_manual_declarations
        (workspace_id,job_id,id,version,third_party_name,organization,declaration,actor_id,occurred_at)
        SELECT ?,?,?,?,?,?,?,?,? WHERE ${currentMembership}
          AND EXISTS(SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=? AND j.workflow_kind='MANUAL' AND j.status='OPEN'
            AND (?<>'technician' OR j.assignee_id=?))
          AND coalesce((SELECT max(version) FROM compliance_job_manual_declarations WHERE workspace_id=? AND job_id=? AND id=?),0)=?
        RETURNING id,version,third_party_name,organization,declaration,actor_id,occurred_at`)
        .bind(workspace,id,input.id,next,input.third_party_name.trim(),typeof input.organization==='string'&&input.organization.trim()?input.organization.trim():null,input.declaration.trim(),auth.userId,new Date().toISOString(),...who,workspace,id,member.role,auth.userId,workspace,id,input.id,expected).first();
      return saved ? respond(saved,request.method==='POST'?201:200) : complianceProblem('VERSION_CONFLICT',requestId);
    } catch (error) { return complianceProblem(complianceStorageProblem(error),requestId); }
  }

  if (!id && request.method==='GET' && view==='manual-baseline') {
    if (!['owner_admin','super_admin'].includes(member.role)) return complianceProblem('ACTION_DENIED',requestId);
    if (!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_manual_requirement_baselines'").first())
      return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    const url=new URL(request.url),brand=url.searchParams.get('brand_id'),context=url.searchParams.get('context_key')??'GENERAL';
    const baselineId=url.searchParams.get('baseline_id'),version=url.searchParams.get('version');
    if(!isKey(brand)||!isKey(context)||(baselineId!==null&&!isKey(baselineId))||(version!==null&&!/^(0|[1-9][0-9]*)$/.test(version)))return complianceProblem('INVALID_FIELD',requestId);
    const row=await env.DB.prepare(`SELECT id,brand_id,context_key,version,configured,approval_reference,reason,approved_by,approved_at
      FROM compliance_manual_requirement_baselines WHERE workspace_id=? AND brand_id=? AND context_key=? AND configured=1 AND sealed=1
        AND (? IS NULL OR (id=? AND version=?))
      ORDER BY version DESC LIMIT 1`).bind(workspace,brand,context,baselineId,baselineId,version===null?null:Number(version)).first<Record<string,unknown>>();
    if(!row)return respond({configured:false,brand_id:brand,context_key:context,version:0,revision_ids:[]});
    const forms=await env.DB.prepare(`SELECT revision_id FROM compliance_manual_baseline_forms WHERE workspace_id=? AND baseline_id=? ORDER BY occurrence_key`)
      .bind(workspace,row.id).all<{revision_id:string}>();
    return respond({...row,revision_ids:forms.results.map(x=>x.revision_id)});
  }

  if (!id && request.method==='GET' && view==='creation-options') {
    if (member.role==='technician') return complianceProblem('ACTION_DENIED',requestId);
    const billingCustomerRequired=Boolean(await billingStorageReady(env.DB));
    const rows=await env.DB.prepare(`SELECT t.id,t.name,t.brand_id,p.id AS current_policy_version_id,
      (SELECT json_group_array(l.form_type ORDER BY l.display_order,l.id) FROM job_type_required_forms l
       LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=t.workspace_id
       WHERE l.policy_version_id=p.id AND l.required=1 AND m.legacy_rule_id IS NULL) AS missing,
      (SELECT json_group_array(json_object('code',l.form_type,'title',d.title,'revision_id',r.id,
        'mapped',json(CASE WHEN r.id IS NULL THEN 'false' ELSE 'true' END)) ORDER BY l.display_order,l.id)
       FROM job_type_required_forms l
       LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=t.workspace_id
       LEFT JOIN form_revisions r ON r.workspace_id=t.workspace_id AND r.id=m.revision_id AND r.status='PUBLISHED'
       LEFT JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id AND d.brand_id=t.brand_id AND d.status='ACTIVE'
       WHERE l.policy_version_id=p.id AND l.required=1) AS required_forms,
      (SELECT json_group_array(json_object('code',l.form_type,'title',d.title,'revision_id',r.id,
        'mapped',json(CASE WHEN r.id IS NULL THEN 'false' ELSE 'true' END)) ORDER BY l.display_order,l.id)
       FROM job_type_required_forms l
       LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=t.workspace_id
       LEFT JOIN form_revisions r ON r.workspace_id=t.workspace_id AND r.id=m.revision_id AND r.status='PUBLISHED'
       LEFT JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id AND d.brand_id=t.brand_id AND d.status='ACTIVE'
       WHERE l.policy_version_id=p.id AND l.required=0) AS optional_forms
      FROM job_types t JOIN job_type_compliance_policies p ON p.id=t.current_policy_version_id AND p.job_type_id=t.id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND p.status='PUBLISHED' AND ${currentMembership}
      ORDER BY t.name,t.id`).bind(workspace,...who).all<{id:string;name:string;current_policy_version_id:string;missing:string;required_forms:string;optional_forms:string}>();
    return respond(rows.results.map(({missing,required_forms,optional_forms,...row})=>({...row,billing_customer_required:billingCustomerRequired,
      missing_mandatory_forms:JSON.parse(missing),required_forms:JSON.parse(required_forms),optional_forms:JSON.parse(optional_forms)})));
  }

  if (!id && request.method==='GET' && view==='technicians') {
    if (member.role==='technician') return complianceProblem('ACTION_DENIED',requestId);
    const hasProfiles = Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
    const rows=await env.DB.prepare(`SELECT u.id,${hasProfiles?"coalesce(p.display_name,u.display_name)":"u.display_name"} AS display_name FROM workspace_memberships m
      JOIN users u ON m.user_id=u.id ${hasProfiles?"LEFT JOIN workspace_technician_profiles p ON p.workspace_id=m.workspace_id AND p.user_id=m.user_id AND p.active=1":""}
      WHERE m.workspace_id=? AND m.membership_status='ACTIVE'
      AND u.disabled=0 AND (m.role='technician' ${hasProfiles?"OR p.user_id IS NOT NULL":"OR (m.role IN ('owner_admin','super_admin') AND m.user_id=? AND m.role=?)"})
      AND ${currentMembership} ORDER BY display_name,u.id`).bind(...(hasProfiles?[workspace,...who]:[workspace,auth.userId,member.role,...who])).all();
    return respond(rows.results);
  }

  if (id && request.method==='GET' && view==='form-options') {
    if (member.role==='technician') return complianceProblem('ACTION_DENIED',requestId);
    const explicitBrand=await hasColumn(env.DB,'compliance_jobs','brand_id');
    const brandExpr=explicitBrand?'coalesce(j.brand_id,t.brand_id)':'t.brand_id';
    const rows=await env.DB.prepare(`SELECT r.id,d.title,r.version,r.status,r.form_definition_id,r.approved_at,r.created_at FROM compliance_jobs j
      LEFT JOIN job_types t ON t.id=j.job_type_id AND t.workspace_id=j.workspace_id
      JOIN form_definitions d ON d.workspace_id=j.workspace_id AND d.brand_id=${brandExpr} AND d.status='ACTIVE'
      JOIN form_revisions r ON r.workspace_id=d.workspace_id AND r.form_definition_id=d.id AND r.status='PUBLISHED'
      WHERE j.workspace_id=? AND j.id=? AND j.status IN ('DRAFT','OPEN') AND ${currentMembership} ORDER BY d.title,d.id,COALESCE(r.approved_at,''),r.created_at,r.id`).bind(workspace,id,...who).all<Record<string, unknown>>();
    const revisionsByForm = new Map<unknown, Record<string, unknown>[]>();
    for (const row of rows.results) {
      const revisions = revisionsByForm.get(row.form_definition_id) ?? [];
      revisions.push(row);
      revisionsByForm.set(row.form_definition_id, revisions);
    }
    for (const revisions of revisionsByForm.values()) computeDisplayVersions(revisions);
    return respond(rows.results.map(({id,title,version,display_version}) => ({id,title,version,display_version})));
  }

  const action=new URL(request.url).searchParams.get('operation');
  if(!id && action==='SET_BASELINE') {
    if(member.role!=='super_admin')return complianceProblem('ACTION_DENIED',requestId);
    if(request.method!=='POST')return new Response(null,{status:405});
    if(!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_manual_requirement_baselines'").first())
      return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    const key=request.headers.get('Idempotency-Key'),match=/^"(0|[1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'');
    const body=await request.json().catch(()=>null) as Record<string,unknown>|null;
    if(!isKey(key)||!match||!body||Object.keys(body).some(k=>!['brand_id','context_key','revision_ids','approval_reference','reason'].includes(k))||
      !isKey(body.brand_id)||!isKey(body.context_key)||!Array.isArray(body.revision_ids)||body.revision_ids.length>100||
      !body.revision_ids.every(isKey)||new Set(body.revision_ids).size!==body.revision_ids.length||
      typeof body.approval_reference!=='string'||!body.approval_reference.trim()||body.approval_reference.trim().length>200||
      typeof body.reason!=='string'||!body.reason.trim()||body.reason.trim().length>500)return complianceProblem('INVALID_FIELD',requestId);
    const expected=Number(match[1]);if(!Number.isSafeInteger(expected))return complianceProblem('VERSION_REQUIRED',requestId);
    const brand=body.brand_id,context=body.context_key,revisionIds=body.revision_ids as string[],reason=body.reason.trim(),approval=body.approval_reference.trim();
    const operationId=await fingerprint([workspace,auth.userId,'SET_BASELINE',brand,context,key]);
    const digest=await fingerprint([expected,brand,context,revisionIds,approval,reason]);
    const reconcile=async()=>{
      const event=await env.DB.prepare(`SELECT e.id,e.version,e.fingerprint FROM compliance_manual_baseline_events e
        JOIN compliance_manual_requirement_baselines b ON b.workspace_id=e.workspace_id AND b.id=e.id AND b.sealed=1
        WHERE e.workspace_id=? AND e.actor_id=? AND e.operation_key=? AND e.brand_id=? AND e.context_key=? AND ${currentMembership}`)
        .bind(workspace,auth.userId,key,brand,context,...who).first<{id:string;version:number;fingerprint:string}>();
      if(!event)return null;
      return event.fingerprint===digest?respond({baseline_id:event.id,version:event.version,configured:true,revision_ids:revisionIds}):complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId);
    };
    try {
      const prior=await reconcile();if(prior)return prior;
      const current=await env.DB.prepare(`SELECT max(version) AS version FROM compliance_manual_requirement_baselines WHERE workspace_id=? AND brand_id=? AND context_key=?`)
        .bind(workspace,brand,context).first<number>('version')??0;
      if(current!==expected)return complianceProblem('VERSION_CONFLICT',requestId);
      if(revisionIds.length){
        const revisions=await env.DB.prepare(`SELECT count(*) AS count FROM form_revisions r JOIN form_definitions d
          ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id
          WHERE r.workspace_id=? AND r.status='PUBLISHED' AND d.published_revision_id=r.id AND d.brand_id=? AND d.status='ACTIVE' AND r.id IN (${revisionIds.map(()=>'?').join(',')})`)
          .bind(workspace,brand,...revisionIds).first<number>('count');
        if(revisions!==revisionIds.length)return complianceProblem('INVALID_FIELD',requestId);
      }
      const id=crypto.randomUUID(),version=expected+1,now=new Date().toISOString();
      const writes:any[]=[env.DB.prepare(`INSERT INTO compliance_manual_requirement_baselines
        (id,workspace_id,brand_id,context_key,version,configured,sealed,approval_reference,reason,approved_by,approved_at,created_by,created_at)
        SELECT ?,?,?,?,?,1,0,?,?,?,?,?,? WHERE ${currentMembership}`)
        .bind(id,workspace,brand,context,version,approval,reason,auth.userId,now,auth.userId,now,...who),
        env.DB.prepare(`INSERT INTO compliance_manual_baseline_events(id,workspace_id,brand_id,context_key,version,actor_id,operation_key,fingerprint,reason,approval_reference,occurred_at)
          SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${currentMembership}`)
          .bind(id,workspace,brand,context,version,auth.userId,key,digest,reason,approval,now,...who)];
      for(const [index,revision] of revisionIds.entries())writes.push(env.DB.prepare(`INSERT INTO compliance_manual_baseline_forms(workspace_id,baseline_id,occurrence_key,revision_id)
        SELECT ?,?,?,r.id FROM form_revisions r JOIN form_definitions d
          ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id
        WHERE r.workspace_id=? AND r.id=? AND r.status='PUBLISHED'
          AND d.published_revision_id=r.id AND d.brand_id=? AND d.status='ACTIVE'`)
        .bind(workspace,id,`mandatory:${index+1}`,workspace,revision,brand));
      // The D1 batch is atomic: create an unsealed version, its approval event
      // and all revision rows, then seal only if every selected revision still
      // satisfies the published/current/active eligibility at commit time.
      writes.push(env.DB.prepare(`UPDATE compliance_manual_requirement_baselines SET sealed=1
        WHERE workspace_id=? AND id=? AND sealed=0
          AND (SELECT count(*) FROM compliance_manual_baseline_forms b
            JOIN form_revisions r ON r.workspace_id=b.workspace_id AND r.id=b.revision_id
            JOIN form_definitions d ON d.workspace_id=r.workspace_id AND d.id=r.form_definition_id
            WHERE b.workspace_id=? AND b.baseline_id=? AND r.status='PUBLISHED'
              AND d.published_revision_id=r.id AND d.brand_id=? AND d.status='ACTIVE')=?`)
        .bind(workspace,id,workspace,id,brand,revisionIds.length));
      // Abort the entire D1 batch if commit-time sealing did not succeed so no
      // unsealed baseline, partial form rows, or approval event can commit.
      writes.push(env.DB.prepare(`INSERT INTO compliance_manual_baseline_events
        (id,workspace_id,brand_id,context_key,version,actor_id,operation_key,fingerprint,reason,approval_reference,occurred_at)
        SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
        WHERE NOT EXISTS(SELECT 1 FROM compliance_manual_requirement_baselines WHERE workspace_id=? AND id=? AND sealed=1)`)
        .bind(workspace,id));
      const results=await env.DB.batch(writes);
      const sealed=results[results.length-2].meta.changes;
      if(sealed!==1)return complianceProblem('INVALID_FIELD',requestId);
      return await reconcile()??complianceProblem('OPERATION_UNCONFIRMED',requestId);
    } catch(error) {try{return await reconcile()??complianceProblem(complianceStorageProblem(error),requestId);}catch{return complianceProblem('OPERATION_UNCONFIRMED',requestId);}}
  }
  if (id && action) {
    if (member.role==='technician') return complianceProblem('ACTION_DENIED',requestId);
    if (!['ASSIGN','CANCEL','ADD','OPEN'].includes(action)) return complianceProblem('INVALID_FIELD',requestId);
    const key=request.headers.get('Idempotency-Key');
    if (!isKey(key)) return complianceProblem('INVALID_FIELD',requestId);
    const op=await fingerprint([workspace,auth.userId,id,action,key]);
    const ledgerAction=action==='OPEN'?'ASSIGN':action;
    const receipt=()=>env.DB.prepare(`SELECT o.fingerprint FROM compliance_operations o
      JOIN compliance_receipts r ON r.operation_id=o.id WHERE o.id=? AND ${currentMembership}`).bind(op,...who).first<{fingerprint:string}>();
    if (request.method==='GET') return await receipt()?respond({operation_id:op}):complianceProblem('RESOURCE_NOT_FOUND',requestId);
    if (request.method!=='POST') return new Response(null,{status:405});
    const match=/^"([1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'');
    if (!match) return complianceProblem('VERSION_REQUIRED',requestId);
    const version=Number(match[1]);
    const input=await request.json().catch(()=>null) as Record<string,unknown>|null;
    if (!Number.isSafeInteger(version)||!input||typeof input!=='object'||Array.isArray(input)) return complianceProblem('INVALID_FIELD',requestId);
    const fields=action==='ASSIGN'?['assignee_id']:action==='ADD'?['revision_id','occurrence_key','reason','required']:[];
    if (Object.keys(input).length!==fields.length||fields.some(k=>!Object.hasOwn(input,k))) return complianceProblem('INVALID_FIELD',requestId);
    if (action==='ASSIGN'&&input.assignee_id!==null&&!isKey(input.assignee_id)) return complianceProblem('INVALID_FIELD',requestId);
    if (action==='ASSIGN'&&isKey(input.assignee_id)&&!await eligibleJobAssignee(env.DB,workspace,input.assignee_id,auth.userId,member.role))
      return complianceProblem('ASSIGNEE_INELIGIBLE',requestId);
    if (action==='ADD'&&(!isKey(input.revision_id)||typeof input.occurrence_key!=='string'||!input.occurrence_key.trim()||input.occurrence_key.length>200||
      typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1000||typeof input.required!=='boolean')) return complianceProblem('INVALID_FIELD',requestId);
    if (action==='ADD' && await hasColumn(env.DB,'compliance_jobs','workflow_kind')) {
      const target=await env.DB.prepare('SELECT workflow_kind FROM compliance_jobs WHERE workspace_id=? AND id=?').bind(workspace,id).first<{workflow_kind:string}>();
      if(target?.workflow_kind==='MANUAL' && input.required!==true)return complianceProblem('INVALID_FIELD',requestId);
    }
    const digest=await fingerprint([version,...fields.map(k=>input[k])]);
    const reconcile=async()=>{
      const saved=await receipt();
      return saved?(saved.fingerprint===digest?respond({operation_id:op}):complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId)):null;
    };
    try {
      const prior=await reconcile();
      if (prior) return prior;
      const hasManualJobSchema=await hasColumn(env.DB,'compliance_jobs','workflow_kind');
      const manualColumns=hasManualJobSchema?',workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version':'';
      const job=await env.DB.prepare(`SELECT status,version${manualColumns} FROM compliance_jobs WHERE workspace_id=? AND id=? AND ${currentMembership}`).bind(workspace,id,...who).first<Job>();
      if (!job) return complianceProblem('RESOURCE_NOT_FOUND',requestId);
      if (action==='OPEN') {
        if(job.status!=='DRAFT')return complianceProblem('JOB_STATE_CONFLICT',requestId);
      } else if (action==='ADD' && job.workflow_kind==='MANUAL') {
        if(!['DRAFT','OPEN'].includes(job.status))return complianceProblem('JOB_STATE_CONFLICT',requestId);
      } else if(job.status!=='OPEN') return complianceProblem('JOB_STATE_CONFLICT',requestId);
      if (job.version!==version) return complianceProblem('VERSION_CONFLICT',requestId);
      if(action==='ADD'&&job.workflow_kind==='MANUAL'&&
        typeof input.occurrence_key==='string'&&input.occurrence_key.startsWith('manual-extra:')) {
        const duplicate=job.manual_baseline_id
          ?await env.DB.prepare(`SELECT 1 FROM compliance_manual_baseline_forms f
              JOIN compliance_manual_requirement_baselines b ON b.workspace_id=f.workspace_id AND b.id=f.baseline_id
              WHERE f.workspace_id=? AND f.baseline_id=? AND f.revision_id=? AND b.version=? AND b.brand_id=? AND b.context_key=?
                AND b.configured=1 AND b.sealed=1 LIMIT 1`)
            .bind(workspace,job.manual_baseline_id,input.revision_id,job.manual_baseline_version,job.brand_id,job.manual_context).first()
          :await env.DB.prepare(`SELECT 1 FROM compliance_manual_baseline_forms f
              JOIN compliance_manual_requirement_baselines b ON b.workspace_id=f.workspace_id AND b.id=f.baseline_id
              WHERE b.workspace_id=? AND b.brand_id=? AND b.context_key=? AND b.configured=1 AND b.sealed=1
                AND b.version=(SELECT max(latest.version) FROM compliance_manual_requirement_baselines latest
                  WHERE latest.workspace_id=b.workspace_id AND latest.brand_id=b.brand_id AND latest.context_key=b.context_key
                    AND latest.configured=1 AND latest.sealed=1)
                AND f.revision_id=? LIMIT 1`)
            .bind(workspace,job.brand_id,job.manual_context,input.revision_id).first();
        if(duplicate)return complianceProblem('INVALID_FIELD',requestId);
      }
      let openBaseline:{id:string;version:number}|null=null;
      if(action==='OPEN'&&job.workflow_kind==='MANUAL'){
        const query=job.manual_baseline_id
          ?env.DB.prepare(`SELECT id,version FROM compliance_manual_requirement_baselines WHERE workspace_id=? AND id=? AND version=?
            AND brand_id=? AND context_key=? AND configured=1 AND sealed=1`)
            .bind(workspace,job.manual_baseline_id,job.manual_baseline_version,job.brand_id,job.manual_context)
          :env.DB.prepare(`SELECT id,version FROM compliance_manual_requirement_baselines WHERE workspace_id=? AND brand_id=? AND context_key=?
            AND configured=1 AND sealed=1 ORDER BY version DESC LIMIT 1`)
            .bind(workspace,job.brand_id,job.manual_context);
        openBaseline=await query.first<{id:string;version:number}>()??null;
        if(!openBaseline)return complianceProblem('JOB_STATE_CONFLICT',requestId);
      }
      const hasVisitEvents=action==='ASSIGN' && await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_visit_events'").first();
      const assignmentGuard=hasVisitEvents?`AND NOT EXISTS (
        SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=? AND v.job_id=?
        AND v.status='SCHEDULED' AND v.technician_id IS NOT ?
        AND NOT EXISTS(SELECT 1 FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id AND h.version>v.version)
      )`:'';
      const write=action==='ADD'?env.DB.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
        VALUES(?,?,?,?,'ADDITIONAL',?,?,?)`).bind(workspace,id,input.occurrence_key,input.revision_id,Number(input.required),input.reason,op):
        action==='OPEN'&&job.workflow_kind==='MANUAL'?env.DB.prepare(`UPDATE compliance_jobs SET operation_id=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        status='OPEN',manual_baseline_id=?,manual_baseline_version=? WHERE workspace_id=? AND id=? AND status='DRAFT'
          AND EXISTS(SELECT 1 FROM compliance_operations WHERE compliance_operations.id=?)`)
          .bind(op,openBaseline!.id,openBaseline!.version,workspace,id,op):
        env.DB.prepare(`UPDATE compliance_jobs SET operation_id=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        status=CASE WHEN ?='CANCEL' THEN 'CANCELLED' WHEN ?='OPEN' THEN 'OPEN' ELSE status END,assignee_id=CASE WHEN ?='ASSIGN' THEN ? ELSE assignee_id END
        WHERE workspace_id=? AND id=? AND (?<>'OPEN' OR status='DRAFT') AND EXISTS(SELECT 1 FROM compliance_operations WHERE compliance_operations.id=?)`).bind(op,action,action,action,input.assignee_id??null,workspace,id,action,op);
      const batchWrites=[env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
        SELECT ?,?,?,?,?,?,? WHERE ${currentMembership} ${assignmentGuard}`)
        .bind(op,workspace,auth.userId,ledgerAction,id,version,digest,...who,...(hasVisitEvents?[workspace,id,input.assignee_id]:[]))];
      if(action==='OPEN' && job.workflow_kind==='MANUAL') {
        const hasManualBaseline=await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_manual_baseline_forms'").first();
        if(!hasManualBaseline)return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
        // Materialize the selected immutable snapshot before the job update
        // consumes the pending ASSIGN operation receipt. The job update then
        // pins that exact baseline; D1 batch makes the sequence atomic.
        batchWrites.push(env.DB.prepare(`INSERT INTO compliance_requirements
          (workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
          SELECT ?,j.id,'manual-baseline:'||f.occurrence_key,f.revision_id,'CATALOG',1,
            'Pinned manual baseline v'||?,?
          FROM compliance_jobs j JOIN compliance_manual_baseline_forms f
            ON f.workspace_id=j.workspace_id AND f.baseline_id=?
          WHERE j.workspace_id=? AND j.id=? AND j.workflow_kind='MANUAL' AND j.status='DRAFT'
            AND (j.manual_baseline_id IS NULL OR j.manual_baseline_id=?)`)
          .bind(workspace,openBaseline!.version,op,openBaseline!.id,workspace,id,openBaseline!.id));
        batchWrites.push(write);
        batchWrites.push(env.DB.prepare(`INSERT INTO compliance_manual_job_events
          (workspace_id,job_id,operation_id,actor_id,event_type,previous_status,new_status,version,occurred_at)
          SELECT ?,j.id,?, ?, 'OPEN','DRAFT','OPEN',j.version,?
          FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=? AND j.workflow_kind='MANUAL'
            AND j.status='OPEN' AND j.operation_id=?`)
          .bind(workspace,op,auth.userId,new Date().toISOString(),workspace,id,op));
      } else batchWrites.push(write);
      if(action==='CANCEL'){
        if (await communicationStorageReady(env.DB)) {
          batchWrites.push(...cancelQueuedReminders(env.DB, workspace, id, communicationClock(),
            "EXISTS (SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=? AND operation_id=? AND status='CANCELLED')",
            [workspace, id, op]));
        }
        const hasVisits=await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_visit_events'").first();
        if(hasVisits){
          batchWrites.push(env.DB.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
            SELECT v.workspace_id,v.visit_id,v.version+1,v.job_id,v.technician_id,v.starts_at,v.duration_minutes,'CANCELLED','Job cancelled',?,? || ':' || v.visit_id
            FROM compliance_visit_events v
            WHERE v.workspace_id=? AND v.job_id=? AND v.status='SCHEDULED'
              AND v.version=(SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)
              AND EXISTS(SELECT 1 FROM compliance_operations WHERE id=?)`)
            .bind(auth.userId,op,workspace,id,op));
        }
      }
      const batchResults=await env.DB.batch(batchWrites);
      const operation=batchResults[0];
      if(hasVisitEvents && !operation.meta.changes) {
        const stillAuthorized=await env.DB.prepare(`SELECT 1 WHERE ${currentMembership}`).bind(...who).first();
        return complianceProblem(stillAuthorized?'SCHEDULED_VISIT_ASSIGNMENT_CONFLICT':'ACTION_DENIED',requestId);
      }
      if(action==='OPEN') {
        const saved=await reconcile();
        if(saved) return respond({job_id:id,operation_id:op,status:'OPEN',version:version+1});
        return complianceProblem('OPERATION_UNCONFIRMED',requestId);
      }
      return await reconcile()??complianceProblem('OPERATION_UNCONFIRMED',requestId);
    } catch(error) {
      console.error('JOB_ACTION_DEBUG',error);
      try{return await reconcile()??complianceProblem(complianceStorageProblem(error),requestId);}
      catch{return complianceProblem('OPERATION_UNCONFIRMED',requestId);}
    }
  }

  if (id && request.method === 'PATCH') {
    const key = request.headers.get('Idempotency-Key');
    const match = /^"([1-9][0-9]*)"$/.exec(request.headers.get('If-Match') ?? '');
    if (!match) return complianceProblem('VERSION_REQUIRED',requestId);
    const version = Number(match[1]);
    let input: unknown;
    try { input = await request.json(); } catch { return complianceProblem('INVALID_FIELD',requestId); }
    if (!isKey(key) || !Number.isSafeInteger(version) || !input || typeof input !== 'object' || Array.isArray(input)) {
      return complianceProblem('INVALID_FIELD',requestId);
    }
    if (Object.keys(input).some(k=>!['occurrence_key','expected_answer_version','answers'].includes(k))) return complianceProblem('INVALID_FIELD',requestId);
    const {occurrence_key, expected_answer_version, answers} = input as Record<string,unknown>;
    if (typeof occurrence_key !== 'string' || !occurrence_key.trim() || occurrence_key.length > 200 ||
      typeof expected_answer_version !== 'number' || !Number.isSafeInteger(expected_answer_version) || expected_answer_version < 0 ||
      !answers || typeof answers !== 'object' || Array.isArray(answers)) return complianceProblem('INVALID_FIELD',requestId);
    const serialized = JSON.stringify(answers);
    if (new TextEncoder().encode(serialized).length > 65536) return complianceProblem('INVALID_FIELD',requestId);
    const job = await env.DB.prepare(`SELECT j.version,j.status,q.revision_id FROM compliance_jobs j JOIN compliance_active_requirements q
      ON q.workspace_id=j.workspace_id AND q.job_id=j.id WHERE j.workspace_id=? AND j.id=? AND q.occurrence_key=?
      AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}`)
      .bind(workspace,id,occurrence_key,member.role,auth.userId,...who).first<{version:number;status:string;revision_id:string}>();
    if (!job) return complianceProblem('RESOURCE_NOT_FOUND',requestId);
    const operationId = await fingerprint([workspace,auth.userId,'SAVE',key]);
    const digest = await fingerprint([id,occurrence_key,version,expected_answer_version,serialized]);
    const next = expected_answer_version+1;
    const currentAnswerVersion = () => env.DB.prepare(`SELECT coalesce(max(a.version),0) AS version
      FROM compliance_jobs j LEFT JOIN compliance_answers a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.occurrence_key=?
      WHERE j.workspace_id=? AND j.id=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership} GROUP BY j.id`)
      .bind(occurrence_key,workspace,id,member.role,auth.userId,...who).first<number>('version');
    const reconcile = async () => {
      const prior = await env.DB.prepare(`SELECT o.fingerprint,a.version FROM compliance_operations o
        JOIN compliance_receipts r ON r.operation_id=o.id
        JOIN compliance_answers a ON a.operation_id=o.id
        WHERE o.id=? AND o.workspace_id=? AND o.actor_id=? AND ${currentMembership}`)
        .bind(operationId,workspace,auth.userId,...who).first<{fingerprint:string;version:number}>();
      if (!prior) return null;
      return prior.fingerprint === digest ? respond({answer_version:prior.version,operation_id:operationId})
        : complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId);
    };
    try {
      const prior = await reconcile();
      if (prior) return prior;
      if (job.status !== 'OPEN') return complianceProblem('JOB_STATE_CONFLICT',requestId);
      if (job.version !== version) return complianceProblem('VERSION_CONFLICT',requestId);
      if (await currentAnswerVersion() !== expected_answer_version) return complianceProblem('VERSION_CONFLICT',requestId);
      type Field = Parameters<typeof validateFormAnswers>[0][number] & {autofill_source?: string};
      const schemaRows = await env.DB.prepare(`SELECT f.field_key AS key,f.field_type AS type,f.required,f.choices_json,f.validation_json,f.visible_when_json,f.autofill_source
        FROM form_fields f JOIN form_sections s ON s.id=f.section_id AND s.workspace_id=f.workspace_id
        WHERE s.workspace_id=? AND s.revision_id=? ORDER BY s.display_order,f.display_order,f.id`)
        .bind(workspace,job.revision_id).all<{key:string;type:string;required:number;choices_json:string;validation_json:string;visible_when_json:string|null;autofill_source:string|null}>();
      const supplied = answers as Record<string,unknown>;
      const fields: Field[] = schemaRows.results.map(row => ({
        key:row.key,type:row.type,required:!!row.required,choices:JSON.parse(row.choices_json),
        validation:JSON.parse(row.validation_json),visible_when:row.visible_when_json ? JSON.parse(row.visible_when_json) : undefined,
        autofill_source: row.autofill_source || undefined,
      }));
      if (fields.some(f => ['PHOTO','FILE','SIGNATURE','READONLY_AUTOFILL'].includes(f.type) && Object.hasOwn(supplied,f.key)) ||
        validateFormAnswers(fields,supplied).some(error => !/:( required| signature required| evidence required)$/.test(error))) {
        return complianceProblem('INVALID_FIELD',requestId);
      }

      const { answers: visibleSupplied, applicable } = applicableFormAnswers(fields, supplied);
      const autofillFields = applicable.filter(f => f.type === 'READONLY_AUTOFILL' && f.autofill_source);
      const trustedAutofill: Record<string, string> = {};
      if (autofillFields.length > 0) {
        const hasEffectiveDetail = Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail'").first());
        const hasTechProfiles = Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
        const jobRecord = await env.DB.prepare(`
          SELECT j.id AS job_id, ${hasEffectiveDetail ? 'COALESCE(d.title,j.title)' : 'j.title'} AS job_title,
                 j.customer_name, ${hasEffectiveDetail ? 'COALESCE(d.site_address,j.site_address)' : 'j.site_address'} AS site_address,
                 w.name AS business_name,
                 ${hasTechProfiles ? "COALESCE(NULLIF(TRIM(tp.display_name), ''), NULLIF(TRIM(u.display_name), ''), NULLIF(TRIM(u.email), ''))" : "COALESCE(NULLIF(TRIM(u.display_name), ''), NULLIF(TRIM(u.email), ''))"} AS tech_name,
                 u.email AS tech_email
          FROM compliance_jobs j
          ${hasEffectiveDetail ? 'LEFT JOIN job_effective_detail d ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id' : ''}
          JOIN workspaces w ON w.id = j.workspace_id
          LEFT JOIN users u ON u.id = j.assignee_id
          ${hasTechProfiles ? 'LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id = j.workspace_id AND tp.user_id = j.assignee_id AND tp.active = 1' : ''}
          WHERE j.workspace_id = ? AND j.id = ?
        `).bind(workspace, id).first<{
          job_id: string;
          job_title: string;
          customer_name: string;
          site_address: string;
          business_name: string | null;
          tech_name: string | null;
          tech_email: string | null;
        }>();

        for (const f of autofillFields) {
          let val: string | null = null;
          if (jobRecord) {
            switch (f.autofill_source) {
              case 'job.id': val = jobRecord.job_id || null; break;
              case 'job.title': val = jobRecord.job_title || null; break;
              case 'customer.name': val = jobRecord.customer_name || null; break;
              case 'site.address': val = jobRecord.site_address || null; break;
              case 'business.name': val = jobRecord.business_name || null; break;
              case 'technician.name': val = jobRecord.tech_name || jobRecord.tech_email || null; break;
            }
          }
          if (typeof val === 'string' && val.trim().length > 0) {
            trustedAutofill[f.key] = val.trim();
          }
        }
      }
      const resolvedAnswers = { ...visibleSupplied, ...trustedAutofill };
      // A draft may be incomplete. Validate every nonblank value (including
      // trusted values) while allowing required fields to remain unanswered.
      const presentAnswers = Object.fromEntries(Object.entries(resolvedAnswers).filter(([, value]) =>
        value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '') && !(Array.isArray(value) && value.length === 0)));
      const presentValidation = validateFormAnswers(fields, presentAnswers).filter(error =>
        !/:( required| signature required| evidence required)$/.test(error));
      if (presentValidation.length) {
        return complianceProblem('INVALID_FIELD',requestId);
      }

      let carryWrites: any[] = [];
      if (expected_answer_version > 0) {
        const carryForwardTrigger = await env.DB.prepare(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='compliance_evidence_guard'"
        ).first<{ sql: string | null }>();
        if (carryForwardTrigger?.sql?.includes('DISTINCT')) {
          const priorEv = await env.DB.prepare(`SELECT e.id,e.byte_length,e.digest,e.storage_key,u.media_type
            FROM compliance_evidence e
            LEFT JOIN compliance_uploads u ON u.id=e.id AND u.workspace_id=e.workspace_id AND u.job_id=e.job_id AND u.occurrence_key=e.occurrence_key
            JOIN compliance_receipts r ON r.operation_id=e.operation_id
            WHERE e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND e.answer_version=?`)
            .bind(workspace,id,occurrence_key,expected_answer_version).all<{id:string;byte_length:number;digest:string;storage_key:string;media_type:string|null}>();
          for (const pe of priorEv.results) {
            const newEvId = crypto.randomUUID();
            let mediaType=pe.media_type;
            if(!mediaType){
              const limit=await env.DB.prepare('SELECT max_bytes FROM compliance_photo_limits WHERE workspace_id=?').bind(workspace).first<{max_bytes:number}>();
              const object=await env.PRIVATE_EVIDENCE?.get(pe.storage_key);
              if(!limit||!object)throw new Error('Legacy evidence media could not be verified');
              const bytes=new Uint8Array(await object.arrayBuffer());
              if(bytes.byteLength!==pe.byte_length||await photoDigest(bytes)!==pe.digest)throw new Error('Legacy evidence integrity check failed');
              mediaType=detectPhotoMediaType(bytes,limit.max_bytes);
              if(!mediaType)throw new Error('Legacy evidence media is not a supported validated image');
            }
            carryWrites.push(
              env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
                VALUES(?,?,?,'EVIDENCE',?,?,?)`).bind(newEvId,workspace,auth.userId,id,version,pe.digest),
              env.DB.prepare('INSERT INTO compliance_evidence VALUES(?,?,?,?,?,?,?,?,?)').bind(newEvId,workspace,id,occurrence_key,next,pe.byte_length,pe.digest,pe.storage_key,newEvId),
              env.DB.prepare(`INSERT INTO compliance_uploads(id,workspace_id,job_id,occurrence_key,actor_id,job_version,answer_version,media_type,byte_length,digest)
                VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(newEvId,workspace,id,occurrence_key,auth.userId,version,next,mediaType,pe.byte_length,pe.digest)
            );
          }
        }
      }

      const saveBatch = [
        env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
          SELECT ?,?,?,'SAVE',?,?,? WHERE ${currentMembership}`).bind(operationId,workspace,auth.userId,id,version,digest,...who),
        env.DB.prepare(`INSERT INTO compliance_answers(workspace_id,job_id,occurrence_key,version,answers_json,operation_id)
          SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=?)`)
          .bind(workspace,id,occurrence_key,next,JSON.stringify(resolvedAnswers),operationId,operationId,workspace,auth.userId),
      ];
      if (carryWrites.length > 0) {
        await env.DB.batch([...saveBatch, ...carryWrites]);
      } else {
        await env.DB.batch(saveBatch);
      }
      return await reconcile() ?? complianceProblem('OPERATION_UNCONFIRMED',requestId);
    } catch (error) {
      try {
        const prior = await reconcile();
        if (prior) return prior;
        const savedVersion = await currentAnswerVersion();
        if (savedVersion !== null && savedVersion > expected_answer_version) return complianceProblem('VERSION_CONFLICT',requestId);
        const code = complianceStorageProblem(error);
        // An existing immutable answer version is a stale edit at this endpoint.
        return complianceProblem(code === 'HISTORY_IMMUTABLE' ? 'VERSION_CONFLICT' : code,requestId);
      } catch {
        return complianceProblem('OPERATION_UNCONFIRMED',requestId);
      }
    }
  }

  if (request.method === 'GET') {
    const hasEffectiveDetail=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail'").first());
    const hasCustomerColumn=await hasColumn(env.DB,'compliance_jobs','customer_name');
    const hasSiteColumn=await hasColumn(env.DB,'compliance_jobs','site_address');
    const hasArchiveSchema=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_archive_state'").first());
    const archivedParameter=new URL(request.url).searchParams.get('include_archived');
    if(archivedParameter!==null&&archivedParameter!=='1')return complianceProblem('INVALID_FIELD',requestId);
    const includeArchived=archivedParameter==='1';
    const archiveColumns=hasArchiveSchema
      ?`(SELECT a.archived_at FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS archived_at,
        (SELECT a.archive_version FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS archive_version`
      :'NULL AS archived_at,0 AS archive_version';
    const archiveFilter=!id&&hasArchiveSchema&&!includeArchived
      ?`AND NOT EXISTS(SELECT 1 FROM job_archive_state a WHERE a.workspace_id=compliance_jobs.workspace_id
        AND a.job_id=compliance_jobs.id AND a.archived_at IS NOT NULL)`
      :'';
    const hasVisits=await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_visit_events_no_update'").first();
    const scheduled=hasVisits?`EXISTS(SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=compliance_jobs.workspace_id AND v.job_id=compliance_jobs.id
      AND v.status='SCHEDULED' AND NOT EXISTS(SELECT 1 FROM compliance_visit_events later WHERE later.workspace_id=v.workspace_id AND later.visit_id=v.visit_id AND later.version>v.version))`:'NULL';
    const hasManualSchema=await hasColumn(env.DB,'compliance_jobs','workflow_kind');
    const manualColumns=hasManualSchema?",workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version":"";
    const effectiveTitle=hasEffectiveDetail
      ?`(SELECT d.title FROM job_effective_detail d WHERE d.primary_workspace_id=compliance_jobs.workspace_id AND d.job_id=compliance_jobs.id)`
      :'compliance_jobs.title';
    const effectiveSite=hasEffectiveDetail
      ?`(SELECT d.site_address FROM job_effective_detail d WHERE d.primary_workspace_id=compliance_jobs.workspace_id AND d.job_id=compliance_jobs.id)`
      :hasSiteColumn?'compliance_jobs.site_address':'NULL';
    const effectiveCustomer=hasCustomerColumn?'compliance_jobs.customer_name':'NULL';
    const hasTechnicianProfiles=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
    const technicianLabel=hasTechnicianProfiles
      ?`coalesce((SELECT p.display_name FROM workspace_technician_profiles p WHERE p.workspace_id=compliance_jobs.workspace_id
        AND p.user_id=compliance_jobs.assignee_id AND p.active=1),
        (SELECT display_name FROM users WHERE users.id=compliance_jobs.assignee_id))`
      :`(SELECT display_name FROM users WHERE users.id=compliance_jobs.assignee_id)`;
    const pageParam=new URL(request.url).searchParams.get('page');
    const pageSizeParam=new URL(request.url).searchParams.get('page_size');
    const paged=Boolean(!id && (pageParam!==null || pageSizeParam!==null));
    const page=pageParam===null?1:Number(pageParam);
    const pageSize=pageSizeParam===null?10:Number(pageSizeParam);
    const qParam=new URL(request.url).searchParams.get('q');
    const q=qParam?.trim()??'';
    const statusParam=new URL(request.url).searchParams.get('status');
    if(paged && (!/^[1-9][0-9]*$/.test(String(pageParam??'1')) || !Number.isSafeInteger(page) || page>1000000 ||
      !/^[1-9][0-9]*$/.test(String(pageSizeParam??'10')) || !Number.isSafeInteger(pageSize) || pageSize>100 ||
      q.length>200 || (statusParam!==null&&!['DRAFT','OPEN','SCHEDULED','IN_PROGRESS','CANCELLED','COMPLETED'].includes(statusParam)))) return complianceProblem('INVALID_FIELD',requestId);
    const statusPredicate=statusParam==='SCHEDULED'?`status='OPEN' AND ${scheduled}`:
      statusParam==='IN_PROGRESS'?`status='OPEN' AND EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id)`:
      'status=?';
    const pagedWhere=`workspace_id=? AND (? IS NULL OR id=?) ${archiveFilter}
      AND (?<>'technician' OR assignee_id=?) AND ${currentMembership}
      AND (?='' OR instr(lower(compliance_jobs.id),lower(?))>0 OR instr(lower(coalesce(${effectiveTitle},'')),lower(?))>0 OR instr(lower(coalesce(${effectiveCustomer},'')),lower(?))>0 OR instr(lower(coalesce(${effectiveSite},'')),lower(?))>0 OR instr(lower(coalesce(${technicianLabel},'')),lower(?))>0)
      AND (? IS NULL OR ${statusPredicate})`;
    const pagedBindings=[workspace,id??null,id??null,member.role,auth.userId,...who,q,q,q,q,q,q,statusParam,...(statusParam==='SCHEDULED'||statusParam==='IN_PROGRESS'?[]:[statusParam])];
    if(paged){
      const total=await env.DB.prepare(`SELECT count(*) AS total FROM compliance_jobs WHERE ${pagedWhere}`).bind(...pagedBindings).first<number>('total')??0;
      const offset=(page-1)*pageSize;
      const pageRows=await env.DB.prepare(`WITH page_jobs AS (
        SELECT workspace_id,id FROM compliance_jobs WHERE ${pagedWhere}
        ),created_receipt AS (
        SELECT created.target_id,MIN(receipt.occurred_at) AS occurred_at
        FROM compliance_operations created JOIN compliance_receipts receipt ON receipt.operation_id=created.id
        JOIN page_jobs visible ON visible.workspace_id=created.workspace_id AND visible.id=created.target_id
        WHERE created.workspace_id=? AND created.action='CREATE' GROUP BY created.target_id
        )
        SELECT id,workspace_id,job_type_id,policy_id${manualColumns},${effectiveTitle} AS title,status,version,${archiveColumns},assignee_id,
        ${hasCustomerColumn?'customer_name':'NULL AS customer_name'},${hasSiteColumn||hasEffectiveDetail?`${effectiveSite} AS site_address`:'NULL AS site_address'},
        EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS started,
        ${scheduled} AS scheduled,${technicianLabel} AS technician,
        (SELECT max_bytes FROM compliance_photo_limits WHERE workspace_id=compliance_jobs.workspace_id) AS photo_cap,
        (SELECT count(DISTINCT storage_key) FROM compliance_evidence WHERE workspace_id=compliance_jobs.workspace_id AND job_id=compliance_jobs.id) AS photo_count
        FROM compliance_jobs LEFT JOIN created_receipt ON created_receipt.target_id=compliance_jobs.id WHERE ${pagedWhere}
        ORDER BY (created_receipt.occurred_at) IS NULL ASC,created_receipt.occurred_at DESC,id DESC LIMIT ? OFFSET ?`)
        .bind(...pagedBindings,workspace,...pagedBindings,pageSize,offset).all<Job>();
      const dashboard=await env.DB.prepare(`SELECT
        sum(CASE WHEN status='OPEN' THEN 1 ELSE 0 END) AS open,
        sum(CASE WHEN status='OPEN' AND ${scheduled} THEN 1 ELSE 0 END) AS scheduled,
        sum(CASE WHEN status='OPEN' AND EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) THEN 1 ELSE 0 END) AS in_progress
        FROM compliance_jobs WHERE workspace_id=? ${archiveFilter} AND (?<>'technician' OR assignee_id=?) AND ${currentMembership}`)
        .bind(workspace,member.role,auth.userId,...who).first<{open:number|null;scheduled:number|null;in_progress:number|null}>();
      return respond({jobs:pageRows.results,page,page_size:pageSize,total_count:total,total_pages:Math.ceil(total/pageSize),
        dashboard_totals:{open:dashboard?.open??0,scheduled:dashboard?.scheduled??0,in_progress:dashboard?.in_progress??0}});
    }
    const jobs = await env.DB.prepare(`SELECT id,workspace_id,job_type_id,policy_id${manualColumns},${effectiveTitle} AS title,status,version,${archiveColumns},assignee_id,
      ${hasCustomerColumn?`customer_name`:'NULL AS customer_name'},${hasSiteColumn||hasEffectiveDetail?`${effectiveSite} AS site_address`:'NULL AS site_address'},
      EXISTS(SELECT 1 FROM compliance_answers a WHERE a.workspace_id=compliance_jobs.workspace_id AND a.job_id=compliance_jobs.id) AS started,
      ${scheduled} AS scheduled,
      ${technicianLabel} AS technician,
      (SELECT max_bytes FROM compliance_photo_limits WHERE workspace_id=compliance_jobs.workspace_id) AS photo_cap,
      (SELECT count(DISTINCT storage_key) FROM compliance_evidence WHERE workspace_id=compliance_jobs.workspace_id AND job_id=compliance_jobs.id) AS photo_count
      FROM compliance_jobs WHERE workspace_id=? AND (? IS NULL OR id=?) ${archiveFilter}
      AND (?<>'technician' OR assignee_id=?) AND ${currentMembership} AND id>?
      ORDER BY id LIMIT 101`).bind(workspace,id??null,id??null,member.role,auth.userId,...who,id?'':new URL(request.url).searchParams.get('after')??'').all<Job>();
    if (!id) return respond({jobs:jobs.results.slice(0,100),after:jobs.results.length>100?jobs.results[99].id:null});
    if (!jobs.results[0]) return complianceProblem('RESOURCE_NOT_FOUND',requestId);
    const requirements = await env.DB.prepare(`SELECT q.occurrence_key,q.revision_id,q.origin,q.required,d.title,
      coalesce(a.version,0) AS answer_version,a.answers_json,s.digest AS signed_digest,s.snapshot_json AS signed_snapshot_json,
      EXISTS(SELECT 1 FROM compliance_signoffs signed WHERE signed.workspace_id=q.workspace_id AND signed.job_id=q.job_id
        AND signed.occurrence_key=q.occurrence_key) AS has_signed_history,
      wr.reason AS withdrawal_reason,
      (SELECT json_group_array(json_object('id',f.id,'reason',f.reason,'resolution',resolution.reason) ORDER BY f.id)
       FROM compliance_findings f LEFT JOIN compliance_resolutions resolution ON resolution.finding_id=f.id
       WHERE f.workspace_id=q.workspace_id AND f.job_id=q.job_id AND f.occurrence_key=q.occurrence_key) AS findings_json,
      EXISTS(SELECT 1 FROM compliance_signer_grants g WHERE g.workspace_id=q.workspace_id AND g.revision_id=q.revision_id AND g.user_id=?) AS may_sign,
       (SELECT json_group_array(json_object('key',f.field_key,'label',f.label,'type',f.field_type,'required',f.required,'autofill_source',f.autofill_source,
        'choices',json(f.choices_json),'visible_when',json(f.visible_when_json),'validation',json(f.validation_json)) ORDER BY sec.display_order,f.display_order,f.id)
       FROM form_sections sec JOIN form_fields f ON f.section_id=sec.id AND f.workspace_id=sec.workspace_id
       WHERE sec.workspace_id=q.workspace_id AND sec.revision_id=q.revision_id) AS fields_json,
      (SELECT json_group_array(json_object('id',e.id,'bytes',e.byte_length) ORDER BY e.id) FROM compliance_evidence e JOIN compliance_receipts r ON r.operation_id=e.operation_id
       WHERE e.workspace_id=q.workspace_id AND e.job_id=q.job_id AND e.occurrence_key=q.occurrence_key AND e.answer_version=a.version) AS photos_json
      FROM compliance_active_requirements q JOIN compliance_jobs j ON j.workspace_id=q.workspace_id AND j.id=q.job_id
      JOIN form_revisions rev ON rev.workspace_id=q.workspace_id AND rev.id=q.revision_id
      JOIN form_definitions d ON d.id=rev.form_definition_id AND d.workspace_id=q.workspace_id
      LEFT JOIN compliance_withdraw_requests wr ON wr.workspace_id=q.workspace_id AND wr.job_id=q.job_id AND wr.occurrence_key=q.occurrence_key
      LEFT JOIN compliance_answers a ON a.workspace_id=q.workspace_id AND a.job_id=q.job_id AND a.occurrence_key=q.occurrence_key AND a.version=(
        SELECT max(v.version) FROM compliance_answers v WHERE v.workspace_id=q.workspace_id AND v.job_id=q.job_id AND v.occurrence_key=q.occurrence_key)
      LEFT JOIN compliance_signoffs s ON s.workspace_id=q.workspace_id AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key AND s.answer_version=a.version
      WHERE q.workspace_id=? AND q.job_id=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}
      ORDER BY q.occurrence_key`).bind(auth.userId,workspace,id,member.role,auth.userId,...who).all<{fields_json:string;answers_json:string|null;photos_json:string;findings_json:string;signed_digest:string|null;signed_snapshot_json:string|null;answer_version:number;revision_id:string;occurrence_key:string}>();
    const historyAction=hasManualSchema?"CASE WHEN EXISTS(SELECT 1 FROM compliance_manual_job_events me WHERE me.operation_id=o.id AND me.event_type='OPEN') THEN 'OPEN' ELSE o.action END":"o.action";
    const history=await env.DB.prepare(`SELECT o.id AS operation_id,${historyAction} AS action,
      u.display_name AS actor,r.occurred_at
      FROM compliance_operations o JOIN compliance_receipts r ON r.operation_id=o.id
      JOIN compliance_jobs j ON j.workspace_id=o.workspace_id AND j.id=o.target_id JOIN users u ON u.id=o.actor_id
      WHERE j.workspace_id=? AND j.id=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}
      ORDER BY r.occurred_at,o.id`).bind(workspace,id,member.role,auth.userId,...who).all();
    const visitHistory=hasVisits?await env.DB.prepare(`SELECT v.visit_id,v.version,v.status,v.starts_at,v.duration_minutes,v.reason,
      v.occurred_at,actor.display_name AS actor,tech.display_name AS technician
      FROM compliance_visit_events v JOIN compliance_jobs j ON j.workspace_id=v.workspace_id AND j.id=v.job_id
      JOIN users actor ON actor.id=v.actor_id JOIN users tech ON tech.id=v.technician_id
      WHERE v.workspace_id=? AND v.job_id=? AND (?<>'technician' OR (j.assignee_id=? AND v.technician_id=?)) AND ${currentMembership}
      ORDER BY v.occurred_at,v.visit_id,v.version`).bind(workspace,id,member.role,auth.userId,auth.userId,...who).all():null;
    const billing = member.role!=='technician' && await billingStorageReady(env.DB)
      ? await billingCustomerState(env.DB,workspace,id,{clause:currentMembership,params:who}) : null;
    const customerContact = member.role!=='technician' && billing?.customer_id
      ? await env.DB.prepare(`SELECT c.contact_person,c.email,c.phone
          FROM accounting_job_billing_customer b
          JOIN customers c ON c.workspace_id=b.workspace_id AND c.id=b.customer_id
          WHERE b.workspace_id=? AND b.job_id=? AND b.customer_id IS NOT NULL
            AND ${currentMembership}`)
          .bind(workspace,id,...who).first<{contact_person:string|null;email:string|null;phone:string|null}>()
      : null;
    let manualBaselineRevisionIds:string[]|undefined;
    if (hasManualSchema && jobs.results[0].workflow_kind==='MANUAL') {
      const targetBaselineId=jobs.results[0].manual_baseline_id ?? (jobs.results[0].status==='DRAFT'
        ?(await env.DB.prepare(`SELECT id FROM compliance_manual_requirement_baselines
            WHERE workspace_id=? AND brand_id=? AND context_key=? AND configured=1 AND sealed=1
            ORDER BY version DESC LIMIT 1`)
          .bind(workspace,jobs.results[0].brand_id,jobs.results[0].manual_context??'GENERAL').first<{id:string}>())?.id ?? null
        :null);
      if (targetBaselineId) {
        const baselineForms=await env.DB.prepare('SELECT revision_id FROM compliance_manual_baseline_forms WHERE workspace_id=? AND baseline_id=? ORDER BY occurrence_key')
          .bind(workspace,targetBaselineId).all<{revision_id:string}>();
        manualBaselineRevisionIds=baselineForms.results.map(x=>x.revision_id);
      } else {
        manualBaselineRevisionIds=[];
      }
    }
    const previewHasProfiles=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
    const previewSource=await env.DB.prepare(`SELECT j.id AS job_id,${hasEffectiveDetail?'COALESCE(d.title,j.title)':'j.title'} AS job_title,
      ${hasCustomerColumn?'j.customer_name':'NULL'} AS customer_name,${hasEffectiveDetail?'COALESCE(d.site_address,j.site_address)':hasSiteColumn?'j.site_address':'NULL'} AS site_address,
      w.name AS business_name,
      ${previewHasProfiles?"COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),''))":"COALESCE(NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),''))"} AS tech_name
      FROM compliance_jobs j JOIN workspaces w ON w.id=j.workspace_id
      ${hasEffectiveDetail?'LEFT JOIN job_effective_detail d ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id':''}
      LEFT JOIN users u ON u.id=j.assignee_id ${previewHasProfiles?'LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=j.workspace_id AND tp.user_id=j.assignee_id AND tp.active=1':''}
      WHERE j.workspace_id=? AND j.id=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}`).bind(workspace,id,member.role,auth.userId,...who).first<{job_id:string;job_title:string;customer_name:string|null;site_address:string|null;business_name:string|null;tech_name:string|null}>();
    const signedAutofillSnapshots=new Map<string,Record<string,string|null>>();
    for(const requirement of requirements.results){
      if(!requirement.signed_digest||!requirement.signed_snapshot_json)continue;
      const bytes=new TextEncoder().encode(requirement.signed_snapshot_json);
      if(await photoDigest(bytes)!==requirement.signed_digest)continue;
      try{
        const snapshot=JSON.parse(requirement.signed_snapshot_json) as {workspace_id?:unknown;job_id?:unknown;occurrence_key?:unknown;form_revision_id?:unknown;answer_version?:unknown;answers?:unknown};
        if(snapshot.workspace_id!==workspace||snapshot.job_id!==id||snapshot.occurrence_key!==requirement.occurrence_key||
          snapshot.form_revision_id!==requirement.revision_id||snapshot.answer_version!==requirement.answer_version||
          !snapshot.answers||typeof snapshot.answers!=='object'||Array.isArray(snapshot.answers))continue;
        const snapshotAnswers=snapshot.answers as Record<string,unknown>;
        const values:Record<string,string|null>={};
        for(const field of JSON.parse(requirement.fields_json) as Array<{key:string;type:string}>){
          if(field.type!=='READONLY_AUTOFILL'||!Object.hasOwn(snapshotAnswers,field.key))continue;
          const value=snapshotAnswers[field.key];
          if(value===null||typeof value==='string')values[field.key]=value;
        }
        if(Object.keys(values).length)signedAutofillSnapshots.set(requirement.occurrence_key,values);
      }catch{/* Digest-valid but malformed snapshots fail closed for display. */}
    }
    return respond({job: jobs.results[0],history:history.results,visit_history:visitHistory?.results??[],
      ...(billing?{billing_customer:billing}:{}),
      customer_contact:customerContact??null,
      ...(manualBaselineRevisionIds!==undefined?{manual_baseline_revision_ids:manualBaselineRevisionIds}:{}),
      requirements:requirements.results.map(({fields_json,answers_json,photos_json,findings_json,signed_snapshot_json,...row})=>{
        const fields=JSON.parse(fields_json);
        const saved=JSON.parse(answers_json??'{}');
        const {answers,applicable}=applicableFormAnswers(fields,saved);
        const autofill_preview:Record<string,string|null>={};
        if(!row.signed_digest){
          for(const field of applicable as Array<{key:string;type:string;autofill_source?:string|null}>){
            if(field.type!=='READONLY_AUTOFILL'||!field.autofill_source)continue;
            const values:Record<string,string|null>={'job.id':previewSource?.job_id??null,'job.title':previewSource?.job_title??null,'customer.name':previewSource?.customer_name??null,'site.address':previewSource?.site_address??null,'business.name':previewSource?.business_name??null,'technician.name':previewSource?.tech_name??null};
            const value=values[field.autofill_source]??null;
            autofill_preview[field.key]=value;
          }
        }
      return {...row,fields,answers,autofill_preview:Object.keys(autofill_preview).length?autofill_preview:undefined,
          signed_autofill_snapshot:signedAutofillSnapshots.get(row.occurrence_key),needs_answer_review:Object.keys(saved).length!==Object.keys(answers).length,
          photos:JSON.parse(photos_json),findings:JSON.parse(findings_json)};
      })});
  }
  if (request.method !== 'POST' || id) return new Response('Method Not Allowed',{status:405});
  if (member.role === 'technician') return complianceProblem('ACTION_DENIED',requestId);

  const key = request.headers.get('Idempotency-Key');
  let value: unknown;
  try { value = await request.json(); } catch { return complianceProblem('INVALID_FIELD',requestId); }
  if (!isKey(key) || !value || typeof value !== 'object' || Array.isArray(value)) return complianceProblem('INVALID_FIELD',requestId);
  const input=value as Record<string,unknown>;
  if(input.workflow_kind==='MANUAL') {
    const {brand_id,customer_id,title,site_address,assignee_id=null}=input;
    const validText=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.trim().length<=max;
    const ready=await hasColumn(env.DB,'compliance_jobs','workflow_kind')&&
      await hasColumn(env.DB,'compliance_jobs','brand_id')&&
      Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_manual_requirement_baselines'").first());
    if(!ready)return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    if(Object.keys(input).some(k=>!['workflow_kind','brand_id','customer_id','customer_name','title','site_address','assignee_id'].includes(k))||
      !isKey(brand_id)||!isKey(customer_id)||!validText(title,500)||!validText(site_address,500)||
      (input.customer_name!==undefined&&!validText(input.customer_name,200))||(assignee_id!==null&&!isKey(assignee_id))) return complianceProblem('INVALID_FIELD',requestId);
    if(isKey(assignee_id)&&!await eligibleJobAssignee(env.DB,workspace,assignee_id,auth.userId,member.role))return complianceProblem('ASSIGNEE_INELIGIBLE',requestId);
    const customer=await env.DB.prepare(`SELECT c.name FROM customers c JOIN customer_brand_affiliations a
      ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
      WHERE c.workspace_id=? AND c.id=? AND a.brand_id=? AND ${currentMembership}`)
      .bind(workspace,customer_id,brand_id,...who).first<{name:string}>();
    if(!customer)return complianceProblem('INVALID_FIELD',requestId);
    // Use an explicitly configured default only after rechecking workspace-scoped eligibility.
    let effectiveAssignee=isKey(assignee_id)?assignee_id:null;
    if(!effectiveAssignee&&await hasColumn(env.DB,'workspace_settings','default_technician_user_id')) {
      const pref=await env.DB.prepare('SELECT default_technician_user_id FROM workspace_settings WHERE workspace_id=?').bind(workspace).first<{default_technician_user_id:string|null}>();
      if(pref?.default_technician_user_id) {
        if(!await eligibleJobAssignee(env.DB,workspace,pref.default_technician_user_id,auth.userId,member.role))return complianceProblem('ASSIGNEE_INELIGIBLE',requestId);
        effectiveAssignee=pref.default_technician_user_id;
      }
    }
    const context='GENERAL';
    const baseline=await env.DB.prepare(`SELECT id,version FROM compliance_manual_requirement_baselines
      WHERE workspace_id=? AND brand_id=? AND context_key=? AND configured=1 AND sealed=1
      ORDER BY version DESC LIMIT 1`).bind(workspace,brand_id,context).first<{id:string;version:number}>();
    const operationId=await fingerprint([workspace,auth.userId,'CREATE',key]);
    const digest=await fingerprint(['MANUAL',brand_id,customer_id,customer.name,title.trim(),site_address.trim(),effectiveAssignee,context]);
    const jobId=crypto.randomUUID();
    const reconcile=async()=>{
      const prior=await env.DB.prepare(`SELECT o.fingerprint,r.operation_id,o.target_id,
        EXISTS(SELECT 1 FROM accounting_job_billing_events b WHERE b.workspace_id=o.workspace_id AND b.job_id=o.target_id AND b.customer_id=?) AS billing_written
        FROM compliance_operations o LEFT JOIN compliance_receipts r ON r.operation_id=o.id
        WHERE o.id=? AND o.workspace_id=? AND o.actor_id=? AND ${currentMembership}`)
        .bind(customer_id,operationId,workspace,auth.userId,...who).first<{fingerprint:string;operation_id:string|null;target_id:string;billing_written:number}>();
      if(!prior)return null;
      if(prior.fingerprint!==digest)return complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId);
      if(!prior.operation_id)return complianceProblem('OPERATION_UNCONFIRMED',requestId);
      if(!prior.billing_written)return complianceProblem('OPERATION_UNCONFIRMED',requestId);
      return respond({job_id:prior.target_id,operation_id:prior.operation_id,status:'DRAFT',version:1},201);
    };
    try {
      const prior=await reconcile();if(prior)return prior;
      const hasBilling=await billingStorageReady(env.DB);
      // A manual job requires an explicit accounting customer link. Storage
      // absence must not turn that required reference into a lossy success.
      if(!hasBilling)return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
      const writes: any[]=[
        env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
          SELECT ?,?,?,'CREATE',?,0,? WHERE ${currentMembership}
          AND EXISTS(SELECT 1 FROM customers c JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
            WHERE c.workspace_id=? AND c.id=? AND a.brand_id=?)`)
          .bind(operationId,workspace,auth.userId,jobId,digest,...who,workspace,customer_id,brand_id),
        env.DB.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,operation_id,
            customer_name,site_address,workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version)
          VALUES(?,?,NULL,NULL,?,'DRAFT',1,?,?,?,?,?,?,?,?,?)`)
          .bind(jobId,workspace,title.trim(),effectiveAssignee,operationId,customer.name,site_address.trim(),'MANUAL',brand_id,context,baseline?.id??null,baseline?.version??null),
      ];
      writes.push(env.DB.prepare(`INSERT INTO accounting_job_billing_events(workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
        SELECT ?,?,1,?,?, 'Manual job customer link',? WHERE EXISTS(SELECT 1 FROM customers c
          JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
          WHERE c.workspace_id=? AND c.id=? AND a.brand_id=?)`)
        .bind(workspace,jobId,customer_id,auth.userId,new Date().toISOString(),workspace,customer_id,brand_id));
      await env.DB.batch(writes);
      return await reconcile()??complianceProblem('OPERATION_UNCONFIRMED',requestId);
    } catch(error) {
      try{return await reconcile()??complianceProblem(complianceStorageProblem(error),requestId);}
      catch{return complianceProblem('OPERATION_UNCONFIRMED',requestId);}
    }
  }
  const { job_type_id, expected_policy_id, title, assignee_id = null, customer_name, site_address, billing_customer_id } = input;
  const hasSnapshot=await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_job_site_snapshot_create'").first();
  const validText=(input:unknown,max:number):input is string=>typeof input==='string'&&input.trim().length>0&&input.trim().length<=max;
  if (!isKey(job_type_id) || !isKey(expected_policy_id) || (assignee_id !== null && !isKey(assignee_id))
    || !validText(title,500) || (billing_customer_id !== undefined && !isKey(billing_customer_id))) return complianceProblem('INVALID_FIELD',requestId);
  if (isKey(assignee_id) && !await eligibleJobAssignee(env.DB,workspace,assignee_id,auth.userId,member.role))
    return complianceProblem('ASSIGNEE_INELIGIBLE',requestId);
  let snapshot:string[]=[];
  if (customer_name!==undefined || site_address!==undefined || billing_customer_id!==undefined) {
    if (!validText(site_address,500)||(!isKey(billing_customer_id)&&!validText(customer_name,200))) return complianceProblem('INVALID_FIELD',requestId);
    if (!hasSnapshot) return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    snapshot=[typeof customer_name==='string'?customer_name.trim():'',site_address.trim()];
  }

  const operationId = await fingerprint([workspace,auth.userId,'CREATE',key]);
  const digest = await fingerprint([job_type_id,expected_policy_id,title.trim(),assignee_id,
    ...(isKey(billing_customer_id)?[snapshot[1],{billing_customer_id}]:snapshot)]);
  const jobId = crypto.randomUUID();
  const findBillingCustomer = () => env.DB.prepare(`SELECT c.name FROM customers c
    JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
    JOIN job_types t ON t.workspace_id=c.workspace_id AND t.id=?
    WHERE c.workspace_id=? AND c.id=? AND a.brand_id=t.brand_id AND ${currentMembership}`)
    .bind(job_type_id,workspace,billing_customer_id,...who).first<{name:string}>();
  const reconcile = async () => {
    const prior = await env.DB.prepare(`SELECT o.fingerprint,r.operation_id,o.target_id FROM compliance_operations o
      LEFT JOIN compliance_receipts r ON r.operation_id=o.id
      WHERE o.id=? AND o.workspace_id=? AND o.actor_id=? AND ${currentMembership}`)
      .bind(operationId,workspace,auth.userId,...who).first<{fingerprint:string;operation_id:string|null;target_id:string}>();
    if (!prior) return null;
    if (prior.fingerprint !== digest) return complianceProblem('IDEMPOTENCY_KEY_REUSED',requestId);
    if (!prior.operation_id) return complianceProblem('OPERATION_UNCONFIRMED',requestId);
    return respond({job_id:prior.target_id, operation_id:prior.operation_id},201);
  };

  try {
    const prior = await reconcile();
    if (prior) return prior;
    if (hasSnapshot && !snapshot.length) return complianceProblem('INVALID_FIELD',requestId);
    const hasBilling = await billingStorageReady(env.DB);
    if (hasBilling && !isKey(billing_customer_id)) return complianceProblem('INVALID_FIELD',requestId);
    if (!hasBilling && billing_customer_id !== undefined) return complianceProblem('OPERATIONAL_STORAGE_NOT_READY',requestId);
    if (isKey(billing_customer_id)) {
      const billing = await findBillingCustomer();
      if (!billing) return complianceProblem('INVALID_FIELD',requestId);
      snapshot[0]=billing.name;
    }
    const createBillingGuard = hasBilling && isKey(billing_customer_id)
      ? `AND EXISTS (SELECT 1 FROM customers c
          JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id
          JOIN job_types t ON t.workspace_id=c.workspace_id AND t.id=?
          WHERE c.workspace_id=? AND c.id=? AND a.brand_id=t.brand_id)`
      : '';
    const createBillingGuardBindings = createBillingGuard ? [job_type_id,workspace,billing_customer_id] : [];
    const hasManualJobSchema=await hasColumn(env.DB,'compliance_jobs','workflow_kind');
    const typedBrand=hasManualJobSchema?await env.DB.prepare('SELECT brand_id FROM job_types WHERE workspace_id=? AND id=? AND status=\'ACTIVE\'')
      .bind(workspace,job_type_id).first<{brand_id:string}>():null;
    if(hasManualJobSchema&&!typedBrand)return complianceProblem('POLICY_UNAVAILABLE',requestId);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
        SELECT ?,?,?,'CREATE',?,0,? WHERE ${currentMembership} ${createBillingGuard}`)
        .bind(operationId,workspace,auth.userId,jobId,digest,...who,...createBillingGuardBindings),
      env.DB.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,assignee_id,operation_id${hasSnapshot?',customer_name,site_address':''}${hasManualJobSchema?',brand_id':''})
        VALUES(?,?,?,?,?,?,?${hasSnapshot?',?,?':''}${hasManualJobSchema?',?':''})`).bind(jobId,workspace,job_type_id,expected_policy_id,title.trim(),assignee_id,operationId,...snapshot,...(typedBrand?[typedBrand.brand_id]:[])),
      ...(isKey(billing_customer_id) ? [env.DB.prepare(`INSERT INTO accounting_job_billing_events
        (workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
        SELECT ?,?,1,?,?,'Manual job creation',? FROM compliance_jobs j
        JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
        JOIN customers c ON c.workspace_id=j.workspace_id AND c.id=?
        JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id AND a.brand_id=t.brand_id
        WHERE j.workspace_id=? AND j.id=?`)
        .bind(workspace,jobId,billing_customer_id,auth.userId,new Date().toISOString(),billing_customer_id,workspace,jobId)] : []),
    ]);
    return await reconcile() ?? complianceProblem('OPERATION_UNCONFIRMED',requestId);
  } catch (error) {
    try {
      const saved = await reconcile();
      if (saved) return saved;
      if (isKey(billing_customer_id) && !await findBillingCustomer()) return complianceProblem('INVALID_FIELD',requestId);
      return complianceProblem(complianceStorageProblem(error),requestId);
    } catch {
      return complianceProblem('OPERATION_UNCONFIRMED',requestId);
    }
  }
}
