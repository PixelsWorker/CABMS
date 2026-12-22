import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseInitialJob, clearAdoptedLinkedJobTarget, isCurrentLinkedJobTarget, resolveJobNavigationTarget } from '../src/App.tsx';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {CabmsProvider} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {EnquiriesView,type PersistentEnquiry} from '../src/views/EnquiriesView.tsx';
import {setApiBase,resetApiBase} from '../src/services/g01Client.ts';
import {ComplianceWork} from '../src/views/ComplianceWork.tsx';

const memberships=[{workspace_id:'solarcell'},{workspace_id:'smart_home'}];
const target={kind:'job' as const,workspace_id:'solarcell',record_id:'JOB-LINK',actor_id:'actor-1',nonce:'n1'};

test('linked job target requires current actor, current workspace, and membership',()=>{
 assert.equal(isCurrentLinkedJobTarget(target,'actor-1','solarcell',memberships),true);
 assert.equal(isCurrentLinkedJobTarget(target,'actor-2','solarcell',memberships),false,'actor changes invalidate target');
 assert.equal(isCurrentLinkedJobTarget(target,'actor-1','smart_home',memberships),false,'workspace changes invalidate target');
 assert.equal(isCurrentLinkedJobTarget(target,'actor-1','outside',memberships),false,'unmatched membership cannot authorize target');
 assert.equal(isCurrentLinkedJobTarget(null,'actor-1','solarcell',memberships),false);
});

test('explicit linked job supersedes document and calendar targets for the current workspace',()=>{
 const document={id:'JOB-DOC',workspace_id:'solarcell'};
 const calendar={id:'JOB-CAL',workspace_id:'solarcell'};
 assert.deepEqual(chooseInitialJob({id:target.record_id,workspace_id:target.workspace_id},document,calendar,'solarcell'),{id:'JOB-LINK',workspace_id:'solarcell'});
 assert.deepEqual(chooseInitialJob(null,document,calendar,'solarcell'),document);
 assert.deepEqual(chooseInitialJob(null,{...document,workspace_id:'smart_home'},calendar,'solarcell'),calendar);
 assert.equal(chooseInitialJob({id:'STALE',workspace_id:'smart_home'},document,calendar,'solarcell')?.id,'JOB-DOC');
});

test('new schedule selection wins after stale document target is cleared',()=>{
 const newlySelected={id:'JOB-CALENDAR-NEW',workspace_id:'solarcell'};
 assert.deepEqual(chooseInitialJob(null,undefined,newlySelected,'solarcell'),newlySelected);
});

test('active signing resume defers job target and deferred target is selected after resume closes',()=>{
 const initialJob=resolveJobNavigationTarget(true,target,'actor-1','solarcell',memberships,undefined,undefined);
 assert.equal(initialJob,undefined,'resume keeps control of the initial job');
 const afterResume=resolveJobNavigationTarget(false,target,'actor-1','solarcell',memberships,undefined,undefined);
 assert.equal(afterResume?.id,'JOB-LINK','deferred link becomes eligible after resume closes');
});

test('deferred job link is discarded when signing closes after actor, workspace, or membership changes',()=>{
 const removedMembership=[{workspace_id:'smart_home'}];
 assert.equal(resolveJobNavigationTarget(false,target,'actor-2','solarcell',memberships,undefined,undefined),undefined);
 assert.equal(resolveJobNavigationTarget(false,target,'actor-1','smart_home',memberships,undefined,undefined),undefined);
 assert.equal(resolveJobNavigationTarget(false,target,'actor-1','solarcell',removedMembership,undefined,undefined),undefined);
});

test('navigation resolver never passes stale targets to compliance and falls back to explicit current-workspace records',()=>{
 const calendar={id:'JOB-CAL',workspace_id:'solarcell'};
 assert.equal(resolveJobNavigationTarget(false,target,'actor-2','solarcell',memberships,undefined,calendar)?.id,'JOB-CAL');
 assert.equal(resolveJobNavigationTarget(false,target,'actor-1','smart_home',memberships,undefined,calendar),undefined);
 assert.equal(resolveJobNavigationTarget(false,target,'actor-1','solarcell',memberships,undefined,calendar)?.id,'JOB-LINK');
});

