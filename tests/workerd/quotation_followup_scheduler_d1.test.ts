import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { dispatchDueQuotationFollowUps } from '../../backend/modules/accounting/quotationFollowUpScheduler.ts';
import type { Env } from '../../backend/types.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('quotation follow-up scheduler uses disposable D1 due claims, retries only definite failures, and preserves uncertain outcomes', { timeout: 90000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-quote-followups-d1-'));
  t.after(() => { assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); rmSync(dir, { recursive: true, force: true }); });
  const config = join(dir, 'wrangler.json');
  const name = `quote-followups-${randomUUID()}`;
  writeFileSync(config, JSON.stringify({
    name, main: resolve('backend/index.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: name, database_id: randomUUID() }],
    vars: { EMAIL_SANDBOX_ONLY: 'true', QUOTE_FOLLOWUP_AUTOMATION_ENABLED: 'true' },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const env = await harness.getWorker(name).getEnv() as Env;
    const db = env.DB;
    await db.exec(`CREATE TABLE quotations(workspace_id TEXT,id TEXT,title TEXT,external_myob_ref TEXT,expires_at TEXT,acceptance_status TEXT);
      CREATE TABLE quotation_follow_ups(id TEXT,workspace_id TEXT,quote_id TEXT,stage TEXT,scheduled_date TEXT,status TEXT,email_delivery_id TEXT,sent_at TEXT,updated_at TEXT);
      CREATE TABLE quotation_events(id TEXT,workspace_id TEXT,quote_id TEXT,event_type TEXT,request_id TEXT,details_json TEXT,created_at TEXT,actor_user_id TEXT,actor_name TEXT);
      CREATE TABLE quotation_dispatch_operations(workspace_id TEXT,quote_id TEXT,request_id TEXT,action TEXT,phase TEXT);`);
    const now = new Date('2026-11-04T23:00:00.000Z'); // 09:00 Brisbane, due on 2026-11-05.
    const addQuote = async (id: string, status = 'SENT', scheduled = '2026-11-05') => {
      await db.prepare('INSERT INTO quotations VALUES(?,?,?,?,?,?)').bind('solarcell', id, `Synthetic ${id}`, `REF-${id}`, '2026-11-16T09:00:00+10:00', status).run();
      await db.prepare(`INSERT INTO quotation_follow_ups VALUES(?,?,?,?,?,'SCHEDULED',NULL,NULL,'2026')`).bind(`fu-${id}`, 'solarcell', id, 'STAGE_1_COURTESY', scheduled).run();
      await db.prepare("INSERT INTO quotation_events VALUES(?,?,?,'EMAIL_DISPATCHED',?,?,'2026',NULL,'Fixture')")
        .bind(`event-${id}`, 'solarcell', id, `send-${id}`, JSON.stringify({ category: 'QUOTE_SENT', status: 'SENT', recipient_email: 'recipient@example.invalid' })).run();
      await db.prepare("INSERT INTO quotation_dispatch_operations VALUES(?,?,?,'SEND','SENT')").bind('solarcell', id, `send-${id}`).run();
    };
    const row = (id: string) => db.prepare('SELECT status,email_delivery_id,sent_at FROM quotation_follow_ups WHERE id=?').bind(`fu-${id}`).first<{ status: string; email_delivery_id: string | null; sent_at: string | null }>();
    await addQuote('retry');
    await addQuote('future', 'SENT', '2026-11-06');
    await addQuote('accepted', 'ACCEPTED');
    await addQuote('cancelled');
    await db.prepare("UPDATE quotation_follow_ups SET status='CANCELLED' WHERE id='fu-cancelled'").run();

    let dispatchCalls = 0;
    const beforeDue = await dispatchDueQuotationFollowUps(env, new Date('2026-11-04T12:00:00.000Z'), async () => {
      dispatchCalls++; return { status: 'SANDBOX_LOGGED', deliveryId: 'not-due', transport: 'synthetic-test' };
    });
    assert.equal(beforeDue.considered, 0);
    assert.equal(dispatchCalls, 0);

    let attempt = 0;
    const retryOutcomes = async () => {
      attempt++; dispatchCalls++;
      return attempt === 1
        ? { status: 'FAILED' as const, transport: 'synthetic-failure' }
        : { status: 'SANDBOX_LOGGED' as const, deliveryId: 'sandbox-receipt-retry', transport: 'synthetic-success' };
    };
    const failed = await dispatchDueQuotationFollowUps(env, now, retryOutcomes);
    assert.equal(failed.failed, 1);
    assert.deepEqual(await row('retry'), { status: 'SCHEDULED', email_delivery_id: null, sent_at: null });
    const sent = await dispatchDueQuotationFollowUps(env, now, retryOutcomes);
    assert.equal(sent.sent, 1);
    assert.deepEqual(await row('retry'), { status: 'SENT', email_delivery_id: 'sandbox-receipt-retry', sent_at: now.toISOString() });
    const duplicate = await dispatchDueQuotationFollowUps(env, now, retryOutcomes);
    assert.equal(duplicate.sent, 0);
    assert.equal(dispatchCalls, 2);

    let uncertainCalls = 0;
    await addQuote('uncertain');
    const uncertain = await dispatchDueQuotationFollowUps(env, now, async () => {
      uncertainCalls++; return { status: 'UNCERTAIN', deliveryId: 'provider-case-uncertain', transport: 'synthetic-fixture' };
    });
    assert.equal(uncertain.uncertain, 1);
    assert.deepEqual(await row('uncertain'), { status: 'SCHEDULED', email_delivery_id: 'provider-case-uncertain', sent_at: null });
    assert.equal((await dispatchDueQuotationFollowUps(env, now, async () => {
      uncertainCalls++; return { status: 'SANDBOX_LOGGED', deliveryId: 'must-not-retry', transport: 'synthetic-success' };
    })).sent, 0);
    assert.equal(uncertainCalls, 1, 'uncertain delivery remains claimed and cannot be auto-resent');

    const concurrentId = 'concurrent';
    await addQuote(concurrentId);
    let parallelCalls = 0;
    const concurrent = async () => {
      parallelCalls++; await new Promise(resolve => setTimeout(resolve, 20));
      return { status: 'SANDBOX_LOGGED' as const, deliveryId: 'parallel-sandbox-receipt', transport: 'synthetic-success' };
    };
    await Promise.all([dispatchDueQuotationFollowUps(env, now, concurrent), dispatchDueQuotationFollowUps(env, now, concurrent)]);
    assert.equal(parallelCalls, 1, 'atomic D1 claim prevents duplicate concurrent delivery');
    assert.deepEqual(await row(concurrentId), { status: 'SENT', email_delivery_id: 'parallel-sandbox-receipt', sent_at: now.toISOString() });
    assert.deepEqual(await row('future'), { status: 'SCHEDULED', email_delivery_id: null, sent_at: null });
    assert.deepEqual(await row('accepted'), { status: 'SCHEDULED', email_delivery_id: null, sent_at: null });
    assert.deepEqual(await row('cancelled'), { status: 'CANCELLED', email_delivery_id: null, sent_at: null });
    assert.equal((await db.prepare("SELECT count(*) AS n FROM quotation_events WHERE event_type='FOLLOW_UP_SENT'").first<number>('n')), 2);
  } finally {
    await harness.close();
  }
});
