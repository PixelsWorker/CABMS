import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import type { D1Database } from '../../backend/db/d1.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

for (const mode of ['fresh', 'upgrade'] as const) {
  test(`0027 communications parent keys and D1 migration: ${mode}`, { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-communications-'));
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    const verified = loadVerifiedMigrations();
    const addition = verified.find(item => item.name === '0027_persistent_communications.sql');
    assert.ok(addition, 'Verified inventory includes the 0027 communications migration');
    const initial = mode === 'fresh' ? verified : verified.slice(0, verified.indexOf(addition));
    for (const item of initial) writeFileSync(join(migrations, item.name), item.bytes);
    const name = `fixture-communications-${mode}`;
    const config = join(dir, 'wrangler.json');
    writeFileSync(config, JSON.stringify({
      name, main: resolve('backend/index.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: name, database_id: name, migrations_dir: migrations }],
      vars: { EMAIL_SANDBOX_ONLY: 'true' },
    }));
    const harness = createTestHarness({ workers: [{ configPath: config }] });
    try {
      await harness.listen();
      const worker = harness.getWorker(name);
      await worker.applyD1Migrations('DB');
      const db: D1Database = (await worker.getEnv()).DB;
      if (mode === 'upgrade') {
        assert.equal(await db.prepare("SELECT name FROM sqlite_master WHERE name='communication_operations'").first(), null);
        await db.prepare(`INSERT INTO website_enquiries(id,workspace_id,customer_name,email,phone,service_requested,dedup_fingerprint)
          VALUES('0026-fixture','solarcell','Preserved fixture','upgrade@example.invalid','0400000001','Test',?)`)
          .bind('a'.repeat(64)).run();
        await db.prepare(`INSERT INTO website_enquiry_acknowledgement_operations(workspace_id,enquiry_id,state)
          VALUES('solarcell','0026-fixture','UNCERTAIN')`).run();
        writeFileSync(join(migrations, addition.name), addition.bytes);
        await worker.applyD1Migrations('DB');
        assert.equal(await db.prepare(`SELECT state FROM website_enquiry_acknowledgement_operations
          WHERE workspace_id='solarcell' AND enquiry_id='0026-fixture'`).first('state'), 'UNCERTAIN');
      }
      async function assertParent(table: string, columns: string[]) {
        const indexes = await db.prepare('SELECT name FROM pragma_index_list(?) WHERE "unique"=1 AND partial=0')
          .bind(table).all<{ name: string }>();
        const definitions = await Promise.all(indexes.results.map(index => db.prepare(
          'SELECT name FROM pragma_index_info(?) ORDER BY seqno').bind(index.name).all<{ name: string }>()));
        assert.ok(definitions.some(definition => definition.results.map(row => row.name).join(',') === columns.join(',')), table);
      }
      await assertParent('email_deliveries', ['workspace_id', 'id']);
      await assertParent('compliance_jobs', ['workspace_id', 'id']);
      await assertParent('compliance_visit_events', ['workspace_id', 'visit_id', 'version']);
      await assertParent('compliance_signoffs', ['workspace_id', 'job_id', 'occurrence_key', 'answer_version']);
      await assertParent('communication_certificate_artifacts', ['workspace_id', 'job_id', 'artifact_id']);
      await assertParent('communication_policies', ['workspace_id', 'kind']);
      assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM communication_policies').first('n'), 0);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM communication_operations').first('n'), 0);
    } finally {
      await harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
