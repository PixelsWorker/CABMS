import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { JobInvoicePanel } from '../src/views/JobInvoicePanel.tsx';
import { invoicesClient } from '../src/services/invoicesClient.ts';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';

test('invoice policy rejection remains visible after an unrelated client refresh', async () => {
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  globalThis.fetch=async (_input,init)=>init?.method==='POST'
    ? Response.json({code:'INVOICE_POLICY_REQUIRED',request_id:'synthetic'}, {status:409})
    : Response.json({invoice:null});
  const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>root.render(React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'synthetic'),canManage:true,offline:false}));
  try {
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    const button=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Prepare invoice draft');
    assert.ok(button);
    await act(async()=>{button.click();await new Promise(r=>setTimeout(r,10));});
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent??'',/Accounting policy and legal issuer verification/);
    assert.match(dom.window.document.querySelector('[role="note"]')?.textContent??'',/company identity, sales account, and GST tax code/);
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent??'',/Accounting policy and legal issuer verification/);
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});

test('invoice rejection received during a client refresh is not lost', async () => {
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  let release!: (response: Response)=>void;const pending=new Promise<Response>(resolve=>{release=resolve});
  globalThis.fetch=async (_input,init)=>init?.method==='POST'?pending:Response.json({invoice:null});
  const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>root.render(React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'synthetic'),canManage:true,offline:false}));
  try {
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    const button=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Prepare invoice draft');assert.ok(button);
    await act(async()=>{button.click();await Promise.resolve();});
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    await act(async()=>{release(Response.json({code:'INVOICE_POLICY_REQUIRED'}, {status:409}));await new Promise(r=>setTimeout(r,10));});
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent??'',/Accounting policy and legal issuer verification/);
  } finally {
    release(Response.json({code:'INVOICE_POLICY_REQUIRED'}, {status:409}));await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}dom.window.close();
  }
});

