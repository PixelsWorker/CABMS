import { test } from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {SignerGrantAdministration} from '../src/components/SignerGrantAdministration.tsx';
import {resetApiFetchHandler,setApiFetchHandler} from '../src/services/g01Client.ts';

test('signer grants admin renders eligible choices, grants idempotently and confirms revoke responsively',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});Object.defineProperty(globalThis,'navigator',{configurable:true,value:dom.window.navigator});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const grants:any[]=[];let staleId='';
 setApiFetchHandler(async request=>{
  const url=new URL(request.url);
  if(url.searchParams.get('view')==='eligible')return Response.json([{user_id:'member-1',email:'member@example.invalid',display_name:'Active Member',disabled:0,role:'office_staff'},{user_id:'disabled',email:'disabled@example.invalid',display_name:'Disabled',disabled:1,role:'office_staff'}]);
  if(request.method==='GET')return Response.json(grants);
  if(request.method==='POST'){const body=await request.json() as any;staleId=body.user_id;if(!grants.some(g=>g.user_id===body.user_id))grants.push({user_id:body.user_id,email:'member@example.invalid',display_name:'Active Member',role:'office_staff'});return Response.json({granted:true},{status:201});}
  if(request.method==='DELETE'){const id=decodeURIComponent(url.pathname.split('/').pop()||'');const i=grants.findIndex(g=>g.user_id===id);if(i>=0)grants.splice(i,1);return Response.json({revoked:true});}
  return Response.json({}, {status:404});
 });
 const session:Session={profile:{user:{id:'admin',email:'admin@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'super_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'synthetic',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
 const container=dom.window.document.getElementById('root')!,root=createRoot(container);
 try{
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(SignerGrantAdministration,{workspaceId:'solarcell',formId:'form-1',revisionId:'revision-1'}))));
  assert.match(container.textContent||'',/No signer grants/);
  const select=container.querySelector('select') as HTMLSelectElement;assert.ok(select);assert.equal(select.options.length,2,'disabled and inactive members are excluded');
  const grant=Array.from(container.querySelectorAll('button')).find(b=>b.textContent==='Grant')!;
  await act(async()=>{select.value='member-1';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>grant.click());
  assert.equal(staleId,'member-1');assert.match(container.textContent||'',/Active Member/);
  const revoke=Array.from(container.querySelectorAll('button')).find(b=>b.textContent==='Revoke')!;
  await act(async()=>revoke.click());assert.ok(container.querySelector('[aria-label="Confirm signer grant revocation"]'));
  assert.match(container.textContent||'',/does not invalidate previously signed snapshots/);
  const confirm=Array.from(container.querySelectorAll('button')).find(b=>b.textContent==='Confirm revoke')!;
  await act(async()=>confirm.click());assert.match(container.textContent||'',/No signer grants/);
  assert.match(container.querySelector('[aria-label="Manage Signer Grants"]')?.innerHTML||'',/flex-col sm:flex-row/,'controls stack at narrow widths');
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [k,v] of Object.entries(previous))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('owner is read-only and late requests from a prior revision cannot replace current data',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});Object.defineProperty(globalThis,'navigator',{configurable:true,value:dom.window.navigator});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 let releaseOld!:()=>void;const oldResponse=new Promise<void>(resolve=>{releaseOld=resolve;});
 setApiFetchHandler(async request=>{
  const url=new URL(request.url);const old=url.pathname.includes('revision-old');
  if(old)await oldResponse;
  if(url.searchParams.get('view')==='eligible')return Response.json([]);
  return Response.json([{user_id:old?'old-user':'new-user',email:null,display_name:old?'Old revision grant':'Current revision grant',role:'office_staff'}]);
 });
 const profile=(role:'owner_admin'|'super_admin',id='actor')=>({profile:{user:{id,email:'actor@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell' as const,role,name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'synthetic',workspaceId:'solarcell' as const,selectWorkspace:()=>{},invalidate:()=>{}} as Session);
 const container=dom.window.document.getElementById('root')!,root=createRoot(container);
 try{
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:profile('owner_admin')},React.createElement(SignerGrantAdministration,{workspaceId:'solarcell',formId:'form-1',revisionId:'revision-current'}))));
  assert.match(container.textContent||'',/Current revision grant/);assert.equal(container.querySelector('select'),null);assert.equal(Array.from(container.querySelectorAll('button')).some(b=>b.textContent==='Revoke'),false);
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:profile('super_admin')},React.createElement(SignerGrantAdministration,{workspaceId:'solarcell',formId:'form-1',revisionId:'revision-current'}))));
  const revoke=Array.from(container.querySelectorAll('button')).find(b=>b.textContent==='Revoke');assert.ok(revoke);
  await act(async()=>revoke.click());assert.ok(container.querySelector('[aria-label="Confirm signer grant revocation"]'));
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:profile('super_admin')},React.createElement(SignerGrantAdministration,{workspaceId:'solarcell',formId:'form-1',revisionId:'revision-old'}))));
  assert.equal(container.querySelector('[aria-label="Confirm signer grant revocation"]'),null,'confirmation from prior revision is hidden immediately');
  assert.equal(Array.from(container.querySelectorAll('button')).some(b=>b.textContent==='Revoke'||b.textContent==='Confirm revoke'),false,'no stale revoke action is available in the new scope');
  assert.doesNotMatch(container.textContent||'',/Current revision grant/,'previous scope grants are hidden immediately on rerender');
  await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:profile('super_admin')},React.createElement(SignerGrantAdministration,{workspaceId:'solarcell',formId:'form-1',revisionId:'revision-new'}))));
  await act(async()=>{});assert.match(container.textContent||'',/Current revision grant/);
  await act(async()=>{releaseOld();await oldResponse;});
  assert.match(container.textContent||'',/Current revision grant/);assert.doesNotMatch(container.textContent||'',/Old revision grant/);
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [k,v] of Object.entries(previous))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('deferred mutation tokens are discarded when actor, workspace, or revision scope changes',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});Object.defineProperty(globalThis,'navigator',{configurable:true,value:dom.window.navigator});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 let holdToken=false,releaseToken!:()=>void;let tokenWait:Promise<string>|null=null;const mutations:string[]=[];
 setApiFetchHandler(async request=>{const url=new URL(request.url);if(request.method==='POST'||request.method==='DELETE')mutations.push(`${request.method}:${url.pathname}`);if(url.searchParams.get('view')==='eligible')return Response.json([{user_id:'target',email:'target@example.invalid',display_name:'Target',disabled:0,role:'office_staff',membership_status:'active'}]);return Response.json([{user_id:'existing',email:null,display_name:'Existing grant',role:'office_staff'}]);});
 const profile=(id='actor',workspace='solarcell'):Session=>({profile:{user:{id,email:'actor@example.invalid',display_name:null},memberships:[{workspace_id:workspace,role:'super_admin',name:workspace}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>holdToken?(tokenWait??=new Promise<string>(resolve=>{releaseToken=()=>resolve('synthetic');})): 'synthetic',workspaceId:workspace,selectWorkspace:()=>{},invalidate:()=>{}} as Session);
 const container=dom.window.document.getElementById('root')!,root=createRoot(container);
 try{
  for(const change of ['actor','workspace','revision'] as const){
   const props={workspaceId:'solarcell',formId:'form-1',revisionId:'revision-current'};
   await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:profile()},React.createElement(SignerGrantAdministration,props))));
   await act(async()=>{});const select=container.querySelector('select')!;await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype,'value')?.set?.call(select,'target');select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
   holdToken=true;tokenWait=null;
   await act(async()=>{(container.querySelector('button') as HTMLButtonElement).click();});
   const nextProfile=change==='actor'?profile('other'):change==='workspace'?profile('actor','other-workspace'):profile();
   const nextProps=change==='revision'?{...props,revisionId:'revision-next'}:props;
   await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:nextProfile},React.createElement(SignerGrantAdministration,nextProps))));
   await act(async()=>{releaseToken();await tokenWait;});
   assert.equal(mutations.length,0,`no mutation request may dispatch after ${change} scope changes`);
   holdToken=false;tokenWait=null;
  }
 }finally{holdToken=false;await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [k,v] of Object.entries(previous))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});
