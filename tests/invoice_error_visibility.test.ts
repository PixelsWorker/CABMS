import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { JobInvoicePanel } from '../src/views/JobInvoicePanel.tsx';
import { invoicesClient } from '../src/services/invoicesClient.ts';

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
    assert.ok([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Create MYOB invoice'));
    assert.equal([...dom.window.document.querySelectorAll('button')].some(x=>x.textContent==='Rebuild invoice draft'),false);
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;
    for(const [name,desc] of saved) {if(desc) Object.defineProperty(globalThis,name,desc);else Reflect.deleteProperty(globalThis,name);}
    dom.window.close();
  }
});
