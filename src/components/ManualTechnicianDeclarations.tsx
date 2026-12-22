import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {JobError,type JobsClient,type ManualTechnicianDeclaration,type ManualTechnicianDeclarationInput} from '../services/complianceJobsClient.ts';
export type {ManualTechnicianDeclarationInput};
export type ManualTechnicianDeclarationsApi=Pick<JobsClient,'listManualDeclarations'|'addManualDeclaration'|'reviseManualDeclaration'>;
export type ManualTechnicianDeclarationsProps={workspaceId:string;jobId:string;api:ManualTechnicianDeclarationsApi;isCurrent?:()=>boolean;readOnly?:boolean};
type Draft={id:string;third_party_name:string;organization:string;declaration:string};
const emptyDraft=():Draft=>({id:crypto.randomUUID(),third_party_name:'',organization:'',declaration:''});
const alwaysCurrent=()=>true;
const describe=(error:unknown)=>error instanceof Error?error.message:'The declaration could not be saved. Try again.';

/** Append-only manual third-party declarations for one open manual job. */
export function ManualTechnicianDeclarations({workspaceId,jobId,api,isCurrent=alwaysCurrent,readOnly=false}:ManualTechnicianDeclarationsProps){
 const scope=JSON.stringify([workspaceId,jobId]),scopeRef=useRef(scope),generation=useRef(0),mounted=useRef(false);
 scopeRef.current=scope;
 const [state,setState]=useState<{scope:string;rows:ManualTechnicianDeclaration[];draft:Draft;revisionId:string|null;loading:boolean;busy:boolean;error:string;notice:string}>(()=>({scope,rows:[],draft:emptyDraft(),revisionId:null,loading:true,busy:false,error:'',notice:''}));
 // Never render a previous job's records or draft, even in the render before effect cleanup.
 const view=state.scope===scope?state:{scope,rows:[],draft:emptyDraft(),revisionId:null,loading:true,busy:false,error:'',notice:''};
 const live=(key:string,seq:number)=>mounted.current&&scopeRef.current===key&&generation.current===seq&&isCurrent();
 const update=(fn:(old:typeof state)=>typeof state)=>setState(old=>old.scope===scope?fn(old):old);
 const load=useCallback(async()=>{
  const key=scope,seq=generation.current;
  update(old=>({...old,loading:true}));
  const requestCurrent=()=>live(key,seq);
  try{const result=await api.listManualDeclarations(workspaceId,jobId,requestCurrent);if(requestCurrent())update(old=>({...old,rows:result.declarations,loading:false,error:''}));}
  catch(e){if(live(key,seq))update(old=>({...old,loading:false,error:describe(e)}));}
 },[api,workspaceId,jobId,scope,isCurrent]);
 useEffect(()=>{
  mounted.current=true;
  const seq=++generation.current,requestCurrent=()=>live(scope,seq);setState({scope,rows:[],draft:emptyDraft(),revisionId:null,loading:true,busy:false,error:'',notice:''});
  void (async()=>{try{const result=await api.listManualDeclarations(workspaceId,jobId,requestCurrent);if(requestCurrent())setState(old=>old.scope===scope?{...old,rows:result.declarations,loading:false}:old);}
   catch(e){if(live(scope,seq))setState(old=>old.scope===scope?{...old,loading:false,error:describe(e)}:old);}})();
  return()=>{mounted.current=false;if(generation.current===seq)generation.current++;};
 },[scope,api,workspaceId,jobId,isCurrent]);
 const revisionId=view.revisionId;
 const currentDraft=useMemo(()=>{const versions=view.rows.filter(item=>item.id===revisionId);return versions.find(row=>row.version===Math.max(0,...versions.map(item=>item.version)));},[view.rows,revisionId]);
 const set=(key:keyof Draft,value:string)=>update(old=>({...old,draft:{...old.draft,[key]:value}}));
 const revise=(row:ManualTechnicianDeclaration)=>update(old=>({...old,revisionId:row.id,draft:{id:row.id,third_party_name:row.third_party_name,organization:row.organization??'',declaration:''},notice:'',error:''}));
 const save=async(event:React.FormEvent)=>{
  event.preventDefault();if(view.busy||view.loading||view.error||readOnly||!isCurrent())return;
  const key=scope,seq=generation.current,draft=view.draft,rev=view.revisionId,requestCurrent=()=>live(key,seq);
  update(old=>({...old,busy:true,error:'',notice:''}));
  const input:ManualTechnicianDeclarationInput={id:draft.id,third_party_name:draft.third_party_name.trim(),organization:draft.organization.trim()||null,declaration:draft.declaration.trim()};
  try{
   if(rev){if(!currentDraft)throw new Error('This declaration changed. Reload its history and select the latest version before revising.');await api.reviseManualDeclaration(workspaceId,jobId,input,currentDraft.version,requestCurrent);}
   else await api.addManualDeclaration(workspaceId,jobId,input,requestCurrent);
   if(!live(key,seq))return;
   const result=await api.listManualDeclarations(workspaceId,jobId,requestCurrent);if(!requestCurrent())return;
   update(old=>({...old,rows:result.declarations,revisionId:null,draft:emptyDraft(),notice:rev?'Revision added to declaration history.':'Declaration added.',error:''}));
  }catch(e){
   if(!live(key,seq))return;
   // Conflict or lost response can mean the server committed. Always refresh the
   // history before allowing another attempt; the UI remains locked if refresh fails.
   const message=describe(e),conflict=e instanceof JobError&&(e.status===409||e.status===412);
   if(conflict)update(old=>({...old,revisionId:null,draft:emptyDraft()}));
   try{const result=await api.listManualDeclarations(workspaceId,jobId,requestCurrent);if(!requestCurrent())return;update(old=>({...old,rows:result.declarations,error:message}));}
   catch(refreshError){if(live(key,seq))update(old=>({...old,error:message+' History refresh failed: '+describe(refreshError)}));}
  }finally{if(live(key,seq))update(old=>({...old,busy:false}));}
 };
 const grouped=useMemo(()=>{const result=new Map<string,ManualTechnicianDeclaration[]>();for(const row of view.rows){const versions=result.get(row.id)??[];versions.push(row);result.set(row.id,versions);}for(const versions of result.values())versions.sort((a,b)=>a.version-b.version);return [...result.values()];},[view.rows]);
 const disabled=readOnly||view.loading||view.busy||!!view.error;
 return <section className="cabms-card space-y-4 p-5" aria-labelledby="manual-technician-declarations-title">
  <header><h2 id="manual-technician-declarations-title">Manual third-party declarations</h2><p>Record a declaration for this job. Revisions are saved as new history entries.</p></header>
  {readOnly&&<p role="status">This job is read-only; declarations cannot be changed.</p>}
  {view.loading?<p role="status">Loading declaration history.</p>:view.error&&view.rows.length===0?<p role="alert">{view.error} <button type="button" onClick={()=>void load()}>Retry</button></p>:grouped.length===0?<p>No declarations recorded for this job.</p>:<ol aria-label="Declaration history" className="space-y-3">{grouped.map(versions=><li key={versions[0]!.id} className="rounded border p-3">
   {versions.map(row=><article key={row.id+':'+row.version} className="space-y-1"><h3>{row.third_party_name}{row.organization?' - '+row.organization:''} <span>(version {row.version})</span></h3><p className="whitespace-pre-wrap">{row.declaration}</p><small>Recorded {row.occurred_at}</small></article>)}
   <button type="button" disabled={disabled} onClick={()=>revise(versions[versions.length-1]!)}>Revise latest version</button>
  </li>)}</ol>}
  {view.error&&view.rows.length>0&&<p role="alert">{view.error} <button type="button" disabled={view.loading||view.busy} onClick={()=>void load()}>Refresh history</button></p>}{view.notice&&<p role="status">{view.notice}</p>}
  <form onSubmit={save} className="space-y-3" aria-label={revisionId?'Revise declaration':'Add declaration'}>
   <h3>{revisionId?'Add a revision':'Add a declaration'}</h3>
   <label className="block">Third-party name<input required maxLength={200} disabled={disabled} value={view.draft.third_party_name} onChange={e=>set('third_party_name',e.target.value)}/></label>
   <label className="block">Organization (optional)<input maxLength={200} disabled={disabled} value={view.draft.organization} onChange={e=>set('organization',e.target.value)}/></label>
   <label className="block">Declaration<textarea required maxLength={4000} disabled={disabled} value={view.draft.declaration} onChange={e=>set('declaration',e.target.value)}/></label>
   <div className="flex gap-2"><button type="submit" disabled={disabled}>{view.busy?'Saving.':revisionId?'Save revision':'Add declaration'}</button>{revisionId&&<button type="button" disabled={view.busy} onClick={()=>update(old=>({...old,revisionId:null,draft:emptyDraft()}))}>Cancel revision</button>}</div>
  </form>
 </section>;
}
