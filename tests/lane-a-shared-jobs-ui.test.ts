import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {SharedJobsDiscovery,sharedDiscoveryScopeCurrent} from '../src/views/ComplianceWork.tsx';

function deferred<T>(){let resolve!:(value:T)=>void,reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function harness(listSharedJobs:(business:string,page:number,size:number,current:()=>boolean)=>Promise<any>,isCurrentActor=()=>true){
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
 Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let actorId='actor',business='partner',activeWorkspace='partner',memberships=[{workspace_id:'partner',role:'viewer',name:'Partner'}];
 const api={listSharedJobs} as any;
 const render=()=>root.render(React.createElement(SharedJobsDiscovery,{api,actorId,business,activeWorkspace,memberships,isCurrentActor}));
 return {dom,root,render,setScope:(next:{actorId?:string;business?:string;activeWorkspace?:string;memberships?:typeof memberships})=>{if(next.actorId)actorId=next.actorId;if(next.business)business=next.business;if(next.activeWorkspace)activeWorkspace=next.activeWorkspace;if(next.memberships)memberships=next.memberships;},close:()=>act(async()=>root.unmount())};
}
const response=(rows:any[],total_pages=1)=>({participations:rows,page:1,page_size:20,total_count:rows.length,total_pages});
const row=(job_id:string,primary_workspace_id='owner')=>({job_id,primary_workspace_id,status:'OPEN',job_version:1,title:'Sensitive customer title',customer_name:'Private customer'});

test('context switch hides pending previous-scope response and deduplicates opaque references',async()=>{
 const requests:Array<{business:string;pending:ReturnType<typeof deferred<any>>}>=[];
 const h=harness((business)=>{const pending=deferred<any>();requests.push({business,pending});return pending.promise;});
 try{
  await act(async()=>h.render());assert.match(h.dom.window.document.body.textContent??'',/Loading shared work orders/);
  await act(async()=>{h.setScope({business:'other',activeWorkspace:'other',memberships:[{workspace_id:'other',role:'staff',name:'Other'}]});h.render();});
  assert.doesNotMatch(h.dom.window.document.body.textContent??'',/partner-job/);assert.match(h.dom.window.document.body.textContent??'',/Loading shared work orders/);
  await act(async()=>requests[1].pending.resolve(response([row('other-job'),row('other-job')])));
  await act(async()=>requests[0].pending.resolve(response([row('late-partner-job')])));
  assert.match(h.dom.window.document.body.textContent??'',/other-job/);assert.doesNotMatch(h.dom.window.document.body.textContent??'',/late-partner-job|partner-job|Sensitive customer title|Private customer/);
  assert.equal((h.dom.window.document.body.textContent??'').split('other-job').length-1,1,'duplicate primary/job references appear once');
 }finally{await h.close();}
});

test('logout before response resolves prevents late result adoption',async()=>{
 let signedIn=true;const pending=deferred<any>();const h=harness(()=>pending.promise,()=>signedIn);
 try{
  await act(async()=>h.render());signedIn=false;await act(async()=>h.render());
  await act(async()=>pending.resolve(response([row('late-private-reference')])));
  assert.doesNotMatch(h.dom.window.document.body.textContent??'',/late-private-reference/);
 }finally{await h.close();}
});

test('active-workspace-only change hides old scope and the parent gate rejects it',async()=>{
 const requests:Array<{pending:ReturnType<typeof deferred<any>>}>=[];
 const h=harness(()=>{const pending=deferred<any>();requests.push({pending});return pending.promise;});
 try{
  await act(async()=>h.render());await act(async()=>{h.setScope({activeWorkspace:'other'});h.render();});
  assert.match(h.dom.window.document.body.textContent??'',/Loading shared work orders/);
  await act(async()=>requests[0].pending.resolve(response([row('old-active-workspace')])));
  assert.doesNotMatch(h.dom.window.document.body.textContent??'',/old-active-workspace/);
  await act(async()=>requests[1].pending.resolve(response([row('new-active-workspace')])));
  assert.match(h.dom.window.document.body.textContent??'',/new-active-workspace/);
  assert.equal(sharedDiscoveryScopeCurrent('partner','other','partner'),false);
  assert.equal(sharedDiscoveryScopeCurrent('partner','other','other'),true);
 }finally{await h.close();}
});

test('denial is an alert and server pagination is navigable',async()=>{
 const calls:number[]=[];let deny=true;
 const h=harness((_business,page)=>{calls.push(page);if(deny)return Promise.reject(new Error('You do not have access to this action.'));return Promise.resolve(response([row('page-'+page)],2));});
 try{
  await act(async()=>h.render());assert.match(h.dom.window.document.querySelector('[role="alert"]')?.textContent??'',/do not have access/);
  deny=false;const retry=Array.from(h.dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Retry shared work orders')!;
  await act(async()=>retry.click());assert.match(h.dom.window.document.body.textContent??'',/page-1/);assert.match(h.dom.window.document.body.textContent??'',/Page 1 of 2/);
  const next=Array.from(h.dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Next shared page')!;
  await act(async()=>next.click());assert.deepEqual(calls,[1,1,2]);assert.match(h.dom.window.document.body.textContent??'',/page-2/);assert.match(h.dom.window.document.body.textContent??'',/Page 2 of 2/);
 }finally{await h.close();}
});

test('deletion that makes requested page out of range returns to the last page',async()=>{
 let totalPages=2;const h=harness((_business,page)=>{if(page===2)totalPages=1;return Promise.resolve(response([row('page-'+page)],totalPages));});
 try{
  await act(async()=>h.render());const next=Array.from(h.dom.window.document.querySelectorAll('button')).find(button=>button.textContent==='Next shared page')!;
  await act(async()=>next.click());assert.match(h.dom.window.document.body.textContent??'',/Page 1 of 1/);assert.match(h.dom.window.document.body.textContent??'',/page-1/);
 }finally{await h.close();}
});
