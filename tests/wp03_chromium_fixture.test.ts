import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { tmpdir } from 'node:os';

const fixturePath = '/tests/support/wp03-browser.html';
const browserTools = createRequire(join(tmpdir(), 'cabms-browser-tools', 'entry.js'));
let frontend: ViteDevServer | undefined;
let cacheDir: string | undefined;
let origin: string;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'cabms-wp03-vite-'));
  frontend = await createServer({
    configFile: false,
    envDir: false,
    root: resolve(import.meta.dirname, '..'),
    cacheDir,
    plugins: [react()],
    resolve: { alias: { '@': resolve(import.meta.dirname, '..') } },
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, watch: null },
  });
  await frontend.listen();
  const address = frontend.httpServer?.address();
  assert.ok(address && typeof address === 'object' && address.address === '127.0.0.1');
  assert.ok(address.port > 0 && address.port !== 3000 && address.port !== 8787);
  origin = `http://127.0.0.1:${address.port}`;
  const ready = await fetch(origin + fixturePath, { signal: AbortSignal.timeout(10_000) });
  assert.equal(ready.status, 200);
  assert.match(await ready.text(), /WP03 synthetic browser fixture/);
});

after(async () => {
  try {
    await frontend?.close();
  } finally {
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  }
});

async function openPage(t: TestContext) {
  const { chromium } = browserTools('playwright-core');
  const configured = process.env.CABMS_CHROME_PATH;
  if (configured) await access(configured, constants.X_OK);
  const browser = await chromium.launch({
    headless: true,
    ...(configured ? { executablePath: configured } : { channel: 'chrome' }),
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // Keep the fixture off the owner's preview and external providers.
  await context.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    return url.origin === origin && !url.pathname.startsWith('/api/') ? route.continue() : route.abort();
  });
  return context.newPage();
}

// UI-only controlled API fixture. It does not establish real Worker/auth behavior.
test('Chromium quotation controls retain operation identity after a lost response', {timeout:60000}, async (t) => {
  const page = await openPage(t);
  let status='DRAFT', dispatchCount=0, sentId='', resendId='', audits=0, followChecks=0;
  const quote=()=>({id:'Q-FIXTURE',workspace_id:'solarcell',job_id:'JOB-FIXTURE',customer_id:null,brand_id:'solarcell',external_myob_ref:null,title:'Synthetic fixture quotation',subtotal:100,gst:10,total:110,terms_version:status==='SENT'?'v1':null,terms_content_snapshot:'Fixture',frozen_issuer_snapshot:'Fixture',acceptance_status:status,issued_at:'2026-11-01T00:00:00Z',expires_at:'2026-12-30T00:00:00Z',accepted_at:null,accepted_by_name:null,refusal_reason:null,revocation_reason:null,line_items:[{id:'I1',description:'Fixture',quantity:1,unit_price:100,total:100}],follow_ups:[],events:status==='SENT'?[{id:'E1',quote_id:'Q-FIXTURE',event_type:'EMAIL_DISPATCHED',actor_name:'Fixture',details:{status:'SENT',recipient_email:'test@example.invalid'},created_at:'2026-11-01T00:00:00Z'}]:[]});
  await page.route('**/api/v1/**',async (route:any)=>{
    const request=route.request(); const url=new URL(request.url()); const method=request.method();
    const json=()=>request.postDataJSON() as Record<string,unknown>;
    const reply=(data:unknown,code=200)=>route.fulfill({status:code,contentType:'application/json',body:JSON.stringify(data)});
    if(url.pathname.endsWith('/compliance-jobs')) return reply({jobs:[{id:'JOB-FIXTURE',workspace_id:'solarcell',job_type_id:'JT',policy_id:'P',title:'Fixture job',status:'OPEN',version:1,assignee_id:null,customer_name:'Fixture',site_address:'Fixture'}],after:null});
    if(url.pathname.endsWith('/quotations') && method==='GET') return reply({quotations:[quote()]});
    if(url.pathname.endsWith('/send') && method==='POST') {
      const id=String(json().operation_id); if(!sentId){sentId=id;dispatchCount++;status='SENT';return route.abort('connectionreset');}
      assert.equal(id,sentId); return reply({quotation:quote(),operation_id:id,replayed:true,email_dispatch:{status:'SENT',deliveryId:'synthetic',transport:'fixture'}});
    }
    if(url.pathname.endsWith('/resend') && method==='POST'){resendId=String(json().operation_id);dispatchCount++;return reply({quotation:quote(),acceptance_token:'qtok_browser_synthetic',email_dispatch:{status:'SENT',deliveryId:'synthetic-2',transport:'fixture'}});}
    if(url.pathname.endsWith('/recover-link'))return reply({quotation:quote(),acceptance_token:'qtok_browser_recovered'});
    if(url.pathname.endsWith('/dispatch-recovery'))return reply({operations:[{operation_id:'uncertain-op',action:'SEND',phase:'UNCERTAIN'}],historical:[],follow_ups:[{stage:'STAGE_1_COURTESY',status:'SCHEDULED'}],investigations:audits?[{operation_id:'uncertain-op',historical_reference:null,outcome:'UNRESOLVED',evidence_reference:'case-1',created_at:'2026'}]:[]});
    if(url.pathname.endsWith('/reconcile-dispatch')){audits++;return reply({reconciled:false,status:'UNRESOLVED'},202);}
    if(url.pathname.endsWith('/follow-ups/reconcile')){followChecks++;return reply({reconciled:true,status:'SENT'});}
    return reply({});
  });
  await page.goto(origin + fixturePath);
  await page.getByPlaceholder('Optional recipient email for dispatch').fill('test@example.invalid');
  const lost = page.waitForEvent('requestfailed', (request: any) => new URL(request.url()).pathname.endsWith('/send'));
  await page.getByRole('button',{name:'Send & Freeze Terms Snapshot'}).click();
  await lost;
  assert.equal(dispatchCount,1);
  await page.reload();
  const replay = page.waitForResponse((response: any) => new URL(response.url()).pathname.endsWith('/send'));
  await page.getByRole('button',{name:'Check Previous Send'}).click();
  assert.equal((await replay).status(), 200);
  assert.equal(dispatchCount,1);
  await page.getByPlaceholder('Recipient email for resend').fill('test@example.invalid');
  const resend = page.waitForResponse((response: any) => new URL(response.url()).pathname.endsWith('/resend'));
  await page.getByRole('button',{name:'Resend quotation email'}).click();
  assert.equal((await resend).status(), 200);
  assert.equal(dispatchCount,2); assert.notEqual(sentId,resendId);
  await page.getByRole('button',{name:'Recover Acceptance Link'}).click();
  await page.getByText('qtok_browser_recovered',{exact:false}).waitFor();
  await page.getByRole('button',{name:'Inspect dispatch investigations'}).click();
  await page.getByPlaceholder('Investigation reference').fill('case-1');
  await page.getByRole('button',{name:'Record investigation',exact:true}).click();
  await page.getByText('UNRESOLVED — case-1',{exact:false}).waitFor();
  const followUp = page.waitForResponse((response: any) => new URL(response.url()).pathname.endsWith('/follow-ups/reconcile'));
  await page.getByRole('button',{name:'Check follow-up delivery'}).click();
  assert.equal((await followUp).status(), 200);
  assert.equal(audits,1); assert.equal(followChecks,1);
});

