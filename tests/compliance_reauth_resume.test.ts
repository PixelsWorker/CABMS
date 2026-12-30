import assert from 'node:assert/strict';
import test from 'node:test';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {JSDOM} from 'jsdom';
import {ComplianceWork} from '../src/views/ComplianceWork.tsx';
import {clearComplianceResume,complianceResumeFailureMessage,complianceResumeScreen,inspectComplianceResume,saveComplianceResume} from '../src/services/complianceResume.ts';
import {JobError,type Detail,type Job,type Requirement} from '../src/services/complianceJobsClient.ts';

const actorId='synthetic-owner';
const workspaceId='solarcell';
const jobId='job-resume-fixture';
const occurrenceKey='form-occurrence-resume-fixture';
const draftKey='cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey]);

function fixtureDetail():Detail{
  const job:Job={id:jobId,workspace_id:workspaceId,title:'Synthetic resume job',status:'OPEN',version:3,
    policy_id:'policy-fixture',assignee_id:'synthetic-tech',technician:'Synthetic Tech',photo_cap:500000,photo_count:0};
  const requirement:Requirement={occurrence_key:occurrenceKey,revision_id:'revision-fixture',title:'TCA1 inspection',origin:'INHERITED',
    required:1,answer_version:1,signed_digest:null,may_sign:1,answers:{result:'Saved answer'},
    fields:[{key:'result',label:'Inspection result',type:'TEXT',required:true}],photos:[],findings:[]};
  return {job,requirements:[requirement],history:[],visit_history:[]};
}

async function mounted(run:(input:{root:ReturnType<typeof createRoot>;container:HTMLDivElement;window:JSDOM['window'];detail:Detail})=>Promise<void>,options:{api?:any;onLogin?:()=>Promise<void>;onResumeResolved?:()=>void;onOpenDocuments?:(job:{id:string;workspace_id:string;title:string})=>void;onCustomerSelectionConsumed?:()=>void;onCustomerSelectionRejected?:()=>void;initialCustomer?:{id:string;name:string;workspaceId:string};storedDraft?:Record<string,unknown>;storedDraftEntries?:Array<[string,string]>;workspaceId?:string;initialJob?:{workspace_id:string;id:string}|null;initialOccurrenceKey?:string|null;resumeNotice?:string;memberships?:any[];screen?:'dashboard'|'jobs'|'compliance';innerWidth?:number}={}){
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
  if(options.innerWidth!==undefined)Object.defineProperty(dom.window,'innerWidth',{configurable:true,value:options.innerWidth});
  const names=['window','document','navigator','sessionStorage','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  const container=dom.window.document.getElementById('root') as HTMLDivElement;
  const root=createRoot(container);
  const detail=fixtureDetail();
  if(options.storedDraft)dom.window.sessionStorage.setItem(draftKey,JSON.stringify(options.storedDraft));
  for(const [key,value] of options.storedDraftEntries??[])dom.window.sessionStorage.setItem(key,value);
  const api=options.api??{
    list:async()=>[detail.job],
    detail:async()=>fixtureDetail(),
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);},
  };
  const activeWorkspace=options.workspaceId??workspaceId;
  const initialJob=Object.hasOwn(options,'initialJob')?options.initialJob??undefined:{workspace_id:workspaceId,id:jobId};
  const initialOccurrenceKey=options.initialOccurrenceKey??undefined;
  const resumeResolved=options.onResumeResolved??(()=>{});
  try{
    const ControlledCompliance:React.FC=()=>{
      const [customer,setCustomer]=React.useState(options.initialCustomer??null);
      return React.createElement(ComplianceWork,{actorId,initialJob,initialCustomer:customer??undefined,
        onCustomerSelectionConsumed:()=>{options.onCustomerSelectionConsumed?.();setCustomer(null);},
        onCustomerSelectionRejected:()=>{options.onCustomerSelectionRejected?.();setCustomer(null);},
        initialOccurrenceKey,api,memberships:options.memberships??[{workspace_id:activeWorkspace,name:'Solarcell',role:'owner_admin'}],
        screen:options.screen??'compliance',activeWorkspace,resumeNotice:options.resumeNotice,onJobs:()=>{},onLogin:options.onLogin??(async()=>{}),onResumeResolved:resumeResolved,onOpenDocuments:options.onOpenDocuments});
    };
    await act(async()=>root.render(options.initialCustomer
      ? React.createElement(ControlledCompliance)
      : React.createElement(ComplianceWork,{actorId,initialJob,initialOccurrenceKey,api,memberships:options.memberships??[{workspace_id:activeWorkspace,name:'Solarcell',role:'owner_admin'}],
        screen:options.screen??'compliance',activeWorkspace,resumeNotice:options.resumeNotice,onJobs:()=>{},onLogin:options.onLogin??(async()=>{}),onResumeResolved:resumeResolved,onOpenDocuments:options.onOpenDocuments})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    if(initialJob&&initialOccurrenceKey===undefined){
      const open=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('TCA1 inspection'));
      if(open)await act(async()=>{open.click();await new Promise(resolve=>setTimeout(resolve,0));});
    }
    await run({root,container,window:dom.window,detail});
  }finally{
    await act(async()=>root.unmount());
    for(const name of names){const descriptor=prior.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
}

test('completed job offers authorized document handoff while preserving admin-only preview access', async()=>{
  const completed=fixtureDetail();completed.job.status='COMPLETED';completed.requirements=[];
  const api={list:async()=>[completed.job],detail:async()=>completed};
  let opened:{id:string;workspace_id:string;title:string}|undefined;
  await mounted(async({container})=>{
    const action=container.querySelector<HTMLButtonElement>('[data-testid="open-completed-job-documents"]');
    assert.ok(action,'owner admin can open the document workflow from a completed job');
    await act(async()=>action.click());
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},onOpenDocuments:job=>{opened=job;}});
  assert.deepEqual(opened,{id:jobId,workspace_id:workspaceId,title:'Synthetic resume job'});

  await mounted(async({container})=>{
    assert.equal(container.querySelector('[data-testid="open-completed-job-documents"]'),null,
      'office staff cannot navigate into the administrator-only document preview page');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'office_staff'}],onOpenDocuments:()=>{}});
});

test('work-order list and detail show a safe fallback when an assigned technician has no display name', async()=>{
  const detail=fixtureDetail();
  detail.job.technician=null;
  detail.job.assignee_id='synthetic-user-id-not-for-display';
  const api={list:async()=>[detail.job],detail:async()=>detail};
  await mounted(async({container})=>{
    const text=container.textContent??'';
    assert.ok(text.includes('Technician (name not set)'));
    assert.equal(text.includes('synthetic-user-id-not-for-display'),false);
    assert.match(text,/Assigned technician/);
  },{api,screen:'jobs',initialJob:null});
});

function enableDialogInJSDOM(window:JSDOM['window']){
  Object.defineProperty(window.HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true;}});
  Object.defineProperty(window.HTMLDialogElement.prototype,'close',{configurable:true,value:function(this:HTMLDialogElement){this.open=false;}});
}

