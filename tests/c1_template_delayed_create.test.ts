import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { TemplatesSettingsView } from '../src/views/TemplatesSettingsView.tsx';
import { setApiBase, resetApiBase, setApiFetchHandler, resetApiFetchHandler } from '../src/services/g01Client.ts';

for (const mode of ['workspace', 'roundtrip', 'principal', 'refresh'] as const) test(`mounted create respects identity changes: ${mode}`, async () => {
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost:3000'});
 const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
 const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const rootEl=dom.window.document.getElementById('root')!,root=createRoot(rootEl);let current!:ReturnType<typeof useCabms>;
 const Capture=()=>{current=useCabms();return null};
 let release!:()=>void;const pending=new Promise<void>(r=>release=r);let requested=false;
 setApiBase('http://localhost');setApiFetchHandler(async req=>{const p=new URL(req.url).pathname;
  if(req.method==='POST'&&p.endsWith('/solarcell/templates')){requested=true;await pending;return Response.json({id:'tpl-delayed-identity',revisionId:'rev-delayed-identity',updated_at:'2026-01-01T00:00:00.000Z'},{status:201})}
  if(p.endsWith('/templates/tpl-delayed-identity'))return Response.json({id:'tpl-delayed-identity',workspace_id:'solarcell',name:'Delayed create specimen',template_type:'QUOTE_TERMS',status:'DRAFT',current_revision_id:'rev-delayed-identity',revisions:[{id:'rev-delayed-identity',version:'v1.0',status:'DRAFT',content:'Synthetic initial terms'}]});
  return Response.json([]);
 });
 const profile={user:{id:'principal-a',email:'a@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin' as const},{workspace_id:'smart_home',name:'Smart Home',role:'super_admin' as const}]};
 const session:Session={profile,workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'synthetic-token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const render=(s:Session)=>root.render(React.createElement(SessionContext.Provider,{value:s},React.createElement(CabmsProvider,null,React.createElement(React.Fragment,null,React.createElement(Capture),React.createElement(TemplatesSettingsView)))));
 const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<100&&!f();i++)await act(async()=>{await new Promise(r=>setTimeout(r,15))});assert.ok(f(),label)};
 const props=(el:Element)=>{const k=Object.keys(el).find(x=>x.startsWith('__reactProps$'));return (el as any)[k!]};
 const button=(name:string)=>Array.from(rootEl.querySelectorAll('button')).find(b=>b.textContent?.trim()===name);
 try{
  await act(async()=>{render(session)}); await wait(()=>!!button('Add Template'),'add available');
  await act(async()=>{button('Add Template')!.click()});
  const input=rootEl.querySelector('input[placeholder="e.g. Master CCTV Maintenance SLA"]')!,text=rootEl.querySelector('textarea[placeholder="Standard regulatory terms and conditions text..."]')!;
  assert.ok(input&&text);await act(async()=>{props(input).onChange({target:{value:'Delayed create specimen'}});props(text).onChange({target:{value:'Synthetic initial terms'}})});
  const form=input.closest('form')!;await act(async()=>{props(form).onSubmit({preventDefault(){}})});await wait(()=>requested,'request in flight');
  if(mode==='workspace'||mode==='roundtrip'){await act(async()=>{render({...session,workspaceId:'smart_home'})});if(mode==='roundtrip')await act(async()=>{render(session)})}
  if(mode==='principal')await act(async()=>{render({...session,profile:{...profile,user:{...profile.user,id:'principal-b'}}})});
  if(mode==='refresh')await act(async()=>{render({...session,profile:{...profile,user:{...profile.user}},token:async()=> 'refreshed-token'})});
  await act(async()=>{release();await new Promise(r=>setTimeout(r,80))});
  const applied=current.templates.some(x=>x.id==='tpl-delayed-identity');
  if(mode==='refresh'){assert.equal(applied,true,'same-principal profile refresh must not discard successful create');await wait(()=>!rootEl.textContent?.includes('Add Document Template'),'successful view create closes dialog')}
  else {assert.equal(applied,false,'obsolete create must not update current provider');assert.ok(!rootEl.textContent?.includes('Delayed create specimen'),'obsolete create must not appear in current editor')}
 }finally{release();await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();dom.window.close();for(const [k,d]of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k]}}
});
