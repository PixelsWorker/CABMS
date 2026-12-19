import React, { useEffect, useRef, useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { apiDocumentTypes } from '../services/g01Client.ts';
type Item={id:string;code:string;title:string;status:'DRAFT'|'REVIEW'|'PUBLISHED'};
export function DocumentTypeCatalog() {
 const session=useG01Session(), workspace=session?.workspaceId;
 const activeRole=session?.profile?.memberships?.find(m=>m.workspace_id===workspace)?.role;
 const canPublish=activeRole==='owner_admin'||activeRole==='super_admin';
 const [items,setItems]=useState<Item[]>([]),[title,setTitle]=useState(''),[code,setCode]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
 const scope = JSON.stringify([workspace ?? null, session?.profile?.user.id ?? null]);
 const scopeRef = useRef({ key: scope, revision: 0 });
 if (scopeRef.current.key !== scope) scopeRef.current = { key: scope, revision: scopeRef.current.revision + 1 };
 const captureScope = () => { const revision = scopeRef.current.revision; return () => scopeRef.current.revision === revision; };
 async function request<T>(path='',method='GET',body?:unknown){if(!workspace || !session?.profile)throw new Error('Verified workspace required');const current=captureScope();const token=await session.token();if(!current())throw new Error('Workspace changed; reload document types before continuing.');const result=await apiDocumentTypes<T>(workspace,token,path,method,body);if(!current())throw new Error('Workspace changed; reload document types before continuing.');if(!result.ok || !result.data)throw new Error(result.problem?.detail || 'Document type request failed');return result.data;}
 async function refresh(){const next=await request<Item[]>();const current=captureScope();if(current())setItems(next);}
 async function run(fn:()=>Promise<void>){const current=captureScope();setMessage('');setBusy(true);try{await fn();}catch(e){if(current())setMessage(e instanceof Error?e.message:'Request failed');}finally{if(current())setBusy(false);}}
 useEffect(()=>{setItems([]);setMessage('');setBusy(false);if(workspace && session?.profile)void run(refresh);return()=>{scopeRef.current.revision++;};},[scope]);
 if(!workspace || !session?.profile)return null;
 return <div className="space-y-2 border-t border-slate-700 pt-3"><h3 className="font-semibold">Document Types</h3><p className="text-xs">Create a draft type, submit it for review, and publish it before selecting it for a template.</p>
 <div className="flex flex-wrap gap-2"><input className="cabms-card-subtle p-2" aria-label="Document type name" placeholder="Type name" value={title} onChange={e=>setTitle(e.target.value)}/><input className="cabms-card-subtle p-2" aria-label="Document type code" placeholder="TYPE-001" value={code} onChange={e=>setCode(e.target.value)}/><button className="border rounded px-2" disabled={busy} onClick={()=>void run(async()=>{await request('','POST',{title,code});await refresh();setTitle('');setCode('');setMessage('Document type draft saved.');})}>Add Type</button></div>
 {message && <p role="status">{message}</p>}{items.map(item=><div key={item.id} className="flex flex-wrap gap-2 items-center"><span>{item.title} ({item.code}) — {item.status}</span>{item.status==='DRAFT' && <button className="border rounded px-2" disabled={busy} onClick={()=>void run(async()=>{await request(`/${encodeURIComponent(item.id)}/review`,'POST');await refresh();setMessage('Submitted for review.');})}>Submit Review</button>}{item.status==='REVIEW' && canPublish && <button className="border rounded px-2" disabled={busy} onClick={()=>void run(async()=>{await request(`/${encodeURIComponent(item.id)}/publish`,'POST');await refresh();window.dispatchEvent(new CustomEvent('cabms:document-types-updated',{detail:{workspaceId:workspace}}));setMessage('Document type published.');})}>Publish</button>}</div>)}
 </div>;
}
