import {OperationalJobsPanel} from './DashboardView.tsx';
import {ReturnToJob} from './ComplianceFormsView.tsx';
import {JobSearch,WorkOrdersHeader} from './JobsView.tsx';
import {BrandLogo} from '../components/BrandLogo.tsx';
import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {applicableFormAnswers} from '../../contracts/applicableFormAnswers.ts';
import {isConfirmedRejection,JobError,resizePhoto,signIntent,createManualDraftAttempt,saveManualDraftWithForms,type ComplianceResponsibility,type Detail,type Field,type Job,type JobOperationalData,type JobsClient,type Membership,type Requirement,type ManualJobCreateInput,type ManualDraftAttempt} from '../services/complianceJobsClient.ts';
import {generateUuid} from '../utils/uuid.ts';
import {JobInvoicePanel} from './JobInvoicePanel.tsx';
import {parseVisitDateTimeIso} from './ScheduleView.tsx';
import {BillingCustomerPicker,JobBillingCustomer} from './JobBillingCustomer.tsx';
import type {invoicesClient} from '../services/invoicesClient.ts';
import {clearComplianceResume,saveComplianceResume} from '../services/complianceResume.ts';
import type { ManualWorkflowCustomerSelection } from '../components/ManualWorkflowCustomerSearch.tsx';
import {technicianDisplayLabel} from '../utils/technicianDisplayLabel.ts';
import { WorkflowHelpTooltip } from '../components/WorkflowHelpTooltip.tsx';
import { AccessibleConfirmDialog } from '../components/AccessibleConfirmDialog.tsx';
import {useFormCatalog} from '../hooks/useFormCatalog.ts';
import {JobFormSelector,type FormCatalogItem} from '../components/JobFormSelector.tsx';
import {FontAwesomeIcon} from '@fortawesome/react-fontawesome';
import {faExternalLinkAlt} from '@fortawesome/free-solid-svg-icons';
import {DatePicker} from '../components/DatePicker.tsx';

type Screen='dashboard'|'jobs'|'compliance';
type Props={actorId:string;initialJob?:Pick<Job,'workspace_id'|'id'>;initialJobNonce?:string;onInitialJobAdopted?:(nonce:string)=>void;initialCustomer?:ManualWorkflowCustomerSelection;initialJobTypeId?:string;onCustomerSelectionConsumed?:()=>void;onCustomerSelectionRejected?:()=>void;onJobTypeSelected?:(jobTypeId:string)=>void;onWorkOrderSelected?:(job:{id:string;workspace_id:string;title?:string;status?:Job['status'];version?:number;workflow_kind?:Job['workflow_kind']}|null)=>void;onWorkOrderCreated?:(job:{id:string;workspace_id:string;appointment?:{date:string;time:string}})=>void;onStartManualWorkflow?:(context:{workspaceId:string})=>void;initialOccurrenceKey?:string;resumeNotice?:string;onResumeResolved?:()=>void;onForm?:()=>void;activeWorkspace?:string;onWorkspace?:(id:string)=>void;onOpenDocuments?:(job:{id:string;workspace_id:string;title:string})=>void;api:JobsClient;invoiceApi?:ReturnType<typeof invoicesClient>;memberships:Membership[];screen:Screen;onJobs:()=>void;onLogin:()=>Promise<void>;isCurrentActor?:()=>boolean;workflowEmbedded?:boolean};
const statusLabel={DRAFT:'Draft',OPEN:'Open',SCHEDULED:'Scheduled',IN_PROGRESS:'In progress',COMPLETED:'Completed',CANCELLED:'Cancelled'};
const dashboardStatusKeys:readonly (keyof typeof statusLabel)[]=['OPEN','SCHEDULED','IN_PROGRESS'];
const jobKey=(job:Pick<Job,'workspace_id'|'id'>)=>JSON.stringify([job.workspace_id,job.id]);
export const sharedDiscoveryScopeCurrent=(business:string,activeWorkspace:string,businessContext:string)=>business!=='all'&&(!activeWorkspace||business===activeWorkspace||businessContext===activeWorkspace);
export const workOrderSelectionReportKey=(job:Pick<Job,'workspace_id'|'id'|'title'|'status'|'workflow_kind'> & Partial<Pick<Job,'version'>>)=>
 JSON.stringify([job.workspace_id,job.id,job.title,job.status,job.version,job.workflow_kind]);
const assignedTechnicianLabel=(job:Pick<Job,'technician'|'assignee_id'>)=>job.technician?.trim()||
 (job.assignee_id?technicianDisplayLabel(null):'Unassigned technician');
function jobStatuses(job:Job):string[]{
 if(job.status!=='OPEN')return [job.status];
 return ['OPEN',...(job.scheduled?['SCHEDULED']:[]),...(job.started?['IN_PROGRESS']:[])];
}
const blockerLabel:Record<string,string>={SIGNOFF_REQUIRED:'Sign the current answers',ANSWERS_REQUIRED:'Save the form answers',EVIDENCE_REQUIRED:'Attach verified evidence',
 EVIDENCE_REFERENCE_INVALID:'Choose a verified photo for this field',EVIDENCE_INVALID:'Evidence failed verification',EVIDENCE_UNAVAILABLE:'Evidence storage is unavailable',
 ANSWER_INVALID:'Review the response',FAILED_ANSWER:'Correct the failed check',UNRESOLVED_FINDING:'Resolve the compliance finding',INSTANCE_REQUIRED:'Required form instance is missing',
 EMPTY_POLICY:'Review the empty compliance policy',ANSWER_REVIEW_REQUIRED:'Review and save the applicable answers, then sign again',RECENT_SIGN_IN_REQUIRED:'Sign in again before signing',AUTOFILL_UNAVAILABLE:'Required job or assignee auto-fill details are missing',JOB_CANCELLED:'This job was cancelled',JOB_COMPLETED:'This job is already closed'};
