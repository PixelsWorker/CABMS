import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { apiFormCatalog } from '../services/g01Client.ts';

type Grant = { user_id:string; email:string|null; display_name:string|null; role:string };
type Member = { user_id:string; email:string|null; display_name:string|null; disabled:number; role:string; membership_status:string };

export function SignerGrantAdministration({workspaceId,formId,revisionId}:{workspaceId:string;formId:string;revisionId:string}) {
 const session=useG01Session(); const [grants,setGrants]=useState<Grant[]>([]); const [members,setMembers]=useState<Member[]>([]);
 const [selected,setSelected]=useState(''); const [busy,setBusy]=useState(false); const [loading,setLoading]=useState(true); const [error,setError]=useState(''); const [confirm,setConfirm]=useState<Grant|null>(null);
 const base=`/${encodeURIComponent(formId)}/revisions/${encodeURIComponent(revisionId)}/signer-grants`;
 const actorId=session?.profile?.user?.id??'';
 const role=session?.profile?.memberships?.find(m=>m.workspace_id===workspaceId)?.role;
 const canManage=role==='super_admin';
 const scopeKey=JSON.stringify([actorId,workspaceId,formId,revisionId,role??'']);
 const [displayScope,setDisplayScope]=useState(scopeKey);
 const activeScope=useRef(scopeKey);
 const loadGeneration=useRef(0);
 const mutationGeneration=useRef(0);
 const busyRef=useRef(false);
 if(activeScope.current!==scopeKey){activeScope.current=scopeKey;loadGeneration.current++;mutationGeneration.current++;busyRef.current=false;}
 useEffect(()=>{setGrants([]);setMembers([]);setSelected('');setConfirm(null);setError('');setLoading(true);setBusy(false);setDisplayScope(scopeKey);},[scopeKey]);
 const load=useCallback(async()=>{
  if(!session)return; const generation=++loadGeneration.current; const requestedScope=scopeKey; setLoading(true);setError('');
  try {
   const token=await session.token();
   const [g,m]=await Promise.all([apiFormCatalog<Grant[]>(workspaceId,token,base),apiFormCatalog<Member[]>(workspaceId,token,`${base}?view=eligible`)]);
   if(!g.ok)throw new Error(g.problem?.detail||'Could not load signer grants.'); if(!m.ok)throw new Error(m.problem?.detail||'Could not load eligible workspace members.');
   if(activeScope.current===requestedScope&&loadGeneration.current===generation){setGrants(g.data||[]);setMembers((m.data||[]).filter(x=>!x.disabled&&!!x.email));}
  }catch(e){if(activeScope.current===requestedScope&&loadGeneration.current===generation)setError(e instanceof Error?e.message:'Could not load signer grants.');}finally{if(activeScope.current===requestedScope&&loadGeneration.current===generation)setLoading(false);}
 },[session,workspaceId,base,scopeKey]);
 useEffect(()=>{void load();},[load]);
 const mutate=async(method:'POST'|'DELETE',userId:string)=>{
  if(!session||!canManage||displayScope!==scopeKey||activeScope.current!==scopeKey||busyRef.current)return;const mutationScope=scopeKey;const generation=++mutationGeneration.current;busyRef.current=true;setBusy(true);setError('');
  try{const token=await session.token();if(activeScope.current!==mutationScope||mutationGeneration.current!==generation)return;const response=await apiFormCatalog<unknown>(workspaceId,token,method==='POST'?base:`${base}/${encodeURIComponent(userId)}`,method,method==='POST'?{user_id:userId}:undefined);if(!response.ok)throw new Error(response.problem?.detail||'Signer grant update failed.');if(activeScope.current!==mutationScope||mutationGeneration.current!==generation)return;setConfirm(null);await load();}
  catch(e){if(activeScope.current===mutationScope&&mutationGeneration.current===generation)setError(e instanceof Error?e.message:'Signer grant update failed.');}finally{if(activeScope.current===mutationScope&&mutationGeneration.current===generation){busyRef.current=false;setBusy(false);}}
 };
 const granted=new Set(grants.map(g=>g.user_id));
 return <section aria-label="Manage Signer Grants" className="cabms-card-subtle min-w-0 p-4 space-y-3">
  <div><h4 className="font-bold text-(--cabms-text-primary)">Manage Signer Grants</h4><p className="text-(--cabms-text-secondary)">For this published revision only. Revoking removes future signing access and does not invalidate previously signed snapshots.</p></div>
  {displayScope!==scopeKey||loading?<p role="status">Loading signer grants…</p>:error?<p role="alert" className="text-rose-400">{error}</p>:<>
   {canManage&&displayScope===scopeKey&&<div className="flex flex-col sm:flex-row gap-2"><label className="sr-only" htmlFor="signer-grant-member">Grant to member</label><select id="signer-grant-member" className="min-h-11 min-w-0 flex-1 rounded border cabms-border p-2" value={selected} onChange={e=>setSelected(e.target.value)}><option value="">Select eligible workspace member</option>{members.filter(m=>!granted.has(m.user_id)).map(m=><option key={m.user_id} value={m.user_id}>{m.display_name||m.email} ({m.role})</option>)}</select><button type="button" className="min-h-11 rounded bg-amber-500 px-4 font-bold text-slate-950 disabled:opacity-50" disabled={!selected||busy} onClick={()=>void mutate('POST',selected)}>{busy?'Saving…':'Grant'}</button></div>}
   {grants.length===0?<p className="text-(--cabms-text-secondary)">No signer grants for this revision.</p>:<ul className="space-y-2">{grants.map(g=><li key={g.user_id} className="flex min-w-0 flex-col gap-2 rounded border cabms-border p-3 sm:flex-row sm:items-center sm:justify-between"><span className="min-w-0 break-words">{g.display_name||g.email||g.user_id} <span className="text-(--cabms-text-secondary)">({g.role})</span></span>{canManage&&displayScope===scopeKey&&<button type="button" disabled={busy} className="self-start rounded border border-rose-500 px-3 py-2 text-rose-400 disabled:opacity-50 sm:self-auto" onClick={()=>setConfirm(g)}>Revoke</button>}</li>)}</ul>}
  </>}
  {canManage&&displayScope===scopeKey&&confirm&&<div role="dialog" aria-modal="true" aria-label="Confirm signer grant revocation" className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/80 p-4"><div className="cabms-card w-full max-w-md space-y-4 p-5"><h5 className="font-bold">Revoke signer grant?</h5><p>Revoking future signing access does not invalidate previously signed snapshots.</p><div className="flex flex-col-reverse justify-end gap-2 sm:flex-row"><button type="button" className="min-h-11 rounded border cabms-border px-4" disabled={busy} onClick={()=>setConfirm(null)}>Cancel</button><button type="button" className="min-h-11 rounded bg-rose-600 px-4 font-bold text-white" disabled={busy} onClick={()=>void mutate('DELETE',confirm.user_id)}>{busy?'Revoking…':'Confirm revoke'}</button></div></div></div>}
 </section>;
}