test('signing resume takes precedence over linked, document, and calendar jobs while active',()=>{
 const document={id:'JOB-DOC',workspace_id:'solarcell'};
 const calendar={id:'JOB-CAL',workspace_id:'solarcell'};
 assert.equal(resolveJobNavigationTarget(true,target,'actor-1','solarcell',memberships,document,calendar),undefined,
  'an active resume leaves target selection with the resume flow');
 assert.equal(resolveJobNavigationTarget(false,target,'actor-1','solarcell',memberships,document,calendar)?.id,'JOB-LINK',
  'after resume closes the valid linked job takes precedence');
 assert.equal(resolveJobNavigationTarget(false,null,'actor-1','solarcell',memberships,document,calendar)?.id,'JOB-DOC',
  'when no linked target exists the document target retains existing precedence');
});

test('authenticated EnquiriesView Open Job click emits the exact workspace and linked job id',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','IS_REACT_ACT_ENVIRONMENT'];const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));const oldFetch=globalThis.fetch;
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});setApiBase('http://localhost');
 const row:PersistentEnquiry={id:'ENQ-LINKED',workspace_id:'solarcell',source_website:'fixture.invalid',customer_name:'Linked Customer',email:'c@example.invalid',phone:'0400000000',site_address:'1 Test Rd',service_requested:'Inspection',notes:null,status:'CONVERTED_TO_JOB',intake_channel:'STAFF_MANUAL',matched_customer_id:'CUST-42',converted_job_id:'JOB-42',converted_job_type_id:null,acknowledgement_status:'SKIPPED',acknowledgement_message_id:null,acknowledgement_error:null,created_at:'2026-01-01',updated_at:'2026-01-01'};
 globalThis.fetch=async()=>Response.json({enquiries:[row],counts:{pending:0,converted:1,dismissed:0,archived:0,total:1}});
 const session:Session={profile:{user:{id:'actor-1',email:'a@example.invalid',display_name:'Actor'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const opened:Array<{kind:string;workspace_id:string;record_id:string}>=[];const root=createRoot(dom.window.document.getElementById('root')!);
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(EnquiriesView,{onLinkedRecord:target=>opened.push(target)})))));for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('JOB-42');i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});const button=[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent?.trim()==='Open Job');assert.ok(button);await act(async()=>{(button as HTMLButtonElement).click();});assert.deepEqual(opened,[{kind:'job',workspace_id:'solarcell',record_id:'JOB-42'}]);}
 finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;resetApiBase();dom.window.close();for(const[k,d]of saved){if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

test('adoption consumes only the matching linked-job nonce, preserving a newer target',()=>{
 const first={...target,nonce:'nonce-a'};const newer={...target,record_id:'JOB-NEW',nonce:'nonce-b'};
 assert.deepEqual(clearAdoptedLinkedJobTarget(first,'nonce-a'),null,'adopted target is consumed');
 assert.deepEqual(clearAdoptedLinkedJobTarget(newer,'nonce-a'),newer,'late adoption cannot clear a newer target');
});

test('mounted ComplianceWork adopts a newly nonce-tagged target even when the same job is already selected',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];const saved=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as unknown as Record<string,unknown>)[k]});
 const jobs=[{id:'JOB-A',workspace_id:'solarcell',title:'A',status:'OPEN',version:1}];const api={list:async()=>jobs,detail:async(_target:unknown,id:string)=>({job:jobs.find(j=>j.id===id),requirements:[]})};const adopted:string[]=[];const props=(nonce:string)=>({actorId:'actor-1',api:api as never,memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}],screen:'jobs' as const,onJobs:()=>{},onLogin:async()=>{},activeWorkspace:'solarcell',initialJob:{id:'JOB-A',workspace_id:'solarcell'},initialJobNonce:nonce,onInitialJobAdopted:(value:string)=>{adopted.push(value)}});const root=createRoot(dom.window.document.getElementById('root')!);
 try{await act(async()=>root.render(React.createElement(ComplianceWork,props('nonce-1'))));assert.ok(adopted.includes('nonce-1'),'initial target is adopted');await act(async()=>root.render(React.createElement(ComplianceWork,props('nonce-2'))));assert.ok(adopted.includes('nonce-2'),'new nonce is adopted although selected job identity is unchanged');}
 finally{await act(async()=>root.unmount());dom.window.close();for(const[k,d]of saved){if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});

