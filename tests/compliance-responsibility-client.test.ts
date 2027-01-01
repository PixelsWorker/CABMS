import test from 'node:test';
import assert from 'node:assert/strict';
import {jobsClient,JobError} from '../src/services/complianceJobsClient.ts';

test('responsibility update sends explicit performer independently of signer grants and an assignment version',async()=>{
 const original=globalThis.fetch;let observed:{url:string;init:RequestInit}|undefined;
 globalThis.fetch=async(input,init)=>{observed={url:String(input),init:init!};return new Response(JSON.stringify({assignment_version:4}),{status:201});};
 try{
  const api=jobsClient(async()=> 'test-token');
  await api.setComplianceResponsibility({workspace_id:'primary',id:'job'}, {occurrence_key:'form one',responsible_workspace_id:'participant',performing_technician_user_id:'performer',user_ids:['different-signer'],state:'ASSIGNED'},3);
  assert.match(observed!.url,/primary\/compliance-jobs\/job\?view=compliance-responsibility$/);
  assert.equal((observed!.init.headers as Record<string,string>)['If-Match'],'"3"');
  assert.deepEqual(JSON.parse(String(observed!.init.body)),{occurrence_key:'form one',responsible_workspace_id:'participant',performing_technician_user_id:'performer',user_ids:['different-signer'],state:'ASSIGNED'});
 }finally{globalThis.fetch=original;}
});

test('responsibility mutation refuses to send after actor scope changes',async()=>{
 const original=globalThis.fetch;let called=false;globalThis.fetch=async()=>{called=true;return new Response('{}');};
 try{
  await assert.rejects(jobsClient(async()=> 'test-token').setComplianceResponsibility({workspace_id:'primary',id:'job'}, {occurrence_key:'f',responsible_workspace_id:'participant',performing_technician_user_id:'p',user_ids:[],state:'ASSIGNED'},0,()=>false),e=>e instanceof JobError&&e.problem.code==='WORKFLOW_SCOPE_CHANGED');
  assert.equal(called,false);
 }finally{globalThis.fetch=original;}
});

test('participant detail is fetched only through an explicit acting-workspace and occurrence scope',async()=>{
 const original=globalThis.fetch;let observed='';globalThis.fetch=async(input)=>{observed=String(input);return new Response(JSON.stringify({requirement:{}}),{status:200});};
 try{
  await jobsClient(async()=> 'test-token').participantComplianceDetail('participating business','primary','job','form one');
  assert.match(observed,/primary\/compliance-jobs\/job\?view=participant-compliance&acting_workspace_id=participating%20business&occurrence_key=form%20one$/);
 }finally{globalThis.fetch=original;}
});

test('participant sign issues a scoped session and submits its in-memory secret',async()=>{
 const original=globalThis.fetch;const calls:{url:string;init:RequestInit}[]=[];globalThis.fetch=async(input,init)=>{calls.push({url:String(input),init:init!});return new Response(JSON.stringify(calls.length===1?{enabled:true}:{operation_id:'op'}),{status:200});};
 try{const api=jobsClient(async()=> 'token');const requirement={occurrence_key:'one',job_version:2,answer_version:3,responsible_workspace_id:'participant'} as any;await api.participantComplianceSign('participant','primary','job',requirement,'sign-key');assert.equal(calls.length,2);assert.match(calls[0].url,/signing-sessions\?acting_workspace_id=participant$/);const secret=JSON.parse(String(calls[0].init.body)).session_secret;assert.match(secret,/^[a-f0-9]{64}$/);assert.equal((calls[1].init.headers as Record<string,string>)['X-CABMS-Signing-Session'],secret);assert.equal((calls[1].init.headers as Record<string,string>)['Idempotency-Key'],'sign-key');assert.match(calls[1].url,/sign\?acting_workspace_id=participant$/)}finally{globalThis.fetch=original}
});

test('participant signing does not post when session is unavailable',async()=>{
 const original=globalThis.fetch;let count=0;globalThis.fetch=async()=>{count++;return new Response(JSON.stringify({enabled:false}),{status:200})};
 try{await assert.rejects(jobsClient(async()=> 'token').participantComplianceSign('participant','primary','job',{occurrence_key:'one',job_version:1,answer_version:1} as any,'key'),e=>e instanceof JobError&&e.problem.code==='SIGNING_SESSION_UNAVAILABLE');assert.equal(count,1)}finally{globalThis.fetch=original}
});

test('participant signing recovers its original receipt after a lost response',async()=>{
 const original=globalThis.fetch;const calls:{url:string;init:RequestInit}[]=[];globalThis.fetch=async(input,init)=>{calls.push({url:String(input),init:init!});if(calls.length===1)return new Response(JSON.stringify({enabled:true}),{status:200});if(calls.length===2)throw new Error('connection lost');return new Response(JSON.stringify({operation_id:'signed'}),{status:200});};
 try{const result=await jobsClient(async()=> 'token').participantComplianceSign('participant','primary','job',{occurrence_key:'one',job_version:1,answer_version:2,responsible_workspace_id:'participant'} as any,'same-key');assert.deepEqual(result,{operation_id:'signed'});assert.equal(calls.length,3);assert.equal(calls[2].init.method,'GET');assert.equal((calls[2].init.headers as Record<string,string>)['Idempotency-Key'],'same-key')}finally{globalThis.fetch=original}
});

test('participant save recovery retries the original operation key and payload',async()=>{
 const original=globalThis.fetch;const calls:RequestInit[]=[];globalThis.fetch=async(_input,init)=>{calls.push(init!);if(calls.length===1)throw new Error('lost response');return new Response(JSON.stringify({answer_version:2,operation_id:'op'}),{status:200})};
 try{let failure:unknown;try{await jobsClient(async()=> 'token').participantComplianceSave('participant','primary','job',{occurrence_key:'one',job_version:1,answer_version:1} as any,{note:'same'},'original-key')}catch(error){failure=error}assert.ok(failure instanceof JobError);assert.equal(failure.problem.code,'UNKNOWN_RESULT');assert.ok(failure.reconcile);await failure.reconcile!();assert.equal(calls.length,2);assert.equal((calls[1].headers as Record<string,string>)['Idempotency-Key'],'original-key');assert.equal(calls[0].body,calls[1].body)}finally{globalThis.fetch=original}
});

test('participant evidence upload stages and finalizes in acting workspace',async()=>{
 const original=globalThis.fetch;const calls:{url:string;init:RequestInit}[]=[];globalThis.fetch=async(input,init)=>{calls.push({url:String(input),init:init!});return new Response(JSON.stringify(calls.length===1?{upload_id:'upload',status:'staged'}:{status:'verified'}),{status:200})};
 try{await jobsClient(async()=> 'token').participantComplianceUpload('participant','primary','job',{occurrence_key:'one',job_version:2,answer_version:3} as any,new Blob(['x'],{type:'image/jpeg'}));assert.equal(calls.length,2);assert.match(calls[0].url,/evidence\?acting_workspace_id=participant$/);assert.match(calls[1].url,/evidence\/upload\/finalize\?acting_workspace_id=participant$/);assert.equal((calls[0].init.headers as Record<string,string>)['X-Answer-Version'],'3')}finally{globalThis.fetch=original}
});
