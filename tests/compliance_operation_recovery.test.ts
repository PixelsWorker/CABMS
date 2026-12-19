import assert from 'node:assert/strict';
import test from 'node:test';
import { jobsClient, JobError, type Job, type Requirement } from '../src/services/complianceJobsClient.ts';

const job: Job = {
  id: 'job-recovery-fixture', workspace_id: 'solarcell', title: 'Synthetic recovery', status: 'OPEN',
  version: 2, policy_id: 'policy-fixture', assignee_id: 'tech-fixture', technician: 'Synthetic Tech',
  photo_cap: 500000, photo_count: 0,
};
const requirement: Requirement = {
  occurrence_key: 'form-recovery-fixture', revision_id: 'revision-fixture', title: 'Synthetic form', origin: 'INHERITED',
  required: 1, answer_version: 0, signed_digest: null, may_sign: 1, answers: {}, fields: [], photos: [],
};

function response(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('receipt 404 recovery retries only the original mutation with the original idempotency key', async () => {
  const originalFetch = globalThis.fetch;
  const calls: { method: string; key: string | null; url: string; body?: string }[] = [];
  let writeCount = 0;
  try {
    globalThis.fetch = async (input, init = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, key: new Headers(init.headers).get('Idempotency-Key'), url: String(input),
        ...(typeof init.body === 'string' ? { body: init.body } : {}) });
      if (method === 'PATCH') {
        writeCount++;
        return writeCount === 1 ? response(503, { code: 'SERVICE_UNAVAILABLE' }) : response(200, { answer_version: 1 });
      }
      if (String(input).includes('answer-receipt')) return response(404, { code: 'RESOURCE_NOT_FOUND' });
      return response(200, { job, requirements: [requirement] });
    };
    const client = jobsClient(async () => 'synthetic-verified-token');
    let failure: unknown;
    try { await client.save(job, requirement, { result: 'PASS' }, 'same-save-key'); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof JobError && failure.reconcile, 'uncertain write exposes an explicit recovery action');
    assert.equal(writeCount, 1, 'there is no automatic blind write retry');
    await failure.reconcile();
    assert.equal(writeCount, 2, 'a verified missing receipt triggers one deliberate retry');
    const writes = calls.filter(call => call.method === 'PATCH');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes.map(call => call.key), ['same-save-key', 'same-save-key']);
    assert.equal(writes[0].body, writes[1].body, 'recovery reuses the exact payload and key');
    assert.equal(calls.filter(call => call.method === 'GET' && call.url.includes('answer-receipt')).length, 2);
    assert.equal(calls.filter(call => call.method === 'GET' && !call.url.includes('answer-receipt')).length, 1,
      'a missing receipt is retried only after confirming the original job/form is still authorized and available');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('recovery confirms a retry whose response was lost and keeps uncertain state if receipt remains unavailable', async t => {
  await t.test('retry response loss is reconciled from the scoped receipt', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    let receiptReads = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') {
          writes++;
          return response(503, { code: 'SERVICE_UNAVAILABLE' });
        }
        if (String(input).includes('answer-receipt')) {
          receiptReads++;
          return receiptReads < 3 ? response(404, { code: 'RESOURCE_NOT_FOUND' }) : response(200, { operation_id: 'receipt-confirmed' });
        }
        return response(200, { job, requirements: [requirement] });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await failure.reconcile();
      assert.equal(writes, 2);
      assert.equal(receiptReads, 3);
    } finally { globalThis.fetch = originalFetch; }
  });

  await t.test('a failed retry with an absent receipt stays unresolved for a later explicit recovery', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') { writes++; return response(503, { code: 'SERVICE_UNAVAILABLE' }); }
        if (String(input).includes('answer-receipt')) return response(404, { code: 'RESOURCE_NOT_FOUND' });
        return response(200, { job, requirements: [requirement] });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await assert.rejects(failure.reconcile(), error => error instanceof JobError && error.status === 503);
      assert.equal(writes, 2);
    } finally { globalThis.fetch = originalFetch; }
  });

  await t.test('a missing job/form 404 does not trigger another write', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') { writes++; return response(503, { code: 'SERVICE_UNAVAILABLE' }); }
        return response(404, { code: 'RESOURCE_NOT_FOUND' });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await assert.rejects(failure.reconcile(), error => error instanceof JobError && error.status === 404);
      assert.equal(writes, 1, 'no mutation retry occurs without a successful target-availability check');
    } finally { globalThis.fetch = originalFetch; }
  });
});

