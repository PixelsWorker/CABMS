import test from 'node:test';
import assert from 'node:assert/strict';
import { jobsClient } from '../src/services/complianceJobsClient.ts';
import { ManualBaselineAdministration } from '../src/components/ManualBaselineAdministration.tsx';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('baseline write sends exact version, idempotency key, and stable body on retry', async () => {
  const previous = globalThis.fetch;
  const requests: Array<{method:string; headers:Headers; body?:unknown}> = [];
  let writes = 0;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push({method:request.method, headers:request.headers, body:request.method==='POST'?await request.json():undefined});
    if (request.method === 'GET') return Response.json({configured:true,version:2,revision_ids:['rev-a']});
    writes++;
    return writes === 1 ? new Response('', {status:503}) : Response.json({configured:true,version:3,revision_ids:['rev-a']});
  };
  try {
    const api = jobsClient(async ()=>'synthetic-token');
    const body = {brand_id:'solarcell',context_key:'GENERAL' as const,revision_ids:['rev-a'],approval_reference:'SYNTH-01',reason:'Approved synthetic baseline'};
    await assert.rejects(api.setManualBaseline('solarcell', body, 2, 'stable-key'));
    const second = await api.setManualBaseline('solarcell', body, 2, 'stable-key');
    assert.equal(second.version,3);
    assert.equal(requests.length,2);
    assert.equal(requests[0].headers.get('If-Match'),'"2"');
    assert.equal(requests[1].headers.get('If-Match'),'"2"');
    assert.equal(requests[0].headers.get('Idempotency-Key'),'stable-key');
    assert.equal(requests[1].headers.get('Idempotency-Key'),'stable-key');
    assert.deepEqual(requests[0].body,requests[1].body);
  } finally { globalThis.fetch = previous; }
});

test('office staff sees no invented status or write controls; owner admin is read-only', () => {
  const session = { workspaceId:'solarcell', token:async()=>'synthetic-token' } as any;
  const office = renderToStaticMarkup(React.createElement(ManualBaselineAdministration,{session,brandId:'solarcell',role:'office_staff'}));
  assert.match(office,/does not display baseline status to this role/);
  assert.doesNotMatch(office,/Status:|Review &amp; Confirm|Confirm &amp; Seal/);
  const owner = renderToStaticMarkup(React.createElement(ManualBaselineAdministration,{session,brandId:'solarcell',role:'owner_admin'}));
  assert.match(owner,/read-only/i);
  assert.doesNotMatch(owner,/Confirm &amp; Seal/);
  const mismatchedWorkspace = renderToStaticMarkup(React.createElement(ManualBaselineAdministration,{session,brandId:'cctv',role:'super_admin'}));
  assert.match(mismatchedWorkspace,/Switch to the matching active workspace/);
  assert.doesNotMatch(mismatchedWorkspace,/Status:|Confirm &amp; Seal/);
});

test('baseline client scopes GET/write paths to the selected workspace and GENERAL business', async () => {
  const previous = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init); requests.push(request);
    return request.method==='GET'
      ? Response.json({configured:false,brand_id:'solarcell',context_key:'GENERAL',version:0,revision_ids:[]})
      : Response.json({configured:true,version:1,revision_ids:[]});
  };
  try {
    const api=jobsClient(async()=>'synthetic-token');
    await api.manualBaselineForBrand('solarcell','solarcell');
    await api.setManualBaseline('solarcell',{brand_id:'solarcell',context_key:'GENERAL',revision_ids:[],approval_reference:'SYNTH-02',reason:'Approved synthetic test'},0,'scope-key');
    assert.match(new URL(requests[0].url).pathname,/\/workspaces\/solarcell\/compliance-jobs$/);
    assert.match(new URL(requests[0].url).search,/context_key=GENERAL/);
    assert.equal(new URL(requests[1].url).searchParams.get('operation'),'SET_BASELINE');
    assert.equal(requests[1].headers.get('If-Match'),'"0"');
  } finally { globalThis.fetch=previous; }
});

