import { buildApiUrl } from './g01Client.ts';
import { generateUuid } from '../utils/uuid.ts';

// Re-auth can remount the compliance view. Keep bearer session material in this
// module's memory only; never write it to web storage, IndexedDB, or logs.
const signingSessionMemory=new Map<string,{actorId:string;secret:string}>();
const signingSessionKey=(workspace:string,job:string)=>JSON.stringify([workspace,job]);

/** Best-effort server revocation before Firebase sign-out; session secrets are cleared locally either way. */
export async function revokeSigningSessionsForLogout(actorId:string,getToken:()=>Promise<string>,reason:'OWNER_REQUEST'|'ACCOUNT_CHANGED'='OWNER_REQUEST'):Promise<{attempted:number;revoked:number}> {
 const sessions=[...signingSessionMemory.entries()].filter(([,session])=>session.actorId===actorId);
 if(!sessions.length)return {attempted:0,revoked:0};
 let token:string,tokenTimer:ReturnType<typeof setTimeout>|undefined;
 try{
  token=await Promise.race([getToken(),new Promise<string>((_,reject)=>{tokenTimer=setTimeout(()=>reject(new Error('token_timeout')),2000);})]);
 }catch{for(const [key] of sessions)signingSessionMemory.delete(key);return {attempted:sessions.length,revoked:0};}
 finally{if(tokenTimer)clearTimeout(tokenTimer);}
 const results=await Promise.all(sessions.map(async([key,session])=>{
  try{
   const [workspace,job]=JSON.parse(key) as [string,string];
   const response=await fetch(buildApiUrl('/api/v1/workspaces/'+encodeURIComponent(workspace)+'/compliance-jobs/'+encodeURIComponent(job)+'/signing-sessions/revoke'),{
    method:'POST',cache:'no-store',signal:AbortSignal.timeout(4000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({session_secret:session.secret,reason}),
   });
   if(!response.ok)return false;
   const receipt=await response.json().catch(()=>null) as {revoked?:boolean}|null;
   return receipt?.revoked===true;
  }catch{return false;}
  finally{signingSessionMemory.delete(key);}
 }));
 return {attempted:sessions.length,revoked:results.filter(Boolean).length};
}

export type Membership={workspace_id:string;role:string;name:string};
export type Job={started?:number;scheduled?:number|null;id:string;workspace_id:string;title:string;status:string;version:number;archived_at?:string|null;archive_version?:number;workflow_kind?:'TYPED'|'MANUAL';brand_id?:string|null;manual_context?:string|null;manual_baseline_id?:string|null;manual_baseline_version?:number|null;job_type_id?:string|null;policy_id:string|null;assignee_id:string|null;technician:string|null;photo_cap:number|null;photo_count:number;customer_id?:string|null;customer_name?:string|null;site_address?:string|null};
export type JobPageStatus='DRAFT'|'OPEN'|'SCHEDULED'|'IN_PROGRESS'|'CANCELLED'|'COMPLETED';
export type JobPageOptions={page?:number;pageSize?:number;q?:string;status?:JobPageStatus;includeArchived?:boolean};
export type JobPage={jobs:Job[];page:number;page_size:number;total_count:number;total_pages:number;dashboard_totals:{open:number;scheduled:number;in_progress:number}};
export type ManualJobCreateInput={workflow_kind:'MANUAL';brand_id:string;customer_id:string;customer_name:string;title:string;site_address:string;assignee_id:string|null};
export type ManualJobReceipt={job_id:string;operation_id:string;status:'DRAFT'|'OPEN';version:number};
export type ManualDraftSaveReceipt=ManualJobReceipt & {skipped_baseline_revision_ids:string[]};
export type VisitWrite={visit_id:string;version:number;job_id:string;technician_id:string;starts_at:string;duration_minutes:number;status:'SCHEDULED'|'CANCELLED';reason:string};
export type Visit=VisitWrite & {title:string;technician:string;job_status:string};
export type Field={key:string;label:string;type:string;required?:boolean;choices?:string[];visible_when?:{field:string;equals:unknown};validation?:{columns?:Field[];max_rows?:number}};
export type Finding={id:string;reason:string;resolution:string|null};
export type Requirement={occurrence_key:string;revision_id:string;title:string;origin:string;required:number;answer_version:number;signed_digest:string|null;has_signed_history?:number;withdrawal_reason?:string|null;may_sign:number;answers:Record<string,unknown>;needs_answer_review?:boolean;fields:Field[];photos:{id:string;bytes:number}[];findings?:Finding[]};
type VisitEvent=Pick<Visit,'visit_id'|'version'|'status'|'reason'|'starts_at'|'technician'|'duration_minutes'> & {actor:string;occurred_at:string};
export type BillingCustomer={brand_id:string;customer_id:string|null;customer_name:string|null;version:number;state:'UNLINKED'|'LINKED'|'CONFLICT';frozen:number};
export type CustomerContact={contact_person:string|null;email:string|null;phone:string|null};
export type Detail={history?:{operation_id?:string;action:string;actor:string;occurred_at:string}[];visit_history?:VisitEvent[];billing_customer?:BillingCustomer;customer_contact?:CustomerContact|null;job:Job;requirements:Requirement[];manual_baseline_revision_ids?:string[]};
export type JobOperationalData={
 primary_workspace_id:string;job_id:string;owner_workspace_id:string;title:string;site_address:string;detail_version:number;
 archived_at:string|null;archive_version:number;
 notes:{item_id:string;body:string;actor_id:string;occurred_at:string}[];
};
export type JobParticipation={primary_workspace_id:string;job_id:string;other_workspace_id:string;status:string;job_version:number;state:'ACTIVE';version:number};
export type SharedJobParticipation={primary_workspace_id:string;job_id:string;status:string;job_version:number};
export type ComplianceResponsibility={occurrence_key:string;revision_id:string;assignment_version:number;responsible_workspace_id:string;state:'ASSIGNED'|'REVOKED';granted_user_ids:string[];performing_technician_user_id:string|null};
export type ParticipantComplianceRequirement={occurrence_key:string;revision_id:string;required:number;title:string;job_version:number;responsible_workspace_id:string;performing_technician_user_id:string;answer_version:number;may_sign:number;fields:Field[];answers:Record<string,unknown>;autofill?:Record<string,string>;evidence?:{id:string;answer_version:number;byte_length:number;media_type:string|null}[]};
export type ManualTechnicianDeclaration={id:string;version:number;third_party_name:string;organization:string|null;declaration:string;actor_id:string;occurred_at:string};
export type ManualTechnicianDeclarationInput=Pick<ManualTechnicianDeclaration,'id'|'third_party_name'|'organization'|'declaration'>;
export type Blocker={code:string;occurrence_key?:string;field?:string;evidence_id?:string};
type Problem={code?:string;detail?:string;request_id?:string;blockers?:Blocker[]};
export class JobError extends Error {
 constructor(readonly status:number,readonly problem:Problem,readonly reconcile?:()=>Promise<void>){super(problem.detail||({
  401:'Sign in again to continue.',403:'You do not have access to this action.',404:'This job or form is unavailable.',
  412:'Another change was saved. Review the latest version before continuing.',503:'The compliance service is unavailable in this environment.'
 } as Record<number,string>)[status]||'The request could not be confirmed.');}
}
export function isConfirmedRejection(error:unknown){
 return error instanceof JobError && [400,409,412,413,422,428].includes(error.status);
}
export const signIntent='I confirm the saved answers and linked evidence for this form occurrence.';
export const part=encodeURIComponent;
export function jobsClient(token:()=>Promise<string>){
 async function requestUrl<T>(url:string,method='GET',body?:unknown,headers:Record<string,string>={},isCurrent:()=>boolean=()=>true):Promise<T>{
  let authToken:string;
  try{authToken=await token();}
  catch(err){throw new JobError(401,{detail:err instanceof Error?err.message:'Sign in again to continue.'});}
  if(!isCurrent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED',detail:'The workflow selection changed before this request could be sent.'});
  const binary=body instanceof Blob;
  const response=await fetch(buildApiUrl(url),{method,cache:'no-store',signal:AbortSignal.timeout(20000),
   headers:{Authorization:'Bearer '+authToken,...(body===undefined?{}:{'Content-Type':binary?body.type:'application/json'}),...headers},
   body:body===undefined?undefined:binary?body:JSON.stringify(body)});
  const json=await response.json().catch(()=>({}));
  if(!response.ok)throw new JobError(response.status,json);
  return json as T;
 }
 const request=<T>(path:string,method='GET',body?:unknown,headers:Record<string,string>={},isCurrent:()=>boolean=()=>true)=>
  requestUrl<T>('/api/v1/workspaces/'+path,method,body,headers,isCurrent);
 const path=(w:string,j?:string)=>part(w)+'/compliance-jobs'+(j?'/'+part(j):'');
 const form=(w:string,j:string,s:string)=>path(w,j)+'/forms/'+part(s);
 const operational=(job:Job)=>part(job.workspace_id)+'/primary-workspaces/'+part(job.workspace_id)+'/compliance-jobs/'+part(job.id)+'/operational';
 async function mutation<T=unknown>(url:string,method:string,data:unknown,key:string,lookup:string,headers:Record<string,string>={},verifyTarget?:()=>Promise<void>,isCurrent:()=>boolean=()=>true):Promise<T>{
  const ensureCurrent=()=>{if(!isCurrent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED',detail:'The workflow selection changed during visit recovery. Reopen the same work order to check its visit receipt.'});};
  const write=()=>request<T>(url,method,data,{'Idempotency-Key':key,...headers},isCurrent);
  const read=()=>request<T>(lookup,'GET',undefined,{'Idempotency-Key':key},isCurrent);
  try {ensureCurrent();const result=await write();ensureCurrent();return result;}
  catch(e){
   if(e instanceof JobError && e.status<500)throw e;
   try{ensureCurrent();const receipt=await read();ensureCurrent();return receipt;}
   catch(readError){
    ensureCurrent();
    throw new JobError(503,{code:'UNKNOWN_RESULT',detail:'Save outcome unknown. Recover this operation using its original reference.'},async()=>{
     ensureCurrent();
     try{await read();ensureCurrent();}
     catch(receiptError){
      ensureCurrent();
      if(!(receiptError instanceof JobError)||receiptError.status!==404)throw receiptError;
       // A receipt endpoint can also use 404 for an inaccessible or deleted
       // target. Verify the job/form still exists before considering retry.
       if(!verifyTarget)throw receiptError;
       await verifyTarget();
      ensureCurrent();
      // A scoped receipt 404 means this actor still has access to the target,
      // but the idempotent operation has not been recorded. Retry only the
      // original payload with the same key; never mint a new operation here.
      try { ensureCurrent();await write();ensureCurrent(); }
      catch(retryError) {
       if(retryError instanceof JobError && retryError.status<500)throw retryError;
       // The retry may have committed even if its response was lost. Confirm
       // using the same receipt before leaving the UI locked for another try.
       try { ensureCurrent();await read();ensureCurrent();return; }
       catch(finalReceiptError) {
        ensureCurrent();
        if(finalReceiptError instanceof JobError && finalReceiptError.status===404)
         throw new JobError(503,{code:'UNKNOWN_RESULT',detail:'The retry response was unavailable and its receipt is still missing. Recover this operation using its original reference.'});
        throw finalReceiptError;
       }
      }
     }
    });
   }
  }
 }
 const verifyJobTarget=(job:Job,occurrence?:string,isCurrent:()=>boolean=()=>true)=>async()=>{
  const current=await request<Detail>(path(job.workspace_id,job.id),'GET',undefined,{},isCurrent);
  if(current.job.id!==job.id||current.job.workspace_id!==job.workspace_id||
    (occurrence!==undefined&&!current.requirements.some(item=>item.occurrence_key===occurrence)))
   throw new JobError(404,{code:'RESOURCE_NOT_FOUND',detail:'The job or form is no longer available to this account.'});
 };
 const verifyVisitTarget=(workspace:string,data:VisitWrite,isCurrent:()=>boolean=()=>true)=>async()=>{
  const current=await request<Detail>(path(workspace,data.job_id),'GET',undefined,{},isCurrent);
  if(current.job.id!==data.job_id||current.job.workspace_id!==workspace||current.job.status!=='OPEN'||
    current.job.assignee_id!==data.technician_id||current.job.workflow_kind!=='MANUAL')
   throw new JobError(404,{code:'RESOURCE_NOT_FOUND',detail:'The open work order or assigned technician is no longer available in this workspace.'});
 };
 return {
  visits:(w:string,isCurrent:()=>boolean=()=>true)=>request<Visit[]>(part(w)+'/visits','GET',undefined,{},isCurrent),
  saveVisit:(w:string,data:VisitWrite,key:string,verifyManualTarget=false,isCurrent:()=>boolean=()=>true)=>mutation(part(w)+'/visits','POST',data,key,part(w)+'/visits',{},verifyManualTarget?verifyVisitTarget(w,data,isCurrent):undefined,isCurrent),
  publishedTypes:(w:string)=>request<{id:string;name:string;brand_id?:string;billing_customer_required?:boolean;current_policy_version_id:string;missing_mandatory_forms:string[];required_forms:{code:string;title:string|null;revision_id:string|null;mapped:boolean}[];optional_forms:{code:string;title:string|null;revision_id:string|null;mapped:boolean}[]}[]>(path(w)+'?view=creation-options'),
  manualBaselineForBrand:(workspace:string,brand:string)=>request<{configured:boolean;brand_id:string;context_key:string;version:number;revision_ids:string[];approval_reference?:string;reason?:string;approved_by?:string;approved_at?:string}>(part(workspace)+'/compliance-jobs?view=manual-baseline&brand_id='+part(brand)+'&context_key=GENERAL'),
  publishedManualBaselineForms:(workspace:string,brand:string)=>request<{id:string;title:string;display_version?:string|null;brand_id:string;status:string;published_revision_id:string|null}[]>(part(workspace)+'/form-definitions?published=1').then(rows=>rows.filter(row=>row.brand_id===brand&&row.status==='ACTIVE'&&!!row.published_revision_id)),
  setManualBaseline:(workspace:string,body:{brand_id:string;context_key:'GENERAL';revision_ids:string[];approval_reference:string;reason:string},version:number,key:string)=>request<{baseline_id:string;configured:true;version:number;revision_ids:string[]}>(part(workspace)+'/compliance-jobs?operation=SET_BASELINE','POST',body,{'If-Match':'"'+version+'"','Idempotency-Key':key}),
  updateJob:(job:Job,action:'ASSIGN'|'CANCEL'|'ADD',input:Record<string,unknown>,key:string,isCurrent:()=>boolean=()=>true)=>{
    const url=path(job.workspace_id,job.id)+'?operation='+action;
    return mutation(url,'POST',input,key,url,{'If-Match':'"'+job.version+'"'},verifyJobTarget(job,undefined,isCurrent),isCurrent);
  },
  operationalData:(job:Job,isCurrent:()=>boolean=()=>true)=>
   request<JobOperationalData>(operational(job),'GET',undefined,{},isCurrent),
  updateOperationalDetail:(job:Job,version:number,input:{title:string;site_address:string},key:string,isCurrent:()=>boolean=()=>true)=>{
   const url=operational(job)+'/detail';
   return mutation<JobOperationalData>(url,'PUT',input,key,operational(job),{'If-Match':'"'+version+'"'},verifyJobTarget(job,undefined,isCurrent),isCurrent);
  },
  addJobNote:(job:Job,body:string,key:string,isCurrent:()=>boolean=()=>true)=>{
   const url=operational(job)+'/notes';
   return mutation<JobOperationalData>(url,'POST',{body},key,operational(job),{},verifyJobTarget(job,undefined,isCurrent),isCurrent);
  },
  archiveJob:(job:Job,action:'ARCHIVE'|'RESTORE',version:number,key:string,isCurrent:()=>boolean=()=>true)=>{
   const url=operational(job)+'/archive';
   return mutation<JobOperationalData>(url,'POST',{action},key,url,{'If-Match':'"'+version+'"'},verifyJobTarget(job,undefined,isCurrent),isCurrent);
  },
  openManual:(job:Job,key:string,isCurrent:()=>boolean=()=>true)=>{
   if(job.workflow_kind!=='MANUAL')return Promise.reject(new TypeError('Only a manual draft can be opened for scheduling.'));
   const url=path(job.workspace_id,job.id)+'?operation=OPEN';
   return mutation<ManualJobReceipt>(url,'POST',{},key,url,{'If-Match':'"'+job.version+'"'},verifyJobTarget(job,undefined,isCurrent),isCurrent);
  },
  listManualDeclarations:(w:string,j:string,isCurrent:()=>boolean=()=>true)=>
   request<{declarations:ManualTechnicianDeclaration[]}>(path(w,j)+'?view=manual-declarations','GET',undefined,{},isCurrent),
  addManualDeclaration:(w:string,j:string,input:ManualTechnicianDeclarationInput,isCurrent:()=>boolean=()=>true)=>
   request<ManualTechnicianDeclaration>(path(w,j)+'?view=manual-declarations','POST',input,{},isCurrent),
  reviseManualDeclaration:(w:string,j:string,input:ManualTechnicianDeclarationInput,expectedVersion:number,isCurrent:()=>boolean=()=>true)=>
   request<ManualTechnicianDeclaration>(path(w,j)+'?view=manual-declarations','PUT',input,{'If-Match':'"'+expectedVersion+'"'},isCurrent),
  manualBaseline:(job:Job)=>request<{configured:boolean;revision_ids:string[]}>(path(job.workspace_id)+'?view=manual-baseline&brand_id='+part(job.brand_id??'')+'&context_key='+part(job.manual_context??'GENERAL')+'&baseline_id='+part(job.manual_baseline_id??'')+'&version='+part(String(job.manual_baseline_version??''))),
  formOptions:(job:Job)=>request<{id:string;title:string;version:string;display_version:string}[]>(path(job.workspace_id,job.id)+'?view=form-options'),
  technicians:(w:string)=>request<{id:string;display_name?:string|null}[]>(path(w)+'?view=technicians'),
  createManual:(w:string,input:ManualJobCreateInput,key:string,isCurrent:()=>boolean=()=>true)=>request<ManualJobReceipt>(path(w),'POST',input,{'Idempotency-Key':key},isCurrent),
  create:(w:string,title:string,type:string,policy:string,key:string,assignee:string|null,customer_name:string,site_address:string,billing_customer_id?:string)=>request<{job_id:string}>(path(w),'POST',
   {title,job_type_id:type,expected_policy_id:policy,assignee_id:assignee,customer_name,site_address,billing_customer_id},{'Idempotency-Key':key}),
  billingCustomers:(w:string,brand:string)=>request<{customers:{id:string;name:string}[]}>(part(w)+'/customers?brand='+part(brand)),
  createBillingCustomer:(w:string,brand:string,name:string,email:string,key:string)=>
    request<{customer:{id:string;name:string}}>(part(w)+'/customers','POST',{name,email,brand_affiliations:[brand]},{'Idempotency-Key':key}),
  setBillingCustomer:(job:Job,customer_id:string,reason:string,version:number)=>
    request<BillingCustomer>(path(job.workspace_id,job.id)+'/billing-customer','PUT',{customer_id,reason},{'If-Match':'"'+version+'"'}),
  async list(w:string,includeArchived=false){let after:string|null=null;const rows:Job[]=[];
   do{const query=new URLSearchParams();if(includeArchived)query.set('include_archived','1');if(after)query.set('after',after);const page:{jobs:Job[];after:string|null}=await request(path(w)+(query.size?'?'+query.toString():''));rows.push(...page.jobs);after=page.after;}while(after);
   return rows;
  },
  listPage:(w:string,options:JobPageOptions={},isCurrent:()=>boolean=()=>true)=>{
   const query=new URLSearchParams();query.set('page',String(options.page??1));query.set('page_size',String(options.pageSize??10));
   if(options.q?.trim())query.set('q',options.q.trim());if(options.status)query.set('status',options.status);if(options.includeArchived)query.set('include_archived','1');
   return request<JobPage>(path(w)+'?'+query.toString(),'GET',undefined,{},isCurrent);
  },
  listAllPage:(options:JobPageOptions={},isCurrent:()=>boolean=()=>true)=>{
   const query=new URLSearchParams();query.set('page',String(options.page??1));query.set('page_size',String(options.pageSize??10));
   if(options.q?.trim())query.set('q',options.q.trim());if(options.status)query.set('status',options.status);if(options.includeArchived)query.set('include_archived','1');
   return requestUrl<JobPage>('/api/v1/compliance-jobs?'+query.toString(),'GET',undefined,{},isCurrent);
  },
  listParticipations:(primaryWorkspaceId:string,jobId:string,actingWorkspaceId=primaryWorkspaceId,isCurrent:()=>boolean=()=>true)=>
   request<{participations:JobParticipation[]}>(path(primaryWorkspaceId,jobId)+'?view=participation&acting_workspace_id='+part(actingWorkspaceId),'GET',undefined,{},isCurrent),
  complianceResponsibilities:(job:Pick<Job,'workspace_id'|'id'>,isCurrent:()=>boolean=()=>true)=>
   request<{assignments:ComplianceResponsibility[]}>(path(job.workspace_id,job.id)+'?view=compliance-responsibility','GET',undefined,{},isCurrent),
  setComplianceResponsibility:(job:Pick<Job,'workspace_id'|'id'>,input:{occurrence_key:string;responsible_workspace_id:string;performing_technician_user_id:string|null;user_ids:string[];state:'ASSIGNED'|'REVOKED'},version:number,isCurrent:()=>boolean=()=>true)=>
   request<ComplianceResponsibility>(path(job.workspace_id,job.id)+'?view=compliance-responsibility','POST',input,{'If-Match':'"'+version+'"'},isCurrent),
  listSharedJobs:(actingWorkspaceId:string,page=1,pageSize=20,isCurrent:()=>boolean=()=>true)=>
   requestUrl<{participations:SharedJobParticipation[];page:number;page_size:number;total_count:number;total_pages:number}>(
    '/api/v1/compliance-jobs?view=participation&acting_workspace_id='+part(actingWorkspaceId)+'&page='+page+'&page_size='+pageSize,'GET',undefined,{},isCurrent),
  participantComplianceList:(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,isCurrent:()=>boolean=()=>true)=>
   request<{requirements:{occurrence_key:string;revision_id:string}[]}>(path(primaryWorkspaceId,jobId)+'?view=participant-compliance-list&acting_workspace_id='+part(actingWorkspaceId),'GET',undefined,{},isCurrent),
  participantComplianceDetail:(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,occurrenceKey:string,isCurrent:()=>boolean=()=>true)=>
   request<{requirement:ParticipantComplianceRequirement}>(path(primaryWorkspaceId,jobId)+'?view=participant-compliance&acting_workspace_id='+part(actingWorkspaceId)+'&occurrence_key='+part(occurrenceKey),'GET',undefined,{},isCurrent),
  participantComplianceSave:async(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,requirement:ParticipantComplianceRequirement,answers:Record<string,unknown>,key:string,isCurrent:()=>boolean=()=>true)=>{
   const url=path(primaryWorkspaceId,jobId)+'?view=participant-compliance&acting_workspace_id='+part(actingWorkspaceId)+'&occurrence_key='+part(requirement.occurrence_key);
   const write=()=>request<{answer_version:number;operation_id:string}>(url,'PATCH',{expected_answer_version:requirement.answer_version,answers},{'If-Match':'"'+requirement.job_version+'"','Idempotency-Key':key},isCurrent);
   try{return await write();}catch(error){if(error instanceof JobError&&error.status<500)throw error;throw new JobError(503,{code:'UNKNOWN_RESULT',detail:'Save outcome unknown. Check the original operation before editing again.'},async()=>{await write();});}
  },
  participantComplianceSign:async(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,requirement:ParticipantComplianceRequirement,key:string,isCurrent:()=>boolean=()=>true,links:Record<string,string[]>={})=>{
   const bytes=crypto.getRandomValues(new Uint8Array(32));const secret=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
   const sessionPath=path(primaryWorkspaceId,jobId)+'/signing-sessions?acting_workspace_id='+part(actingWorkspaceId);
   const issued=await request<{enabled:boolean}>(sessionPath,'POST',{session_secret:secret,occurrence_key:requirement.occurrence_key},{'Idempotency-Key':generateUuid()},isCurrent);
   if(!issued.enabled)throw new JobError(503,{code:'SIGNING_SESSION_UNAVAILABLE',detail:'A protected signing session is required.'});
   const url=form(primaryWorkspaceId,jobId,requirement.occurrence_key)+'/sign?acting_workspace_id='+part(actingWorkspaceId);
   const verify=async()=>{const current=await request<{requirement:ParticipantComplianceRequirement}>(path(primaryWorkspaceId,jobId)+'?view=participant-compliance&acting_workspace_id='+part(actingWorkspaceId)+'&occurrence_key='+part(requirement.occurrence_key),'GET',undefined,{},isCurrent);if(current.requirement.occurrence_key!==requirement.occurrence_key||current.requirement.responsible_workspace_id!==actingWorkspaceId)throw new JobError(404,{code:'RESOURCE_NOT_FOUND'});};
   return mutation(url,'POST',{expected_job_version:requirement.job_version,answer_version:requirement.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:links},key,url,{'X-CABMS-Signing-Session':secret},verify,isCurrent);
  },
  participantComplianceUpload:async(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,requirement:ParticipantComplianceRequirement,blob:Blob,isCurrent:()=>boolean=()=>true)=>{
   const base=form(primaryWorkspaceId,jobId,requirement.occurrence_key)+'/evidence';const scope='?acting_workspace_id='+part(actingWorkspaceId);const key=generateUuid();
   const stage=()=>request<{upload_id:string;status:string}>(base+scope,'POST',blob,{'If-Match':'"'+requirement.job_version+'"','X-Answer-Version':String(requirement.answer_version),'Idempotency-Key':key},isCurrent);
   const finish=async(upload:{upload_id:string;status:string})=>{if(upload.status==='verified')return;const record=base+'/'+part(upload.upload_id);try{await request(record+'/finalize'+scope,'POST',undefined,{},isCurrent);}catch(error){if(error instanceof JobError&&error.status<500)throw error;const current=await request<{status:string}>(record+scope,'GET',undefined,{},isCurrent);if(current.status!=='verified')throw error;}};
   try{await finish(await stage());}catch(error){if(error instanceof JobError&&error.status<500)throw error;throw new JobError(503,{code:'UNKNOWN_RESULT',detail:'Upload outcome unknown. Check the original upload before continuing.'},async()=>{await finish(await stage());});}
  },
  participantCompliancePhoto:async(actingWorkspaceId:string,primaryWorkspaceId:string,jobId:string,occurrenceKey:string,id:string,signal:AbortSignal,isCurrent:()=>boolean=()=>true)=>{
   const authToken=await token();if(!isCurrent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED'});
   const url='/api/v1/workspaces/'+form(primaryWorkspaceId,jobId,occurrenceKey)+'/evidence/'+part(id)+'/content?acting_workspace_id='+part(actingWorkspaceId);
   const response=await fetch(buildApiUrl(url),{cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),headers:{Authorization:'Bearer '+authToken}});
   if(!response.ok)throw new JobError(response.status,await response.json().catch(()=>({})));const blob=await response.blob();if(!isCurrent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED'});return blob;
  },
  changeParticipation:(primaryWorkspaceId:string,jobId:string,participantWorkspaceId:string,actingWorkspaceId:string,
    action:'add'|'reactivate'|'revoke',version:number,key:string,isCurrent:()=>boolean=()=>true)=>{
   const url=path(primaryWorkspaceId,jobId)+'?view=participation&action='+action+'&participant_workspace_id='+part(participantWorkspaceId)+'&acting_workspace_id='+part(actingWorkspaceId);
   return request<{primary_workspace_id:string;job_id:string;participant_workspace_id:string;state:'ACTIVE'|'REVOKED';version:number;operation_id:string}>(
    url,'POST',{}, {'If-Match':'"'+version+'"','Idempotency-Key':key},isCurrent);
  },
  detail:(w:string,j:string,isCurrent:()=>boolean=()=>true)=>request<Detail>(path(w,j),'GET',undefined,{},isCurrent),
  withdraw:(job:Job,r:Requirement,decision:boolean,reason:string,key:string)=>{
   const url=form(job.workspace_id,job.id,r.occurrence_key)+(decision?'/withdrawal-decision':'/withdrawal-request');
   return mutation(url,'POST',{reason,expected_job_version:job.version},key,url,{},verifyJobTarget(job,r.occurrence_key));
  },
  finding:(job:Job,r:Requirement,reason:string,key:string,findingId?:string)=>{
   const url=form(job.workspace_id,job.id,r.occurrence_key)+(findingId?'/finding-resolution':'/finding');
   return mutation(url,'POST',{reason,expected_job_version:job.version,...(findingId?{finding_id:findingId}:{})},key,url,{},verifyJobTarget(job,r.occurrence_key));
  },
  save:(job:Job,r:Requirement,answers:Record<string,unknown>,key:string)=>mutation(path(job.workspace_id,job.id),'PATCH',
   {occurrence_key:r.occurrence_key,expected_answer_version:r.answer_version,answers},key,form(job.workspace_id,job.id,r.occurrence_key)+'/answer-receipt',{'If-Match':'"'+job.version+'"'},verifyJobTarget(job,r.occurrence_key)),
  sign:(actor:string,job:Job,r:Requirement,links:Record<string,string[]>,key:string)=>{
   const url=form(job.workspace_id,job.id,r.occurrence_key)+'/sign',cached=signingSessionMemory.get(signingSessionKey(job.workspace_id,job.id));
   const session=cached?.actorId===actor?cached.secret:undefined;
   return mutation(url,'POST',{expected_job_version:job.version,answer_version:r.answer_version,intent_version:'cabms-form-attestation-v1',evidence_by_field:links},key,url,session?{'X-CABMS-Signing-Session':session}:{},verifyJobTarget(job,r.occurrence_key)).catch(error=>{
    if(error instanceof JobError&&error.problem.blockers?.some(blocker=>blocker.code==='RECENT_SIGN_IN_REQUIRED'))signingSessionMemory.delete(signingSessionKey(job.workspace_id,job.id));
    throw error;
   });
  },
  signingSessionsEnabled:(workspace:string,job:string)=>request<{enabled:boolean}>(part(workspace)+'/compliance-jobs/'+part(job)+'/signing-sessions').then(result=>result.enabled),
  issueSigningSession:async(actor:string,workspace:string,job:string,occurrence:string,key:string)=>{
   const bytes=crypto.getRandomValues(new Uint8Array(32));
   const secret=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
   const result=await request<{enabled:boolean;expires_at_ms:number}>(part(workspace)+'/compliance-jobs/'+part(job)+'/signing-sessions','POST',
    {session_secret:secret,occurrence_key:occurrence},{'Idempotency-Key':key});
   if(result.enabled)signingSessionMemory.set(signingSessionKey(workspace,job),{actorId:actor,secret});
   return result;
  },
  revokeSigningSession:async(actor:string,workspace:string,job:string,reason:'OWNER_REQUEST'|'ACCOUNT_CHANGED'|'MEMBERSHIP_CHANGED'|'REPLACED')=>{
   const key=signingSessionKey(workspace,job),cached=signingSessionMemory.get(key);
   if(!cached||cached.actorId!==actor&&reason!=='ACCOUNT_CHANGED'){signingSessionMemory.delete(key);return false;}
   const response=await request<{revoked:boolean}>(part(workspace)+'/compliance-jobs/'+part(job)+'/signing-sessions/revoke','POST',
    {session_secret:cached.secret,reason});
   signingSessionMemory.delete(key);
   return response.revoked;
  },
  clearSigningSession:(_actor:string,workspace:string,job:string)=>signingSessionMemory.delete(signingSessionKey(workspace,job)),
  complete:(job:Job,key:string)=>{const url=path(job.workspace_id,job.id)+'/complete';return mutation(url,'POST',{expected_job_version:job.version},key,url,{},verifyJobTarget(job));},
  async photo(workspace:string,jobId:string,occurrence:string,id:string,signal:AbortSignal){
   const pathToPhoto=form(workspace,jobId,occurrence)+'/evidence/'+part(id)+'/content';
   const response=await fetch(buildApiUrl('/api/v1/workspaces/'+pathToPhoto),{
    cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),headers:{Authorization:'Bearer '+await token()},
   });
   if(!response.ok)throw new JobError(response.status,await response.json().catch(()=>({})));
   return response.blob();
  },
  async upload(job:Job,r:Requirement,blob:Blob){
   const url=form(job.workspace_id,job.id,r.occurrence_key)+'/evidence';
   const key=generateUuid();
   const stage=()=>request<{upload_id:string;status:string}>(url,'POST',blob,{
    'If-Match':'"'+job.version+'"','X-Answer-Version':String(r.answer_version),'Idempotency-Key':key,
   });
   const finalize=async(upload:{upload_id:string;status:string})=>{
    if(upload.status==='verified')return;
    const record=url+'/'+part(upload.upload_id);
    try{await request(record+'/finalize','POST');}
    catch(e){
     if(e instanceof JobError&&e.status<500)throw e;
     const current=await request<{status:string}>(record);
     if(current.status!=='verified')throw e;
    }
   };
   try{await finalize(await stage());}
   catch(e){
    if(e instanceof JobError&&e.status<500)throw e;
    try{await finalize(await stage());}
    catch(retry){
     if(retry instanceof JobError&&retry.status<500)throw retry;
     throw new JobError(503,{detail:'Photo upload could not be confirmed. Recover the operation to retry the same upload.'},async()=>{await finalize(await stage());});
    }
   }
  }
 };
}
export type JobsClient=ReturnType<typeof jobsClient>;

export async function resizePhoto(file:File,cap:number):Promise<Blob>{
 if(!['image/png','image/jpeg','image/webp'].includes(file.type))throw Error('Choose a JPEG, PNG or WebP photo.');
 const target=Math.min(500*1024,cap);
 if(file.size<=target)return file;
 const image=await createImageBitmap(file);
 try{
  let scale=Math.min(1,2000/Math.max(image.width,image.height));
  for(let i=0;i<8;i++){
   const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(image.width*scale));canvas.height=Math.max(1,Math.round(image.height*scale));
   const ctx=canvas.getContext('2d');if(!ctx)break;
   ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);
   const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',0.82));
   if(blob && blob.size<=target)return blob;
   scale*=0.75;
  }
  throw Error('This photo exceeds the configured upload limit after resizing.');
 }finally{image.close();}
}

export type ManualDraftAttempt={input:ManualJobCreateInput;revisionIds:readonly string[];explicitRepeatRevisionIds:readonly string[];createKey:string;addKeys:readonly string[];workspace:string;receipt?:ManualJobReceipt};
export function createManualDraftAttempt(input:ManualJobCreateInput,revisionIds:readonly string[],createKey:string,explicitRepeatRevisionIds:readonly string[]=[]):ManualDraftAttempt {
 return {input:{...input},revisionIds:[...revisionIds],explicitRepeatRevisionIds:[...explicitRepeatRevisionIds],createKey,addKeys:revisionIds.map(()=>generateUuid()),workspace:''};
}
export async function saveManualDraftWithForms(api:Pick<JobsClient,'createManual'|'detail'|'updateJob'>,workspace:string,attempt:ManualDraftAttempt,isCurrent:()=>boolean=()=>true):Promise<ManualDraftSaveReceipt> {
 const target=attempt.workspace||workspace;
 if(attempt.workspace&&attempt.workspace!==workspace)throw new TypeError('Manual draft recovery workspace mismatch.');
 const ensureCurrent=()=>{if(!isCurrent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED',detail:'Workspace, role or account changed during work-order setup. The saved job remains attached to its original workspace; reopen that workspace to continue.'});};
 let receipt=attempt.receipt;
 if(!attempt.workspace)attempt.workspace=target;
 if(!receipt) { ensureCurrent(); receipt=await api.createManual(target,attempt.input,attempt.createKey,isCurrent); attempt.receipt=receipt; }
 ensureCurrent();
 let detail=await api.detail(target,receipt.job_id,isCurrent);
 ensureCurrent();
 if(detail.job.id!==receipt.job_id||detail.job.workspace_id!==target||detail.job.workflow_kind!=='MANUAL')throw new TypeError('Manual draft target mismatch.');
 let current=detail.job;
 const pinnedBaselineRevisions=current.workflow_kind==='MANUAL'?(detail.manual_baseline_revision_ids??[]):[];
 const skippedBaselineRevisionIds:string[]=[];
 for(let i=0;i<attempt.revisionIds.length;i++) {
  ensureCurrent();
  const revisionId=attempt.revisionIds[i];
  const occurrenceKey=(attempt.explicitRepeatRevisionIds.includes(revisionId)?'manual-repeat:':'manual-extra:')+attempt.createKey+':'+i;
  const addKey=attempt.addKeys[i];
  // These attachments are automatic create-selection. Avoid turning a pinned
  // or pending sealed baseline occurrence into a second ADDITIONAL occurrence.
  // Explicit repeats remain a separate user action/occurrence, never inferred here.
  if(pinnedBaselineRevisions.includes(revisionId)&&!attempt.explicitRepeatRevisionIds.includes(revisionId)){
   skippedBaselineRevisionIds.push(revisionId);continue;
  }
  if(!addKey||!/^[A-Za-z0-9_-]{1,128}$/.test(addKey))throw new TypeError('Invalid manual draft attachment operation key.');
  if(detail.requirements.some(r=>r.occurrence_key===occurrenceKey&&r.revision_id===revisionId))continue;
  try { await api.updateJob(current,'ADD',{revision_id:revisionId,occurrence_key:occurrenceKey,reason:'Added during manual draft setup',required:true},addKey,isCurrent); }
  catch(error) { ensureCurrent(); detail=await api.detail(target,receipt.job_id,isCurrent); ensureCurrent(); if(!detail.requirements.some(r=>r.occurrence_key===occurrenceKey&&r.revision_id===revisionId))throw error; }
  ensureCurrent();
  detail=await api.detail(target,receipt.job_id,isCurrent);
  ensureCurrent();
  if(!detail.requirements.some(r=>r.occurrence_key===occurrenceKey&&r.revision_id===revisionId))throw new Error('Manual draft attachment could not be confirmed.');
  current=detail.job;
 }
 detail=await api.detail(target,receipt.job_id,isCurrent);
 ensureCurrent();
 return {...receipt,version:detail.job.version,status:detail.job.status as 'DRAFT'|'OPEN',skipped_baseline_revision_ids:skippedBaselineRevisionIds};
}
