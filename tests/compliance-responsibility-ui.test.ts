import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {ComplianceResponsibilityManager} from '../src/views/ComplianceWork.tsx';

test('administrator explicitly selects performer and a different signer without granting signing implicitly',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
 Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let submitted:any;
 const api={complianceResponsibilities:async()=>({assignments:[{occurrence_key:'f',revision_id:'rev',assignment_version:3,responsible_workspace_id:'participant',state:'ASSIGNED',performing_technician_user_id:'performer',granted_user_ids:['signer']}]}),listParticipations:async()=>({participations:[{state:'ACTIVE',other_workspace_id:'participant'}]}),technicians:async()=>[{id:'performer',display_name:'Performer'},{id:'signer',display_name:'Signer'}],setComplianceResponsibility:async(...args:any[])=>{submitted=args;}} as any;
 const job={id:'job',workspace_id:'primary'} as any;const requirements=[{occurrence_key:'f',title:'Form'}] as any;const memberships=[{workspace_id:'primary',role:'owner_admin',name:'Primary'},{workspace_id:'participant',role:'owner_admin',name:'Participant'}];
 try{
  await act(async()=>{root.render(React.createElement(ComplianceResponsibilityManager,{job,requirements,memberships,api,disabled:false}));});
  const choose=async(index:number,value:string)=>{const select=dom.window.document.querySelectorAll('select')[index] as HTMLSelectElement;await act(async()=>{select.value=value;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});};
  await choose(0,'f');await choose(1,'participant');await choose(2,'performer');
  const boxes=dom.window.document.querySelectorAll('input[type=checkbox]');assert.equal(boxes.length,2);assert.equal((boxes[0] as HTMLInputElement).checked,false,'selecting performer does not authorize signing');assert.equal((boxes[1] as HTMLInputElement).checked,false,'old signing grants are not automatically transferred');
  await act(async()=>{(boxes[1] as HTMLInputElement).click();});
  const save=[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Save responsibility')!;await act(async()=>save.click());
  assert.deepEqual(submitted[1],{occurrence_key:'f',responsible_workspace_id:'participant',performing_technician_user_id:'performer',user_ids:['signer'],state:'ASSIGNED'});assert.equal(submitted[2],3);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('primary business can be selected without a participation record',async()=>{
 const dom=new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(dom.window.document.getElementById('app')!);let submitted:any;
 const api={complianceResponsibilities:async()=>({assignments:[]}),listParticipations:async()=>({participations:[]}),technicians:async()=>[{id:'primary-tech',display_name:'Primary Technician'}],setComplianceResponsibility:async(...args:any[])=>{submitted=args;}} as any;
 try{
  await act(async()=>root.render(React.createElement(ComplianceResponsibilityManager,{job:{id:'j',workspace_id:'primary'} as any,requirements:[{occurrence_key:'f',title:'Form'}] as any,memberships:[{workspace_id:'primary',role:'owner_admin',name:'Primary'}],api,disabled:false})));
  const choose=async(index:number,value:string)=>{const select=dom.window.document.querySelectorAll('select')[index] as HTMLSelectElement;await act(async()=>{select.value=value;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});};
  await choose(0,'f');await choose(1,'primary');await choose(2,'primary-tech');await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Save responsibility')!.click();});
  assert.equal(submitted[1].responsible_workspace_id,'primary');assert.equal(submitted[1].performing_technician_user_id,'primary-tech');assert.deepEqual(submitted[1].user_ids,[]);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});