const brands:Record<string,string>={solarcell:'Solarcell',smart_home:'Gold Coast Smart Home Solutions',cctv:'Gold Coast CCTV'};
function Brand({id}:{id:string}){return <span className={'cw-brand cw-'+id}><BrandLogo brandId={id} variant="mark"/>{brands[id]??id}</span>;}
const describe=(e:unknown)=>e instanceof Error?e.message:'The service is unavailable. Try again.';
function Control({field,value,previewValue,onChange}:{field:Field;value:unknown;previewValue?:string|null;onChange:(v:unknown)=>void}){
 const id='cw-field-'+field.key, label=field.label||field.key;
 const opts=field.choices?.length?field.choices:({PASS_FAIL:['PASS','FAIL'],PASS_FAIL_NA:['PASS','FAIL','NA'],YES_NO_NA:['YES','NO','NA']} as Record<string,string[]>)[field.type];
 if(['PHOTO','FILE','SIGNATURE'].includes(field.type))return null;
 if(field.type==='READONLY_AUTOFILL'){
  return <label className="cw-field" htmlFor={id}>{label}{field.required?' (required)':''}<span className="text-xs opacity-75"> · Auto-filled</span>
   <input id={id} type="text" readOnly disabled value={String(value===undefined?previewValue??'':value??'')} placeholder="Populated by CABMS when answers are saved"/>
  </label>;
 }
 if(field.type==='REPEATABLE_TABLE'){
  const rows=Array.isArray(value)?value as Record<string,unknown>[]:[];
  const columns=field.validation?.columns??[];
  const updateCell=(rowIndex:number,columnKey:string,nextValue:unknown)=>onChange(rows.map((old,index)=>index===rowIndex?{...old,[columnKey]:nextValue}:old));
  const removeRow=(rowIndex:number)=>onChange(rows.filter((_,index)=>index!==rowIndex));
  return <fieldset><legend>{label}</legend>
   <div className="hidden overflow-x-auto md:block"><table className="w-full border-collapse text-left"><caption className="sr-only">{label}</caption><thead><tr><th scope="col" className="p-2">Row</th>{columns.map(col=><th key={col.key} scope="col" className="p-2">{col.label||col.key}{col.required?' (required)':''}</th>)}<th scope="col" className="p-2">Actions</th></tr></thead>
    <tbody>{rows.map((row,i)=><tr key={i} className="border-t"><th scope="row" className="p-2">Row {i+1}</th>{columns.map(col=><td key={col.key} className="p-2"><Control field={{...col,key:field.key+'-desktop-'+i+'-'+col.key}} value={row[col.key]} onChange={v=>updateCell(i,col.key,v)}/></td>)}<td className="p-2"><button type="button" onClick={()=>removeRow(i)}>Remove row {i+1}</button></td></tr>)}</tbody>
   </table></div>
   <div className="md:hidden">{rows.map((row,i)=><fieldset key={i} className="mb-3 rounded border p-2"><legend>Row {i+1}</legend>{columns.map(col=><Control key={col.key} field={{...col,key:field.key+'-mobile-'+i+'-'+col.key}} value={row[col.key]} onChange={v=>updateCell(i,col.key,v)}/>)}
    <button type="button" onClick={()=>removeRow(i)}>Remove row {i+1}</button></fieldset>)}</div>
   <button type="button" aria-label={`Add row to ${label}`} disabled={rows.length>=(field.validation?.max_rows??100)} onClick={()=>onChange([...rows,{}])}>Add row</button>
   <span className="sr-only">{rows.length} of {field.validation?.max_rows??100} rows</span></fieldset>;
 }
 if(field.type==='CHECKBOX')return <label className="cw-check"><input id={id} type="checkbox" checked={value===true} onChange={e=>onChange(e.target.checked)}/>{label}{field.required?' (required)':''}</label>;
 const text=String(value??'');
 if(field.type==='DATE')return <DatePicker id={id} label={label} value={text} onChange={onChange as (value:string)=>void} required={field.required} allowClear={!field.required}/>;
 return <label className="cw-field" htmlFor={id}>{label}{field.required?' (required)':''}
  {field.type==='MULTISELECT'?<select multiple id={id} value={Array.isArray(value)?value as string[]:[]} onChange={e=>onChange(Array.from(e.target.selectedOptions,o=>o.value))}>{field.choices?.map(o=><option key={o}>{o}</option>)}</select>:
  opts?<select id={id} value={text} onChange={e=>onChange(e.target.value)}><option value="">Select a response</option>{opts.map(o=><option key={o}>{o}</option>)}</select>:
  field.type==='LONG_TEXT'?<textarea id={id} value={text} onChange={e=>onChange(e.target.value)}/>:
  <input id={id} type={({NUMBER:'number',DATE:'date',DATETIME:'datetime-local'} as Record<string,string>)[field.type]??'text'} value={field.type==='DATETIME'&&text?toLocalDateTime(text):text}
   onChange={e=>onChange(field.type==='NUMBER'&&e.target.value!==''?Number(e.target.value):field.type==='DATETIME'&&e.target.value?new Date(e.target.value).toISOString():e.target.value)}/>}
 </label>;
}
function toLocalDateTime(value:string){const d=new Date(value);return Number.isNaN(d.getTime())?'':new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
function displayStringMap(value:unknown):Record<string,string|null>{
 if(!value||typeof value!=='object'||Array.isArray(value))return {};
 const entries=Object.entries(value);
 return entries.every(([,item])=>typeof item==='string'||item===null)?value as Record<string,string|null>:{};
}
export function ComplianceWork({actorId,api,memberships,screen,onJobs,onLogin,activeWorkspace,onWorkspace,onOpenDocuments,onForm,initialJob,initialJobNonce,onInitialJobAdopted,initialCustomer,initialJobTypeId,onCustomerSelectionConsumed,onCustomerSelectionRejected,onJobTypeSelected,onWorkOrderSelected,onWorkOrderCreated,onStartManualWorkflow,initialOccurrenceKey,resumeNotice,onResumeResolved,invoiceApi,isCurrentActor,workflowEmbedded=false}:Props){
 const [business,setBusiness]=useState('all'),[filter,setFilter]=useState('OPEN'),[showArchived,setShowArchived]=useState(false),[jobs,setJobs]=useState<Job[]>([]),[selected,select]=useState<Pick<Job,'workspace_id'|'id'>|null>(initialJob??null);
 const [query,setQuery]=useState(''),[jobPage,setJobPage]=useState(1),[pageInfo,setPageInfo]=useState<{page:number;page_size:number;total_count:number;total_pages:number}|null>(null);
 const [dashboardTotals,setDashboardTotals]=useState<{open:number;scheduled:number;in_progress:number}|null>(null);
 const [businessContext,setBusinessContext]=useState(activeWorkspace??'');
 const [detail,setDetail]=useState<Detail|null>(null),[slot,setSlot]=useState(initialOccurrenceKey??''),[listLoading,setListLoading]=useState(true),[detailLoading,setDetailLoading]=useState(false),[listError,setListError]=useState(''),[listErrorContext,setListErrorContext]=useState(''),[detailError,setDetailError]=useState(''),[detailErrorContext,setDetailErrorContext]=useState(''),[detailStale,setDetailStale]=useState(false),[detailVersionFloor,setDetailVersionFloor]=useState<{context:string;key:string;version:number}|null>(null),[tick,reload]=useState(0),[detailRetry,retryDetail]=useState(0);
 const [resumeMessage,setResumeMessage]=useState(resumeNotice??'');
 const [offline,setOffline]=useState(!navigator.onLine);
 const reportedWorkOrder=useRef('');
 const initialJobTargetKey=initialJob?jobKey(initialJob):'';
 const previousInitialJobTarget=useRef(initialJobTargetKey);
 const initialJobChanged=previousInitialJobTarget.current!==initialJobTargetKey;
 if(initialJobChanged)previousInitialJobTarget.current=initialJobTargetKey;
 useEffect(()=>{const update=()=>setOffline(!navigator.onLine);window.addEventListener('offline',update);window.addEventListener('online',update);return()=>{window.removeEventListener('offline',update);window.removeEventListener('online',update);};},[]);
 useEffect(()=>{if(resumeNotice)setResumeMessage(resumeNotice);},[resumeNotice]);
 useEffect(()=>{if(initialOccurrenceKey)setSlot(initialOccurrenceKey);},[initialOccurrenceKey]);
 useLayoutEffect(()=>{
  if(!initialJob)return;
  if(selected&&selected.id===initialJob.id&&selected.workspace_id===initialJob.workspace_id){if(initialJobNonce)onInitialJobAdopted?.(initialJobNonce);return;}
  setDetail(null);setSlot('');select(initialJob);if(initialJobNonce)onInitialJobAdopted?.(initialJobNonce);
 },[initialJob?.id,initialJob?.workspace_id,initialJobNonce]);
 useEffect(()=>{
  const embeddedMismatch=workflowEmbedded&&!!activeWorkspace&&selected?.workspace_id!==activeWorkspace;
  const filteredMismatch=business!=='all'&&!!activeWorkspace&&selected?.workspace_id!==activeWorkspace;
  if((embeddedMismatch||filteredMismatch)&&selected){
   if(initialJob?.id===selected.id&&initialJob.workspace_id===selected.workspace_id)return;
   select(null);setDetail(null);setSlot('');
  }
 },[activeWorkspace,selected,business,workflowEmbedded,initialJob]);
 const list=screen==='dashboard'||!selected;
 const scope=[...new Set(memberships.map(m=>m.workspace_id))].join(',');
 const pageStatus=filter==='DRAFT'||filter==='OPEN'||filter==='SCHEDULED'||filter==='IN_PROGRESS'||filter==='CANCELLED'||filter==='COMPLETED'?filter:undefined;
 // Use the B2 global endpoint for All Businesses and its workspace endpoint
 // for one selected business, including the server-derived status filters.
 const pagedJobs=(screen==='jobs'||screen==='dashboard')&&
  (business==='all'?typeof api.listAllPage==='function':typeof api.listPage==='function');
 // Keep list/detail responses tied to the identity and workspace context that
 // requested them. A same-context refresh can retain the current rows, while
 // a changed account or workspace never renders the previous context's data.
 const membershipContext=JSON.stringify(memberships.map(m=>[m.workspace_id,m.role]).sort(([a],[b])=>String(a).localeCompare(String(b))));
 const dataContext=JSON.stringify([actorId,membershipContext,scope,business,activeWorkspace??'',showArchived,pagedJobs?query.trim():'',pagedJobs?filter:'',pagedJobs?jobPage:1]);
 const [loadedListContext,setLoadedListContext]=useState('');
 const selectedContext=JSON.stringify([actorId,membershipContext,scope,activeWorkspace??'',selected?.workspace_id??'',selected?.id??'']);
 const [loadedDetailContext,setLoadedDetailContext]=useState('');
 const visibleListError=listErrorContext===dataContext?listError:'';
 const visibleDetailError=detailErrorContext===selectedContext?detailError:'';
 const contextListLoading=listLoading||(loadedListContext!==dataContext&&!visibleListError);
 const initialTarget=!!selected&&!!initialJob&&initialJob.id===selected.id&&initialJob.workspace_id===selected.workspace_id;
 const initialJobPending=initialJobChanged&&!!initialJob&&!initialTarget;
 const selectedAuthorized=!!selected&&memberships.some(m=>m.workspace_id===selected.workspace_id)&&
  (business==='all'||selected.workspace_id===business||initialTarget);
 const latestContext=useRef({actorId,dataContext,selectedContext});
 latestContext.current={actorId,dataContext,selectedContext};
 const latestSelected=useRef(selected);latestSelected.current=selected;
 const latestDetail=useRef(detail);latestDetail.current=detail;
 const latestDetailVersionFloor=useRef(detailVersionFloor);latestDetailVersionFloor.current=detailVersionFloor;
 const contextGeneration=useRef(0),detailGenerationContext=useRef(selectedContext),detailRequestGeneration=useRef(0),listRequestGeneration=useRef(0),listMutationContext=useRef(dataContext),listMutationRevision=useRef(0),listMutationOverrides=useRef(new Map<string,{revision:number;job:Job}>());
 useLayoutEffect(()=>{
  if(detailGenerationContext.current!==selectedContext){detailGenerationContext.current=selectedContext;contextGeneration.current+=1;}
  if(listMutationContext.current!==dataContext){listMutationContext.current=dataContext;listMutationRevision.current=0;listMutationOverrides.current.clear();}
 },[selectedContext,dataContext]);
 const contextIsCurrent=(context:string)=>latestContext.current.selectedContext===context&&(!isCurrentActor||isCurrentActor());
 const detailFloorFor=(context:string,requestedJob:Pick<Job,'workspace_id'|'id'>)=>{
  const floor=latestDetailVersionFloor.current;
  return floor?.context===context&&floor.key===jobKey(requestedJob)?floor.version:undefined;
 };
 const requestFullDetail=async(requestedJob:Pick<Job,'workspace_id'|'id'>,requestContext:string,requestContextGeneration:number,requestGeneration:number,isLive:()=>boolean):Promise<Detail|null>=>{
  const current=()=>isLive()&&contextGeneration.current===requestContextGeneration&&detailRequestGeneration.current===requestGeneration&&contextIsCurrent(requestContext);
  let loaded:Detail;
  try{loaded=await api.detail(requestedJob.workspace_id,requestedJob.id);}
  catch(error){
   if(!current())return null;
   let floor=detailFloorFor(requestContext,requestedJob);
   if(typeof floor!=='number')throw error;
   if(!current())return null;
   try{loaded=await api.detail(requestedJob.workspace_id,requestedJob.id);}
   catch(retryError){if(!current())return null;if(retryError instanceof JobError&&(retryError.status===401||retryError.status===403||retryError.status===404))throw retryError;throw new Error(`The latest job detail could not be confirmed at version ${floor}. ${describe(retryError)}`);}
   if(!current()||loaded.job.workspace_id!==requestedJob.workspace_id||loaded.job.id!==requestedJob.id)return null;
   floor=detailFloorFor(requestContext,requestedJob);
   if(typeof floor==='number'&&(typeof loaded.job.version!=='number'||loaded.job.version<floor))throw new Error(`The server still returned job detail older than the latest list version ${floor}. Retry loading job details before editing.`);
   return loaded;
  }
  if(!current()||loaded.job.workspace_id!==requestedJob.workspace_id||loaded.job.id!==requestedJob.id)return null;
  let floor=detailFloorFor(requestContext,requestedJob);
  if(typeof floor==='number'&&(typeof loaded.job.version!=='number'||loaded.job.version<floor)){
   try{loaded=await api.detail(requestedJob.workspace_id,requestedJob.id);}
   catch(error){if(!current())return null;if(error instanceof JobError&&(error.status===401||error.status===403||error.status===404))throw error;throw new Error(`The latest job detail could not be confirmed at version ${floor}. ${describe(error)}`);}
   if(!current()||loaded.job.workspace_id!==requestedJob.workspace_id||loaded.job.id!==requestedJob.id)return null;
   floor=detailFloorFor(requestContext,requestedJob);
   if(typeof floor==='number'&&(typeof loaded.job.version!=='number'||loaded.job.version<floor))throw new Error(`The server still returned job detail older than the latest list version ${floor}. Retry loading job details before editing.`);
  }
  return loaded;
 };
 useEffect(()=>{
  let live=true;
  const requestGeneration=++listRequestGeneration.current;
  const mutationRevisionAtStart=listMutationRevision.current;
  if(loadedListContext!==dataContext)setJobs([]);
  setListLoading(true);setListError('');setListErrorContext('');
  const authorizedWorkspaces=new Set(scope.split(',').filter(w=>w&&(business==='all'||business===w)));
  const pageRequests:Promise<Awaited<ReturnType<JobsClient['listPage']>>[]>|null=pagedJobs
   ?business==='all'
    ?(authorizedWorkspaces.size?api.listAllPage({page:jobPage,pageSize:10,q:query.trim(),status:pageStatus,includeArchived:showArchived}).then(page=>[page]):Promise.resolve([]))
    :(authorizedWorkspaces.size?Promise.all([...authorizedWorkspaces].map(w=>api.listPage(w,{page:jobPage,pageSize:10,q:query.trim(),status:pageStatus,includeArchived:showArchived}))):Promise.resolve([]))
   :null;
  const load:Promise<{rows:Job[];page?:Awaited<ReturnType<JobsClient['listPage']>>}>=pageRequests
   ?pageRequests.then(pages=>({rows:pages.flatMap(page=>page.jobs),page:pages[0]}))
   :Promise.all([...authorizedWorkspaces].map(w=>api.list(w,showArchived))).then(pages=>({rows:pages.flat()}));
  load
   .then(result=>{if(live&&listRequestGeneration.current===requestGeneration&&latestContext.current.dataContext===dataContext){
    const first=result.page;
    // A refreshed count can make the currently selected offset page invalid.
    // Discard that response and let the new page/context issue a fresh request;
    // never render “Page N of fewer pages” or stale rows from the old page.
    if(first&&jobPage>Math.max(1,first.total_pages)){setJobPage(Math.max(1,first.total_pages));return;}
    setPageInfo(first?{page:first.page,page_size:first.page_size,total_count:first.total_count,total_pages:first.total_pages}:null);
    setDashboardTotals(first?.dashboard_totals??(!authorizedWorkspaces.size?{open:0,scheduled:0,in_progress:0}:null));
    const unique=new Map<string,Job>();for(const job of result.rows)if(authorizedWorkspaces.has(job.workspace_id))unique.set(jobKey(job),job);const rows=[...unique.values()].map(job=>{const override=listMutationOverrides.current.get(jobKey(job));return override&&override.revision>mutationRevisionAtStart&&(!job.version||!override.job.version||override.job.version>=job.version)?override.job:job;});setJobs(rows);setLoadedListContext(dataContext);
    const target=latestSelected.current;
    if(target){const listed=rows.find(job=>job.workspace_id===target.workspace_id&&job.id===target.id);const activeContext=latestContext.current.selectedContext;const currentDetail=latestDetail.current&&jobKey(latestDetail.current.job)===jobKey(target)?latestDetail.current:undefined;const currentFloor=latestDetailVersionFloor.current?.context===activeContext&&latestDetailVersionFloor.current.key===jobKey(target)?latestDetailVersionFloor.current.version:undefined;if(typeof listed?.version==='number'&&(!currentDetail||typeof currentDetail.job.version!=='number'||listed.version>currentDetail.job.version)&&(typeof currentFloor!=='number'||listed.version>currentFloor)){const nextFloor={context:activeContext,key:jobKey(target),version:listed.version};latestDetailVersionFloor.current=nextFloor;setDetailVersionFloor(nextFloor);if(currentDetail){setDetailStale(true);retryDetail(n=>n+1);}}}}})
   .catch(e=>{if(live&&listRequestGeneration.current===requestGeneration&&latestContext.current.dataContext===dataContext){setListError(describe(e));setListErrorContext(dataContext);}})
   .finally(()=>{if(live&&listRequestGeneration.current===requestGeneration&&latestContext.current.dataContext===dataContext)setListLoading(false);});
  return()=>{live=false;};
 },[api,scope,business,showArchived,actorId,tick,dataContext,pagedJobs,jobPage,query,pageStatus]);
 useEffect(()=>{
  if(!selected||loadedListContext!==dataContext)return;
  const listed=jobs.find(job=>job.workspace_id===selected.workspace_id&&job.id===selected.id);
  if(typeof listed?.version!=='number')return;
  const context=selectedContext,key=jobKey(selected);
  const currentDetail=latestDetail.current&&jobKey(latestDetail.current.job)===key?latestDetail.current:undefined;
  const previousFloor=latestDetailVersionFloor.current?.context===context&&latestDetailVersionFloor.current.key===key?latestDetailVersionFloor.current.version:undefined;
  const floor=Math.max(listed.version,typeof currentDetail?.job.version==='number'?currentDetail.job.version:0,previousFloor??0);
  if(floor>(previousFloor??-1)){
   const nextFloor={context,key,version:floor};latestDetailVersionFloor.current=nextFloor;setDetailVersionFloor(nextFloor);
   if(currentDetail&&typeof currentDetail.job.version==='number'&&currentDetail.job.version<floor){setDetailStale(true);retryDetail(n=>n+1);}
  }
 },[selected,loadedListContext,dataContext,selectedContext,jobs]);
 useEffect(()=>{
  let live=true;
  const effectRequestGeneration=++detailRequestGeneration.current;
  if(!list&&selected&&selectedAuthorized&&!initialJobPending){
   const requestContext=selectedContext;
   const requestContextGeneration=contextGeneration.current;
   const requestGeneration=effectRequestGeneration;
   const requestedJob={workspace_id:selected.workspace_id,id:selected.id};
   if(loadedDetailContext!==requestContext){setDetail(null);setLoadedDetailContext('');setDetailStale(false);}
   setDetailLoading(true);setDetailError('');setDetailErrorContext('');
   void requestFullDetail(requestedJob,requestContext,requestContextGeneration,requestGeneration,()=>live).then(d=>{
    if(!d)return;
    if(!live||contextGeneration.current!==requestContextGeneration||detailRequestGeneration.current!==requestGeneration||!contextIsCurrent(requestContext)||d.job.workspace_id!==requestedJob.workspace_id||d.job.id!==requestedJob.id)return;
    if(initialOccurrenceKey){
     const sameForm=d.requirements.some(requirement=>requirement.occurrence_key===initialOccurrenceKey);
     if(!sameForm){
      setResumeMessage('Sign-in succeeded, but this job or form is no longer available in this workspace. Any unsaved answers remain in this browser tab; reopen the job only if you still have access.');
      onResumeResolved?.();
      setDetail(d);setLoadedDetailContext(requestContext);setSlot('');
      return;
     }
     setResumeMessage('Returned to your workspace, job and form. Your saved answers are preserved. Review them and confirm again before signing.');
     onResumeResolved?.();
    }
    setDetail(d);setLoadedDetailContext(requestContext);setDetailStale(false);
   }).catch(e=>{if(live){
    if(contextGeneration.current!==requestContextGeneration||detailRequestGeneration.current!==requestGeneration||!contextIsCurrent(requestContext))return;
    if(initialOccurrenceKey&&e instanceof JobError&&[401,403,404].includes(e.status)){
     setResumeMessage('Sign-in succeeded, but CABMS could not reopen this workspace, job or form. Any unsaved answers remain in this browser tab; verify your account access before reopening it.');
     onResumeResolved?.();
    }
    setDetailError(describe(e));setDetailErrorContext(requestContext);setDetailStale(true);
   }}).finally(()=>{if(live&&contextGeneration.current===requestContextGeneration&&detailRequestGeneration.current===requestGeneration&&contextIsCurrent(requestContext))setDetailLoading(false);});
  }
  else if(list||selected){setDetail(null);setLoadedDetailContext('');setDetailError('');setDetailErrorContext('');setDetailStale(false);setDetailLoading(false);}
  return()=>{live=false;};
 },[api,list,selected,selectedContext,selectedAuthorized,initialJobPending,initialOccurrenceKey,onResumeResolved,detailRetry]);
 const open=(j:Job)=>{onWorkspace?.(j.workspace_id);setDetail(null);select(j);setSlot('');onWorkOrderSelected?.({id:j.id,workspace_id:j.workspace_id,title:j.title});onJobs();};
 const back=()=>{select(null);setSlot('');};
 const role=memberships.find(m=>m.workspace_id===selected?.workspace_id)?.role;
 const [creationWorkspace,setCreationWorkspace]=useState<string|null>(null);
 const workspace=activeWorkspace??memberships[0]?.workspace_id;
 const destination=business==='all'?workspace:business;
 const creationCustomer=creationWorkspace&&initialCustomer?.workspaceId===creationWorkspace?initialCustomer:undefined;
 const canManageFormDefinitions=memberships.some(m=>m.workspace_id===creationWorkspace&&(m.role==='owner_admin'||m.role==='super_admin'));
 const allowedDestination=(id:string|undefined|null)=>memberships.some(m=>m.workspace_id===id && m.role!=='technician');
 const hasStatus=(j:Job,status:string)=>status==='all'||jobStatuses(j).includes(status);
 const staleBusinessFilter=business!=='all'&&!!activeWorkspace&&business!==activeWorkspace&&businessContext!==activeWorkspace;
 const contextJobs=loadedListContext===dataContext&&!staleBusinessFilter?jobs:[];
 // A paginated response has already applied the server's search/status rules.
 // Do not narrow it again: server-supported fields such as job ID may not be
 // present in the client-side projection used by the legacy cursor filter.
 const matches=pagedJobs?contextJobs:contextJobs.filter(j=>hasStatus(j,filter)&&[j.title,j.customer_name,j.site_address,j.technician].some(value=>value?.toLowerCase().includes(query.trim().toLowerCase())));
 const pageCount=Math.max(1,pageInfo?.total_pages??1);
 const autoSelectJob=activeWorkspace?matches.find(j=>j.workspace_id===activeWorkspace):matches[0];
 useEffect(()=>{
  if(screen==='jobs'&&!contextListLoading&&!selected&&autoSelectJob&&typeof api.detail==='function'&&typeof window!=='undefined'&&window.innerWidth>=1024){
   select({workspace_id:autoSelectJob.workspace_id,id:autoSelectJob.id});
  }
 },[screen,contextListLoading,selected,autoSelectJob,api]);
 const register=(rows=matches)=><div className="cabms-card cw-panel">{rows.length===0?<p>No jobs match these filters.</p>:rows.map(j=><button className="cw-row" key={j.workspace_id+j.id} onClick={()=>open(j)}><span><Brand id={j.workspace_id}/><strong>{j.title}</strong><small>{assignedTechnicianLabel(j)}</small></span><span className="flex flex-wrap justify-end gap-1">{jobStatuses(j).map(status=><span key={status} className="cw-pill">{statusLabel[status as keyof typeof statusLabel]??status}</span>)}</span><span aria-hidden="true">›</span></button>)}</div>;
 const pager=pagedJobs&&pageInfo&&!contextListLoading&&!visibleListError&&<nav aria-label="Job pages" className="flex flex-wrap items-center justify-center gap-1" data-testid="job-pagination">
   <button type="button" aria-label="Previous page" disabled={jobPage<=1} onClick={()=>setJobPage(page=>Math.max(1,page-1))}>Previous</button>
   {Array.from({length:Math.min(5,pageCount)},(_,index)=>Math.min(Math.max(1,jobPage-2),Math.max(1,pageCount-4))+index).map(number=><button type="button" key={number} aria-label={`Page ${number}`} aria-current={number===jobPage?'page':undefined} disabled={number===jobPage} onClick={()=>setJobPage(number)}>{number}</button>)}
   <button type="button" aria-label="Next page" disabled={jobPage>=pageCount} onClick={()=>setJobPage(page=>Math.min(pageCount,page+1))}>Next</button>
   <span role="status" aria-live="polite">Page {jobPage} of {pageCount} - {pageInfo.total_count} jobs</span>
  </nav>;
 const visibleDetail=loadedDetailContext===selectedContext?detail:null;
 useEffect(()=>{
  if(!visibleDetail)return;
  const key=workOrderSelectionReportKey(visibleDetail.job);
  if(reportedWorkOrder.current===key)return;
  reportedWorkOrder.current=key;
  onWorkOrderSelected?.({id:visibleDetail.job.id,workspace_id:visibleDetail.job.workspace_id,title:visibleDetail.job.title,status:visibleDetail.job.status,version:visibleDetail.job.version,workflow_kind:visibleDetail.job.workflow_kind});
 },[visibleDetail?.job.id,visibleDetail?.job.workspace_id,visibleDetail?.job.title,visibleDetail?.job.status,visibleDetail?.job.version,visibleDetail?.job.workflow_kind,onWorkOrderSelected]);
 const complianceJobs=activeWorkspace?contextJobs.filter(j=>j.workspace_id===activeWorkspace):contextJobs;
 return <section className="cw space-y-6" aria-label="Compliance operations">
 {resumeMessage&&<p role={resumeNotice?'alert':'status'} className="cw-alert">{resumeMessage}</p>}
 {offline&&<p role="status" className="cw-alert">Offline. Draft answers can be edited. Reconnect to save them to the job.</p>}
 {!workflowEmbedded&&screen!=='dashboard'&&<nav aria-label="Job breadcrumb" className="cw-crumb"><span>Operations</span><span aria-hidden="true">/</span>
 <button onClick={back}>Jobs &amp; Operations</button>{!list&&<><span>/</span><button onClick={()=>setSlot('')}>Job detail</button></>}{!list&&slot&&<span>/ Form</span>}</nav>}
 {screen==='jobs'&&<WorkOrdersHeader operational embedded={workflowEmbedded} onCreate={destination&&allowedDestination(destination)?()=>setCreationWorkspace(destination):undefined} onStartManualWorkflow={destination&&allowedDestination(destination)&&onStartManualWorkflow?()=>onStartManualWorkflow({workspaceId:destination}):undefined}/>}
  {creationWorkspace&&screen==='jobs'&&<CreateJob key={creationWorkspace} workspace={creationWorkspace} canManageFormDefinitions={canManageFormDefinitions} initialCustomer={creationCustomer} initialJobTypeId={initialJobTypeId} onJobTypeSelected={onJobTypeSelected} onCustomerSelectionConsumed={onCustomerSelectionConsumed} onCustomerSelectionRejected={onCustomerSelectionRejected} workflowEmbedded={workflowEmbedded}
  businessName={brands[creationWorkspace]??memberships.find(m=>m.workspace_id===creationWorkspace)?.name??creationWorkspace}
  canSubmit={allowedDestination(creationWorkspace)&&destination===creationWorkspace} api={api}
  isCurrentContext={()=>latestContext.current.actorId===actorId&&latestContext.current.dataContext===dataContext&&allowedDestination(creationWorkspace)&&destination===creationWorkspace&&(!isCurrentActor||isCurrentActor())}
  close={()=>setCreationWorkspace(null)} created={job=>{const createdJob={id:job.id,workspace_id:job.workspace_id};setCreationWorkspace(null);reload(n=>n+1);setDetail(null);setSlot('');select(createdJob);onWorkOrderSelected?.(job);onWorkOrderCreated?.(job);}}/>}
 {screen==='compliance'&&<section className="cabms-card cw-compliance-header" aria-labelledby="compliance-work-title">
  <div>{!workflowEmbedded&&<p className="cw-eyebrow">WORKSPACE OPERATIONS</p>}{workflowEmbedded?<h3 id="compliance-work-title" className="text-base font-bold">Compliance &amp; Forms</h3>:<h1 id="compliance-work-title">Compliance &amp; Forms</h1>}
   <p className="cw-sub">Review job requirements, save answers, attach verified evidence and sign the current version.</p></div>
  {!workflowEmbedded&&<label className="cw-field min-w-0 max-w-full" htmlFor="compliance-work-order">Current work order
    <select id="compliance-work-order" className="min-w-0 w-full max-w-full truncate" value={selected?.id??''} onChange={e=>{const j=complianceJobs.find(item=>item.id===e.target.value);if(j){if(j.workspace_id!==workspace)onWorkspace?.(j.workspace_id);if(selected?.workspace_id!==j.workspace_id||selected.id!==j.id){setDetail(null);select(j);}setSlot('');onWorkOrderSelected?.({id:j.id,workspace_id:j.workspace_id,title:j.title});}else{setDetail(null);select(null);setSlot('');onWorkOrderSelected?.(null);}}}>
    <option value="">Select a work order</option>{complianceJobs.map(j=><option key={j.id} value={j.id}>[{brands[j.workspace_id]??j.workspace_id}] {j.title}</option>)}
   </select>
  </label>}
  {workflowEmbedded&&selected&&<p className="cw-sub" role="status">Current work order: {visibleDetail?.job.title??jobs.find(job=>job.id===selected.id&&job.workspace_id===selected.workspace_id)?.title??'Loading work order...'}</p>}
 </section>}
 {screen==='dashboard'&&<><h1 className="cabms-sr-only">Operations dashboard</h1><div className="grid grid-cols-1 sm:grid-cols-3 gap-4">{dashboardStatusKeys.map(status=><div className="cabms-card relative p-5" key={status}><button data-testid={`dashboard-status-card-${status.toLowerCase()}`} className="w-full pr-10 text-left" aria-pressed={filter===status} onClick={()=>{setJobPage(1);setFilter(status);}}><span>{statusLabel[status]} jobs</span><strong className="block text-2xl font-black">{contextListLoading||visibleListError?'...':pagedJobs?(dashboardTotals?.[status.toLowerCase() as keyof typeof dashboardTotals]??'...'):contextJobs.filter(j=>hasStatus(j,status)).length}</strong></button>{status==='OPEN'&&<div className="absolute right-3 top-3"><WorkflowHelpTooltip label="Open jobs count overlap">Scheduled and In Progress jobs are included in Open. A job can appear in multiple counts, so do not add these figures together.</WorkflowHelpTooltip></div>}</div>)}</div></>}
 {screen!=='compliance'&&<div className="cw-toolbar"><label>Business<select className="w-full" aria-label="Business" title="Filter jobs by business" value={business} onChange={e=>{setBusinessContext(activeWorkspace??'');setJobPage(1);setBusiness(e.target.value);back();}}><option value="all">All authorized businesses</option>{memberships.map(m=><option key={m.workspace_id} value={m.workspace_id}>{brands[m.workspace_id]??m.name}</option>)}</select></label>
 <label>Status<select className="w-full" aria-label="Status" value={filter} onChange={e=>{setJobPage(1);setFilter(e.target.value);}}>{Object.entries(statusLabel).map(([v,label])=><option value={v} key={v}>{label}</option>)}<option value="all">All statuses</option></select></label>
 <label className="cw-check"><input type="checkbox" aria-label="Show archived jobs" checked={showArchived} onChange={e=>{setJobPage(1);setShowArchived(e.target.checked);}}/>Show archived jobs</label></div>}
 {contextListLoading&&<p role="status">Loading jobs and compliance records…</p>}
 {screen==='jobs'&&sharedDiscoveryScopeCurrent(business,activeWorkspace??'',businessContext)&&<SharedJobsDiscovery key={JSON.stringify([actorId,business,activeWorkspace??'',memberships.map(m=>[m.workspace_id,m.role]).sort(([a],[b])=>String(a).localeCompare(String(b)))])} api={api} actorId={actorId} business={business} activeWorkspace={activeWorkspace??''} memberships={memberships} isCurrentActor={isCurrentActor} onLogin={onLogin}/>}
 {visibleListError&&<div role="alert" className="cw-alert">{visibleListError} <button onClick={()=>reload(n=>n+1)}>Retry load</button></div>}
 {!list&&detailLoading&&!visibleDetail&&<p role="status">Loading job details…</p>}
 {!list&&visibleDetailError&&<div role="alert" className="cw-alert">{visibleDetailError} <button onClick={()=>retryDetail(n=>n+1)}>Retry detail</button></div>}
 {screen==='dashboard'&&<OperationalJobsPanel
  heading={business==='all'?'All Businesses Operational Jobs':(brands[business]??memberships.find(m=>m.workspace_id===business)?.name??'Business')+' Operational Jobs'}
  description={business==='all'?'Jobs from all authorized businesses. Each owning-business job appears once.':'Jobs owned by the selected business.'}
  onViewAll={()=>{back();onJobs();}} action="View Jobs & Operations">
  <JobSearch searchQuery={query} setSearchQuery={value=>{setQuery(value);setJobPage(1);}}/>
  {!contextListLoading&&!visibleListError&&register(matches.filter(j=>business==='all'||j.workspace_id===business))}
  {pager}
 </OperationalJobsPanel>}
 <div className={screen==='jobs'?'grid grid-cols-1 lg:grid-cols-12 gap-6':''}>
 {screen==='jobs'&&<aside className={(!list?'hidden lg:block ':'')+'lg:col-span-5 space-y-3'} aria-label="Job directory"><JobSearch searchQuery={query} setSearchQuery={value=>{setQuery(value);setJobPage(1);}}/>{contextListLoading&&!contextJobs.length?<p role="status">Loading jobs...</p>:register(matches.filter(j=>contextJobs.includes(j)))}
  {pager}
 </aside>}
 {screen==='jobs'&&list&&!contextListLoading&&!visibleListError&&<p className="lg:col-span-7 cabms-card p-6">Select a work order to view job details.</p>}
 {screen==='compliance'&&list&&!contextListLoading&&!visibleListError&&(workflowEmbedded?<p className="cabms-card p-4 text-sm text-(--cabms-text-secondary)">Save or select the work order in Step 2 to view its applicable forms here.</p>:complianceJobs.length>0?<p className="cabms-card p-4 text-sm text-(--cabms-text-secondary)">No work order selected. Choose a work order above to view its compliance forms and documents.</p>:<p className="cabms-card p-4 text-sm text-(--cabms-text-secondary)">No accessible work orders in this workspace.</p>)}
 <div className={screen==='jobs'&&!list?'lg:col-span-7 cabms-card p-6 space-y-6':''}>
  {!list&&visibleDetail&&<JobWork key={selectedContext} {...{actorId,detail:visibleDetail,slot,role,api,onLogin,offline,back,invoiceApi,isCurrentActor,onOpenDocuments,workflowEmbedded,screen,memberships,detailStale}} setSlot={s=>{setSlot(s);if(s)onForm?.();else onJobs();}} refreshList={()=>reload(n=>n+1)} refresh={async()=>{const requestContext=selectedContext;const requestContextGeneration=contextGeneration.current;const requestGeneration=++detailRequestGeneration.current;const requestedJob={workspace_id:visibleDetail.job.workspace_id,id:visibleDetail.job.id};if(!contextIsCurrent(requestContext))return;try{const d=await requestFullDetail(requestedJob,requestContext,requestContextGeneration,requestGeneration,()=>true);if(!d||contextGeneration.current!==requestContextGeneration||detailRequestGeneration.current!==requestGeneration||!contextIsCurrent(requestContext))return;const revision=++listMutationRevision.current;listMutationOverrides.current.set(jobKey(d.job),{revision,job:d.job});setDetail(d);setLoadedDetailContext(requestContext);setDetailStale(false);setDetailError('');setDetailErrorContext('');setJobs(items=>items.map(item=>item.workspace_id===d.job.workspace_id&&item.id===d.job.id?(typeof item.version==='number'&&typeof d.job.version==='number'&&item.version>d.job.version?item:d.job):item));}catch(error){if(contextGeneration.current===requestContextGeneration&&detailRequestGeneration.current===requestGeneration&&contextIsCurrent(requestContext)){setDetailStale(true);setDetailError(describe(error));setDetailErrorContext(requestContext);}throw error;}}}/>}
 </div></div></section>;
}
type SharedDiscoveryState={context:string;kind:'loading'|'ready'|'error';rows:Awaited<ReturnType<JobsClient['listSharedJobs']>>['participations'];error:string;totalPages:number};
export function SharedJobsDiscovery({api,actorId,business,activeWorkspace,memberships,isCurrentActor,onLogin}:{api:JobsClient;actorId:string;business:string;activeWorkspace:string;memberships:Membership[];isCurrentActor?:()=>boolean;onLogin?:()=>Promise<void>}){
 const [page,setPage]=useState(1),[retry,setRetry]=useState(0),[state,setState]=useState<SharedDiscoveryState>({context:'',kind:'loading',rows:[],error:'',totalPages:1});
 const membershipContext=JSON.stringify(memberships.map(m=>[m.workspace_id,m.role]).sort(([a],[b])=>String(a).localeCompare(String(b))));
 const context=JSON.stringify([actorId,business,activeWorkspace,membershipContext,page]);
 const latestContext=useRef(context);latestContext.current=context;
 const current=()=>latestContext.current===context&&(!isCurrentActor||isCurrentActor());
 useEffect(()=>{
  let live=true;
  if(typeof api.listSharedJobs!=='function'){
   setState({context,kind:'error',rows:[],error:'Shared-work-order discovery is not available in this client.',totalPages:1});
   return()=>{live=false;};
  }
  void api.listSharedJobs(business,page,20,()=>!isCurrentActor||isCurrentActor()).then(result=>{
   if(!live||!current())return;
   if(page>Math.max(1,result.total_pages)){setPage(Math.max(1,result.total_pages));return;}
   const unique=new Map<string,typeof result.participations[number]>();
   for(const item of result.participations)unique.set(JSON.stringify([item.primary_workspace_id,item.job_id]),item);
   setState({context,kind:'ready',rows:[...unique.values()],error:'',totalPages:Math.max(1,result.total_pages)});
  }).catch(error=>{
   if(live&&current())setState({context,kind:'error',rows:[],error:describe(error),totalPages:1});
  });
  return()=>{live=false;};
 },[api,actorId,business,activeWorkspace,membershipContext,page,retry,isCurrentActor]);
 const matches=state.context===context&&(!isCurrentActor||isCurrentActor());
 const loading=!matches||state.kind==='loading';
 return <section className="cabms-card p-4 space-y-2" aria-label="Shared work orders"><h2>Shared work orders</h2><p className="text-sm text-(--cabms-text-secondary)">Read-only discovery for this business. These references are not merged into All Businesses jobs, and titles or job details are not exposed here.</p>
  {loading&&<p role="status">Loading shared work orders…</p>}
  {!loading&&state.kind==='error'&&<div role="alert"><p>{state.error}</p><button type="button" onClick={()=>setRetry(value=>value+1)}>Retry shared work orders</button></div>}
  {!loading&&state.kind==='ready'&&state.rows.length===0&&<p role="status">No shared work orders were returned for this business.</p>}
  {!loading&&state.kind==='ready'&&state.rows.length>0&&<ul aria-label="Shared work-order references">{state.rows.map(item=><li key={JSON.stringify([item.primary_workspace_id,item.job_id])}><span>Primary business: {item.primary_workspace_id}; reference: {item.job_id}; status: {item.status}; version: {item.job_version}.</span>{typeof api.participantComplianceList==='function'&&typeof api.participantComplianceDetail==='function'&&<SharedComplianceViewer key={JSON.stringify([actorId,business,activeWorkspace,item.primary_workspace_id,item.job_id,membershipContext])} api={api} actorId={actorId} actingWorkspace={business} primaryWorkspace={item.primary_workspace_id} jobId={item.job_id} isCurrentActor={isCurrentActor} onLogin={onLogin}/>}</li>)}</ul>}
  {!loading&&state.kind==='ready'&&<nav aria-label="Shared work-order pages"><button type="button" disabled={page<=1} onClick={()=>setPage(value=>Math.max(1,value-1))}>Previous shared page</button><span role="status">Page {page} of {state.totalPages}; {state.rows.length} references on this page.</span><button type="button" disabled={page>=state.totalPages} onClick={()=>setPage(value=>Math.min(state.totalPages,value+1))}>Next shared page</button></nav>}
 </section>;
}
function SharedPhotoPreview({api,actingWorkspace,primaryWorkspace,jobId,occurrence,id,index,isCurrent}:{api:JobsClient;actingWorkspace:string;primaryWorkspace:string;jobId:string;occurrence:string;id:string;index:number;isCurrent:()=>boolean}){
 const [url,setUrl]=useState(''),[error,setError]=useState('');
 useEffect(()=>{const controller=new AbortController();let active=true,objectUrl='';setUrl('');setError('');void api.participantCompliancePhoto(actingWorkspace,primaryWorkspace,jobId,occurrence,id,controller.signal,()=>active&&isCurrent()).then(blob=>{if(!active||!isCurrent())return;objectUrl=URL.createObjectURL(blob);setUrl(objectUrl);}).catch(()=>{if(active&&isCurrent())setError('Photo unavailable.');});return()=>{active=false;controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};},[api,actingWorkspace,primaryWorkspace,jobId,occurrence,id]);
 return <span>{url&&<img src={url} alt={'Shared photo '+index}/>} {error&&<span role="status">{error}</span>}</span>;
}
export function SharedComplianceViewer({api,actorId,actingWorkspace,primaryWorkspace,jobId,isCurrentActor,onLogin}:{api:JobsClient;actorId:string;actingWorkspace:string;primaryWorkspace:string;jobId:string;isCurrentActor?:()=>boolean;onLogin?:()=>Promise<void>}){
 const [open,setOpen]=useState(false),[loadedContext,setLoadedContext]=useState(''),[list,setList]=useState<{occurrence_key:string;revision_id:string}[]>([]),[detail,setDetail]=useState<Awaited<ReturnType<JobsClient['participantComplianceDetail']>>['requirement']|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState('');
 const [draft,setDraft]=useState<Record<string,unknown>>({});
 const [confirmed,setConfirmed]=useState(false);
 const [signRecovery,setSignRecovery]=useState<JobError|null>(null);
 const [saveRecovery,setSaveRecovery]=useState<JobError|null>(null);
 const [needsReauth,setNeedsReauth]=useState(false);
 const [evidenceLinks,setEvidenceLinks]=useState<Record<string,string[]>>({});
 const [uploadRecovery,setUploadRecovery]=useState<JobError|null>(null);
 const context=JSON.stringify([actorId,actingWorkspace,primaryWorkspace,jobId]);const latest=useRef(context);latest.current=context;const generation=useRef(0);
 const current=(request:number)=>latest.current===context&&generation.current===request&&(!isCurrentActor||isCurrentActor());
 useEffect(()=>{setSignRecovery(null);setSaveRecovery(null);setUploadRecovery(null);return()=>{generation.current++;};},[context]);
 const loadList=async()=>{const request=++generation.current;setLoadedContext(context);setOpen(true);setList([]);setDetail(null);setError('');setLoading(true);try{const response=await api.participantComplianceList(actingWorkspace,primaryWorkspace,jobId,()=>current(request));if(current(request))setList(response.requirements);}catch(e){if(current(request))setError(describe(e));}finally{if(current(request))setLoading(false);}};
 const loadForm=async(occurrence:string)=>{const request=++generation.current;setDetail(null);setConfirmed(false);setEvidenceLinks({});setError('');setLoading(true);try{const response=await api.participantComplianceDetail(actingWorkspace,primaryWorkspace,jobId,occurrence,()=>current(request));if(!current(request))return;if(response.requirement.occurrence_key!==occurrence||response.requirement.responsible_workspace_id!==actingWorkspace)throw new Error('The shared form no longer matches this business.');setDetail(response.requirement);setDraft(response.requirement.answers);}catch(e){if(current(request))setError(describe(e));}finally{if(current(request))setLoading(false);}};
 const save=async()=>{if(!detail||saveRecovery||detail.performing_technician_user_id!==actorId)return;const request=++generation.current;setLoading(true);setError('');try{const answers=Object.fromEntries(Object.entries(draft).filter(([key])=>detail.fields.some(f=>f.key===key&&!['READONLY_AUTOFILL','PHOTO','FILE','SIGNATURE'].includes(f.type))));await api.participantComplianceSave(actingWorkspace,primaryWorkspace,jobId,detail,answers,generateUuid(),()=>current(request));if(current(request))await loadForm(detail.occurrence_key);}catch(e){if(current(request)){setError(describe(e));if(e instanceof JobError&&e.reconcile)setSaveRecovery(e);}}finally{if(current(request))setLoading(false);}};
 const recoverSave=async()=>{if(!detail||!saveRecovery?.reconcile)return;setLoading(true);try{await saveRecovery.reconcile();setSaveRecovery(null);await loadForm(detail.occurrence_key);}catch(e){setError(describe(e));}finally{setLoading(false);}};
 const upload=async(file:File)=>{if(!detail||detail.performing_technician_user_id!==actorId||!detail.answer_version||JSON.stringify(draft)!==JSON.stringify(detail.answers))return;const request=++generation.current;setLoading(true);setError('');try{await api.participantComplianceUpload(actingWorkspace,primaryWorkspace,jobId,detail,await resizePhoto(file,(detail as {max_photo_bytes?:number}).max_photo_bytes??500*1024),()=>current(request));if(current(request))await loadForm(detail.occurrence_key);}catch(e){if(current(request)){setError(describe(e));if(e instanceof JobError&&e.reconcile)setUploadRecovery(e);}}finally{if(current(request))setLoading(false);}};
 const recoverUpload=async()=>{if(!detail||!uploadRecovery?.reconcile)return;setLoading(true);try{await uploadRecovery.reconcile();setUploadRecovery(null);await loadForm(detail.occurrence_key);}catch(e){setError(describe(e));}finally{setLoading(false);}};
 const sign=async()=>{if(!detail||!detail.may_sign||!confirmed||signRecovery||uploadRecovery||JSON.stringify(draft)!==JSON.stringify(detail.answers))return;const request=++generation.current;setLoading(true);setConfirmed(false);setError('');try{await api.participantComplianceSign(actingWorkspace,primaryWorkspace,jobId,detail,generateUuid(),()=>current(request),evidenceLinks);if(current(request))await loadForm(detail.occurrence_key);}catch(e){if(current(request)){const blockers=e instanceof JobError&&Array.isArray(e.problem.blockers)?e.problem.blockers.map(b=>b.code).filter(Boolean).join('; '):'';setError(blockers?`${describe(e)} (${blockers})`:describe(e));if(e instanceof JobError&&e.problem.code==='FRESH_SIGN_IN_REQUIRED')setNeedsReauth(true);if(e instanceof JobError&&e.reconcile)setSignRecovery(e);}}finally{if(current(request))setLoading(false);}};
 const reauthenticate=async()=>{if(!onLogin||!detail)return;const request=++generation.current;setLoading(true);setError('');try{await onLogin();if(!current(request))return;setNeedsReauth(false);await loadForm(detail.occurrence_key);}catch(e){if(current(request))setError(describe(e));}finally{if(current(request))setLoading(false);}};
 const recoverSign=async()=>{if(!detail||!signRecovery?.reconcile)return;setLoading(true);try{await signRecovery.reconcile();setSignRecovery(null);await loadForm(detail.occurrence_key);}catch(e){setError(describe(e));}finally{setLoading(false);}};
 const visible=open&&loadedContext===context&&(!isCurrentActor||isCurrentActor());
 if(isCurrentActor&&!isCurrentActor())return null;
 return <div className="space-y-2"><button type="button" disabled={!!saveRecovery||!!signRecovery||!!uploadRecovery} onClick={()=>{if(visible){generation.current++;setOpen(false);setDetail(null);setList([]);setLoading(false);}else void loadList();}}>{visible?'Close shared forms':'View shared forms'}</button>{visible&&<section aria-label="Shared compliance forms"><p>{detail?.performing_technician_user_id===actorId?'Edit and save your assigned form. Only an authorized signer may sign.':'View only. Editing and signing shared forms are not yet available here.'}</p>{loading&&<p role="status">Loading shared forms…</p>}{error&&<p role="alert">{error}</p>}{!loading&&!error&&!list.length&&<p>No accessible shared forms.</p>}{!loading&&list.map(item=><button type="button" disabled={!!saveRecovery||!!signRecovery||!!uploadRecovery} key={item.occurrence_key} onClick={()=>void loadForm(item.occurrence_key)}>Open form {item.occurrence_key}</button>)}{detail&&<section aria-label="Shared form detail"><h3>{detail.title}</h3>{detail.performing_technician_user_id===actorId&&typeof api.participantComplianceSave==='function'?<><fieldset disabled={loading||!!saveRecovery||!!signRecovery||!!uploadRecovery}>{applicableFormAnswers(detail.fields,draft).applicable.filter(field=>!['PHOTO','FILE','SIGNATURE'].includes(field.type)).map(field=><Control key={field.key} field={field} value={field.type==='READONLY_AUTOFILL'?(draft[field.key]??detail.autofill?.[field.key]):draft[field.key]} onChange={value=>setDraft(previous=>applicableFormAnswers(detail.fields,{...previous,[field.key]:value}).answers)}/>)}</fieldset><button type="button" disabled={loading||!!saveRecovery||!!signRecovery||!!uploadRecovery} onClick={()=>void save()}>Save shared form</button></>:applicableFormAnswers(detail.fields,detail.answers).applicable.map(field=>{const displayValue=detail.answers[field.key]??(field.type==='READONLY_AUTOFILL'?detail.autofill?.[field.key]:undefined);return <div key={field.key}><strong>{field.label}</strong><p>{displayValue===undefined||displayValue===null?'Not provided':typeof displayValue==='string'?String(displayValue):JSON.stringify(displayValue)}</p></div>;})}{detail&&detail.fields.some(field=>field.type==='FILE')&&<p role="status">File evidence is not available in this shared form yet.</p>}{detail&&detail.fields.some(field=>field.type==='PHOTO')&&<section aria-label="Shared form photo evidence"><h4>Photo evidence</h4>{detail.performing_technician_user_id===actorId&&<label>Add photo<input type="file" accept="image/jpeg,image/png,image/webp" disabled={loading||!!saveRecovery||!!signRecovery||!!uploadRecovery||!detail.answer_version||JSON.stringify(draft)!==JSON.stringify(detail.answers)} onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void upload(file);}}/></label>}{applicableFormAnswers(detail.fields,detail.answers).applicable.filter(field=>field.type==='PHOTO').map(field=><fieldset key={field.key} disabled={loading||!!uploadRecovery}><legend>{field.label}{field.required?' (required)':''}</legend>{(detail.evidence??[]).filter(e=>e.answer_version===detail.answer_version).map((item,index)=><label key={item.id}><input type="checkbox" checked={(evidenceLinks[field.key]??[]).includes(item.id)} onChange={e=>{setEvidenceLinks(previous=>({...previous,[field.key]:e.target.checked?[...(previous[field.key]??[]),item.id]:(previous[field.key]??[]).filter(id=>id!==item.id)}));setConfirmed(false);}}/>Photo {index+1}{typeof api.participantCompliancePhoto==='function'&&<SharedPhotoPreview api={api} actingWorkspace={actingWorkspace} primaryWorkspace={primaryWorkspace} jobId={jobId} occurrence={detail.occurrence_key} id={item.id} index={index+1} isCurrent={()=>latest.current===context&&(!isCurrentActor||isCurrentActor())}/>}</label>)}</fieldset>)}</section>}{uploadRecovery&&<div role="alert">The upload outcome needs verification. <button type="button" disabled={loading} onClick={()=>void recoverUpload()}>Check upload outcome</button></div>}{needsReauth&&<div role="alert">Sign in again before signing; then review and confirm the saved answers again. {onLogin&&<button type="button" disabled={loading} onClick={()=>void reauthenticate()}>Sign in again</button>}</div>}{saveRecovery&&<div role="alert">The save outcome needs verification. <button type="button" disabled={loading} onClick={()=>void recoverSave()}>Check save outcome</button></div>}{signRecovery&&<div role="alert">The signing outcome needs verification. <button type="button" disabled={loading} onClick={()=>void recoverSign()}>Check signing outcome</button></div>}{detail.may_sign===1&&typeof api.participantComplianceSign==='function'&&<div><label><input type="checkbox" checked={confirmed} disabled={loading||!detail.answer_version||JSON.stringify(draft)!==JSON.stringify(detail.answers)} onChange={e=>setConfirmed(e.target.checked)}/>{signIntent}</label><button type="button" disabled={loading||needsReauth||!!saveRecovery||!!signRecovery||!!uploadRecovery||!confirmed||!detail.answer_version||JSON.stringify(draft)!==JSON.stringify(detail.answers)} onClick={()=>void sign()}>Sign shared form</button></div>}</section>}</section>}</div>;
}
export function ComplianceResponsibilityManager({job,requirements,memberships,api,isCurrentActor,disabled}:{job:Job;requirements:Requirement[];memberships:Membership[];api:JobsClient;isCurrentActor?:()=>boolean;disabled:boolean}){
 const [assignments,setAssignments]=useState<ComplianceResponsibility[]>([]),[participants,setParticipants]=useState<string[]>([]),[occurrence,setOccurrence]=useState(''),[business,setBusiness]=useState(''),[performer,setPerformer]=useState(''),[signers,setSigners]=useState<string[]>([]),[staff,setStaff]=useState<{id:string;display_name?:string|null}[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[refresh,setRefresh]=useState(0);
 const context=JSON.stringify([job.workspace_id,job.id,memberships.map(m=>[m.workspace_id,m.role]).sort()]);
 const latest=useRef(context);latest.current=context;
 const current=()=>latest.current===context&&(!isCurrentActor||isCurrentActor());
 const admin=(id:string)=>memberships.some(m=>m.workspace_id===id&&(m.role==='owner_admin'||m.role==='super_admin'));
 const selected=assignments.find(item=>item.occurrence_key===occurrence);
 useEffect(()=>{let live=true;setError('');setAssignments([]);setParticipants([]);if(typeof api.complianceResponsibilities!=='function'||typeof api.listParticipations!=='function'){setError('Compliance responsibility is unavailable in this client.');return()=>{live=false;};}void Promise.all([api.complianceResponsibilities(job,()=>live&&current()),api.listParticipations(job.workspace_id,job.id,job.workspace_id,()=>live&&current())]).then(([a,p])=>{if(!live||!current())return;setAssignments(a.assignments);setParticipants(p.participations.filter(row=>row.state==='ACTIVE').map(row=>row.other_workspace_id));}).catch(e=>{if(live&&current())setError(describe(e));});return()=>{live=false;};},[api,context,refresh]);
 useEffect(()=>{setStaff([]);setPerformer('');setSigners([]);if(!business||!admin(business))return;let live=true;void api.technicians(business).then(rows=>{if(!live||!current())return;setStaff(rows);const existing=assignments.find(item=>item.occurrence_key===occurrence&&item.responsible_workspace_id===business&&item.state==='ASSIGNED');if(existing)setPerformer(existing.performing_technician_user_id??'');}).catch(e=>{if(live&&current())setError(describe(e));});return()=>{live=false;};},[api,business,occurrence,assignments,context]);
 const save=async(state:'ASSIGNED'|'REVOKED')=>{
  if(busy||disabled||!current()||!occurrence||!business||!admin(job.workspace_id)||!admin(business)||(state==='ASSIGNED'&&!staff.some(row=>row.id===performer)))return;
  setBusy(true);setError('');setNotice('');try{await api.setComplianceResponsibility(job,{occurrence_key:occurrence,responsible_workspace_id:business,performing_technician_user_id:state==='ASSIGNED'?performer:null,user_ids:state==='ASSIGNED'?signers:[],state},selected?.assignment_version??0,current);if(!current())return;setNotice(state==='ASSIGNED'?'Responsibility saved. Signing grants remain separate from technician assignment.':'Responsibility revoked. Historical records remain protected.');setRefresh(v=>v+1);}catch(e){if(current())setError(describe(e));}finally{if(current())setBusy(false);}
 };
 return <section className="cabms-card cw-panel" aria-label="Compliance responsibility"><h2>Compliance responsibility</h2><p>Select the performing technician and authorized signers separately. Assignment alone does not grant signing authority. Select signers explicitly for each new assignment; prior grants do not transfer.</p>
  {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <label className="cw-field">Form occurrence<select value={occurrence} disabled={disabled||busy} onChange={e=>{setOccurrence(e.target.value);setBusiness('');}}><option value="">Select a form</option>{requirements.map(r=><option value={r.occurrence_key} key={r.occurrence_key}>{r.title} ({r.occurrence_key})</option>)}</select></label>
  <label className="cw-field">Responsible business<select value={business} disabled={disabled||busy||!occurrence} onChange={e=>setBusiness(e.target.value)}><option value="">Select a responsible business</option>{memberships.filter(m=>(m.workspace_id===job.workspace_id||participants.includes(m.workspace_id))&&admin(m.workspace_id)).map(m=><option key={m.workspace_id} value={m.workspace_id}>{m.name}{m.workspace_id===job.workspace_id?' (primary)':''}</option>)}</select></label>
  {business&&<><label className="cw-field">Performing technician<select value={performer} disabled={disabled||busy} onChange={e=>{setPerformer(e.target.value);setSigners([]);}}><option value="">Select an eligible technician</option>{staff.map(s=><option key={s.id} value={s.id}>{technicianDisplayLabel(s.display_name)}</option>)}</select></label>{business!==job.workspace_id?<fieldset disabled={disabled||busy}><legend>Authorized signers for this assignment</legend>{staff.map(s=><label key={s.id} className="block"><input type="checkbox" checked={signers.includes(s.id)} onChange={e=>setSigners(old=>e.target.checked?[...old,s.id]:old.filter(id=>id!==s.id))}/> {technicianDisplayLabel(s.display_name)}</label>)}</fieldset>:<p role="status">Primary-business signers are managed through the revision signer grant path.</p>}
   <button type="button" disabled={disabled||busy||!performer} onClick={()=>void save('ASSIGNED')}>Save responsibility</button>{selected?.state==='ASSIGNED'&&selected.responsible_workspace_id===business&&<button type="button" disabled={disabled||busy} onClick={()=>void save('REVOKED')}>Revoke responsibility</button>}</>}
 </section>;
}
type WorkProps={actorId:string;detail:Detail;slot:string;setSlot:(s:string)=>void;role?:string;api:JobsClient;memberships:Membership[];invoiceApi?:ReturnType<typeof invoicesClient>;onLogin:()=>Promise<void>;onOpenDocuments?:(job:{id:string;workspace_id:string;title:string})=>void;isCurrentActor?:()=>boolean;offline:boolean;back:()=>void;refresh:()=>Promise<void>;refreshList:()=>void;workflowEmbedded:boolean;screen:Screen;detailStale:boolean};
function JobWork(p:WorkProps){
 const {detail,slot,setSlot,role,api,offline,refresh}=p,{job,requirements}=detail;
 const setupStep=p.workflowEmbedded&&p.screen==='jobs';
 const [busy,setBusy]=useState(false),[notice,message]=useState(''),[problem,setProblem]=useState<JobError|null>(null);
 const [reauthBusy,setReauthBusy]=useState(false);
 const latch=useRef(false);
 const formName=(f:Requirement)=>{const occurrences=requirements.filter(other=>other.revision_id===f.revision_id);return occurrences.length>1?f.title+' ('+(occurrences.indexOf(f)+1)+' of '+occurrences.length+')':f.title;};
 const r=requirements.find(f=>f.occurrence_key===slot);
 const run=async(fn:()=>Promise<unknown>,success:string,progress='')=>{
  if(latch.current||offline||p.detailStale)return false;
  latch.current=true;setBusy(true);message(progress);
  try{await fn();p.refreshList();setProblem(null);try{await refresh();message(success);}catch{message(success+' Refresh the job to see its latest state.');}return true;}
  catch(e){
   message(describe(e));
   setProblem(previous=>previous?.reconcile&&!isConfirmedRejection(e)&&!(e instanceof JobError&&e.reconcile)?previous:e instanceof JobError?e:null);
   return false;
  }
  finally{latch.current=false;setBusy(false);}
 };
 const pick=(s:string)=>{setSlot(s);message('');setProblem(null);};
 const signInAgain=async()=>{
  if(reauthBusy)return;
  const requirement=requirements.find(item=>item.occurrence_key===slot);
  if(!requirement){message('This form is no longer selected. Reopen it before signing in again.');return;}
   const stored=saveComplianceResume({actorId:p.actorId,workspaceId:job.workspace_id,jobId:job.id,
   occurrenceKey:requirement.occurrence_key,answerVersion:requirement.answer_version});
   if(!stored){message('The return location could not be saved. Your form is still open; keep this tab open and retry when browser storage is available.');return;}
  setReauthBusy(true);message('');
  try{
   await p.onLogin();
   if(p.isCurrentActor&&!p.isCurrentActor()){
     try{if(typeof api.revokeSigningSession==='function')await api.revokeSigningSession(p.actorId,job.workspace_id,job.id,'ACCOUNT_CHANGED');}catch{/* Any unavailable revoke remains fail-closed and expires within 30 minutes. */}
     clearComplianceResume();setProblem(null);
     api.clearSigningSession(p.actorId,job.workspace_id,job.id);
     message('Sign-in completed with a different CABMS account. This job and form were not resumed; the original draft remains in this browser tab.');
     return;
    }
   const current=await api.detail(job.workspace_id,job.id);
   if(current.job.id!==job.id||current.job.workspace_id!==job.workspace_id||
      !current.requirements.some(item=>item.occurrence_key===requirement.occurrence_key)){
    clearComplianceResume();setProblem(null);
    message('Sign-in succeeded, but CABMS could not reopen this job and form. Any unsaved answers remain in this browser tab; verify your workspace access before reopening it.');
    return;
   }
   await refresh();
   let extendedSession=false;
   try{
    if(await api.signingSessionsEnabled(job.workspace_id,job.id)){
     const issued=await api.issueSigningSession(p.actorId,job.workspace_id,job.id,requirement.occurrence_key,generateUuid());
     extendedSession=issued.enabled;
    }
   }catch{/* Migration 0040 is not active everywhere; the existing five-minute sign-in gate remains available. */}
   clearComplianceResume();setProblem(null);
   message('Sign-in verified. You are back at this job and form. '+(extendedSession?'A protected signing session is active for up to 30 minutes.':'The standard recent sign-in window is active.')+' Saved answers are preserved; any unsaved changes remain in this browser tab. Review and save them before confirming again to sign.');
  }catch(error){
   const code=(error as {code?:string}|null)?.code;
    if(code==='auth/popup-closed-by-user'||code==='auth/cancelled-popup-request'){
     clearComplianceResume();
    message('Sign-in was cancelled. Your current job, form and saved answers are still here. Click “Sign in again” when ready to retry.');
    }else if(code==='auth/popup-blocked'){
     clearComplianceResume();
     message('The sign-in popup was blocked. Allow popups for this site, then retry. Your current job, form and unsaved drafts are still here.');
   }else if(error instanceof JobError&&[401,403,404].includes(error.status)){
    clearComplianceResume();setProblem(null);
    message('Sign-in completed, but CABMS could not resume this workspace, job or form. Any unsaved answers remain in this browser tab; verify the same account and workspace access.');
    }else if(error instanceof JobError){
     clearComplianceResume();
     message('Sign-in was accepted, but the form could not be reloaded. Your current work remains in this tab. Retry loading the form before signing.');
    }else{
     clearComplianceResume();
     message('Sign-in did not complete. Your current job, form and unsaved drafts remain in this tab; retry when ready.');
   }
  }finally{setReauthBusy(false);}
 };
 const required=requirements.filter(f=>f.required),signed=required.filter(f=>f.signed_digest&&!f.needs_answer_review).length;
 const frozen=offline||busy||!!problem?.reconcile||p.detailStale;
 return <><Brand id={job.workspace_id}/>{p.workflowEmbedded?<h3 className="cw-work-title text-base">{r?formName(r):job.title}</h3>:<h1 className="cw-work-title">{r?formName(r):job.title}</h1>}
 {r?<ReturnToJob label="Back to job" onBack={()=>pick('')}/>:<dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 cabms-card-subtle p-3.5 rounded-lg border cabms-border text-xs my-3">
  <div><dt className="text-(--cabms-text-secondary) font-semibold">Customer</dt><dd className="text-(--cabms-text-primary) font-medium">{job.customer_name || 'Not specified'}</dd></div>
  <div><dt className="text-(--cabms-text-secondary) font-semibold">Service site</dt><dd className="text-(--cabms-text-primary) font-medium">{job.site_address || 'Not specified'}</dd></div>
  <div><dt className="text-(--cabms-text-secondary) font-semibold">Assigned technician</dt><dd className="text-(--cabms-text-primary) font-medium">{assignedTechnicianLabel(job)}</dd></div>
  <div><dt className="text-(--cabms-text-secondary) font-semibold">Status</dt><dd className="text-(--cabms-text-primary) font-medium">{jobStatuses(job).map(status=>statusLabel[status as keyof typeof statusLabel]??status).join(' · ')}</dd></div>
 </dl>}
 {notice&&<p className="cw-alert" role={problem?'alert':'status'}>{notice} {problem?.problem.request_id&&<small>Ref. {problem.problem.request_id}</small>}</p>}
  {p.detailStale&&<p role="status" className="cw-alert">A newer job version was found. Confirming the latest details; writes and invoice actions are paused until they are current.</p>}
 {problem?.reconcile&&<button onClick={()=>void run(problem.reconcile!,'Operation confirmed.')}>Recover operation</button>}
 {problem?.status===412&&<button onClick={()=>void run(refresh,'Latest version loaded. Review before saving.')}>Reload saved version</button>}
 {problem?.problem.blockers?.length? <section className="cw-blockers" aria-label="Completion blockers"><h2>What needs attention</h2><ul>{problem.problem.blockers.map((b,i)=><li key={i}>{blockerLabel[b.code]??b.code.replaceAll('_',' ')}{b.field?' '+(requirements.find(f=>f.occurrence_key===b.occurrence_key)?.fields.find(f=>f.key===b.field)?.label??b.field):''}{b.occurrence_key&&requirements.some(f=>f.occurrence_key===b.occurrence_key)&&<button onClick={()=>{pick(b.occurrence_key!);if(b.field)requestAnimationFrame(()=>document.getElementById('cw-field-'+b.field)?.focus());}}>Open {formName(requirements.find(f=>f.occurrence_key===b.occurrence_key)!)}</button>}</li>)}</ul>
 {problem.problem.blockers.some(b=>b.code==='RECENT_SIGN_IN_REQUIRED')&&<button disabled={reauthBusy} onClick={()=>void signInAgain()}>{reauthBusy?'Signing in…':'Sign in again'}</button>}</section>:null}
   {r?<FormWork key={JSON.stringify([p.actorId,job.workspace_id,job.id,r.occurrence_key])} actorId={p.actorId} {...{r,job,api,run,offline}} refreshTrustedAutofill={!!problem?.problem.blockers?.some(b=>b.code==='UNVERIFIED_ANSWER'&&b.occurrence_key===r.occurrence_key&&!!b.field&&r.fields.some(f=>f.key===b.field&&f.type==='READONLY_AUTOFILL'))} disabled={busy||!!problem?.reconcile||p.detailStale||job.status!=='OPEN'}/>:<>
 {role&&role!=='technician'&&detail.customer_contact&&(detail.customer_contact.contact_person||detail.customer_contact.email||detail.customer_contact.phone)&&<section className="cabms-card cw-panel" aria-label="Customer contact"><h2>Customer contact</h2>
  {detail.customer_contact.contact_person&&<p>{detail.customer_contact.contact_person}</p>}
  {detail.customer_contact.email&&<p>Email: <a href={`mailto:${detail.customer_contact.email}`}>{detail.customer_contact.email}</a></p>}
  {detail.customer_contact.phone&&<p>Phone: <a href={`tel:${detail.customer_contact.phone.replace(/[^\d+]/g,'')}`}>{detail.customer_contact.phone}</a></p>}
 </section>}
 {!setupStep&&<section className="cabms-card cw-panel"><div className="cw-heading"><h2>Required compliance forms</h2><span>{signed} of {required.length} signed</span></div><progress aria-label="Required forms signed" value={signed} max={required.length||1}/>
 {!requirements.length&&<p>No forms assigned. Completion checks the pinned policy.</p>}
 {requirements.map(f=><button key={f.occurrence_key} className="cw-row" onClick={()=>pick(f.occurrence_key)}><span><strong>{formName(f)}</strong><small>{f.origin==='ADDITIONAL'?'Additional':'Inherited'} · {f.required?'Required':'Optional'}</small></span><span className="cw-pill">{f.needs_answer_review?'Review required':f.signed_digest?'Signed':f.withdrawal_reason?'Withdrawal requested':f.answer_version?'In progress':'Not started'}</span><span>›</span></button>)}</section>}
 {!setupStep&&job.status==='OPEN'&&(role==='owner_admin'||role==='super_admin')&&<ComplianceResponsibilityManager key={JSON.stringify([p.actorId,job.workspace_id,job.id])} job={job} requirements={requirements} memberships={p.memberships} api={api} isCurrentActor={p.isCurrentActor} disabled={frozen}/>}
 {(job.status==='OPEN'||job.status==='DRAFT'&&job.workflow_kind==='MANUAL')&&role&&role!=='technician'&&<JobManagement job={job} api={api} disabled={frozen} run={run}/>}
 {role&&role!=='technician'&&<JobOperationalPanel key={jobKey(job)} job={job} api={api} disabled={frozen||job.status!=='OPEN'} archiveDisabled={frozen} run={run} isCurrentActor={p.isCurrentActor} refreshList={p.refreshList}/>}
 {!setupStep&&detail.billing_customer&&role&&role!=='technician'&&<JobBillingCustomer key={detail.billing_customer.version}
  job={job} billing={detail.billing_customer} api={api} refresh={refresh} disabled={frozen}
  canEdit={job.status!=='CANCELLED'&&(detail.billing_customer.version===0||role==='owner_admin'||role==='super_admin')}/>}
 <details className="cabms-card cw-panel"><summary className="cursor-pointer font-semibold">Activity history</summary><ol className="mt-3 space-y-2 border-l-2 cabms-border pl-3 text-xs">{detail.history?.map((event,i)=><li key={i} className="space-y-0.5"><div className="font-semibold text-(--cabms-text-primary)"><span className="capitalize">{event.action.toLowerCase().replaceAll('_',' ')}</span> &middot; {event.actor}</div><div className="text-(--cabms-text-secondary)"><time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleString('en-AU',{timeZone:'Australia/Brisbane'})} AEST</time></div></li>)}</ol></details>
 {!!detail.visit_history?.length&&<details className="cabms-card cw-panel"><summary className="cursor-pointer font-semibold">Visit history</summary><ol className="mt-3 space-y-2 border-l-2 cabms-border pl-3 text-xs">{detail.visit_history.map(event=>
  <li key={event.visit_id+'-'+event.version} className="space-y-0.5"><div className="font-semibold text-(--cabms-text-primary)">{event.status==='CANCELLED'?'Visit cancelled':event.version===1?'Visit scheduled':'Visit rescheduled'}</div><div className="text-(--cabms-text-secondary)">{event.technician} &middot; <time dateTime={event.starts_at}>{new Date(event.starts_at).toLocaleString('en-AU',{timeZone:'Australia/Brisbane'})} AEST</time> &middot; {event.duration_minutes} min &middot; {event.actor}{event.reason&&' · Reason: '+event.reason}</div></li>
 )}</ol></details>}
 {!setupStep&&<section className="cabms-card cw-panel"><h2>Completion status</h2>
  {job.status==='COMPLETED'
   ?<p className="font-semibold text-(--cabms-text-primary)"><span className="cabms-badge-completed px-2 py-0.5 rounded text-xs mr-2">Completed</span>This job is closed.</p>
   :job.status==='CANCELLED'
    ?<p className="font-semibold text-(--cabms-text-primary)"><span className="cabms-badge-danger px-2 py-0.5 rounded text-xs mr-2">Cancelled</span>This job was cancelled.</p>
    :(()=>{
     const completionReason=role==='technician'
      ?'Office staff or an administrator completes the job after review.'
      :job.status==='DRAFT'
       ?'Open this draft work order before completing it.'
       :signed<required.length
        ?`Sign all required forms before completing (${signed} of ${required.length} signed).`
        :'';
     return <>
      <p>{completionReason||'Complete the job once all required occurrences are signed and findings resolved.'}</p>
      <button className="cw-primary" disabled={frozen||Boolean(completionReason)} onClick={()=>void run(()=>api.complete(job,generateUuid()),'Job completed.')}>Complete job</button>
     </>;
    })()}
 </section>}
 {!p.workflowEmbedded&&job.status==='COMPLETED'&&p.invoiceApi&&role&&role!=='technician'&&<JobInvoicePanel workspaceId={job.workspace_id} jobId={job.id}
   api={p.invoiceApi} canManage={!p.detailStale&&(role==='owner_admin'||role==='super_admin')} offline={offline}/>}
 {!p.workflowEmbedded&&job.status==='COMPLETED'&&p.onOpenDocuments&&(role==='owner_admin'||role==='super_admin')&&<section className="cabms-card cw-panel" aria-label="Completed job documents">
  <h2>Compliance documents</h2>
  <p>Open the synthetic preview workflow for this completed job. Any generated preview is not a legal issued customer document and is not eligible for customer delivery. Invoice actions remain in the panel above.</p>
   <button className="cw-primary" data-testid="open-completed-job-documents" disabled={p.detailStale} onClick={()=>p.onOpenDocuments?.({id:job.id,workspace_id:job.workspace_id,title:job.title})}>Open compliance documents &amp; invoices</button>
 </section>}
 {!p.workflowEmbedded&&<button className="cw-back" onClick={p.back}>← Back to jobs</button>}</>}
 {r&&<Findings key={r.occurrence_key} {...{actorId:p.actorId,job,r,api,run,role}} disabled={frozen||job.status!=='OPEN'}/>}
 {r&&job.status==='OPEN'&&r.origin==='ADDITIONAL'&&role&&role!=='technician'&&
  <Withdrawal key={r.occurrence_key+'-'+Boolean(r.withdrawal_reason)} {...{job,r,api,run,role}} disabled={frozen} withdrawn={()=>setSlot('')}/>}
 </>;
}
function Findings({actorId,job,r,api,run,role,disabled}:{
 actorId:string;job:Job;r:Requirement;api:JobsClient;run:(op:()=>Promise<unknown>,success:string)=>Promise<boolean>;role?:string;disabled:boolean;
}){
 const draftKey='cabms:finding-draft:'+JSON.stringify([actorId,job.workspace_id,job.id,r.occurrence_key]);
 const [initialDraft]=useState(()=>{
  try{
   const value=JSON.parse(window.sessionStorage.getItem(draftKey)??'null') as {reason?:unknown;target?:unknown}|null;
   return {reason:typeof value?.reason==='string'?value.reason:'',target:typeof value?.target==='string'?value.target:''};
  }catch{return {reason:'',target:''};}
 });
 const [reason,setReason]=useState(initialDraft.reason);
 const [target,setTarget]=useState(initialDraft.target);
 const [draftStorageError,setDraftStorageError]=useState(false);
 const persistDraft=(nextReason:string,nextTarget:string)=>{
  try{
   if(nextReason||nextTarget)window.sessionStorage.setItem(draftKey,JSON.stringify({reason:nextReason,target:nextTarget}));
   else window.sessionStorage.removeItem(draftKey);
   setDraftStorageError(false);
  }catch{setDraftStorageError(true);}
 };
 const mayResolve=role==='owner_admin'||role==='super_admin';
 const findings=r.findings??[];
 return <section className="cabms-card cw-panel"><h2>Compliance findings</h2>
  {findings.length===0&&<p>No findings recorded.</p>}
  {findings.map(f=><div key={f.id}><p>{f.reason}</p><p>{f.resolution?'Resolved · '+f.resolution:'Open'}</p>
    {mayResolve&&!f.resolution&&job.status==='OPEN'&&<button type="button" disabled={disabled||!!reason.trim()} onClick={()=>{setTarget(f.id);persistDraft('',f.id);}}>Record resolution</button>}
  </div>)}
  {job.status==='OPEN'&&<form onSubmit={async e=>{e.preventDefault();if(!reason.trim())return;
    if(await run(()=>api.finding(job,r,reason.trim(),generateUuid(),target||undefined),target?'Resolution recorded.':'Finding recorded.')){
     setReason('');setTarget('');persistDraft('','');
   }
  }}>
   <label className="cw-field">{target?'Resolution for '+findings.find(f=>f.id===target)?.reason:'New finding'}
     <textarea value={reason} required maxLength={2000} disabled={disabled} onChange={e=>{setReason(e.target.value);persistDraft(e.target.value,target);}}/>
   </label>
   <button disabled={disabled||!reason.trim()} type="submit">{target?'Save resolution':'Record finding'}</button>
    {(reason||target)&&<button type="button" onClick={()=>{setReason('');setTarget('');persistDraft('','');}}>Discard draft</button>}
    {target&&<button type="button" onClick={()=>{setReason('');setTarget('');persistDraft('','');}}>Cancel resolution</button>}
    {reason&&<p role="status">Unsaved finding text is kept in this browser tab until recorded or discarded.</p>}
    {draftStorageError&&<p role="alert">Browser storage is unavailable. Keep this form open until the finding is recorded or discarded.</p>}
  </form>}
 </section>;
}
function Withdrawal({job,r,api,run,role,disabled,withdrawn}:{
 job:Job;r:Requirement;api:JobsClient;run:(op:()=>Promise<unknown>,success:string)=>Promise<boolean>;role:string;disabled:boolean;withdrawn:()=>void;
}){
 const [reason,setReason]=useState('');
 const pending=Boolean(r.withdrawal_reason);
 const signed=Boolean(r.has_signed_history||r.signed_digest);
 const openFindings=r.findings?.some(f=>!f.resolution);
 return <section className="cabms-card cw-panel"><h2>Form withdrawal</h2>
  {pending&&<p>Request: {r.withdrawal_reason}</p>}
  {signed?<p>Signed history is retained. Withdrawal is unavailable for this occurrence.</p>:
   pending&&role==='office_staff'?<p>Awaiting administrator decision.</p>:
   pending&&openFindings?<p>Resolve the open findings before approving this withdrawal.</p>:
   <form onSubmit={async e=>{e.preventDefault();if(!reason.trim())return;
    const saved=await run(()=>api.withdraw(job,r,pending,reason.trim(),generateUuid()),pending?'Form withdrawn.':'Withdrawal requested.');
    if(saved&&pending)withdrawn();
   }}>
    <label className="cw-field">{pending?'Approval reason':'Withdrawal reason'}
     <textarea value={reason} onChange={e=>setReason(e.target.value)} required maxLength={2000} disabled={disabled}/>
    </label>
    <button type="submit" disabled={disabled||!reason.trim()}>{pending?'Approve withdrawal':'Request withdrawal'}</button>
   </form>}
 </section>;
}
function FormWork({actorId,r,job,api,run,offline,disabled,refreshTrustedAutofill}:{
 actorId:string;r:Requirement;job:Job;api:JobsClient;run:(op:()=>Promise<unknown>,success:string,progress?:string)=>Promise<boolean>;offline:boolean;disabled:boolean;refreshTrustedAutofill:boolean;
}){
  const stableDraftKey='cabms-form-draft:'+JSON.stringify([actorId,job.workspace_id,job.id,r.occurrence_key]);
  const [initialDraft]=useState(()=>{
   type Candidate={key:string;version:number;answers:Record<string,unknown>};
   const readCandidate=(key:string,defaultVersion:number):Candidate|null=>{
    try{
     const stored=JSON.parse(window.sessionStorage.getItem(key)??'null');
     if(!stored||typeof stored!=='object'||Array.isArray(stored))return null;
     const payload=stored as {__cabms_draft?:unknown;answers?:unknown;base_answer_version?:unknown};
     const rawAnswers=payload.__cabms_draft===true&&payload.answers&&typeof payload.answers==='object'&&!Array.isArray(payload.answers)?payload.answers:stored;
     const answers=applicableFormAnswers(r.fields,rawAnswers).answers;
     return {key,version:payload.__cabms_draft===true&&typeof payload.base_answer_version==='number'?payload.base_answer_version:defaultVersion,answers};
    }catch{return null;}
   };
   const prefix='cabms-form-draft:';
   const identity=[actorId,job.workspace_id,job.id,r.occurrence_key];
   const candidates:Candidate[]=[];
   try{
    for(let index=0;index<window.sessionStorage.length;index++){
     const key=window.sessionStorage.key(index);
     if(!key?.startsWith(prefix))continue;
     try{
      const parsed=JSON.parse(key.slice(prefix.length));
       if(!Array.isArray(parsed)||!identity.every((value,part)=>parsed[part]===value))continue;
       if(parsed.length===4){const candidate=readCandidate(key,r.answer_version);if(candidate)candidates.push(candidate);continue;}
       if(parsed.length<5||typeof parsed[4]!=='number')continue;
       const candidate=readCandidate(key,parsed[4]);if(candidate)candidates.push(candidate);
     }catch{/* Ignore unrelated or malformed session-storage keys. */}
    }
   }catch{/* Storage enumeration can be disabled in the browser. */}
   candidates.sort((a,b)=>b.version-a.version);
    const stable=candidates.find(candidate=>candidate.key===stableDraftKey);
    const sameVersion=candidates.find(candidate=>candidate.version===r.answer_version);
    const selected=stable??sameVersion??(candidates.length===1?candidates[0]:undefined);
    return selected
     ?{answers:selected.answers,baseVersion:selected.version,restored:JSON.stringify(selected.answers)!==JSON.stringify(r.answers),sourceKey:selected.key,candidates}
     :{answers:r.answers,baseVersion:r.answer_version,restored:false,sourceKey:null as string|null,candidates};
  });
 const [draft,setDraft]=useState<Record<string,unknown>>(initialDraft.answers);
  const [draftBaseVersion,setDraftBaseVersion]=useState(initialDraft.baseVersion);
  const [draftStorageKey,setDraftStorageKey]=useState<string|null>(initialDraft.sourceKey??stableDraftKey);
  const [legacyChoiceDismissed,setLegacyChoiceDismissed]=useState(false);
 const [restoredDraft,setRestoredDraft]=useState(initialDraft.restored);
 const [confirmed,confirm]=useState(false),[editing,edit]=useState(!r.signed_digest||JSON.stringify(draft)!==JSON.stringify(r.answers));
 const [draftStorageError,setDraftStorageError]=useState(false);
 const [links,setLinks]=useState<Record<string,string[]>>({}),[uploading,upload]=useState(false);
 const editableAnswers=(source:Record<string,unknown>)=>Object.fromEntries(
  Object.entries(source).filter(([k])=>!r.fields.some(f=>f.key===k&&f.type==='READONLY_AUTOFILL'))
 );
  const previousServer=useRef({version:r.answer_version,answers:r.answers});
  const acknowledgedSave=useRef<{version:number;editable:string}|null>(null);
  useEffect(()=>{
   const previous=previousServer.current;
   if(previous.version===r.answer_version)return;
   const draftEditable=JSON.stringify(editableAnswers(draft));
   const serverEditable=JSON.stringify(editableAnswers(r.answers));
   const acknowledged=acknowledgedSave.current;
   const matchesAcknowledged=acknowledged?.version===r.answer_version&&acknowledged.editable===draftEditable&&serverEditable===acknowledged.editable;
   const clean=draftEditable===JSON.stringify(editableAnswers(previous.answers))||(acknowledged?matchesAcknowledged:draftEditable===serverEditable);
   acknowledgedSave.current=null;
   previousServer.current={version:r.answer_version,answers:r.answers};
   confirm(false);
   setLinks({});
   if(clean){setDraft(r.answers);setDraftBaseVersion(r.answer_version);setRestoredDraft(false);edit(!r.signed_digest);}
  },[r.answer_version]);
 const dirty=JSON.stringify(editableAnswers(draft))!==JSON.stringify(editableAnswers(r.answers)),locked=disabled||!editing;
  const draftConflict=draftBaseVersion!==r.answer_version;
  const legacyChoicePending=initialDraft.candidates.length>1&&!legacyChoiceDismissed;
  const allocateWorkingDraftKey=()=> 'cabms-form-draft:'+JSON.stringify([actorId,job.workspace_id,job.id,r.occurrence_key,r.answer_version,'working',generateUuid()]);
   useEffect(()=>{
    try{if(dirty){const key=draftStorageKey??stableDraftKey;window.sessionStorage.setItem(key,JSON.stringify({__cabms_draft:true,base_answer_version:draftBaseVersion,answers:draft}));if(!draftStorageKey)setDraftStorageKey(key);}else if(draftStorageKey&&!legacyChoicePending)window.sessionStorage.removeItem(draftStorageKey);setDraftStorageError(false);}
  catch{setDraftStorageError(true);}
   },[dirty,draft,draftBaseVersion,draftStorageKey,stableDraftKey,legacyChoiceDismissed]);
 const visible=applicableFormAnswers(r.fields,draft).applicable;
  const latestServerAnswers=applicableFormAnswers(r.fields,r.answers).applicable.filter(field=>field.type!=='READONLY_AUTOFILL'&&!['PHOTO','FILE','SIGNATURE'].includes(field.type));
  const formatAnswer=(value:unknown)=>value===null||value===undefined||value===''?'Not answered':typeof value==='string'?value:typeof value==='object'?JSON.stringify(value):String(value);
 const autofillPreview=displayStringMap((r as Requirement & {autofill_preview?:unknown}).autofill_preview);
 const signedAutofill=displayStringMap((r as Requirement & {signed_autofill_snapshot?:unknown}).signed_autofill_snapshot);
 const photoFields=visible.filter(f=>['PHOTO','FILE'].includes(f.type));
 const chosen=(f:string)=>links[f]??(photoFields.length===1?r.photos.map(photo=>photo.id):[]);
  return <><p className="cw-sub">{draftConflict?'Draft needs review':dirty?'Unsaved changes':r.signed_digest?'Signed':r.answer_version?'Saved version '+r.answer_version:'New form'}</p>
    <section className="cabms-card cw-panel"><h2>Form answers</h2>{restoredDraft&&<p role="status">Unsaved answers were restored from this browser tab. Review and save them before signing.</p>}{legacyChoicePending&&<div role="alert" aria-label="Older answer drafts"><p>Multiple drafts were found for this exact account, job and form. Choose which draft to continue with; unchosen drafts will remain in this browser tab.</p>{initialDraft.candidates.map(candidate=><button key={candidate.key} type="button" disabled={disabled} onClick={()=>{const same=JSON.stringify(candidate.answers)===JSON.stringify(r.answers);setDraft(candidate.answers);setDraftBaseVersion(same?r.answer_version:candidate.version);setDraftStorageKey(candidate.key);setLegacyChoiceDismissed(true);setRestoredDraft(!same);edit(!r.signed_digest||!same);confirm(false);}}>Load draft from version {candidate.version}</button>)}<button type="button" disabled={disabled} onClick={()=>{setDraft(r.answers);setDraftBaseVersion(r.answer_version);setDraftStorageKey(allocateWorkingDraftKey());setLegacyChoiceDismissed(true);setRestoredDraft(false);edit(!r.signed_digest);confirm(false);}}>Use current saved answers; keep older drafts</button></div>}{draftConflict&&<div role="alert"><p>The saved answers changed from version {draftBaseVersion} to version {r.answer_version}. Your draft is preserved but cannot be saved over the newer version until you review and explicitly keep it.</p><section aria-label="Latest saved answers for comparison" data-testid="latest-server-answers"><h3>Latest saved answers (version {r.answer_version})</h3><dl>{latestServerAnswers.map(field=><div key={field.key}><dt>{field.label}</dt><dd>{formatAnswer(r.answers[field.key])}</dd></div>)}</dl></section><button type="button" disabled={disabled} onClick={()=>{setDraftBaseVersion(r.answer_version);confirm(false);}}>Review and keep draft on version {r.answer_version}</button></div>}{refreshTrustedAutofill&&<p role="alert">CABMS reports that trusted job details changed since these answers were saved. Save the current answers again to refresh the server-provided values; this will not sign the form. Review the refreshed answers, confirm again, and sign when ready.</p>}<fieldset disabled={locked||legacyChoicePending}><div className="cw-form-grid">{visible.filter(f=>!['PHOTO','FILE','SIGNATURE'].includes(f.type)).map(f=><div key={f.key} className={['LONG_TEXT','REPEATABLE_TABLE'].includes(f.type)?'cw-field-full':''}><Control field={f} value={f.type==='READONLY_AUTOFILL'?(r.signed_digest?(Object.hasOwn(signedAutofill,f.key)?signedAutofill[f.key]:undefined):(Object.hasOwn(r.answers,f.key)?r.answers[f.key]:undefined)):draft[f.key]} previewValue={f.type==='READONLY_AUTOFILL'&&!r.signed_digest?autofillPreview[f.key]:undefined} onChange={v=>{setDraft(old=>applicableFormAnswers(r.fields,{...old,[f.key]:v}).answers);confirm(false);}}/></div>)}</div></fieldset>
 {r.needs_answer_review&&<p role="status">This saved version contains answers for fields that no longer apply. Review and save a new version before signing.</p>}
 {draftStorageError&&<p role="status">Local draft storage is unavailable. Keep this form open until you can save it.</p>}
  {!editing&&r.signed_digest?<button disabled={disabled} onClick={()=>edit(true)}>Start a correction</button>:<button disabled={locked||offline||draftConflict||legacyChoicePending||(!dirty&&!!r.answer_version&&!r.needs_answer_review&&!refreshTrustedAutofill)} onClick={()=>void run(async()=>{const submitted=editableAnswers(draft);const capturedDraft=draftStorageKey?(()=>{try{return window.sessionStorage.getItem(draftStorageKey);}catch{return null;}})():null;const receipt=await api.save(job,r,submitted,generateUuid());
   const version=(receipt as {answer_version?:unknown}|null)?.answer_version;
   if(typeof version==='number'&&Number.isSafeInteger(version)&&version===r.answer_version+1)acknowledgedSave.current={version,editable:JSON.stringify(submitted)};
   try{if(draftStorageKey&&capturedDraft!==null&&window.sessionStorage.getItem(draftStorageKey)===capturedDraft)window.sessionStorage.removeItem(draftStorageKey);setRestoredDraft(false);}catch{/* The answer version still protects against stale drafts. */}
 },'Answers saved.')}>{refreshTrustedAutofill?'Save current answers again':'Save answers'}</button>}</section>
 <section className="cabms-card cw-panel"><div className="cw-heading"><h2>Photo evidence</h2><span>{job.photo_count} / 20</span></div>
 <p>{!job.photo_cap?'Uploads unavailable until this business has a validated file-size limit.':!r.answer_version||dirty?'Save the current answers before adding photos.':r.signed_digest?'Signed evidence is retained with this version.':'Photos are resized toward 500 KiB and verified before signing.'}</p>
 {r.photos.map((photo,i)=><PhotoPreview key={photo.id} api={api} job={job} requirement={r} photo={photo} index={i+1} offline={offline}/>)}
 <label className="cw-field">Add photo<input type="file" accept="image/jpeg,image/png,image/webp" disabled={locked||offline||uploading||dirty||!r.answer_version||!!r.signed_digest||!job.photo_cap||job.photo_count>=20}
 onChange={async e=>{const f=e.target.files?.[0];e.target.value='';if(!f)return;upload(true);await run(async()=>api.upload(job,r,await resizePhoto(f,job.photo_cap!)),'Photo verified.');upload(false);}}/></label>
 {uploading&&<p role="status">Uploading and verifying photo…</p>}
 {photoFields.map(f=><fieldset key={f.key} disabled={locked||!!r.signed_digest}><legend>{f.label}{f.required?' (required)':''}</legend>{r.photos.map((photo,i)=><label className="cw-check" key={photo.id}><input type="checkbox" checked={chosen(f.key).includes(photo.id)} onChange={e=>{setLinks({...links,[f.key]:e.target.checked?[...chosen(f.key),photo.id]:chosen(f.key).filter(id=>id!==photo.id)});confirm(false);}}/>Photo {i+1}</label>)}</fieldset>)}</section>
 <section className="cabms-card cw-panel"><h2>Sign form</h2>{r.signed_digest?<p>{r.needs_answer_review?'Earlier signature retained. Save a corrected answer version to sign again.':'Signed snapshot recorded.'}</p>:<>
 <label className="cw-check"><input type="checkbox" checked={confirmed} disabled={locked||!r.may_sign||dirty||!r.answer_version||r.needs_answer_review} onChange={e=>confirm(e.target.checked)}/>{signIntent}</label>
 {!r.may_sign&&<p>You need signing authorization for this form revision.</p>}
 <button className="cw-primary" disabled={locked||offline||!r.may_sign||!confirmed||dirty||!r.answer_version||r.needs_answer_review} onClick={()=>void run(()=>api.sign(actorId,job,r,Object.fromEntries(photoFields.filter(f=>chosen(f.key).length).map(f=>[f.key,chosen(f.key)])),generateUuid()),'Form signed.','Signing the current form version…')}>Sign current version</button></>}</section></>;
}
function PhotoPreview({api,job,requirement,photo,index,offline}:{
 api:JobsClient;job:Job;requirement:Requirement;photo:Requirement['photos'][number];index:number;offline:boolean;
}){
 const [open,setOpen]=useState(false);
 const [preview,setPreview]=useState(''),[error,setError]=useState('');
 const {id}=photo,{occurrence_key}=requirement,{id:jobId,workspace_id}=job;
 useEffect(()=>{
  if(!open)return;
  const abort=new AbortController();
  let url='';
  setError('');setPreview('');
  api.photo(workspace_id,jobId,occurrence_key,id,abort.signal).then(blob=>{
   if(abort.signal.aborted)return;
   url=URL.createObjectURL(blob);setPreview(url);
  }).catch(e=>{if(!abort.signal.aborted)setError(describe(e));});
  return()=>{abort.abort();if(url)URL.revokeObjectURL(url);};
 },[api,open,workspace_id,jobId,occurrence_key,id]);
 return <div><p>Verified photo {index} · {Math.ceil(photo.bytes/1024)} KiB</p>
  <button type="button" disabled={offline&&!open} aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'Hide':'Preview'} photo {index}</button>
  {open&&(error?<p role="alert">{error}</p>:preview?<img src={preview} alt={'Verified job evidence photo '+index} className="max-h-64 max-w-full"/>:<p role="status">Loading photo…</p>)}
 </div>;
}