test('stale invoice draft exposes an audited rebuild action and preserves issue gating', async () => {
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','HTMLTextAreaElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  let invoice:any={id:'invoice-fixture',job_id:'job-fixture',quote_id:null,status:'DRAFT',version:7,reference:'CABMS-QA-invoice-fixture',
    provider_mode:'synthetic',issue_date:'2026-12-01',due_date:'2026-12-15',financial_revision:1,can_recover:false,can_rebuild:true,
    currency:'AUD',subtotal_cents:36950,gst_cents:0,total_cents:36950,issuer_name:'Synthetic Issuer',issuer_abn:'12345678901',
    customer_name:'Synthetic Customer',lines:[{description:'Synthetic service',quantity:1,unit_amount_cents:36950,tax_treatment:'GST_FREE',total_cents:36950}],
    provider_number:null,payment_state:null,balance_due_cents:null,issue_code:null,can_reconcile:false};
  const calls:Array<{url:string;method:string;headers:HeadersInit|undefined;body?:string}> = [];
  globalThis.fetch=async(input,init)=>{
    const url=String(input);calls.push({url,method:init?.method??'GET',headers:init?.headers,body:init?.body as string|undefined});
    if(init?.method==='POST'){
      assert.match(url,/action=rebuild/);
      invoice={...invoice,version:8,financial_revision:2,can_rebuild:false,total_cents:52000,subtotal_cents:52000,
        lines:[{...invoice.lines[0],description:'Current approved service',unit_amount_cents:52000,total_cents:52000}]};
    }
    return Response.json({invoice});
  };
  const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>root.render(React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',
    api:invoicesClient(async()=>'synthetic'),canManage:true,offline:false}));
  try {
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    assert.ok([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Rebuild invoice draft'));
    assert.equal([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Create MYOB invoice'),false);
    const textarea=dom.window.document.querySelector('textarea') as HTMLTextAreaElement;
    const propsKey=Object.keys(textarea).find(key=>key.startsWith('__reactProps$'));
    assert.ok(propsKey,'mounted rebuild reason field has a React change handler');
    await act(async()=>{(textarea as unknown as Record<string,{onChange:(event:{target:{value:string}})=>void}>)[propsKey!].onChange({target:{value:'Price update approved'}});});
    const rebuild=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Rebuild invoice draft') as HTMLButtonElement;
    assert.ok(rebuild && !rebuild.disabled);
    await act(async()=>{rebuild.click();await new Promise(r=>setTimeout(r,10));});
    const post=calls.find(call=>call.method==='POST');
    assert.ok(post);
    assert.match(post!.url,/action=rebuild/);
    assert.equal(new Headers(post!.headers).get('If-Match'),'"7"');
    assert.deepEqual(JSON.parse(post!.body!),{reason:'Price update approved'});
    assert.match(dom.window.document.body.textContent??'',/Current approved service/);
    assert.ok([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Review invoice before sending'));
    assert.equal([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Rebuild invoice draft'),false);
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});

test('invoice issue requires explicit review and confirmation, then uncertain state cannot be resubmitted', async () => {
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','HTMLInputElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  let invoice:any={id:'invoice-review',job_id:'job-fixture',quote_id:'quote-fixture',status:'DRAFT',version:9,reference:'CABMS-QA-review-1',
    provider_mode:'synthetic',issue_date:'2026-12-01',due_date:'2026-12-15',financial_revision:3,can_recover:false,can_rebuild:false,
    currency:'AUD',subtotal_cents:10000,gst_cents:1000,total_cents:11000,issuer_name:'Synthetic issuer',issuer_abn:'12345678901',
    customer_name:'Synthetic customer',lines:[{description:'Approved synthetic service',quantity:2,unit_amount_cents:5000,tax_treatment:'GST',total_cents:10000}],
    provider_number:null,payment_state:null,balance_due_cents:null,issue_code:null,can_reconcile:false};
  const calls:Array<{url:string;method:string;headers:HeadersInit|undefined}> = [];
  globalThis.fetch=async(input,init)=>{
    const url=String(input);const method=init?.method??'GET';calls.push({url,method,headers:init?.headers});
    if(method==='POST') { assert.match(url,/action=issue/); invoice={...invoice,status:'UNCERTAIN',version:10,issue_code:'PROVIDER_OUTCOME_UNVERIFIED',can_reconcile:true}; }
    return Response.json({invoice});
  };
  const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>root.render(React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'synthetic'),canManage:true,offline:false}));
  try {
    await act(async()=>{render();await new Promise(r=>setTimeout(r,10));});
    assert.match(dom.window.document.body.textContent??'',/Financial revision3/);
    assert.match(dom.window.document.body.textContent??'',/Approved synthetic service/);
    assert.match(dom.window.document.body.textContent??'',/\$110\.00/);
    const create=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='Review invoice before sending') as HTMLButtonElement;
    assert.ok(create);
    await act(async()=>{create.click();});
    assert.equal(calls.filter(call=>call.method==='POST').length,0,'opening review does not submit the invoice');
    const acknowledgement=dom.window.document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.ok(acknowledgement);
    const confirm=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='Confirm and send invoice') as HTMLButtonElement;
    assert.ok(confirm && confirm.disabled);
    await act(async()=>{acknowledgement.click();});
    assert.equal(confirm.disabled,false);
    await act(async()=>{confirm.click();await new Promise(r=>setTimeout(r,10));});
    const post=calls.find(call=>call.method==='POST');assert.ok(post);
    assert.equal(new Headers(post.headers).get('If-Match'), '"9"');
    assert.match(post.url,/action=issue/);
    assert.match(dom.window.document.body.textContent??'',/outcome is uncertain/i);
    assert.equal([...dom.window.document.querySelectorAll('button')].some(button=>button.textContent==='Create MYOB invoice'),false);
    assert.ok([...dom.window.document.querySelectorAll('button')].some(button=>button.textContent==='Check MYOB for invoice'));
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});

test('invoice setup reports actual saved issuer omissions only to an authorized Super Admin', async () => {
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  globalThis.fetch=async input=>{
    const url=input instanceof Request?input.url:String(input);
    if(url.endsWith('/legal-details')) return Response.json({id:'issuer-fixture',workspace_id:'solarcell',legal_issuer_name:'',abn:null,
      electrical_licence:null,acma_cabler_registration:null,qbcc_licence:null,version:1,transition_nonce:null,updated_at:'2026-12-14'});
    return Response.json({invoice:null});
  };
  const root=createRoot(dom.window.document.getElementById('root')!);
  const session={profile:{user:{id:'super-admin',email:'admin@example.invalid'},memberships:[{workspace_id:'solarcell',role:'super_admin',name:'Solarcell'}]},loading:false,error:'',
    login:async()=>{},logout:async()=>{},token:async()=>'fixture-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}} as unknown as Session;
  try {
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},
      React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'fixture-token'),canManage:true,offline:false}))));
    await act(async()=>{await new Promise(r=>setTimeout(r,20));});
    const prerequisites=dom.window.document.querySelector('[data-testid="invoice-setup-prerequisites"]');
    assert.ok(prerequisites);
    assert.match(prerequisites.textContent??'',/Legal issuer name: missing/);
    assert.match(prerequisites.textContent??'',/ABN: missing or not 11 digits/);
    assert.match(prerequisites.textContent??'',/does not verify the issuer or licences/);
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});

