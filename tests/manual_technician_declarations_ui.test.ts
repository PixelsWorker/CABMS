import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {ManualTechnicianDeclarations,type ManualTechnicianDeclarationInput} from '../src/components/ManualTechnicianDeclarations.tsx';
import {jobsClient,type ManualTechnicianDeclaration} from '../src/services/complianceJobsClient.ts';

const setup=()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'https://local.test'});
 const oldWindow=globalThis.window,oldDocument=globalThis.document,oldAct=(globalThis as any).IS_REACT_ACT_ENVIRONMENT;
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const root=createRoot(dom.window.document.getElementById('root')!);
 const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
 const cleanup=async()=>{await act(async()=>root.unmount());dom.window.close();Object.assign(globalThis,{window:oldWindow,document:oldDocument,IS_REACT_ACT_ENVIRONMENT:oldAct});};
 return {dom,root,flush,cleanup};
};
test('manual declaration UI lists history, adds, and revises against the latest version',async()=>{
 const {dom,root,flush,cleanup}=setup();
 const rows:ManualTechnicianDeclaration[]=[];const revisions:number[]=[];
 const api={
  async listManualDeclarations(){return {declarations:[...rows]};},
  async addManualDeclaration(_w:string,_j:string,input:ManualTechnicianDeclarationInput){const row={...input,version:1,actor_id:'authenticated-actor',occurred_at:'2026-12-22T00:00:00Z'};rows.push(row);return row;},
  async reviseManualDeclaration(_w:string,_j:string,input:ManualTechnicianDeclarationInput,expectedVersion:number){revisions.push(expectedVersion);const row={...input,version:expectedVersion+1,actor_id:'authenticated-actor',occurred_at:'2026-12-22T00:01:00Z'};rows.push(row);return row;},
 };
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'workspace',jobId:'job',api,isCurrent:()=>true}));await flush();});
  assert.match(dom.window.document.body.textContent??'',/No declarations recorded/);
  const fields=()=>[...dom.window.document.querySelectorAll('input,textarea')] as HTMLInputElement[];
  const enter=(field:HTMLInputElement,value:string)=>{const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;setter?.call(field,value);field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));};
  await act(async()=>{enter(fields()[0]!,'Third party');enter(fields()[2]!,'Initial statement');await flush();});
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();await flush();});
  assert.equal(rows.length,1);assert.equal(rows[0]!.version,1);
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='Revise latest version')!.click();});
  await act(async()=>{enter(fields()[2]!,'Revised statement');await flush();});
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();await flush();});
  assert.deepEqual(revisions,[1]);assert.deepEqual(rows.map(row=>row.version),[1,2]);
  assert.equal(rows[0]!.id,rows[1]!.id);assert.match(dom.window.document.body.textContent??'',/version 2/);
 }finally{await cleanup();}
});
test('switching jobs discards prior history and ignores a late load response',async()=>{
 const {dom,root,flush,cleanup}=setup();
 let finishA!:(v:{declarations:ManualTechnicianDeclaration[]})=>void;
 const stale:ManualTechnicianDeclaration={id:'old',version:1,third_party_name:'Old job secret',organization:null,declaration:'old',actor_id:'a',occurred_at:'then'};
 const api={listManualDeclarations(_w:string,j:string){return j==='A'?new Promise<{declarations:ManualTechnicianDeclaration[]}>(resolve=>{finishA=resolve;}):Promise.resolve({declarations:[]});},async addManualDeclaration(){throw Error('not expected');},async reviseManualDeclaration(){throw Error('not expected');}};
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'workspace',jobId:'A',api,isCurrent:()=>true}));});
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'workspace',jobId:'B',api,isCurrent:()=>true}));await flush();await flush();});
  await act(async()=>{finishA({declarations:[stale]});await flush();});
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Old job secret/);
  assert.match(dom.window.document.body.textContent??'',/No declarations recorded/);
 }finally{await cleanup();}
});
test('load failure and read-only status disable declaration mutations',async()=>{
 const {dom,root,flush,cleanup}=setup();let writes=0;
 const api={async listManualDeclarations(){throw Error('load failed');},async addManualDeclaration(){writes++;throw Error('unexpected');},async reviseManualDeclaration(){writes++;throw Error('unexpected');}};
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'workspace',jobId:'job',api,isCurrent:()=>true}));await flush();});
  assert.match(dom.window.document.body.textContent??'',/load failed/);
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,true);
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'workspace',jobId:'job',api,isCurrent:()=>true,readOnly:true}));await flush();});
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,true);
  assert.equal(writes,0);
 }finally{await cleanup();}
});


test('failed post-write refresh stays locked through cancel and unlocks only after successful refresh',async()=>{
 const {dom,root,flush,cleanup}=setup();let lists=0;const row:ManualTechnicianDeclaration={id:'decl',version:1,third_party_name:'Existing',organization:null,declaration:'Original',actor_id:'a',occurred_at:'then'};
 const api={async listManualDeclarations(){lists++;if(lists===1)return {declarations:[row]};if(lists===2)throw Error('refresh offline');return {declarations:[row]};},async addManualDeclaration(){throw Error('write response lost');},async reviseManualDeclaration(){throw Error('unexpected');}};
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'j',api,isCurrent:()=>true}));await flush();});
  await act(async()=>{(dom.window.document.querySelector('button') as HTMLButtonElement).click();});
  const field=dom.window.document.querySelector('textarea')!;const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;setter?.call(field,'Attempt');field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();await flush();});
  assert.match(dom.window.document.body.textContent??'',/History refresh failed: refresh offline/);
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Cancel revision')!.click();});
  assert.match(dom.window.document.body.textContent??'',/History refresh failed: refresh offline/);
  assert.match(dom.window.document.body.textContent??'',/Add a declaration/);
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,true);
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Refresh history')!.click();await flush();});
  assert.doesNotMatch(dom.window.document.body.textContent??'',/History refresh failed/);
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,false);
 }finally{await cleanup();}
});
test('declaration request rechecks scope after asynchronous token acquisition',async()=>{
 let current=true,fetches=0;const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{fetches++;return new Response('{}',{status:200});};
 try{
  const api=jobsClient(async()=>{current=false;return 'test-token';});
  await assert.rejects(api.addManualDeclaration('w','j',{id:'id',third_party_name:'Name',organization:null,declaration:'Text'},()=>current),/selection changed/i);
  assert.equal(fetches,0);
 }finally{globalThis.fetch=originalFetch;}
});

