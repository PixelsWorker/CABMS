import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {ComplianceWork} from '../src/views/ComplianceWork.tsx';
import type {Job,JobsClient} from '../src/services/complianceJobsClient.ts';

const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];
const job:Job={id:'JOB-CANCEL-1',workspace_id:'solarcell',title:'Cancellation test job',status:'OPEN',version:3,policy_id:null,assignee_id:null,technician:null,photo_cap:null,photo_count:0};
test('job cancellation asks for confirmation and only sends scoped CANCEL after confirmation',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});
 const mutations:Array<{job:Job;action:string;payload:unknown}>=[];
 const api={list:async()=>[job],detail:async()=>({job,requirements:[]}),technicians:async()=>[],formOptions:async()=>[],updateJob:async(j:Job,action:string,payload:unknown)=>{mutations.push({job:j,action,payload});return {};}} as unknown as JobsClient;
 const root=createRoot(dom.window.document.getElementById('root')!);const wait=async(p:()=>boolean)=>{for(let i=0;i<100&&!p();i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});assert.ok(p());};
 const click=async(label:string)=>{const b=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent?.trim()===label);assert.ok(b,`button ${label} exists`);await act(async()=>{(b as HTMLButtonElement).click();await new Promise(r=>setTimeout(r,0));});};
 try{
  await act(async()=>root.render(React.createElement(ComplianceWork,{actorId:'actor-1',api,memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}],screen:'jobs',activeWorkspace:'solarcell',initialJob:{workspace_id:job.workspace_id,id:job.id},onJobs:()=>{},onLogin:async()=>{}})));
  await wait(()=>dom.window.document.body.textContent?.includes('Manage job')===true);
  await click('Manage job');await wait(()=>dom.window.document.body.textContent?.includes('Cancel whole job')===true);
  await click('Cancel whole job');assert.match(dom.window.document.body.textContent??'',/Cancel this whole job\? Its forms and evidence stay in the job history\./);assert.match(dom.window.document.body.textContent??'',/Scheduled visits and queued reminders may also be cancelled\./);
  await click('Keep job open');assert.equal(mutations.length,0,'keeping the job open sends no cancellation');
  await click('Cancel whole job');await click('Confirm job cancellation');await wait(()=>mutations.length===1);
  assert.deepEqual(mutations.map(m=>({workspace_id:m.job.workspace_id,id:m.job.id,action:m.action,payload:m.payload})),[{workspace_id:'solarcell',id:'JOB-CANCEL-1',action:'CANCEL',payload:{}}]);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const[k,d]of saved){if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});
