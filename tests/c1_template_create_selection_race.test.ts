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

for (const mode of ['auto-select', 'preserve-edit'] as const) test(`created template detail resolution: ${mode}`,async t=>{
 const db=createLocalD1Database() as LocalD1Database;t.after(()=>db.getSqliteHandle().close());await runLocalMigrations(db,{disposableTest:true});await installG01TestAuthFixtures(db);
 const fixture=await createFirebaseFixture(),worker=createWorker(createAuthenticationService(fixture.transport)),token=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email),env={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};
 const base='http://localhost/api/v1/workspaces/solarcell/templates';const ids:string[]=[];
 for(const [name,content] of [['Race template A','Original A']]){const res=await worker.fetch(new Request(base,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({name,templateType:'EMAIL_COVER',content})}),env);assert.equal(res.status,201);ids.push((await res.json() as {id:string}).id)}
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost:3000'}),keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','File','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];const old=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const el=dom.window.document.getElementById('root')!,root=createRoot(el);setApiBase('http://localhost');let createdId='',held=false;let release!:()=>void;const pending=new Promise<void>(r=>release=r);
 setApiFetchHandler(async req=>{const res=await worker.fetch(req,env);const p=new URL(req.url).pathname;if(req.method==='POST'&&p.endsWith('/templates')&&res.ok){createdId=(await res.clone().json() as {id:string}).id}if(createdId&&req.method==='GET'&&p.endsWith('/'+createdId)){held=true;await pending}return res});
 const session:Session={profile:{user:{id:G01_TEST_AUTH.ownerAdmin.userId,email:G01_TEST_AUTH.ownerAdmin.email,display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>token,login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<120&&!f();i++)await act(async()=>{await new Promise(r=>setTimeout(r,15))});assert.ok(f(),label)};const props=(e:Element)=>{const k=Object.keys(e).find(x=>x.startsWith('__reactProps$'));return (e as any)[k!]};const card=(text:string)=>Array.from(el.querySelectorAll('div.cursor-pointer')).find(e=>e.textContent?.includes(text)) as HTMLElement;const area=()=>el.querySelector('textarea') as HTMLTextAreaElement;
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(TemplatesSettingsView))))});
  await wait(()=>!!card('Race template A'),'existing template loaded');await act(async()=>{card('Race template A').click()});await wait(()=>area()?.value==='Original A','A loaded');
  const button=(label:string)=>Array.from(el.querySelectorAll('button')).find(x=>x.textContent?.trim()===label) as HTMLButtonElement;await act(async()=>{button('Add Template').click()});
  const name=el.querySelector('input[placeholder="e.g. Master CCTV Maintenance SLA"]')!,content=el.querySelector('textarea[placeholder="Standard regulatory terms and conditions text..."]')!;
  await act(async()=>{props(name).onChange({target:{value:'Newly created B'}});props(content).onChange({target:{value:'New B content'}})});await act(async()=>{props(name.closest('form')!).onSubmit({preventDefault(){}})});await wait(()=>held,'created detail held');
  if(mode==='preserve-edit') await act(async()=>{props(area()).onChange({target:{value:'Unsaved A edit'}})});
  await act(async()=>{release();await new Promise(r=>setTimeout(r,100))});await wait(()=>!!card('Newly created B'),'created template visible');
  if(mode==='auto-select') assert.equal(area().value,'New B content','new template should remain selected when no other edits occur');
  else assert.equal(area().value,'Unsaved A edit','delayed detail load must not discard edits made to selected template A');

 }finally{release();await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();dom.window.close();for(const [k,d]of old){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k]}}
});
