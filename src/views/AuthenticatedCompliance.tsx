import React,{useCallback,useEffect,useMemo,useState} from 'react';
import {useG01Session} from '../context/G01Session.tsx';
import {useCabms} from '../context/CabmsContext.tsx';
import {jobsClient} from '../services/complianceJobsClient.ts';
import {invoicesClient} from '../services/invoicesClient.ts';
import {clearComplianceResume,complianceResumeFailureMessage,inspectComplianceResume} from '../services/complianceResume.ts';
import {ComplianceWork} from './ComplianceWork.tsx';
import type { ManualWorkflowCustomerSelection } from '../components/ManualWorkflowCustomerSearch.tsx';

export function AuthenticatedCompliance({screen,initialJob,initialJobNonce,onInitialJobAdopted,initialCustomer,onCustomerSelectionConsumed,onOpenDocuments,onStartManualWorkflow}:{initialJob?:{id:string;workspace_id:string};initialJobNonce?:string;onInitialJobAdopted?:(nonce:string)=>void;initialCustomer?:ManualWorkflowCustomerSelection;onCustomerSelectionConsumed?:()=>void;screen:'dashboard'|'jobs'|'compliance';onOpenDocuments?:(job:{id:string;workspace_id:string;title:string})=>void;onStartManualWorkflow?:(context:{workspaceId:string})=>void}){
 const session=useG01Session()!;
 const {setActiveTab,setActiveBrandId,activeBrandId}=useCabms();
 const api=useMemo(()=>jobsClient(session.token),[session.token]);
 const invoiceApi=useMemo(()=>invoicesClient(session.token),[session.token]);
 const actorId=session.profile!.user.id;
 const workspaceIds=session.profile!.memberships.map(m=>m.workspace_id);
 const [handledResumeFor,setHandledResumeFor]=useState('');
 const identityKey=actorId+'|'+workspaceIds.join('|');
 const resume=handledResumeFor===identityKey?{status:'none' as const}:inspectComplianceResume(actorId,workspaceIds);
 const resumeTarget=resume.status==='ready'?resume.target:null;
 const resumeResolved=useCallback(()=>{
  clearComplianceResume();setHandledResumeFor(identityKey);setActiveTab('compliance');
  const targetWorkspace=resumeTarget?.workspaceId;
  if(targetWorkspace){
   const membership=session.profile!.memberships.find(m=>m.workspace_id===targetWorkspace);
   if(membership){setActiveBrandId(membership.workspace_id as typeof activeBrandId);session.selectWorkspace(membership.workspace_id as typeof activeBrandId);}
  }
 },[identityKey,resumeTarget?.workspaceId,session.profile,session.selectWorkspace,setActiveBrandId,setActiveTab]);
 useEffect(()=>{if(resume.status==='cannot_resume')resumeResolved();},[resume.status,resumeResolved]);
 useEffect(()=>{
  if(resumeTarget&&session.workspaceId!==resumeTarget.workspaceId)session.selectWorkspace(resumeTarget.workspaceId as typeof activeBrandId);
 },[resumeTarget?.workspaceId,session.workspaceId,session.selectWorkspace]);
 const resumeJob=resumeTarget?{id:resumeTarget.jobId,workspace_id:resumeTarget.workspaceId}:initialJob;
 const safeInitialCustomer=screen==='jobs'&&initialCustomer?.workspaceId===activeBrandId?initialCustomer:undefined;
 return <ComplianceWork invoiceApi={invoiceApi} initialJob={resumeJob} initialJobNonce={resumeTarget?undefined:initialJobNonce} onInitialJobAdopted={onInitialJobAdopted} initialCustomer={safeInitialCustomer} onCustomerSelectionConsumed={onCustomerSelectionConsumed} onOpenDocuments={onOpenDocuments} actorId={actorId} key={actorId+'-'+session.profile!.memberships.map(m=>m.workspace_id+m.role).join()} api={api}
 initialOccurrenceKey={resumeTarget?.occurrenceKey}
 resumeNotice={resume.status==='cannot_resume'?complianceResumeFailureMessage(resume.reason):undefined}
 onResumeResolved={resumeResolved}
 activeWorkspace={(resumeTarget?.workspaceId as typeof activeBrandId | undefined)??activeBrandId} onWorkspace={id=>{if(id===activeBrandId)return;const m=session.profile!.memberships.find(m=>m.workspace_id===id);if(m)setActiveBrandId(m.workspace_id as typeof activeBrandId);}} memberships={session.profile!.memberships} screen={screen} onJobs={()=>setActiveTab('jobs')} onForm={()=>setActiveTab('compliance')} onLogin={session.login} onStartManualWorkflow={onStartManualWorkflow} isCurrentActor={()=>session.profile?.user.id===actorId}/>;
}
