import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createLocalD1Database,type LocalD1Database} from '../backend/db/d1.ts';
import {runLocalMigrations} from '../backend/db/migrate.ts';
import {createWorker} from '../backend/index.ts';
import {createAuthenticationService} from '../backend/workers/auth.ts';
import {createFirebaseFixture} from './support/firebaseTokens.ts';
import {G01_TEST_AUTH,installG01TestAuthFixtures} from './support/g01SyntheticFixtures.ts';
import {CabmsProvider} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {setApiBase,resetApiBase,setApiFetchHandler,resetApiFetchHandler} from '../src/services/g01Client.ts';
import {TemplatesSettingsView} from '../src/views/TemplatesSettingsView.tsx';

test('metadata-only draft edit must retain its initial revision token',async t=>{
 const db=createLocalD1Database() as LocalD1Database;t.after(()=>db.getSqliteHandle().close());await runLocalMigrations(db,{disposableTest:true});await installG01TestAuthFixtures(db);
 const fixture=await createFirebaseFixture(),worker=createWorker(createAuthenticationService(fixture.transport)),token=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email),env={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};
 const base='http://localhost/api/v1/workspaces/solarcell/templates';const ids:string[]=[];let initialVersion='', revisionId='';
 for(const [name,content] of [['Race template A','Original A'],['Race template B','Original B']]){const res=await worker.fetch(new Request(base,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({name,templateType:'EMAIL_COVER',content})}),env);assert.equal(res.status,201);const data=await res.json() as {id:string;revisionId:string;updated_at:string};ids.push(data.id);if(name==='Race template A'){initialVersion=data.updated_at;revisionId=data.revisionId}}
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost:3000'}),keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','File','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];const old=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const el=dom.window.document.getElementById('root')!,root=createRoot(el);setApiBase('http://localhost');let arm=false,held=false;let editorPatch:any=null;let editorStatus=0;let release!:()=>void;const pending=new Promise<void>(r=>release=r);
 setApiFetchHandler(async req=>{if(arm&&req.method==='GET'&&new URL(req.url).pathname.endsWith('/'+ids[0])){arm=false;held=true;await pending}if(req.method==='PATCH'&&new URL(req.url).pathname.endsWith('/'+ids[0]))editorPatch=await req.clone().json();const res=await worker.fetch(req,env);if(editorPatch&&req.method==='PATCH')editorStatus=res.status;return res});
 const session:Session={profile:{user:{id:G01_TEST_AUTH.ownerAdmin.userId,email:G01_TEST_AUTH.ownerAdmin.email,display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>token,login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<120&&!f();i++)await act(async()=>{await new Promise(r=>setTimeout(r,15))});assert.ok(f(),label)};const props=(e:Element)=>{const k=Object.keys(e).find(x=>x.startsWith('__reactProps$'));return (e as any)[k!]};const card=(text:string)=>Array.from(el.querySelectorAll('div.cursor-pointer')).find(e=>e.textContent?.includes(text)) as HTMLElement;const area=()=>el.querySelector('textarea') as HTMLTextAreaElement;
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(TemplatesSettingsView))))});
  await wait(()=>!!card('Race template A')&&!!card('Race template B'),'templates loaded');await act(async()=>{card('Race template A').click()});await wait(()=>area()?.value==='Original A','A loaded');
  await act(async()=>{card('Race template B').click()});await wait(()=>area()?.value==='Original B','B loaded');arm=true;await act(async()=>{card('Race template A').click()});await wait(()=>held,'A detail fetch held before backend read');
  const layout=el.querySelector('select[aria-label="Template paper layout"]')!;assert.ok(layout);await act(async()=>{props(layout).onChange({target:{value:'LETTER'}})});
  const remote=await worker.fetch(new Request(`${base}/${ids[0]}`,{method:'PATCH',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({revision_id:revisionId,expected_updated_at:initialVersion,content:'Remote version two'})}),env);assert.equal(remote.status,200,'competing edit committed');const remoteData=await remote.json() as {updated_at:string};assert.notEqual(remoteData.updated_at,initialVersion);
  await act(async()=>{release();await new Promise(r=>setTimeout(r,80))});assert.equal((el.querySelector('select[aria-label="Template paper layout"]') as HTMLSelectElement).value,'LETTER','local metadata stays visible');
  const button=Array.from(el.querySelectorAll('button')).find(x=>x.textContent?.includes('Save Draft Revision')) as HTMLButtonElement;assert.ok(button);await act(async()=>{button.click()});await wait(()=>editorStatus!==0,'editor patch completed');
  const detail=await (await worker.fetch(new Request(`${base}/${ids[0]}`,{headers:{Authorization:`Bearer ${token}`}}),env)).json() as {revisions:Array<{content:string}>};
  console.log(JSON.stringify({editor_status:editorStatus,submitted_old_version:editorPatch.expected_updated_at===initialVersion,server_contents:detail.revisions.map(r=>r.content)}));
  assert.equal(editorPatch.expected_updated_at,initialVersion,'must retain the version on which the edit was based');assert.equal(editorStatus,412,'server must reject stale edit');assert.ok(detail.revisions.some(r=>r.content==='Remote version two'),'other editor content must remain');assert.equal((el.querySelector('select[aria-label="Template paper layout"]') as HTMLSelectElement).value,'LETTER','metadata remains available after conflict');

 }finally{release();await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();dom.window.close();for(const [k,d]of old){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k]}}
});
