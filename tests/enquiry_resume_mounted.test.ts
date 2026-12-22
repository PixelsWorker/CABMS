import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {AuthenticatedCompliance} from '../src/views/AuthenticatedCompliance.tsx';
import {CabmsProvider} from '../src/context/CabmsContext.tsx';
import {SessionContext,type Session} from '../src/context/G01Session.tsx';
import {saveComplianceResume,complianceResumeFailureMessage} from '../src/services/complianceResume.ts';
import {setApiBase,resetApiBase} from '../src/services/g01Client.ts';

test('mounted AuthenticatedCompliance prioritizes a ready saved job over initialJob',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
 const names=['window','document','navigator','sessionStorage','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
 const prior=new Map(names.map(n=>[n,Object.getOwnPropertyDescriptor(globalThis,n)]));
 for(const n of names)Object.defineProperty(globalThis,n,{configurable:true,writable:true,value:n==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[n]});
 const oldFetch=globalThis.fetch; setApiBase('http://localhost');
 const requests:string[]=[];
 globalThis.fetch=async input=>{const url=String(input);requests.push(url);if(url.includes('/compliance-jobs?')||url.endsWith('/compliance-jobs'))return Response.json({jobs:[],after:null});if(url.includes('/compliance-jobs/'))return Response.json({detail:{job:{id:'RESUMED-JOB',workspace_id:'solarcell',title:'Saved resume job',status:'OPEN',version:1},requirements:[],history:[],visit_history:[]}});return Response.json({});};
 const session:Session={profile:{user:{id:'actor-fixture',email:'a@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const root=createRoot(dom.window.document.getElementById('root')!);
 saveComplianceResume({actorId:'actor-fixture',workspaceId:'solarcell',jobId:'RESUMED-JOB',occurrenceKey:'resume-occurrence',answerVersion:1});
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(AuthenticatedCompliance,{screen:'compliance',initialJob:{id:'INITIAL-JOB',workspace_id:'solarcell'}})))));for(let i=0;i<80&&!requests.some(u=>u.includes('RESUMED-JOB'));i++)await act(async()=>{await new Promise(r=>setTimeout(r,10));});assert.ok(requests.some(u=>u.includes('RESUMED-JOB')),`expected resumed job request; got ${requests.join(', ')}`);assert.ok(!requests.some(u=>u.includes('INITIAL-JOB')),'ready resume target takes priority over initialJob');}
 finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;resetApiBase();dom.window.close();for(const[n,d]of prior){if(d)Object.defineProperty(globalThis,n,d);else Reflect.deleteProperty(globalThis,n);}}
});

test('mounted AuthenticatedCompliance reports an unavailable resume workspace without fetching its job',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost'});
 const names=['window','document','navigator','sessionStorage','HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','IS_REACT_ACT_ENVIRONMENT'];
 const prior=new Map(names.map(n=>[n,Object.getOwnPropertyDescriptor(globalThis,n)]));
 for(const n of names)Object.defineProperty(globalThis,n,{configurable:true,writable:true,value:n==='IS_REACT_ACT_ENVIRONMENT'?true:(dom.window as any)[n]});
 const oldFetch=globalThis.fetch;setApiBase('http://localhost');const requests:string[]=[];
 globalThis.fetch=async input=>{requests.push(String(input));return Response.json({jobs:[],after:null});};
 const session:Session={profile:{user:{id:'actor-fixture',email:'a@example.invalid',display_name:'Fixture'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
 const root=createRoot(dom.window.document.getElementById('root')!);
 saveComplianceResume({actorId:'actor-fixture',workspaceId:'cctv',jobId:'PRIVATE-JOB',occurrenceKey:'resume-occurrence',answerVersion:1});
 try{await act(async()=>root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(AuthenticatedCompliance,{screen:'compliance',initialJob:{id:'INITIAL-JOB',workspace_id:'solarcell'}})))));for(let i=0;i<80&&!dom.window.document.body.textContent?.includes('This form could not be resumed because this account no longer has access');i++)await act(async()=>{await new Promise(r=>setTimeout(r,10));});assert.match(dom.window.document.body.textContent??new String(),/This form could not be resumed because this account no longer has access to its workspace/);assert.equal(complianceResumeFailureMessage('workspace_unavailable'),'This form could not be resumed because this account no longer has access to its workspace. The saved form draft remains in this browser tab.');assert.ok(!requests.some(url=>url.includes('PRIVATE-JOB')),'unavailable resume target must not be fetched');}
 finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;resetApiBase();dom.window.close();for(const[n,d]of prior){if(d)Object.defineProperty(globalThis,n,d);else Reflect.deleteProperty(globalThis,n);}}
});
