import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync,mkdtempSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';

const {createTestHarness}=createRequire(import.meta.url)('wrangler');
test('public intake binds synthetic website identity to workspace through production Worker',{timeout:90000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cabms-wp05-d1-')),migrations=join(dir,'migrations');mkdirSync(migrations);
  for(const m of loadVerifiedMigrations())writeFileSync(join(migrations,m.name),m.bytes);
  const name=`wp05-${randomUUID()}`,config=join(dir,'wrangler.json');
  writeFileSync(config,JSON.stringify({name,main:resolve('backend/index.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'wp05-test',database_id:'wp05-test',migrations_dir:migrations}],
    vars:{ENVIRONMENT:'production',EMAIL_SANDBOX_ONLY:'true',ENQUIRY_INTAKE_TOKEN_SOLARCELL:'fixture-solar',ENQUIRY_INTAKE_TOKEN_CCTV:'fixture-cctv',ENQUIRY_INTAKE_TOKEN_SMART_HOME:'fixture-home'}}));
  const harness=createTestHarness({workers:[{configPath:config}]});
  try {
    await harness.listen();const worker=harness.getWorker(name);await worker.applyD1Migrations('DB');
    const db:D1Database=(await worker.getEnv()).DB;
    const body={workspace_id:'solarcell',customer_name:'Synthetic intake',email:'fixture@example.invalid',phone:'0400123456',service_requested:'Fixture service'};
    const call=(token:string,payload:object,key:string)=>worker.fetch('http://localhost/api/v1/public/enquiries',{method:'POST',headers:{'Content-Type':'application/json','X-Enquiry-Intake-Token':token,'Idempotency-Key':key},body:JSON.stringify(payload)});
    assert.equal((await call('fixture-cctv',body,'wrong-token-workspace')).status,403);
    assert.equal((await call('fixture-solar',{...body,source_website:'https://goldcoastcctvsecurity.com.au/contact-us/'},'spoofed-cctv-domain')).status,403);
    assert.equal((await call('invalid',body,'invalid-token')).status,401);
    const websiteOnly={customer_name:'Synthetic website intake',email:'website-only@example.invalid',phone:'0400123456',service_requested:'Fixture service'};
    for (const source_website of ['https://goldcoastsmarthomesolutions.com.au/contact-us/','https://www.goldcoastsmarthomesolutions.com.au/contact-us/']) {
      assert.equal((await call('fixture-cctv',{...websiteOnly,source_website},`wrong-smart-home-${source_website.includes('www.')?'www':'apex'}`)).status,403,source_website);
    }
    for (const source_website of ['https://goldcoastcctvsecurity.com.au/contact-us/','https://www.goldcoastcctvsecurity.com.au/contact-us/']) {
      assert.equal((await call('fixture-solar',{...websiteOnly,source_website},`wrong-cctv-${source_website.includes('www.')?'www':'apex'}`)).status,403,source_website);
    }
    const positiveCases=[
      {workspace:'smart_home',token:'fixture-home',domain:'goldcoastsmarthomesolutions.com.au',email:'smart-home@example.invalid'},
      {workspace:'cctv',token:'fixture-cctv',domain:'goldcoastcctvsecurity.com.au',email:'cctv@example.invalid'},
    ];
    for (const [index,item] of positiveCases.entries()) {
      for (const prefix of ['', 'www.']) {
        const source_website=`https://${prefix}${item.domain}/contact-us/`;
        const response=await call(item.token,{...websiteOnly,email:`${item.workspace}-${prefix?'www':'apex'}@example.invalid`,source_website},`positive-${index}-${prefix||'apex'}`);
        assert.equal(response.status,201,source_website);
        const receipt=await response.json() as {enquiry:{id:string}};
        assert.ok(receipt.enquiry.id);
        const stored=await db.prepare('SELECT workspace_id FROM website_enquiries WHERE id=?').bind(receipt.enquiry.id).first<{workspace_id:string}>();
        assert.equal(stored?.workspace_id,item.workspace,source_website);
      }
    }
    const accepted=await call('fixture-solar',body,'positive-solar');assert.equal(accepted.status,201);
    const text=await accepted.text();assert.equal(text.includes('fixture-solar'),false);
    const unknownDomain=await call('fixture-solar',{...websiteOnly,email:'unknown-domain@example.invalid',workspace_id:'solarcell',source_website:'https://unknown.example/contact'},'unknown-domain-explicit-solar');
    assert.equal(unknownDomain.status,201,'Unknown host is not treated as another configured workspace');
    const unknownReceipt=await unknownDomain.json() as {enquiry:{id:string}};
    assert.equal((await db.prepare('SELECT workspace_id FROM website_enquiries WHERE id=?').bind(unknownReceipt.enquiry.id).first<{workspace_id:string}>())?.workspace_id,'solarcell');
  } finally {await harness.close();}
});

for (const mode of ['fresh', 'upgrade'] as const) {
  test(`durable enquiry acknowledgement on disposable Workerd D1: ${mode}`, { timeout: 120000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-enq-0026-'));
    const migrationDir = join(dir, 'migrations');
    mkdirSync(migrationDir);
    const all = loadVerifiedMigrations();
    const migration = all.find(item => item.name.startsWith('0026_'))!;
    for (const item of all) {
      if (mode === 'fresh' || item !== migration) writeFileSync(join(migrationDir, item.name), item.bytes);
    }
    const name = `enq-0026-${randomUUID()}`;
    const config = join(dir, 'wrangler.json');
    writeFileSync(config, JSON.stringify({
      name, main: resolve('backend/index.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: 'enq-0026', database_id: name, migrations_dir: migrationDir }],
      vars: { ENVIRONMENT: 'production', EMAIL_SANDBOX_ONLY: 'true', ENQUIRY_INTAKE_TOKEN_SOLARCELL: 'fixture-enq-0026' },
    }));
    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      const db: D1Database = (await worker.getEnv()).DB;
      await worker.applyD1Migrations('DB');
      const payload = { workspace_id: 'solarcell', customer_name: 'Workerd Enquiry', email: 'enq@example.invalid',
        phone: '0410000444', service_requested: 'Synthetic work' };
      if (mode === 'upgrade') {
        await db.prepare(`INSERT INTO website_enquiries
          (id, workspace_id, customer_name, email, phone, service_requested, idempotency_key, dedup_fingerprint)
          VALUES ('legacy-enquiry', 'solarcell', ?, ?, ?, ?, 'legacy-key', ?)`)
          .bind(payload.customer_name, payload.email, payload.phone, payload.service_requested, '0'.repeat(64)).run();
        writeFileSync(join(migrationDir, migration.name), migration.bytes);
        await worker.applyD1Migrations('DB');
      }
      const post = (key: string) => worker.fetch('http://localhost/api/v1/public/enquiries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Enquiry-Intake-Token': 'fixture-enq-0026', 'Idempotency-Key': key },
        body: JSON.stringify(payload),
      });
      const op = (id: string) => db.prepare(`SELECT * FROM website_enquiry_acknowledgement_operations
        WHERE workspace_id = 'solarcell' AND enquiry_id = ?`).bind(id)
        .first<{ state: string; claim_id: string; delivery_id: string }>();
      if (mode === 'upgrade') {
        const legacy = await post('legacy-key');
        assert.equal(legacy.status, 200);
        assert.equal((await legacy.json()).enquiry.id, 'legacy-enquiry');
        assert.equal((await op('legacy-enquiry'))?.state, 'UNCERTAIN');
        assert.equal(await db.prepare("SELECT count(*) AS n FROM email_deliveries WHERE category='ENQUIRY_REPLY'").first('n'), 0);
      }

      // Stop before any claim can commit; replay can safely advance this queued operation.
      await db.prepare(`CREATE TRIGGER fail_claim_audit BEFORE INSERT ON email_delivery_audit_events
        WHEN NEW.event_type = 'EMAIL_QUEUED' BEGIN SELECT RAISE(ABORT, 'fixture'); END;`).run();
      assert.equal((await post('first-key')).status, 500);
      const key = await db.prepare("SELECT enquiry_id FROM website_enquiry_intake_keys WHERE idempotency_key='first-key'").first<string>('enquiry_id');
      assert.ok(key);
      assert.equal((await op(key))?.state, 'QUEUED');
      assert.equal(await db.prepare("SELECT count(*) AS n FROM email_deliveries WHERE category='ENQUIRY_REPLY'").first('n'), 0);
      await db.prepare('DROP TRIGGER fail_claim_audit').run();

      // Concurrent replay resumes the same operation. Simulate interruption after provider
      // acceptance by rolling back acknowledgement finalization and preserve the delivery.
      await db.prepare(`CREATE TRIGGER fail_ack_audit BEFORE INSERT ON website_enquiry_audit_events
        WHEN NEW.event_type = 'ACK_EMAIL_DISPATCHED' BEGIN SELECT RAISE(ABORT, 'fixture'); END;`).run();
      const concurrent = await Promise.all([post('first-key'), post('alternate-key'), post('alternate-key')]);
      assert.ok(concurrent.some(response => response.status === 500));
      const claimed = await op(key);
      assert.equal(claimed?.state, 'CLAIMED');
      assert.ok(claimed?.claim_id && claimed.delivery_id);
      await assert.rejects(() => db.prepare("UPDATE email_deliveries SET workspace_id='cctv' WHERE id=?")
        .bind(claimed.delivery_id).run(), /FOREIGN KEY constraint failed/i);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM email_deliveries WHERE category='ENQUIRY_REPLY'").first('n'), 1);
      await db.prepare('DROP TRIGGER fail_ack_audit').run();
      const recovered = await post('alternate-key');
      assert.equal(recovered.status, 200);
      const { enquiry } = await recovered.json();
      assert.equal(enquiry.id, key);
      assert.equal(enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');
      assert.deepEqual(Object.keys(enquiry).sort(), ['acknowledgement_status', 'created_at', 'id', 'status']);
      const settled = await op(key);
      assert.equal(settled?.state, 'SANDBOX_SIMULATED');
      assert.equal(settled?.claim_id, claimed.claim_id);
      assert.equal(settled?.delivery_id, claimed.delivery_id);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM website_enquiry_audit_events WHERE enquiry_id=? AND event_type='ACK_EMAIL_DISPATCHED'")
        .bind(key).first('n'), 1);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM email_deliveries WHERE category='ENQUIRY_REPLY'").first('n'), 1);
    } finally {
      await harness.close();
    }
  });
}