test('unavailable pinned revision must be explicitly removed before confirm can open', async () => {
  const { JSDOM } = await import('jsdom');
  const { act } = await import('react');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const domGlobals = ['window','document','navigator','HTMLElement','HTMLInputElement','HTMLTextAreaElement'];
  const prior = new Map(domGlobals.map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const key of domGlobals) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:(dom.window as any)[key]});
  const { createRoot } = await import('react-dom/client');
  const priorAct=(globalThis as any).IS_REACT_ACT_ENVIRONMENT; (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    return url.pathname.endsWith('/form-definitions') ? Response.json([]) : Response.json({configured:true,version:4,revision_ids:['gone-revision']});
  };
  try {
    const root=createRoot(document.getElementById('root')!);
    const session={workspaceId:'solarcell',token:async()=>'synthetic-token',profile:{user:{id:'synthetic-actor'}}} as any;
    await act(async()=>{root.render(React.createElement(ManualBaselineAdministration,{session,brandId:'solarcell',role:'super_admin'})); await new Promise(r=>setTimeout(r,0));});
    const confirm=document.querySelector('button')!;
    assert.equal(confirm.textContent,'Reload baseline');
    assert.ok([...document.querySelectorAll('button')].find(b=>b.textContent==='Review & Confirm')?.disabled);
    assert.match(document.body.textContent??'',/gone-revision is unavailable/);
    await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='Remove from proposed baseline')!.click();});
    const approval=document.querySelector('input[required]') as HTMLInputElement; const reason=document.querySelector('textarea[required]') as HTMLTextAreaElement;
    await act(async()=>{const setInput=Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!; setInput.call(approval,'SYNTH-UI'); approval.dispatchEvent(new dom.window.Event('input',{bubbles:true})); approval.dispatchEvent(new dom.window.Event('change',{bubbles:true})); const setText=Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!; setText.call(reason,'Synthetic approval reason'); reason.dispatchEvent(new dom.window.Event('input',{bubbles:true})); reason.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    assert.doesNotMatch(document.body.textContent??'',/gone-revision is unavailable/);
    assert.match(document.body.textContent??'',/Review & Confirm/);
    await act(async()=>{root.unmount();});
  } finally {
    globalThis.fetch=previousFetch;
    for(const [key,descriptor] of prior){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete (globalThis as any)[key];} (globalThis as any).IS_REACT_ACT_ENVIRONMENT=priorAct;
    dom.window.close();
  }
});

let harnessSequence=0;
async function baselineDomHarness(fetcher: (request:Request)=>Promise<Response>, actor=`synthetic-actor-${++harnessSequence}`) {
  const { JSDOM } = await import('jsdom');
  const { act } = await import('react');
  const dom = new JSDOM('<div id="root"></div>', { url:'http://localhost' });
  const domGlobals=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLTextAreaElement','Event'];
  const prior=new Map(domGlobals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of domGlobals)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:(dom.window as any)[key]});
  const { createRoot } = await import('react-dom/client');
  const priorAct=(globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const previousFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>fetcher(new Request(input,init));
  let root: ReturnType<typeof createRoot> | null=null;
  const session=(userId=actor)=>({workspaceId:'solarcell',token:async()=>'synthetic-token',profile:{user:{id:userId}}} as any);
  const mount=async(brandId:'solarcell'|'cctv'='solarcell',userId=actor,isActive=true)=>act(async()=>{root=createRoot(document.getElementById('root')!);root.render(React.createElement(ManualBaselineAdministration,{session:session(userId),brandId,role:'super_admin',isActive}));await new Promise(r=>setTimeout(r,20));});
  const click=async(label:string)=>act(async()=>{const button=[...document.querySelectorAll('button')].find(item=>item.textContent===label);assert.ok(button,`Missing button: ${label}; visible buttons: ${[...document.querySelectorAll('button')].map(item=>item.textContent).join('|')}; text: ${document.body.textContent}`);assert.equal(button!.disabled,false,`Button disabled: ${label}`);button!.click();await new Promise(r=>setTimeout(r,0));});
  const fill=async()=>act(async()=>{
    const input=document.querySelector('input[required]') as HTMLInputElement, textarea=document.querySelector('textarea[required]') as HTMLTextAreaElement;
    const setInput=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
    const setText=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!;
    setInput.call(input,'SYNTH-UI');(input as any)._valueTracker?.setValue('');input.dispatchEvent(new dom.window.InputEvent('input',{bubbles:true,data:'SYNTH-UI',inputType:'insertText'}));
    setText.call(textarea,'Synthetic approval reason');(textarea as any)._valueTracker?.setValue('');textarea.dispatchEvent(new dom.window.InputEvent('input',{bubbles:true,data:'Synthetic approval reason',inputType:'insertText'}));
    await new Promise(r=>setTimeout(r,0));
  });
  const unmount=async()=>act(async()=>{root?.unmount();root=null;});
  const close=()=>{globalThis.fetch=previousFetch;for(const [key,descriptor] of prior){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete (globalThis as any)[key];}(globalThis as any).IS_REACT_ACT_ENVIRONMENT=priorAct;dom.window.close();};
  return {dom,mount,click,fill,unmount,close};
}

const readyBaseline=()=>Response.json({configured:true,brand_id:'solarcell',context_key:'GENERAL',version:4,revision_ids:['rev-a']});
const readyForms=()=>Response.json([{id:'form-a',title:'Safety form',display_version:'v1',brand_id:'solarcell',status:'ACTIVE',published_revision_id:'rev-a'}]);

