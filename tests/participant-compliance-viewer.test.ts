import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {SharedComplianceViewer} from '../src/views/ComplianceWork.tsx';
import {JobError} from '../src/services/complianceJobsClient.ts';

test('shared form opens with explicit acting workspace and hides data when scope changes',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let actingWorkspace='partner',call:any;
 const api={participantComplianceList:async(...args:any[])=>{call=args;return {requirements:[{occurrence_key:'form one',revision_id:'rev'}]};},participantComplianceDetail:async()=>({requirement:{occurrence_key:'form one',responsible_workspace_id:'partner',title:'Private shared form',fields:[{key:'x',label:'Shared answer'}],answers:{x:'authorized detail'}}})} as any;
 const render=()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'actor',actingWorkspace,primaryWorkspace:'primary',jobId:'job'}));
 try{
  await act(async()=>render());await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click();});assert.deepEqual(call.slice(0,3),['partner','primary','job']);
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Open form form one')!.click();});assert.match(dom.window.document.body.textContent??'',/authorized detail/);assert.match(dom.window.document.body.textContent??'',/View only/);
  await act(async()=>{actingWorkspace='other';render();});assert.doesNotMatch(dom.window.document.body.textContent??'',/authorized detail|Private shared form/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('shared form ignores delayed detail after acting workspace changes',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let actingWorkspace='partner';let finish!:(value:any)=>void;
 const api={participantComplianceList:async()=>({requirements:[{occurrence_key:'one',revision_id:'rev'}]}),participantComplianceDetail:()=>new Promise(resolve=>{finish=resolve;})} as any;
 const render=()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'actor',actingWorkspace,primaryWorkspace:'primary',jobId:'job'}));
 try{
  await act(async()=>render());await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click();});
  await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Open form one')!.click();});
  await act(async()=>{actingWorkspace='other';render();});
  await act(async()=>{finish({requirement:{occurrence_key:'one',responsible_workspace_id:'partner',title:'Old secret',fields:[],answers:{}}});});
  assert.doesNotMatch(dom.window.document.body.textContent??'',/Old secret/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('assigned performer saves editable answers and reloads without sending trusted values',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let saved:any;let calls=0;
 const requirement={occurrence_key:'one',responsible_workspace_id:'partner',performing_technician_user_id:'actor',job_version:1,answer_version:1,title:'Form',fields:[{key:'name',label:'Business',type:'READONLY_AUTOFILL'},{key:'note',label:'Note',type:'SHORT_TEXT'}],answers:{name:'Trusted',note:'Original'}};
 const api={participantComplianceList:async()=>({requirements:[{occurrence_key:'one',revision_id:'rev'}]}),participantComplianceDetail:async()=>{calls++;return {requirement}},participantComplianceSave:async(...args:any[])=>{saved=args;return {answer_version:2,operation_id:'op'}}} as any;
 try{await act(async()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'actor',actingWorkspace:'partner',primaryWorkspace:'primary',jobId:'job'})));await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Open form one')!.click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Save shared form')!.click()});assert.deepEqual(saved[4],{note:'Original'});assert.equal(calls,2);}finally{await act(async()=>root.unmount());dom.window.close()}
});

test('authorized participant signer explicitly confirms the saved version',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let calls=0;const req={occurrence_key:'one',responsible_workspace_id:'partner',performing_technician_user_id:'other',job_version:1,answer_version:1,may_sign:1,title:'Form',fields:[],answers:{}};const api={participantComplianceList:async()=>({requirements:[{occurrence_key:'one',revision_id:'rev'}]}),participantComplianceDetail:async()=>({requirement:req}),participantComplianceSign:async(...args:any[])=>{calls++;assert.equal(args[3],req)}} as any;
 try{await act(async()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'signer',actingWorkspace:'partner',primaryWorkspace:'primary',jobId:'job'})));await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Open form one')!.click()});const button=[...document.querySelectorAll('button')].find(b=>b.textContent==='Sign shared form')!;assert.equal(button.disabled,true);await act(async()=>{(document.querySelector('input[type=checkbox]') as HTMLInputElement).click()});assert.equal(button.disabled,false);await act(async()=>button.click());assert.equal(calls,1)}finally{await act(async()=>root.unmount());dom.window.close()}
});

test('participant signer must step up and re-review after a stale authentication response',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let signed=0,reauth=0,loads=0;const req={occurrence_key:'one',responsible_workspace_id:'partner',performing_technician_user_id:'other',job_version:1,answer_version:1,may_sign:1,title:'Form',fields:[],answers:{}};const api={participantComplianceList:async()=>({requirements:[{occurrence_key:'one',revision_id:'rev'}]}),participantComplianceDetail:async()=>{loads++;return {requirement:req}},participantComplianceSign:async()=>{signed++;throw new JobError(428,{code:'FRESH_SIGN_IN_REQUIRED'})}} as any;
 try{await act(async()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'signer',actingWorkspace:'partner',primaryWorkspace:'primary',jobId:'job',onLogin:async()=>{reauth++}})));await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Open form one')!.click()});await act(async()=>{(document.querySelector('input[type=checkbox]') as HTMLInputElement).click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Sign shared form')!.click()});assert.equal(signed,1);await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Sign in again')!.click()});assert.equal(reauth,1);assert.equal(loads,2);assert.equal((document.querySelector('input[type=checkbox]') as HTMLInputElement).checked,false);assert.equal(signed,1)}finally{await act(async()=>root.unmount());dom.window.close()}
});

test('participant signer explicitly links current-version photos to a field',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let links:any;const req={occurrence_key:'one',responsible_workspace_id:'partner',performing_technician_user_id:'other',job_version:1,answer_version:2,may_sign:1,title:'Form',fields:[{key:'proof',label:'Proof',type:'PHOTO',required:true}],answers:{},evidence:[{id:'photo2',answer_version:2,byte_length:10,media_type:'image/jpeg'},{id:'old',answer_version:1,byte_length:10,media_type:'image/jpeg'}]};const api={participantComplianceList:async()=>({requirements:[{occurrence_key:'one',revision_id:'rev'}]}),participantComplianceDetail:async()=>({requirement:req}),participantComplianceSign:async(...args:any[])=>{links=args[6]}} as any;
 try{await act(async()=>root.render(React.createElement(SharedComplianceViewer,{api,actorId:'signer',actingWorkspace:'partner',primaryWorkspace:'primary',jobId:'job'})));await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='View shared forms')!.click()});await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Open form one')!.click()});const checks=[...document.querySelectorAll('input[type=checkbox]')] as HTMLInputElement[];assert.equal(checks.length,2);await act(async()=>checks[0].click());await act(async()=>checks[1].click());await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Sign shared form')!.click()});assert.deepEqual(links,{proof:['photo2']})}finally{await act(async()=>root.unmount());dom.window.close()}
});
