import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleCrossCompanyJobParticipation } from '../../backend/workers/routes/crossCompanyJobs.ts';
import { handleComplianceJobs } from '../../backend/workers/routes/complianceJobs.ts';
import { handleSignComplete } from '../../backend/workers/routes/signComplete.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('authenticated participant browser save photo and sign on disposable Workerd/D1', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g809-signing-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g809-signing-${randomUUID()}`, secret = randomUUID();
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28',
    compatibility_flags: ['nodejs_compat'], r2_buckets:[{binding:'PRIVATE_EVIDENCE',bucket_name:'participant-evidence-disposable'}], d1_databases: [{ binding: 'DB', database_name: 'g809-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: secret } }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db = (await worker.getEnv()).DB as D1Database;
    await installG01TestAuthFixtures(db);
    assert.equal(await db.prepare("SELECT count(*) FROM compliance_signing_sessions WHERE responsible_workspace_id=''").first('count(*)'),0,
      'migration leaves no ambiguous empty-attribution signing sessions');
    const primary = 'solarcell', participant = 'smart_home', participantB = 'cctv', job = 'g809-job';
    const admin = G01_TEST_AUTH.superAdmin, otherAdmin = G01_TEST_AUTH.superAdminSecond, tech = G01_TEST_AUTH.technician;
    await db.prepare(`INSERT INTO compliance_photo_limits(workspace_id,max_bytes,validated_at,validated_by) VALUES(?,614400,'2027-01-01',?)`).bind(primary,admin.userId).run();
    const template = await db.prepare(`SELECT t.id AS job_type_id,p.id AS policy_id,t.brand_id FROM job_types t
      JOIN job_type_compliance_policies p ON p.job_type_id=t.id AND p.id=t.current_policy_version_id
      WHERE t.workspace_id=? AND t.status='ACTIVE' AND p.status='PUBLISHED'
        AND NOT EXISTS(SELECT 1 FROM job_type_required_forms l WHERE l.policy_version_id=p.id AND l.required=1) LIMIT 1`)
      .bind(primary).first() as {job_type_id:string;policy_id:string;brand_id:string}|null;
    assert.ok(template);
    await db.prepare(`INSERT INTO form_definitions(id,workspace_id,brand_id,code,title,status,created_at,updated_at,created_by)
      VALUES('g809-form',?,?, 'G809-TEST','Synthetic G8.09 Test Form','DRAFT','2026-12-31','2026-12-31',?)`)
      .bind(primary,template.brand_id,admin.userId).run();
    await db.prepare(`INSERT INTO form_revisions(id,workspace_id,form_definition_id,version,status,created_at,updated_at,created_by)
      VALUES('g809-rev',?,'g809-form','v1','DRAFT','2026-12-31','2026-12-31',?)`).bind(primary,admin.userId).run();
    await db.prepare(`INSERT INTO form_sections(id,workspace_id,revision_id,title,display_order) VALUES('participant-test-section',?,'g809-rev','Checks',0)`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order,autofill_source) VALUES('participant-business',?,'participant-test-section','business','Business','READONLY_AUTOFILL',1,0,'business.name')`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order,autofill_source) VALUES('participant-tech',?,'participant-test-section','technician','Technician','READONLY_AUTOFILL',1,1,'technician.name')`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order) VALUES('participant-photo',?,'participant-test-section','proof','Proof','PHOTO',1,2)`).bind(primary).run();
    await db.prepare(`INSERT INTO form_fields(id,workspace_id,section_id,field_key,label,field_type,required,display_order) VALUES('participant-notes',?,'participant-test-section','notes','Notes','TEXT',1,3)`).bind(primary).run();
    await db.prepare(`UPDATE form_revisions SET status='REVIEW' WHERE id='g809-rev'`).run();
    await db.prepare(`UPDATE form_revisions SET status='PUBLISHED',approved_by=?,approved_at='2026-12-31' WHERE id='g809-rev'`).bind(admin.userId).run();
    await db.prepare(`UPDATE form_definitions SET status='ACTIVE',published_revision_id='g809-rev' WHERE id='g809-form'`).run();
    const rev = { id:'g809-rev' };
    const digest = createHash('sha256').update('g8.09-d1-fixture').digest('hex');
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-create',?,?,'CREATE',?,0,?)`).bind(primary, admin.userId, job, digest).run();
    await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,assignee_id,
      operation_id,customer_name,site_address,workflow_kind,brand_id) VALUES(?,?,?,?,'G8.09 synthetic job','OPEN',1,NULL,
      'g809-create','Synthetic customer','Synthetic site','TYPED',?)`)
      .bind(job, primary, template.job_type_id, template.policy_id, template.brand_id).run();
    const auth = (user: typeof G01_TEST_AUTH[keyof typeof G01_TEST_AUTH]) => ({ authenticateRequest: async () => ({ userId:user.userId, providerId:'firebase', providerSubjectId:user.uid }) }) as any;
    const participation = (actorWorkspace:string, action:'add'|'revoke'|'reactivate', version:number, key:string, actor=auth(admin), target=participant) =>
      handleCrossCompanyJobParticipation(new Request('https://local.invalid/participation', { method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`}, body:'{}' }),
        { DB:db } as any, actorWorkspace, primary, job, target, action, `req-${key}`, actor);
    assert.equal((await participation(primary,'add',0,'g809-add')).status,201);
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES('g809-tech-membership',?,?,'technician',datetime('now'),datetime('now'),'ACTIVE')`).bind(participant,tech.userId).run();
    await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status) VALUES('participant-signing-member',?,?,'technician',datetime('now'),datetime('now'),'ACTIVE')`).bind(participant,G01_TEST_AUTH.officeStaff.userId).run();
    await db.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
      VALUES('g809-add-requirement',?,?,'ADD',?,1,?)`).bind(primary,admin.userId,job,createHash('sha256').update('g809-add-requirement').digest('hex')).run();
    await db.prepare(`INSERT INTO compliance_requirements(workspace_id,job_id,occurrence_key,revision_id,origin,required,reason,operation_id)
      VALUES(?,?, 'g809:slot',?,'ADDITIONAL',1,'G8.09 disposable test','g809-add-requirement')`).bind(primary,job,rev.id).run();

    const adminToken = await fixture.token(admin.uid,admin.email), techToken = await fixture.token(tech.uid,tech.email), staleTechToken = await fixture.token(tech.uid,tech.email,{auth_time:Math.floor(Date.now()/1000)-600});
    await db.prepare(`INSERT INTO compliance_signer_grants(workspace_id,revision_id,user_id) VALUES(?,?,?)`).bind(primary,rev.id,admin.userId).run();
    const primarySession=await worker.fetch(`http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}/signing-sessions`,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':'g809-primary-session'},body:JSON.stringify({session_secret:randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),occurrence_key:'g809:slot'})});
    assert.equal(primarySession.status,201,`primary workspace signer can create session: ${await primarySession.clone().text()}`);
    const assignmentUrl = `http://localhost/api/v1/workspaces/${primary}/compliance-jobs/${job}?view=compliance-responsibility`;
    const assign = (version:number,key:string) => worker.fetch(assignmentUrl,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json','Idempotency-Key':key,'If-Match':`"${version}"`},body:JSON.stringify({occurrence_key:'g809:slot',responsible_workspace_id:participant,performing_technician_user_id:tech.userId,user_ids:[tech.userId,G01_TEST_AUTH.officeStaff.userId]})});
    const discover = () => worker.fetch(`http://localhost/api/v1/compliance-jobs?view=participation&acting_workspace_id=${participant}`,{headers:{Authorization:`Bearer ${techToken}`}});
    const beforeGrant=await discover(); assert.equal(beforeGrant.status,200,await beforeGrant.clone().text());
    assert.equal((await beforeGrant.json() as {participations:unknown[]}).participations.length,0,'ungranted participant cannot discover the job');
    const initialAssignment = await assign(0,'g809-grant-initial'); assert.equal(initialAssignment.status,201,await initialAssignment.clone().text());
    assert.equal((await initialAssignment.json() as {share_version:number}).share_version,1);
    const performer=await db.prepare(`SELECT p.assignment_id,p.technician_user_id FROM cross_company_compliance_performing_technicians p JOIN cross_company_compliance_assignment_current a ON a.assignment_id=p.assignment_id WHERE a.primary_workspace_id=? AND a.job_id=? AND a.occurrence_key='g809:slot'`).bind(primary,job).first() as {assignment_id:string;technician_user_id:string}|null;
    assert.equal(performer?.technician_user_id,tech.userId,'performing technician is persisted separately from signer grant');
    await assert.rejects(()=>db.prepare(`UPDATE cross_company_compliance_performing_technicians SET technician_user_id=? WHERE assignment_id=?`).bind(admin.userId,performer!.assignment_id).run(),/CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE/);
    await assert.rejects(()=>db.prepare(`DELETE FROM cross_company_compliance_performing_technicians WHERE assignment_id=?`).bind(performer!.assignment_id).run(),/CROSS_COMPANY_COMPLIANCE_PERFORMER_IMMUTABLE/);
    const afterGrant=await discover(); assert.equal(afterGrant.status,200,await afterGrant.clone().text());
    assert.equal((await afterGrant.json() as {participations:unknown[]}).participations.length,1,'granted participant discovers one shared job');
    const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {ComplianceWork,SharedComplianceViewer} from './src/views/ComplianceWork.tsx';import {jobsClient} from './src/services/complianceJobsClient.ts';const adminView=new URLSearchParams(location.search).get('view')==='admin';let token=await (await fetch(adminView?'/fixture-admin-token':'/fixture-token')).text();const api=jobsClient(async()=>token);const root=createRoot(document.getElementById('root'));if(adminView)root.render(React.createElement(ComplianceWork,{api,actorId:${JSON.stringify(admin.userId)},memberships:[{workspace_id:${JSON.stringify(primary)},role:'super_admin',name:'Solarcell'}],screen:'jobs',initialJob:{workspace_id:${JSON.stringify(primary)},id:${JSON.stringify(job)}},onJobs:()=>{},onLogin:async()=>{token=await (await fetch('/fixture-admin-token')).text();}}));else root.render(React.createElement(SharedComplianceViewer,{api,actorId:${JSON.stringify(tech.userId)},actingWorkspace:${JSON.stringify(participant)},primaryWorkspace:${JSON.stringify(primary)},jobId:${JSON.stringify(job)},onLogin:async()=>{token=await (await fetch('/fixture-reauth')).text();}}));`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',format:'esm',plugins:[{name:'fixture-auth',setup(b){b.onResolve({filter:/services\/firebase\.ts$/},()=>({path:'local',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const auth={}; export const googleAuthProvider={}; export const selectAccountGoogleProvider={};'}));}}],define:{'process.env.NODE_ENV':'"production"'}});
    const receipts:{method:string;path:string;status:number}[]=[];
    const server=createServer(async(req,res)=>{try{const u=new URL(req.url??'/', 'http://localhost');if(u.pathname==='/fixture-token'){res.end(staleTechToken);return;}if(u.pathname==='/fixture-reauth'){res.end(techToken);return;}if(u.pathname==='/fixture-admin-token'){res.end(adminToken);return;}if(u.pathname==='/ui.js'){res.setHeader('Content-Type','text/javascript');res.end(bundle.outputFiles[0].contents);return;}if(u.pathname.startsWith('/api/v1/')){const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk as Buffer);const headers=new Headers();for(const [key,value] of Object.entries(req.headers))if(typeof value==='string'&&!['host','connection','content-length'].includes(key))headers.set(key,value);const response=await worker.fetch('http://localhost'+u.pathname+u.search,{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined});receipts.push({method:req.method??'GET',path:u.pathname,status:response.status});res.writeHead(response.status,{'Content-Type':response.headers.get('Content-Type')??'application/json'});res.end(Buffer.from(await response.arrayBuffer()));return;}res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/ui.js"></script></body></html>');}catch(error){res.writeHead(500);res.end(String(error));}});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
      const address=server.address();assert.ok(address&&typeof address!=='string');
      const script=join(dir,'participant_browser.py');writeFileSync(script,`import sys,base64\nfrom playwright.sync_api import sync_playwright,expect\nurl=sys.argv[1]\nwith sync_playwright() as p:\n browser=p.chromium.launch(headless=True)\n page=browser.new_page()\n page.goto(url)\n page.get_by_role('button',name='View shared forms').click()\n page.get_by_role('button',name='Open form g809:slot').click()\n page.get_by_role('textbox',name='Notes (required)',exact=False).fill('Participant edited this form')\n page.get_by_role('button',name='Save shared form').click()\n expect(page.get_by_role('textbox',name='Business (required)',exact=False)).to_have_value('Smart Home Solutions')\n photo=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC')\n page.locator('input[type=file]').set_input_files({'name':'proof.png','mimeType':'image/png','buffer':photo})\n expect(page.get_by_text('Photo 1',exact=False).first).to_be_visible()\n page.get_by_role('checkbox',name='Photo 1').check()\n page.get_by_role('checkbox',name='I confirm the saved answers and linked evidence for this form occurrence.').check()\n page.get_by_role('button',name='Sign shared form').click()\n page.get_by_role('button',name='Sign in again').click()\n expect(page.get_by_role('button',name='Sign in again')).to_have_count(0)\n expect(page.get_by_role('checkbox',name='Photo 1')).not_to_be_checked()\n page.get_by_role('checkbox',name='Photo 1').check()\n page.get_by_role('checkbox',name='I confirm the saved answers and linked evidence for this form occurrence.').check()\n with page.expect_response(lambda r: '/sign?' in r.url and r.request.method == 'POST', timeout=20000) as signing:\n  page.get_by_role('button',name='Sign shared form').click()\n assert signing.value.status == 200, signing.value.text()\n expect(page.get_by_role('alert')).to_have_count(0)\n admin_page=browser.new_page()\n admin_page.goto(url+'?view=admin')\n complete=admin_page.get_by_role('button',name='Complete job')\n expect(complete).to_be_enabled()\n with admin_page.expect_response(lambda r: '/complete' in r.url and r.request.method == 'POST', timeout=20000) as completion:\n  complete.click()\n assert completion.value.status == 200, completion.value.text()\n expect(admin_page.get_by_text('This job is closed.',exact=False)).to_be_visible()\n browser.close()\n`);
      await promisify(execFile)('python',[script,`http://127.0.0.1:${address.port}`],{timeout:120000});
      assert.ok(receipts.some(r=>r.method==='PATCH'&&r.status===200),'browser saved participant answers');
      assert.ok(receipts.some(r=>r.method==='POST'&&r.path.endsWith('/finalize')&&r.status===200),'browser finalized evidence');
      console.log('BROWSER_RECEIPTS',JSON.stringify(receipts));assert.ok(receipts.some(r=>r.method==='POST'&&r.path.endsWith('/sign')&&r.status===200),'browser signed');
      assert.ok(receipts.some(r=>r.method==='POST'&&r.path.endsWith('/complete')&&r.status===200),'administrator completed the job through the browser workflow');
      assert.equal(await db.prepare('SELECT status FROM compliance_jobs WHERE workspace_id=? AND id=?').bind(primary,job).first<string>('status'),'COMPLETED','administrator completion persisted the job status');
      const signoff=await db.prepare('SELECT count(*) AS n FROM compliance_signoffs WHERE workspace_id=? AND job_id=? AND occurrence_key=?').bind(primary,job,'g809:slot').first<number>('n');assert.equal(signoff,1);
    }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  }catch(error){console.error("PARTICIPANT_BROWSER_FAILURE",error);throw error;}finally{await harness.close();}
});