test('conflict reload failure followed by later successful reload never revives confirmation', async()=>{
  const writes:Request[]=[];let baselineReads=0;
  const ui=await baselineDomHarness(async request=>{
    const url=new URL(request.url);
    if(request.method==='POST'){writes.push(request);return new Response('',{status:412});}
    if(url.pathname.endsWith('/form-definitions'))return readyForms();
    baselineReads++;return baselineReads===2?new Response('',{status:503}):readyBaseline();
  });
  try {
    await ui.mount();await ui.fill();await ui.click('Review & Confirm');await ui.click('Confirm & Seal');
    assert.equal(writes.length,1);
    assert.match(document.body.textContent??'',/reload failed/i);
    assert.equal(document.querySelector('[role="dialog"]'),null);
    await ui.click('Reload baseline');
    assert.match(document.body.textContent??'',/Baseline reloaded successfully/);
    assert.equal(document.querySelector('[role="dialog"]'),null);
    assert.equal(document.querySelector('button')?.textContent,'Reload baseline');
  } finally {await ui.unmount();ui.close();}
});

test('ambiguous retry survives remount exactly but cannot write for another actor or business', async()=>{
  const actor='synthetic-ambiguous-retry-actor';
  const writes:Request[]=[];let availability=0;
  const ui=await baselineDomHarness(async request=>{
    const url=new URL(request.url);
    if(request.method==='POST'){writes.push(request);return new Response('',{status:503});}
    if(url.pathname.endsWith('/form-definitions'))return availability++===0?readyForms():Response.json([]);
    return readyBaseline();
  },actor);
  try {
    await ui.mount();await ui.fill();await ui.click('Review & Confirm');await ui.click('Confirm & Seal');
    assert.match(document.body.textContent??'',/response was ambiguous/i);
    assert.equal(writes.length,1);
    const firstBody=await writes[0].clone().json();const firstHeaders={match:writes[0].headers.get('If-Match'),key:writes[0].headers.get('Idempotency-Key')};
    await ui.unmount();await ui.mount('solarcell',actor);
    assert.equal(document.querySelector('button')?.textContent,'Reload baseline');
    assert.match(document.body.textContent??'',/Retry same request/);
    await ui.click('Retry same request');
    assert.equal(writes.length,2);
    assert.deepEqual(await writes[1].clone().json(),firstBody);
    assert.equal(writes[1].headers.get('If-Match'),firstHeaders.match);
    assert.equal(writes[1].headers.get('Idempotency-Key'),firstHeaders.key);
    const beforeWrongScope=writes.length;
    await ui.unmount();await ui.mount('solarcell','different-actor');
    assert.doesNotMatch(document.body.textContent??'',/Retry same request/);
    await ui.unmount();await ui.mount('cctv',actor);
    assert.match(document.body.textContent??'',/matching active workspace/);
    assert.equal(writes.length,beforeWrongScope);
  } finally {await ui.unmount();ui.close();}
});

test('definitive rejection does not resurrect retry after remount', async()=>{
  const writes:Request[]=[];
  const ui=await baselineDomHarness(async request=>{
    const url=new URL(request.url);
    if(request.method==='POST'){writes.push(request);return new Response(JSON.stringify({detail:'Rejected'}),{status:422,headers:{'Content-Type':'application/json'}});}
    return url.pathname.endsWith('/form-definitions')?readyForms():readyBaseline();
  });
  try {
    await ui.mount();await ui.fill();await ui.click('Review & Confirm');await ui.click('Confirm & Seal');
    assert.equal(writes.length,1);assert.doesNotMatch(document.body.textContent??'',/Retry same request/);
    await ui.unmount();await ui.mount();
    assert.doesNotMatch(document.body.textContent??'',/Retry same request/);
    assert.ok([...document.querySelectorAll('button')].some(button=>button.textContent==='Review & Confirm'));
    assert.equal(writes.length,1);
  } finally {await ui.unmount();ui.close();}
});

test('removing unavailable revision changes only the proposal, not displayed sealed baseline pre-write', async()=>{
  let writes=0;
  const ui=await baselineDomHarness(async request=>{
    const url=new URL(request.url);
    if(request.method==='POST'){writes++;return Response.json({configured:true,version:5,revision_ids:[]});}
    return url.pathname.endsWith('/form-definitions')?Response.json([]):readyBaseline();
  });
  try {
    await ui.mount();
    assert.match(document.body.textContent??'',/Status: Sealed.*version 4/);
    assert.match(document.body.textContent??'',/rev-a is unavailable/);
    await ui.click('Remove from proposed baseline');
    assert.match(document.body.textContent??'',/Status: Sealed.*version 4/);
    assert.equal(writes,0);
    assert.ok([...document.querySelectorAll('button')].some(button=>button.textContent==='Review & Confirm'));
  } finally {await ui.unmount();ui.close();}
});