test('manual draft attachment resumes from scoped detail after a persisted ambiguous commit', async () => {
  const { createManualDraftAttempt, saveManualDraftWithForms } = await import('../src/services/complianceJobsClient.ts');
  const attempt=createManualDraftAttempt({workflow_kind:'MANUAL',brand_id:'brand',customer_id:'customer',customer_name:'Synthetic',title:'Synthetic draft',site_address:'',assignee_id:null},['rev-a','rev-b'],'stable-create');
  const calls:{kind:string;workspace?:string;jobId?:string;key?:string}[]=[];
  const attached=new Map<string,string>(); let version=1; let failed=false;
  const api={
    createManual:async (workspace:string,_input:unknown,key:string)=>{calls.push({kind:'create',workspace,key});return {job_id:'manual-job',operation_id:'create-op',status:'DRAFT' as const,version:1};},
    detail:async (workspace:string,id:string)=>{calls.push({kind:'detail',workspace,jobId:id});return {job:{...job,id,workspace_id:workspace,workflow_kind:'MANUAL' as const,status:'DRAFT',version,policy_id:null},requirements:[...attached].map(([occurrence_key,revision_id])=>({ ...requirement,revision_id,occurrence_key,origin:'ADDITIONAL'}))};},
    updateJob:async (_job:Job,_action:'ASSIGN'|'CANCEL'|'ADD',input:Record<string,unknown>,key:string)=>{calls.push({kind:'add',key});attached.set(String(input.occurrence_key),String(input.revision_id));version++;if(input.revision_id==='rev-b'&&!failed){failed=true;throw new Error('ambiguous');}return {};},
  };
  const receipt=await saveManualDraftWithForms(api,'solarcell',attempt);
  assert.equal(receipt.job_id,'manual-job'); assert.equal(receipt.version,3);
  assert.equal(calls.filter(c=>c.kind==='create').length,1,'reconciliation does not create another draft');
  const keys=calls.filter(c=>c.kind==='add').map(c=>c.key!);
  assert.equal(keys.length,2,'the persisted rev-b is reconciled without a third ADD');
  assert.ok(keys.every(key=>/^[A-Za-z0-9_-]{1,128}$/.test(key)));
  assert.notEqual(keys[0],keys[1],'each occurrence has its own operation key');
  assert.deepEqual([...attached.values()],['rev-a','rev-b'],'both exact revisions were saved once');
  assert.ok(calls.filter(c=>c.kind==='detail').every(c=>c.workspace==='solarcell'&&c.jobId==='manual-job'),'all reconciliation reads stay on the created job in its workspace');
});

test('manual draft retry reuses create receipt and attachment key when transport fails before persistence', async () => {
  const { createManualDraftAttempt, saveManualDraftWithForms } = await import('../src/services/complianceJobsClient.ts');
  const attempt=createManualDraftAttempt({workflow_kind:'MANUAL',brand_id:'brand',customer_id:'customer',customer_name:'Synthetic',title:'Synthetic draft',site_address:'',assignee_id:null},['rev-a','rev-b'],'stable-create');
  const calls:{kind:string;workspace?:string;jobId?:string;key?:string}[]=[];
  const attached=new Map<string,string>(); let version=1; let failed=false;
  const api={
    createManual:async (workspace:string,_input:unknown,key:string)=>{calls.push({kind:'create',workspace,key});return {job_id:'manual-job',operation_id:'create-op',status:'DRAFT' as const,version:1};},
    detail:async (workspace:string,id:string)=>{calls.push({kind:'detail',workspace,jobId:id});return {job:{...job,id,workspace_id:workspace,workflow_kind:'MANUAL' as const,status:'DRAFT',version,policy_id:null},requirements:[...attached].map(([occurrence_key,revision_id])=>({ ...requirement,revision_id,occurrence_key,origin:'ADDITIONAL'}))};},
    updateJob:async (_job:Job,_action:'ASSIGN'|'CANCEL'|'ADD',input:Record<string,unknown>,key:string)=>{calls.push({kind:'add',key});if(input.revision_id==='rev-b'&&!failed){failed=true;throw new Error('transport lost before persistence');}attached.set(String(input.occurrence_key),String(input.revision_id));version++;return {};},
  };
  await assert.rejects(saveManualDraftWithForms(api,'solarcell',attempt),/transport lost before persistence/);
  const receipt=await saveManualDraftWithForms(api,'solarcell',attempt);
  assert.equal(receipt.job_id,'manual-job'); assert.equal(receipt.version,3);
  assert.equal(calls.filter(c=>c.kind==='create').length,1,'outer retry reuses the original create receipt');
  const keys=calls.filter(c=>c.kind==='add').map(c=>c.key!);
  assert.equal(keys.length,3,'rev-a succeeds once; rev-b is attempted and retried once');
  assert.ok(keys.every(key=>/^[A-Za-z0-9_-]{1,128}$/.test(key)));
  assert.notEqual(keys[0],keys[1],'each occurrence has its own operation key');
  assert.equal(keys[1],keys[2],'transport-loss retry reuses rev-b operation key');
  assert.deepEqual([...attached.values()],['rev-a','rev-b'],'each exact revision is persisted once');
  assert.ok(calls.filter(c=>c.kind==='detail').every(c=>c.workspace==='solarcell'&&c.jobId==='manual-job'),'both attempts remain scoped to the same job and workspace');
});

