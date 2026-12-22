import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { CustomersView } from '../src/views/CustomersView.tsx';
import { setApiBase, resetApiBase } from '../src/services/g01Client.ts';

const keys = ['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
const customer = { id:'CUST-42',workspace_id:'solarcell',myob_customer_id:'MYOB-42',name:'Linked Test Customer',contact_person:'Alex',email:'alex@example.invalid',phone:'0400000000',billing_address:'1 Test St',brand_affiliations:['solarcell'],sync_status:'SYNCED',is_recoverable_draft:false,notes:null,myob_sandbox_mode:true,sandbox_label:'MYOB_SHARED_SANDBOX_04',version:1,created_at:'2026-01-01T00:00:00Z' };

test('linked customer loads exact scoped record and retry recovers unavailable response', async () => {
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'}); const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)])); const oldFetch=globalThis.fetch; const calls:string[]=[]; let attempts=0;
 for(const k of keys) Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});
 setApiBase('http://localhost'); globalThis.fetch=async input=>{const url=String(input); calls.push(url); if(url.includes('/customers/CUST-42')) {attempts++; return attempts===1?Response.json({detail:'missing'},{status:404}):Response.json({customer});} return Response.json({customers:[]});};
 const actor={id:'actor-a',email:'a@example.invalid',display_name:'Actor'}; const session:Session={profile:{user:actor,memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'secret',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''}; const root=createRoot(dom.window.document.getElementById('root')!);
 try { await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(CustomersView,{recordTarget:{workspace_id:'solarcell',record_id:'CUST-42',actor_id:'actor-a',nonce:'n1'}})))));
  const wait=async(pred:()=>boolean)=>{for(let i=0;i<100&&!pred();i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});assert.ok(pred());};
  await wait(()=>!!dom.window.document.querySelector('[data-testid="linked-customer-target"] [role="alert"]'));
  assert.ok(calls.some(url=>url.endsWith('/api/v1/workspaces/solarcell/customers/CUST-42')));
  await act(async()=> (dom.window.document.querySelector('[data-testid="linked-customer-target"] button') as HTMLButtonElement).click());
  await wait(()=>!!dom.window.document.querySelector('[data-testid="linked-customer-record"]'));
  assert.equal(dom.window.document.querySelector('[data-testid="linked-customer-record"]')?.textContent?.includes('Linked Test Customer'),true);
 } finally {await act(async()=>root.unmount()); resetApiBase();globalThis.fetch=oldFetch;for(const k of keys){const d=saved.get(k);if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

test('linked customer rejects a stale actor target without issuing a fetch', async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));const oldFetch=globalThis.fetch;const fetched:string[]=[];
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});setApiBase('http://localhost');globalThis.fetch=async input=>{fetched.push(String(input));return Response.json({customers:[]});};
 const session:Session={profile:{user:{id:'actor-a',email:'a@example.invalid',display_name:'Actor'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'secret',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const root=createRoot(dom.window.document.getElementById('root')!);
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(CustomersView,{recordTarget:{workspace_id:'solarcell',record_id:'CUST-42',actor_id:'actor-b',nonce:'n2'}})))));assert.match(dom.window.document.querySelector('[data-testid="linked-customer-target"]')?.textContent??'',/unavailable or you do not have access/i);assert.equal(fetched.some(url=>url.endsWith('/customers/CUST-42')),false);}finally{await act(async()=>root.unmount());resetApiBase();globalThis.fetch=oldFetch;for(const k of keys){const d=saved.get(k);if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

test('cached linked customer is hidden immediately when workspace membership is revoked', async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));const oldFetch=globalThis.fetch;
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});setApiBase('http://localhost');globalThis.fetch=async()=>Response.json({customer});
 const memberships=[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}];const session=(items:typeof memberships):Session=>({profile:{user:{id:'actor-a',email:'a@example.invalid',display_name:'Actor'},memberships:items},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'secret',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''});const root=createRoot(dom.window.document.getElementById('root')!);
 const render=(value:Session)=>React.createElement(SessionContext.Provider,{value},React.createElement(CabmsProvider,null,React.createElement(CustomersView,{recordTarget:{workspace_id:'solarcell',record_id:'CUST-42',actor_id:'actor-a',nonce:'membership'}})));
 try{
  await act(async()=>root.render(render(session(memberships))));
  for(let i=0;i<100&&!dom.window.document.querySelector('[data-testid="linked-customer-record"]');i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});
  assert.match(dom.window.document.body.textContent??'',/Linked Test Customer/);
  await act(async()=>root.render(render(session([]))));
  assert.equal(dom.window.document.querySelector('[data-testid="linked-customer-record"]'),null,'cached customer is hidden during the render that observes revoked membership');
 }finally{await act(async()=>root.unmount());resetApiBase();globalThis.fetch=oldFetch;for(const k of keys){const d=saved.get(k);if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

test('delayed customer response is ignored after target change and unmount', async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));const oldFetch=globalThis.fetch;const pending=new Map<string,(response:Response)=>void>();
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});setApiBase('http://localhost');
 globalThis.fetch=async input=>{const url=String(input);if(url.includes('/customers/CUST-'))return await new Promise<Response>(resolve=>pending.set(url,resolve));return Response.json({customers:[]});};
 const session:Session={profile:{user:{id:'actor-a',email:'a@example.invalid',display_name:'Actor'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'secret',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const root=createRoot(dom.window.document.getElementById('root')!);
 const view=(id:string,nonce:string)=>React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(CustomersView,{recordTarget:{workspace_id:'solarcell',record_id:id,actor_id:'actor-a',nonce}})));
 const flush=async()=>act(async()=>{await new Promise(r=>setTimeout(r,0));});
 const record=(id:string,name:string)=>Response.json({customer:{...customer,id,name}});
 try{
  await act(async()=>root.render(view('CUST-OLD','old')));await flush();
  const oldUrl=[...pending.keys()].find(url=>url.endsWith('/customers/CUST-OLD'));assert.ok(oldUrl);
  await act(async()=>root.render(view('CUST-NEW','new')));await flush();
  const newUrl=[...pending.keys()].find(url=>url.endsWith('/customers/CUST-NEW'));assert.ok(newUrl);
  pending.get(newUrl)!(record('CUST-NEW','Current Customer'));await act(async()=>{await new Promise(r=>setTimeout(r,0));});
  pending.get(oldUrl)!(record('CUST-OLD','Stale Customer'));await act(async()=>{await new Promise(r=>setTimeout(r,0));});
  assert.match(dom.window.document.querySelector('[data-testid="linked-customer-record"]')?.textContent??'',/Current Customer/);assert.doesNotMatch(dom.window.document.body.textContent??'',/Stale Customer/);
  await act(async()=>root.render(view('CUST-UNMOUNT','unmount')));await flush();const unmountUrl=[...pending.keys()].find(url=>url.endsWith('/customers/CUST-UNMOUNT'));assert.ok(unmountUrl);
  await act(async()=>root.unmount());pending.get(unmountUrl)!(record('CUST-UNMOUNT','Unmounted Stale Customer'));await new Promise(r=>setTimeout(r,0));assert.doesNotMatch(dom.window.document.body.textContent??'',/Unmounted Stale Customer/);
 }finally{try{await act(async()=>root.unmount());}catch{}resetApiBase();globalThis.fetch=oldFetch;for(const k of keys){const d=saved.get(k);if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

test('in-flight linked customer response is hidden if membership is revoked before it completes', async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));const oldFetch=globalThis.fetch;let release!:(response:Response)=>void;
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});setApiBase('http://localhost');globalThis.fetch=async()=>await new Promise<Response>(resolve=>{release=resolve;});
 const session=(memberships:Session['profile'] extends infer P ? P extends {memberships:infer M}?M:never:never)=>({profile:{user:{id:'actor-a',email:'a@example.invalid',display_name:'Actor'},memberships},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'secret',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''} as Session);
 const target={workspace_id:'solarcell',record_id:'CUST-42',actor_id:'actor-a',nonce:'in-flight'};const view=(value:Session)=>React.createElement(SessionContext.Provider,{value},React.createElement(CabmsProvider,null,React.createElement(CustomersView,{recordTarget:target})));const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>root.render(view(session([{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]))));
  for(let i=0;i<100&&!release;i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});assert.ok(release);
  await act(async()=>root.render(view(session([]))));
  release(Response.json({customer}));await act(async()=>{await new Promise(r=>setTimeout(r,0));});
  assert.equal(dom.window.document.querySelector('[data-testid="linked-customer-record"]'),null);
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Linked Test Customer/);
 }finally{await act(async()=>root.unmount());resetApiBase();globalThis.fetch=oldFetch;for(const k of keys){const d=saved.get(k);if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});