test('Manual Workflow customer prefill waits for brand validation, preserves the draft on rejection, and submits the verified billing id',async()=>{
  const initialCustomer={id:'manual-customer',name:'Manual Workflow Customer',workspaceId};
  let releaseInvalid:(value:{customers:Array<{id:string;name:string}>})=>void;
  const invalidCustomers=new Promise<{customers:Array<{id:string;name:string}>}>(resolve=>{releaseInvalid=resolve;});
  let invalidConsumed=0;
  let invalidRejected=0;
  let invalidCreateCalls=0;
  const invalidApi={
    list:async()=>[],
    detail:async()=>fixtureDetail(),
    publishedTypes:async()=>[{id:'solar-type',name:'Solar Service',brand_id:workspaceId,billing_customer_required:true,current_policy_version_id:'solar-policy',missing_mandatory_forms:[],required_forms:[],optional_forms:[]}],
    technicians:async()=>[],
    billingCustomers:async()=>invalidCustomers,
    create:async()=>{invalidCreateCalls++;return{job_id:'unexpected'};},
  };
  await mounted(async({container,window})=>{
    enableDialogInJSDOM(window);
    const open=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Create New Job'));
    assert.ok(open,'authorized operations can open the existing work-order form');
    await act(async()=>{open.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const dialog=container.querySelector<HTMLDialogElement>('dialog');
    assert.ok(dialog,'the existing create dialog is mounted');
    const title=Array.from(dialog.querySelectorAll('label')).find(label=>label.textContent?.includes('Job title'))?.querySelector('input');
    const address=Array.from(dialog.querySelectorAll('label')).find(label=>label.textContent?.includes('Service site address'))?.querySelector('input');
    const submit=dialog.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(title&&address&&submit,'job title, site address and create control are present');
    await act(async()=>{setInputValue(window,title,'Manual workflow work order');setInputValue(window,address,'1 Synthetic Site');});
    assert.equal(submit.disabled,true,'the unverified prefill cannot enable a work-order submission');
    releaseInvalid({customers:[]});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(invalidRejected,1,'an unavailable customer prefill is rejected by the parent workflow');
    assert.equal(invalidConsumed,0,'a rejected prefill is not reported as successfully consumed');
    assert.equal(container.querySelector('dialog'),dialog,'clearing the prefill does not remount and discard the create dialog');
    assert.equal(title.value,'Manual workflow work order','the draft title survives delayed prefill rejection');
    assert.equal(address.value,'1 Synthetic Site','the draft site address survives delayed prefill rejection');
    assert.equal(submit.disabled,true,'invalid customer choices remain fail-closed');
    assert.equal(invalidCreateCalls,0,'no create request is sent with an unverified customer id');
  },{api:invalidApi,screen:'jobs',initialJob:null,initialCustomer,onCustomerSelectionConsumed:()=>{invalidConsumed++;},onCustomerSelectionRejected:()=>{invalidRejected++;}});

  let requestCustomerId:string|undefined;
  let releaseValid:(value:{customers:Array<{id:string;name:string}>})=>void;
  const validCustomers=new Promise<{customers:Array<{id:string;name:string}>}>(resolve=>{releaseValid=resolve;});
  const validApi={
    list:async()=>[],
    detail:async()=>fixtureDetail(),
    publishedTypes:async()=>[{id:'solar-type',name:'Solar Service',brand_id:workspaceId,billing_customer_required:true,current_policy_version_id:'solar-policy',missing_mandatory_forms:[],required_forms:[],optional_forms:[]}],
    technicians:async()=>[],
    billingCustomers:async()=>validCustomers,
    create:async(_workspace:string,_title:string,_type:string,_policy:string,_key:string,_assignee:string|null,_name:string,_address:string,billingCustomerId?:string)=>{requestCustomerId=billingCustomerId;return{job_id:'created-job'};},
  };
  let validConsumed=0;
  let validRejected=0;
  await mounted(async({container,window})=>{
    enableDialogInJSDOM(window);
    const open=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Create New Job'));
    assert.ok(open);
    await act(async()=>{open.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const dialog=container.querySelector<HTMLDialogElement>('dialog');
    assert.ok(dialog);
    const title=Array.from(dialog.querySelectorAll('label')).find(label=>label.textContent?.includes('Job title'))?.querySelector('input');
    const address=Array.from(dialog.querySelectorAll('label')).find(label=>label.textContent?.includes('Service site address'))?.querySelector('input');
    assert.ok(title&&address);
    await act(async()=>{setInputValue(window,title,'Verified handoff job');setInputValue(window,address,'2 Synthetic Site');});
    const submit=dialog.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submit);
    assert.equal(submit.disabled,true,'the create form waits while the authorized billing list is unresolved');
    releaseValid({customers:[{id:initialCustomer.id,name:initialCustomer.name}]});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(submit.disabled,false,'the exact customer is enabled after matching the workspace/brand billing list');
    await act(async()=>{submit.click();await new Promise(resolve=>setTimeout(resolve,0));});
  },{api:validApi,screen:'jobs',initialJob:null,initialCustomer,onCustomerSelectionConsumed:()=>{validConsumed++;},onCustomerSelectionRejected:()=>{validRejected++;}});
  assert.equal(requestCustomerId,initialCustomer.id,'the existing create API receives the verified billing_customer_id');
  assert.equal(validConsumed,1,'successful work-order creation emits the prefill-consumed event');
  assert.equal(validRejected,0,'the verified customer is not rejected');
});

test('repeatable answers render accessible responsive rows and save edited rows in order',async()=>{
  const detail=fixtureDetail();
  const requirement=detail.requirements[0];
  requirement.title='Repeatable inspection';
  requirement.fields=[{key:'server_job_title',label:'Job title',type:'READONLY_AUTOFILL'},
    {key:'server_site_address',label:'Site address',type:'READONLY_AUTOFILL'},
    {key:'server_technician',label:'Technician',type:'READONLY_AUTOFILL'},
    {key:'items',label:'Inspection items',type:'REPEATABLE_TABLE',validation:{max_rows:5,columns:[
    {key:'location',label:'Location',type:'TEXT'},
  ]}}];
  requirement.answers={server_job_title:'Trusted value from saved server answers',items:[{location:'First'},{location:'Second'}]};
  (requirement as Requirement & {autofill_preview?:Record<string,string|null>}).autofill_preview={
    server_job_title:'Newer preview must not replace the saved answer',server_site_address:'Preview-only site address',
  };
  let savedAnswers:Record<string,unknown>|undefined;
  const api={list:async()=>[detail.job],detail:async()=>detail,save:async(_job:Job,_r:Requirement,answers:Record<string,unknown>)=>{
    savedAnswers=answers;
    requirement.answers=answers;
    requirement.answer_version++;
  }};
  await mounted(async({container,window})=>{
    const serverValue=container.querySelector<HTMLInputElement>('#cw-field-server_job_title');
    assert.ok(serverValue,'saved read-only autofill is displayed when the form opens');
    assert.equal(serverValue!.value,'Trusted value from saved server answers');
    assert.equal(serverValue!.readOnly,true);
    assert.equal(serverValue!.disabled,true,'the browser cannot edit trusted server autofill');
    const previewValue=container.querySelector<HTMLInputElement>('#cw-field-server_site_address');
    assert.ok(previewValue,'a server preview can be displayed before the field has a saved answer');
    assert.equal(previewValue!.value,'Preview-only site address');
    assert.equal(previewValue!.readOnly,true);
    assert.equal(previewValue!.disabled,true);
    const missingPreview=container.querySelector<HTMLInputElement>('#cw-field-server_technician');
    assert.ok(missingPreview);
    assert.equal(missingPreview!.value,'','without saved value or preview, stale session values are ignored');
    const table=container.querySelector('table');assert.ok(table,'desktop editor renders a semantic table');
    assert.equal(table.querySelector('caption')?.textContent,'Inspection items');
    assert.deepEqual(Array.from(table.querySelectorAll('thead th')).map(cell=>cell.textContent?.trim()),['Row','Location','Actions']);
    assert.equal(table.querySelector('thead th[scope="col"]')?.textContent?.trim(),'Row');
    assert.equal(table.querySelector('tbody th[scope="row"]')?.textContent?.trim(),'Row 1');
    assert.ok(container.querySelector('.md\\:hidden'),'mobile editor markup is present');
    assert.equal(container.querySelectorAll('.md\\:hidden fieldset').length,2,'mobile editor has one stacked fieldset per row');
    const controls=Array.from(container.querySelectorAll<HTMLInputElement>('input[id^="cw-field-items-"]'));
    assert.equal(controls.length,4,'desktop and mobile each render both row controls');
    assert.equal(new Set(controls.map(control=>control.id)).size,controls.length,'responsive control IDs are unique');

    const second=container.querySelector<HTMLInputElement>('#cw-field-items-desktop-1-location');assert.ok(second);
    await act(async()=>{setInputValue(window,second!,'Edited second');await Promise.resolve();});
    const stored=JSON.parse(window.sessionStorage.getItem(draftKey)??'{}') as {answers?:Record<string,unknown>};
    const localDraft=stored.answers??stored as Record<string,unknown>;
    assert.equal(localDraft.server_site_address,'Stale site from browser','display-only preview does not overwrite stale browser draft data');
    const add=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Add row');assert.ok(add);
    await act(async()=>{add!.click();await Promise.resolve();});
    assert.equal(container.querySelectorAll('.md\\:hidden fieldset').length,3,'adding a row updates the mobile stack');
    const third=container.querySelector<HTMLInputElement>('#cw-field-items-desktop-2-location');assert.ok(third);
    await act(async()=>{setInputValue(window,third!,'Third');await Promise.resolve();});
    const remove=Array.from(table.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Remove row 1');assert.ok(remove);
    await act(async()=>{remove!.click();await Promise.resolve();});
    assert.deepEqual(Array.from(container.querySelectorAll<HTMLInputElement>('input[id^="cw-field-items-desktop-"]')).map(input=>input.value),['Edited second','Third']);
    assert.equal(container.querySelectorAll('.md\\:hidden fieldset').length,2,'removing a row updates the mobile stack');

    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save&&!save.disabled);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(savedAnswers,{items:[{location:'Edited second'},{location:'Third'}]},'saved repeatable answers retain the edited values and row order');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraft:{server_job_title:'Stale browser value',server_site_address:'Stale site from browser',server_technician:'Stale technician from browser',items:[{location:'First'},{location:'Second'}]}});

  const signed=fixtureDetail();
  const signedRequirement=signed.requirements[0];
  signedRequirement.fields=[{key:'signed_title',label:'Signed title',type:'READONLY_AUTOFILL'}];
  signedRequirement.answers={signed_title:'Mutable saved answer'};
  signedRequirement.signed_digest='signed-snapshot';
  (signedRequirement as Requirement & {autofill_preview?:Record<string,string|null>}).autofill_preview={signed_title:'Later live preview'};
  (signedRequirement as Requirement & {signed_autofill_snapshot?:Record<string,string|null>}).signed_autofill_snapshot={signed_title:'Attested snapshot value'};
  await mounted(async({container})=>{
    const signedValue=container.querySelector<HTMLInputElement>('#cw-field-signed_title');
    assert.ok(signedValue);
    assert.equal(signedValue!.value,'Attested snapshot value','signed display uses the verified attested snapshot rather than mutable answers or live preview');
    assert.equal(signedValue!.disabled,true,'signed answers remain locked');
  },{api:{list:async()=>[signed.job],detail:async()=>signed},initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraft:{signed_title:'Stale signed browser value'}});

  delete (signedRequirement as Requirement & {signed_autofill_snapshot?:Record<string,string|null>}).signed_autofill_snapshot;
  await mounted(async({container})=>{
    const signedValue=container.querySelector<HTMLInputElement>('#cw-field-signed_title');
    assert.ok(signedValue);
    assert.equal(signedValue!.value,'','signed autofill fails closed without a verified snapshot map');
  },{api:{list:async()=>[signed.job],detail:async()=>signed},initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraft:{signed_title:'Stale signed browser value'}});

  (signedRequirement as Requirement & {signed_autofill_snapshot?:unknown}).signed_autofill_snapshot={signed_title:42};
  await mounted(async({container})=>{
    const signedValue=container.querySelector<HTMLInputElement>('#cw-field-signed_title');
    assert.ok(signedValue);
    assert.equal(signedValue!.value,'','malformed signed map values are rejected instead of stringified');
  },{api:{list:async()=>[signed.job],detail:async()=>signed},initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraft:{signed_title:'Stale signed browser value'}});
});

test('signing announces progress and confirms success in a live status region',async()=>{
  const pending=deferred<unknown>();
  const api={list:async()=>[fixtureDetail().job],detail:async()=>fixtureDetail(),sign:()=>pending.promise};
  await mounted(async({container,window})=>{
    const confirmation=container.querySelector<HTMLInputElement>('input[type="checkbox"]');assert.ok(confirmation);
    await act(async()=>confirmation!.click());
    const sign=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign current version');
    assert.ok(sign&&!sign.disabled);
    await act(async()=>sign!.click());
    const status=container.querySelector('[role="status"]');
    assert.match(status?.textContent??'',/Signing the current form version/);
    assert.equal(sign!.disabled,true,'the sign action cannot be submitted again while signing is pending');
    await act(async()=>{pending.resolve({});await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[role="status"]')?.textContent??'',/Form signed/);
  },{api});
});

test('unverified trusted autofill blocker enables explicit re-save but never auto-signs',async()=>{
  const detail=fixtureDetail();
  const requirement=detail.requirements[0];
  requirement.fields=[{key:'result',label:'Inspection result',type:'TEXT',required:true},
    {key:'job_title',label:'Job title',type:'READONLY_AUTOFILL'}];
  requirement.answers={result:'Pass',job_title:'Previously saved job title'};
  let signCalls=0;let saved:Record<string,unknown>|undefined;
  const api={list:async()=>[detail.job],detail:async()=>detail,
    sign:async()=>{signCalls++;throw new JobError(422,{blockers:[{code:'UNVERIFIED_ANSWER',occurrence_key:occurrenceKey,field:'job_title'}]});},
    save:async(_job:Job,_r:Requirement,answers:Record<string,unknown>)=>{saved=answers;requirement.answers={...answers,job_title:'Current trusted job title'};requirement.answer_version++;}};
  await mounted(async({container})=>{
    const confirm=container.querySelector<HTMLInputElement>('input[type="checkbox"]');assert.ok(confirm);
    await act(async()=>confirm!.click());
    const sign=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign current version');assert.ok(sign&&!sign.disabled);
    await act(async()=>{sign!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(signCalls,1,'the sign click reaches the server sign operation');
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/request could not be confirmed/i);
    assert.match(container.textContent??'',/trusted job details changed since these answers were saved/);
    const resave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save current answers again');
    assert.ok(resave&&!resave.disabled,'explicit refresh save is available even when editable answers are unchanged');
    await act(async()=>{resave!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(saved,{result:'Pass'},'re-save sends the same editable answers and excludes read-only autofill');
    assert.equal(signCalls,1,'re-save does not issue a second sign request');
    const newConfirmation=container.querySelector<HTMLInputElement>('input[type="checkbox"]');assert.ok(newConfirmation);
    assert.equal(newConfirmation!.checked,false,'the refreshed answer version requires a fresh confirmation');
    const refreshedSign=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign current version');
    assert.ok(refreshedSign?.disabled,'signing stays disabled until the user reconfirms');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey});
});

async function causeRecentSignIn(container:HTMLDivElement,window:JSDOM['window']){
  const confirmation=container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(confirmation,'signing confirmation is rendered');
  await act(async()=>{confirmation!.click();});
  const sign=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign current version');
  assert.ok(sign&&!sign.disabled,'the eligible saved form can be submitted for signing');
  await act(async()=>{sign!.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.ok(container.textContent?.includes('RECENT_SIGN_IN_REQUIRED')||container.textContent?.includes('Sign in again'),
    'the Worker recent-sign-in blocker exposes re-authentication');
  void window;
}

function setTextareaValue(window:JSDOM['window'],textarea:HTMLTextAreaElement,value:string){
  const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value')?.set;
  setter?.call(textarea,value);
  const propsKey=Object.keys(textarea).find(key=>key.startsWith('__reactProps$'));
  const props=propsKey?(textarea as any)[propsKey] as {onChange?:(event:{target:{value:string}})=>void}:undefined;
  if(props?.onChange)props.onChange({target:{value}});
  else textarea.dispatchEvent(new window.Event('input',{bubbles:true}));
}

function setInputValue(window:JSDOM['window'],input:HTMLInputElement,value:string){
  const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')?.set;
  setter?.call(input,value);
  const propsKey=Object.keys(input).find(key=>key.startsWith('__reactProps$'));
  const props=propsKey?(input as any)[propsKey] as {onChange?:(event:{target:{value:string}})=>void}:undefined;
  if(props?.onChange)props.onChange({target:{value}});
  else input.dispatchEvent(new window.Event('input',{bubbles:true}));
}

function deferred<T>(){
  let resolve!:(value:T)=>void, reject!:(reason?:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}

test('a failed background list request preserves a loaded form and draft while offline writes stay disabled',async()=>{
  const pendingList=deferred<Job[]>();let listCalls=0;
  const api={list:()=>++listCalls===1?pendingList.promise:Promise.resolve([fixtureDetail().job]),detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer,'the selected form is mounted before the background request fails');
    await act(async()=>{setInputValue(window,answer!,'Offline draft kept in this tab');await Promise.resolve();});
    assert.equal(window.sessionStorage.getItem('cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey])),JSON.stringify({__cabms_draft:true,base_answer_version:1,answers:{result:'Offline draft kept in this tab'}}));
    Object.defineProperty(window.navigator,'onLine',{configurable:true,get:()=>false});
    await act(async()=>{window.dispatchEvent(new window.Event('offline'));pendingList.reject(new Error('Failed to fetch'));await Promise.resolve();});
    assert.match(container.textContent??'',/Offline\. Draft answers can be edited/);
    assert.equal(container.querySelector('h2')?.textContent,'Form answers','a failed jobs-list request must not unmount the selected form');
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Offline draft kept in this tab');
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');
    assert.ok(save);assert.equal(save!.disabled,true,'offline server writes remain disabled');
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/Failed to fetch/);
    Object.defineProperty(window.navigator,'onLine',{configurable:true,get:()=>true});
    await act(async()=>{window.dispatchEvent(new window.Event('online'));await Promise.resolve();});
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Retry load');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(listCalls,2,'Retry load retries the list request after reconnection');
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Offline draft kept in this tab','list recovery retains the unsaved same-context draft');
    const reconnectedSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');
    assert.ok(reconnectedSave&&!reconnectedSave.disabled,'saving becomes available again only after reconnecting');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey});
});

test('Retry detail reissues a failed selected-job request',async()=>{
  let detailCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>{if(++detailCalls===1)throw new Error('detail unavailable');return fixtureDetail();}};
  await mounted(async({container})=>{
    assert.equal(detailCalls,1);
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/detail unavailable/);
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Retry detail');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'detail retry must invoke JobsClient.detail again');
    const open=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('TCA1 inspection'));assert.ok(open);
    await act(async()=>open!.click());
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Saved answer');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId}});
});

test('post-mutation refresh from a prior actor cannot replace the newly active actor detail',async()=>{
  const staleRefresh=deferred<Detail>();let detailCalls=0;
  const cctvJobId='job-cctv-fixture';
  const api={list:async(workspace:string)=>{const detail=fixtureDetail();detail.job.workspace_id=workspace;if(workspace==='cctv')detail.job.id=cctvJobId;return [detail.job];},detail:async(workspace:string,id:string)=>{
    const call=++detailCalls;
    if(call===2)return staleRefresh.promise;
    const detail=fixtureDetail();
    detail.job.workspace_id=workspace;detail.job.id=id;
    if(workspace==='cctv')detail.job.title='Current actor CCTV job';
    return detail;
  },save:async()=>{}};
  await mounted(async({root,container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Old actor unsaved response');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await Promise.resolve();});
    assert.equal(detailCalls,2,'the mutation has begun its post-save detail refresh');
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId:'different-account',initialJob:{workspace_id:'cctv',id:cctvJobId},
      initialOccurrenceKey:occurrenceKey,api:api as any,memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'},{workspace_id:'cctv',name:'CCTV',role:'owner_admin'}],
      screen:'compliance',activeWorkspace:'cctv',onJobs:()=>{},onLogin:async()=>{},isCurrentActor:()=>true})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    const workOrder=container.querySelector<HTMLSelectElement>('#compliance-work-order');assert.ok(workOrder);
    await act(async()=>{workOrder!.value=cctvJobId;workOrder!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,3,'the new actor/workspace/job loads its own authorized detail');
    assert.match(container.textContent??'',/Current actor CCTV job/);
    const openCurrentForm=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('TCA1 inspection'));assert.ok(openCurrentForm);
    await act(async()=>openCurrentForm!.click());
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Saved answer','the prior actor draft is not reused');
    const oldResponse=fixtureDetail();oldResponse.job.title='Stale old actor job';
    await act(async()=>{staleRefresh.resolve(oldResponse);await Promise.resolve();});
    assert.doesNotMatch(container.textContent??'',/Stale old actor job|Old actor unsaved response/,
      'an old post-mutation response cannot replace or leak into the new actor context');
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Saved answer');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey});
});

test('a same-context list refresh failure preserves the mounted directory row',async()=>{
  const rowJob=fixtureDetail().job;
  const api={list:async()=>[rowJob],detail:async()=>fixtureDetail()};
  await mounted(async({root,container,window})=>{
    const row=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(row,'the loaded directory row is mounted');
    const failingApi={list:async()=>{throw new Error('same-context refresh failed');},detail:api.detail};
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId,api:failingApi as any,memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}],
      screen:'jobs',activeWorkspace:workspaceId,onJobs:()=>{},onLogin:async()=>{}})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/same-context refresh failed/);
    assert.equal(container.querySelector('aside[aria-label="Job directory"] button.cw-row'),row,
      'a same-context refresh error must retain the existing DOM row rather than unmounting the directory');
    assert.equal(row!.isConnected,true);
  },{api,initialJob:null,screen:'jobs'});
});

test('a post-mutation server page replaces an older pending same-context list response',async()=>{
  const pendingList=deferred<Job[]>();let listCalls=0,detailCalls=0;
  const original=fixtureDetail();original.job.title='Original row title';
  const initialApi={list:async()=>{listCalls++;return [original.job];},detail:async()=>original};
  await mounted(async({root,container,window})=>{
    const row=container.querySelector<HTMLButtonElement>('button.cw-row');assert.ok(row,container.textContent??'');
    const pendingApi={list:async()=>{listCalls++;if(listCalls===2)return pendingList.promise;const fresh=fixtureDetail().job;fresh.title='Fresh mutation detail';const other=fixtureDetail().job;other.id='other-job-fixture';other.title='Other row from refreshed list';return [fresh,other];},detail:async()=>{
      const call=++detailCalls;
      const detail=fixtureDetail();
      detail.job.title=call===1?'Pre-mutation detail':'Fresh mutation detail';
      return detail;
    },save:async()=>{}};
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
      api:pendingApi as any,memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}],screen:'jobs',activeWorkspace:workspaceId,
      onJobs:()=>{},onLogin:async()=>{}})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(listCalls,2,'a same-context background list refresh is pending');
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Saved mutation answer');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'the mutation-triggered detail refresh has completed');
    assert.equal(listCalls,3,'the mutation starts a fresh server list request even while an older request is pending');
    assert.match(row!.textContent??'',/Fresh mutation detail/,'the mutation detail refresh updates the selected job row');
    const stale=fixtureDetail().job;stale.title='Stale list response';
    const other=fixtureDetail().job;other.id='other-job-fixture';other.title='Other row from refreshed list';
    await act(async()=>{pendingList.resolve([stale,other]);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(container.querySelector('aside[aria-label="Job directory"] button.cw-row'),row);
    assert.match(row!.textContent??'',/Fresh mutation detail/);
    assert.doesNotMatch(row!.textContent??'',/Stale list response/,
      'a list request started before the mutation refresh cannot overwrite the newer server page');
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/Other row from refreshed list/,
      'the mutation override merges with, rather than replaces, other rows from the list response');
  },{api:initialApi,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('an initial pending list cannot overwrite the post-mutation server page',async()=>{
  const pendingList=deferred<Job[]>();let listCalls=0,detailCalls=0;
  const api={list:async()=>++listCalls===1?pendingList.promise:Promise.resolve([{...fixtureDetail().job,title:'Fresh job after mutation'}]),detail:async()=>{
    const detail=fixtureDetail();
    if(++detailCalls>1)detail.job.title='Fresh job after mutation';
    return detail;
  },save:async()=>{}};
  await mounted(async({container,window})=>{
    assert.match(container.textContent??'',/Loading jobs and compliance records/,
      'the original pending list still reports its initial loading state');
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Edited while the list was pending');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'the mutation refresh completed while the initial list request remains pending');
    const stale=fixtureDetail().job;stale.title='Stale initial list snapshot';
    pendingList.resolve([stale]);
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    const row=container.querySelector('aside[aria-label="Job directory"] button.cw-row');assert.ok(row);
    assert.match(row!.textContent??'',/Fresh job after mutation/);
    assert.doesNotMatch(row!.textContent??'',/Stale initial list snapshot/);
    assert.equal(listCalls,2,'the post-mutation list request is independent of the older initial request');
    assert.doesNotMatch(container.textContent??'',/Loading jobs and compliance records/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},screen:'jobs'});
});

test('an initial pending list rejection after mutation cannot hide the newer server refresh',async()=>{
  const pendingList=deferred<Job[]>();let listCalls=0,detailCalls=0;
  const refreshed=fixtureDetail().job;refreshed.title='Fresh job after mutation';
  const api={list:()=>{const call=++listCalls;if(call===1)return pendingList.promise;if(call===2)return Promise.reject(new Error('current list failed after mutation'));return Promise.resolve([refreshed]);},detail:async()=>{
    const detail=fixtureDetail();
    if(++detailCalls>1)detail.job.title='Fresh job after mutation';
    return detail;
  },save:async()=>{}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Edited while the list was pending');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2);
    pendingList.reject(new Error('initial list failed after mutation'));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/current list failed after mutation/);
    assert.doesNotMatch(container.querySelector('[role="alert"]')?.textContent??'',/initial list failed after mutation/,
      'the superseded pre-mutation list error cannot replace the current failure');
    assert.ok(Array.from(container.querySelectorAll<HTMLButtonElement>('button')).some(button=>button.textContent?.trim()==='Retry load'));
    assert.equal(listCalls,2,'the post-mutation request is independent of the older request');
    assert.doesNotMatch(container.textContent??'',/Loading jobs and compliance records/,
      'the failed initial list request must settle instead of leaving a permanent spinner');
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Retry load');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(listCalls,3);
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/Fresh job after mutation/);
    assert.doesNotMatch(container.textContent??'',/Loading jobs and compliance records/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('selected-business jobs use numbered server pages, server search/filter, and retain page on detail return',async()=>{
  const calls:Array<{workspace:string;options:any}>=[];
  const first={...fixtureDetail().job,title:'First page pump'};
  const second={...fixtureDetail().job,id:'job-page-two',title:'Second page pump'};
  const idOnly={...fixtureDetail().job,id:'job-id-only-match',title:'A title with no query token'};
  const api={list:async()=>[first],listPage:async(workspace:string,options:any)=>{
    calls.push({workspace,options});
    if(options.q==='job-id-only-match')return {jobs:[idOnly],page:options.page,page_size:10,total_count:1,total_pages:1};
    return {jobs:[options.page===2?second:first],page:options.page,page_size:10,total_count:21,total_pages:3};
  },detail:async(_workspace:string,id:string)=>{const d=fixtureDetail();if(id===second.id){d.job.id=second.id;d.job.title=second.title;}return d;}};
  await mounted(async({container,window})=>{
    Object.defineProperty(window,'innerWidth',{configurable:true,value:800});
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value=workspaceId;business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.page,1);
    assert.equal(calls.at(-1)?.options.pageSize,10);
    assert.equal(container.querySelector('[aria-label="Page 1"]')?.getAttribute('aria-current'),'page');

    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(search);
    await act(async()=>{setInputValue(window,search!,' pump ');await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.q,'pump');
    assert.equal(calls.at(-1)?.options.status,'OPEN');
    assert.equal(calls.at(-1)?.options.page,1,'search restarts at the first numbered page');

    await act(async()=>{setInputValue(window,search!,'job-id-only-match');await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.q,'job-id-only-match');
    assert.equal(calls.at(-1)?.options.status,'OPEN','the selected status is sent to the server');
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/A title with no query token/,
      'an ID-only server match remains visible even when its projected fields do not contain the query');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1.*1 jobs/,
      'the pager announces the server-returned matching total');

    await act(async()=>{setInputValue(window,search!,'pump');await new Promise(resolve=>setTimeout(resolve,0));});
    const pageTwo=container.querySelector<HTMLButtonElement>('button[aria-label="Page 2"]');assert.ok(pageTwo);
    await act(async()=>{pageTwo!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.page,2);
    const row=Array.from(container.querySelectorAll<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row')).find(button=>button.textContent?.includes('Second page pump'));assert.ok(row);
    await act(async()=>{row!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Job breadcrumb"] button')).find(button=>button.textContent?.includes('Jobs & Operations'));assert.ok(back);
    await act(async()=>{back!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(container.querySelector('button[aria-label="Page 2"]')?.getAttribute('aria-current'),'page','detail return retains the current page');
    assert.equal(calls.at(-1)?.options.page,2,'opening and returning to detail does not refetch another page');
  },{api,screen:'jobs',initialJob:null});
});

test('all-business jobs use one global numbered request and render authorized cross-workspace rows',async()=>{
  const solar={...fixtureDetail().job,id:'global-solar-job',workspace_id:'solarcell',title:'Solarcell global row'};
  const cctv={...fixtureDetail().job,id:'global-cctv-job',workspace_id:'cctv',title:'CCTV global row'};
  const outsider={...fixtureDetail().job,id:'global-outsider-job',workspace_id:'not-a-membership',title:'Must not render'};
  const calls:Array<any>=[];
  const api={list:async()=>[],listPage:async()=>{throw new Error('workspace page endpoint should not be used for All Businesses');},
    listAllPage:async(options:any)=>{calls.push(options);return {jobs:[solar,cctv,outsider],page:options.page,page_size:10,total_count:2,total_pages:1};},
    detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    Object.defineProperty(window,'innerWidth',{configurable:true,value:800});
    const directory=container.querySelector('aside[aria-label="Job directory"]');assert.ok(directory);
    assert.match(directory.textContent??'',/Solarcell global row/);
    assert.match(directory.textContent??'',/CCTV global row/,'one global page includes jobs across authorized workspaces');
    assert.doesNotMatch(directory.textContent??'',/Must not render/,'the UI still drops any row outside the current membership scope');
    assert.deepEqual(calls,[{page:1,pageSize:10,q:'',status:'OPEN',includeArchived:false}]);
    assert.ok(container.querySelector('[data-testid="job-pagination"]'));
  },{api,screen:'jobs',initialJob:null,memberships:[
    {workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'},
    {workspace_id:'cctv',name:'CCTV',role:'office_staff'},
  ]});
});

test('global pagination clamps after shrinking totals, resets for server filters, and normalizes zero results',async()=>{
  const memberships=[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'},{workspace_id:'cctv',name:'CCTV',role:'office_staff'}];
  const row=(id:string,title:string,status='OPEN'):Job=>({...fixtureDetail().job,id,workspace_id:id.includes('cctv')?'cctv':'solarcell',title,status});
  const fullPage=row('global-page-three','Global page result');
  const secondPage=row('global-page-two','Second global page');
  const cancelled=row('global-cancelled-page-one','Cancelled global row','CANCELLED');
  const makeApi=(mode:'full'|'shrunk'|'empty')=>{
    const calls:Array<any>=[];
    const api={list:async()=>[],listPage:async()=>{throw new Error('All Businesses must use the global endpoint');},
      listAllPage:async(options:any)=>{
        calls.push(options);
        if(mode==='empty')return {jobs:[],page:options.page,page_size:10,total_count:0,total_pages:0};
        if(mode==='shrunk'&&options.status==='CANCELLED')return {jobs:[cancelled],page:options.page,page_size:10,total_count:15,total_pages:2};
        if(mode==='shrunk'&&options.page===3)return {jobs:[],page:3,page_size:10,total_count:11,total_pages:2};
        return {jobs:[options.page===1&&options.status==='CANCELLED'?cancelled:options.page===2?secondPage:fullPage],page:options.page,page_size:10,total_count:mode==='full'?21:11,total_pages:mode==='full'?3:2};
      },detail:async()=>fixtureDetail()};
    return {api,calls};
  };
  const initial=makeApi('full');
  await mounted(async({root,container,window})=>{
    Object.defineProperty(window,'innerWidth',{configurable:true,value:800});
    const rerender=(api:unknown)=>root.render(React.createElement(ComplianceWork,{actorId,initialJob:undefined,api:api as any,memberships,
      screen:'jobs',activeWorkspace:workspaceId,onJobs:()=>{},onLogin:async()=>{}}));
    const pageThree=container.querySelector<HTMLButtonElement>('button[aria-label="Page 3"]');assert.ok(pageThree);
    await act(async()=>{pageThree!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(initial.calls.at(-1)?.page,3);
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 3 of 3/);

    const shrinking=makeApi('shrunk');
    await act(async()=>{rerender(shrinking.api);await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(shrinking.calls.map(call=>call.page),[3,2],'an out-of-range response is discarded and the clamped page is re-requested');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 2 of 2/);
    assert.doesNotMatch(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 3 of 2/);
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/Second global page/);

    const status=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');assert.ok(status);
    await act(async()=>{status!.value='CANCELLED';status!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(shrinking.calls.at(-1)?.page,1,'changing a server filter resets to page one');
    assert.equal(shrinking.calls.at(-1)?.status,'CANCELLED');
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/Cancelled global row/);

    const pageTwo=container.querySelector<HTMLButtonElement>('button[aria-label="Page 2"]');assert.ok(pageTwo);
    await act(async()=>{pageTwo!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(shrinking.calls.at(-1)?.page,2);
    const empty=makeApi('empty');
    await act(async()=>{rerender(empty.api);await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(empty.calls.map(call=>call.page),[2,1],'a zero-result count clamps to page one and performs a fresh request');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1.*0 jobs/);
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/No jobs match/);
  },{api:initial.api,screen:'jobs',initialJob:null,memberships});
});

test('late global page metadata cannot clamp a newer workspace page after a scope switch',async()=>{
  const pendingGlobal=deferred<{jobs:Job[];page:number;page_size:number;total_count:number;total_pages:number}>();
  const calls:Array<{scope:string;page:number}>=[];
  const globalJob={...fixtureDetail().job,id:'global-race-job',title:'Global race row'};
  const workspaceJob={...fixtureDetail().job,id:'workspace-race-job',title:'Workspace race row'};
  const api={list:async()=>[],
    listAllPage:async(options:any)=>{calls.push({scope:'all',page:options.page});return options.page===3?pendingGlobal.promise:{jobs:[globalJob],page:options.page,page_size:10,total_count:30,total_pages:3};},
    listPage:async(_workspace:string,options:any)=>{calls.push({scope:'workspace',page:options.page});return {jobs:[workspaceJob],page:options.page,page_size:10,total_count:30,total_pages:3};},
    detail:async()=>fixtureDetail()};
  const memberships=[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'},{workspace_id:'cctv',name:'CCTV',role:'office_staff'}];
  await mounted(async({container,window})=>{
    Object.defineProperty(window,'innerWidth',{configurable:true,value:800});
    const globalPageThree=container.querySelector<HTMLButtonElement>('button[aria-label="Page 3"]');assert.ok(globalPageThree);
    await act(async()=>{globalPageThree!.click();await Promise.resolve();});
    assert.deepEqual(calls.at(-1),{scope:'all',page:3});
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value='solarcell';business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    const workspacePageTwo=container.querySelector<HTMLButtonElement>('button[aria-label="Page 2"]');assert.ok(workspacePageTwo);
    await act(async()=>{workspacePageTwo!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(calls.at(-1),{scope:'workspace',page:2});
    await act(async()=>{pendingGlobal.resolve({jobs:[],page:3,page_size:10,total_count:1,total_pages:1});await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(container.querySelector('button[aria-label="Page 2"]')?.getAttribute('aria-current'),'page',
      'stale global totals cannot clamp the current workspace page');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 2 of 3/);
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/Workspace race row/);
  },{api,screen:'jobs',initialJob:null,memberships});
});

test('customer phone and email appear above job actions only for authorized non-technicians',async()=>{
  const detail=fixtureDetail();
  detail.customer_contact={contact_person:'Avery Customer',email:'avery@example.test',phone:'+61 400 123 456'};
  const api={list:async()=>[detail.job],detail:async()=>detail};
  await mounted(async({container})=>{
    const returnToJob=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');assert.ok(returnToJob);
    await act(async()=>returnToJob!.click());
    const contact=container.querySelector<HTMLElement>('[aria-label="Customer contact"]');assert.ok(contact,container.textContent??'');
    assert.equal(contact.querySelector('a[href="mailto:avery@example.test"]')?.textContent,'avery@example.test');
    assert.equal(contact.querySelector('a[href="tel:+61400123456"]')?.textContent,'+61 400 123 456');
    const actions=container.querySelector('[aria-label="Job actions"]');assert.ok(actions);
    assert.ok(contact.compareDocumentPosition(actions)&4,'contact is placed before job actions');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},screen:'jobs'});
  await mounted(async({container})=>{
    assert.equal(container.querySelector('[aria-label="Customer contact"]'),null,'technicians do not receive contact details');
    assert.equal(container.textContent?.includes('avery@example.test'),false);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},screen:'jobs',memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'technician'}]});
  const noContact=fixtureDetail();noContact.customer_contact=null;
  await mounted(async({container})=>{
    const returnToJob=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');assert.ok(returnToJob);
    await act(async()=>returnToJob!.click());
    assert.equal(container.querySelector('[aria-label="Customer contact"]'),null,'a null contact is handled without an empty contact panel');
  },{api:{list:async()=>[noContact.job],detail:async()=>noContact},initialJob:{workspace_id:workspaceId,id:jobId},screen:'jobs'});
});

test('a mutation response from context A is rejected after an A-to-B-to-A switch',async()=>{
  const staleRefresh=deferred<Detail>();let detailCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>{
    const call=++detailCalls;
    if(call===2)return staleRefresh.promise;
    const detail=fixtureDetail();
    if(call===3)detail.job.title='Context B snapshot';
    if(call===4)detail.job.title='Context A after return';
    return detail;
  },save:async()=>{}};
  const memberships=[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}];
  const onResumeResolved=()=>{},onJobs=()=>{},onLogin=async()=>{},isCurrentActor=()=>true;
  const renderActor=(root:ReturnType<typeof createRoot>,actor:string)=>root.render(React.createElement(ComplianceWork,{actorId:actor,
    initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,api:api as any,memberships,
    screen:'compliance',activeWorkspace:workspaceId,onJobs,onLogin,onResumeResolved,isCurrentActor}));
  await mounted(async({root,container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'A-context mutation');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await Promise.resolve();});
    assert.equal(detailCalls,2,'the A-context post-mutation refresh is pending');
    await act(async()=>{renderActor(root,'actor-B');await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,3);
    await act(async()=>{renderActor(root,actorId);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,4);
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Back to job'));assert.ok(back);
    await act(async()=>back!.click());
    assert.match(container.textContent??'',/Context A after return/);
    const stale=fixtureDetail();stale.job.title='Stale context A mutation response';
    await act(async()=>{staleRefresh.resolve(stale);await Promise.resolve();});
    assert.match(container.textContent??'',/Context A after return/);
    assert.doesNotMatch(container.textContent??'',/Stale context A mutation response/,
      'string equality after returning to A cannot authorize an old response from the first A generation');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,onResumeResolved});
});

test('an older same-context post-mutation refresh cannot overwrite a newer response',async()=>{
  const olderRefresh=deferred<Detail>();let detailCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>{
    const call=++detailCalls;
    if(call===2)return olderRefresh.promise;
    const detail=fixtureDetail();
    if(call===3)detail.job.title='Same-context reload';
    if(call===4)detail.job.title='Newest same-context response';
    return detail;
  },save:async()=>{}};
  const onResumeResolved=()=>{},onJobs=()=>{},onLogin=async()=>{},isCurrentActor=()=>true;
  const render=(root:ReturnType<typeof createRoot>,screen:'dashboard'|'compliance')=>root.render(React.createElement(ComplianceWork,{actorId,
    initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,api:api as any,
    memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}],screen,activeWorkspace:workspaceId,onJobs,onLogin,onResumeResolved,isCurrentActor}));
  await mounted(async({root,container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'First mutation');await Promise.resolve();});
    const firstSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(firstSave);
    await act(async()=>{firstSave!.click();await Promise.resolve();});
    assert.equal(detailCalls,2,'the older mutation refresh is pending');
    await act(async()=>render(root,'dashboard'));
    await act(async()=>render(root,'compliance'));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,3,'returning to the same context performs a newer detail request');
    const currentAnswer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(currentAnswer);
    await act(async()=>{setInputValue(window,currentAnswer!,'Second mutation');await Promise.resolve();});
    const secondSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(secondSave);
    await act(async()=>{secondSave!.click();await Promise.resolve();});
    assert.equal(detailCalls,4,'a newer post-mutation refresh is in flight');
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Back to job'));assert.ok(back);
    await act(async()=>back!.click());
    assert.match(container.textContent??'',/Newest same-context response/);
    const stale=fixtureDetail();stale.job.title='Older same-context response';
    await act(async()=>{olderRefresh.resolve(stale);await Promise.resolve();});
    assert.match(container.textContent??'',/Newest same-context response/);
    assert.doesNotMatch(container.textContent??'',/Older same-context response/,
      'a lower request generation cannot overwrite the newer same-context result');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,onResumeResolved});
});

test('a selected detail refresh is not invalidated by an unrelated list-only archive change',async()=>{
  const pending=deferred<Detail>();let detailCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>++detailCalls===1?fixtureDetail():pending.promise,save:async()=>{}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Updated answer');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await Promise.resolve();});
    assert.equal(detailCalls,2,'post-save detail refresh is pending');
    assert.equal(detailCalls,2,'post-save detail refresh is pending');
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archived);
    await act(async()=>{archived!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const fresh=fixtureDetail();fresh.job.title='Fresh selected detail despite list refresh';
    await act(async()=>{pending.resolve(fresh);await Promise.resolve();});
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');assert.ok(back);
    await act(async()=>back!.click());
    assert.match(container.textContent??'',/Fresh selected detail despite list refresh/,
      'a changed list query must not discard a detail response still authorized for the selected job');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('a delayed older detail snapshot cannot replace a newer mutation-refreshed list row',async()=>{
  const delayedDetail=deferred<Detail>();let listCalls=0,detailCalls=0;
  const newer=fixtureDetail().job;newer.version=5;newer.title='Newest server list row';
  const fullV5=fixtureDetail();fullV5.job.version=5;fullV5.job.title='Newest server list row';fullV5.requirements[0]!.title='Version five full-detail requirement';
  const api={list:async()=>++listCalls===1?[fixtureDetail().job]:[newer],detail:async()=>{
    if(++detailCalls===1)return fixtureDetail();
    if(detailCalls===2){const older=fixtureDetail();older.job.version=4;older.job.title='Older delayed detail';return delayedDetail.promise;}
    return fullV5;
  },save:async()=>{}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Mutation answer');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await Promise.resolve();});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(listCalls,2,'mutation starts and completes a fresh server list while detail is still pending');
    const row=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(row);
    assert.match(row!.textContent??'',/Newest server list row/);
    const older=fixtureDetail();older.job.version=4;older.job.title='Older delayed detail';
    await act(async()=>{delayedDetail.resolve(older);await Promise.resolve();});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,3,'an older full-detail response triggers a full-detail retry at the observed version floor');
    assert.match(row!.textContent??'',/Newest server list row/,
      'a lower-version detail response cannot regress the newer list snapshot');
    assert.doesNotMatch(row!.textContent??'',/Older delayed detail/);
    const backToJob=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');assert.ok(backToJob);
    await act(async()=>backToJob!.click());
    assert.match(container.textContent??'',/Newest server list row/,
      'the selected summary keeps the newer server job version');
    assert.match(container.textContent??'',/Version five full-detail requirement/,
      'the retry installs a full v5 Detail rather than combining a list projection with older requirements');
    assert.doesNotMatch(container.textContent??'',/Older delayed detail/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('a newer server page replaces a mutation detail snapshot when it arrives later',async()=>{
  const delayedList=deferred<Job[]>(),pendingFullDetail=deferred<Detail>();let listCalls=0,detailCalls=0;
  const detailVersion=fixtureDetail();detailVersion.job.version=4;detailVersion.job.title='Mutation detail version four';
  const serverVersion=fixtureDetail().job;serverVersion.version=5;serverVersion.title='Newest server list row';
  const fullV5=fixtureDetail();fullV5.job.version=5;fullV5.job.title='Newest server list row';fullV5.requirements[0]!.title='Version five full-detail requirement';fullV5.requirements[0]!.answer_version=2;
  const api={list:async()=>++listCalls===1?[fixtureDetail().job]:delayedList.promise,detail:async()=>{if(++detailCalls===1)return fixtureDetail();if(detailCalls===2)return detailVersion;return pendingFullDetail.promise;},save:async()=>{}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Mutation answer');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'the successful mutation detail arrives while the new list response is delayed');
    const row=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(row);
    assert.match(row!.textContent??'',/Mutation detail version four/);
    await act(async()=>{delayedList.resolve([serverVersion]);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(row!.textContent??'',/Newest server list row/,
      'a higher-version server row supersedes the mutation detail override when it arrives later');
    assert.doesNotMatch(row!.textContent??'',/Mutation detail version four/);
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,3,'observing the higher list version requests a full current detail');
    const pendingSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');
    assert.ok(pendingSave?.disabled,'the stale form is frozen while its newer full-detail request is pending');
    await act(async()=>{pendingFullDetail.resolve(fullV5);await new Promise(resolve=>setTimeout(resolve,0));});
    const backToJob=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');assert.ok(backToJob);
    await act(async()=>backToJob!.click());
    assert.match(container.textContent??'',/Version five full-detail requirement/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('a stale detail retry failure preserves the draft, blocks writes, and can retry successfully',async()=>{
  let listCalls=0,detailCalls=0;
  const newer=fixtureDetail().job;newer.version=5;newer.title='Current server row';
  const fullV5=fixtureDetail();fullV5.job.version=5;fullV5.job.title='Current server row';fullV5.requirements[0]!.title='Version five full-detail requirement';fullV5.requirements[0]!.answer_version=2;
  const api={list:async()=>++listCalls===1?[fixtureDetail().job]:[newer],detail:async()=>{
    const call=++detailCalls;
    if(call===1)return fixtureDetail();
    if(call===2){const stale=fixtureDetail();stale.job.version=4;return stale;}
    if(call<=4)throw new Error('version-floor retry unavailable');
    return fullV5;
  },save:async()=>{}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Draft remains during detail retry');await Promise.resolve();});
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/latest job detail could not be confirmed/i);
    const preserved=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(preserved);
    assert.equal(preserved!.value,'Draft remains during detail retry','reconciliation failure does not discard the edited form draft');
    const blockedSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(blockedSave?.disabled);
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Retry detail');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,5,'manual retry requests a full detail again after the bounded retry failed');
    assert.match(container.textContent??'',/Version five full-detail requirement/);
    const recovered=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(recovered);
    assert.equal(recovered!.value,'Draft remains during detail retry');
    const recoveryReview=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Review and keep draft on version 2'));assert.ok(recoveryReview);
    await act(async()=>recoveryReview!.click());
    const enabledSave=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(enabledSave&&!enabledSave.disabled);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('a scope change while the version-floor retry is pending rejects the old full detail',async()=>{
  const delayedRetry=deferred<Detail>();let solarDetails=0,cctvDetails=0,solarLists=0;
  const solarOld=fixtureDetail();solarOld.job.version=3;
  const solarNew=fixtureDetail().job;solarNew.version=5;solarNew.title='New Solarcell server row';
  const cctv=fixtureDetail();cctv.job.workspace_id='cctv';cctv.job.id='job-cctv-floor';cctv.job.title='Current CCTV full detail';
  const api={list:async(workspace:string)=>workspace==='cctv'?[cctv.job]:++solarLists===1?[solarOld.job]:[solarNew],detail:async(workspace:string,_id:string)=>{
    if(workspace==='cctv'){cctvDetails++;return cctv;}
    if(++solarDetails===1)return solarOld;
    return delayedRetry.promise;
  }};
  const memberships=[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'},{workspace_id:'cctv',name:'CCTV',role:'owner_admin'}];
  await mounted(async({root,container,window})=>{
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archived);
    await act(async()=>{archived!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(solarDetails,2,'the Solarcell full-detail version-floor retry is pending');
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId:'actor-B',initialJob:{workspace_id:'cctv',id:'job-cctv-floor'},initialOccurrenceKey:occurrenceKey,
      api:api as any,memberships,screen:'jobs',activeWorkspace:'cctv',onJobs:()=>{},onLogin:async()=>{}})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(cctvDetails,1);assert.match(container.textContent??'',/Current CCTV full detail/);
    const oldSolar=fixtureDetail();oldSolar.job.version=5;oldSolar.job.title='Late old Solarcell detail';
    await act(async()=>{delayedRetry.resolve(oldSolar);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/Current CCTV full detail/);
    assert.doesNotMatch(container.textContent??'',/Late old Solarcell detail/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,memberships,screen:'jobs'});
});

test('a higher list version supersedes an in-flight detail retry without committing the intermediate snapshot',async()=>{
  const versionFive=deferred<Detail>(),versionSix=deferred<Detail>();let listCalls=0,detailCalls=0;
  const rowThree=fixtureDetail().job;rowThree.version=3;
  const rowFive=fixtureDetail().job;rowFive.version=5;rowFive.title='List version five';
  const rowSix=fixtureDetail().job;rowSix.version=6;rowSix.title='List version six';
  const fullFive=fixtureDetail();fullFive.job.version=5;fullFive.job.title='Full version five';fullFive.requirements[0]!.title='Intermediate full detail';
  const fullSix=fixtureDetail();fullSix.job.version=6;fullSix.job.title='Full version six';fullSix.requirements[0]!.title='Latest full detail';
  const api={list:async()=>{const call=++listCalls;return call===1?[rowThree]:call===2?[rowFive]:[rowSix];},detail:async()=>{
    const call=++detailCalls;if(call===1)return fixtureDetail();if(call===2)return versionFive.promise;return versionSix.promise;
  }};
  await mounted(async({container,window})=>{
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archived);
    await act(async()=>{archived!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'the version-five full-detail retry is pending');
    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(search);
    await act(async()=>{setInputValue(window,search!,'newer');await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(listCalls,3,'the changed server filter obtains the newer list snapshot');
    assert.equal(detailCalls,3,'the higher list floor supersedes the pending retry with a newer request');
    await act(async()=>{versionFive.resolve(fullFive);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.doesNotMatch(container.textContent??'',/Intermediate full detail/,'the now-insufficient response cannot replace the current snapshot');
    await act(async()=>{versionSix.resolve(fullSix);await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/Latest full detail/);
    assert.doesNotMatch(container.textContent??'',/Intermediate full detail/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('selecting a preloaded higher-version row seeds the detail floor before requesting detail',async()=>{
  const row=fixtureDetail().job;row.version=5;row.title='Preloaded server version five';
  const oldDetail=fixtureDetail();oldDetail.job.version=3;
  const currentDetail=fixtureDetail();currentDetail.job.version=5;currentDetail.job.title='Preloaded server version five';currentDetail.requirements[0]!.title='Current selected form';
  let detailCalls=0;
  const api={list:async()=>[row],detail:async()=>++detailCalls===1?oldDetail:currentDetail};
  await mounted(async({container})=>{
    const jobRow=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(jobRow);
    await act(async()=>{jobRow!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2,'detail older than the already-loaded row is retried against its seeded floor');
    assert.match(container.textContent??'',/Current selected form/);
    assert.doesNotMatch(container.textContent??'',/Saved answer/);
  },{api,initialJob:null,screen:'jobs',innerWidth:800});
});

test('a clean answer form adopts the answers in a newer server version',async()=>{
  const first=fixtureDetail(),newer=fixtureDetail();first.job.version=1;newer.job.version=2;newer.requirements[0]!.answer_version=2;newer.requirements[0]!.answers={result:'Server version two'};
  let listCalls=0,detailCalls=0;
  const api={list:async()=>++listCalls===1?[first.job]:[newer.job],detail:async()=>++detailCalls===1?first:newer};
  await mounted(async({container})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);assert.equal(answer!.value,'Saved answer');
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archived);
    await act(async()=>{archived!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2);
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Server version two',
      'clean local state must be replaced by the latest full-detail answers');
    assert.doesNotMatch(container.textContent??'',/Your draft is preserved but cannot be saved/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('a dirty answer draft is held across a newer server version until explicit review',async()=>{
  const first=fixtureDetail(),newer=fixtureDetail();first.job.version=1;newer.job.version=2;newer.requirements[0]!.answer_version=2;newer.requirements[0]!.answers={result:'Server version two'};
  let listCalls=0,detailCalls=0,savedBaseVersion:number|undefined,savedAnswers:Record<string,unknown>|undefined;
  const api={list:async()=>++listCalls===1?[first.job]:[newer.job],detail:async()=>++detailCalls===1?first:newer,
    save:async(_job:Job,requirement:Requirement,answers:Record<string,unknown>)=>{savedBaseVersion=requirement.answer_version;savedAnswers=answers;newer.requirements[0]!.answers={...answers};newer.requirements[0]!.answer_version=3;}};
  await mounted(async({container,window})=>{
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Local version-one draft');await Promise.resolve();});
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archived);
    await act(async()=>{archived!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2);
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Local version-one draft','the dirty draft is preserved');
    assert.match(container.textContent??'',/changed from version 1 to version 2/);
    let save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save?.disabled,'a dirty draft cannot overwrite a newer answer version without review');
    const review=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Review and keep draft on version 2'));assert.ok(review);
    await act(async()=>review!.click());
    save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save&&!save.disabled);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(savedBaseVersion,2,'the explicit review retries against the latest answer version');
    assert.deepEqual(savedAnswers,{result:'Local version-one draft'});
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Local version-one draft');
    assert.doesNotMatch(container.textContent??'',/Your draft is preserved but cannot be saved/,
      'the save response containing the exact draft is adopted as clean instead of creating a false conflict');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs'});
});

test('older legacy drafts are enumerated only for the exact identity and remain selectable with server comparison',async()=>{
  const current=fixtureDetail();current.requirements[0]!.answer_version=3;current.requirements[0]!.answers={result:'Server version three'};
  const legacyV1='cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey,1]);
  const legacyV2='cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey,2]);
  const otherActor='cabms-form-draft:'+JSON.stringify(['actor-other',workspaceId,jobId,occurrenceKey,1]);
  await mounted(async({container,window})=>{
    const picker=container.querySelector('[aria-label="Older answer drafts"]');assert.ok(picker);
    const choices=Array.from(picker!.querySelectorAll<HTMLButtonElement>('button')).filter(button=>button.textContent?.startsWith('Load draft from version'));
    assert.deepEqual(choices.map(button=>button.textContent?.trim()),['Load draft from version 3','Load draft from version 2','Load draft from version 1']);
    assert.match(picker!.textContent??'',/choose which draft to continue/i);
    const choose=choices.find(button=>button.textContent?.trim()==='Load draft from version 1');assert.ok(choose);
    await act(async()=>choose!.click());
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Legacy draft version one');
    assert.match(container.querySelector('[data-testid="latest-server-answers"]')?.textContent??'',/Server version three/,
      'conflict reconciliation displays the latest authorized server answer for comparison');
    assert.ok(window.sessionStorage.getItem(legacyV2),'unchosen legacy draft is retained without loss');
    assert.ok(window.sessionStorage.getItem(otherActor),'another actor’s draft is neither offered nor modified');
    const stable=JSON.parse(window.sessionStorage.getItem(draftKey)??'null') as {answers?:Record<string,unknown>;base_answer_version?:number};
    assert.deepEqual(stable.answers,{result:'Stable draft version three'},'selecting another version does not overwrite the pre-existing stable draft contents');
    assert.equal(stable.base_answer_version,3);
    assert.equal(window.sessionStorage.getItem(legacyV1),JSON.stringify({__cabms_draft:true,base_answer_version:1,answers:{result:'Legacy draft version one'}}),'the selected legacy key retains its actual base version');
    const review=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Review and keep draft on version 3'));assert.ok(review);
    await act(async()=>review!.click());
    assert.doesNotMatch(container.textContent??'',/choose which draft to continue/i);
  },{api:{list:async()=>[current.job],detail:async()=>current},initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraftEntries:[[draftKey,JSON.stringify({result:'Stable draft version three'})],[legacyV1,JSON.stringify({result:'Legacy draft version one'})],[legacyV2,JSON.stringify({result:'Legacy draft version two'})],[otherActor,JSON.stringify({result:'Private other actor draft'})]]});
});

test('choosing current answers alongside stable and legacy drafts edits into a non-colliding key',async()=>{
  const current=fixtureDetail();current.requirements[0]!.answer_version=3;current.requirements[0]!.answers={result:'Server version three'};
  const legacy='cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey,1]);
  await mounted(async({container,window})=>{
    const picker=container.querySelector('[aria-label="Older answer drafts"]');assert.ok(picker);
    const keepCurrent=Array.from(picker!.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Use current saved answers'));assert.ok(keepCurrent);
    await act(async()=>keepCurrent!.click());
    const answer=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(answer);
    await act(async()=>{setInputValue(window,answer!,'Fresh current draft');await Promise.resolve();});
    const stable=JSON.parse(window.sessionStorage.getItem(draftKey)??'null') as {answers?:Record<string,unknown>};
    assert.deepEqual(stable.answers,{result:'Stable draft original'},'the existing stable draft is not overwritten');
    assert.equal(JSON.parse(window.sessionStorage.getItem(legacy)??'null').result,'Legacy draft original','the legacy draft is retained');
    const workingKeys=Array.from({length:window.sessionStorage.length},(_,index)=>window.sessionStorage.key(index)).filter((key):key is string=>!!key&&key.startsWith('cabms-form-draft:')).filter(key=>{
      try{const parsed=JSON.parse(key.slice('cabms-form-draft:'.length));return Array.isArray(parsed)&&parsed.length===7&&parsed[5]==='working'&&parsed.slice(0,4).every((part,index)=>part===[actorId,workspaceId,jobId,occurrenceKey][index]);}catch{return false;}
    });
    assert.equal(workingKeys.length,1,'new work is stored under a separate exact-scope working key');
    assert.deepEqual((JSON.parse(window.sessionStorage.getItem(workingKeys[0]!)??'null') as {answers:Record<string,unknown>}).answers,{result:'Fresh current draft'});
  },{api:{list:async()=>[current.job],detail:async()=>current},initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
    storedDraftEntries:[[draftKey,JSON.stringify({result:'Stable draft original'})],[legacy,JSON.stringify({result:'Legacy draft original'})]]});
});

test('a same-version legacy draft is migrated from its source and is not rediscovered after save and reopen',async()=>{
  const detail=fixtureDetail();detail.job.version=2;detail.requirements[0]!.answer_version=2;detail.requirements[0]!.answers={result:'Server version two'};
  const legacy='cabms-form-draft:'+JSON.stringify([actorId,workspaceId,jobId,occurrenceKey,2]);let savedVersion:number|undefined,saveCalls=0;
  const api={list:async()=>[detail.job],detail:async()=>detail,save:async(_job:Job,requirement:Requirement,answers:Record<string,unknown>)=>{
    saveCalls++;savedVersion=requirement.answer_version;detail.requirements[0]!.answers={...answers};detail.requirements[0]!.answer_version=3;
  }};
  await mounted(async({root,container,window})=>{
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Same-version legacy draft');
    const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save&&!save.disabled);
    await act(async()=>{save!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(saveCalls,1);assert.equal(savedVersion,2);
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Same-version legacy draft');
    assert.doesNotMatch(container.textContent??'',/Your draft is preserved but cannot be saved/);
    assert.equal(window.sessionStorage.getItem(legacy),null,'successful save removes the actual source key');
    await act(async()=>root.render(React.createElement(ComplianceWork,{key:'reopened',actorId,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,
      api:api as any,memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}],screen:'jobs',activeWorkspace:workspaceId,onJobs:()=>{},onLogin:async()=>{}})));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Same-version legacy draft');
    assert.doesNotMatch(container.textContent??'',/Your draft is preserved but cannot be saved/,'the removed legacy key cannot reappear as a false stale conflict');
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,screen:'jobs',storedDraftEntries:[[legacy,JSON.stringify({result:'Same-version legacy draft'})]]});
});

test('closed-job archive and restore work, but archive is blocked while selected detail is stale',async()=>{
  const first=fixtureDetail(),newer=fixtureDetail(),pending=deferred<Detail>();first.job.status='COMPLETED';newer.job.status='COMPLETED';first.job.version=1;newer.job.version=2;
  let listCalls=0,detailCalls=0,archived=false;const actions:string[]=[];
  const api={list:async()=>++listCalls===1?[first.job]:[newer.job],detail:async()=>++detailCalls===1?first:pending.promise,
    operationalData:async()=>({primary_workspace_id:workspaceId,job_id:jobId,owner_workspace_id:workspaceId,title:first.job.title,site_address:'Site',detail_version:1,archived_at:archived?'2026-12-30T00:00:00Z':null,archive_version:archived?2:1,notes:[]}),
    archiveJob:async(_job:Job,action:'ARCHIVE'|'RESTORE')=>{actions.push(action);archived=action==='ARCHIVE';return {};}};
  await mounted(async({container})=>{
    const backToJob=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Back to job');
    if(backToJob)await act(async()=>backToJob.click());
    let archive=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Archive job');assert.ok(archive&&!archive.disabled,container.textContent??'');
    const archivedFilter=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]');assert.ok(archivedFilter);
    await act(async()=>{archivedFilter!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(detailCalls,2);
    archive=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Archive job');assert.ok(archive?.disabled,'stale detail blocks the archive action');
    const latest=fixtureDetail();latest.job.status='COMPLETED';latest.job.version=2;
    await act(async()=>{pending.resolve(latest);await new Promise(resolve=>setTimeout(resolve,0));});
    archive=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Archive job');assert.ok(archive&&!archive.disabled,'closed status does not block archive once detail is current');
    await act(async()=>{archive!.click();});
    const confirm=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Archive work order');assert.ok(confirm);
    await act(async()=>{confirm!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    const restore=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Restore job');assert.ok(restore&&!restore.disabled);
    await act(async()=>{restore!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(actions,['ARCHIVE','RESTORE']);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},screen:'jobs'});
});

test('a rejected old-actor detail does not start its version-floor retry after the actor switches',async()=>{
  const delayedFailure=deferred<Detail>();let solarDetails=0,cctvDetails=0;
  const solar=fixtureDetail();solar.job.version=3;
  const cctv=fixtureDetail();cctv.job.workspace_id='cctv';cctv.job.id='job-cctv-reject';cctv.job.title='Current CCTV detail';
  const api={list:async(workspace:string)=>workspace==='cctv'?[cctv.job]:[solar.job],detail:async(workspace:string)=>{
    if(workspace==='cctv'){cctvDetails++;return cctv;}
    solarDetails++;return delayedFailure.promise;
  }};
  const memberships=[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'},{workspace_id:'cctv',name:'CCTV',role:'owner_admin'}];
  await mounted(async({root,container})=>{
    assert.equal(solarDetails,1);
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId:'actor-B',initialJob:{workspace_id:'cctv',id:'job-cctv-reject'},initialOccurrenceKey:occurrenceKey,
      api:api as any,memberships,screen:'jobs',activeWorkspace:'cctv',onJobs:()=>{},onLogin:async()=>{}})));
    await act(async()=>{await Promise.resolve();});
    assert.equal(cctvDetails,1);assert.match(container.textContent??'',/Current CCTV detail/);
    await act(async()=>{delayedFailure.reject(new Error('old actor detail rejected'));await Promise.resolve();});
    assert.equal(solarDetails,1,'the stale request returns without retrying under the previous actor context');
    assert.match(container.textContent??'',/Current CCTV detail/);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey,memberships,screen:'jobs'});
});

test('completion refreshes server-filtered pages and totals without resetting the selected list criteria',async()=>{
  const calls:Array<{scope:string;options:any}>=[];let detailCalls=0,completed=false;
  const signed=fixtureDetail();signed.requirements[0]!.signed_digest='signed-fixture';
  const page=async(scope:string,options:any)=>{calls.push({scope,options});return completed
    ?{jobs:[],page:options.page,page_size:10,total_count:11,total_pages:2,dashboard_totals:{open:11,scheduled:3,in_progress:2}}
    :{jobs:[signed.job],page:options.page,page_size:10,total_count:21,total_pages:3,dashboard_totals:{open:21,scheduled:7,in_progress:4}};};
  const api={list:async()=>{throw new Error('must use server-filtered page');},listAllPage:(options:any)=>page('all',options),listPage:(workspace:string,options:any)=>page(workspace,options),
    detail:async()=>{detailCalls++;return signed;},complete:async()=>{completed=true;return {};}};
  await mounted(async({container,root,window})=>{
    const status=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');assert.ok(status);
    await act(async()=>{status!.value='OPEN';status!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(search);
    await act(async()=>{setInputValue(window,search!,'pump');await new Promise(resolve=>setTimeout(resolve,0));});
    const third=container.querySelector<HTMLButtonElement>('button[aria-label="Page 3"]');assert.ok(third);
    await act(async()=>{third!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const row=container.querySelector<HTMLButtonElement>('button.cw-row');assert.ok(row,container.textContent??'');
    await act(async()=>{row!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const complete=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Complete job');assert.ok(complete);
    await act(async()=>{complete!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(calls.slice(-2).map(call=>call.options.page),[3,2],
      'the mutation refresh retains the current page first, then requests the totals-clamped page');
    assert.ok(calls.every(call=>call.scope==='all'),'All Businesses refreshes use the global endpoint');
    assert.deepEqual(calls.at(-1)?.options,{page:2,pageSize:10,q:'pump',status:'OPEN',includeArchived:false},
      'refresh retains global scope, search, status filter, archive setting, and clamps the page');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 2 of 2 - 11 jobs/);
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Back to jobs'));assert.ok(back);
    await act(async()=>{back!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/No jobs match these filters/,
      'the server-filtered OPEN page drops the completed row');
    await act(async()=>root.render(React.createElement(ComplianceWork,{actorId,api:api as any,memberships:[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}],screen:'dashboard',activeWorkspace:workspaceId,onJobs:()=>{},onLogin:async()=>{}})));
    assert.match(container.querySelector('[data-testid="dashboard-status-card-open"]')?.textContent??'',/11/,
      'the dashboard consumes refreshed server-derived totals');
    assert.equal(detailCalls,2,'opening and completing the job each obtain a fresh selected-job detail');
  },{api,initialJob:null,screen:'jobs',innerWidth:800});
});

test('job cancellation refreshes the current server page and totals',async()=>{
  const calls:Array<{scope:string;options:any}>=[];let detailCalls=0,updateCalls=0,cancelled=false;
  const job=fixtureDetail().job;
  const page=async(scope:string,options:any)=>{calls.push({scope,options});return cancelled
    ?{jobs:[],page:options.page,page_size:10,total_count:8,total_pages:1,dashboard_totals:{open:8,scheduled:2,in_progress:1}}
    :{jobs:[job],page:options.page,page_size:10,total_count:11,total_pages:2,dashboard_totals:{open:11,scheduled:3,in_progress:2}};};
  const api={list:async()=>{throw new Error('must use server-filtered page');},listAllPage:(options:any)=>page('all',options),listPage:(workspace:string,options:any)=>page(workspace,options),
    detail:async()=>{detailCalls++;return fixtureDetail();},technicians:async()=>[],formOptions:async()=>[],updateJob:async(_job:Job,action:string)=>{assert.equal(action,'CANCEL');updateCalls++;cancelled=true;return {};}};
  await mounted(async({container,window})=>{
    Object.defineProperty(window,'innerWidth',{configurable:true,value:800});
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value=workspaceId;business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    const status=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');assert.ok(status);
    await act(async()=>{status!.value='OPEN';status!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(search);
    await act(async()=>{setInputValue(window,search!,'pump');await new Promise(resolve=>setTimeout(resolve,0));});
    const row=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(row);
    await act(async()=>{row!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const manage=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Manage job');assert.ok(manage);
    await act(async()=>{manage!.click();});
    const cancel=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Cancel whole job');assert.ok(cancel,container.textContent??'');
    await act(async()=>{cancel!.click();});
    const confirm=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Confirm job cancellation');assert.ok(confirm);
    await act(async()=>{confirm!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(updateCalls,1);assert.ok(calls.length>=2,'successful cancellation reloads the server-filtered page');
    assert.equal(calls.at(-1)?.scope,workspaceId,'single-business refresh uses its workspace page endpoint');
    assert.deepEqual(calls.at(-1)?.options,{page:1,pageSize:10,q:'pump',status:'OPEN',includeArchived:false});
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1 - 8 jobs/);
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Back to jobs'));assert.ok(back);
    await act(async()=>{back!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('aside[aria-label="Job directory"]')?.textContent??'',/No jobs match these filters/,
      'the fresh server-filtered page removes the cancelled row');
    assert.equal(detailCalls,2,'cancellation refreshes selected detail as well as list data');
  },{api,initialJob:null,screen:'jobs',innerWidth:800});
});

test('successful mutation refreshes server rows and totals even when detail refresh fails',async()=>{
  const calls:Array<any>=[];let detailCalls=0;
  const signed=fixtureDetail();signed.requirements[0]!.signed_digest='signed-fixture';
  const api={list:async()=>{throw new Error('must use numbered server page');},listAllPage:async(options:any)=>{
    calls.push(options);
    return calls.length===1?{jobs:[signed.job],page:1,page_size:10,total_count:1,total_pages:1}:
      {jobs:[],page:1,page_size:10,total_count:0,total_pages:0,dashboard_totals:{open:0,scheduled:0,in_progress:0}};
  },detail:async()=>{if(++detailCalls>1)throw new Error('detail refresh unavailable');return signed;},complete:async()=>({})};
  await mounted(async({container})=>{
    const row=container.querySelector<HTMLButtonElement>('aside[aria-label="Job directory"] button.cw-row');assert.ok(row);
    await act(async()=>{row!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const complete=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Complete job');assert.ok(complete,container.textContent??'');
    await act(async()=>{complete!.click();await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.length,2,'server page refresh is started after mutation success, before detail reconciliation');
    assert.match(container.textContent??'',/Refresh the job to see its latest state/);
    const back=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('Back to jobs'));assert.ok(back);
    await act(async()=>{back!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1 - 0 jobs/);
    assert.match(container.textContent??'',/No jobs match these filters/);
  },{api,initialJob:null,screen:'jobs',innerWidth:800});
});

test('compliance resume locator is restored only for the same authorized identity and workspace',()=>{
  const values=new Map<string,string>();
  const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value);},removeItem:(key:string)=>{values.delete(key);}};
  assert.equal(saveComplianceResume({actorId,workspaceId,jobId,occurrenceKey,answerVersion:1},storage,1000),true);
  assert.deepEqual(inspectComplianceResume(actorId,[workspaceId],storage,2000),{
    status:'ready',target:{actorId,workspaceId,jobId,occurrenceKey,answerVersion:1,savedAt:1000},
  });
  assert.deepEqual(inspectComplianceResume('different-account',[workspaceId],storage,2000),{status:'cannot_resume',reason:'account_changed'});
  assert.deepEqual(inspectComplianceResume('different-account',[workspaceId],storage,2000),
    {status:'cannot_resume',reason:'account_changed'},
    'the root application and compliance screen can both inspect the same failure before it is cleared');
  assert.notEqual(storage.getItem('cabms:compliance-resume:v1'),null,
    'inspection must not consume the locator before the compliance screen can explain the failure');
});

test('successful re-authentication returns to the same job and form and preserves saved answers',async()=>{
  let loginCalls=0,detailCalls=0,sessionChecks=0,sessionIssues=0;
  const detail=fixtureDetail();
  const api={list:async()=>[detail.job],detail:async()=>{detailCalls++;return fixtureDetail();},
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);},
    signingSessionsEnabled:async(workspace:string,job:string)=>{assert.equal(workspace,workspaceId);assert.equal(job,jobId);sessionChecks++;return true;},
    issueSigningSession:async(actor:string,workspace:string,job:string,occurrence:string)=>{assert.equal(actor,actorId);assert.equal(workspace,workspaceId);assert.equal(job,jobId);assert.equal(occurrence,occurrenceKey);sessionIssues++;return {enabled:true,expires_at_ms:Date.now()+30*60_000};}};
  await mounted(async({container,window})=>{
    await causeRecentSignIn(container,window);
    window.sessionStorage.setItem(draftKey,JSON.stringify({result:'Unsaved answer before re-auth'}));
    assert.equal(window.sessionStorage.getItem(draftKey),JSON.stringify({result:'Unsaved answer before re-auth'}));
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');
    assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(loginCalls,1);
    assert.match(container.textContent??'',/Sign-in verified\. You are back at this job and form/);
    assert.match(container.textContent??'',/any unsaved changes remain in this browser tab/i);
    assert.match(container.textContent??'',/protected signing session is active for up to 30 minutes/i);
    assert.match(container.textContent??'',/TCA1 inspection/);
    assert.equal(window.sessionStorage.getItem(draftKey),JSON.stringify({result:'Unsaved answer before re-auth'}));
    assert.equal(detailCalls>=3,true,'the same job and form are reloaded after sign-in');
    assert.equal(sessionChecks,1,'session support is read only after the re-authenticated job is verified');
    assert.equal(sessionIssues,1,'a fresh session is issued only after successful re-authentication and target verification');
    assert.equal(window.sessionStorage.getItem('cabms:compliance-resume:v1'),null,'resume pointer is cleared after the form is confirmed');
  },{api,onLogin:async()=>{loginCalls++;}});
});

test('pre-migration environment keeps the standard recent-sign-in window without calling session issuance',async()=>{
  let issueCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>fixtureDetail(),
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);},
    signingSessionsEnabled:async()=>false,issueSigningSession:async()=>{issueCalls++;throw new Error('must not issue before migration');}};
  await mounted(async({container,window})=>{
    await causeRecentSignIn(container,window);
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/standard recent sign-in window is active/i);
    assert.equal(issueCalls,0);
  },{api,onLogin:async()=>{}});
});

test('mounted compliance UI survives auth-shell remount, restores navigation, and keeps a New finding draft',async()=>{
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
  const names=['window','document','navigator','sessionStorage','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  const container=dom.window.document.getElementById('root') as HTMLDivElement;
  const root=createRoot(container);
  const detail=fixtureDetail();let detailCalls=0;let activeTab='compliance';let mountedCompliance=false;
  const api={list:async()=>[detail.job],detail:async()=>{detailCalls++;return fixtureDetail();},
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);}};
  function AppLifecycle(){
    const [shell,setShell]=React.useState<'application'|'sign-in'>('application');
    const [membership,setMembership]=React.useState(workspaceId);
    const resume=inspectComplianceResume(actorId,[membership]);
    const screen=complianceResumeScreen(activeTab,resume);
    if(shell==='sign-in'){mountedCompliance=false;return React.createElement('p',null,'Signing in');}
    if(screen==='compliance')mountedCompliance=true;
    const target=resume.status==='ready'?resume.target:null;
    return React.createElement(React.Fragment,null,
      React.createElement('p',{'data-testid':'active-tab'},screen),
      resume.status==='cannot_resume'&&React.createElement('p',{role:'alert'},complianceResumeFailureMessage(resume.reason)),
      screen==='compliance'&&React.createElement(ComplianceWork,{actorId,initialJob:target?{workspace_id:target.workspaceId,id:target.jobId}:{workspace_id:workspaceId,id:jobId},
        initialOccurrenceKey:target?.occurrenceKey,api:api as any,memberships:[{workspace_id:membership,name:'Workspace',role:'owner_admin'}],
        screen:'compliance',activeWorkspace:membership,onJobs:()=>{},onLogin:async()=>{
          flushSync(()=>setShell('sign-in'));activeTab='synthetic_documents';await new Promise(resolve=>setTimeout(resolve,0));
          flushSync(()=>{setMembership(workspaceId);setShell('application');});
        },onResumeResolved:()=>{clearComplianceResume();activeTab='compliance';}}));
  }
  try{
    await act(async()=>root.render(React.createElement(AppLifecycle)));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    const open=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.includes('TCA1 inspection'));assert.ok(open,container.textContent);
    await act(async()=>{open!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    await causeRecentSignIn(container,dom.window);
    const finding=container.querySelector<HTMLTextAreaElement>('textarea');assert.ok(finding,'New finding editor is mounted');
    await act(async()=>{setTextareaValue(dom.window,finding!,'Unsafe switchboard cover');});
    assert.equal(finding!.value,'Unsafe switchboard cover');
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,10));});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(mountedCompliance,true,'the application routed back to the compliance view after remount');
    assert.equal(container.querySelector('[data-testid="active-tab"]')?.textContent,'compliance','a stale previews tab cannot take over the return');
    assert.match(container.textContent??'',/Returned to your workspace, job and form/);
    assert.equal(container.querySelector<HTMLTextAreaElement>('textarea')?.value,'Unsafe switchboard cover','the unsaved finding draft survives the actual component remount');
    assert.ok(detailCalls>=3,'the returned job and form were reloaded from the API');
    assert.equal(dom.window.sessionStorage.getItem('cabms:compliance-resume:v1'),null,'the resume pointer clears after verified return');
    const discard=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Discard draft');assert.ok(discard);
    await act(async()=>discard!.click());
    assert.equal(container.querySelector<HTMLTextAreaElement>('textarea')?.value,'');
    assert.equal(Array.from({length:dom.window.sessionStorage.length},(_,index)=>dom.window.sessionStorage.key(index)).some(key=>key?.startsWith('cabms:finding-draft:')),false,
      'a finding draft is removed only after the user explicitly discards it');
  }finally{
    await act(async()=>root.unmount());
    for(const name of names){const descriptor=prior.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();activeTab='synthetic_documents';
  }
});

test('cancelled re-authentication keeps the blocker, current form and saved work available',async()=>{
  const api={list:async()=>[fixtureDetail().job],detail:async()=>fixtureDetail(),
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);}};
  await mounted(async({container,window})=>{
    await causeRecentSignIn(container,window);
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');
    assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/Sign-in was cancelled/);
    assert.ok(Array.from(container.querySelectorAll('button')).some(button=>button.textContent?.trim()==='Sign in again'),
      'the recent-sign-in blocker remains actionable after cancellation');
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Saved answer');
    assert.equal(window.sessionStorage.getItem('cabms:compliance-resume:v1'),null,'a cancelled popup leaves no stale return route');
  },{api,onLogin:async()=>{throw Object.assign(new Error('closed'),{code:'auth/popup-closed-by-user'});}});
});

test('blocked popup reports one failure, keeps the form mounted, and preserves New finding text',async()=>{
  const api={list:async()=>[fixtureDetail().job],detail:async()=>fixtureDetail(),
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);}};
  await mounted(async({container})=>{
    await causeRecentSignIn(container,window as unknown as JSDOM['window']);
    const finding=container.querySelector<HTMLTextAreaElement>('textarea');assert.ok(finding);
    await act(async()=>{setTextareaValue(window as unknown as JSDOM['window'],finding!,'Loose outlet');});
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    const text=container.textContent??'';
    assert.match(text,/popup was blocked/i);
    assert.doesNotMatch(text,/Returned to your workspace|Sign-in completed/i,'a failed popup must never claim that a return was verified');
    assert.equal(container.querySelector<HTMLTextAreaElement>('textarea')?.value,'Loose outlet');
    assert.ok(Array.from(container.querySelectorAll('button')).some(button=>button.textContent?.trim()==='Sign in again'));
    assert.equal(window.sessionStorage.getItem('cabms:compliance-resume:v1'),null,'failed popup does not leave a stale navigation request');
  },{api,onLogin:async()=>{throw Object.assign(new Error('blocked'),{code:'auth/popup-blocked'});}});
});

test('a form draft survives component remount and an inaccessible session gets a clear resume message',async()=>{
  const api={list:async()=>[fixtureDetail().job],detail:async()=>fixtureDetail()};
  await mounted(async({container})=>{
    assert.match(container.textContent??'',/Unsaved answers were restored from this browser tab/);
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Unsaved local answer');
    assert.match(container.textContent??'',/Unsaved changes/);
  },{api,storedDraft:{result:'Unsaved local answer'}});

  const values=new Map<string,string>();
  const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value);},removeItem:(key:string)=>{values.delete(key);}};
  saveComplianceResume({actorId,workspaceId,jobId,occurrenceKey,answerVersion:1},storage,1000);
  assert.deepEqual(inspectComplianceResume(actorId,['cctv'],storage,2000),{status:'cannot_resume',reason:'workspace_unavailable'});
  clearComplianceResume(storage);
});

test('successful sign-in reports when the saved workspace job or form cannot be resumed',async()=>{
  let detailCalls=0;
  const api={list:async()=>[fixtureDetail().job],detail:async()=>{if(++detailCalls>1)throw new JobError(403,{detail:'Access denied'});return fixtureDetail();},
    sign:async()=>{throw new JobError(409,{blockers:[{code:'RECENT_SIGN_IN_REQUIRED',occurrence_key:occurrenceKey}]} as any);}};
  await mounted(async({container,window})=>{
    await causeRecentSignIn(container,window);
    const retry=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Sign in again');
    assert.ok(retry);
    await act(async()=>{retry!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/could not resume this workspace, job or form/i);
    assert.equal(window.sessionStorage.getItem('cabms:compliance-resume:v1'),null);
  },{api,onLogin:async()=>{}});
});

test('an inaccessible workspace routes the mounted application to a clear failure instead of a false return message',async()=>{
  const values=new Map<string,string>();
  const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value);},removeItem:(key:string)=>{values.delete(key);}};
  saveComplianceResume({actorId,workspaceId,jobId,occurrenceKey,answerVersion:1},storage,1000);
  const result=inspectComplianceResume(actorId,['cctv'],storage,2000);
  assert.deepEqual(result,{status:'cannot_resume',reason:'workspace_unavailable'});
  assert.deepEqual(inspectComplianceResume(actorId,['cctv'],storage,2000),result,
    'AppContent may inspect first; AuthenticatedCompliance must still see the same inaccessible-workspace result');
  assert.notEqual(storage.getItem('cabms:compliance-resume:v1'),null,
    'the failure remains available until the compliance screen has rendered its explanation');
  const screen=complianceResumeScreen('synthetic_documents',result);
  assert.equal(screen,'compliance');
  const message=complianceResumeFailureMessage(result.reason);
  await mounted(async({container})=>{
    assert.match(container.querySelector('[role="alert"]')?.textContent??'',/no longer has access to its workspace/i);
    assert.doesNotMatch(container.textContent??'',/Returned to your workspace/);
  },{screen,workspaceId:'cctv',initialJob:null,initialOccurrenceKey:null,resumeNotice:message,
    memberships:[{workspace_id:'cctv',name:'CCTV',role:'owner_admin'}],api:{list:async()=>[],detail:async()=>{throw new Error('must not request inaccessible Solarcell data');}}});
  assert.equal(values.has('cabms:compliance-resume:v1'),true,
    'the inaccessible locator remains for AuthenticatedCompliance to render and then clear after acknowledgement');
});

test('dashboard operational jobs use server numbered pages without draining legacy lists',async()=>{
  const calls:Array<any>=[];
  const first={...fixtureDetail().job,id:'dashboard-first',title:'Dashboard first page'};
  const second={...fixtureDetail().job,id:'dashboard-second',title:'Dashboard second page'};
  const api={list:async()=>{throw new Error('dashboard must not drain legacy lists');},
    listAllPage:async(options:any)=>{calls.push(options);return {jobs:[options.page===2?second:first],page:options.page,page_size:10,total_count:21,total_pages:3};},
    detail:async()=>fixtureDetail()};
  await mounted(async({container})=>{
    assert.match(container.textContent??'',/Dashboard first page/);
    assert.equal(calls[0]?.page,1);assert.equal(calls[0]?.pageSize,10);
    const next=container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');assert.ok(next);
    await act(async()=>{next!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.page,2);assert.match(container.textContent??'',/Dashboard second page/);
    const previous=container.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]');assert.ok(previous);
    await act(async()=>{previous!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.page,1);assert.match(container.textContent??'',/Dashboard first page/);
  },{api,screen:'dashboard',initialJob:null});
});

test('dashboard pager handles long ranges, search, workspace switching and empty results',async()=>{
  const calls:Array<{scope:string;options:any}>=[];
  const row={...fixtureDetail().job,id:'dashboard-pager',title:'Paged dashboard row'};
  const page=(scope:string,options:any)=>{calls.push({scope,options});return Promise.resolve({jobs:options.q==='empty'?[]:[row],page:options.page,page_size:10,total_count:options.q==='empty'?0:120,total_pages:options.q==='empty'?0:12});};
  const api={list:async()=>{throw new Error('must use page endpoint');},listAllPage:(options:any)=>page('all',options),listPage:(workspace:string,options:any)=>page(workspace,options),detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const next=()=>container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!;
    for(let i=0;i<7;i++)await act(async()=>{next().click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.page,8);assert.equal(container.querySelector('button[aria-label="Page 8"]')?.getAttribute('aria-current'),'page');
    assert.equal(container.querySelectorAll('nav[aria-label="Job pages"] button[aria-current]').length,1);
    assert.ok(container.querySelector('button[aria-label="Page 10"]'));assert.equal(container.querySelector('button[aria-label="Page 1"]'),null);
    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(search);
    await act(async()=>{setInputValue(window,search!,'empty');await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.options.page,1);assert.equal(calls.at(-1)?.options.q,'empty');
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1.*0 jobs/);
    assert.match(container.textContent??'',/No jobs match/);
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value=workspaceId;business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.scope,workspaceId);assert.equal(calls.at(-1)?.options.page,1);assert.equal(calls.at(-1)?.options.q,'empty');
  },{api,screen:'dashboard',initialJob:null});
});

test('dashboard status totals are independent of the displayed server page and preserve overlap',async()=>{
  const calls:Array<any>=[];
  const visible={...fixtureDetail().job,id:'overlap-visible',title:'Visible scheduled and started',status:'OPEN',scheduled:1,started:1};
  const api={list:async()=>{throw new Error('must not drain legacy list');},listAllPage:async(options:any)=>{
    calls.push(options);
    return {jobs:[visible],page:options.page,page_size:10,total_count:25,total_pages:3,dashboard_totals:{open:25,scheduled:12,in_progress:8}};
  },detail:async()=>fixtureDetail()};
  await mounted(async({container})=>{
    assert.match(container.querySelector('[data-testid="dashboard-status-card-open"]')?.textContent??'',/25/);
    assert.match(container.querySelector('[data-testid="dashboard-status-card-scheduled"]')?.textContent??'',/12/);
    assert.match(container.querySelector('[data-testid="dashboard-status-card-in_progress"]')?.textContent??'',/8/);
    const next=container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');assert.ok(next);
    await act(async()=>{next!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[data-testid="dashboard-status-card-open"]')?.textContent??'',/25/);
    assert.equal(calls.filter(call=>call.pageSize===10).at(-1)?.page,2);
    assert.equal(calls.length,2,'totals arrive with each displayed page, without separate count requests');
  },{api,screen:'dashboard',initialJob:null});
});

test('dashboard consumes totals for the current business and archive scope regardless of search or status',async()=>{
  const calls:Array<{scope:string;options:any}>=[];
  const page=async(scope:string,options:any)=>{calls.push({scope,options});return {jobs:[],page:options.page,page_size:10,total_count:0,total_pages:0,dashboard_totals:scope==='all'?{open:30,scheduled:14,in_progress:9}:options.includeArchived?{open:8,scheduled:4,in_progress:3}:{open:6,scheduled:2,in_progress:1}};};
  const api={list:async()=>{throw new Error('legacy drain forbidden');},listAllPage:(options:any)=>page('all',options),listPage:(scope:string,options:any)=>page(scope,options),detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const counts=()=>['open','scheduled','in_progress'].map(key=>container.querySelector(`[data-testid="dashboard-status-card-${key}"] strong`)?.textContent);
    assert.deepEqual(counts(),['30','14','9']);
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]')!;
    await act(async()=>{business.value=workspaceId;business.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(counts(),['6','2','1']);
    const search=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]')!;
    await act(async()=>{setInputValue(window,search,'search with no results');await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(counts(),['6','2','1']);
    const status=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]')!;
    await act(async()=>{status.value='IN_PROGRESS';status.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(counts(),['6','2','1']);assert.equal(calls.at(-1)?.options.status,'IN_PROGRESS');
    const archived=container.querySelector<HTMLInputElement>('input[aria-label="Show archived jobs"]')!;
    await act(async()=>{archived.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(counts(),['8','4','3']);assert.equal(calls.at(-1)?.options.includeArchived,true);
    assert.ok(calls.every(call=>call.options.pageSize===10),'no independent count requests');
  },{api,screen:'dashboard',initialJob:null});
});

test('dashboard status-card change resets numbered page to one',async()=>{
  const calls:any[]=[];const row={...fixtureDetail().job,title:'Dashboard row'};
  const api={list:async()=>[],listAllPage:async(options:any)=>{calls.push(options);return {jobs:[row],page:options.page,page_size:10,total_count:31,total_pages:4};},detail:async()=>fixtureDetail()};
  await mounted(async({container})=>{
    const second=container.querySelector<HTMLButtonElement>('button[aria-label="Page 2"]');assert.ok(second);
    await act(async()=>{second!.click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(calls.at(-1)?.page,2);
    const open=container.querySelector<HTMLButtonElement>('[data-testid="dashboard-status-card-open"]');assert.ok(open);
    // Switching to another supported status and back exercises the state transition.
    const select=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');assert.ok(select);
    await act(async()=>{select!.value='COMPLETED';select!.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    const pageTwo=container.querySelector<HTMLButtonElement>('button[aria-label="Page 2"]');assert.ok(pageTwo);
    await act(async()=>{pageTwo!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    await act(async()=>{open!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(calls.at(-1)?.status,'OPEN');assert.equal(calls.at(-1)?.page,1);
  },{api,screen:'dashboard',initialJob:null});
});

test('dashboard search stays mounted and focused while a page request is pending',async()=>{
  const pending=deferred<{jobs:Job[];page:number;page_size:number;total_count:number;total_pages:number}>();
  const calls:any[]=[];const row={...fixtureDetail().job,title:'Dashboard row'};
  const api={list:async()=>[],listAllPage:(options:any)=>{calls.push(options);return options.q?pending.promise:Promise.resolve({jobs:[row],page:1,page_size:10,total_count:1,total_pages:1});},detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const input=container.querySelector<HTMLInputElement>('input[aria-label="Search jobs"]');assert.ok(input);Object.assign(input!,{attachEvent:()=>{},detachEvent:()=>{}});input!.focus();
    await act(async()=>{setInputValue(window,input!,'a');await Promise.resolve();});
    assert.equal(container.querySelector('input[aria-label="Search jobs"]'),input,'pending request must not unmount the search');
    assert.equal(window.document.activeElement,input,'typing keeps keyboard focus');
    await act(async()=>{setInputValue(window,input!,'ab');await Promise.resolve();});
    assert.equal(calls.at(-1)?.q,'ab');
    await act(async()=>{pending.resolve({jobs:[],page:1,page_size:10,total_count:0,total_pages:0});await Promise.resolve();});
  },{api,screen:'dashboard',initialJob:null});
});

test('scheduled and in-progress filters use numbered server requests without legacy draining',async()=>{
  const calls:any[]=[];const row={...fixtureDetail().job,title:'Filtered row',status:'OPEN',scheduled:1,started:1};
  const page=async(options:any)=>{calls.push(options);return {jobs:[row],page:options.page,page_size:10,total_count:15,total_pages:2,dashboard_totals:{open:25,scheduled:12,in_progress:8}};};
  const api={list:async()=>{throw new Error('must not fetch every job');},listAllPage:page,listPage:async(_workspace:string,options:any)=>page(options),detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const status=container.querySelector<HTMLSelectElement>('select[aria-label="Status"]');assert.ok(status);
    for(const value of ['SCHEDULED','IN_PROGRESS']){
      await act(async()=>{status!.value=value;status!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
      assert.equal(calls.at(-1)?.status,value);assert.equal(calls.at(-1)?.page,1);assert.equal(calls.at(-1)?.pageSize,10);
      assert.match(container.textContent??'',/Filtered row/);
    }
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value=workspaceId;business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    for(const value of ['SCHEDULED','IN_PROGRESS']){
      await act(async()=>{status!.value=value;status!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
      assert.equal(calls.at(-1)?.status,value);assert.equal(calls.at(-1)?.pageSize,10);
    }
  },{api,screen:'jobs',initialJob:null});
});

test('dashboard clamps a selected page when server totals shrink',async()=>{
  const calls:Array<{mode:string;page:number}>=[];let mode='full';const row={...fixtureDetail().job,title:'Dashboard current page'};
  const api={list:async()=>[],listAllPage:async(options:any)=>{calls.push({mode,page:options.page});return {jobs:mode==='shrunk'&&options.page>2?[]:[row],page:options.page,page_size:10,total_count:mode==='full'?30:11,total_pages:mode==='full'?3:2};},detail:async()=>fixtureDetail()};
  const memberships=[{workspace_id:workspaceId,name:'Solarcell',role:'owner_admin'}];
  await mounted(async({container,root})=>{
    const third=container.querySelector<HTMLButtonElement>('button[aria-label="Page 3"]');assert.ok(third);
    await act(async()=>{third!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 3 of 3/);
    mode='shrunk';
    await act(async()=>{root.render(React.createElement(ComplianceWork,{actorId,api:{...api} as any,memberships,screen:'dashboard',activeWorkspace:workspaceId,onJobs:()=>{},onLogin:async()=>{}}));await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(calls.filter(call=>call.mode==='shrunk').map(call=>call.page),[3,2]);
    assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 2 of 2/);
  },{api,screen:'dashboard',initialJob:null,memberships});
});

test('dashboard ignores a delayed global page after switching businesses',async()=>{
  const pending=deferred<{jobs:Job[];page:number;page_size:number;total_count:number;total_pages:number}>();
  const globalJob={...fixtureDetail().job,id:'global-pending',title:'Stale global page'};
  const workspaceJob={...fixtureDetail().job,id:'workspace-active',title:'Active workspace page'};
  const calls:Array<string>=[];
  const api={list:async()=>[],listAllPage:(options:any)=>{calls.push('global '+options.page);return options.page===2?pending.promise:Promise.resolve({jobs:[globalJob],page:1,page_size:10,total_count:20,total_pages:2});},
    listPage:async(workspace:string,options:any)=>{calls.push(workspace+' '+options.page);return {jobs:[workspaceJob],page:options.page,page_size:10,total_count:1,total_pages:1};},detail:async()=>fixtureDetail()};
  await mounted(async({container,window})=>{
    const next=container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');assert.ok(next);
    await act(async()=>{next!.click();await Promise.resolve();});
    const business=container.querySelector<HTMLSelectElement>('select[aria-label="Business"]');assert.ok(business);
    await act(async()=>{business!.value=workspaceId;business!.dispatchEvent(new window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/Active workspace page/);
    await act(async()=>{pending.resolve({jobs:[globalJob],page:2,page_size:10,total_count:20,total_pages:2});await Promise.resolve();});
    assert.match(container.textContent??'',/Active workspace page/);assert.doesNotMatch(container.textContent??'',/Stale global page/);
    assert.equal(calls.at(-1),workspaceId+' 1');assert.match(container.querySelector('[data-testid="job-pagination"]')?.textContent??'',/Page 1 of 1/);
  },{api,screen:'dashboard',initialJob:null});
});

test('server autofill on save permits signed correction and preserves evidence across answer versions',async()=>{
  const server=fixtureDetail(), requirement=server.requirements[0]!;
  requirement.answer_version=0;requirement.answers={};requirement.fields=[{key:'job_ref',label:'Job reference',type:'READONLY_AUTOFILL'},{key:'notes',label:'Notes',type:'LONG_TEXT'}];
  const signatures:Array<{version:number;answers:Record<string,unknown>;photos:string[]}>=[];
  const api={list:async()=>[structuredClone(server.job)],detail:async()=>structuredClone(server),
    save:async(_job:Job,r:Requirement,answers:Record<string,unknown>)=>{
      assert.equal(r.answer_version,requirement.answer_version);assert.equal(Object.hasOwn(answers,'job_ref'),false);
      requirement.answer_version++;requirement.answers={...answers,job_ref:'Trusted job reference'};requirement.signed_digest=null;
      if(requirement.answer_version===1){requirement.photos=[{id:'photo-1',bytes:10},{id:'photo-2',bytes:10},{id:'photo-3',bytes:10}];server.job.photo_count=3;}
      server.job.version++;return {answer_version:requirement.answer_version};
    },
    sign:async(_actor:string,_job:Job,r:Requirement)=>{assert.equal(r.answer_version,requirement.answer_version);signatures.push({version:r.answer_version,answers:structuredClone(requirement.answers),photos:requirement.photos.map(photo=>photo.id)});requirement.signed_digest='signed-'+r.answer_version;server.job.version++;return {};}};
  await mounted(async({container,window})=>{
    const button=(label:string)=>{const found=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(item=>item.textContent?.trim()===label);assert.ok(found,label);return found;};
    const notes=()=>{const found=container.querySelector<HTMLTextAreaElement>('#cw-field-notes');assert.ok(found);return found;};
    await act(async()=>{setTextareaValue(window,notes(),'Original note');});
    assert.equal(button('Save answers').disabled,false);
    await act(async()=>{button('Save answers').click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-job_ref')?.value,'Trusted job reference');
    assert.equal(container.querySelector<HTMLInputElement>('#cw-field-job_ref')?.disabled,true);
    assert.equal(container.querySelectorAll('button').length>0,true);
    let confirmation=container.querySelector<HTMLInputElement>('input[type="checkbox"]');assert.ok(confirmation&&!confirmation.disabled);
    await act(async()=>confirmation!.click());
    await act(async()=>{button('Sign current version').click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(container.textContent??'',/Signed snapshot recorded/);
    const correction=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(item=>item.textContent?.trim()==='Start a correction');
    if(correction)await act(async()=>correction.click());
    await act(async()=>{setTextareaValue(window,notes(),'Corrected note');});
    assert.equal(button('Save answers').disabled,false,'the correction save must not be blocked by a false draft conflict');
    await act(async()=>{button('Save answers').click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(server.requirements[0]!.answer_version,2);assert.equal(server.requirements[0]!.photos.length,3);
    confirmation=container.querySelector<HTMLInputElement>('input[type="checkbox"]');assert.ok(confirmation&&!confirmation.disabled&&!confirmation.checked);
    await act(async()=>confirmation!.click());
    await act(async()=>{button('Sign current version').click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.deepEqual(signatures.map(s=>s.version),[1,2]);
    assert.equal(signatures[0]!.answers.notes,'Original note');assert.equal(signatures[1]!.answers.notes,'Corrected note');
    assert.deepEqual(signatures[1]!.photos,['photo-1','photo-2','photo-3']);
  },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey});
});

test('a save receipt does not acknowledge a later concurrent answer version',async()=>{
 const server=fixtureDetail(),r=server.requirements[0]!;r.answer_version=0;r.answers={};
 const api={list:async()=>[structuredClone(server.job)],detail:async()=>structuredClone(server),
  save:async(_job:Job,_r:Requirement,answers:Record<string,unknown>)=>{
   r.answer_version=2;r.answers={...answers};server.job.version++;return {answer_version:1};
  }};
 await mounted(async({container,window})=>{
  const input=container.querySelector<HTMLInputElement>('#cw-field-result');assert.ok(input);
  await act(async()=>{setInputValue(window,input,'Submitted value');});
  const save=Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers');assert.ok(save&&!save.disabled);
  await act(async()=>{save.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.match(container.textContent??'',/changed from version 0 to version 2/);
  assert.equal(container.querySelector<HTMLInputElement>('#cw-field-result')?.value,'Submitted value');
  assert.equal(Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent?.trim()==='Save answers')?.disabled,true);
 },{api,initialJob:{workspace_id:workspaceId,id:jobId},initialOccurrenceKey:occurrenceKey});
});
