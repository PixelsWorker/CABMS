import React, { useCallback, useEffect, useRef, useState } from 'react';
import { jobsClient, JobError } from '../services/complianceJobsClient.ts';
import type { useG01Session } from '../context/G01Session.tsx';
import type { BrandId } from '../types/cabms.ts';
import { generateUuid } from '../utils/uuid.ts';

type Session = NonNullable<ReturnType<typeof useG01Session>>;
type Baseline = { configured:boolean; version:number; revision_ids:string[]; approval_reference?:string; reason?:string; approved_at?:string };
type Form = { id:string; title:string; display_version?:string|null; brand_id:string; status:string; published_revision_id:string|null };
type Pending = { key:string; version:number; body:{brand_id:string;context_key:'GENERAL';revision_ids:string[];approval_reference:string;reason:string} };
const pendingByScope = new Map<string, Pending>();

export function ManualBaselineAdministration({session,brandId,role,isActive=true}:{session:Session;brandId:BrandId;role:string;isActive?:boolean}) {
 const workspace=session.workspaceId, canRead=role==='super_admin'||role==='owner_admin', actor=session.profile?.user.id??'', canWrite=role==='super_admin'&&!!actor;
 const [baseline,setBaseline]=useState<Baseline|null>(null),[forms,setForms]=useState<Form[]>([]);
 const [selected,setSelected]=useState<string[]>([]),[approval,setApproval]=useState(''),[reason,setReason]=useState('');
 const [loading,setLoading]=useState(false),[saving,setSaving]=useState(false),[review,setReview]=useState(false),[message,setMessage]=useState(''),[retainExisting,setRetainExisting]=useState(false),[resolvedUnavailable,setResolvedUnavailable]=useState<string[]>([]);
 const pendingScope=JSON.stringify([actor,workspace,brandId]);
 const pending=useRef<Pending|null>(pendingByScope.get(pendingScope)??null),scope=JSON.stringify([workspace,brandId,role,actor]); const scopeRef=useRef(scope); scopeRef.current=scope;
 const reload=useCallback(async(reportSuccess=false)=>{
  if(!workspace||!canRead||brandId!==workspace)return false;
  setLoading(true);setMessage('');
  try {
   const api=jobsClient(session.token);
   const [current,available]=await Promise.all([api.manualBaselineForBrand(workspace,String(brandId)),canWrite?api.publishedManualBaselineForms(workspace,String(brandId)):Promise.resolve([])]);
   if(!current.configured&&current.version!==0)throw new Error('The server returned an invalid unconfigured baseline version.');
   if(scopeRef.current!==JSON.stringify([workspace,brandId,role,actor]))return false; setBaseline(current);setForms(available);
   setSelected(current.revision_ids.filter(id=>available.some(form=>form.published_revision_id===id)));setResolvedUnavailable([]);
   setApproval(current.approval_reference??'');setReason('');setRetainExisting(false);if(reportSuccess)setMessage('Baseline reloaded successfully.');return true;
  } catch(error) {
   setBaseline(null);setForms([]);setSelected([]);
   if(error instanceof JobError&&error.status===403)setMessage('The server denied access to the current baseline. No baseline status is available to this role.');
   else setMessage('Could not reload the current baseline. Editing is disabled until a successful reload. '+(error instanceof Error?error.message:''));
   return false;
  } finally {setLoading(false);}
 },[workspace,brandId,role,canRead,canWrite,session]);
 useEffect(()=>{pending.current=pendingByScope.get(pendingScope)??null;setBaseline(null);setForms([]);setSelected([]);setApproval('');setReason('');setReview(false);setSaving(false);setRetainExisting(false);setMessage('');if(isActive)void reload();},[scope,pendingScope,isActive,reload]);
 if(!workspace||!canRead)return <section className="mt-6 rounded-xl border border-(--cabms-border-base) bg-(--cabms-surface) p-4 sm:p-6" aria-labelledby="manual-baseline-heading"><h2 id="manual-baseline-heading" className="text-lg font-bold">Manual Job Requirements Baseline (GENERAL)</h2><p role="status" className="mt-2 text-sm text-(--cabms-text-secondary)">This interface does not display baseline status to this role; sealing requires a super admin.</p></section>;
 if(brandId!==workspace)return <section className="mt-6 rounded-xl border border-(--cabms-border-base) bg-(--cabms-surface) p-4 sm:p-6" aria-labelledby="manual-baseline-heading"><h2 id="manual-baseline-heading" className="text-lg font-bold">Manual Job Requirements Baseline (GENERAL)</h2><p role="status">Switch to the matching active workspace before viewing its baseline.</p></section>;
 const unavailable=(baseline?.revision_ids??[]).filter(id=>!forms.some(form=>form.published_revision_id===id)&&!resolvedUnavailable.includes(id)); const activePending=pending.current&&pendingByScope.get(pendingScope)===pending.current?pending.current:null;
 const send=async()=>{
  const retry=activePending;
  if(scopeRef.current!==scope||saving||!canWrite||!workspace||brandId!==workspace||!actor)return;
  if(retry){if(pendingByScope.get(pendingScope)!==retry)return;}
  else {
   const selectedAreCurrent=selected.length>0&&selected.every(id=>forms.some(form=>form.published_revision_id===id));
   if(!baseline||loading||retainExisting||unavailable.length||!approval.trim()||!reason.trim()||approval.trim().length>200||reason.trim().length>500||!selectedAreCurrent||selected.length!==new Set(selected).size)return;
   pending.current={key:generateUuid(),version:baseline.version,body:{brand_id:String(brandId),context_key:'GENERAL',revision_ids:[...selected],approval_reference:approval.trim(),reason:reason.trim()}};pendingByScope.set(pendingScope,pending.current);
  }
  const request=retry??pending.current!; setSaving(true);setMessage('');
  try {
   const result=await jobsClient(session.token).setManualBaseline(workspace,request.body,request.version,request.key);
   if(pendingByScope.get(pendingScope)===request)pendingByScope.delete(pendingScope); if(pending.current===request)pending.current=null;
   if(scopeRef.current!==scope)return; setReview(false);
   if(result.version<=request.version){setBaseline(null);setMessage('The server confirmed the request but returned a non-advancing version. Editing is disabled until reload.');if(await reload())setMessage('The server confirmed a non-advancing version; current state was reloaded.');}
   else if(await reload())setMessage('Baseline sealed successfully.'); else setMessage('Baseline write succeeded, but the follow-up reload failed. Editing is disabled until a successful reload.');
  } catch(error) {
   if(scopeRef.current!==scope)return;
   if(error instanceof JobError&&error.status===409){if(pendingByScope.get(pendingScope)===request)pendingByScope.delete(pendingScope);if(pending.current===request)pending.current=null;setBaseline(null);setReview(false);if(await reload())setMessage('Baseline version changed elsewhere. Current state reloaded; review it before submitting again.');else setMessage('Baseline version changed elsewhere and reload failed. Editing is disabled until a successful reload.');}
   else if(error instanceof JobError&&error.status<500){if(pendingByScope.get(pendingScope)===request)pendingByScope.delete(pendingScope);if(pending.current===request)pending.current=null;setMessage(error.message);}
   else setMessage('The response was ambiguous. Retry the same request to preserve its idempotency key, body, and baseline version.');
  } finally {if(scopeRef.current===scope)setSaving(false);}
 }; return <section className="mt-6 rounded-xl border border-(--cabms-border-base) bg-(--cabms-surface) p-4 sm:p-6 space-y-4" aria-labelledby="manual-baseline-heading" data-testid="manual-baseline-admin">
  <div><h2 id="manual-baseline-heading" className="text-lg font-bold text-(--cabms-text-primary)">Manual Job Requirements Baseline (GENERAL)</h2><p className="text-sm text-(--cabms-text-secondary)">Business: {String(brandId)} · Applies to manual job requirements for this workspace.</p></div>
  <button type="button" disabled={loading||saving} onClick={()=>void reload(true)}>Reload baseline</button>  {loading&&<p role="status">Loading current sealed baseline…</p>}
  {baseline&&<div className="rounded-lg border border-(--cabms-border-base) p-3 text-sm"><strong>Status: {baseline.configured?'Sealed':'Not configured'} · version {baseline.version}</strong>{baseline.approval_reference&&<p>Approval reference: {baseline.approval_reference}</p>}{baseline.approved_at&&<p>Approved at: {baseline.approved_at}</p>}</div>}
  {canWrite&&<>{unavailable.map(id=><div key={id} role="group" aria-label={'Unavailable pinned revision '+id}><p>Previously pinned revision {id} is unavailable. The server accepts only currently published revisions.</p><button type="button" disabled={saving||!!activePending} onClick={()=>{setSelected(old=>old.filter(value=>value!==id));setResolvedUnavailable(old=>old.includes(id)?old:[...old,id]);}}>Remove from proposed baseline</button><button type="button" onClick={()=>{setReview(false);setRetainExisting(true);setMessage('Existing sealed baseline retained unchanged; no write was sent. Reload to begin another change.');}}>Retain existing baseline unchanged</button></div>)}<fieldset disabled={loading||saving||!!activePending||!baseline||retainExisting} className="space-y-3"><legend className="text-sm font-semibold">Mandatory published form revisions</legend>{forms.length?forms.map(form=><label key={form.id} className="flex min-h-11 items-center gap-3 rounded-md border border-(--cabms-border-base) p-3 text-sm"><input type="checkbox" aria-label={form.title+' '+(form.display_version??'')} checked={selected.includes(form.published_revision_id!)} onChange={event=>setSelected(old=>event.target.checked?[...old,form.published_revision_id!]:old.filter(id=>id!==form.published_revision_id))}/><span>{form.title} {form.display_version?`· ${form.display_version}`:''}</span></label>):<p className="text-sm text-(--cabms-text-secondary)">No active published form revisions are available for this business.</p>}
  <label className="block text-sm font-medium">Approval reference *<input className="mt-1 min-h-11 w-full rounded-md border border-(--cabms-border-base) bg-(--cabms-surface-subtle) px-3 text-base" required maxLength={200} value={approval} onChange={event=>setApproval(event.target.value)}/></label>
  <label className="block text-sm font-medium">Audit reason *<textarea className="mt-1 min-h-11 w-full rounded-md border border-(--cabms-border-base) bg-(--cabms-surface-subtle) px-3 py-2 text-base" required maxLength={500} value={reason} onChange={event=>setReason(event.target.value)}/></label></fieldset>
  {activePending&&<p role="status">A prior response was ambiguous. Retrying uses the original request without changing its key, body, or version. Do not switch workspace or business before retrying.</p>}
  <button type="button" className="min-h-11 w-full rounded-md border border-(--cabms-border-focus) px-4 text-base font-semibold disabled:opacity-50 sm:w-auto" disabled={loading||saving||!baseline||retainExisting||(!activePending&&(!approval.trim()||!reason.trim()||unavailable.length>0||!selected.length||selected.some(id=>!forms.some(form=>form.published_revision_id===id))))} onClick={()=>activePending?void send():setReview(true)}>{saving?'Saving…':activePending?'Retry same request':'Review & Confirm'}</button>
  {baseline&&<p className="text-xs text-(--cabms-text-secondary)">This write requires a super admin; owner admins may view status only.</p>}</>}
  {!canWrite&&<p className="text-sm text-(--cabms-text-secondary)">Read-only: only a super admin may seal a new baseline.</p>}
  {message&&<p role="status" aria-live="polite">{message}</p>}
  {review&&<div role="dialog" aria-modal="true" aria-labelledby="manual-baseline-review-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"><div className="w-full max-w-lg rounded-xl border border-(--cabms-border-base) bg-(--cabms-surface) p-5 space-y-3"><h3 id="manual-baseline-review-title" className="text-lg font-bold">Review baseline change</h3><p>Business: {String(brandId)} · GENERAL · Current version {baseline?.version}</p><p>Selected revisions: {selected.map(id=>forms.find(form=>form.published_revision_id===id)?.title??id).join(', ')||'None'}</p><p>Approval: {approval.trim()}</p><p>Reason: {reason.trim()}</p><div className="flex flex-col gap-2 sm:flex-row"><button type="button" className="min-h-11 flex-1 rounded-md border px-4" onClick={()=>setReview(false)}>Back</button><button type="button" className="min-h-11 flex-1 rounded-md border border-(--cabms-border-focus) px-4 font-semibold" disabled={saving||!baseline||retainExisting||unavailable.length>0||!!activePending} onClick={()=>void send()}>Confirm & Seal</button></div></div></div>}
 </section>;
}
