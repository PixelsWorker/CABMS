import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { WorkspaceSettingsView } from '../src/views/WorkspaceSettingsView.tsx';
import { setApiBase, resetApiBase, setApiFetchHandler, resetApiFetchHandler } from '../src/services/g01Client.ts';

for (const outcome of ['success', 'failure'] as const) test(`authenticated preset selection survives delayed settings ${outcome}`, async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url:'http://localhost'});
  const keys = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const key of keys) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch = globalThis.fetch;
  let resolveSettings!: (response:Response)=>void;
  globalThis.fetch = (async (input:RequestInfo|URL) => String(input).endsWith('/settings')
    ? new Promise<Response>(resolve => { resolveSettings=resolve; })
    : Response.json({})) as typeof fetch;
  const session:Session={profile:{user:{id:'preset-actor',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;
  const Capture=()=>{ctx=useCabms();return null;};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture))));});
    assert.ok(resolveSettings, 'authenticated workspace settings request started');
    await act(async()=>ctx.setVisualPreset('light_neutral'));
    await act(async()=>resolveSettings(outcome==='success'?Response.json({preferred_preset:'dark_company'}):new Response('',{status:500})));
    assert.equal(ctx.visualPreset,'light_neutral');
    assert.equal(dom.window.document.documentElement.getAttribute('data-appearance'),'high_visibility_light');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'neutral');
  } finally {
    await act(async()=>root.unmount()); globalThis.fetch=oldFetch; dom.window.close();
    for(const [key,descriptor] of prior) if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('delayed settings-view hydration does not overwrite an explicit toolbar selection', async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')?Response.json({preferred_preset:'dark_company'}):Response.json({})) as typeof fetch;
  let resolveView!: (response:Response)=>void;
  let resolveSave!: (response:Response)=>void;
  setApiBase('http://localhost');
  setApiFetchHandler(async request=>new URL(request.url).pathname.endsWith('/settings')
    ? new Promise<Response>(resolve=>{if(request.method==='PATCH')resolveSave=resolve;else resolveView=resolve;}) : Response.json({code:'NOT_CONFIGURED'},{status:404}));
  const session:Session={profile:{user:{id:'actor',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView))));});
    assert.ok(resolveView,'settings-view resource load started');
    await act(async()=>ctx.setVisualPreset('light_neutral'));
    await act(async()=>resolveView(Response.json({workspace_id:'solarcell',preferred_preset:'dark_company',version:1},{headers:{ETag:'"1"'}})));
    assert.equal(ctx.visualPreset,'light_neutral');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'neutral');
    const select=dom.window.document.querySelector<HTMLSelectElement>('#ws-preset')!;
    assert.ok(select);
    await act(async()=>{
      const key=Object.keys(select).find(item=>item.startsWith('__reactProps$'))!;
      (select as any)[key].onChange({target:{value:'dark_neutral'}});
    });
    const button=Array.from(dom.window.document.querySelectorAll('button')).find(item=>item.textContent?.trim()==='Save Workspace Settings');
    assert.ok(button);
    await act(async()=>button.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));
    assert.ok(resolveSave,'preset save is pending');
    await act(async()=>ctx.setVisualPreset('light_company'));
    await act(async()=>resolveSave(Response.json({workspace_id:'solarcell',preferred_preset:'dark_neutral',version:2},{headers:{ETag:'"2"'}})));
    assert.equal(ctx.visualPreset,'light_company','older confirmed save cannot replace a newer toolbar selection');
    await act(async()=>{
      const key=Object.keys(select).find(item=>item.startsWith('__reactProps$'))!;
      (select as any)[key].onChange({target:{value:'light_neutral'}});
    });
    resolveSave=undefined as unknown as (response:Response)=>void;
    await act(async()=>button.closest('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));
    assert.ok(resolveSave,'second preset save is pending');
    await act(async()=>resolveSave(Response.json({code:'SERVER_ERROR'},{status:500})));
    assert.equal(ctx.visualPreset,'light_company','failed preset save does not apply an unconfirmed preference');
  } finally {
    await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('provider GET cannot overwrite settings hydration at v2 or later v3, or malformed provider versions', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;
  let resolveProvider!: (response:Response)=>void;
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')
    ? new Promise<Response>(resolve=>{resolveProvider=resolve}) : Response.json({})) as typeof fetch;
  setApiBase('http://localhost');
  setApiFetchHandler(async request=>new URL(request.url).pathname.endsWith('/settings')
    ? Response.json({workspace_id:'solarcell',preferred_preset:'dark_company',version:2},{headers:{ETag:'"2"'}})
    : Response.json({code:'NOT_CONFIGURED'},{status:404}));
  const session:Session={profile:{user:{id:'versioned-actor',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView)))));
    assert.ok(resolveProvider,'provider GET is pending while the settings-view GET starts');
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(ctx.visualPreset,'dark_company','settings version 2 hydrates while provider version 1 is pending');
    await act(async()=>ctx.applyHydratedVisualPreset('light_neutral',3));
    assert.equal(ctx.visualPreset,'light_neutral','settings version 3 advances hydration while provider version 1 is pending');
    await act(async()=>resolveProvider(Response.json({preferred_preset:'dark_neutral',version:'malformed'})));
    assert.equal(ctx.visualPreset,'light_neutral','a provider response without a valid numeric version cannot supersede known settings version 3');
  } finally {
    await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('delayed valid provider version 1 cannot overwrite settings versions 2 then 3', async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;let resolveProvider!:(response:Response)=>void;
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')?new Promise<Response>(resolve=>{resolveProvider=resolve}):Response.json({})) as typeof fetch;
  setApiBase('http://localhost');
  setApiFetchHandler(async request=>new URL(request.url).pathname.endsWith('/settings')?Response.json({workspace_id:'solarcell',preferred_preset:'dark_company',version:2},{headers:{ETag:'"2"'}}):Response.json({code:'NOT_CONFIGURED'},{status:404}));
  const session:Session={profile:{user:{id:'versioned-actor-valid',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView)))));
    assert.ok(resolveProvider,'provider GET is pending');
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    assert.equal(ctx.visualPreset,'dark_company','settings version 2 hydrates first');
    await act(async()=>ctx.applyHydratedVisualPreset('light_neutral',3));
    await act(async()=>resolveProvider(Response.json({preferred_preset:'dark_neutral',version:1})));
    assert.equal(ctx.visualPreset,'light_neutral','valid older provider version 1 cannot replace newer settings version 3');
  } finally {
    await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('saved presets initialize normally and obsolete workspace or actor responses cannot cross scope', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url:'http://localhost'});
  const keys = ['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const key of keys) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;
  const pending:Array<{url:string;resolve:(response:Response)=>void}>=[];
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')
    ? new Promise<Response>(resolve=>pending.push({url:String(input),resolve})) : Response.json({})) as typeof fetch;
  const profile={user:{id:'actor-one',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin' as const},{workspace_id:'smart_home',name:'Smart Home',role:'super_admin' as const}]};
  let session:Session={profile,workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>; const Capture=()=>{ctx=useCabms();return null;};
  const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture))));});
  try {
    await render();
    await act(async()=>pending[0].resolve(Response.json({preferred_preset:'dark_company'})));
    assert.equal(ctx.visualPreset,'dark_company','saved preset initializes without an explicit selection');
    await act(async()=>ctx.applyHydratedVisualPreset('dark_neutral',2));
    assert.equal(ctx.visualPreset,'dark_neutral','a genuinely newer settings version refreshes the saved preset');
    await act(async()=>ctx.setVisualPreset('light_neutral'));
    await act(async()=>ctx.applyHydratedVisualPreset('dark_company',3));
    assert.equal(ctx.visualPreset,'light_neutral','a newer server version cannot override a later manual selection');
    session={...session,workspaceId:'smart_home'}; await render();
    assert.match(pending[1].url,/smart_home\/settings$/);
    await act(async()=>ctx.setVisualPreset('light_neutral'));
    session={...session,profile:{...profile,user:{...profile.user,display_name:'Refreshed'}}}; await render();
    assert.equal(pending.length,2,'same-identity profile refresh does not reload over a deliberate selection');
    assert.equal(ctx.visualPreset,'light_neutral');
    session={...session,profile:{...profile,user:{...profile.user,id:'actor-two'}}}; await render();
    assert.match(pending[2].url,/smart_home\/settings$/);
    await act(async()=>pending[2].resolve(Response.json({preferred_preset:'light_company'})));
    await act(async()=>pending[1].resolve(Response.json({preferred_preset:'dark_neutral'})));
    assert.equal(ctx.visualPreset,'light_company','old actor response cannot replace the new actor preset');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'company');
    session={...session,workspaceId:'solarcell'}; await render();
    await act(async()=>pending[3].resolve(Response.json({preferred_preset:'dark_neutral'})));
    assert.equal(ctx.visualPreset,'dark_neutral','new workspace initializes from its own preference');
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior) if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('failed initial settings read retains the workspace fallback without a user selection', async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')?new Response('',{status:500}):Response.json({})) as typeof fetch;
  const session:Session={profile:{user:{id:'fallback',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture))));});
    assert.equal(ctx.visualPreset,'light_company');
    assert.equal(dom.window.document.documentElement.getAttribute('data-appearance'),'high_visibility_light');
  } finally {
    await act(async()=>root.unmount());globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('settings-view hydration recovers saved preset after provider settings read fails', async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')?new Response('',{status:500}):Response.json({})) as typeof fetch;
  let resolveView!: (response:Response)=>void;setApiBase('http://localhost');
  setApiFetchHandler(async request=>new URL(request.url).pathname.endsWith('/settings')?new Promise<Response>(resolve=>{resolveView=resolve;}):Response.json({},{status:404}));
  const session:Session={profile:{user:{id:'recover',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};const root=createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView))));});
    assert.equal(ctx.visualPreset,'light_company');
    await act(async()=>resolveView(Response.json({workspace_id:'solarcell',preferred_preset:'dark_neutral',version:1},{headers:{ETag:'"1"'}})));
    assert.equal(ctx.visualPreset,'dark_neutral');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'neutral');
  } finally {
    await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('cached workspace settings never cancel a newer A-B-A provider read', async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[key]});
  const oldFetch=globalThis.fetch;const pending:Array<(response:Response)=>void>=[];
  globalThis.fetch=(async(input:RequestInfo|URL)=>String(input).endsWith('/settings')?new Promise<Response>(resolve=>pending.push(resolve)):Response.json({})) as typeof fetch;
  setApiBase('http://localhost');
  setApiFetchHandler(async request=>{const path=new URL(request.url).pathname;if(path.endsWith('/settings')){const workspace=path.split('/')[4];return Response.json({workspace_id:workspace,preferred_preset:'dark_company',version:1},{headers:{ETag:'"1"'}});}return Response.json({},{status:404});});
  const profile={user:{id:'actor',email:'fixture@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'super_admin' as const},{workspace_id:'smart_home',name:'Smart Home',role:'super_admin' as const}]};
  let session:Session={profile,workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};const root=createRoot(dom.window.document.getElementById('root')!);
  const render=()=>act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView))));});
  try {
    await render();await act(async()=>pending[0](Response.json({preferred_preset:'dark_company'})));
    session={...session,workspaceId:'smart_home'};await render();await act(async()=>pending[1](Response.json({preferred_preset:'light_company'})));
    session={...session,workspaceId:'solarcell'};await render();
    await act(async()=>pending[2](Response.json({preferred_preset:'light_neutral'})));
    assert.equal(ctx.visualPreset,'light_neutral','fresh A response wins over cached settings-view row');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'neutral');
  } finally {
    await act(async()=>root.unmount());resetApiFetchHandler();resetApiBase();globalThis.fetch=oldFetch;dom.window.close();
    for(const [key,descriptor] of prior)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
  }
});

