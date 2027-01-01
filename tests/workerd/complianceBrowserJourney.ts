import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {readFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import type {D1Database} from '../../backend/db/d1.ts';

export async function browserJourney(workerUrl:string,base:string,office:string,technician:string,admin:string,db:D1Database){
 const receipts:{method:string;path:string;status:number}[]=[];
 const workspace=base.slice(0,base.lastIndexOf('/'));
 const getJson=async<T>(path:string,actor:string):Promise<T>=>{
  const response=await fetch(new URL(path,workerUrl),{headers:{Authorization:actor}});
  assert.equal(response.status,200,await response.clone().text());
  return response.json() as Promise<T>;
 };
 const post=async<T>(path:string,actor:string,status:number,body?:unknown,headers:Record<string,string>={}):Promise<T>=>{
  const response=await fetch(new URL(path,workerUrl),{method:'POST',headers:{Authorization:actor,'Content-Type':'application/json',...headers},
   body:body===undefined?undefined:JSON.stringify(body)});
  receipts.push({method:'POST',path,status:response.status});
  assert.equal(response.status,status,await response.clone().text());
  return response.json() as Promise<T>;
 };
 const {id:form,revision_id}=await post<{id:string;revision_id:string}>(workspace+'/form-definitions',office,201,{
  title:'Switchboard safety inspection',code:'SYNC-FORM-001',description:'Disposable synchronization fixture',category:'Custom',brand_id:'solarcell',
  schema:{sections:[{title:'Inspection',fields:[
   {key:'job_ref',label:'Job reference',type:'READONLY_AUTOFILL',autofill_source:'job.title'},
   {key:'result',label:'Result',type:'PASS_FAIL',required:true},
   {key:'reason',label:'Explain failure',type:'TEXT',required:true,visible_when:{field:'result',equals:'FAIL'}},
   {key:'notes',label:'Notes',type:'TEXT'},
   {key:'proof',label:'Proof',type:'PHOTO',required:true},
  ]}]},
 });
 const typeInput={name:'Synchronization inspection fixture',code:'SYNC-TYPE-001',brandId:'solarcell',
  isDirectToInvoice:false,formRules:[{form_revision_id:revision_id,required:true}]};
 await post(workspace+'/job-types',office,422,typeInput);
 const formPath=workspace+'/form-definitions/'+form+'/revisions/'+revision_id;
 const formDetail=await getJson<{revisions:Array<{id:string;updated_at:string}>}>(workspace+'/form-definitions/'+form,office);
 await post(formPath+'/review',office,200,{expected_updated_at:formDetail.revisions.find(r=>r.id===revision_id)?.updated_at});
 await post(formPath+'/approve',office,403);
 await post(formPath+'/approve',admin,200);
 const {id:type,policyId}=await post<{id:string;policyId:string}>(workspace+'/job-types',office,201,typeInput);
 const policyPath=workspace+'/job-types/'+type+'/policies/'+policyId;
 await post(policyPath+'/review',office,200);
 await post(policyPath+'/approve',admin,200);
 const {job_id}=await post<{job_id:string}>(base,office,201,
  {title:'Switchboard inspection',job_type_id:type,expected_policy_id:policyId,customer_name:'Fixture Customer',site_address:'1 Fixture Street'},
  {'Idempotency-Key':'browser-inspection'});
 const {revision_id:nextRevision}=await post<{revision_id:string}>(workspace+'/form-definitions/'+form+'/revisions',office,201);
 const nextFormPath=workspace+'/form-definitions/'+form+'/revisions/'+nextRevision;
 const nextFormDetail=await getJson<{revisions:Array<{id:string;updated_at:string}>}>(workspace+'/form-definitions/'+form,office);
 await post(nextFormPath+'/review',office,200,{expected_updated_at:nextFormDetail.revisions.find(r=>r.id===nextRevision)?.updated_at});
 await post(nextFormPath+'/approve',admin,200);
 const {id:nextPolicy}=await post<{id:string}>(workspace+'/job-types/'+type+'/policies',office,201,{
  isDirectToInvoice:false,formRules:[{form_revision_id:nextRevision,required:true}],
 });
 await post(workspace+'/job-types/'+type+'/policies/'+nextPolicy+'/review',office,200);
 await post(workspace+'/job-types/'+type+'/policies/'+nextPolicy+'/approve',admin,200);
 assert.equal(await db.prepare('SELECT current_policy_version_id FROM job_types WHERE id=?').bind(type).first('current_policy_version_id'),nextPolicy);
 await post(base,office,409,{title:'Stale selected policy',job_type_id:type,expected_policy_id:policyId,
  customer_name:'Fixture Customer',site_address:'1 Fixture Street'},{'Idempotency-Key':'browser-stale-policy'});
 await post(base+'/'+job_id+'?operation=ASSIGN',office,200,{assignee_id:'test_g01_usr_technician'},
  {'Idempotency-Key':'sync-browser-assignment','If-Match':'"1"'});
 await db.prepare("INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES('solarcell',?,'test_g01_usr_technician')").bind(revision_id).run();
 await post(workspace+'/visits',office,200,{visit_id:'browser-inspection-visit',job_id,version:1,technician_id:'test_g01_usr_technician',
  starts_at:'2025-01-01T00:00:00.000Z',duration_minutes:60,status:'SCHEDULED',reason:''},{'Idempotency-Key':'browser-inspection-visit'});
 const {id:smartHomeType,policyId:smartHomePolicy}=await post<{id:string;policyId:string}>('/api/v1/workspaces/smart_home/job-types',admin,201,{name:'Smart Home Install Fixture',code:'SH-FIX-001',brandId:'smart_home',isDirectToInvoice:true,formsRequired:[]});
 await post('/api/v1/workspaces/smart_home/job-types/'+smartHomeType+'/policies/'+smartHomePolicy+'/review',admin,200);
 await post('/api/v1/workspaces/smart_home/job-types/'+smartHomeType+'/policies/'+smartHomePolicy+'/approve',admin,200);
 await post('/api/v1/workspaces/smart_home/compliance-jobs',admin,201,{title:'Smart Home authorized workspace fixture',job_type_id:smartHomeType,expected_policy_id:smartHomePolicy,customer_name:'Smart Home Fixture Customer',site_address:'9 Smart Home Street'},{'Idempotency-Key':'browser-smart-home-job'});
 const bundle=await build({entryPoints:['tests/support/complianceBrowserEntry.tsx'],bundle:true,write:false,platform:'browser',jsx:'automatic',plugins:[{name:'local-auth',setup(b){b.onResolve({filter:/services\/firebase\.ts$/},()=>({path:'local',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const auth={}; export const googleAuthProvider={}; export const selectAccountGoogleProvider={};'}));}}],define:{'process.env.NODE_ENV':'"production"'}});
 const assets=readdirSync('dist/assets').filter(name=>name.endsWith('.css'));assert.equal(assets.length,1);
 const css=readFileSync('dist/assets/'+assets[0]);
 const html='<!doctype html><html lang="en"><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>CABMS compliance fixture</title><link rel=stylesheet href=/work.css></head><body><div id="root"></div><script src="/ui.js"></script></body></html>';
 const server=createServer(async(req,res)=>{
  try{
   const path=new URL(req.url!,'http://localhost');
   if(path.pathname==='/fixture-token'){res.setHeader('Cache-Control','no-store');res.end(path.searchParams.get('actor')==='office'?office.slice(7):path.searchParams.get('actor')==='admin'?admin.slice(7):technician.slice(7));return;}
   if(path.pathname==='/ui.js'){res.setHeader('Content-Type','application/javascript');res.end(bundle.outputFiles[0].contents);return;}
   if(path.pathname==='/work.css'){res.setHeader('Content-Type','text/css');res.end(css);return;}
   if(path.pathname==='/fixture-dashboard-counts'){
    const counts=await db.prepare(`SELECT
      count(*) FILTER(WHERE j.status='OPEN') AS open,
      count(*) FILTER(WHERE j.status='COMPLETED') AS completed,
      count(*) FILTER(WHERE j.status='CANCELLED') AS cancelled,
      count(*) FILTER(WHERE j.status='OPEN' AND EXISTS(
        SELECT 1 FROM compliance_answers a WHERE a.workspace_id=j.workspace_id AND a.job_id=j.id
      )) AS in_progress,
      count(*) FILTER(WHERE j.status='OPEN' AND EXISTS(
        SELECT 1 FROM compliance_visit_events AS v
        WHERE v.workspace_id=j.workspace_id AND v.job_id=j.id AND v.status='SCHEDULED'
        AND v.version=(SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)
      )) AS scheduled FROM compliance_jobs j WHERE j.workspace_id='solarcell'`).first();
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(counts));return;
   }
   if(path.pathname.startsWith('/api/v1/')){
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    const headers=new Headers();for(const name of ['Authorization','Content-Type','If-Match','Idempotency-Key','X-Answer-Version']){
     const value=req.headers[name.toLowerCase()];if(typeof value==='string')headers.set(name,value);
    }
    const resp=await fetch(new URL(path.pathname+path.search,workerUrl),{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined});
    if(path.pathname.includes('/compliance-jobs')||path.pathname.endsWith('/visits')){
     receipts.push({method:req.method??'GET',path:path.pathname+(path.searchParams.has('view')?'?view='+path.searchParams.get('view'):''),status:resp.status});
    }
    res.writeHead(resp.status,{'Content-Type':resp.headers.get('Content-Type')??'application/json'});res.end(Buffer.from(await resp.arrayBuffer()));return;
   }
   res.setHeader('Content-Type','text/html');res.end(html);
  }catch{res.writeHead(500);res.end('Fixture request failed');}
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const explicitOut=process.env.CABMS_COMPLIANCE_BROWSER_OUTPUT?.trim();
  const out=explicitOut || mkdtempSync(join(tmpdir(),'cabms-compliance-browser-'));
  if(explicitOut) mkdirSync(out,{recursive:true});
  try{
   await promisify(execFile)('python',['tests/support/compliance_browser.py','http://127.0.0.1:'+address.port,out],{timeout:120000});
   const stored=await db.prepare(`SELECT j.id,j.workspace_id,j.policy_id,j.status,q.revision_id,q.occurrence_key,
      (SELECT count(DISTINCT e.storage_key) FROM compliance_evidence e WHERE e.workspace_id=j.workspace_id AND e.job_id=j.id) AS evidence_count,
      s.answer_version,(SELECT status FROM compliance_visit_events v WHERE v.job_id=j.id ORDER BY version DESC LIMIT 1) AS visit_status
      FROM compliance_jobs j JOIN compliance_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
      JOIN compliance_signoffs s ON s.workspace_id=q.workspace_id AND s.job_id=q.job_id AND s.occurrence_key=q.occurrence_key
      WHERE j.id=? AND s.answer_version=2`).bind(job_id).first();
   assert.deepEqual(stored&&{...stored},{id:job_id,workspace_id:'solarcell',policy_id:policyId,status:'COMPLETED',
    revision_id,occurrence_key:await db.prepare('SELECT occurrence_key FROM compliance_requirements WHERE job_id=?').bind(job_id).first('occurrence_key'),
    evidence_count:3,answer_version:2,visit_status:'CANCELLED'});
   // Verify v1 evidence preserved, all 3 v1 photos carried forward to v2 without new upload, no duplicates, and both signed snapshots/digests.
   const v1Ev = (await db.prepare("SELECT id, storage_key, digest FROM compliance_evidence WHERE workspace_id='solarcell' AND job_id=? AND answer_version=1 ORDER BY id").bind(job_id).all<{id:string;storage_key:string;digest:string}>()).results;
   const v2Ev = (await db.prepare("SELECT id, storage_key, digest FROM compliance_evidence WHERE workspace_id='solarcell' AND job_id=? AND answer_version=2 ORDER BY id").bind(job_id).all<{id:string;storage_key:string;digest:string}>()).results;
   assert.equal(v1Ev.length, 3);
   assert.equal(new Set(v1Ev.map(e => e.storage_key)).size, 3);
   assert.equal(v2Ev.length, 3);
   assert.equal(new Set(v2Ev.map(e => e.storage_key)).size, 3);
   assert.deepEqual(new Set(v2Ev.map(e => e.storage_key)), new Set(v1Ev.map(e => e.storage_key)));
   assert.equal(new Set([...v1Ev, ...v2Ev].map(e => e.storage_key)).size, 3);
   const snaps = (await db.prepare("SELECT answer_version, snapshot_json, digest FROM compliance_signoffs WHERE workspace_id='solarcell' AND job_id=? AND occurrence_key=? ORDER BY answer_version").bind(job_id, (stored as {occurrence_key:string}).occurrence_key).all<{answer_version:number;snapshot_json:string;digest:string}>()).results;
   assert.equal(snaps.length, 2);
   assert.equal(snaps[0].answer_version, 1);
   assert.equal(createHash('sha256').update(snaps[0].snapshot_json).digest('hex'), snaps[0].digest);
   const snap1Json = JSON.parse(snaps[0].snapshot_json) as {answers:Record<string,unknown>;evidence_by_field:{proof:string[]}};
   assert.equal(snap1Json.answers.result, 'PASS');
   assert.equal(snap1Json.evidence_by_field.proof.length, 3);
   assert.deepEqual(new Set(snap1Json.evidence_by_field.proof), new Set(v1Ev.map(e => e.id)));
   assert.equal(snaps[1].answer_version, 2);
   assert.equal(createHash('sha256').update(snaps[1].snapshot_json).digest('hex'), snaps[1].digest);
   const snap2Json = JSON.parse(snaps[1].snapshot_json) as {answers:Record<string,unknown>;evidence_by_field:{proof:string[]}};
   assert.equal(snap2Json.answers.notes, 'Corrected note in Chrome');
   assert.ok(snap2Json.evidence_by_field.proof.length >= 1);
   for (const evId of snap2Json.evidence_by_field.proof) {
     assert.ok(v2Ev.some(e => e.id === evId), `v2 snapshot references unknown evidence id ${evId}`);
   }
   writeFileSync(join(out,'database-assertions.json'),JSON.stringify(stored,null,2));
  }finally{
   writeFileSync(join(out,'http-receipts.json'),JSON.stringify(receipts,null,2));
   if(!explicitOut) rmSync(out,{recursive:true,force:true});
  }
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}

 // P1: READONLY_AUTOFILL initial save, correction after signing, re-signing, stale version, forged autofill.
 const callJson = async (path: string, method: string, actor: string, body?: unknown, extra: Record<string, string> = {}) => {
  return fetch(new URL(path, workerUrl), {
   method,
   headers: { Authorization: actor, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(), ...extra },
   body: body === undefined ? undefined : JSON.stringify(body),
  });
 };
 const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64');
 const autoForm = await post<{ id: string; revision_id: string }>(workspace + '/form-definitions', office, 201, {
  title: 'Autofill inspection', code: 'AUTOFILL-001', description: 'P1 autofill regression form', category: 'Custom', brand_id: 'solarcell',
  schema: { sections: [{ title: 'Details', fields: [
   { key: 'job_ref', label: 'Job reference', type: 'READONLY_AUTOFILL', autofill_source: 'job.id' },
   { key: 'technician_name', label: 'Technician name', type: 'READONLY_AUTOFILL', autofill_source: 'technician.name' },
   { key: 'result', label: 'Result', type: 'PASS_FAIL', required: true },
   { key: 'notes', label: 'Notes', type: 'TEXT' },
   { key: 'proof', label: 'Proof', type: 'PHOTO', required: true },
  ] }] },
 });
 const autoFormDetail = await getJson<{ revisions: Array<{ id: string; updated_at: string }> }>(workspace + '/form-definitions/' + autoForm.id, office);
 await post(workspace + '/form-definitions/' + autoForm.id + '/revisions/' + autoForm.revision_id + '/review', office, 200, { expected_updated_at: autoFormDetail.revisions[0].updated_at });
 await post(workspace + '/form-definitions/' + autoForm.id + '/revisions/' + autoForm.revision_id + '/approve', admin, 200);
 const autoType = await post<{ id: string; policyId: string }>(workspace + '/job-types', office, 201, { name: 'Autofill job type', code: 'AUTO-JT-001', brandId: 'solarcell', isDirectToInvoice: false, formRules: [{ form_revision_id: autoForm.revision_id, required: true }] });
 await post(workspace + '/job-types/' + autoType.id + '/policies/' + autoType.policyId + '/review', office, 200);
 await post(workspace + '/job-types/' + autoType.id + '/policies/' + autoType.policyId + '/approve', admin, 200);
 const { job_id: autoJob } = await post<{ job_id: string }>(base, office, 201, { title: 'Autofill fixture', job_type_id: autoType.id, expected_policy_id: autoType.policyId, customer_name: 'Fixture Customer', site_address: '1 Fixture Street', assignee_id: 'test_g01_usr_technician' }, { 'Idempotency-Key': 'p1-autofill-job' });
 const autoJobPath = base + '/' + autoJob;
 const technicianIdentity=await db.prepare("SELECT email FROM users WHERE id='test_g01_usr_technician'").first<{email:string}>();
 assert.ok(technicianIdentity);
 await db.prepare("UPDATE users SET display_name='',email='' WHERE id='test_g01_usr_technician'").run();
 await db.prepare("INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES('solarcell',?,'test_g01_usr_technician')").bind(autoForm.revision_id).run();
 const autoInitial = await getJson<{ requirements: Array<{ occurrence_key: string; answers: Record<string, unknown>; autofill_preview?: Record<string, string | null> }> }>(autoJobPath, technician);
 const autoSlot = autoInitial.requirements[0].occurrence_key;
 assert.deepEqual(autoInitial.requirements[0].answers,{},'unanswered trusted autofill is not fabricated into the mutable answer draft');
 assert.deepEqual(autoInitial.requirements[0].autofill_preview,{job_ref:autoJob,technician_name:null},'opening detail exposes separate trusted, display-only autofill values, including unavailable sources');
 // Initial answer save omitting READONLY_AUTOFILL.
 const autoSave1 = await callJson(autoJobPath, 'PATCH', technician, { occurrence_key: autoSlot, expected_answer_version: 0, answers: { result: 'PASS' } }, { 'If-Match': '"1"' });
 assert.equal(autoSave1.status, 200, await autoSave1.clone().text());
 const autoAfterSave1 = await getJson<{ requirements: Array<{ answer_version: number; answers: Record<string, unknown> }> }>(autoJobPath, technician);
 assert.equal(autoAfterSave1.requirements[0].answer_version, 1);
 assert.equal(autoAfterSave1.requirements[0].answers.job_ref, autoJob);
 assert.equal(autoAfterSave1.requirements[0].answers.technician_name,undefined,'unavailable optional autofill is not fabricated into saved answers');
 // A normal saved answer is immutable; reject direct historical mutation.
 const legacyAnswers=autoAfterSave1.requirements[0].answers;
 await assert.rejects(() => db.prepare('UPDATE compliance_answers SET answers_json=? WHERE job_id=? AND occurrence_key=? AND version=1').bind('{}',autoJob,autoSlot).run());
 assert.deepEqual(JSON.parse((await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1').bind(autoJob,autoSlot).first<string>('answers_json'))!), legacyAnswers);
 // Forged READONLY_AUTOFILL submission rejected by server (422 INVALID_FIELD).
 const forgedAuto = await callJson(autoJobPath, 'PATCH', technician, { occurrence_key: autoSlot, expected_answer_version: 1, answers: { result: 'PASS', job_ref: 'forged-id' } }, { 'If-Match': '"1"' });
 assert.equal(forgedAuto.status, 422);
 assert.equal((await forgedAuto.json() as { code: string }).code, 'INVALID_FIELD');
 assert.deepEqual(JSON.parse((await db.prepare('SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1')
  .bind(autoJob,autoSlot).first<string>('answers_json'))!),legacyAnswers,'invalid autofill values leave stored answer JSON unchanged');
 // Sign answer_version 1.
 const autoEv1 = await fetch(new URL(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/evidence', workerUrl), { method: 'POST', headers: { Authorization: technician, 'Content-Type': 'image/png', 'If-Match': '"1"', 'X-Answer-Version': '1' }, body: png });
 assert.equal(autoEv1.status, 201);
 const autoEv1Id = (await autoEv1.json() as { upload_id: string }).upload_id;
 await post(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/evidence/' + autoEv1Id + '/finalize', technician, 200);
 await db.prepare("UPDATE users SET display_name='R03 identity appeared before sign',email=? WHERE id='test_g01_usr_technician'").bind(technicianIdentity.email).run();
 const changedSourceSign=await callJson(autoJobPath+'/forms/'+encodeURIComponent(autoSlot)+'/sign','POST',technician,
  {expected_job_version:1,answer_version:1,intent_version:'cabms-form-attestation-v1',evidence_by_field:{proof:[autoEv1Id]}},
  {'Idempotency-Key':'p1-sign-source-changed'});
 assert.equal(changedSourceSign.status,409,'source changed since SAVE blocks signing before the immutable D1 snapshot guard');
 assert.equal((await changedSourceSign.json() as {blockers:Array<{code:string;field?:string}>}).blockers.some(b=>b.code==='UNVERIFIED_ANSWER'&&b.field==='technician_name'),true);
 assert.equal(await db.prepare('SELECT count(*) FROM compliance_signoffs WHERE job_id=? AND occurrence_key=?').bind(autoJob,autoSlot).first<number>('count(*)'),0,
  'materially changed trusted source creates no signoff or signed snapshot');
 await db.prepare("UPDATE users SET display_name='',email='' WHERE id='test_g01_usr_technician'").run();
 await post(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/sign', technician, 200, { expected_job_version: 1, answer_version: 1, intent_version: 'cabms-form-attestation-v1', evidence_by_field: { proof: [autoEv1Id] } }, { 'Idempotency-Key': 'p1-sign-1', 'X-Test-Identity-Interleave':'after-first-name-read' });
 const r03Snapshot=await db.prepare('SELECT snapshot_json FROM compliance_signoffs WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(autoJob,autoSlot).first<{snapshot_json:string}>();
 assert.ok(r03Snapshot);
 const r03Signed=JSON.parse(r03Snapshot.snapshot_json) as {answers:Record<string,unknown>;signer:string;provider_subject:string;signer_name:string|null;technician_name:string|null};
 assert.equal(r03Signed.signer,'test_g01_usr_technician','signed snapshot records the authenticated account, not submitted identity');
 assert.equal(r03Signed.provider_subject,await db.prepare("SELECT provider_subject_id FROM user_identity_mappings WHERE user_id='test_g01_usr_technician' AND provider_id='firebase'").first<string>('provider_subject_id'));
 assert.equal(r03Signed.signer_name,null);
 assert.equal(r03Signed.technician_name,null);
 assert.equal(r03Signed.answers.technician_name,undefined);
 assert.equal(r03Signed.answers.job_ref,autoJob,'signed snapshot preserves the saved trusted value');
 assert.equal(createHash('sha256').update(r03Snapshot.snapshot_json).digest('hex'),
  await db.prepare('SELECT digest FROM compliance_signoffs WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(autoJob,autoSlot).first<string>('digest'));
 const savedAutoJson=await db.prepare("SELECT answers_json FROM compliance_answers WHERE job_id=? AND occurrence_key=? AND version=1").bind(autoJob,autoSlot).first<string>('answers_json');
 assert.deepEqual(JSON.parse(savedAutoJson??'{}'),legacyAnswers,'signing leaves legacy raw answer row unchanged');
 assert.equal(await db.prepare("SELECT display_name FROM users WHERE id='test_g01_usr_technician'").first('display_name'),'R03 identity changed after first resolution');
 const afterSign=await getJson<{requirements:Array<{autofill_preview?:Record<string,string|null>;signed_autofill_snapshot?:Record<string,string|null>}>}>(autoJobPath,technician);
 assert.equal(afterSign.requirements[0].autofill_preview,undefined,'signed requirements suppress the display-only preview');
 assert.deepEqual(afterSign.requirements[0].signed_autofill_snapshot,{job_ref:autoJob},'signed display map contains only values present in the exact, digest-verified snapshot; it does not substitute current source values');
 // Correction of signed form omitting READONLY_AUTOFILL -> answer_version 2.
 const autoSave2 = await callJson(autoJobPath, 'PATCH', technician, { occurrence_key: autoSlot, expected_answer_version: 1, answers: { result: 'PASS', notes: 'Corrected after signoff' } }, { 'If-Match': '"1"' });
 assert.equal(autoSave2.status, 200, await autoSave2.clone().text());
 const autoAfterSave2 = await getJson<{ requirements: Array<{ answer_version: number; answers: Record<string, unknown> }> }>(autoJobPath, technician);
 assert.equal(autoAfterSave2.requirements[0].answer_version, 2);
 assert.equal(autoAfterSave2.requirements[0].answers.job_ref, autoJob);
 assert.equal(autoAfterSave2.requirements[0].answers.technician_name,'R03 identity changed after first resolution');
 assert.equal(autoAfterSave2.requirements[0].answers.notes, 'Corrected after signoff');
 // Existing v1 snapshot and evidence preserved.
 const v1Snap = await db.prepare('SELECT snapshot_json FROM compliance_signoffs WHERE job_id=? AND occurrence_key=? AND answer_version=1').bind(autoJob, autoSlot).first<{ snapshot_json: string }>();
 assert.ok(v1Snap);
 assert.equal(JSON.parse(v1Snap.snapshot_json).evidence_by_field.proof[0], autoEv1Id);
 // Stale version rejection.
 const stalePatch = await callJson(autoJobPath, 'PATCH', technician, { occurrence_key: autoSlot, expected_answer_version: 1, answers: { result: 'PASS' } }, { 'If-Match': '"1"' });
 assert.ok([409, 412].includes(stalePatch.status), `expected 409 or 412, got ${stalePatch.status}`);
 // Re-sign answer_version 2.
 const autoEv2 = await fetch(new URL(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/evidence', workerUrl), { method: 'POST', headers: { Authorization: technician, 'Content-Type': 'image/png', 'If-Match': '"1"', 'X-Answer-Version': '2' }, body: png });
 assert.equal(autoEv2.status, 201);
 const autoEv2Id = (await autoEv2.json() as { upload_id: string }).upload_id;
 await post(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/evidence/' + autoEv2Id + '/finalize', technician, 200);
 await post(autoJobPath + '/forms/' + encodeURIComponent(autoSlot) + '/sign', technician, 200, { expected_job_version: 1, answer_version: 2, intent_version: 'cabms-form-attestation-v1', evidence_by_field: { proof: [autoEv2Id] } }, { 'Idempotency-Key': 'p1-sign-2' });
 const signedV2=await getJson<{requirements:Array<{signed_autofill_snapshot?:Record<string,string|null>}>}>(autoJobPath,technician);
 assert.deepEqual(signedV2.requirements[0].signed_autofill_snapshot,{job_ref:autoJob,technician_name:'R03 identity changed after first resolution'},'after saving the changed trusted value, the signed display map matches the immutable snapshot');
 const signedRow=await db.prepare('SELECT snapshot_json,digest FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=2')
  .bind('solarcell',autoJob,autoSlot).first<{snapshot_json:string;digest:string}>();
 assert.ok(signedRow);
 // Signoff history is immutable throughout the normal acceptance journey.
 await assert.rejects(() => db.prepare('UPDATE compliance_signoffs SET digest=? WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=2').bind('0'.repeat(64),'solarcell',autoJob,autoSlot).run());
 assert.deepEqual(await db.prepare('SELECT snapshot_json,digest FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=? AND answer_version=2').bind('solarcell',autoJob,autoSlot).first(),signedRow);

}
