import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {AppContent} from '../src/App.tsx';
import {CabmsProvider,useCabms} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {setApiBase,resetApiBase} from '../src/services/g01Client.ts';

test('mounted AppContent opens the authorized website enquiry inbox',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost:3000'});
 const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
 const prior=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
 const oldFetch=globalThis.fetch; const requested:string[]=[]; let pendingConverted=false; setApiBase('http://localhost');
 const pending={id:'E-PENDING',workspace_id:'solarcell',customer_name:'Manual workflow customer',email:'p@example.invalid',phone:'0411111111',site_address:'10 Demo Street',service_requested:'Replace switchboard',status:'PENDING_REVIEW',intake_channel:'WEBSITE',created_at:'2026-01-02',updated_at:'2026-01-02'};
 const alreadyConverted={id:'E-APP',workspace_id:'solarcell',customer_name:'App journey specimen',email:'a@example.invalid',phone:'0400000000',site_address:'Fixture',service_requested:'Service',status:'CONVERTED_TO_JOB',intake_channel:'STAFF_MANUAL',converted_job_id:'JOB-APP',acknowledgement_status:'SKIPPED',created_at:'2026-01-01',updated_at:'2026-01-01'};
 globalThis.fetch=(async(input:RequestInfo|URL)=>{const url=new URL(typeof input==='string'?input:input instanceof URL?input.toString():input.url,'http://localhost');requested.push(url.pathname+url.search);
  if(url.pathname.endsWith('/website-enquiries/E-PENDING/convert')){pendingConverted=true;return Response.json({enquiry:{...pending,status:'CONVERTED_TO_JOB',matched_customer_id:'CUSTOMER-PENDING',converted_job_id:'JOB-PENDING'},customer_id:'CUSTOMER-PENDING',job_id:'JOB-PENDING'});}
  if(url.pathname.endsWith('/website-enquiries')){const convertedPending=pendingConverted?{...pending,status:'CONVERTED_TO_JOB',matched_customer_id:'CUSTOMER-PENDING',converted_job_id:'JOB-PENDING'}:pending;return Response.json({enquiries:[convertedPending,alreadyConverted],counts:{pending:pendingConverted?0:1,converted:pendingConverted?2:1,dismissed:0,total:2}});}
  if(url.pathname.endsWith('/customers'))return Response.json({customers:[]});
  if(url.pathname.endsWith('/documents/previews/options'))return Response.json({workspace_id:'solarcell',status:'SYNTHETIC_PREVIEW_MODE',notice:'Synthetic only',published_template_count:0,verified_signoff_count:0,compatible_pair_count:0,template_revisions:[],completed_signoffs:[]});
  if(url.pathname.endsWith('/participants'))return Response.json({primary_workspace_id:'solarcell',job_id:'JOB-APP',participants:[]});
  if(url.pathname.endsWith('/participants/cctv/add'))return Response.json({primary_workspace_id:'solarcell',job_id:'JOB-APP',participant_workspace_id:'cctv',state:'ACTIVE',version:1},{status:201});
  if(url.pathname.endsWith('/operational')){const jobId=url.pathname.includes('/JOB-PENDING/')?'JOB-PENDING':'JOB-APP';return Response.json({primary_workspace_id:'solarcell',job_id:jobId,owner_workspace_id:'solarcell',title:jobId==='JOB-PENDING'?'Replace switchboard':'Linked synthetic job',site_address:jobId==='JOB-PENDING'?'10 Demo Street':'Fixture',detail_version:0,archived_at:null,archive_version:0,notes:[]});}
  if(url.pathname.endsWith('/operational/notes'))return Response.json({primary_workspace_id:'solarcell',job_id:'JOB-APP',owner_workspace_id:'solarcell',title:'Linked synthetic job',site_address:'Fixture',detail_version:0,archived_at:null,archive_version:0,notes:[]},{status:201});
  if(url.pathname.includes('/compliance-jobs/')&&url.searchParams.get('view')==='compliance-responsibility')return Response.json({assignments:[]});
  if(url.pathname.includes('/compliance-jobs/')&&url.searchParams.get('view')==='participation')return Response.json({participations:[]});
  if(url.pathname.endsWith('/calendar-config'))return Response.json({mapped:false,provider:null,enabled:false,syncEnabled:false,liveEnabled:false,writesEnabled:false,calendarId:null,calendarUrl:null,embedUrl:null});
  if(url.pathname.endsWith('/visits'))return Response.json([]);
  if(url.pathname==='/api/v1/workspaces/cctv/compliance-jobs'||url.pathname==='/api/v1/workspaces/smart_home/compliance-jobs')return Response.json({jobs:[],after:null});
  if(url.pathname.endsWith('/compliance-jobs/JOB-PENDING')&&url.searchParams.get('view')==='manual-declarations')return Response.json({declarations:[]});
  if(url.pathname.endsWith('/compliance-jobs/JOB-APP'))return Response.json({job:{id:'JOB-APP',workspace_id:'solarcell',title:'Linked synthetic job',status:'OPEN',version:1},requirements:[],history:[],visit_history:[]});
  if(url.pathname.endsWith('/compliance-jobs/JOB-PENDING'))return Response.json({job:{id:'JOB-PENDING',workspace_id:'solarcell',title:'Replace switchboard',customer_name:'Manual workflow customer',site_address:'10 Demo Street',status:'DRAFT',version:1,workflow_kind:'MANUAL',brand_id:'solarcell',job_type_id:null,policy_id:null,assignee_id:null,technician:null,photo_cap:null,photo_count:0},requirements:[],history:[],visit_history:[]});
  if(url.pathname.endsWith('/compliance-jobs')&&url.searchParams.get('view')==='technicians')return Response.json([]);
  if(url.pathname.endsWith('/compliance-jobs')&&url.searchParams.get('view')==='manual-baseline')return Response.json({configured:false,revision_ids:[]});
  if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs:[{id:'JOB-APP',workspace_id:'solarcell',title:'Linked synthetic job',status:'OPEN',version:1},...(pendingConverted?[{id:'JOB-PENDING',workspace_id:'solarcell',title:'Replace switchboard',status:'DRAFT',version:1,workflow_kind:'MANUAL'}]:[])],after:null});
  return Response.json([]);
 }) as typeof fetch;
 const session:Session={profile:{user:{id:'actor-app',email:'a@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'},{workspace_id:'cctv',name:'Gold Coast CCTV',role:'super_admin'},{workspace_id:'smart_home',name:'Gold Coast Smart Home Solutions',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const root=createRoot(dom.window.document.getElementById('root')!);let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(AppContent)))));await act(async()=>ctx.setActiveTab('website_inbox'));for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('App journey specimen');i++)await act(async()=>{await new Promise(r=>setTimeout(r,15));});assert.ok(dom.window.document.body.textContent?.includes('App journey specimen'),'expected mounted AppContent to show the synthetic enquiry');const openJob=Array.from(dom.window.document.querySelectorAll('button')).find(b=>b.textContent?.trim()==='Open Job');assert.ok(openJob,'converted enquiry should expose Open Job');await act(async()=>{(openJob as HTMLButtonElement).click();});for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('Linked synthetic job');i++)await act(async()=>{await new Promise(r=>setTimeout(r,15));});assert.ok(dom.window.document.body.textContent?.includes('Linked synthetic job'),`linked job detail should load; requests=${requested.join(',')}; dom=${dom.window.document.body.textContent}`);
 assert.equal(dom.window.document.body.textContent?.includes('Choose an authorized business'),false,'participant discovery is deferred');
 assert.equal(dom.window.document.body.textContent?.includes('Cross-company work orders'),false,'shared-job panel is not part of the one-business demo');
 assert.equal(dom.window.document.body.textContent?.includes('Business owning private records'),false,'operational records stay with the owning business');
 assert.equal(requested.some(path=>path.includes('/participants/')),false,'deferred participation routes are not discovered from the UI');
 assert.ok(requested.some(path=>path==='/api/v1/workspaces/solarcell/primary-workspaces/solarcell/compliance-jobs/JOB-APP/operational'),'operational details use the owning business');
 await act(async()=>ctx.setActiveTab('website_inbox'));
 for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('Manual workflow customer');i++)await act(async()=>{await new Promise(r=>setTimeout(r,15));});
 const startJob=Array.from(dom.window.document.querySelectorAll('button')).find(b=>b.textContent?.trim()==='Start Job');
 assert.ok(startJob,'pending enquiry should offer the existing manual Start Job path');
 await act(async()=>{(startJob as HTMLButtonElement).click();});
 const convertAndStart=Array.from(dom.window.document.querySelectorAll('button')).find(b=>b.textContent?.trim()==='Convert & Start Job');
 assert.ok(convertAndStart,'manual conversion dialog should retain the Start Job action');
 await act(async()=>{(convertAndStart as HTMLButtonElement).click();await new Promise(r=>setTimeout(r,20));});
 for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('Complete Job Workflow');i++)await act(async()=>{await new Promise(r=>setTimeout(r,15));});
 assert.ok(dom.window.document.body.textContent?.includes('Complete Job Workflow'),'successful enquiry conversion should open the complete job workflow');
 const selectedCustomer = dom.window.document.querySelector('[aria-label="Selected workflow customer"]');
 assert.ok(selectedCustomer, 'customer context should survive conversion and navigation');
 assert.equal(selectedCustomer.querySelector('strong')?.textContent, 'Manual workflow customer', 'converted customer remains selected');
 for(let i=0;i<100&&!dom.window.document.body.textContent?.includes('Manual third-party declarations');i++)await act(async()=>{await new Promise(r=>setTimeout(r,15));});
 assert.ok(dom.window.document.body.textContent?.includes('Manual third-party declarations'),`the shared workflow seam should mount Session B’s job-scoped technician component for the converted manual job; requests=${requested.join(',')}; dom=${dom.window.document.body.textContent}`);
 assert.ok(requested.includes('/api/v1/workspaces/solarcell/compliance-jobs/JOB-PENDING?view=manual-declarations'),'technician component should load declarations scoped to the converted owning business and job');
 }
 finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;resetApiBase();dom.window.close();for(const[k,d]of prior){if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}}
});
