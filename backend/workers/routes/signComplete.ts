import type {Env} from '../../types.ts';
import {authorizeWorkspaceAccess,type AuthenticationService} from '../auth.ts';
import {validateFormAnswers} from '../../modules/forms/formAnswers.ts';
import {applicableFormAnswers} from '../../../contracts/applicableFormAnswers.ts';
import {photoDigest} from '../../modules/compliance/photoEvidence.ts';
import {complianceProblem} from '../../modules/compliance/problems.ts';
import {currentMembership} from './complianceJobs.ts';
import {approvedMembership} from '../privilegedApproval.ts';
import { cancelQueuedReminders, communicationStorageReady, prepareCommunication } from '../../modules/communications/operations.ts';
import { lookupSigningSession } from './complianceSigningSessions.ts';

const intent='I confirm the saved answers and linked evidence for this form occurrence.';
const revision='cabms-form-attestation-v1';
type Blocker={code:string;occurrence_key?:string;field?:string;evidence_id?:string};
type Field=Parameters<typeof validateFormAnswers>[0][number] & {autofill_source?:string};
type Evidence={id:string;sha256:string;byte_length:number;media_type:string};
// Participant assignments may contain multiple signer grants but do not identify
// one responsible technician. Never certify primary-business identities as if
// they belonged to the participant while this contract remains unresolved.
export function unavailableParticipantIdentityFields(crossBusiness:boolean, fields:Field[]):string[] {
  if(!crossBusiness)return [];
  return fields.filter(f=>f.type==='READONLY_AUTOFILL' &&
    (f.autofill_source==='business.name'||f.autofill_source==='technician.name')).map(f=>f.key);
}
function canonical(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value!==null && typeof value==='object'){
    const record=value as Record<string,unknown>;
    return '{'+Object.keys(record).sort().map(k=>JSON.stringify(k)+':'+canonical(record[k])).join(',')+'}';
  }
  return JSON.stringify(value);
}
const hash=(value:unknown)=>photoDigest(new TextEncoder().encode(canonical(value)));
function failedAnswer(field:Field,value:unknown):boolean {
  if(['PASS_FAIL','PASS_FAIL_NA'].includes(field.type))return value==='FAIL';
  return field.type==='REPEATABLE_TABLE' && Array.isArray(value) && value.some(row=>
    row && field.validation?.columns?.some(column=>failedAnswer(column,row[column.key])));
}
async function verifyEvidence(env:Env,workspace:string,job:string,slot:string,version:number,blockers:Blocker[]){
  const rows=await env.DB.prepare(`SELECT e.id,e.digest AS sha256,e.byte_length,e.storage_key,u.media_type,u.digest AS staged_digest,
    a.actor_id AS finalized_by,u.actor_id AS staged_by FROM compliance_evidence e
    LEFT JOIN compliance_uploads u ON u.id=e.id AND u.workspace_id=e.workspace_id AND u.job_id=e.job_id AND u.occurrence_key=e.occurrence_key AND u.answer_version=e.answer_version
    LEFT JOIN compliance_audit a ON a.id=e.operation_id AND a.action='EVIDENCE' AND a.workspace_id=e.workspace_id AND a.target_id=e.job_id
    WHERE e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND e.answer_version=? ORDER BY e.id`)
    .bind(workspace,job,slot,version).all<Evidence & {storage_key:string;staged_digest:string;finalized_by:string;staged_by:string}>();
  const verified:Evidence[]=[];
  for(const row of rows.results){
    let contentHash:string|null=null;
    try {
      const object=await env.PRIVATE_EVIDENCE?.get(row.storage_key);
      if(object && object.size===row.byte_length)contentHash=await photoDigest(new Uint8Array(await object.arrayBuffer()));
    } catch {
      blockers.push({code:'EVIDENCE_UNAVAILABLE',occurrence_key:slot,evidence_id:row.id});
      continue;
    }
    if(contentHash!==row.sha256 || row.sha256!==row.staged_digest || !row.staged_by || row.finalized_by!==row.staged_by){
      blockers.push({code:'EVIDENCE_INVALID',occurrence_key:slot,evidence_id:row.id});
    }else verified.push({id:row.id,sha256:row.sha256,byte_length:row.byte_length,media_type:row.media_type});
  }
  return verified;
}
async function fieldsFor(env:Env,workspace:string,form:string):Promise<Field[]>{
  const {results}=await env.DB.prepare(`SELECT f.field_key,f.field_type,f.required,f.choices_json,f.validation_json,f.visible_when_json,f.autofill_source FROM form_fields f
    JOIN form_sections s ON s.id=f.section_id AND s.workspace_id=f.workspace_id WHERE s.workspace_id=? AND s.revision_id=? ORDER BY s.display_order,f.display_order,f.id`)
    .bind(workspace,form).all<{field_key:string;field_type:string;required:number;choices_json:string;validation_json:string;visible_when_json:string|null;autofill_source:string|null}>();
  return results.map(f=>({key:f.field_key,type:f.field_type,required:!!f.required,choices:JSON.parse(f.choices_json),
    validation:JSON.parse(f.validation_json),visible_when:f.visible_when_json?JSON.parse(f.visible_when_json):undefined,autofill_source:f.autofill_source||undefined}));
}

