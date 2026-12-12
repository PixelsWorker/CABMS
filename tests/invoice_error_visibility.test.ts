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