export function CreateJob({workspace,businessName,canSubmit,canManageFormDefinitions,api,close,created,initialCustomer,initialJobTypeId,onJobTypeSelected,onCustomerSelectionConsumed,onCustomerSelectionRejected,isCurrentContext=()=>true,workflowEmbedded}:{workspace:string;businessName:string;canSubmit:boolean;canManageFormDefinitions:boolean;api:JobsClient;close:()=>void;created:(job:{id:string;workspace_id:string;title:string;appointment?:{date:string;time:string}})=>void;initialCustomer?:ManualWorkflowCustomerSelection;initialJobTypeId?:string;onJobTypeSelected?:(jobTypeId:string)=>void;onCustomerSelectionConsumed?:()=>void;onCustomerSelectionRejected?:()=>void;isCurrentContext?:()=>boolean;workflowEmbedded:boolean}){
 const [types,setTypes]=useState<Awaited<ReturnType<JobsClient['publishedTypes']>>|null>(null);
 const [techs,setTechs]=useState<{id:string;display_name?:string|null}[]>([]),[techsLoaded,setTechsLoaded]=useState(false),[assignee,setAssignee]=useState('');
 const [loadAttempt,setLoadAttempt]=useState(0);
 const [type,setType]=useState(''),[title,setTitle]=useState(''),[error,setError]=useState('');
 const [customerName,setCustomerName]=useState(initialCustomer?.name??''),[siteAddress,setSiteAddress]=useState(initialCustomer?.billingAddress??'');
 const [billingCustomer,setBillingCustomer]=useState(initialCustomer?.id??''),[billingCustomerVerified,setBillingCustomerVerified]=useState(false);
 const [appointmentDate,setAppointmentDate]=useState(''),[appointmentTime,setAppointmentTime]=useState('');
 const [selectedForms,setSelectedForms]=useState<string[]>([]);
 const [busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false);
 const mounted=useRef(true);
 useEffect(()=>()=>{mounted.current=false;},[]);
 const isCurrentAttempt=()=>mounted.current&&isCurrentContext();
 const pending=useRef(false),key=useRef<string|null>(null);
 const request=useRef<Parameters<JobsClient['create']>|null>(null);
 const manualRequestRef=useRef<ManualDraftAttempt|null>(null);
 const manualAppointmentRef=useRef<{date:string;time:string}|null>(null);
 const scopedCustomer=initialCustomer?.workspaceId===workspace?initialCustomer:undefined;
 const prefilledCustomer=useRef('');

 // Load published form definitions for this workspace
 const { forms: formCatalog, loading: formsLoading, error: formsError } = useFormCatalog(workspace);

 useEffect(()=>{
  const customerKey=scopedCustomer?`${scopedCustomer.workspaceId}:${scopedCustomer.id}`:'';
  if(customerKey&&customerKey!==prefilledCustomer.current){
   prefilledCustomer.current=customerKey;
   setSiteAddress(scopedCustomer?.billingAddress??'');
  } else if(!customerKey) prefilledCustomer.current='';
 },[scopedCustomer?.workspaceId,scopedCustomer?.id,scopedCustomer?.billingAddress]);
 useEffect(()=>{let live=true;setError('');setTechsLoaded(false);
  if(workflowEmbedded){
   Promise.all([api.technicians(workspace),api.publishedTypes(workspace)]).then(([staff,rows])=>{if(live){setTechs(staff);setTechsLoaded(true);setTypes(rows);const preferred=rows.find(row=>row.id===initialJobTypeId&&!row.missing_mandatory_forms.length);setType(preferred?.id??rows.find(row=>!row.missing_mandatory_forms.length)?.id??'');}}).catch(e=>{if(live)setError(describe(e));});return()=>{live=false;};
  }
  Promise.all([api.publishedTypes(workspace),api.technicians(workspace)]).then(([rows,staff])=>{if(live){setTechs(staff);setTechsLoaded(true);setTypes(rows);const preferred=rows.find(row=>row.id===initialJobTypeId&&!row.missing_mandatory_forms.length);setType(preferred?.id??rows.find(row=>!row.missing_mandatory_forms.length)?.id??'');}}).catch(e=>{if(live)setError(describe(e));});return()=>{live=false;};
 },[api,workspace,initialJobTypeId,workflowEmbedded,loadAttempt]);
 const selected=types?.find(t=>t.id===type);

 // Extract mandatory form revision IDs from the selected job type
 const mandatoryRevisionIds = selected?.required_forms
  ?.filter((f) => f.mapped && f.revision_id)
  .map((f) => f.revision_id!)
  ?? [];

 const requiresBilling=selected?.billing_customer_required===true;
 const hasCustomer=workflowEmbedded?Boolean(scopedCustomer?.id&&scopedCustomer.name):requiresBilling?Boolean(billingCustomer)&&billingCustomerVerified:Boolean(customerName.trim());
 const ready=!!selected&&!selected.missing_mandatory_forms.length;
 const editable=canSubmit&&(workflowEmbedded?hasCustomer:ready)&&!busy&&!uncertain;
 const dialog=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const node=dialog.current;node?.showModal();return ()=>node?.close();},[]);
 return <dialog ref={dialog} aria-labelledby="create-work-order-title" onCancel={e=>{e.preventDefault();if(!busy&&!uncertain)close();}}
  className="cabms-card m-auto max-w-lg w-[min(32rem,90vw)] p-6 shadow-2xl max-h-[90vh] overflow-y-auto backdrop:bg-black/60">
 <form className="space-y-3 text-xs" onSubmit={async e=>{
  e.preventDefault();
  if(pending.current)return;
  if(workflowEmbedded&&Boolean(appointmentDate)!==Boolean(appointmentTime)){setError('Enter both an appointment date and time, or leave both blank.');return;}
  if(workflowEmbedded&&appointmentDate&&appointmentTime&&!parseVisitDateTimeIso(appointmentDate,appointmentTime)){setError('Enter a valid appointment date (4-digit year YYYY-MM-DD) and time. No work order was created.');return;}
  if(workflowEmbedded&&!manualRequestRef.current){
   if(!canSubmit||!scopedCustomer||!title.trim()||!siteAddress.trim())return;
   if(!key.current){try{key.current=generateUuid();}catch(err){setError(describe(err));return;}}
   const input:ManualJobCreateInput={workflow_kind:'MANUAL',brand_id:workspace,customer_id:scopedCustomer.id,customer_name:scopedCustomer.name,title:title.trim(),site_address:siteAddress.trim(),assignee_id:assignee||null};
   manualRequestRef.current=createManualDraftAttempt(input,selectedForms,key.current);
   manualAppointmentRef.current=appointmentDate&&appointmentTime?{date:appointmentDate,time:appointmentTime}:null;
  }
  if(!request.current){
   if(workflowEmbedded){}else{
   if(!canSubmit||!ready||!selected||!title.trim()||!hasCustomer||!siteAddress.trim())return;
   if(!key.current){try{key.current=generateUuid();}catch(err){setError(describe(err));return;}}
   request.current=[workspace,title.trim(),type,selected.current_policy_version_id,key.current,assignee||null,customerName.trim(),siteAddress.trim(),
    requiresBilling?billingCustomer:undefined];
   }
  }
  pending.current=true;setBusy(true);setError('');
  try{
   const result=workflowEmbedded&&manualRequestRef.current
    ?await saveManualDraftWithForms(api,workspace,manualRequestRef.current,isCurrentAttempt)
    :await api.create(...request.current!);

   if(workflowEmbedded&&!isCurrentAttempt())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED',detail:'The work-order save completed for its original workspace, but the selected account or workspace changed before it could be attached to this workflow. Reopen the saved job in its original workspace.'});

   const appointment=manualAppointmentRef.current;
   created({id:result.job_id,workspace_id:workspace,title:title.trim(),...(appointment?{appointment}:{})});onCustomerSelectionConsumed?.();
  }
  catch(e){
   const knownDraft=manualRequestRef.current?.receipt;
   const unknown=knownDraft?false:uncertain?!isConfirmedRejection(e):!(e instanceof JobError)||e.status>=500;
   if(!unknown&&!knownDraft){request.current=null;manualRequestRef.current=null;manualAppointmentRef.current=null;}
   setUncertain(unknown);setError(unknown?'Creation outcome unknown. Retry the same request to recover the result.':describe(e));
   if(knownDraft)setError(`Work order ${knownDraft.job_id} was saved, but setup was not fully confirmed. Retry to finish the existing work order; do not create another.`);
  }
  finally{pending.current=false;setBusy(false);}
 }}>
 <h2 id="create-work-order-title">Create New Work Order</h2><p>Destination business: <strong>{businessName}</strong></p>
 {!canSubmit&&<p role="alert">The business context changed. Close and reopen this dialog to create in the selected business.</p>}
  {!workflowEmbedded&&<>
   <label className="cw-field">Published job type
    <select value={type} disabled={!canSubmit||busy||uncertain||!types} onChange={e=>{
     const nextType=types?.find(row=>row.id===e.target.value);
     setType(e.target.value);onJobTypeSelected?.(e.target.value);
     if(nextType?.brand_id!==selected?.brand_id){setBillingCustomer(initialCustomer?.id??'');setBillingCustomerVerified(false);}
    }}>
     <option value="">Choose a job type</option>
     {types?.map(t=><option key={t.id} value={t.id} disabled={!!t.missing_mandatory_forms.length}>{t.name}{t.missing_mandatory_forms.length?' — unavailable':''}</option>)}
    </select>
   </label>
   {types?.some(t=>t.missing_mandatory_forms.length)?<ul aria-label="Unavailable job types">{types.filter(t=>t.missing_mandatory_forms.length).map(t=><li key={t.id}>{t.name} needs form mappings for {t.missing_mandatory_forms.join(', ')}.</li>)}</ul>:null}
  </>}
 <label className="cw-field">Job title<input required maxLength={500} value={title} disabled={!editable} onChange={e=>setTitle(e.target.value)}/></label>
 {workflowEmbedded ? scopedCustomer?<p className="cabms-card-subtle p-3">Customer: <strong>{scopedCustomer.name}</strong></p>:<p role="alert">Select a customer for this business before creating the work order.</p>
  :requiresBilling ? selected?.brand_id&&<BillingCustomerPicker key={selected.brand_id} api={api} workspace={workspace}
  brand={selected.brand_id} value={billingCustomer} select={setBillingCustomer} disabled={!editable} rejectUnavailablePrefill={!!initialCustomer} onUnavailablePrefill={onCustomerSelectionRejected??onCustomerSelectionConsumed} onValueVerified={setBillingCustomerVerified}/>
  : <label className="cw-field">Customer name<input required maxLength={200} value={customerName} disabled={!editable} onChange={e=>setCustomerName(e.target.value)}/></label>}
 <label className="cw-field">Service site address<input required maxLength={500} value={siteAddress} disabled={!editable} onChange={e=>setSiteAddress(e.target.value)}/></label>
 <label className="cw-field">Assigned technician<select value={assignee} disabled={!editable} onChange={e=>setAssignee(e.target.value)}><option value="">Unassigned</option>{techs.map(t=><option key={t.id} value={t.id}>{technicianDisplayLabel(t.display_name)}</option>)}</select></label>
 {workflowEmbedded&&<>
   <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
  <DatePicker id="cw-appointment-date" label="Appointment date (optional)" value={appointmentDate} disabled={!editable||!!manualRequestRef.current} onChange={setAppointmentDate} allowClear/>
  <label className="cw-field">Appointment time (optional)<input type="time" value={appointmentTime} disabled={!editable||!!manualRequestRef.current} onChange={e=>setAppointmentTime(e.target.value)}/></label>
  </div>
  {formsLoading && <p role="status" className="text-xs text-(--cabms-text-secondary)">Loading published form definitions…</p>}
  {formsError && <p role="alert" className="text-xs text-red-600">{formsError}</p>}
  {canManageFormDefinitions && <a
   href={`/templates?scope=${encodeURIComponent(workspace)}&return=manual_workflow#form-definitions`}
   target="_blank"
   rel="noopener noreferrer"
   className="flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 transition"
   title="Open Form Definitions in a new tab (preserves this dialog)"
  >
   <FontAwesomeIcon icon={faExternalLinkAlt} className="w-3 h-3" />
   Create or manage Form Definitions
  </a>}
  {formCatalog.length > 0 && <>
   <fieldset className="cabms-card-subtle space-y-1.5 p-3">
    <legend className="font-semibold">Published compliance forms</legend>
    <JobFormSelector
     forms={formCatalog}
     selected={selectedForms}
     onChange={setSelectedForms}
     mandatoryRevisionIds={mandatoryRevisionIds}
    />
   </fieldset>
  </>}
 </>}
 {!workflowEmbedded&&selected&&<section className="cabms-card-subtle space-y-2 p-3" aria-label="Compliance requirements before job creation">
  <h3 className="font-semibold">Compliance forms for this job type</h3>
  <div><strong>Required</strong><ul>{selected.required_forms.map(form=><li key={'required-'+form.code}>{form.title??form.code}{form.mapped?' — published':' — missing approved mapping'}</li>)}</ul></div>
  {selected.optional_forms.length>0&&<div><strong>Optional</strong><ul>{selected.optional_forms.map(form=><li key={'optional-'+form.code}>{form.title??form.code}{form.mapped?' — published':' — not mapped'}</li>)}</ul></div>}
  {selected.missing_mandatory_forms.length>0&&<p role="alert">Job creation is blocked until required forms are published and mapped: {selected.missing_mandatory_forms.join(', ')}.</p>}
  <p className="text-(--cabms-text-secondary)">Forms shown come from this workspace's published job policy.</p>
 </section>}
 {error&&<div role="alert" className="space-y-2"><p>{error}</p>{!uncertain&&!techsLoaded&&<button type="button" onClick={()=>setLoadAttempt(n=>n+1)}>Retry loading options</button>}</div>}
 {!workflowEmbedded&&!error&&!types&&<p role="status">Loading published job types...</p>}
 {workflowEmbedded&&!scopedCustomer&&<p role="note">Choose an existing customer above before saving this draft.</p>}
 {workflowEmbedded&&!error&&!techsLoaded&&<p role="status">Loading eligible technicians...</p>}
 {workflowEmbedded&&techsLoaded&&!error&&techs.length===0&&<p role="note">No eligible internal technician is currently available; the job can be saved unassigned.</p>}
 {!workflowEmbedded&&types?.length===0&&<p>No published job policy is available for this business.</p>}
 <button type="submit" disabled={busy||(!uncertain&&(!canSubmit||(!workflowEmbedded&&!ready)||!title.trim()||!hasCustomer||!siteAddress.trim()))}>{uncertain?'Recover creation':'Save work order'}</button>
 <button type="button" disabled={busy||uncertain} onClick={close}>Cancel</button></form></dialog>;
}

