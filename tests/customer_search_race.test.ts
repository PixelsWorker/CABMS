import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {CabmsProvider} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {CustomersView} from '../src/views/CustomersView.tsx';
import {setApiBase,resetApiBase} from '../src/services/g01Client.ts';

test('customer directory ignores an earlier search that resolves after a newer search',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost:3000'});const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];const old=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const rootEl=dom.window.document.getElementById('root')!,root=createRoot(rootEl),oldFetch=globalThis.fetch;let release!:()=>void;const delayed=new Promise<void>(ok=>release=ok);let oldRequested=false;
 const customer=(name:string)=>({id:`C-${name}`,workspace_id:'solarcell',myob_customer_id:'synthetic',name,contact_person:'Person',email:`${name}@example.invalid`,phone:'0400000000',billing_address:'Fixture',brand_affiliations:['solarcell'],sync_status:'SYNCED',is_recoverable_draft:false,notes:null,created_at:'2026-01-01'});
 setApiBase('http://localhost');globalThis.fetch=(async(input:RequestInfo|URL)=>{const url=new URL(typeof input==='string'?input:input instanceof URL?input.toString():input.url,'http://localhost');if(url.pathname.endsWith('/customers')){const q=url.searchParams.get('q');if(q==='old'){oldRequested=true;await delayed;return Response.json({customers:[customer('Old result')]})}if(q==='failed')return Response.json({detail:'Search failed'}, {status:503});return Response.json({customers:q==='new'?[customer('New result')]:[]})}return Response.json([])}) as typeof fetch;
 const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const wait=async(fn:()=>boolean,label:string)=>{for(let i=0;i<100&&!fn();i++)await act(async()=>{await new Promise(r=>setTimeout(r,10))});assert.ok(fn(),label)};const props=(el:Element)=>{const k=Object.keys(el).find(x=>x.startsWith('__reactProps$'));return (el as any)[k!]};
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(CustomersView)))));const search=rootEl.querySelector('input[placeholder^="Search by name"]')!;assert.ok(search);await act(async()=>props(search).onChange({target:{value:'old'}}));await wait(()=>oldRequested,'old search requested');await act(async()=>props(search).onChange({target:{value:'new'}}));await wait(()=>!!rootEl.textContent?.includes('New result'),'new results loaded');await act(async()=>{release();await new Promise(r=>setTimeout(r,30))});assert.ok(rootEl.textContent?.includes('New result'));assert.ok(!rootEl.textContent?.includes('Old result'));await act(async()=>props(search).onChange({target:{value:'failed'}}));await wait(()=>!!rootEl.textContent?.includes('Search failed'),'failure shown');assert.ok(!rootEl.textContent?.includes('New result'),'previous result must not remain after failed search');}
 finally{release();await act(async()=>root.unmount());globalThis.fetch=oldFetch;resetApiBase();dom.window.close();for(const[k,d]of old){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k]}}
});