test('Chromium customer creation reuses its operation after a lost response and reload', {timeout:60000}, async (t) => {
  const page = await openPage(t);
  const ids:string[]=[]; let writes=0;
  await page.route('**/api/v1/**',async (route:any)=>{
    const request=route.request(), url=new URL(request.url());
    const reply=(data:unknown)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
    if(url.pathname.endsWith('/customers') && request.method()==='GET')return reply({customers:[],myob_connection:{mode:'sandbox',is_sandbox:true}});
    if(url.pathname.endsWith('/customers') && request.method()==='POST') {
      ids.push(request.headers()['idempotency-key']);
      if(ids.length===1){writes++;return route.abort('connectionreset');}
      assert.equal(ids[0],ids[1]);
      return reply({customer:{id:'C-FIXTURE',workspace_id:'solarcell',name:'Synthetic Customer',contact_person:'Synthetic Customer',email:'fixture@example.invalid',phone:'0400 000 000',billing_address:'[Fictional] Gold Coast QLD',brand_affiliations:['solarcell'],sync_status:'SYNCED',myob_customer_id:'MYOB-SBX-FIXTURE',is_recoverable_draft:false,myob_sandbox_mode:true,sandbox_label:'SANDBOX_SYNTHETIC',created_at:'2026'}});
    }
    return reply({});
  });
  await page.goto(origin + fixturePath + '?view=customers');
  await page.getByRole('button',{name:'New Customer (MYOB Write-Through)'}).click();
  await page.getByPlaceholder('e.g. Oceanic Resort Group').fill('Synthetic Customer');
  await page.getByPlaceholder('accounts@example.com').fill('fixture@example.invalid');
  const lost = page.waitForEvent('requestfailed', (request: any) =>
    request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/customers'));
  await page.getByRole('button',{name:'Save Customer (MYOB Sandbox)'}).click();
  await lost;
  assert.equal(writes,1);
  await page.reload(); await page.getByRole('button',{name:'New Customer (MYOB Write-Through)'}).click();
  assert.equal(await page.getByPlaceholder('e.g. Oceanic Resort Group').inputValue(),'Synthetic Customer');
  const replay = page.waitForResponse((response: any) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/customers'));
  await page.getByRole('button',{name:'Save Customer (MYOB Sandbox)'}).click();
  assert.equal((await replay).status(), 200);
  assert.equal(ids.length,2); assert.equal(writes,1);
});

test('Chromium customer retry keeps its key after response loss and reports uncertainty', {timeout:60000}, async (t) => {
  const page = await openPage(t);
  const ids:string[]=[]; let status='FAILED';
  const customer=()=>({id:'C-RETRY',workspace_id:'solarcell',name:'Retry Fixture',contact_person:'Fixture',email:'retry@example.invalid',phone:'0400 000 000',billing_address:'Fixture',brand_affiliations:['solarcell'],sync_status:status,myob_customer_id:'PENDING_MYOB_SYNC',is_recoverable_draft:true,myob_sandbox_mode:true,sandbox_label:'SANDBOX_SYNTHETIC',created_at:'2026'});
  await page.route('**/api/v1/**',async(route:any)=>{
    const req=route.request(), url=new URL(req.url()); const reply=(x:unknown)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(x)});
    if(url.pathname.endsWith('/customers') && req.method()==='GET')return reply({customers:[customer()],myob_connection:{mode:'sandbox',is_sandbox:true}});
    if(url.pathname.endsWith('/retry-sync')){ids.push(req.headers()['idempotency-key']);if(ids.length===1)return route.abort('connectionreset'); assert.equal(ids[0],ids[1]);status='UNCERTAIN';return reply({customer:customer(),myob_result:{message:'Synthetic outcome unconfirmed'}});}
    return reply({});
  });
  await page.goto(origin + fixturePath + '?view=customers');
  const lost = page.waitForEvent('requestfailed', (request: any) => new URL(request.url()).pathname.endsWith('/retry-sync'));
  await page.getByRole('button',{name:'Retry MYOB Sync'}).click();
  await lost;
  await page.reload(); await page.getByRole('button',{name:'Retry MYOB Sync'}).click();
  await page.getByText('UNCERTAIN',{exact:true}).waitFor();
  assert.equal(ids.length,2); assert.equal(ids[0],ids[1]);
});