function JobManagement({job,api,disabled,run}:{job:Job;api:JobsClient;disabled:boolean;run:(fn:()=>Promise<unknown>,message:string)=>Promise<boolean>}){
 const [expanded,expand]=useState(false),[error,setError]=useState('');
 const [staff,setStaff]=useState<Awaited<ReturnType<JobsClient['technicians']>>>([]);
 const [forms,setForms]=useState<Awaited<ReturnType<JobsClient['formOptions']>>>([]);
 const [ready,setReady]=useState(false),[assignee,assign]=useState(job.assignee_id??'');
 const [loadAttempt,setLoadAttempt]=useState(0);
 const [revision,setRevision]=useState(''),[reason,setReason]=useState(''),[required,setRequired]=useState(true),[confirm,setConfirm]=useState(false);
 const manualJob=job.workflow_kind==='MANUAL',manualDraft=manualJob&&job.status==='DRAFT';
 useEffect(()=>{
  if(!expanded)return;
  let live=true;setReady(false);setError('');
  Promise.all([api.technicians(job.workspace_id),api.formOptions(job)]).then(([people,options])=>{
   if(live){setStaff(people);setForms(options);setRevision(options[0]?.id??'');setReady(true);}
  }).catch(e=>{if(live)setError(describe(e));});
  return ()=>{live=false;};
 },[api,expanded,job.workspace_id,job.id,loadAttempt]);
 return <section className="cabms-card cw-panel" aria-label="Job actions"><h2>Job actions</h2><button aria-expanded={expanded} onClick={()=>expand(!expanded)}>Manage job</button>
 {expanded&&<fieldset disabled={disabled}><legend>Job actions</legend>
 {error&&<div role="alert" className="space-y-2"><p>{error}</p>{!ready&&<button type="button" onClick={()=>setLoadAttempt(n=>n+1)}>Retry loading staff and forms</button>}</div>}{!ready&&!error&&<p role="status">Loading available staff and forms...</p>}
 <label className="cw-field">Assigned technician<select value={assignee} disabled={manualDraft} onChange={e=>assign(e.target.value)}><option value="">Unassigned</option>{staff.map(t=><option key={t.id} value={t.id}>{technicianDisplayLabel(t.display_name)}</option>)}</select></label>
 <button disabled={!ready||manualDraft||assignee===(job.assignee_id??'')} onClick={()=>void run(()=>api.updateJob(job,'ASSIGN',{assignee_id:assignee||null},generateUuid()),'Assignment saved.')}>Save assignment</button>
 {manualDraft&&<>
  <p role="note">This manual work order is a draft. Published forms can be pinned now; open the work order to assign a technician or complete forms.</p>
  <button type="button" disabled={disabled} onClick={()=>void run(()=>api.openManual(job,generateUuid()),'Work order opened.')}>Open work order</button>
 </>}
 <label className="cw-field">Additional form<select value={revision} onChange={e=>setRevision(e.target.value)}>{forms.map(f=><option key={f.id} value={f.id}>{f.title} ({f.display_version || 'Revision'})</option>)}</select></label>
 <label className="cw-field">Reason for addition<input maxLength={1000} value={reason} onChange={e=>setReason(e.target.value)}/></label>
 {manualJob?<p role="note">Each form added to a manual work order becomes a pinned requirement for completion.</p>:<label className="cw-check"><input type="checkbox" checked={required} onChange={e=>setRequired(e.target.checked)}/>Required for completion</label>}
 <button disabled={!ready||!revision||!reason.trim()} onClick={async()=>{if(await run(()=>api.updateJob(job,'ADD',{revision_id:revision,occurrence_key:generateUuid(),reason:reason.trim(),required:manualJob?true:required},generateUuid()),'Form added.'))setReason('');}}>Add form occurrence</button>
 {!manualDraft&&(confirm?<><p>Cancel this whole job? Its forms and evidence stay in the job history. Scheduled visits and queued reminders may also be cancelled.</p><button onClick={()=>void run(()=>api.updateJob(job,'CANCEL',{},generateUuid()),'Job cancelled.')}>Confirm job cancellation</button><button onClick={()=>setConfirm(false)}>Keep job open</button></>:<button onClick={()=>setConfirm(true)}>Cancel whole job</button>)}
 </fieldset>}</section>;
}