export async function handleSignComplete(request:Request,env:Env,authService:AuthenticationService,requestId:string,match:RegExpExecArray,clock=Date.now){
  const [,workspace,job,encoded]=match;
  const slot=encoded?decodeURIComponent(encoded):null;
  const action=slot?'SIGN':'COMPLETE';
  const fail=(code:Parameters<typeof complianceProblem>[0])=>complianceProblem(code,requestId);
  const blocked=(blockers:Blocker[])=>Response.json({code:slot?'SIGNOFF_BLOCKED':'COMPLETION_BLOCKED',blockers,request_id:requestId},{status:409,headers:{'X-Request-Id':requestId,'Content-Type':'application/problem+json'}});
  const auth=await authService.authenticateRequest(env.DB,request,env);
  if(!auth)return fail('AUTHENTICATION_REQUIRED');
  const actingWorkspace=new URL(request.url).searchParams.get('acting_workspace_id')??workspace;
  const member=await authorizeWorkspaceAccess(env.DB,actingWorkspace,auth);
  if(!member || (!slot && member.role==='technician') || (!slot && actingWorkspace!==workspace))return fail('ACTION_DENIED');
  const who=[workspace,auth.userId,auth.providerSubjectId,member.role];
  const scope=[workspace,job];
  const crossReady=actingWorkspace!==workspace && slot && Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='cross_company_compliance_assignment_current'").first());
  if(actingWorkspace!==workspace&&!crossReady)return fail('ACTION_DENIED');
  const crossAccess=`EXISTS(SELECT 1 FROM compliance_active_requirements q
    JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=j.workspace_id AND a.job_id=j.id
      AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
    JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=?
    JOIN cross_company_compliance_performing_technicians perf ON perf.assignment_id=a.assignment_id
    JOIN workspace_memberships perf_member ON perf_member.workspace_id=a.responsible_workspace_id AND perf_member.user_id=perf.technician_user_id AND perf_member.membership_status='ACTIVE'
    JOIN users perf_user ON perf_user.id=perf.technician_user_id AND perf_user.disabled=0
    JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
      AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
    JOIN workspace_memberships wm ON wm.workspace_id=a.responsible_workspace_id AND wm.user_id=?
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' AND im.provider_subject_id=?
    WHERE q.workspace_id=j.workspace_id AND q.job_id=j.id AND q.occurrence_key=?
      AND ${approvedMembership}
      AND (perf_member.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles ep WHERE ep.workspace_id=perf_member.workspace_id AND ep.user_id=perf_member.user_id AND ep.active=1))
      AND a.responsible_workspace_id=? AND (wm.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles tp
        WHERE tp.workspace_id=wm.workspace_id AND tp.user_id=wm.user_id AND tp.active=1)))`;
  const access=crossReady
    ?`FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=? AND j.status='OPEN' AND ${crossAccess}`
    :`FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}`;
  const args=crossReady?[...scope,auth.userId,auth.userId,auth.providerSubjectId,slot,actingWorkspace]:[...scope,member.role,auth.userId,...who];
  let form='';
  const epoch="(SELECT count(*) FROM compliance_audit a WHERE a.workspace_id=j.workspace_id AND a.target_id=j.id)";
  const hasManualSchema=Boolean(await env.DB.prepare("SELECT 1 FROM pragma_table_info('compliance_jobs') WHERE name='workflow_kind'").first());
  const manualCols=hasManualSchema
    ?'j.workflow_kind,j.brand_id,j.manual_context,j.manual_baseline_id,j.manual_baseline_version'
    :"'TYPED' AS workflow_kind,NULL AS brand_id,NULL AS manual_context,NULL AS manual_baseline_id,NULL AS manual_baseline_version";
  const read=()=>env.DB.prepare(`SELECT j.version,j.status,j.policy_id,${manualCols},${epoch} AS epoch,
    (SELECT is_direct_to_invoice FROM job_type_compliance_policies WHERE id=j.policy_id AND job_type_id=j.job_type_id) AS invoice
    ${access}`).bind(...args).first<{version:number;status:string;policy_id:string|null;workflow_kind:string;brand_id:string|null;manual_context:string|null;
      manual_baseline_id:string|null;manual_baseline_version:number|null;epoch:number;invoice:number|null}>();
  const state=await read();
  if(!state)return fail('RESOURCE_NOT_FOUND');
  const key=request.headers.get('Idempotency-Key');
  if(!key || !/^[\w-]{1,128}$/.test(key))return fail('INVALID_FIELD');
  const op=await hash([workspace,job,slot,auth.userId,action,key]);
  const prior=()=>env.DB.prepare(`SELECT o.fingerprint,o.expected_version,s.digest FROM compliance_audit o LEFT JOIN compliance_signoffs s ON s.operation_id=o.id
    WHERE o.id=? AND o.workspace_id=? AND o.target_id=? AND o.actor_id=? AND EXISTS(SELECT 1 ${access})`)
    .bind(op,...scope,auth.userId,...args).first<{fingerprint:string;expected_version:number;digest:string|null}>();
  const receipt=(p:{expected_version:number;digest:string|null})=>Response.json({operation_id:op,job_id:job,...(slot?{occurrence_key:slot,digest:p.digest}:{status:'COMPLETED',job_version:p.expected_version+1})});
  if(request.method==='GET'){const p=await prior();return p?receipt(p):fail('RESOURCE_NOT_FOUND');}
  if(request.method!=='POST')return new Response(null,{status:405});
  const body=await request.json().catch(()=>null) as Record<string,unknown>|null;
  const allowed=slot?['expected_job_version','answer_version','intent_version','evidence_by_field']:['expected_job_version'];
  if(!body || Array.isArray(body) || typeof body!=='object' || Object.keys(body).some(k=>!allowed.includes(k)) ||
     !Number.isSafeInteger(body.expected_job_version) || (slot && (!Number.isSafeInteger(body.answer_version) || body.intent_version!==revision)))return fail('INVALID_FIELD');
  const fingerprint=await hash(body);
  const replay=async()=>{const p=await prior();return p?(p.fingerprint===fingerprint?receipt(p):fail('IDEMPOTENCY_KEY_REUSED')):null;};
  const saved=await replay();
  if(saved)return saved;
  if(state.status!=='OPEN')return blocked([{code:'JOB_'+state.status}]);
  if(state.version!==body.expected_job_version)return fail('VERSION_CONFLICT');
  const blockers:Blocker[]=[];
  const grant=crossReady?`EXISTS(SELECT 1 FROM compliance_active_requirements q
    JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=q.workspace_id AND a.job_id=q.job_id
      AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
    JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=?
    JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
      AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.approval_status='APPROVED' AND p.share_version=a.share_version
    WHERE q.workspace_id=? AND q.job_id=? AND q.occurrence_key=? AND a.responsible_workspace_id=?)`
    :'EXISTS(SELECT 1 FROM compliance_signer_grants WHERE workspace_id=? AND revision_id=? AND user_id=?)';
  const grantArgs=()=>crossReady?[auth.userId,workspace,job,slot,actingWorkspace]:[workspace,form,auth.userId];
  const gate=await env.DB.prepare('SELECT occurrence_key,code FROM compliance_completion_blockers WHERE workspace_id=? AND job_id=?').bind(...scope).all<Blocker>();
  const rows=await env.DB.prepare(`SELECT q.occurrence_key,q.revision_id,q.required,a.version,a.answers_json,s.digest,s.snapshot_json,
    o.actor_id AS signer FROM compliance_active_requirements q LEFT JOIN compliance_answers a
    ON a.workspace_id=q.workspace_id AND a.job_id=q.job_id AND a.occurrence_key=q.occurrence_key AND a.version=(SELECT max(b.version) FROM compliance_answers b WHERE b.workspace_id=q.workspace_id AND b.job_id=q.job_id AND b.occurrence_key=q.occurrence_key)
    LEFT JOIN compliance_signoffs s ON s.workspace_id=q.workspace_id AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key AND s.answer_version=a.version
    LEFT JOIN compliance_audit o ON o.id=s.operation_id AND o.action='SIGN'
    WHERE q.workspace_id=? AND q.job_id=? AND (? IS NULL OR q.occurrence_key=?) ORDER BY q.occurrence_key`)
    .bind(...scope,slot,slot).all<{occurrence_key:string;revision_id:string;required:number;version:number|null;answers_json:string|null;digest:string|null;snapshot_json:string|null;signer:string|null}>();
  const writes=[];
  let participantIdentity:{assignment_id:string;business_name:string|null;technician_name:string|null}|null=null;
  if(slot){
    const row=rows.results[0];
    if(!row)return fail('RESOURCE_NOT_FOUND');
    form=row.revision_id;
    if(!await env.DB.prepare('SELECT 1 WHERE '+grant).bind(...grantArgs()).first())return fail('ACTION_DENIED');
    const token=request.headers.get('Authorization')!.slice(7);
    const identity=await authService.decodeAndValidateToken(token,env);
    const rawSession=request.headers.get('X-CABMS-Signing-Session');
    // Cross-business signatures must use the assignment-bound session; fresh
    // authentication alone does not pin the participant assignment generation.
    if(crossReady&&!rawSession)return blocked([{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:slot}]);
    const signingSession=rawSession?await lookupSigningSession(env,rawSession,workspace,job,auth.userId,clock(),actingWorkspace):null;
    const currentAssignment=crossReady
      ? (await env.DB.prepare(`SELECT a.assignment_id,a.share_version,w.name AS business_name,
          COALESCE(NULLIF(TRIM(tp.display_name),''),NULLIF(TRIM(u.display_name),''),NULLIF(TRIM(u.email),'')) AS technician_name
          FROM cross_company_compliance_assignment_current a
          JOIN cross_company_compliance_signer_grants g ON g.assignment_id=a.assignment_id AND g.user_id=?
          JOIN cross_company_compliance_performing_technicians pt ON pt.assignment_id=a.assignment_id
          JOIN users u ON u.id=pt.technician_user_id AND u.disabled=0
          JOIN workspaces w ON w.id=a.responsible_workspace_id
          JOIN workspace_memberships pm ON pm.workspace_id=a.responsible_workspace_id AND pm.user_id=pt.technician_user_id AND pm.membership_status='ACTIVE'
          LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=pm.workspace_id AND tp.user_id=pm.user_id AND tp.active=1
          JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
            AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
          WHERE a.primary_workspace_id=? AND a.job_id=? AND a.occurrence_key=? AND a.responsible_workspace_id=? AND a.state='ASSIGNED'
          AND (pm.role='technician' OR tp.active=1)`)
          .bind(auth.userId,workspace,job,slot,actingWorkspace).first<{assignment_id:string;share_version:number;business_name:string|null;technician_name:string|null}>())
      : null;
    participantIdentity=currentAssignment;
    const currentShareVersion=currentAssignment?.share_version??0;
    // When migration 0040 is absent, lookup returns null and the established five-minute
    // gate remains in force. An explicitly supplied invalid session never falls back.
    if(rawSession&&(!signingSession||!identity||signingSession.firebase_auth_time!==identity.authTime||
      signingSession.share_version!==currentShareVersion||signingSession.responsible_workspace_id!==actingWorkspace||
      signingSession.assignment_id!==(currentAssignment?.assignment_id??null)))
      return blocked([{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:slot}]);
    if(!identity||(!signingSession&&clock()/1000-identity.authTime>300))return blocked([{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:slot}]);
    if(row.version===null)return blocked([{code:'ANSWERS_REQUIRED',occurrence_key:slot}]);
    if(row.version!==body.answer_version)return fail('VERSION_CONFLICT');
    if(row.digest)return blocked([{code:'ALREADY_SIGNED',occurrence_key:slot}]);
    blockers.push(...gate.results.filter(b=>b.occurrence_key===slot && b.code==='UNRESOLVED_FINDING'));
    const fields=await fieldsFor(env,workspace,form);
    const saved=JSON.parse(row.answers_json!);
    const {answers,applicable}=applicableFormAnswers(fields,saved);
    const unavailableIdentity=unavailableParticipantIdentityFields(Boolean(crossReady&&!currentAssignment),applicable);
    if(unavailableIdentity.length)return blocked(unavailableIdentity.map(field=>({code:'AUTOFILL_UNAVAILABLE',occurrence_key:slot,field})));
    const evidence=await verifyEvidence(env,workspace,job,slot,row.version!,blockers);
    const hasTechProfilesForSign=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_technician_profiles'").first());
    const resolvedNames=await env.DB.prepare(`
      SELECT
        (SELECT ${hasTechProfilesForSign ? "COALESCE(NULLIF(TRIM(tp.display_name),''), NULLIF(TRIM(u.display_name),''), NULLIF(TRIM(u.email),''))" : "COALESCE(NULLIF(TRIM(u.display_name),''), NULLIF(TRIM(u.email),''))"}
         FROM users u
         ${hasTechProfilesForSign ? 'LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=? AND tp.user_id=u.id AND tp.active=1' : ''}
         WHERE u.id=?) AS signer_name,
        (SELECT ${hasTechProfilesForSign ? "COALESCE(NULLIF(TRIM(tp.display_name),''), NULLIF(TRIM(u.display_name),''), NULLIF(TRIM(u.email),''))" : "COALESCE(NULLIF(TRIM(u.display_name),''), NULLIF(TRIM(u.email),''))"}
         FROM compliance_jobs j
         LEFT JOIN users u ON u.id=j.assignee_id
         ${hasTechProfilesForSign ? 'LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=j.workspace_id AND tp.user_id=j.assignee_id AND tp.active=1' : ''}
         WHERE j.workspace_id=? AND j.id=?) AS technician_name
    `).bind(...(hasTechProfilesForSign ? [actingWorkspace,auth.userId,workspace,job] : [auth.userId,workspace,job])).first<{signer_name:string|null;technician_name:string|null}>();
    const autofillFields = applicable.filter(f => f.type === 'READONLY_AUTOFILL');
    const trustedAutofill: Record<string, string> = {};
    if (autofillFields.length > 0) {
      const hasEffectiveDetail = Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail'").first());
      const jobRecord = await env.DB.prepare(`
        SELECT j.id AS job_id, ${hasEffectiveDetail ? 'COALESCE(d.title,j.title)' : 'j.title'} AS job_title,
               j.customer_name, ${hasEffectiveDetail ? 'COALESCE(d.site_address,j.site_address)' : 'j.site_address'} AS site_address,
               w.name AS business_name
        FROM compliance_jobs j
        ${hasEffectiveDetail ? 'LEFT JOIN job_effective_detail d ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id' : ''}
        JOIN workspaces w ON w.id = j.workspace_id
        WHERE j.workspace_id = ? AND j.id = ?
      `).bind(workspace, job).first<{
        job_id: string;
        job_title: string;
        customer_name: string;
        site_address: string;
        business_name: string | null;
      }>();

      for (const f of autofillFields) {
        let val: string | null = null;
        if (jobRecord) {
          switch (f.autofill_source) {
            case 'job.id': val = jobRecord.job_id || null; break;
            case 'job.title': val = jobRecord.job_title || null; break;
            case 'customer.name': val = jobRecord.customer_name || null; break;
            case 'site.address': val = jobRecord.site_address || null; break;
            case 'business.name': val = crossReady ? currentAssignment?.business_name??null : jobRecord.business_name || null; break;
            case 'technician.name': val = crossReady ? currentAssignment?.technician_name??null : resolvedNames?.technician_name ?? null; break;
          }
        }
        if (val !== null && val !== undefined && val.trim().length > 0) {
          // Save persists the normalized trusted value; signing must resolve
          // the same representation or whitespace-only source edits diverge.
          trustedAutofill[f.key] = val.trim();
        } else if (f.required) {
          blockers.push({ code: 'AUTOFILL_UNAVAILABLE', occurrence_key: slot, field: f.key });
        }
      }
    }
    // Legacy answer versions may contain pre-normalized trusted strings. Permit
    // whitespace-only representation drift for these fields, but do not rewrite
    // the stored version; effectiveAnswers below is the new signed snapshot.
    const reviewAnswers={...answers};
    for(const field of applicable){
      if(field.type!=='READONLY_AUTOFILL')continue;
      const prior=saved[field.key],current=trustedAutofill[field.key];
      if(typeof prior==='string' && typeof current==='string' && prior.trim()===current.trim())reviewAnswers[field.key]=prior;
    }
    if(canonical(saved)!==canonical(reviewAnswers))blockers.push({code:'ANSWER_REVIEW_REQUIRED',occurrence_key:slot});
    for(const field of fields){
      if(['PHOTO','FILE','SIGNATURE'].includes(field.type) && Object.hasOwn(answers,field.key)){
        blockers.push({code:'UNVERIFIED_ANSWER',occurrence_key:slot,field:field.key});
      }
      const savedAutofill=answers[field.key],trustedValue=trustedAutofill[field.key];
      if(field.type === 'READONLY_AUTOFILL' && savedAutofill !== trustedValue &&
        !(typeof savedAutofill==='string' && typeof trustedValue==='string' && savedAutofill.trim()===trustedValue.trim())){
        blockers.push({code:'UNVERIFIED_ANSWER',occurrence_key:slot,field:field.key});
      }
    }
    const effectiveAnswers = { ...answers, ...trustedAutofill };
    // Historical answer rows are immutable and the D1 signoff guard requires
    // the snapshot answer tree to match that row exactly. Preserve a legacy
    // autofill string only when it is the same trusted value modulo padding;
    // a material source change remains blocked above and never reaches here.
    for(const field of applicable){
      if(field.type!=='READONLY_AUTOFILL')continue;
      const prior=saved[field.key],current=trustedAutofill[field.key];
      if(typeof prior==='string'&&typeof current==='string'&&prior.trim()===current.trim())effectiveAnswers[field.key]=prior;
    }
    const links=body.evidence_by_field??{};
    if(typeof links!=='object'||Array.isArray(links))return fail('INVALID_FIELD');
    const used=new Set<string>(),verifiedFields:string[]=[];
    for(const [field,ids] of Object.entries(links)){
      const definition=applicable.find(f=>f.key===field && ['PHOTO','FILE'].includes(f.type));
      if(!definition ||
        !Array.isArray(ids) || !ids.length || ids.some(id=>typeof id!=='string'||used.has(id)||!evidence.some(e=>e.id===id)) || new Set(ids).size!==ids.length){
        blockers.push({code:'EVIDENCE_REFERENCE_INVALID',occurrence_key:slot,field});continue;
      }
      ids.forEach(id=>used.add(id));verifiedFields.push(field);
    }
    const signatureFields=applicable.filter(f=>f.type==='SIGNATURE');
    if(signatureFields.length>1)blockers.push({code:'MULTIPLE_SIGNERS_UNCONFIGURED',occurrence_key:slot});
    for(const error of validateFormAnswers(fields,effectiveAnswers,{verifiedEvidence:verifiedFields,verifiedSignatures:signatureFields.map(f=>f.key)})){
      blockers.push({code:error.endsWith('evidence required')?'EVIDENCE_REQUIRED':'ANSWER_INVALID',field:error.split(':')[0],occurrence_key:slot});
    }
    for(const f of applicable)if(failedAnswer(f,effectiveAnswers[f.key]))blockers.push({code:'FAILED_ANSWER',field:f.key,occurrence_key:slot});
    if(blockers.length)return blocked(blockers);
    const signedAt=await env.DB.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS utc").first<string>('utc');
    const snapshot={schema_version:1,workspace_id:workspace,job_id:job,occurrence_key:slot,policy_id:state.policy_id,form_revision_id:form,
      job_version:state.version,answer_version:row.version,answers:effectiveAnswers,evidence,evidence_by_field:links,signer:auth.userId,
      signer_name:resolvedNames?.signer_name??null,technician_name:crossReady?currentAssignment?.technician_name??null:resolvedNames?.technician_name??null,
      provider_subject:auth.providerSubjectId,
      auth_time:identity.authTime,intent_version:revision,intent,signed_at:signedAt};
    writes.push(env.DB.prepare('INSERT INTO compliance_signoffs VALUES(?,?,?,?,?,?,?)').bind(...scope,slot,row.version,canonical(snapshot),await hash(snapshot),op));
    if(signingSession){
      writes.push(env.DB.prepare(`INSERT INTO compliance_signing_session_uses
        (operation_id,session_id_hash,workspace_id,job_id,actor_id,occurrence_key,answer_version,used_at_ms)
        VALUES(?,?,?,?,?,?,?,?)`).bind(op,signingSession.session_id_hash,workspace,job,auth.userId,slot,row.version,clock()));
    }
  }else{
    blockers.push(...gate.results);
    if(state.workflow_kind==='MANUAL'){
      const baseline=state.manual_baseline_id&&state.manual_baseline_version!==null&&state.brand_id&&state.manual_context
        ?await env.DB.prepare(`SELECT b.id,count(f.occurrence_key) AS form_count,
            sum(CASE WHEN f.occurrence_key IS NOT NULL AND r.occurrence_key IS NULL THEN 1 ELSE 0 END) AS missing_count
          FROM compliance_manual_requirement_baselines b
          LEFT JOIN compliance_manual_baseline_forms f ON f.workspace_id=b.workspace_id AND f.baseline_id=b.id
          LEFT JOIN compliance_requirements r ON r.workspace_id=b.workspace_id AND r.job_id=?
            AND r.occurrence_key='manual-baseline:'||f.occurrence_key AND r.revision_id=f.revision_id
            AND r.origin='CATALOG' AND r.required=1
          WHERE b.workspace_id=? AND b.id=? AND b.version=? AND b.brand_id=? AND b.context_key=?
            AND b.configured=1 AND b.sealed=1
            AND EXISTS(SELECT 1 FROM compliance_manual_baseline_events e WHERE e.workspace_id=b.workspace_id
              AND e.id=b.id AND e.brand_id=b.brand_id AND e.context_key=b.context_key AND e.version=b.version
              AND e.approval_reference=b.approval_reference AND e.reason=b.reason AND e.actor_id=b.approved_by)
            AND NOT EXISTS(SELECT 1 FROM compliance_requirements extra WHERE extra.workspace_id=b.workspace_id AND extra.job_id=?
              AND extra.origin='CATALOG' AND extra.occurrence_key LIKE 'manual-baseline:%'
              AND NOT EXISTS(SELECT 1 FROM compliance_manual_baseline_forms exact_form WHERE exact_form.workspace_id=b.workspace_id
                AND exact_form.baseline_id=b.id AND extra.occurrence_key='manual-baseline:'||exact_form.occurrence_key
                AND extra.revision_id=exact_form.revision_id AND extra.required=1))
          GROUP BY b.id`)
          .bind(job,workspace,state.manual_baseline_id,state.manual_baseline_version,state.brand_id,state.manual_context,job)
          .first<{id:string;form_count:number;missing_count:number}>():null;
      if(!baseline)blockers.push({code:'POLICY_UNAVAILABLE'});
      else if(baseline.missing_count)blockers.push({code:'MANUAL_BASELINE_ITEM_REQUIRED'});
    }else{
      if(state.invoice===null)blockers.push({code:'POLICY_UNAVAILABLE'});
      if(!state.invoice && !rows.results.some(r=>r.required))blockers.push({code:'EMPTY_POLICY'});
    }
    for(const row of rows.results.filter(r=>r.required && !r.digest)){
      if(row.version===null){blockers.push({code:'ANSWERS_REQUIRED',occurrence_key:row.occurrence_key});continue;}
      const fields=await fieldsFor(env,workspace,row.revision_id);
      const {answers,applicable}=applicableFormAnswers(fields,JSON.parse(row.answers_json!));
      const evidence=await verifyEvidence(env,workspace,job,row.occurrence_key,row.version,blockers);
      for(const field of applicable){
        if(!evidence.length && field.required && ['PHOTO','FILE'].includes(field.type)){
          blockers.push({code:'EVIDENCE_REQUIRED',occurrence_key:row.occurrence_key,field:field.key});
        }
        if(failedAnswer(field,answers[field.key]))blockers.push({code:'FAILED_ANSWER',occurrence_key:row.occurrence_key,field:field.key});
      }
    }
    for(const row of rows.results.filter(r=>r.required && r.digest)){
      const evidence=await verifyEvidence(env,workspace,job,row.occurrence_key,row.version!,blockers);
      const s=JSON.parse(row.snapshot_json!);
      const fields=await fieldsFor(env,workspace,row.revision_id);
      const saved=JSON.parse(row.answers_json!);
      const {answers}=applicableFormAnswers(fields,saved);
      if(canonical(saved)!==canonical(answers))blockers.push({code:'ANSWER_REVIEW_REQUIRED',occurrence_key:row.occurrence_key});
      if(await hash(s)!==row.digest || s.schema_version!==1 || s.workspace_id!==workspace || s.job_id!==job || s.policy_id!==state.policy_id ||
         s.occurrence_key!==row.occurrence_key || s.form_revision_id!==row.revision_id || s.answer_version!==row.version ||
         !row.signer || s.signer!==row.signer || s.intent_version!==revision || canonical(s.answers)!==canonical(answers) ||
         canonical(s.evidence)!==canonical(evidence))blockers.push({code:'SIGNOFF_INVALID',occurrence_key:row.occurrence_key});
    }
    if(blockers.length)return blocked(blockers);
    writes.push(env.DB.prepare("UPDATE compliance_jobs SET version=version+1,status='COMPLETED',operation_id=? WHERE workspace_id=? AND id=?").bind(op,...scope));
    const hasVisits=await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compliance_visit_events'").first();
    if(hasVisits){
      writes.push(env.DB.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
        SELECT v.workspace_id,v.visit_id,v.version+1,v.job_id,v.technician_id,v.starts_at,v.duration_minutes,'CANCELLED','Job completed',?,? || ':' || v.visit_id
        FROM compliance_visit_events v
        WHERE v.workspace_id=? AND v.job_id=? AND v.status='SCHEDULED'
          AND v.version=(SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)
          AND EXISTS(SELECT 1 FROM compliance_operations WHERE id=?)`)
        .bind(auth.userId,op,workspace,job,op));
    }
  }
  if (!slot && await communicationStorageReady(env.DB)) {
    const now = clock();
    writes.push(...cancelQueuedReminders(env.DB, workspace, job, now,
      "EXISTS (SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=? AND operation_id=? AND status='COMPLETED')",
      [workspace, job, op]));
    const review = await prepareCommunication(env, { workspace, job, kind: 'REVIEW', actor: auth.userId, now, completionId: op });
    if (review) writes.push(...review.statements);
  }
  const condition=slot?' AND '+grant:'';
  // Recheck the exact trusted performer and responsible-business names in the
  // same guarded operation that writes the immutable signing snapshot.
  const identityCondition=crossReady?` AND EXISTS(SELECT 1 FROM cross_company_compliance_assignment_current ai
    JOIN cross_company_compliance_performing_technicians pi ON pi.assignment_id=ai.assignment_id
    JOIN workspaces wi ON wi.id=ai.responsible_workspace_id
    JOIN users ui ON ui.id=pi.technician_user_id AND ui.disabled=0
    LEFT JOIN workspace_technician_profiles ti ON ti.workspace_id=ai.responsible_workspace_id AND ti.user_id=ui.id AND ti.active=1
    WHERE ai.assignment_id=? AND ai.primary_workspace_id=j.workspace_id AND ai.job_id=j.id
      AND wi.name IS ? AND COALESCE(NULLIF(TRIM(ti.display_name),''),NULLIF(TRIM(ui.display_name),''),NULLIF(TRIM(ui.email),'')) IS ?)` : '';
  const operation=env.DB.prepare(`INSERT INTO compliance_operations SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 ${access}
    AND j.status='OPEN' AND j.version=? AND ${epoch}=? ${condition} ${identityCondition})`)
    .bind(op,workspace,auth.userId,action,job,state.version,fingerprint,...args,state.version,state.epoch,...(slot?grantArgs():[]),...(crossReady?[participantIdentity?.assignment_id,participantIdentity?.business_name,participantIdentity?.technician_name]:[]));
  try {
  try{await env.DB.batch([operation,...writes]);}
  catch{
    const result=await replay();if(result)return result;
    return fail('OPERATION_UNCONFIRMED');
  }
  return await replay()??fail('OPERATION_UNCONFIRMED');
  } catch { return fail('OPERATION_UNCONFIRMED'); }
}
