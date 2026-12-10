import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { setApiFetchHandler, resetApiFetchHandler, setApiBase, resetApiBase } from '../src/services/g01Client.ts';
import { TemplatesSettingsView } from '../src/views/TemplatesSettingsView.tsx';

for (const mode of ['switch', 'roundtrip', 'foreign-response'] as const) test(`template refresh rejects stale or foreign response: ${mode}`, async t => {
 const db=createLocalD1Database() as LocalD1Database; t.after(()=>db.getSqliteHandle().close()); await runLocalMigrations(db,{disposableTest:true}); await installG01TestAuthFixtures(db);
 const fixture=await createFirebaseFixture(),worker=createWorker(createAuthenticationService(fixture.transport)); const env={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'}; const token=await fixture.token(G01_TEST_AUTH.superAdmin.uid,G01_TEST_AUTH.superAdmin.email);
 const created=await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/templates',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({name:'A workspace delayed review specimen',templateType:'EMAIL_COVER',content:'Workspace A exclusive test content'})}),env); assert.equal(created.status,201); const {id}=await created.json() as {id:string};
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost:3000'}); const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','File','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT']; const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)])); for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const rootEl=dom.window.document.getElementById('root')!; const root=createRoot(rootEl); let release!:()=>void; const pending=new Promise<void>(r=>release=r); let reviewDone=false,held=false;
 setApiBase('http://localhost'); setApiFetchHandler(async req=>{const p=new URL(req.url).pathname; if(req.method==='POST' && p.includes(`/templates/${id}/revisions/`) && p.endsWith('/review')) {const r=await worker.fetch(req,env); console.log('REVIEW_HTTP',r.status); reviewDone=r.ok; return r;} if(reviewDone && !held && req.method==='GET' && p.endsWith(`/solarcell/templates/${id}`)){const staleResponse=await worker.fetch(req,env); held=true; console.log('HELD_A_DETAIL'); await pending; if(mode==='foreign-response') return Response.json({...await staleResponse.json() as object,workspace_id:'smart_home',name:'Foreign workspace injected'}); return staleResponse;} return worker.fetch(req,env)});
 const profile={user:{id:G01_TEST_AUTH.superAdmin.userId,email:G01_TEST_AUTH.superAdmin.email,display_name:'Super Admin'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'},{workspace_id:'smart_home',name:'Smart Home',role:'super_admin'}]};
 const session:Session={profile,workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>token,login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const render=(value:Session)=>root.render(React.createElement(SessionContext.Provider,{value},React.createElement(CabmsProvider,null,React.createElement(TemplatesSettingsView))));
 const waitFor=async(fn:()=>boolean,label:string)=>{for(let i=0;i<100&&!fn();i++)await act(async()=>{await new Promise(r=>setTimeout(r,25))});assert.ok(fn(),label)};
 try{
  await act(async()=>{render(session)}); await waitFor(()=>!!rootEl.textContent?.includes('A workspace delayed review specimen'),'A loaded');
  const card=Array.from(rootEl.querySelectorAll('div.cursor-pointer')).find(e=>e.textContent?.includes('A workspace delayed review specimen')) as HTMLElement; assert.ok(card); await act(async()=>{card.click()});
  const button=()=>Array.from(rootEl.querySelectorAll('button')).find(e=>e.textContent?.trim()==='Submit for Review'); await waitFor(()=>!!button()&&!button()!.disabled,'submit ready');
  await act(async()=>{button()!.click();await new Promise(r=>setTimeout(r,50))}); await waitFor(()=>held,'A detail held');
  if (mode !== 'foreign-response') {
  await act(async()=>{render({...session,workspaceId:'smart_home'})}); await waitFor(()=>!!rootEl.textContent?.includes('Smart Home Automation SLA & Warranty'),'B loaded');
  assert.ok(!rootEl.textContent?.includes('A workspace delayed review specimen'),'A absent before release'); console.log('B_READY_A_ABSENT');
  if (mode === 'roundtrip') {
   await db.prepare('UPDATE document_templates SET name=? WHERE id=?').bind('A workspace current version',id).run();
   await act(async()=>{render(session)});
   await waitFor(()=>!!rootEl.textContent?.includes('A workspace current version'),'returned A list has current server data');
   console.log('RETURNED_A_CURRENT_DATA');
  }
  }
  await act(async()=>{release();await new Promise(r=>setTimeout(r,100))});
  console.log('A_VISIBLE_AFTER_RELEASE',!!rootEl.textContent?.includes('A workspace delayed review specimen'));
  if (mode === 'foreign-response') assert.ok(!rootEl.textContent?.includes('Foreign workspace injected'),'foreign workspace response must not hydrate the current workspace');
  else assert.ok(!rootEl.textContent?.includes('A workspace delayed review specimen'),mode === 'roundtrip' ? 'stale A detail must not overwrite current A data after A-to-B-to-A' : 'A workspace template must not appear in B workspace');
 }finally{release();await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();dom.window.close();for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k]}}
});