test('keyed workspace A-B-A switch with pending save uses 412 and reload recovery while preserving manual selection',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
  const rootEl=dom.window.document.getElementById('root')!,root=createRoot(rootEl),oldFetch=globalThis.fetch;
  let releaseSave=()=>{},saveStarted=()=>{};const savePending=new Promise<void>(r=>releaseSave=r),saveStartedPromise=new Promise<void>(r=>saveStarted=r);
  let serverVersion=1,serverPreset='dark_company',saw412=false;
  const settings=(ws:string,preset:string,v=1)=>({workspace_id:ws,preferred_preset:preset,version:v,updated_at:'2026-01-01'});
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'},{workspace_id:'smart_home',name:'Smart Home',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
  const props=(el:Element)=>{const k=Object.keys(el).find(x=>x.startsWith('__reactProps$'));return (el as any)[k!]};
  const wait=async(fn:()=>boolean,label:string)=>{for(let i=0;i<100&&!fn();i++)await act(async()=>{await new Promise(r=>setTimeout(r,10))});assert.ok(fn(),label)};
  setApiBase('http://localhost');
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=input instanceof Request?input.url:String(input);
    const method=input instanceof Request?input.method:(init?.method??'GET');
    if(method!=='GET'&&url.includes('/solarcell/')){
      const headers=input instanceof Request?input.headers:new Headers(init?.headers);
      if(headers.get('If-Match')==='"1"'&&serverVersion===1){
        saveStarted();await savePending;serverVersion=2;serverPreset='light_neutral';
        return Response.json(settings('solarcell',serverPreset,serverVersion),{headers:{ETag:'"2"'}});
      }
      if(headers.get('If-Match')==='"2"'&&serverVersion===2){
        const body=JSON.parse(input instanceof Request?await input.clone().text():String(init?.body??'{}')) as {preferred_preset?:string};
        assert.equal(body.preferred_preset,'dark_neutral','deliberate retry submits preferred_preset dark_neutral');
        serverVersion=3;serverPreset=body.preferred_preset!;
        return Response.json(settings('solarcell',serverPreset,serverVersion),{headers:{ETag:'"3"'}});
      }
      saw412=true;
      return Response.json({error:'VERSION_CONFLICT',message:'Settings changed on server.'},{status:412,headers:{ETag:`"${serverVersion}"`}});
    }
    if(url.includes('/smart_home/'))return Response.json(settings('smart_home','dark_company',1),{headers:{ETag:'"1"'}});
    return Response.json(settings('solarcell',serverPreset,serverVersion),{headers:{ETag:`"${serverVersion}"`}});
  }) as typeof fetch;
  try{
    const render=(ws:'solarcell'|'smart_home')=>act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:{...session,workspaceId:ws}},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView,{key:`owner:${ws}`}))));});
    await render('solarcell');
    await wait(()=>ctx.visualPreset==='dark_company'&&[...rootEl.querySelectorAll('select')].some(s=>s.value==='dark_company'),'initial solarcell preset loaded');
    const select=[...rootEl.querySelectorAll('select')].find(s=>s.value==='dark_company') as HTMLSelectElement;
    await act(async()=>props(select).onChange({target:{value:'light_neutral'}}));
    await act(async()=>props(rootEl.querySelector('form')!).onSubmit({preventDefault:()=>{}}));
    await saveStartedPromise;
    await render('smart_home');
    await render('solarcell');
    await wait(()=>[...rootEl.querySelectorAll('select')].some(s=>s.value==='dark_company'),'remounted solarcell loaded v1 before v2 committed');
    await act(async()=>releaseSave());
    assert.equal(serverVersion,2,'committed server save is retained');
    await act(async()=>ctx.setVisualPreset('dark_neutral'));
    const revManual=ctx.getVisualPresetRevision();
    const select2=[...rootEl.querySelectorAll('select')].find(s=>s.value==='dark_company') as HTMLSelectElement;
    await act(async()=>props(select2).onChange({target:{value:'dark_neutral'}}));
    await act(async()=>props(rootEl.querySelector('form')!).onSubmit({preventDefault:()=>{}}));
    await wait(()=>saw412,'stale subsequent save receives 412');
    await wait(()=>[...rootEl.querySelectorAll('button')].some(b=>/Review latest server values/.test(b.textContent??'')),'reload recovery button is shown on 412');
    const reloadBtn=[...rootEl.querySelectorAll('button')].find(b=>/Review latest server values/.test(b.textContent??''))!;
    await act(async()=>reloadBtn.click());
    await wait(()=>(rootEl.textContent??'').includes('Latest server version loaded. Compare it with your retained edits, then save deliberately.'),'reload shows latest-server-version feedback');
    assert.equal(ctx.getVisualPresetRevision(),revManual,'reload preserves newer manual appearance selection revision');
    assert.equal(ctx.visualPreset,'dark_neutral','reload preserves newer manual appearance selection');
    const select3=[...rootEl.querySelectorAll('select')].find(s=>s.value==='dark_neutral') as HTMLSelectElement;
    assert.ok(select3,'retained form edit dark_neutral is preserved after reload');
    await act(async()=>props(rootEl.querySelector('form')!).onSubmit({preventDefault:()=>{}}));
    await wait(()=>serverVersion===3,'deliberate retry with refreshed ETag succeeds');
    assert.equal(serverPreset,'dark_neutral','deliberate retry persists dark_neutral');
  }finally{releaseSave();globalThis.fetch=oldFetch;resetApiBase();await act(async()=>root.unmount());dom.window.close();for(const[k,d]of prior)if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k];}
});

