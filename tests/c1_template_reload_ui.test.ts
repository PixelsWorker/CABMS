import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {CabmsProvider,useCabms} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {setApiFetchHandler,resetApiFetchHandler} from '../src/services/g01Client.ts';
import {TemplatesSettingsView} from '../src/views/TemplatesSettingsView.tsx';

test('open Add Template options refresh after a document type is published without navigation',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{configurable:true,value});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'test-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
 let documentTypeReads=0,published=false;
 setApiFetchHandler(async req=>{const p=new URL(req.url).pathname;if(p.endsWith('/document-types')){documentTypeReads++;return Response.json(published?[{id:'published-jsa',title:'JSA Risk Assessment',code:'JSA'}]:[]);}if(p.endsWith('/form-definitions'))return Response.json([]);if(p.endsWith('/templates'))return Response.json([]);if(p.endsWith('/job-types'))return Response.json([]);return Response.json({});});
 let ctx!:ReturnType<typeof useCabms>;function Capture(){ctx=useCabms();return null;}
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(React.Fragment,null,React.createElement(Capture),React.createElement(TemplatesSettingsView)))));});
  await act(async()=>{ctx.setActiveTab('templates');});
  for(let i=0;i<8;i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});
  const add=Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent?.includes('Add Template'));
  assert.ok(add,'templates page exposes Add Template');
  await act(async()=>{add.click();await new Promise(r=>setTimeout(r,10));});
  const select=Array.from(dom.window.document.querySelectorAll<HTMLSelectElement>('select')).find(item=>item.closest('label')?.textContent?.includes('Approved Document Type'));assert.ok(select,'template modal exposes document type dropdown');
  assert.equal(Array.from(select.options).some(option=>option.value==='published-jsa'),false,'newly published type is not present before event');
  const readsBeforePublish=documentTypeReads;
  published=true;
  await act(async()=>{dom.window.dispatchEvent(new dom.window.CustomEvent('cabms:document-types-updated',{detail:{workspaceId:'solarcell'}}));await new Promise(r=>setTimeout(r,10));});
  assert.equal(documentTypeReads,readsBeforePublish+1,'matching publication event causes exactly one refresh');
  assert.equal(Array.from(select.options).some(option=>option.value==='published-jsa'),true,'published type appears without leaving/reopening the page');
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{configurable:true,value});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('authenticated template reload retains server draft and published history',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{configurable:true,value});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'test-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
 const detail={id:'tpl-server',code:'terms',name:'Terms',template_type:'QUOTE_TERMS',status:'ACTIVE',current_revision_id:'pub-id',current_version:'v1.0',current_content:'Approved',revision_status:'PUBLISHED',updated_at:'2026-01-01T00:00:00Z',revisions:[{id:'draft-id',version:'v2.0-draft',status:'DRAFT',content:'Draft wording',created_at:'2026-02-01T00:00:00.000Z',updated_at:'2026-02-01T00:00:00.000Z'},{id:'pub-id',version:'v1.0',status:'PUBLISHED',content:'Approved',created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z'}]};
 const paths:string[]=[];let updates=0;setApiFetchHandler(async req=>{const p=new URL(req.url).pathname;paths.push(p);if(req.method==='PATCH' && p.endsWith('/job-types/jt-pending'))return Response.json({detail:'Duplicate code'},{status:409});if(p.endsWith('/job-types/jt-pending'))return Response.json({policies:[{id:'draft-policy',version:'v2.0',status:'DRAFT',formsRequired:[],is_direct_to_invoice:0,updated_at:'2026-02-01',created_by:'owner'},{id:'published-policy',version:'v1.0',status:'PUBLISHED',formsRequired:[],is_direct_to_invoice:0,updated_at:'2026-01-01',created_by:'owner'}]});if(req.method==='PUT' && p.endsWith('/templates/tpl-server/revisions/draft-id')) {updates++;assert.equal(req.headers.get('If-Match'),'"2026-02-01T00:00:00.000Z"');return Response.json({updated_at:'2026-02-01T00:00:00.001Z'});}if(p.endsWith('/job-types'))return Response.json([{id:'jt-pending',name:'Pending',code:'pending',brand_id:'solarcell',forms_required:[],is_direct_to_invoice:0,version:'v1.0',status:'DRAFT',policy_status:'PUBLISHED',current_policy_version_id:'published-policy',updated_at:'2026-01-01T00:00:00.000Z'}]);if(p.endsWith('/templates/tpl-server'))return Response.json(detail);if(p.endsWith('/templates'))return Response.json([detail]);return Response.json([]);});
 let ctx!:ReturnType<typeof useCabms>;function Capture(){ctx=useCabms();return null;}
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture))));});
  await act(async()=>{ctx.setActiveTab('templates');});
  await act(async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  assert.ok(paths.some(p=>p.endsWith('/templates/tpl-server')),'full history must be loaded from the server');
  assert.ok(paths.some(p=>p.endsWith('/job-types/jt-pending')),'policy history must be loaded from the server');
  assert.equal(ctx.jobTypes.find(j=>j.id==='jt-pending')?.revisionHistory?.find(r=>r.status==='DRAFT')?.id,'draft-policy');
  assert.equal(ctx.jobTypes.find(j=>j.id==='jt-pending')?.currentPolicyId,'published-policy');
  await act(async()=>{ctx.submitJobTypePolicyForReview('jt-pending');await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  assert.ok(paths.some(p=>p.endsWith('/job-types/jt-pending/policies/draft-policy/review')),'review uses the server draft ID');
  assert.equal(ctx.jobTypes.find(j=>j.id==='jt-pending')?.currentPolicyId,'published-policy');
  const form=ctx.templates.find(t=>t.id==='tpl-server');assert.ok(form);
  assert.equal(form.editingRevisionId,'draft-id');assert.equal(form.currentRevisionId,'pub-id');assert.equal(form.publishedVersion,'v1.0');assert.equal(form.content,'Draft wording');assert.equal(form.revisions.length,2);
  await act(async()=>{ctx.createTemplateDraftRevision('tpl-server','Saved draft');await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  assert.equal(updates,1);const saved=ctx.templates.find(t=>t.id==='tpl-server')!;
  assert.equal(saved.content,'Saved draft');assert.equal(saved.currentRevisionId,'pub-id');assert.equal(saved.revisions[0].updatedAt,'2026-02-01T00:00:00.001Z');
  let quote:ReturnType<typeof ctx.prepareQuoteForJob> | undefined;
  await act(async()=>{quote=ctx.prepareQuoteForJob('JOB-2026-101','Draft test',[{id:'1',description:'Synthetic item',quantity:1,unitPrice:100,total:100}]);});
  assert.equal(quote?.termsVersion,'v1.0');
  assert.equal(quote?.termsContentSnapshot,'Approved');
  await act(async()=>{const result=await ctx.editJobType('jt-pending',{name:'Rejected'});assert.equal(result.success,false);});
  assert.equal(ctx.jobTypes.find(j=>j.id==='jt-pending')?.name,'Pending');
  assert.equal(ctx.demoNotification?.type,'error');
  await act(async()=>{assert.throws(()=>ctx.createJob({brandId:'solarcell',jobType:'jt-pending'}),/published policy/i);});
  setApiFetchHandler(async req=>{const p=new URL(req.url).pathname;if(p.endsWith('/templates/tpl-server'))return Response.json({detail:'Unavailable'},{status:503});if(p.endsWith('/templates'))return Response.json([detail]);return Response.json([]);});
  await act(async()=>{ctx.setActiveTab('dashboard');});
  await act(async()=>{ctx.setActiveTab('templates');});
  await act(async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();});
  assert.equal(ctx.templates.length,0,'failed history reload must not show stale or demo templates');
  assert.equal(ctx.demoNotification?.type,'error');
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('authenticated job-type matrix displays the saved pending policy version after reload',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{configurable:true,value});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'test-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
 setApiFetchHandler(async req=>{
  const p=new URL(req.url).pathname;
  if(p.endsWith('/job-types/jt-policy-draft'))return Response.json({policies:[
   {id:'policy-draft',version:'v2.0-draft',status:'DRAFT',formsRequired:[],is_direct_to_invoice:0,updated_at:'2026-02-01',created_by:'owner'},
   {id:'policy-published',version:'v1.0',status:'PUBLISHED',formsRequired:[],is_direct_to_invoice:0,updated_at:'2026-01-01',created_by:'owner'},
  ]});
  if(p.endsWith('/job-types'))return Response.json([{id:'jt-policy-draft',name:'Draft Policy Example',code:'draft_policy_example',brand_id:'solarcell',forms_required:[],is_direct_to_invoice:0,version:'v1.0',status:'ACTIVE',policy_status:'PUBLISHED',current_policy_version_id:'policy-published',updated_at:'2026-01-01T00:00:00.000Z'}]);
  if(p.endsWith('/templates')||p.endsWith('/form-definitions')||p.endsWith('/document-types'))return Response.json([]);
  return Response.json({});
 });
 let ctx!:ReturnType<typeof useCabms>;function Capture(){ctx=useCabms();return null;}
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(React.Fragment,null,React.createElement(Capture),React.createElement(TemplatesSettingsView)))));});
  await act(async()=>{ctx.setActiveTab('templates');});
  for(let i=0;i<8;i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});
  const row=Array.from(dom.window.document.querySelectorAll('tbody tr')).find(el=>el.textContent?.includes('Draft Policy Example'));
  assert.ok(row,'job type row should be present');
  assert.ok(row.textContent?.includes('v2.0-draft'),'matrix version should show the saved draft version while keeping published policy as the operational pointer');
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{configurable:true,value});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('authenticated job-type deletion reports a server rejection and retains the draft',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
 const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{configurable:true,value});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:null},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',login:async()=>{},logout:async()=>{},token:async()=>'test-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}};
 setApiFetchHandler(async req=>{
  const p=new URL(req.url).pathname;
  if(req.method==='DELETE'&&p.endsWith('/job-types/jt-delete-fails'))return Response.json({detail:'Referenced draft cannot be deleted'},{status:409});
  if(p.endsWith('/job-types/jt-delete-fails'))return Response.json({policies:[{id:'delete-policy',version:'v1.0-draft',status:'DRAFT',formsRequired:[],is_direct_to_invoice:0,updated_at:'2026-02-01',created_by:'owner'}]});
  if(p.endsWith('/job-types'))return Response.json([{id:'jt-delete-fails',name:'Delete failure example',code:'delete_failure_example',brand_id:'solarcell',forms_required:[],is_direct_to_invoice:0,version:'v1.0-draft',status:'DRAFT',policy_status:'DRAFT',current_policy_version_id:'delete-policy',updated_at:'2026-02-01T00:00:00.000Z'}]);
  if(p.endsWith('/templates')||p.endsWith('/form-definitions')||p.endsWith('/document-types'))return Response.json([]);
  return Response.json({});
 });
 let ctx!:ReturnType<typeof useCabms>;function Capture(){ctx=useCabms();return null;}
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(React.Fragment,null,React.createElement(Capture),React.createElement(TemplatesSettingsView)))));});
  await act(async()=>{ctx.setActiveTab('templates');});
  for(let i=0;i<8;i++)await act(async()=>{await new Promise(r=>setTimeout(r,5));});
  assert.ok(ctx.jobTypes.some(job=>job.id==='jt-delete-fails'),'draft must load from the authenticated server');
  const deleteButton=dom.window.document.querySelector<HTMLButtonElement>('button[title="Delete draft job type"]');
  assert.ok(deleteButton,'draft row must expose its delete action');
  await act(async()=>{deleteButton.click();});
  const confirm=Array.from(dom.window.document.querySelectorAll('button')).find(button=>button.textContent?.trim()==='Confirm Delete');
  assert.ok(confirm,'confirmation dialog must open');
  await act(async()=>{confirm.click();await new Promise(r=>setTimeout(r,20));});
  assert.ok(Array.from(dom.window.document.querySelectorAll('button')).some(button=>button.textContent?.trim()==='Confirm Delete'),'server rejection must keep the confirmation dialog open');
  assert.equal(ctx.demoNotification?.type,'error','server rejection must be reported as an error');
  assert.ok(ctx.jobTypes.some(job=>job.id==='jt-delete-fails'),'failed server deletion must retain the draft in the UI');
 }finally{await act(async()=>root.unmount());resetApiFetchHandler();dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{configurable:true,value});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});
