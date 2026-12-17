import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('public Worker intake preserves legacy payloads and routes form identity, address parts, duplicates, and acknowledgement retry in D1',
  { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cabms-public-intake-contract-'));
    const migrations = join(root, 'migrations');
    mkdirSync(migrations);
    for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrations, migration.name), migration.bytes);
    const name = `public-intake-${randomUUID()}`;
    const config = join(root, 'wrangler.json');
    writeFileSync(config, JSON.stringify({
      name, main: resolve('backend/index.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: name, database_id: name, migrations_dir: migrations }],
      vars: { ENVIRONMENT: 'production', EMAIL_SANDBOX_ONLY: 'true',
        ENQUIRY_INTAKE_TOKEN_SOLARCELL: 'fixture-solar', ENQUIRY_INTAKE_TOKEN_SMART_HOME: 'fixture-home', ENQUIRY_INTAKE_TOKEN_CCTV: 'fixture-cctv' },
    }));
    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      await worker.applyD1Migrations('DB');
      const db: D1Database = (await worker.getEnv()).DB;
      const post = (token: string | null, payload: object, key?: string) => worker.fetch('http://localhost/api/v1/public/enquiries', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Enquiry-Intake-Token': token } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(payload),
      });

      // Legacy request: no explicit suburb/postcode, same site_address round-trips unchanged.
      const legacyPayload = { workspace_id: 'solarcell', source_website: 'solarcell.com.au',
        customer_name: 'Legacy Solar Lead', email: 'legacy-intake@example.invalid', phone: '0400123456',
        site_address: '10 Legacy Street, Brisbane QLD 4000', service_requested: 'Solar battery quote' };
      const legacy = await post('fixture-solar', legacyPayload, 'legacy-site-key');
      assert.equal(legacy.status, 201);
      const legacyBody = await legacy.json() as { enquiry: { id: string; acknowledgement_status: string } };
      assert.equal(await db.prepare('SELECT site_address FROM website_enquiries WHERE id=?').bind(legacyBody.enquiry.id).first('site_address'),
        '10 Legacy Street, Brisbane QLD 4000');
      assert.equal(legacyBody.enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');
      const replay = await post('fixture-solar', legacyPayload, 'legacy-site-key');
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as { enquiry: { id: string } }).enquiry.id, legacyBody.enquiry.id);
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM website_enquiries WHERE email=?').bind(legacyPayload.email).first('n'), 1);
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM email_deliveries WHERE category=\'ENQUIRY_REPLY\'').first('n'), 1,
        'idempotent replay does not duplicate acknowledgement delivery');
      assert.equal((await post('fixture-solar', { ...legacyPayload, site_address: 'Different site' }, 'legacy-site-key')).status, 409,
        'reusing an idempotency key for a changed payload is rejected');

      const formCases = [
        { workspace: 'solarcell', token: 'fixture-solar', source: 'https://www.solarcell.com.au/contact/', email: 'solar-form@example.invalid',
          service: 'Solar Installation — Free Quote', street: '17 Solar Lane', suburb: 'Southport', postcode: '4215' },
        { workspace: 'smart_home', token: 'fixture-home', source: 'https://goldcoastsmarthomesolutions.com.au/contact/', email: 'smart-form@example.invalid',
          service: 'Smart Home Installation', street: '', suburb: 'Robina', postcode: '4226' },
        { workspace: 'cctv', token: 'fixture-cctv', source: 'https://goldcoastcctvsecurity.com.au/contact/', email: 'cctv-form@example.invalid',
          service: 'CCTV installation', street: '3 Camera Court', suburb: 'Broadbeach', postcode: '4218' },
      ];
      for (const [index, item] of formCases.entries()) {
        const payload = { workspace_id: item.workspace, source_website: item.source, customer_name: `Form ${item.workspace}`,
          email: item.email, phone: '0400111222', service_requested: item.service, ...(item.street ? { site_address: item.street } : {}),
          suburb: item.suburb, postcode: item.postcode };
        const response = await post(item.token, payload, `form-${index}`);
        assert.equal(response.status, 201, item.workspace);
        const body = await response.json() as { enquiry: { id: string } };
        const row = await db.prepare('SELECT workspace_id,site_address,service_requested FROM website_enquiries WHERE id=?')
          .bind(body.enquiry.id).first<{ workspace_id: string; site_address: string; service_requested: string }>();
        assert.equal(row?.workspace_id, item.workspace);
        assert.equal(row?.site_address, [
          ...(item.street ? [`Street: ${item.street}`] : []), `Suburb: ${item.suburb}`, `Postcode: ${item.postcode}`,
        ].join('; '));
        assert.equal(row?.service_requested, item.service);
        assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM email_deliveries WHERE category='ENQUIRY_REPLY'").first('n'), index + 2,
          `${item.workspace} form should queue its own synthetic acknowledgement`);
      }

      const base = { customer_name: 'Identity Reject', email: 'identity-reject@example.invalid', phone: '0400123456',
        service_requested: 'Synthetic service' };
      assert.equal((await post(null, { ...base, workspace_id: 'solarcell' })).status, 401, 'missing token fails closed');
      assert.equal((await post('invalid-token', { ...base, workspace_id: 'solarcell' })).status, 401, 'unknown token fails closed');
      assert.equal((await post('fixture-cctv', { ...base, workspace_id: 'smart_home' })).status, 403,
        'body workspace cannot override token-bound workspace');
      assert.equal((await post('fixture-solar', { ...base, source_website: 'https://goldcoastcctvsecurity.com.au/contact/' })).status, 403,
        'recognized source domain cannot cross token-bound workspace');
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM website_enquiries WHERE email=?').bind(base.email).first('n'), 0,
        'identity failures happen before persistence');

      const invalidAddress = await post('fixture-home', { ...base, workspace_id: 'smart_home', email: 'bad-postcode@example.invalid',
        suburb: 'Robina', postcode: '42A6' }, 'bad-postcode');
      assert.equal(invalidAddress.status, 422);
      const unrepresentableStreet = await post('fixture-home', { ...base, workspace_id: 'smart_home', email: 'bad-street@example.invalid',
        site_address: { street: '17 Fixture Road' }, suburb: 'Robina', postcode: '4226' }, 'bad-street');
      assert.equal(unrepresentableStreet.status, 422, 'non-text street address cannot be silently discarded');
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM website_enquiries WHERE email=?').bind('bad-street@example.invalid').first('n'), 0);
      const overlong = await post('fixture-home', { ...base, workspace_id: 'smart_home', email: 'long-address@example.invalid',
        site_address: 'S'.repeat(480), suburb: 'R'.repeat(30), postcode: '4226' }, 'long-address');
      assert.equal(overlong.status, 422, 'composed labeled address is checked against the existing column bound');

      // Fail after the synthetic acknowledgement has been queued, then replay the same key.
      // This proves persisted downstream recovery without making an external request.
      const retryPayload = { workspace_id: 'solarcell', customer_name: 'Retry Lead', email: 'retry-intake@example.invalid',
        phone: '0400555666', service_requested: 'Synthetic retry service', suburb: 'Labrador', postcode: '4215' };
      await db.prepare(`CREATE TRIGGER fail_ack_queue_audit BEFORE INSERT ON email_delivery_audit_events
        WHEN NEW.event_type='EMAIL_QUEUED' BEGIN SELECT RAISE(ABORT,'synthetic intake interruption'); END`).run();
      const failedAttempt = await post('fixture-solar', retryPayload, 'retry-intake-key');
      assert.equal(failedAttempt.status, 500);
      const pendingId = await db.prepare('SELECT enquiry_id FROM website_enquiry_intake_keys WHERE workspace_id=? AND intake_channel=? AND idempotency_key=?')
        .bind('solarcell', 'PUBLIC_FORM', 'retry-intake-key').first<string>('enquiry_id');
      assert.ok(pendingId);
      assert.equal(await db.prepare('SELECT state FROM website_enquiry_acknowledgement_operations WHERE workspace_id=? AND enquiry_id=?')
        .bind('solarcell', pendingId).first('state'), 'QUEUED');
      await db.prepare('DROP TRIGGER fail_ack_queue_audit').run();
      const recovered = await post('fixture-solar', retryPayload, 'retry-intake-key');
      assert.equal(recovered.status, 200);
      const recoveredBody = await recovered.json() as { enquiry: { id: string; acknowledgement_status: string } };
      assert.equal(recoveredBody.enquiry.id, pendingId);
      assert.equal(recoveredBody.enquiry.acknowledgement_status, 'SANDBOX_SIMULATED');
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM email_deliveries WHERE workspace_id=? AND category=?')
        .bind('solarcell', 'ENQUIRY_REPLY').first('n'), 3, 'each Solarcell submission has one receipt despite failed queue and replay');
    } finally {
      try { await harness.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