function JobOperationalPanel({job,api,disabled,archiveDisabled,run,isCurrentActor,refreshList}:{
 job:Job;api:JobsClient;disabled:boolean;archiveDisabled:boolean;run:(fn:()=>Promise<unknown>,message:string)=>Promise<boolean>;isCurrentActor?:()=>boolean;refreshList?:()=>void;
}){
 const [data,setData]=useState<JobOperationalData|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
 const [title,setTitle]=useState(job.title),[siteAddress,setSiteAddress]=useState(job.site_address??'');
 const [note,setNote]=useState(''),[saving,setSaving]=useState(false),[archiveConfirmationOpen,setArchiveConfirmationOpen]=useState(false);
 const mounted=useRef(false),requestGeneration=useRef(0),detailKey=useRef(''),noteKey=useRef(''),archiveKey=useRef<{action:string;key:string}|null>(null);
 const current=()=>mounted.current&&(!isCurrentActor||isCurrentActor());
 const load=async()=>{
  const generation=++requestGeneration.current;
  setLoading(true);setError('');
  try{
   const result=await api.operationalData(job,current);
   if(current()&&requestGeneration.current===generation){
    setData(result);setTitle(result.title);setSiteAddress(result.site_address);
   }
  }catch(loadError){if(current()&&requestGeneration.current===generation)setError(describe(loadError));}
  finally{if(current()&&requestGeneration.current===generation)setLoading(false);}
 };
 useEffect(()=>{
  mounted.current=true;
  void load();
  return()=>{mounted.current=false;requestGeneration.current++;};
 },[api,job.workspace_id,job.id]);
  const save=async(operation:()=>Promise<unknown>,success:string,afterSuccess:()=>void,afterReload?:()=>void,allowClosed=false)=>{
    if((disabled&&!allowClosed)||!current()||saving)return;
  setSaving(true);
  try{
   const succeeded=await run(operation,success);
   if(!current())return;
   if(succeeded)afterSuccess();
   await load();
   if(succeeded)afterReload?.();
  }finally{if(current())setSaving(false);}
 };
 const archiveEligible=job.status==='CANCELLED'||job.status==='COMPLETED';
 const archiveAction=data?.archived_at?'RESTORE':'ARCHIVE';
 const changeArchiveState=()=>{
    if(archiveDisabled||!current()||!data||!archiveEligible||saving)return;
  if(archiveAction==='ARCHIVE'){setArchiveConfirmationOpen(true);return;}
  void applyArchiveState();
 };
 const applyArchiveState=async()=>{
    if(archiveDisabled||!current()||!data||!archiveEligible||saving)return;
  if(!archiveKey.current||archiveKey.current.action!==archiveAction)archiveKey.current={action:archiveAction,key:generateUuid()};
  await save(()=>api.archiveJob(job,archiveAction,data.archive_version,archiveKey.current!.key,current),
    archiveAction==='ARCHIVE'?'Job archived.':'Job restored.',()=>{archiveKey.current=null;},refreshList,true);
 };
 return <section className="cabms-card cw-panel" aria-label="Job operational information">
  <h2>Work-order details &amp; job notes</h2>
  {(job.status==='COMPLETED'||job.status==='CANCELLED')&&<p role="status" className="rounded border border-(--cabms-border) bg-(--cabms-surface-subtle) p-3 font-semibold">This {job.status==='COMPLETED'?'completed':'cancelled'} work order is closed. Its compliance history is preserved; editing work-order details and notes is disabled.</p>}
  <p role="note">These records belong to owning business {job.workspace_id}. Editing display details does not rewrite saved form answers, signatures or their job-creation snapshot.</p>
  {loading&&!data&&<p role="status">Loading work-order details…</p>}
  {error&&<div className="cw-alert" role="alert"><p>{error}</p><button type="button" onClick={()=>void load()} disabled={loading||saving}>Retry loading work-order details</button></div>}
  {data&&<>
   <section aria-label="Job archive" className="rounded border border-(--cabms-border) bg-(--cabms-surface-subtle) p-3">
    <div className="flex flex-wrap items-center justify-between gap-3"><div className="min-w-0"><h3>Job archive actions</h3>
     <p className="text-sm">{archiveEligible?'Archiving hides this closed job from the default list but preserves its compliance history.':'Only cancelled or completed jobs can be archived.'}</p></div>
      <button type="button" className="shrink-0 rounded border px-3 py-2 font-semibold" disabled={!archiveEligible||archiveDisabled||saving} onClick={changeArchiveState}>
      {data.archived_at?'Restore job':'Archive job'}
     </button></div>
   </section>
   <form className="space-y-3" onSubmit={event=>{
    event.preventDefault();
    if(!title.trim()||!siteAddress.trim())return;
    if(!detailKey.current)detailKey.current=generateUuid();
    void save(()=>api.updateOperationalDetail(job,data.detail_version,{title:title.trim(),site_address:siteAddress.trim()},detailKey.current,current),
     'Work order details saved.',()=>{detailKey.current='';});
   }}>
    <label className="cw-field">Work order title<input maxLength={500} value={title} disabled={disabled||saving}
     onChange={event=>{setTitle(event.target.value);detailKey.current='';}}/></label>
    <label className="cw-field">Service site<input maxLength={500} value={siteAddress} disabled={disabled||saving}
     onChange={event=>{setSiteAddress(event.target.value);detailKey.current='';}}/></label>
    <button type="submit" disabled={disabled||saving||!title.trim()||!siteAddress.trim()||
     (title.trim()===data.title&&siteAddress.trim()===data.site_address)}>Save work order details</button>
   </form>
   <section aria-label="Private job notes">
    <h3>Job notes</h3>
    <ul>{data.notes.map(item=><li key={item.item_id}>{item.body}</li>)}</ul>
    <form onSubmit={event=>{
     event.preventDefault();if(!note.trim())return;
     if(!noteKey.current)noteKey.current=generateUuid();
     void save(()=>api.addJobNote(job,note.trim(),noteKey.current,current),'Job note saved.',()=>{setNote('');noteKey.current='';});
    }}>
     <label className="cw-field">Add a private note<textarea maxLength={5000} value={note} disabled={disabled||saving}
      onChange={event=>{setNote(event.target.value);noteKey.current='';}}/></label>
     <button type="submit" disabled={disabled||saving||!note.trim()}>Save note</button>
    </form>
   </section>
   <section aria-label="Private compliance photo evidence">
    <h3>Private compliance photo evidence</h3>
    <p>Photos stay with their applicable compliance form. Open a form above to add, preview or review verified job evidence.</p>
   </section>
   <AccessibleConfirmDialog open={archiveConfirmationOpen} title="Archive this closed work order?"
    description="Its forms, evidence and audit history will be preserved. Archiving hides it from the default work-order list."
    confirmLabel="Archive work order" confirmTone="danger" busy={saving}
    onCancel={()=>setArchiveConfirmationOpen(false)} onConfirm={async()=>{setArchiveConfirmationOpen(false);await applyArchiveState();}} />
  </>}
 </section>;
}
