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
 const session:Session={profile:{user:{id:'admin',email:'admin@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'synthetic',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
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