test('contact-only settings save preserves prior manual toolbar preset selection',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
  const keys=['window','document','navigator','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
  const prior=new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:k==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[k]});
  const rootEl=dom.window.document.getElementById('root')!,root=createRoot(rootEl),oldFetch=globalThis.fetch;
  let patchBody:Record<string,unknown>|null=null;
  const settings=(preset:string,v=1,phone='0400000000')=>({workspace_id:'solarcell',preferred_preset:preset,contact_phone:phone,version:v,updated_at:'2026-01-01'});
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
  let ctx!:ReturnType<typeof useCabms>;const Capture=()=>{ctx=useCabms();return null;};
  const props=(el:Element)=>{const k=Object.keys(el).find(x=>x.startsWith('__reactProps$'));return (el as any)[k!]};
  const wait=async(fn:()=>boolean,label:string)=>{for(let i=0;i<100&&!fn();i++)await act(async()=>{await new Promise(r=>setTimeout(r,10))});assert.ok(fn(),label)};
  setApiBase('http://localhost');
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=input instanceof Request?input.url:String(input);
    const method=input instanceof Request?input.method:(init?.method??'GET');
    if(method!=='GET'&&url.includes('/solarcell/')){
      const raw=input instanceof Request?await input.clone().text():String(init?.body??'{}');
      patchBody=JSON.parse(raw) as Record<string,unknown>;
      return Response.json(settings('dark_company',2,'0411111111'),{headers:{ETag:'"2"'}});
    }
    return Response.json(settings('dark_company',1,'0400000000'),{headers:{ETag:'"1"'}});
  }) as typeof fetch;
  try{
    await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(Capture),React.createElement(WorkspaceSettingsView))));});
    await wait(()=>ctx.visualPreset==='dark_company'&&[...rootEl.querySelectorAll('input')].some(i=>i.value==='0400000000'),'initial solarcell settings loaded');
    await act(async()=>ctx.setVisualPreset('light_neutral'));
    const phoneInput=[...rootEl.querySelectorAll('input')].find(i=>i.value==='0400000000') as HTMLInputElement;
    await act(async()=>props(phoneInput).onChange({target:{value:'0411111111'}}));
    await act(async()=>props(rootEl.querySelector('form')!).onSubmit({preventDefault:()=>{}}));
    await wait(()=>patchBody!==null,'contact-only PATCH submitted');
    assert.equal((patchBody as any).contact_phone,'0411111111');
    assert.equal(Object.hasOwn(patchBody!,'preferred_preset'),false,'preferred_preset omitted from contact-only PATCH');
    await wait(()=>(rootEl.textContent??'').includes('Settings saved to the database.'),'authenticated contact-only save-success feedback rendered');
    assert.equal(ctx.visualPreset,'light_neutral','prior manual toolbar selection preserved after contact-only save');
    assert.equal(dom.window.document.documentElement.getAttribute('data-appearance'),'high_visibility_light');
    assert.equal(dom.window.document.documentElement.getAttribute('data-branding'),'neutral');
  }finally{globalThis.fetch=oldFetch;resetApiBase();await act(async()=>root.unmount());dom.window.close();for(const[k,d]of prior)if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as any)[k];}
});