test('Chromium administrator can document a pending customer sync without retrying it', {timeout:60000}, async (t) => {
  const page = await openPage(t); let auditCount=0, retries=0;
  const customer={id:'C-PENDING',workspace_id:'solarcell',name:'Pending Fixture',contact_person:'Fixture',email:'pending@example.invalid',phone:'0400 000 000',billing_address:'Fixture',brand_affiliations:['solarcell'],sync_status:'PENDING',myob_customer_id:'PENDING_MYOB_SYNC',is_recoverable_draft:true,myob_sandbox_mode:true,sandbox_label:'SANDBOX_SYNTHETIC',created_at:'2026'};
  await page.route('**/api/v1/**',async(route:any)=>{
    const req=route.request(),url=new URL(req.url()); const reply=(x:unknown,code=200)=>route.fulfill({status:code,contentType:'application/json',body:JSON.stringify(x)});
    if(url.pathname.endsWith('/customers') && req.method()==='GET')return reply({customers:[customer],myob_connection:{mode:'sandbox',is_sandbox:true}});
    if(url.pathname.endsWith('/retry-sync')){retries++;return reply({});}
    if(url.pathname.endsWith('/investigations') && req.method()==='POST'){const body=req.postDataJSON();assert.equal(body.evidence_reference,'CASE-UI-123');auditCount++;return reply({investigation:{id:'A1'}},201);}
    if(url.pathname.endsWith('/investigations'))return reply({customer_status:'PENDING',operations:[{id:'L1',operation:'RETRY_SYNC',outcome:'UNCERTAIN',created_at:'2026'}],investigations:auditCount?[{id:'A1',sync_log_id:'L1',outcome:'UNRESOLVED',evidence_reference:'CASE-UI-123',created_at:'2026'}]:[]});
    return reply({});
  });
  await page.goto(origin + fixturePath + '?view=customers');
  await page.getByText('PENDING — outcome unknown',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Investigate Pending Sync'}).click();
  await page.getByPlaceholder('CASE-EXAMPLE-123').fill('CASE-UI-123');
  await page.getByRole('button',{name:'Record unresolved investigation'}).click();
  await page.getByText('UNRESOLVED — CASE-UI-123',{exact:false}).waitFor();
  assert.equal(auditCount,1); assert.equal(retries,0);
});
