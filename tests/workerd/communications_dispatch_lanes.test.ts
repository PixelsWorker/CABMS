import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { dispatchDueCommunications, type SyntheticCommunications } from '../../backend/modules/communications/operations.ts';
import type { Env } from '../../backend/types.ts';

test('blocked queue and row errors leave expiry and completed claim recovery independent in Workerd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-dispatch-lanes-'));
  const cfg = join(dir, 'wrangler.json');
  const name = 'communications-dispatch-lanes';
  writeFileSync(cfg, JSON.stringify({
    name, main: resolve('backend/index.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: name, database_id: name }],
    vars: { EMAIL_SANDBOX_ONLY: 'true' },
  }));
  const { createTestHarness } = createRequire(import.meta.url)('wrangler');
  const harness = createTestHarness({ workers: [{ configPath: cfg }] });
  try {
    await harness.listen();
    const env = await harness.getWorker(name).getEnv() as Env;
    const db = env.DB;
    // This small fixture isolates the queue lanes. The integrated journey exercises real schema and claims.
    for (const sql of [
      `CREATE TABLE communication_operations (workspace_id TEXT, operation_id TEXT PRIMARY KEY, kind TEXT,
        recipient_email TEXT, state TEXT, due_at_ms INTEGER, updated_at_ms INTEGER, active_attempt INTEGER, frozen_input_json TEXT)`,
      `CREATE TABLE communication_attempts (workspace_id TEXT, operation_id TEXT, attempt INTEGER, claim_token TEXT,
        claimed_at_ms INTEGER, disposition TEXT, finished_at_ms INTEGER, delivery_id TEXT)`,
      'CREATE TABLE email_deliveries (workspace_id TEXT, id TEXT, transport_mode TEXT, status TEXT, recipient_email TEXT, category TEXT)',
      `CREATE TABLE communication_audit_events (workspace_id TEXT, operation_id TEXT, event_id TEXT, event_type TEXT,
        event_at_ms INTEGER, actor_id TEXT, details_json TEXT)`,
    ]) await db.prepare(sql).run();
    const now = Date.parse('2026-12-02T00:00:00Z');
    const visitStart = new Date(now - 1).toISOString();
    const valid = { subject: 'Fixture', body: 'Fixture', html: 'Fixture' };
    await db.batch(Array.from({ length: 100 }, (_, index) => db.prepare(`INSERT INTO communication_operations
      VALUES('solarcell',?,'REVIEW','no-consent@example.invalid','QUEUED',?,?,0,?)`)
      .bind(`blocked-${index}`, now - 200 + index, now - 200 + index, JSON.stringify(valid))));
    const seed = (id: string, kind: string, state: string, order: number, frozen: object) =>
      db.prepare(`INSERT INTO communication_operations VALUES('solarcell',?,?, 'fixture@example.invalid',?,?,?, ?,?)`)
        .bind(id, kind, state, now + order, now + order, Number(state === 'CLAIMED'), JSON.stringify(frozen));
    await db.batch([
      seed('expired', 'REMINDER', 'QUEUED', -50, { ...valid, visitStart }),
      seed('accepted', 'REVIEW', 'CLAIMED', -40, valid),
      seed('preparation-error', 'REVIEW', 'QUEUED', -30, valid),
      seed('artifact-error', 'CERTIFICATE', 'QUEUED', -20, { ...valid, artifactKey: 'fixture', artifactDigest: 'a'.repeat(64) }),
      seed('later-row', 'REVIEW', 'QUEUED', -10, valid),
      db.prepare(`INSERT INTO communication_attempts VALUES('solarcell','accepted',1,'token',?,NULL,NULL,'receipt')`).bind(now),
      db.prepare("INSERT INTO email_deliveries VALUES('solarcell','receipt','SANDBOX_SYNTHETIC','SENT','fixture@example.invalid','REVIEW_REQUEST')"),
    ]);
    const disposition = (id: string) => db.prepare('SELECT state FROM communication_operations WHERE operation_id=?').bind(id).first('state');
    const audited = (id: string) => db.prepare(`SELECT json_extract(details_json,'$.reason') AS reason
      FROM communication_audit_events WHERE operation_id=?`).bind(id).first('reason');
    const reached: string[] = [];
    const fixture: SyntheticCommunications = {
      now: () => now,
      consent: (_workspace, recipient) => recipient === 'no-consent@example.invalid' ? 'UNKNOWN' : 'GRANTED',
      outcome: id => { reached.push(id); throw new Error('Private fixture failure'); },
    };
    const scopedEnv: Env = { ...env, PRIVATE_EVIDENCE: {
      async get() { throw new Error('Private storage error'); },
      async put() { throw new Error('Unexpected fixture write'); },
      async delete() { throw new Error('Unexpected fixture delete'); },
    } };
    await dispatchDueCommunications(scopedEnv, fixture);
    assert.equal(await disposition('expired'), 'CANCELLED');
    assert.equal(await audited('expired'), 'EXPIRED');
    assert.equal(await disposition('accepted'), 'SYNTHETIC_ACCEPTED');
    assert.deepEqual(reached, []);
    await dispatchDueCommunications(scopedEnv, fixture);
    assert.deepEqual(reached, ['preparation-error', 'later-row']);
    assert.equal(await audited('preparation-error'), 'PREPARATION_FAILED');
    assert.equal(await audited('artifact-error'), 'ARTIFACT_READ_FAILED');
    assert.equal(await audited('later-row'), 'PREPARATION_FAILED');

    await db.prepare('DROP TABLE communication_attempts').run();
    await assert.rejects(() => dispatchDueCommunications(scopedEnv, fixture), /communication_attempts/);
  } finally {
    await harness.close();
  }
});