test('invoice setup distinguishes missing issuer, expired session, denied access, and transient read failure', async () => {
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  let legalStatus=404;
  let invalidations=0;
  globalThis.fetch=async input=>{
    const url=input instanceof Request?input.url:String(input);
    if(url.endsWith('/legal-details')) return legalStatus===200
      ? Response.json({id:'issuer-fixture',workspace_id:'solarcell',legal_issuer_name:'Example Issuer',abn:'12345678901',
        electrical_licence:null,acma_cabler_registration:null,qbcc_licence:null,version:1,transition_nonce:null,updated_at:'2026-12-14'})
      : Response.json({code:legalStatus===404?'RESOURCE_NOT_FOUND':legalStatus===401?'AUTHENTICATION_REQUIRED':legalStatus===403?'ACCESS_DENIED':'SERVICE_UNAVAILABLE'}, {status:legalStatus});
    return Response.json({invoice:null});
  };
  const container=dom.window.document.getElementById('root')!;
  const cases=[
    {status:404,expected:/No legal issuer record is configured/,invalidates:false},
    {status:401,expected:/session could not read legal issuer details/,invalidates:true},
    {status:403,expected:/Access to legal issuer details was denied/,invalidates:false},
    {status:503,expected:/could not be checked/,invalidates:false},
  ];
  try {
    for(const item of cases) {
      legalStatus=item.status;
      const invalidationsBefore=invalidations;
      const session={profile:{user:{id:'super-admin',email:'admin@example.invalid'},memberships:[{workspace_id:'solarcell',role:'super_admin',name:'Solarcell'}]},loading:false,error:'',
        login:async()=>{},logout:async()=>{},token:async()=>'fixture-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{invalidations++;}} as unknown as Session;
      const root=createRoot(container);
      await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},
        React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'fixture-token'),canManage:true,offline:false}))));
      await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});
      assert.match(container.querySelector('[data-testid="invoice-setup-prerequisites"]')?.textContent??'',item.expected,`HTTP ${item.status} presentation`);
      assert.equal(invalidations-invalidationsBefore,item.invalidates?1:0,`HTTP ${item.status} session invalidation`);
      await act(async()=>root.unmount());
    }
  } finally {
    globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});

test('invoice setup does not read legal issuer details as an Owner Admin', async () => {
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const saved=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const oldFetch=globalThis.fetch;
  for(const name of names) Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[name]});
  let legalReads=0;
  globalThis.fetch=async input=>{
    const url=input instanceof Request?input.url:String(input);
    if(url.endsWith('/legal-details')) legalReads++;
    return Response.json({invoice:null});
  };
  const root=createRoot(dom.window.document.getElementById('root')!);
  const session={profile:{user:{id:'owner-admin',email:'owner@example.invalid'},memberships:[{workspace_id:'solarcell',role:'owner_admin',name:'Solarcell'}]},loading:false,error:'',
    login:async()=>{},logout:async()=>{},token:async()=>'fixture-token',workspaceId:'solarcell',selectWorkspace:()=>{},invalidate:()=>{}} as unknown as Session;
  try {
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},
      React.createElement(JobInvoicePanel,{workspaceId:'solarcell',jobId:'job-fixture',api:invoicesClient(async()=>'fixture-token'),canManage:true,offline:false}))));
    await act(async()=>{await new Promise(r=>setTimeout(r,20));});
    assert.equal(legalReads,0);
    assert.match(dom.window.document.querySelector('[data-testid="invoice-setup-prerequisites"]')?.textContent??'',/Access to legal issuer details was denied/);
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});