test('component guard blocks writes after job switch or unmount while token is pending',async()=>{
 for(const outcome of ['switch','actor-switch','unmount'] as const){
  const {dom,root,flush,cleanup}=setup();let resolveToken!: (value:string)=>void;let fetches=0,current=true;const isCurrent=()=>current;
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{fetches++;return new Response('{}',{status:200});};
  const client=jobsClient(()=>new Promise<string>(resolve=>{resolveToken=resolve;}));const api={listManualDeclarations:async()=>({declarations:[]}),addManualDeclaration:client.addManualDeclaration,reviseManualDeclaration:client.reviseManualDeclaration};
  const enter=(field:HTMLInputElement,value:string)=>{const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;setter?.call(field,value);field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));};
  try{
   await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'A',api,isCurrent}));await flush();});
   const fields=[...dom.window.document.querySelectorAll('input,textarea')] as HTMLInputElement[];
   await act(async()=>{enter(fields[0]!,'Third party');enter(fields[2]!,'Declaration');});
   await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();});
   assert.equal(typeof resolveToken,'function');
   if(outcome==='switch')await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'B',api,isCurrent}));await flush();});
   else if(outcome==='actor-switch')current=false;
   else await act(async()=>{root.unmount();});
   await act(async()=>{resolveToken('test-token');await flush();await flush();});
   assert.equal(fetches,0,outcome+' must prevent the stale write request');
  }finally{globalThis.fetch=originalFetch;await cleanup();}
 }
});import {JobError} from '../src/services/complianceJobsClient.ts';

test('stale post-write history GET is blocked after token acquisition',async()=>{
 const {dom,root,flush,cleanup}=setup();let tokenCalls=0,release!: (value:string)=>void,fetches=0;
 const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{fetches++;return new Response(JSON.stringify({declarations:[]}),{status:200,headers:{'content-type':'application/json'}});};
 const client=jobsClient(()=>{tokenCalls++;return tokenCalls===3?new Promise<string>(resolve=>{release=resolve;}):Promise.resolve('token');});
 const api={listManualDeclarations:client.listManualDeclarations,addManualDeclaration:client.addManualDeclaration,reviseManualDeclaration:client.reviseManualDeclaration};
 const enter=(field:HTMLInputElement,value:string)=>{const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;setter?.call(field,value);field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));};
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'A',api,isCurrent:()=>true}));await flush();});
  const fields=[...dom.window.document.querySelectorAll('input,textarea')] as HTMLInputElement[];
  await act(async()=>{enter(fields[0]!,'Third party');enter(fields[2]!,'Declaration');});
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();await flush();});
  assert.equal(fetches,2);assert.equal(typeof release,'function');
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'B',api,isCurrent:()=>true}));await flush();});
  const afterSwitch=fetches;release('token');await flush();await flush();
  assert.equal(fetches,afterSwitch,'stale GET must be rejected before fetch');
 }finally{globalThis.fetch=originalFetch;await cleanup();}
});

test('revision conflict refreshes history and requires explicit reselection',async()=>{
 const {dom,root,flush,cleanup}=setup();const first:ManualTechnicianDeclaration={id:'decl',version:1,third_party_name:'Existing',organization:null,declaration:'Original',actor_id:'a',occurred_at:'then'};const latest={...first,version:2,declaration:'Updated'};
 let lists=0;const api={async listManualDeclarations(){lists++;if(lists===2)throw Error('history unavailable');return {declarations:[first,latest]};},async addManualDeclaration(){throw Error('unexpected');},async reviseManualDeclaration(){throw new JobError(412,{detail:'Another change was saved.'});}};
 try{
  await act(async()=>{root.render(React.createElement(ManualTechnicianDeclarations,{workspaceId:'w',jobId:'j',api,isCurrent:()=>true}));await flush();});
  await act(async()=>{(dom.window.document.querySelector('button') as HTMLButtonElement).click();});
  const field=dom.window.document.querySelector('textarea')!;const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')?.set;setter?.call(field,'Revision attempt');field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await flush();await flush();});
  assert.match(dom.window.document.body.textContent??'',/Another change was saved/);
  assert.match(dom.window.document.body.textContent??'',/History refresh failed: history unavailable/);
  assert.match(dom.window.document.body.textContent??'',/Add a declaration/);
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,true);
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Refresh history')!.click();await flush();});
  assert.doesNotMatch(dom.window.document.body.textContent??'',/History refresh failed/);
  assert.match(dom.window.document.body.textContent??'',/Add a declaration/);
  assert.equal((dom.window.document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,false);
  assert.equal([...dom.window.document.querySelectorAll('button')].filter(b=>b.textContent==='Revise latest version').length,1);
 }finally{await cleanup();}
});