test('automatic manual-draft selection skips exact pinned or pending baseline revisions without calling admin baseline API, while explicit repeats remain attachable', async () => {
  const { createManualDraftAttempt, saveManualDraftWithForms } = await import('../src/services/complianceJobsClient.ts');
  const input={workflow_kind:'MANUAL' as const,brand_id:'brand',customer_id:'customer',customer_name:'Synthetic',title:'Synthetic draft',site_address:'',assignee_id:null};
  const baseJob: Job = {...job,id:'manual-job',workspace_id:'solarcell',workflow_kind:'MANUAL' as const,status:'DRAFT',version:1,policy_id:null,brand_id:'brand',manual_context:'GENERAL',manual_baseline_id:'baseline-7',manual_baseline_version:7};
  const additions:string[]=[]; const attached=new Map<string,string>();
  let currentJob: Job = baseJob;
  const api={
    createManual:async()=>({job_id:'manual-job',operation_id:'create-op',status:'DRAFT' as const,version:1}),
    detail:async()=>({job:currentJob,manual_baseline_revision_ids:['rev-required'],requirements:[...attached].map(([occurrence_key,revision_id])=>({...requirement,occurrence_key,revision_id,origin:'ADDITIONAL'}))}),
    manualBaseline:async()=>{throw new Error('Admin-only manualBaseline endpoint must not be called by draft flow');},
    updateJob:async (_job:Job,_action:'ASSIGN'|'CANCEL'|'ADD',value:Record<string,unknown>)=>{additions.push(String(value.revision_id));attached.set(String(value.occurrence_key),String(value.revision_id));return {};},
  };
  const automatic=createManualDraftAttempt(input,['rev-required','rev-extra'],'auto-create');
  const saved=await saveManualDraftWithForms(api,'solarcell',automatic);
  assert.deepEqual(additions,['rev-extra'],'the create-selection does not duplicate a revision in its exact pinned sealed baseline');
  assert.deepEqual(saved.skipped_baseline_revision_ids,['rev-required'],'the save receipt reports what was intentionally omitted');

  additions.length=0; attached.clear();
  currentJob={...baseJob,manual_baseline_id:null,manual_baseline_version:null};
  const preBaselineAuto=createManualDraftAttempt(input,['rev-required','rev-extra'],'pre-baseline-auto');
  const preBaselineSaved=await saveManualDraftWithForms(api,'solarcell',preBaselineAuto);
  assert.deepEqual(additions,['rev-extra'],'a draft predating baseline pinning also skips revisions in the pending sealed baseline');
  assert.deepEqual(preBaselineSaved.skipped_baseline_revision_ids,['rev-required']);

  additions.length=0;
  const explicit=createManualDraftAttempt(input,['rev-required'],'explicit-create',['rev-required']);
  await saveManualDraftWithForms(api,'solarcell',explicit);
  assert.deepEqual(additions,['rev-required'],'an explicitly marked repeat remains a separate ADDITIONAL occurrence');
});