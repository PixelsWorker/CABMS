import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { G01_MIGRATION_MANIFEST, runLocalMigrations } from '../backend/db/migrate.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import {
  handleQuotations,
  handlePublicQuotationToken,
  type QuoteEmailDispatchRequest,
  type QuoteEmailDispatchResult,
  type QuotationsHandlerOptions,
} from '../backend/workers/routes/quotations.ts';
import App, { AppContent } from '../src/App.tsx';
import { PublicQuotationPortal } from '../src/components/PublicQuotationPortal.tsx';
import { QuotesAcceptanceView } from '../src/views/QuotesAcceptanceView.tsx';
import { CabmsProvider } from '../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../src/context/G01Session.tsx';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures, setG01TestMembershipRole } from './support/g01SyntheticFixtures.ts';
import { retryEmailDelivery } from '../backend/services/emailService.ts';
import { dispatchDueQuotationFollowUps } from '../backend/modules/accounting/quotationFollowUpScheduler.ts';
import { createWorker } from '../backend/index.ts';

async function setupQuotationDb(t: test.TestContext): Promise<LocalD1Database> {
  const db = createLocalD1Database() as LocalD1Database;
  const dir = mkdtempSync(join(tmpdir(), 'cabms-quotes-mig-'));
  t.after(() => {
    try { db.getSqliteHandle().close(); }
    finally { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });
  for (const [name] of G01_MIGRATION_MANIFEST) {
    writeFileSync(join(dir, name), readFileSync(resolve('migrations', name)));
  }
  await runLocalMigrations(db, { disposableTest: true, dir });

  const migration0022 = readFileSync(resolve('migrations', '0022_quotations_terms.sql'), 'utf8');
  await db.exec(migration0022);
  await installG01TestAuthFixtures(db);
  const jobIds = [
    'JOB-2026-101', 'JOB-2026-202', 'JOB-REFUSE', 'JOB-REVOKE', 'JOB-REVISE', 'JOB-EXPIRE',
    'JOB-RECIP-CHECK', 'JOB-SEND-FAIL', 'JOB-SEND-THROW', 'JOB-FU-ATOMIC', 'JOB-RACE-1', 'JOB-RACE-2',
  ];
  for (const id of jobIds) {
    const operationId = `create-${id}`;
    await db.batch([
      db.prepare("INSERT INTO compliance_operations VALUES(?,'solarcell',?,'CREATE',?,0,?)")
        .bind(operationId, G01_TEST_AUTH.officeStaff.userId, id, 'a'.repeat(64)),
      db.prepare("INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address,brand_id) VALUES(?,'solarcell','jt-solar-service','pol-solar-service-v1',?,?,'Test customer','Test address','solarcell')")
        .bind(id, id, operationId),
    ]);
  }
  return db;
}

async function seedPublishedQuoteTerms(
  db: LocalD1Database,
  workspaceId: string,
  version: string,
  content: string,
  revisionId = `rev_${version.replace(/\W+/g, '_')}`
): Promise<string> {
  const templateId = `tpl_quote_terms_${workspaceId}`;
  await db
    .prepare(
      `INSERT OR IGNORE INTO document_templates (id, workspace_id, code, name, template_type, status, current_revision_id, created_at, updated_at)
       VALUES (?, ?, 'QUOTE_TERMS_STD', 'Standard Quote Terms', 'QUOTE_TERMS', 'ACTIVE', ?, '2026-11-01T09:00:00+10:00', '2026-11-01T09:00:00+10:00')`
    )
    .bind(templateId, workspaceId, revisionId)
    .run();
  await db
    .prepare(
      `INSERT INTO template_revisions (id, template_id, version, status, content, created_at, updated_at, approved_at)
       VALUES (?, ?, ?, 'PUBLISHED', ?, '2026-11-01T09:00:00+10:00', '2026-11-01T09:00:00+10:00', '2026-11-01T09:00:00+10:00')`
    )
    .bind(revisionId, templateId, version, content)
    .run();
  await db
    .prepare(`UPDATE document_templates SET current_revision_id = ? WHERE id = ?`)
    .bind(revisionId, templateId)
    .run();
  return revisionId;
}

function makeHarness(
  db: LocalD1Database,
  authentication: ReturnType<typeof createAuthenticationService>,
  options: QuotationsHandlerOptions = {}
) {
  const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };

  const callWorkspace = (
    workspaceId: string,
    path: string,
    method = 'GET',
    body?: unknown,
    token = ''
  ) => {
    const clean = path.replace(/^\/+/, '');
    const [pathOnly, query] = clean.split('?');
    const parts = pathOnly ? pathOnly.split('/') : [];
    const quoteId = parts[0] || undefined;
    const action = parts.length > 1 ? parts.slice(1).join('/') : undefined;
    if ((action === 'send' || action === 'resend') && (!body || (typeof body === 'object' && !('operation_id' in body)))) {
      body = { ...(body as Record<string, unknown> | undefined), operation_id: crypto.randomUUID() };
    }
    const url = `http://local/api/v1/workspaces/${workspaceId}/quotations${pathOnly ? `/${pathOnly}` : ''}${query ? `?${query}` : ''}`;
    return handleQuotations(
      new Request(url, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      workspaceId,
      quoteId,
      action,
      `req_${crypto.randomUUID()}`,
      authentication,
      options
    );
  };

  const callPublic = (token: string, action?: 'accept' | 'refuse', method = 'GET', body?: unknown) => {
    const url = `http://local/api/v1/public/quotations/${token}${action ? `/${action}` : ''}`;
    return handlePublicQuotationToken(
      new Request(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      token,
      action,
      `req_${crypto.randomUUID()}`,
      options
    );
  };

  return { callWorkspace, callPublic };
}

function assertPublicQuotation(quote: Record<string, unknown>) {
  for (const field of ['events', 'follow_ups', 'workspace_id', 'customer_id', 'revocation_reason', 'external_myob_ref']) {
    assert.equal(Object.hasOwn(quote, field), false, field);
  }
  assert.equal(typeof quote.simulated_delivery, 'boolean');
}

test('quotation creation rejects existing foreign-workspace job and customer identities', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const { callWorkspace } = makeHarness(db, createAuthenticationService(fixture.transport));
  await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
    VALUES('CUST-FOREIGN','cctv','foreign-fixture','Foreign customer','Contact','foreign@example.invalid','SYNCED','2026','2026')`).run();
  await db.prepare(`INSERT INTO job_types(id,workspace_id,code,name,brand_id,status,current_policy_version_id,created_at,updated_at)
    VALUES('jt-foreign','cctv','foreign-test','Foreign fixture','cctv','ACTIVE','policy-foreign','2026','2026')`).run();
  await db.prepare(`INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,created_at,updated_at)
    VALUES('policy-foreign','jt-foreign','v1','PUBLISHED','2026','2026')`).run();
  await db.prepare("INSERT INTO compliance_operations VALUES('foreign-op','cctv',?,'CREATE','JOB-FOREIGN',0,?)")
    .bind(G01_TEST_AUTH.superAdmin.userId, 'a'.repeat(64)).run();
  await db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,operation_id,customer_name,site_address,brand_id)
    VALUES('JOB-FOREIGN','cctv','jt-foreign','policy-foreign','Foreign job','foreign-op','Foreign customer','Fixture address','cctv')`).run();
  const items = [{ description: 'Inspection', quantity: 1, unit_price: 100 }];
  for (const body of [
    { job_id: 'JOB-FOREIGN', title: 'Foreign job', line_items: items },
    { job_id: 'JOB-2026-101', customer_id: 'CUST-FOREIGN', title: 'Foreign customer', line_items: items },
  ]) {
    const response = await callWorkspace('solarcell', '', 'POST', body, token);
    assert.equal(response.status, 422);
  }
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM quotations').first('n'), 0);
});

test('quotations: enforces RBAC, workspace isolation, and GST half-up cent calculations', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const { callWorkspace } = makeHarness(db, authService, {
    now: () => new Date('2026-11-02T09:00:00+10:00'),
  });

  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);

  // Unauthenticated -> 401
  assert.equal((await callWorkspace('solarcell', '', 'GET', undefined, '')).status, 401);
  // Technician -> 403
  assert.equal((await callWorkspace('solarcell', '', 'GET', undefined, techToken)).status, 403);
  // Cross-workspace -> 403
  assert.equal((await callWorkspace('cctv', '', 'GET', undefined, staffToken)).status, 403);

  // Validation error on empty line items
  const invalidRes = await callWorkspace('solarcell', '', 'POST', { job_id: 'JOB-1', title: 'Bad', line_items: [] }, staffToken);
  assert.equal(invalidRes.status, 422);

  const missingJob = await callWorkspace('solarcell', '', 'POST', {
    job_id: 'missing-job', title: 'Unlinked quote',
    line_items: [{ description: 'Inspection', quantity: 1, unit_price: 100 }],
  }, staffToken);
  assert.equal(missingJob.status, 422);

  // Create draft with half-up GST boundary ($0.35 -> $0.04 GST -> $0.39 total)
  const createRes = await callWorkspace(
    'solarcell',
    '',
    'POST',
    {
      job_id: 'JOB-2026-101',
      title: 'Switchboard Inspection',
      line_items: [{ id: 'L1', description: 'Inspection fee', quantity: 1, unit_price: 0.35 }],
    },
    staffToken
  );
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { quotation: { id: string; subtotal: number; gst: number; total: number; acceptance_status: string } };
  assert.equal(created.quotation.acceptance_status, 'DRAFT');
  assert.equal(created.quotation.subtotal, 0.35);
  assert.equal(created.quotation.gst, 0.04);
  assert.equal(created.quotation.total, 0.39);

  // Edit draft -> recalculates totals
  const patchRes = await callWorkspace(
    'solarcell',
    created.quotation.id,
    'PATCH',
    {
      title: 'Full Solar Upgrade',
      line_items: [
        { id: 'L1', description: 'Inverter', quantity: 1, unit_price: 1200 },
        { id: 'L2', description: 'Labour', quantity: 2.5, unit_price: 100 },
      ],
    },
    staffToken
  );
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { quotation: { subtotal: number; gst: number; total: number; title: string } };
  assert.equal(patched.quotation.title, 'Full Solar Upgrade');
  assert.equal(patched.quotation.subtotal, 1450);
  assert.equal(patched.quotation.gst, 145);
  assert.equal(patched.quotation.total, 1595);

  // Workspace isolation on single quote read
  assert.equal((await callWorkspace('cctv', created.quotation.id, 'GET', undefined, staffToken)).status, 403);
});

test('quotations: send freezes immutable Terms snapshot, schedules follow-ups, dispatches email hook, and blocks post-send edits', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const dispatched: QuoteEmailDispatchRequest[] = [];
  let currentTime = new Date('2026-11-02T09:00:00+10:00');

  const { callWorkspace, callPublic } = makeHarness(db, authService, {
    now: () => currentTime,
    emailDispatcher: async req => {
      dispatched.push(req);
      return { deliveryId: `del_${dispatched.length}`, status: 'SENT', transport: 'test_relay' };
    },
  });

  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);

  const created = (await (
    await callWorkspace(
      'solarcell',
      '',
      'POST',
      {
        job_id: 'JOB-2026-202',
        title: 'Solar Array Service',
        line_items: [{ description: 'Service', quantity: 1, unit_price: 500 }],
      },
      staffToken
    )
  ).json()) as { quotation: { id: string } };

  // Sending with a nonexistent terms_revision_id fails cleanly with 422
  const noTermsRes = await callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { terms_revision_id: 'rev_nonexistent' }, staffToken);
  assert.equal(noTermsRes.status, 422);

  // Seed published QUOTE_TERMS v2.1 and send with it
  const rev21 = await seedPublishedQuoteTerms(db, 'solarcell', 'v2.1', 'Frozen terms v2.1: 14-day validity.');

  const sendRes = await callWorkspace(
    'solarcell',
    `${created.quotation.id}/send`,
    'POST',
    { terms_revision_id: rev21, recipient_email: 'client@example.invalid' },
    staffToken
  );
  assert.equal(sendRes.status, 200);
  const sentBody = (await sendRes.json()) as {
    quotation: {
      acceptance_status: string;
      terms_version: string;
      terms_content_snapshot: string;
      issued_at: string;
      expires_at: string;
      follow_ups: Array<{ stage: string; scheduled_date: string; status: string }>;
    };
    acceptance_token: string;
    email_dispatch: { deliveryId: string; status: string };
  };

  assert.equal(sentBody.quotation.acceptance_status, 'SENT');
  assert.equal(sentBody.quotation.terms_version, 'v2.1');
  assert.equal(sentBody.quotation.terms_content_snapshot, 'Frozen terms v2.1: 14-day validity.');
  assert.equal(sentBody.quotation.issued_at, '2026-11-02T09:00:00.000+10:00');
  assert.equal(sentBody.quotation.expires_at, '2026-11-16T09:00:00.000+10:00');
  assert.equal(sentBody.quotation.follow_ups.length, 2);
  assert.equal(sentBody.quotation.follow_ups[0].stage, 'STAGE_1_COURTESY');
  assert.equal(sentBody.quotation.follow_ups[0].scheduled_date, '2026-11-05');
  assert.equal(sentBody.quotation.follow_ups[1].stage, 'STAGE_2_EXPIRY');
  assert.equal(sentBody.quotation.follow_ups[1].scheduled_date, '2026-11-11');
  assert.equal(sentBody.email_dispatch.deliveryId, 'del_1');
  assert.equal(dispatched[0].category, 'QUOTE_SENT');

  // Publishing a newer terms revision v3.0 does NOT mutate the sent quote's frozen snapshot
  await seedPublishedQuoteTerms(db, 'solarcell', 'v3.0', 'Updated terms v3.0');
  const afterTermsUpdate = (await (await callWorkspace('solarcell', created.quotation.id, 'GET', undefined, staffToken)).json()) as {
    quotation: { terms_version: string; terms_content_snapshot: string };
  };
  assert.equal(afterTermsUpdate.quotation.terms_version, 'v2.1');
  assert.equal(afterTermsUpdate.quotation.terms_content_snapshot, 'Frozen terms v2.1: 14-day validity.');

  // API PATCH on SENT quote is blocked with 409
  const editBlocked = await callWorkspace('solarcell', created.quotation.id, 'PATCH', { title: 'Tampered' }, staffToken);
  assert.equal(editBlocked.status, 409);

  // SQLite trigger blocks direct mutation of frozen snapshot or line items
  await assert.rejects(
    () => db.prepare(`UPDATE quotations SET terms_content_snapshot = 'tampered' WHERE id = ?`).bind(created.quotation.id).run(),
    /immutable/i
  );
  await assert.rejects(
    () => db.prepare(`DELETE FROM quotation_line_items WHERE quote_id = ?`).bind(created.quotation.id).run(),
    /immutable/i
  );

  // Early manual dispatch must fail; advance to the persisted due date before dispatch.
  const early = await callWorkspace('solarcell', `${created.quotation.id}/follow-ups/dispatch`, 'POST',
    { stage: 'STAGE_1_COURTESY', recipient_email: 'attacker@example.invalid' }, staffToken);
  assert.equal(early.status, 409);
  assert.equal((await early.json() as { code: string }).code, 'FOLLOW_UP_NOT_DUE');
  assert.equal(dispatched.length, 1);
  currentTime = new Date('2026-11-05T09:00:00+10:00');

  // Follow-up dispatch hook derives its recipient from the persisted successful send.
  const fuRes = await callWorkspace(
    'solarcell',
    `${created.quotation.id}/follow-ups/dispatch`,
    'POST',
    { stage: 'STAGE_1_COURTESY', recipient_email: 'attacker@example.invalid' },
    staffToken
  );
  assert.equal(fuRes.status, 200);
  assert.equal(dispatched[1].category, 'QUOTE_FOLLOW_UP_STAGE_1');
  assert.equal(dispatched[1].to, 'client@example.invalid');

  // Public token preview & acceptance
  assert.equal((await callPublic('qtok_invalid_token_12345')).status, 404);
  const pubGet = await callPublic(sentBody.acceptance_token);
  assert.equal(pubGet.status, 200);
  assertPublicQuotation((await pubGet.clone().json()).quotation);

  // Missing confirmation -> 422
  assert.equal((await callPublic(sentBody.acceptance_token, 'accept', 'POST', { confirmed: false })).status, 422);

  await db.exec(`CREATE TRIGGER test_accept_audit_failure BEFORE INSERT ON quotation_events
    WHEN NEW.event_type = 'ACCEPTED' BEGIN SELECT RAISE(ABORT, 'test audit unavailable'); END;`);
  try {
    await assert.rejects(() => callPublic(sentBody.acceptance_token, 'accept', 'POST', { confirmed: true }), /test audit unavailable/);
    assert.equal(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(created.quotation.id).first('acceptance_status'), 'SENT');
    assert.equal(await db.prepare("SELECT status FROM quotation_follow_ups WHERE quote_id=? AND stage='STAGE_2_EXPIRY'")
      .bind(created.quotation.id).first('status'), 'SCHEDULED');
  } finally {
    await db.exec('DROP TRIGGER test_accept_audit_failure');
  }

  // Valid accept -> ACCEPTED + remaining follow-ups cancelled
  const pubAccept = await callPublic(sentBody.acceptance_token, 'accept', 'POST', { confirmed: true, accepted_by_name: 'Jane Customer' });
  assert.equal(pubAccept.status, 200);
  const acceptedBody = (await pubAccept.json()) as {
    quotation: { acceptance_status: string; accepted_by_name: string; follow_ups: Array<{ stage: string; status: string }> };
  };
  assert.equal(acceptedBody.quotation.acceptance_status, 'ACCEPTED');
  assert.equal(acceptedBody.quotation.accepted_by_name, 'Jane Customer');
  assertPublicQuotation(acceptedBody.quotation);
  const staffDetail = (await (await callWorkspace('solarcell', created.quotation.id, 'GET', undefined, staffToken)).json()).quotation;
  assert.equal(staffDetail.follow_ups.find((f: { stage: string; status: string }) => f.stage === 'STAGE_1_COURTESY')?.status, 'SENT');
  assert.equal(staffDetail.follow_ups.find((f: { stage: string; status: string }) => f.stage === 'STAGE_2_EXPIRY')?.status, 'CANCELLED');

  // Second accept -> 409 ALREADY_ACCEPTED
  const secondAccept = await callPublic(sentBody.acceptance_token, 'accept', 'POST', { confirmed: true });
  assert.equal(secondAccept.status, 409);
});

test('follow-up refuses ambiguous successful quote-send recipients', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-follow-recipient-ambiguous', 'Terms');
  let now = new Date('2026-11-02T09:00:00+10:00');
  let followUpCalls = 0;
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => now,
    emailDispatcher: async req => {
      if (req.category !== 'QUOTE_SENT') followUpCalls++;
      return { deliveryId: `delivery-${req.requestId}`, status: 'SENT', transport: 'synthetic-test' };
    },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-FU-ATOMIC', title: 'Recipient ambiguity', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, staff)).json() as { quotation: { id: string } };
  const id = created.quotation.id;
  await h.callWorkspace('solarcell', `${id}/send`, 'POST', { recipient_email: 'approved@example.invalid' }, staff);
  const original = await db.prepare("SELECT actor_user_id FROM quotation_dispatch_operations WHERE quote_id=? AND action='SEND' AND phase='SENT'")
    .bind(id).first<{ actor_user_id: string }>();
  await db.prepare(`INSERT INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,request_id,phase,created_at,updated_at)
    VALUES('solarcell',?,'second-initial-send','SEND',? ,?,'second-send','SENT','2026-11-02T10:00:00+10:00','2026-11-02T10:00:00+10:00')`)
    .bind(id, 'a'.repeat(64), original!.actor_user_id).run();
  await db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_name,request_id,details_json,created_at)
    VALUES('second-successful-send','solarcell',?,'EMAIL_DISPATCHED','Fixture','second-send',?,'2026-11-02T10:00:00+10:00')`)
    .bind(id, JSON.stringify({ category: 'QUOTE_SENT', status: 'SENT', recipient_email: 'other@example.invalid' })).run();
  now = new Date('2026-11-05T09:00:00+10:00');
  const response = await h.callWorkspace('solarcell', `${id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_1_COURTESY', recipient_email: 'caller@example.invalid',
  }, staff);
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { code: string }).code, 'FOLLOW_UP_RECIPIENT_UNAVAILABLE');
  assert.equal(followUpCalls, 0);
});

test('quotations: enforces refusal, revocation, expiry, and revise/supersede guards', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  let now = new Date('2026-11-02T09:00:00+10:00');
  const { callWorkspace } = makeHarness(db, authService, { now: () => now });
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);

  await seedPublishedQuoteTerms(db, 'solarcell', 'v1.0', 'Standard Terms v1.0');

  const createAndSend = async (jobId: string) => {
    const c = (await (
      await callWorkspace(
        'solarcell',
        '',
        'POST',
        { job_id: jobId, title: `Quote for ${jobId}`, line_items: [{ description: 'Item', quantity: 1, unit_price: 100 }] },
        staffToken
      )
    ).json()) as { quotation: { id: string } };
    await callWorkspace('solarcell', `${c.quotation.id}/send`, 'POST', {}, staffToken);
    return c.quotation.id;
  };

  // 1. Refusal guard
  const qRefuse = await createAndSend('JOB-REFUSE');
  assert.equal((await callWorkspace('solarcell', `${qRefuse}/refuse`, 'POST', { reason: 'Too expensive' }, staffToken)).status, 200);
  assert.equal((await callWorkspace('solarcell', `${qRefuse}/accept`, 'POST', {}, staffToken)).status, 409);

  // 2. Revocation guard
  const qRevoke = await createAndSend('JOB-REVOKE');
  assert.equal((await callWorkspace('solarcell', `${qRevoke}/revoke`, 'POST', { reason: 'Scope changed' }, staffToken)).status, 200);
  assert.equal((await callWorkspace('solarcell', `${qRevoke}/accept`, 'POST', {}, staffToken)).status, 409);

  // 3. Revise / Supersede guard
  const qRevise = await createAndSend('JOB-REVISE');
  const revisedRes = await callWorkspace('solarcell', `${qRevise}/revise`, 'POST', { title: 'Revised Scope' }, staffToken);
  assert.equal(revisedRes.status, 201);
  const revised = (await revisedRes.json()) as { quotation: { id: string; acceptance_status: string; supersedes_quote_id: string } };
  assert.equal(revised.quotation.acceptance_status, 'DRAFT');
  assert.equal(revised.quotation.supersedes_quote_id, qRevise);
  assert.equal((await callWorkspace('solarcell', `${qRevise}/accept`, 'POST', {}, staffToken)).status, 409);

  // 4. Expiry guard (> 14 days)
  const qExpire = await createAndSend('JOB-EXPIRE');
  now = new Date('2026-11-16T09:01:00+10:00');
  const expAccept = await callWorkspace('solarcell', `${qExpire}/accept`, 'POST', {}, staffToken);
  assert.equal(expAccept.status, 409);
  const expDetail = (await (await callWorkspace('solarcell', qExpire, 'GET', undefined, staffToken)).json()) as {
    quotation: { acceptance_status: string; follow_ups: Array<{ status: string }> };
  };
  assert.equal(expDetail.quotation.acceptance_status, 'EXPIRED');
  assert.ok(expDetail.quotation.follow_ups.every(f => f.status === 'CANCELLED'));
});

test('P1 #2 & #3 regression: validates recipient_email before freezing/sending and includes public acceptance link', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);

  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v3.0', 'Standard 14-day acceptance terms.');
  const dispatchedBodies: string[] = [];

  const env = {
    DB: db,
    ENVIRONMENT: 'test',
    FIREBASE_PROJECT_ID: 'cabms-test',
  };
  const routeOpts = {
    emailDispatcher: async (req: { textBody: string }) => {
      dispatchedBodies.push(req.textBody);
      return { deliveryId: 'em_test_1', status: 'SENT' as const, transport: 'SANDBOX_SYNTHETIC' };
    },
  };

  const createRes = await handleQuotations(
    new Request('http://localhost/api/v1/workspaces/solarcell/quotations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        job_id: 'JOB-RECIP-CHECK',
        customer_name: 'Recipient Test',
        customer_email: 'recipient@example.invalid',
        title: 'Recipient Validation Quote',
        line_items: [{ id: '1', description: 'Checkup', quantity: 1, unit_price: 100 }],
      }),
    }),
    env,
    'solarcell',
    undefined,
    undefined,
    'req_q_create',
    authService,
    routeOpts
  );
  assert.equal(createRes.status, 201);
  const { quotation } = (await createRes.json()) as { quotation: { id: string } };

  // Invalid recipient_email MUST fail 422 BEFORE mutating status or freezing terms
  const badSend = await handleQuotations(
    new Request(`http://localhost/api/v1/workspaces/solarcell/quotations/${quotation.id}/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_email: 'not-a-valid-email' }),
    }),
    env,
    'solarcell',
    quotation.id,
    'send',
    'req_q_bad_send',
    authService,
    routeOpts
  );
  assert.equal(badSend.status, 422);
  const stillDraft = await db.prepare('SELECT acceptance_status, terms_revision_id FROM quotations WHERE id = ?').bind(quotation.id).first<{ acceptance_status: string; terms_revision_id: string | null }>();
  assert.equal(stillDraft?.acceptance_status, 'DRAFT');
  assert.equal(stillDraft?.terms_revision_id, null);

  // Valid send includes public portal link + API link and supports public GET + refuse
  const goodSend = await handleQuotations(
    new Request(`http://localhost/api/v1/workspaces/solarcell/quotations/${quotation.id}/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_email: 'recipient@example.invalid', operation_id: 'good-send-operation' }),
    }),
    env,
    'solarcell',
    quotation.id,
    'send',
    'req_q_good_send',
    authService,
    routeOpts
  );
  assert.equal(goodSend.status, 200);
  const { acceptance_token: rawToken } = (await goodSend.json()) as { acceptance_token: string };
  assert.equal(dispatchedBodies.length, 1);
  assert.ok(dispatchedBodies[0].includes(`?quote_token=${encodeURIComponent(rawToken)}`));
  assert.ok(dispatchedBodies[0].includes(`/api/v1/public/quotations/${encodeURIComponent(rawToken)}`));

  const pubGet = await handlePublicQuotationToken(new Request(`http://localhost/api/v1/public/quotations/${rawToken}`), env, rawToken, undefined, 'req_pub_get', routeOpts);
  assert.equal(pubGet.status, 200);
  assertPublicQuotation((await pubGet.clone().json()).quotation);
  const pubRefuse = await handlePublicQuotationToken(
    new Request(`http://localhost/api/v1/public/quotations/${rawToken}/refuse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Customer chose another date' }),
    }),
    env,
    rawToken,
    'refuse',
    'req_pub_refuse',
    routeOpts
  );
  assert.equal(pubRefuse.status, 200);
  const refusedData = (await pubRefuse.json()) as { quotation: { acceptance_status: string } };
  assertPublicQuotation(refusedData.quotation);
  assert.equal(refusedData.quotation.acceptance_status, 'REFUSED');
});

test('Thread #14: /send handles dispatch failure/uncertainty & thrown errors cleanly and supports recoverable resend', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v4.0', 'Recovery Terms v4.0');

  let mode: 'FAIL' | 'THROW_TIMEOUT' | 'UNCERTAIN' | 'SENT' = 'FAIL';
  let dispatchCalls = 0;

  const { callWorkspace, callPublic } = makeHarness(db, authService, {
    now: () => new Date('2026-11-02T10:00:00+10:00'),
    emailDispatcher: async (req): Promise<QuoteEmailDispatchResult> => {
      dispatchCalls += 1;
      if (mode === 'FAIL') {
        return { deliveryId: `del_fail_${dispatchCalls}`, status: 'FAILED', transport: 'smtp_tcp', error: '550 Mailbox unavailable' };
      }
      if (mode === 'THROW_TIMEOUT') {
        throw new Error('HTTPS relay timeout 504');
      }
      if (mode === 'UNCERTAIN') {
        return { deliveryId: `del_unc_${dispatchCalls}`, status: 'UNCERTAIN', transport: 'smtp_tcp', error: 'Socket closed after DATA' };
      }
      return { deliveryId: `del_ok_${dispatchCalls}`, status: 'SENT', transport: 'smtp_tcp' };
    },
  });

  // 1. /send when emailDispatcher returns FAILED: quote is frozen as SENT, event is EMAIL_DISPATCH_FAILED, /send retry recovers
  const q1 = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-SEND-FAIL',
    title: 'Fail Recovery Quote',
    line_items: [{ description: 'Item', quantity: 1, unit_price: 200 }],
  }, staffToken)).json()) as { quotation: { id: string } };

  const failSendRes = await callWorkspace('solarcell', `${q1.quotation.id}/send`, 'POST', { recipient_email: 'recover@example.invalid' }, staffToken);
  assert.equal(failSendRes.status, 200);
  const failSendBody = (await failSendRes.json()) as {
    quotation: { acceptance_status: string; events: Array<{ event_type: string; details: Record<string, unknown> | null }> };
    acceptance_token: string;
    email_dispatch: { status: string };
  };
  assert.equal(failSendBody.quotation.acceptance_status, 'SENT');
  assert.equal(failSendBody.email_dispatch.status, 'FAILED');
  assert.ok(failSendBody.quotation.events.some(e => e.event_type === 'EMAIL_DISPATCH_FAILED' && e.details?.status === 'FAILED'));

  // Retry via /send while no prior dispatch succeeded -> recovers cleanly
  mode = 'SENT';
  const retrySendRes = await callWorkspace('solarcell', `${q1.quotation.id}/send`, 'POST', { recipient_email: 'recover@example.invalid' }, staffToken);
  assert.equal(retrySendRes.status, 200);
  const retrySendBody = (await retrySendRes.json()) as {
    quotation: { events: Array<{ event_type: string }> };
    acceptance_token: string;
    email_dispatch: { status: string };
  };
  assert.equal(retrySendBody.email_dispatch.status, 'SENT');
  assert.ok(retrySendBody.quotation.events.some(e => e.event_type === 'EMAIL_DISPATCHED'));
  assert.notEqual(retrySendBody.acceptance_token, failSendBody.acceptance_token);

  mode = 'FAIL';
  const failedResend = await callWorkspace('solarcell', `${q1.quotation.id}/resend`, 'POST', { recipient_email: 'recover@example.invalid' }, staffToken);
  assert.equal(failedResend.status, 200);
  assert.equal((await callPublic(retrySendBody.acceptance_token)).status, 200);

  // Subsequent /send after successful dispatch -> 409 QUOTE_ALREADY_SENT
  const dupSendRes = await callWorkspace('solarcell', `${q1.quotation.id}/send`, 'POST', { recipient_email: 'recover@example.invalid' }, staffToken);
  assert.equal(dupSendRes.status, 409);
  assert.equal(((await dupSendRes.json()) as { code: string }).code, 'QUOTE_ALREADY_SENT');

  // 2. /send when emailDispatcher throws timeout -> preserved as UNCERTAIN (not 500, not SENT), /resend recovers
  mode = 'THROW_TIMEOUT';
  const q2 = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-SEND-THROW',
    title: 'Throw Recovery Quote',
    line_items: [{ description: 'Item', quantity: 1, unit_price: 300 }],
  }, staffToken)).json()) as { quotation: { id: string } };

  const throwSendRes = await callWorkspace('solarcell', `${q2.quotation.id}/send`, 'POST', { recipient_email: 'timeout@example.invalid' }, staffToken);
  assert.equal(throwSendRes.status, 200);
  const throwSendBody = (await throwSendRes.json()) as {
    quotation: { events: Array<{ event_type: string; details: Record<string, unknown> | null }> };
    acceptance_token: string;
    email_dispatch: { status: string };
  };
  assert.equal(throwSendBody.email_dispatch.status, 'UNCERTAIN');
  assert.ok(throwSendBody.quotation.events.some(e => e.event_type === 'EMAIL_DISPATCH_UNCERTAIN' && e.details?.status === 'UNCERTAIN'));

  // An unresolved outcome must block another dispatch, regardless of a new request.
  mode = 'UNCERTAIN';
  const uncResendRes = await callWorkspace('solarcell', `${q2.quotation.id}/resend`, 'POST', { recipient_email: 'timeout@example.invalid' }, staffToken);
  assert.equal(uncResendRes.status, 409);

  mode = 'SENT';
  const okResendRes = await callWorkspace('solarcell', `${q2.quotation.id}/resend`, 'POST', { recipient_email: 'timeout@example.invalid' }, staffToken);
  assert.equal(okResendRes.status, 409);
  assert.equal((await callPublic(throwSendBody.acceptance_token)).status, 200);
  assert.equal((await callPublic(throwSendBody.acceptance_token, 'accept', 'POST', { confirmed: true })).status, 200);
});

test('Thread #15: follow-ups/dispatch claims atomically before dispatch and preserves FAILED/UNCERTAIN without lying as SENT', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v4.1', 'Follow-Up Terms v4.1');

  let nextFollowUpOutcome: 'SENT' | 'FAILED' | 'UNCERTAIN' = 'FAILED';
  let followUpDispatchCount = 0;
  let releaseSlowDispatch: () => void = () => {};
  let slowMode = false;
  let now = new Date('2026-11-02T09:00:00+10:00');

  const { callWorkspace } = makeHarness(db, authService, {
    now: () => now,
    emailDispatcher: async (req): Promise<QuoteEmailDispatchResult> => {
      if (req.category === 'QUOTE_SENT') {
        return { deliveryId: 'del_quote_sent', status: 'SENT', transport: 'smtp_tcp' };
      }
      followUpDispatchCount += 1;
      if (slowMode) {
        await new Promise<void>(resolve => { releaseSlowDispatch = resolve; });
      }
      if (nextFollowUpOutcome === 'FAILED') {
        return { deliveryId: `del_fu_fail_${followUpDispatchCount}`, status: 'FAILED', transport: 'smtp_tcp', error: '550 Rejected' };
      }
      if (nextFollowUpOutcome === 'UNCERTAIN') {
        return { deliveryId: `del_fu_unc_${followUpDispatchCount}`, status: 'UNCERTAIN', transport: 'smtp_tcp', error: 'Read timeout' };
      }
      return { deliveryId: `del_fu_ok_${followUpDispatchCount}`, status: 'SENT', transport: 'smtp_tcp' };
    },
  });

  const q = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-FU-ATOMIC',
    title: 'Follow-Up Atomic Quote',
    line_items: [{ description: 'Service', quantity: 1, unit_price: 400 }],
  }, staffToken)).json()) as { quotation: { id: string } };
  await callWorkspace('solarcell', `${q.quotation.id}/send`, 'POST', { recipient_email: 'fu@example.invalid' }, staffToken);
  now = new Date('2026-11-05T09:00:00+10:00');

  // 1. FAILED outcome must NOT mark follow-up SENT; stays SCHEDULED & retryable
  nextFollowUpOutcome = 'FAILED';
  const failFuRes = await callWorkspace('solarcell', `${q.quotation.id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_1_COURTESY',
    recipient_email: 'fu@example.invalid',
  }, staffToken);
  assert.equal(failFuRes.status, 200);
  const failFuBody = (await failFuRes.json()) as {
    quotation: { follow_ups: Array<{ stage: string; status: string; sent_at: string | null; email_delivery_id: string | null }>; events: Array<{ event_type: string }> };
    email_dispatch: { status: string };
  };
  assert.equal(failFuBody.email_dispatch.status, 'FAILED');
  const stage1AfterFail = failFuBody.quotation.follow_ups.find(f => f.stage === 'STAGE_1_COURTESY')!;
  assert.equal(stage1AfterFail.status, 'SCHEDULED');
  assert.equal(stage1AfterFail.sent_at, null);
  assert.equal(stage1AfterFail.email_delivery_id, null);
  assert.ok(failFuBody.quotation.events.some(e => e.event_type === 'FOLLOW_UP_FAILED'));

  // 2. Concurrent retry of STAGE_1_COURTESY claims atomically -> only ONE calls emailDispatcher
  nextFollowUpOutcome = 'SENT';
  slowMode = true;
  const callsBeforeRace = followUpDispatchCount;
  const p1 = callWorkspace('solarcell', `${q.quotation.id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_1_COURTESY',
    recipient_email: 'fu@example.invalid',
  }, staffToken);
  // Wait a tick for p1 to claim lock and pause in emailDispatcher
  await new Promise(resolve => setTimeout(resolve, 15));
  const p2 = callWorkspace('solarcell', `${q.quotation.id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_1_COURTESY',
    recipient_email: 'fu@example.invalid',
  }, staffToken);
  const res2 = await p2;
  assert.equal(res2.status, 409);
  releaseSlowDispatch();
  const res1 = await p1;
  assert.equal(res1.status, 200);
  assert.equal(followUpDispatchCount - callsBeforeRace, 1, 'Concurrent follow-up dispatch must invoke emailDispatcher at most once');
  const stage1AfterSent = ((await res1.json()) as { quotation: { follow_ups: Array<{ stage: string; status: string; sent_at: string | null }> } })
    .quotation.follow_ups.find(f => f.stage === 'STAGE_1_COURTESY')!;
  assert.equal(stage1AfterSent.status, 'SENT');
  assert.ok(stage1AfterSent.sent_at);

  // 3. UNCERTAIN outcome on STAGE_2_EXPIRY stays SCHEDULED with deliveryId recorded & blocks duplicate auto-send
  now = new Date('2026-11-11T09:00:00+10:00');
  slowMode = false;
  nextFollowUpOutcome = 'UNCERTAIN';
  const uncFuRes = await callWorkspace('solarcell', `${q.quotation.id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_2_EXPIRY',
    recipient_email: 'fu@example.invalid',
  }, staffToken);
  assert.equal(uncFuRes.status, 200);
  const uncFuBody = (await uncFuRes.json()) as {
    quotation: { follow_ups: Array<{ stage: string; status: string; sent_at: string | null; email_delivery_id: string | null }>; events: Array<{ event_type: string }> };
    email_dispatch: { status: string };
  };
  assert.equal(uncFuBody.email_dispatch.status, 'UNCERTAIN');
  const stage2AfterUnc = uncFuBody.quotation.follow_ups.find(f => f.stage === 'STAGE_2_EXPIRY')!;
  assert.equal(stage2AfterUnc.status, 'SCHEDULED');
  assert.equal(stage2AfterUnc.sent_at, null);
  assert.ok(stage2AfterUnc.email_delivery_id);
  assert.ok(uncFuBody.quotation.events.some(e => e.event_type === 'FOLLOW_UP_UNCERTAIN'));

  const dupUncRes = await callWorkspace('solarcell', `${q.quotation.id}/follow-ups/dispatch`, 'POST', {
    stage: 'STAGE_2_EXPIRY',
    recipient_email: 'fu@example.invalid',
  }, staffToken);
  assert.equal(dupUncRes.status, 409);
});

test('Thread #16: revise version/status guards never overwrite customer ACCEPTED or leave orphaned drafts', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v4.2', 'Concurrency Terms v4.2');
  const { callWorkspace, callPublic } = makeHarness(db, authService, {
    now: () => new Date('2026-11-02T11:00:00+10:00'),
  });

  // 1. Race customer /accept vs staff /revise
  const q1 = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1',
    title: 'Race Quote 1',
    line_items: [{ description: 'Item', quantity: 1, unit_price: 500 }],
  }, staffToken)).json()) as { quotation: { id: string } };
  const sent1 = (await (await callWorkspace('solarcell', `${q1.quotation.id}/send`, 'POST', {}, staffToken)).json()) as { acceptance_token: string };

  // Hold the revision at its atomic write boundary so acceptance is guaranteed
  // to commit first. Promise.all alone does not establish which request wins.
  const originalBatch = db.batch.bind(db);
  let releaseRevision!: () => void;
  let revisionReachedBatch!: () => void;
  const revisionGate = new Promise<void>(resolve => { releaseRevision = resolve; });
  const revisionEntered = new Promise<void>(resolve => { revisionReachedBatch = resolve; });
  (db as any).batch = async (statements: any[]) => {
    if (statements.some(statement => /UPDATE quotations\s+SET acceptance_status = 'SUPERSEDED'/.test(statement.query ?? ''))) {
      revisionReachedBatch();
      await revisionGate;
    }
    return originalBatch(statements);
  };

  let reviseRes: Response;
  let revisionGuard: ReturnType<typeof setTimeout> | undefined;
  try {
    const revisePromise = callWorkspace('solarcell', `${q1.quotation.id}/revise`, 'POST', { title: 'Conflicting Revision' }, staffToken);
    await Promise.race([
      revisionEntered,
      new Promise<never>((_, reject) => { revisionGuard = setTimeout(() => reject(new Error('Revision did not reach its guarded batch')), 5000); }),
    ]);
    if (revisionGuard) clearTimeout(revisionGuard);
    const acceptRes = await callPublic(sent1.acceptance_token, 'accept', 'POST', { confirmed: true, accepted_by_name: 'Fast Customer' });
    assert.equal(acceptRes.status, 200);
    releaseRevision();
    reviseRes = await revisePromise;
  } finally {
    releaseRevision();
    if (revisionGuard) clearTimeout(revisionGuard);
    (db as any).batch = originalBatch;
  }

  assert.equal(reviseRes.status, 409);
  assert.equal(((await reviseRes.json()) as { code: string }).code, 'ALREADY_ACCEPTED');

  const finalOriginal = await db.prepare(`SELECT acceptance_status FROM quotations WHERE id = ?`).bind(q1.quotation.id).first<{ acceptance_status: string }>();
  assert.equal(finalOriginal?.acceptance_status, 'ACCEPTED');
  const orphans = await db.prepare(`SELECT id FROM quotations WHERE supersedes_quote_id = ?`).bind(q1.quotation.id).all();
  assert.equal(orphans.results.length, 0, 'Must not create orphaned revised DRAFT when customer accept wins');

  // Verify the opposite serialization too: hold acceptance after its SENT
  // read, let revision commit, then release the stale conditional acceptance.
  const q1b = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-2026-202',
    title: 'Revision wins quote',
    line_items: [{ description: 'Item', quantity: 1, unit_price: 500 }],
  }, staffToken)).json()) as { quotation: { id: string } };
  const sent1b = (await (await callWorkspace('solarcell', `${q1b.quotation.id}/send`, 'POST', {}, staffToken)).json()) as { acceptance_token: string };
  const batchBeforeOppositeRace = db.batch.bind(db);
  let releaseStaleAcceptance!: () => void;
  let staleAcceptanceReachedBatch!: () => void;
  const staleAcceptanceGate = new Promise<void>(resolve => { releaseStaleAcceptance = resolve; });
  const staleAcceptanceEntered = new Promise<void>(resolve => { staleAcceptanceReachedBatch = resolve; });
  db.batch = async statements => {
    if (statements.some(statement => statement.query.includes("SET acceptance_status = 'ACCEPTED'"))) {
      staleAcceptanceReachedBatch();
      await staleAcceptanceGate;
    }
    return batchBeforeOppositeRace(statements);
  };
  let revisionWins: Response;
  let acceptanceAfterRevision: Response;
  let staleAcceptanceGuard: ReturnType<typeof setTimeout> | undefined;
  try {
    const acceptancePromise = callPublic(sent1b.acceptance_token, 'accept', 'POST', { confirmed: true, accepted_by_name: 'Late Customer' });
    await Promise.race([
      staleAcceptanceEntered,
      new Promise<never>((_, reject) => { staleAcceptanceGuard = setTimeout(() => reject(new Error('Acceptance did not reach its guarded batch')), 5000); }),
    ]);
    if (staleAcceptanceGuard) clearTimeout(staleAcceptanceGuard);
    revisionWins = await callWorkspace('solarcell', `${q1b.quotation.id}/revise`, 'POST', { title: 'Winning Revision' }, staffToken);
    assert.equal(revisionWins.status, 201);
    releaseStaleAcceptance();
    acceptanceAfterRevision = await acceptancePromise;
  } finally {
    releaseStaleAcceptance();
    if (staleAcceptanceGuard) clearTimeout(staleAcceptanceGuard);
    db.batch = batchBeforeOppositeRace;
  }

  assert.equal(acceptanceAfterRevision.status, 409);
  assert.equal(((await acceptanceAfterRevision.json()) as { code: string }).code, 'QUOTE_SUPERSEDED');
  const revisionWinnerState = await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(q1b.quotation.id).first<{ acceptance_status: string }>();
  assert.equal(revisionWinnerState?.acceptance_status, 'SUPERSEDED');
  const revisionWinnerDrafts = await db.prepare('SELECT id FROM quotations WHERE supersedes_quote_id=?').bind(q1b.quotation.id).all();
  assert.equal(revisionWinnerDrafts.results.length, 1, 'A winning revision creates exactly one replacement draft');

  // 2. Concurrent /revise vs /revise creates at most ONE revised draft
  const q2 = (await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-2',
    title: 'Race Quote 2',
    line_items: [{ description: 'Item', quantity: 1, unit_price: 600 }],
  }, staffToken)).json()) as { quotation: { id: string } };
  await callWorkspace('solarcell', `${q2.quotation.id}/send`, 'POST', {}, staffToken);

  const [revA, revB] = await Promise.all([
    callWorkspace('solarcell', `${q2.quotation.id}/revise`, 'POST', { title: 'Rev A' }, staffToken),
    callWorkspace('solarcell', `${q2.quotation.id}/revise`, 'POST', { title: 'Rev B' }, staffToken),
  ]);
  const statuses = [revA.status, revB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409]);
  const drafts = await db.prepare(`SELECT id FROM quotations WHERE supersedes_quote_id = ?`).bind(q2.quotation.id).all();
  assert.equal(drafts.results.length, 1);
});

function setDomInputValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string, win: JSDOM['window']) {
  const proto =
    el instanceof win.HTMLTextAreaElement
      ? win.HTMLTextAreaElement.prototype
      : el instanceof win.HTMLSelectElement
        ? win.HTMLSelectElement.prototype
        : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else (el as HTMLInputElement).value = value;
  if (el instanceof win.HTMLSelectElement) {
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    return;
  }
  el.dispatchEvent(new win.Event('input', { bubbles: true }));
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
  const propsKey = Object.keys(el).find(k => k.startsWith('__reactProps$'));
  if (propsKey) {
    const handler = (el as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey]?.onChange;
    handler?.({ target: { value } });
  }
}

async function withJsdom(
  url: string,
  run: (ctx: { dom: JSDOM; container: HTMLElement; settle: (ms?: number) => Promise<void> }) => Promise<void>
) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const originalFetch = globalThis.fetch;
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as unknown as Record<string, unknown>)[k],
    });
  }
  const container = dom.window.document.getElementById('root')!;
  const settle = async (ms = 25) => {
    await act(async () => {
      await new Promise(r => setTimeout(r, ms));
    });
  };
  try {
    await run({ dom, container, settle });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as unknown as Record<string, unknown>)[k];
    }
    dom.window.close();
  }
}

test('Thread #3 & #13 UI: ?quote_token= routes unauthenticated customer to PublicQuotationPortal with accept, refuse, and error states', async () => {
  await withJsdom('http://localhost/?quote_token=qtok_portal_valid', async ({ dom, container, settle }) => {
    const baseQuote = {
      id: 'QUOTE-PORTAL-1',
      workspace_id: 'solarcell',
      job_id: 'JOB-D1-101',
      brand_id: 'solarcell',
      external_myob_ref: 'MYOB-Q-PORTAL',
      title: 'Solar Switchboard Upgrade',
      subtotal: 1000,
      gst: 100,
      total: 1100,
      terms_version: 'v5.0',
      terms_content_snapshot: 'Frozen Terms v5.0: 14-day validity.',
      frozen_issuer_snapshot: 'Solarcell Pty Ltd • ABN 12 345 678 901',
      acceptance_status: 'SENT' as const,
      issued_at: '2026-11-02T09:00:00+10:00',
      expires_at: '2026-11-16T09:00:00+10:00',
      accepted_at: null,
      accepted_by_name: null,
      refused_at: null,
      refusal_reason: null,
      revoked_at: null,
      revocation_reason: null,
      line_items: [{ id: 'LI-1', line_order: 0, description: 'Switchboard Upgrade', quantity: 1, unit_price: 1000, total: 1000 }],
      simulated_delivery: true,
    };

    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let finishPendingRefusal: ((response: Response) => void) | undefined;
    let currentStatus: 'SENT' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED' | 'SUPERSEDED' | 'REFUSED' = 'SENT';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      requests.push({ url, method, body });

      if (url.includes('/qtok_invalid_404')) {
        return Response.json(
          { code: 'NOT_FOUND', title: 'Not Found', detail: 'Invalid or unknown acceptance token' },
          { status: 404, headers: { 'Content-Type': 'application/problem+json' } }
        );
      }
      if (url.endsWith('/accept') && method === 'POST') {
        currentStatus = 'ACCEPTED';
        return Response.json({
          quotation: { ...baseQuote, acceptance_status: 'ACCEPTED', accepted_by_name: body?.accepted_by_name || 'Customer', accepted_at: '2026-11-02T10:00:00+10:00' },
        });
      }
      if (url.endsWith('/qtok_stale/refuse') && method === 'POST') {
        return new Promise<Response>(resolve => { finishPendingRefusal = resolve; });
      }
      if (url.endsWith('/refuse') && method === 'POST') {
        currentStatus = 'REFUSED';
        return Response.json({
          quotation: { ...baseQuote, acceptance_status: 'REFUSED', refusal_reason: body?.reason || 'Declined' },
        });
      }
      return Response.json({
        quotation: {
          ...baseQuote,
          acceptance_status: currentStatus,
          ...(currentStatus === 'ACCEPTED' ? { accepted_by_name: 'Alice Customer', accepted_at: '2026-11-02T10:00:00+10:00' } : {}),
          ...(currentStatus === 'REVOKED' ? { revocation_reason: 'Superseded by office cancellation' } : {}),
        },
      });
    }) as typeof fetch;

    // 1. Unauthenticated <App /> renders PublicQuotationPortal (NOT SignInScreen) when ?quote_token= is in URL
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(App));
    });
    await settle();

    assert.ok(container.querySelector('[data-testid="public-quotation-portal"]'), 'PublicQuotationPortal renders on ?quote_token=');
    assert.equal(container.textContent?.includes('CABMS Session Access'), false, 'Auth sign-in screen must not block public token route');
    assert.match(container.textContent || '', /Simulated \/ Sandbox Notice/);
    assert.match(container.textContent || '', /Frozen Terms v5\.0/);
    assert.match(container.textContent || '', /\$1100\.00/);
    assert.match(container.textContent || '', /\$100\.00/);

    // Also verify <AppContent /> directly inside CabmsProvider renders PublicQuotationPortal before auth gate
    await act(async () => {
      root.render(React.createElement(CabmsProvider, null, React.createElement(AppContent)));
    });
    await settle();
    assert.ok(container.querySelector('[data-testid="public-quotation-portal"]'));

    // Submit acceptance with confirmed: true and accepted_by_name
    const nameInput = container.querySelector<HTMLInputElement>('#public-accept-name')!;
    const confirmCheckbox = container.querySelector<HTMLInputElement>('#public-accept-confirm')!;
    await act(async () => {
      setDomInputValue(nameInput, 'Alice Customer', dom.window);
      confirmCheckbox.click();
    });
    const acceptBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Accept & Authorize Quotation'))!;
    await act(async () => {
      acceptBtn.click();
    });
    await settle();
    const acceptReq = requests.find(r => r.url.endsWith('/accept'));
    assert.ok(acceptReq);
    assert.deepEqual(acceptReq.body, { confirmed: true, accepted_by_name: 'Alice Customer' });
    assert.match(container.textContent || '', /Quotation Already Accepted/);

    // Reset to SENT and test Refuse
    currentStatus = 'SENT';
    await act(async () => {
      root.render(React.createElement(PublicQuotationPortal, { token: 'qtok_portal_refuse' }));
    });
    await settle();
    const refuseBox = container.querySelector<HTMLTextAreaElement>('#public-refuse-reason')!;
    await act(async () => {
      setDomInputValue(refuseBox, 'Need different installation date', dom.window);
    });
    const refuseBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Refuse Quotation'))!;
    await act(async () => {
      refuseBtn.click();
    });
    await settle();
    const refuseReq = requests.find(r => r.url.endsWith('/refuse'));
    assert.ok(refuseReq);
    assert.deepEqual(refuseReq.body, { reason: 'Need different installation date' });
    assert.match(container.textContent || '', /Quotation Refused/);

    currentStatus = 'SENT';
    await act(async () => {
      root.render(React.createElement(PublicQuotationPortal, { token: 'qtok_stale' }));
    });
    await act(async () => {
      setDomInputValue(container.querySelector<HTMLTextAreaElement>('#public-refuse-reason')!, 'Old request', dom.window);
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Refuse Quotation'))!.click();
    });
    assert.ok(finishPendingRefusal);
    await act(async () => {
      root.render(React.createElement(PublicQuotationPortal, { token: 'qtok_replacement' }));
    });
    await act(async () => {
      finishPendingRefusal!(Response.json({ quotation: { ...baseQuote, acceptance_status: 'REFUSED' } }));
    });
    assert.match(container.textContent || '', /Accept & Authorize Quotation/);

    // Verify clean error states: invalid 404, EXPIRED, REVOKED, SUPERSEDED, ACCEPTED
    await act(async () => {
      root.render(React.createElement(PublicQuotationPortal, { token: 'qtok_invalid_404' }));
    });
    await settle();
    assert.match(container.textContent || '', /Invalid or Unknown Quotation Link/);

    for (const [status, expectedHeading] of [
      ['EXPIRED', /Quotation Expired/],
      ['REVOKED', /Quotation Link Revoked/],
      ['SUPERSEDED', /Quotation Superseded/],
      ['ACCEPTED', /Quotation Already Accepted/],
    ] as const) {
      currentStatus = status;
      await act(async () => {
        root.render(React.createElement(PublicQuotationPortal, { token: `qtok_state_${status}` }));
      });
      await settle();
      assert.match(container.textContent || '', expectedHeading);
      assert.equal(container.querySelector('#public-accept-confirm'), null, `${status} state must not show active accept button`);
    }

    await act(async () => root.unmount());
  });
});

test('Thread #19 & #20 UI: QuotesAcceptanceView uses persisted compliance-jobs, discards stale fetches, guards actions, and recovers failed /send', async () => {
  await withJsdom('http://localhost/', async ({ dom, container, settle }) => {
    let releaseSlowQuote1: () => void = () => {};
    let delayQuote1Once = false;
    let sendAttempt = 0;
    let quoteFirstStatus: 'DRAFT' | 'SENT' | 'ACCEPTED' = 'DRAFT';
    let quoteFirstSecondStatus: 'DRAFT' | 'SENT' = 'DRAFT';
    let quoteFirstConverted = false;
    const quoteFirstCreatePayloads: Array<Record<string, unknown>> = [];
    const quoteFirstEditPayloads: Array<Record<string, unknown>> = [];
    const quoteFirstSendPayloads: Array<Record<string, unknown>> = [];
    const quoteFirstCreateJobRequests: string[] = [];
    const actionRequests: string[] = [];
    const sendPayloads: Array<{operation_id:string;recipient_email?:string}> = [];

    const solarJobs = [
      { id: 'JOB-D1-1', workspace_id: 'solarcell', job_type_id: 'JT-1', policy_id: 'POL-1', title: 'Persisted Solar Job 1', status: 'OPEN', version: 1, assignee_id: null, customer_name: 'Bob Solar', site_address: '1 Sun Rd' },
      { id: 'JOB-D1-2', workspace_id: 'solarcell', job_type_id: 'JT-1', policy_id: 'POL-1', title: 'Persisted Solar Job 2', status: 'OPEN', version: 1, assignee_id: null, customer_name: 'Cara Solar', site_address: '2 Sun Rd' },
    ];
    const cctvJobs = [
      { id: 'JOB-CCTV-9', workspace_id: 'cctv', job_type_id: 'JT-2', policy_id: 'POL-2', title: 'Persisted CCTV Job 9', status: 'OPEN', version: 1, assignee_id: null, customer_name: 'Dan CCTV', site_address: '9 Cam St' },
    ];

    const makeQuote = (id: string, ws: string, jobId: string | null, title: string, status: 'DRAFT' | 'SENT' | 'ACCEPTED' = 'DRAFT') => ({
      id,
      workspace_id: ws,
      job_id: jobId,
      customer_id: null,
      brand_id: ws,
      external_myob_ref: `MYOB-${id}`,
      title,
      subtotal: 500,
      gst: 50,
      total: 550,
      terms_version: status === 'SENT' ? 'v1.0' : null,
      terms_content_snapshot: status === 'SENT' ? 'Frozen Terms v1.0' : null,
      frozen_issuer_snapshot: 'Issuer',
      acceptance_status: status,
      issued_at: status === 'SENT' ? '2026-11-02T09:00:00+10:00' : null,
      expires_at: status === 'SENT' ? '2026-11-16T09:00:00+10:00' : null,
      accepted_at: null,
      accepted_by_name: null,
      refusal_reason: null,
      revocation_reason: null,
      line_items: [{ id: 'LI-1', description: title, quantity: 1, unit_price: 500, total: 500 }],
      follow_ups: [],
      events: [],
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || 'GET';

      if (url.includes('/workspaces/solarcell/compliance-jobs')) {
        return Response.json({ jobs: solarJobs, after: null });
      }
      if (url.includes('/workspaces/cctv/compliance-jobs')) {
        return Response.json({ jobs: cctvJobs, after: null });
      }
      if (url.includes('/workspaces/solarcell/quotations?job_id=JOB-D1-1')) {
        if (delayQuote1Once) {
          delayQuote1Once = false;
          await new Promise<void>(resolve => { releaseSlowQuote1 = resolve; });
        }
        return Response.json({ quotations: [makeQuote('Q-D1-1', 'solarcell', 'JOB-D1-1', 'Quote For Job 1')] });
      }
      if (url.includes('/workspaces/solarcell/quotations?job_id=JOB-D1-2')) {
        return Response.json({ quotations: [makeQuote('Q-D1-2', 'solarcell', 'JOB-D1-2', 'Quote For Job 2')] });
      }
      if (url.includes('/workspaces/cctv/quotations?job_id=JOB-CCTV-9')) {
        return Response.json({ quotations: [makeQuote('Q-CCTV-9', 'cctv', 'JOB-CCTV-9', 'Quote For CCTV 9')] });
      }
      if (url.endsWith('/workspaces/solarcell/quotations') && method === 'POST') {
        quoteFirstCreatePayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ quotation: { ...makeQuote('QF-CREATED', 'solarcell', null, 'New quote-first scope'), customer_id: 'C-1' } }, { status: 201 });
      }
      if (url.endsWith('/workspaces/solarcell/quotations/QF-1') && method === 'PATCH') {
        quoteFirstEditPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ quotation: { ...makeQuote('QF-1', 'solarcell', null, 'Updated quote-first scope'), customer_id: 'C-1', total: 220 } });
      }
      if (url.endsWith('/workspaces/solarcell/quotations')) {
        return Response.json({ quotations: [
          { ...makeQuote('QF-1', 'solarcell', quoteFirstConverted ? 'JOB-CONVERTED' : null, 'Quote First', quoteFirstStatus), customer_id: 'C-1' },
          { ...makeQuote('QF-2', 'solarcell', null, 'Second Quote First', quoteFirstSecondStatus), customer_id: 'C-2' },
        ] });
      }
      if (url.includes('/workspaces/solarcell/customers?brand=solarcell')) return Response.json({ customers: [{ id: 'C-1', name: 'Customer One' }, { id: 'C-2', name: 'Customer Two' }] });
      if (url.endsWith('/workspaces/solarcell/job-types')) return Response.json([{ id: 'JT-QF', name: 'Published Type', brand_id: 'solarcell', current_policy_version_id: 'POL-QF', policy_status: 'PUBLISHED', status: 'ACTIVE' }]);
      if (url.endsWith('/QF-1/send') && method === 'POST') { quoteFirstSendPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>); quoteFirstStatus = 'SENT'; return Response.json({ quotation: { ...makeQuote('QF-1', 'solarcell', null, 'Quote First', 'SENT'), customer_id: 'C-1' }, acceptance_token: 'quote_first_token' }); }
      if (url.endsWith('/QF-2/send') && method === 'POST') { quoteFirstSendPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>); quoteFirstSecondStatus = 'SENT'; return Response.json({ quotation: { ...makeQuote('QF-2', 'solarcell', null, 'Second Quote First', 'SENT'), customer_id: 'C-2' }, acceptance_token: 'quote_second_token' }); }
      if (url.endsWith('/QF-1/accept') && method === 'POST') { quoteFirstStatus = 'ACCEPTED'; return Response.json({ quotation: { ...makeQuote('QF-1', 'solarcell', null, 'Quote First', 'ACCEPTED'), customer_id: 'C-1', accepted_at: '2026-11-02T09:00:00Z' } }); }
      if (url.endsWith('/QF-1/create-job') && method === 'POST') {
        quoteFirstCreateJobRequests.push(url);
        quoteFirstConverted = true;
        return Response.json({ job_id: 'JOB-CONVERTED', quote_id: 'QF-1', already_converted: true });
      }
      if ((url.endsWith('/send') || url.endsWith('/resend')) && method === 'POST') {
        sendAttempt += 1;
        actionRequests.push(url);
        sendPayloads.push(JSON.parse(String(init?.body)));
        if (sendAttempt === 1) {
          return Response.json({detail:'Invalid recipient'}, {status:422});
        }
        if (sendAttempt === 2) {
          return Response.json({
            quotation: {
              ...makeQuote('Q-D1-2', 'solarcell', 'JOB-D1-2', 'Quote For Job 2', 'SENT'),
              events: [{ id: 'E1', quote_id: 'Q-D1-2', event_type: 'EMAIL_DISPATCH_FAILED', actor_name: 'Staff', details: { status: 'FAILED', recipient_email: 'bob@example.invalid', error: '550 Rejected' }, created_at: '2026-11-02T09:00:00+10:00' }],
            },
            acceptance_token: 'qtok_failed_first_1234',
            email_dispatch: { deliveryId: 'del_fail_1', status: 'FAILED', transport: 'smtp', error: '550 Rejected' },
          });
        }
        return Response.json({
          quotation: {
            ...makeQuote('Q-D1-2', 'solarcell', 'JOB-D1-2', 'Quote For Job 2', 'SENT'),
            follow_ups: [{ id: 'qfu-uncertain', quote_id: 'Q-D1-2', stage: 'STAGE_1_COURTESY', scheduled_date: '2026-11-05', status: 'SCHEDULED',
              sent_at: null, channel: 'EMAIL_SIMULATED', email_delivery_id: 'UNCERTAIN:follow-up-attempt' }],
            events: [{ id: 'E2', quote_id: 'Q-D1-2', event_type: 'EMAIL_DISPATCHED', actor_name: 'Staff', details: { status: 'SENT', recipient_email: 'bob@example.invalid' }, created_at: '2026-11-02T09:01:00+10:00' }],
          },
          acceptance_token: 'qtok_recovered_portal_5678',
          email_dispatch: { deliveryId: 'del_ok_2', status: 'SENT', transport: 'smtp' },
        });
      }
      return Response.json({ quotations: [] });
    }) as typeof fetch;

    let setWorkspace!: (ws: 'solarcell' | 'cctv' | 'smart_home') => void;
    function Harness() {
      const [workspaceId, selectWorkspace] = React.useState<'solarcell' | 'cctv' | 'smart_home'>('solarcell');
      setWorkspace = selectWorkspace;
      const session: Session = {
        profile: {
          user: { id: 'u1', email: 'staff@example.invalid', display_name: 'Staff' },
          memberships: [
            { workspace_id: 'solarcell', name: 'Solarcell', role: 'office_staff' },
            { workspace_id: 'cctv', name: 'Gold Coast CCTV', role: 'office_staff' },
          ],
        },
        workspaceId,
        selectWorkspace,
        token: async () => 'staff_token',
        login: async () => {},
        logout: async () => {},
        invalidate: () => {},
        loading: false,
        error: '',
      };
      return React.createElement(
        SessionContext.Provider,
        { value: session },
        React.createElement(CabmsProvider, null, React.createElement(QuotesAcceptanceView))
      );
    }

    const root = createRoot(container);
    delayQuote1Once = true;
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await settle();

    // Persisted compliance jobs replaced demo CabmsContext.jobs
    const jobSelect = container.querySelector<HTMLSelectElement>('#quote-work-order')!;
    const optionValues = Array.from(jobSelect.options).map(o => o.value);
    assert.deepEqual(optionValues, ['JOB-D1-1', 'JOB-D1-2']);
    assert.equal(optionValues.includes('JOB-2026-101'), false, 'Demo CabmsContext.jobs must not appear in authenticated mode');

    assert.ok(container.querySelector('[data-testid="quote-first-panel"]'), 'quote-first tools are visible alongside persisted job quotes');
    assert.ok(container.querySelector('[data-testid="quote-first-discovery"]')?.textContent?.includes('QF-1'), 'unlinked quotation is discovered from the collection API');
    await act(async () => {
      setDomInputValue(container.querySelector<HTMLSelectElement>('[aria-label="Quote-first customer"]')!, 'C-1', dom.window);
      setDomInputValue(container.querySelector<HTMLSelectElement>('[aria-label="Quote-first job type"]')!, 'JT-QF', dom.window);
      setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first job title"]')!, 'Solar quote job', dom.window);
      setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first site address"]')!, '1 Test Street', dom.window);
    });
    await act(async () => {
      container.querySelector<HTMLFormElement>('[data-testid="quote-first-panel"] form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    assert.equal(quoteFirstCreatePayloads[0]?.job_id, undefined, 'quote-first create omits a compliance job id');
    assert.equal(quoteFirstCreatePayloads[0]?.customer_id, 'C-1');
    assert.equal(quoteFirstCreatePayloads[0]?.job_type_id, 'JT-QF');
    assert.equal(quoteFirstCreatePayloads[0]?.site_address, '1 Test Street');
    await act(async () => { const select=container.querySelector<HTMLSelectElement>('[data-testid="quote-first-discovery"]')!; setDomInputValue(select, 'QF-1', dom.window); });
    assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Quote-first job title"]')!.required, false, 'editing a reopened draft does not require the original job title again');
    assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Quote-first site address"]')!.required, false, 'editing a reopened draft does not require the original site address again');
    await act(async () => {
      setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first scope"]')!, 'Updated quote-first scope', dom.window);
      setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first total"]')!, '220.00', dom.window);
    });
    await act(async () => { container.querySelector<HTMLFormElement>('[data-testid="quote-first-panel"] form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    assert.equal(quoteFirstEditPayloads[0]?.title, 'Updated quote-first scope');
    assert.equal((quoteFirstEditPayloads[0]?.line_items as Array<{unit_price:number}>)[0]?.unit_price, 200, 'editing derives the exact GST-exclusive line amount');
    await act(async () => { setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first customer email"]')!, 'customer@example.invalid', dom.window); });
    await act(async () => { Array.from(container.querySelectorAll('button')).find(b=>b.textContent?.includes('Send quote to customer'))!.click(); });
    await settle();
    assert.equal(quoteFirstSendPayloads[0]?.recipient_email, 'customer@example.invalid');
    assert.ok(quoteFirstSendPayloads[0]?.operation_id, 'sending uses a stable operation identifier');
    const firstPortalLink = container.querySelector<HTMLAnchorElement>('[data-testid="quote-first-portal-link"]')!;
    assert.match(firstPortalLink.href, /quote_first_token/);
    assert.equal(firstPortalLink.dataset.quoteId, 'QF-1');

    await act(async () => { setDomInputValue(container.querySelector<HTMLSelectElement>('[data-testid="quote-first-discovery"]')!, 'QF-2', dom.window); });
    assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Quote-first customer email"]')?.value, '', 'changing quotes clears the previous recipient');
    assert.equal(container.querySelector('[data-testid="quote-first-portal-link"]'), null, 'a quote must not display another quote’s acceptance link');
    await act(async () => { setDomInputValue(container.querySelector<HTMLInputElement>('[aria-label="Quote-first customer email"]')!, 'customer-two@example.invalid', dom.window); });
    await act(async () => { Array.from(container.querySelectorAll('button')).find(b=>b.textContent?.includes('Send quote to customer'))!.click(); });
    await settle();
    assert.equal(quoteFirstSendPayloads[1]?.recipient_email, 'customer-two@example.invalid', 'the second customer’s quotation is sent only to the second customer');
    const secondPortalLink = container.querySelector<HTMLAnchorElement>('[data-testid="quote-first-portal-link"]')!;
    assert.match(secondPortalLink.href, /quote_second_token/);
    assert.equal(secondPortalLink.dataset.quoteId, 'QF-2');

    await act(async () => { setDomInputValue(container.querySelector<HTMLSelectElement>('[data-testid="quote-first-discovery"]')!, 'QF-1', dom.window); });
    const restoredFirstPortalLink = container.querySelector<HTMLAnchorElement>('[data-testid="quote-first-portal-link"]')!;
    assert.match(restoredFirstPortalLink.href, /quote_first_token/);
    assert.equal(restoredFirstPortalLink.dataset.quoteId, 'QF-1', 'returning to a quote shows only its own saved acceptance link');
    const acceptQuoteFirst = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Record customer acceptance'))!;
    assert.ok(acceptQuoteFirst, 'sent unlinked quote exposes customer acceptance control');
    await act(async () => { acceptQuoteFirst.click(); });
    await settle();
    const convertQuoteFirst = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Convert accepted quote to job'))!;
    assert.ok(convertQuoteFirst, 'accepted quote-first record exposes conversion control');
    await act(async () => { convertQuoteFirst.click(); convertQuoteFirst.click(); });
    await settle();
    assert.equal(quoteFirstCreateJobRequests.length, 1, 'rapid repeat clicks submit one create-job request');
    assert.match(container.querySelector('[data-testid="quote-first-message"]')?.textContent || '', /already converted to job JOB-CONVERTED; no duplicate job was created/i);

    // While JOB-D1-1 quote fetch is still pending, switch to JOB-D1-2 (fast response)
    await act(async () => {
      setDomInputValue(jobSelect, 'JOB-D1-2', dom.window);
    });
    await settle();
    assert.match(container.textContent || '', /Quote For Job 2/);

    // Now resolve the slow stale JOB-D1-1 response (even ignoring AbortSignal!) -> MUST be discarded!
    await act(async () => {
      releaseSlowQuote1?.();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.match(container.textContent || '', /Quote For Job 2/);
    assert.equal(container.textContent?.includes('Quote For Job 1'), false, 'Stale out-of-order fetch response must be discarded');

    // Failed /send surfaces recovery panel, and retry succeeds + surfaces ?quote_token= URL
    const emailInput = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    await act(async () => {
      setDomInputValue(emailInput, 'bob@example.invalid', dom.window);
    });
    const sendBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Send & Freeze Terms Snapshot'))!;
    await act(async () => {
      sendBtn.click();
    });
    await settle();

    assert.equal(sendPayloads.length,1);
    await act(async () => { setDomInputValue(emailInput, 'corrected@example.invalid', dom.window); });
    await act(async () => { sendBtn.click(); });
    await settle();
    assert.equal(sendPayloads.length,2);
    assert.notEqual(sendPayloads[0].operation_id,sendPayloads[1].operation_id);
    assert.equal(sendPayloads[1].recipient_email,'corrected@example.invalid');

    assert.ok(container.querySelector('[data-testid="d1-send-recovery-panel"]'), 'Failed send must expose recovery panel');
    const retryBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Retry / Resend Quote Email'))!;
    await act(async () => {
      retryBtn.click();
    });
    await settle();

    assert.ok(actionRequests.at(-1)?.endsWith('/resend'), 'recovery must use the resend route for an already-sent quotation');
    const portalBox = container.querySelector('[data-testid="office-portal-link-box"]');
    assert.ok(portalBox, 'Successful send must surface ?quote_token= portal link box');
    assert.ok(portalBox.textContent?.includes('?quote_token=qtok_recovered_portal_5678'));
    assert.match(container.querySelector('[data-testid="quote-followup-badge"]')?.textContent ?? '', /Stage 1 courtesy: DELIVERY STATUS PENDING \(2026-11-05\)/,
      'a persisted delivery claim must not be presented as an ordinary scheduled follow-up');
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: undefined });
    const copyPortal = Array.from(portalBox.querySelectorAll('button')).find(button => button.textContent?.includes('Copy Customer Link'));
    assert.ok(copyPortal);
    await act(async () => { copyPortal.click(); await settle(); });
    assert.match(portalBox.textContent ?? '', /Clipboard access is unavailable. Select and copy the customer portal URL/);
    assert.doesNotMatch(portalBox.textContent ?? '', /Customer portal URL copied to clipboard/);

    // Switching workspaceId immediately clears d1Quote and loads cctv compliance jobs
    await act(async () => {
      setWorkspace('cctv');
    });
    await settle();
    const cctvOptions = Array.from(container.querySelector<HTMLSelectElement>('#quote-work-order')!.options).map(o => o.value);
    assert.deepEqual(cctvOptions, ['JOB-CCTV-9']);
    assert.match(container.textContent || '', /Quote For CCTV 9/);
    assert.equal(container.textContent?.includes('Quote For Job 2'), false);

    assert.equal(container.querySelector<HTMLInputElement>('input[type="email"]')?.value, '', 'New job must not inherit the previous recipient');

    await act(async () => root.unmount());
  });
});

test('quotation dispatcher exceptions are uncertain regardless of error text', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-exception', 'Terms');
  const { callWorkspace } = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => { throw new Error('connection closed'); },
  });
  const created = await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-SEND-THROW', title: 'Exception quote', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, token)).json() as { quotation: { id: string } };
  const result = await callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token);
  assert.equal(result.status, 200);
  assert.equal(((await result.json()) as { email_dispatch: { status: string } }).email_dispatch.status, 'UNCERTAIN');
});

test('quotation resend cannot overlap an in-flight send', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-overlap', 'Terms');
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const { callWorkspace } = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => {
      calls++;
      if (calls === 1) {
        entered();
        await gate;
      }
      return { deliveryId: `synthetic-${calls}`, status: 'SENT', transport: 'test' };
    },
  });
  const created = await (await callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Race quote', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, token)).json() as { quotation: { id: string } };
  const first = callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token);
  let firstOutcome: PromiseSettledResult<Response> | undefined;
  const firstObserved = first.then(
    value => { firstOutcome = { status: 'fulfilled', value }; },
    reason => { firstOutcome = { status: 'rejected', reason }; },
  );
  let secondPromise: Promise<Response> | undefined;
  let second: Response | undefined;
  let settled: PromiseSettledResult<Response>[] | undefined;
  let startGuard: ReturnType<typeof setTimeout> | undefined;
  let responseGuard: ReturnType<typeof setTimeout> | undefined;
  let cleanupGuard: ReturnType<typeof setTimeout> | undefined;
  try {
    const entry = await Promise.race([
      started.then(() => 'entered' as const),
      firstObserved.then(() => 'settled' as const),
      new Promise<never>((_, reject) => {
        startGuard = setTimeout(() => reject(new Error('First quotation dispatch neither entered nor settled')), 5000);
      }),
    ]);
    if (entry === 'settled') {
      if (firstOutcome?.status === 'rejected') throw firstOutcome.reason;
      throw new Error('First quotation dispatch settled before entering the held dispatcher');
    }
    if (startGuard) clearTimeout(startGuard);
    secondPromise = callWorkspace('solarcell', `${created.quotation.id}/resend`, 'POST', { recipient_email: 'x@example.invalid' }, token);
    second = await Promise.race([
      secondPromise,
      new Promise<never>((_, reject) => {
        responseGuard = setTimeout(() => reject(new Error('Competing resend did not settle while the first dispatch was held')), 5000);
      }),
    ]);
    assert.equal(second.status, 409);
    assert.equal(calls, 1, 'the competing resend must not start a second dispatch while the first is held');
  } finally {
    release();
    if (startGuard) clearTimeout(startGuard);
    if (responseGuard) clearTimeout(responseGuard);
    const requests = secondPromise ? [first, secondPromise] : [first];
    settled = await Promise.race([
      Promise.allSettled(requests),
      new Promise<never>((_, reject) => {
        cleanupGuard = setTimeout(() => reject(new Error('Quotation dispatch requests did not settle after releasing the first dispatch')), 5000);
      }),
    ]);
    if (cleanupGuard) clearTimeout(cleanupGuard);
  }
  assert.ok(settled);
  const firstResult = settled[0];
  assert.equal(firstResult.status, 'fulfilled');
  const firstResponse = firstResult.status === 'fulfilled' ? firstResult.value : undefined;
  assert.equal(firstResponse?.status, 200);
  assert.equal(calls, 1);
});

test('interrupted quotation claim reconciles only a conclusive workspace delivery', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const tech = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-reconcile', 'Terms');
  let originalRequest = '';
  let calls = 0;
  const opts: QuotationsHandlerOptions = { now: () => new Date('2026-11-02T00:00:00Z'), emailDispatcher: async req => {
    calls++; originalRequest = req.requestId; throw new Error('worker interrupted');
  } };
  const first = makeHarness(db, createAuthenticationService(fixture.transport), opts);
  const created = await (await first.callWorkspace('solarcell', '', 'POST', { job_id: 'JOB-RACE-2', title: 'Recovery', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }] }, token)).json() as { quotation: { id: string } };
  const path = created.quotation.id;
  const send = await first.callWorkspace('solarcell', `${path}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token);
  const initial = await send.json() as { acceptance_token: string; email_dispatch: { status: string } };
  assert.equal(initial.email_dispatch.status, 'UNCERTAIN');
  const restarted = makeHarness(db, createAuthenticationService(fixture.transport), opts);
  assert.equal((await restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, tech)).status, 403);
  assert.equal((await restarted.callWorkspace('cctv', `${path}/reconcile-dispatch`, 'POST', {}, token)).status, 403);
  assert.equal((await restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, token)).status, 409);
  assert.equal((await restarted.callWorkspace('solarcell', `${path}/resend`, 'POST', { recipient_email: 'x@example.invalid' }, token)).status, 409);
  assert.equal(calls, 1);
  await db.prepare(`INSERT INTO email_deliveries(id,workspace_id,category,recipient_email,sender_name,sender_email,subject,body_text,transport_mode,status,last_attempt_at,request_id,created_at,updated_at) VALUES('reconcile-delivery','solarcell','QUOTE','x@example.invalid','Test','test@example.invalid','Subject','Body','SANDBOX_SYNTHETIC','FAILED','2026',?,'2026','2026')`).bind(originalRequest).run();
  assert.equal((await restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, token)).status, 409);
  await db.prepare("UPDATE email_deliveries SET status='SENT' WHERE id='reconcile-delivery'").run();
  const competing = await Promise.all([
    restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, token),
    restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, token),
  ]);
  assert.deepEqual(competing.map(response=>response.status).sort(),[200,409]);
  const resolved=competing.find(response=>response.status===200)!;
  const resolvedBody=await resolved.json() as {is_synthetic:boolean;operation_id:string};assert.equal(resolvedBody.is_synthetic,true);assert.equal(typeof resolvedBody.operation_id,'string','conclusive delivery reconciliation returns the exact local resend key to release');
  const audit=await db.prepare("SELECT details_json FROM quotation_events WHERE quote_id=? AND event_type='EMAIL_DISPATCHED' ORDER BY rowid DESC LIMIT 1").bind(path).first<{details_json:string}>();
  assert.equal((JSON.parse(audit!.details_json) as {is_synthetic:boolean}).is_synthetic,true);
  assert.equal((await restarted.callWorkspace('solarcell', `${path}/reconcile-dispatch`, 'POST', {}, token)).status, 409);
  assert.equal((await restarted.callPublic(initial.acceptance_token)).status, 200);
});

test('follow-up completion is recorded if quotation is accepted during dispatch', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-follow-race', 'Terms');
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  let now = new Date('2026-11-02T00:00:00Z');
  const h = makeHarness(db, createAuthenticationService(fixture.transport), { now: () => now, emailDispatcher: async req => {
    if (req.category !== 'QUOTE_SENT') { entered(); await gate; }
    return { deliveryId: 'synthetic-delivery', status: 'SENT', transport: 'test' };
  } });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', { job_id: 'JOB-FU-ATOMIC', title: 'Follow race', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }] }, token)).json() as { quotation: { id: string } };
  const sent = await (await h.callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token)).json() as { acceptance_token: string };
  now = new Date('2026-11-05T00:00:00Z');
  const dispatch = h.callWorkspace('solarcell', `${created.quotation.id}/follow-ups/dispatch`, 'POST', { stage: 'STAGE_1_COURTESY', recipient_email: 'x@example.invalid' }, token);
  await started;
  assert.equal((await h.callPublic(sent.acceptance_token, 'accept', 'POST', { confirmed: true })).status, 200);
  release();
  const result = await (await dispatch).json() as { quotation: { follow_ups: Array<{stage:string;status:string}>; events: Array<{event_type:string}> } };
  assert.equal(result.quotation.follow_ups.find(x => x.stage === 'STAGE_1_COURTESY')?.status, 'CANCELLED');
  assert.ok(result.quotation.events.some(x => x.event_type === 'FOLLOW_UP_SENT'));
});

test('quotation deliveries cannot be retried through generic communications', async t => {
  const db = await setupQuotationDb(t);
  await db.prepare(`INSERT INTO email_deliveries(id,workspace_id,category,recipient_email,sender_name,sender_email,subject,body_text,transport_mode,status,last_attempt_at,request_id,created_at,updated_at) VALUES('quote-retry','solarcell','QUOTE','x@example.invalid','Test','test@example.invalid','Subject','Body','SANDBOX_SYNTHETIC','FAILED','2026','req','2026','2026')`).run();
  const result = await retryEmailDelivery(db, undefined, 'solarcell', 'quote-retry', G01_TEST_AUTH.officeStaff.userId, 'retry');
  assert.equal(result.ok, false);
  assert.equal((await db.prepare("SELECT status FROM email_deliveries WHERE id='quote-retry'").first<{status:string}>())?.status, 'FAILED');
});

test('follow-up reconciliation preserves cancellation after confirmed delivery', async t => {
  const db = await setupQuotationDb(t); const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-follow-reconcile', 'Terms');
  let followRequest = '';
  let now = new Date('2026-11-02T00:00:00Z');
  const h = makeHarness(db, createAuthenticationService(fixture.transport), { now: () => now, emailDispatcher: async req => {
    if (req.category === 'QUOTE_SENT') return { deliveryId: 'sent', status: 'SENT', transport: 'test' };
    followRequest = req.requestId; throw new Error('interrupted');
  } });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', { job_id: 'JOB-FU-ATOMIC', title: 'Follow recovery', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }] }, token)).json() as { quotation: { id: string } };
  const id = created.quotation.id;
  const sent = await (await h.callWorkspace('solarcell', `${id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token)).json() as { acceptance_token: string };
  now = new Date('2026-11-05T00:00:00Z');
  const outcome = await (await h.callWorkspace('solarcell', `${id}/follow-ups/dispatch`, 'POST', { stage: 'STAGE_1_COURTESY', recipient_email: 'x@example.invalid' }, token)).json() as { email_dispatch: {status:string} };
  assert.equal(outcome.email_dispatch.status, 'UNCERTAIN');
  assert.equal((await h.callWorkspace('solarcell', `${id}/follow-ups/reconcile`, 'POST', {stage:'STAGE_1_COURTESY'}, token)).status, 409);
  assert.equal((await h.callPublic(sent.acceptance_token, 'accept', 'POST', { confirmed:true })).status, 200);
  await db.prepare(`INSERT INTO email_deliveries(id,workspace_id,category,recipient_email,sender_name,sender_email,subject,body_text,transport_mode,status,last_attempt_at,request_id,created_at,updated_at) VALUES('follow-recovery','solarcell','QUOTE','x@example.invalid','Test','test@example.invalid','Subject','Body','SANDBOX_SYNTHETIC','SENT','2026',?,'2026','2026')`).bind(followRequest).run();
  assert.equal((await h.callWorkspace('solarcell', `${id}/follow-ups/reconcile`, 'POST', {stage:'STAGE_1_COURTESY'}, token)).status, 200);
  assert.equal((await db.prepare("SELECT status FROM quotation_follow_ups WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(id).first<{status:string}>())?.status, 'CANCELLED');
  assert.equal((await h.callWorkspace('solarcell', `${id}/follow-ups/reconcile`, 'POST', {stage:'STAGE_1_COURTESY'}, token)).status, 409);
});

test('sequential resend with the same operation id dispatches only once', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-idempotency', 'Terms');
  let calls = 0;
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => { calls++; return { deliveryId: `synthetic-${calls}`, status: 'SENT', transport: 'test' }; },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Idempotency', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, token)).json() as { quotation: { id: string } };
  const id = created.quotation.id;
  assert.equal((await h.callWorkspace('solarcell', `${id}/send`, 'POST', { recipient_email: 'x@example.invalid', operation_id: 'initial-operation' }, token)).status, 200);
  const payload = { recipient_email: 'x@example.invalid', operation_id: 'resend-operation' };
  assert.equal((await h.callWorkspace('solarcell', `${id}/resend`, 'POST', payload, token)).status, 200);
  assert.equal((await h.callWorkspace('solarcell', `${id}/resend`, 'POST', payload, token)).status, 200);
  assert.equal((await h.callWorkspace('solarcell', `${id}/resend`, 'POST', { ...payload, recipient_email: 'other@example.invalid' }, token)).status, 409);
  assert.equal((await h.callWorkspace('solarcell', `${id}/resend`, 'POST', { ...payload, operation_id: 'new-resend-operation' }, token)).status, 200);
  assert.equal(calls, 3, 'only a new operation may dispatch again');
});

test('quotation dispatch errors never expose an acceptance token in audit or response', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-error-redaction', 'Terms');
  let leaked = '';
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async req => { leaked = req.textBody.match(/qtok_[a-z0-9]+/)![0]; throw new Error(`relay failed with ${leaked}`); },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Redaction', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, token)).json() as { quotation: { id: string } };
  const response = await (await h.callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token)).json() as { email_dispatch: unknown };
  const events = await db.prepare('SELECT details_json FROM quotation_events WHERE quote_id=?').bind(created.quotation.id).all<{details_json:string}>();
  assert.ok(leaked);
  assert.equal(JSON.stringify(response.email_dispatch).includes(leaked), false);
  assert.equal(JSON.stringify(events.results).includes(leaked), false);
});

test('demotion immediately before quotation send claim prevents dispatch', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-demotion-boundary', 'Terms');
  let dispatches = 0;
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => { dispatches++; return { deliveryId: 'synthetic', status: 'SENT', transport: 'test' }; },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Demotion', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, token)).json() as { quotation: { id: string } };
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    if (statements.some(statement => statement.query.includes("SET acceptance_status = 'SENT'"))) {
  await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'technician'});
    }
    return batch(statements);
  };
  const result = await h.callWorkspace('solarcell', `${created.quotation.id}/send`, 'POST', { recipient_email: 'x@example.invalid' }, token);
  assert.notEqual(result.status, 200);
  assert.equal(dispatches, 0);
  assert.equal((await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(created.quotation.id).first<{acceptance_status:string}>())?.acceptance_status, 'DRAFT');
});

test('administrator cannot resolve an uncertain operation on assertion alone', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const admin = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-manual-reconcile', 'Terms');
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => { throw new Error('lost response'); },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Reconcile', line_items: [{ description: 'Item', quantity: 1, unit_price: 10 }],
  }, staff)).json() as { quotation: { id: string } };
  const id = created.quotation.id;
  await h.callWorkspace('solarcell', `${id}/send`, 'POST', { recipient_email: 'x@example.invalid', operation_id: 'manual-op' }, staff);
  const evidence = { operation_id: 'manual-op', outcome: 'FAILED', evidence_reference: 'provider-case-123' };
  assert.equal((await h.callWorkspace('solarcell', `${id}/reconcile-dispatch`, 'POST', evidence, staff)).status, 403);
  assert.equal((await h.callWorkspace('solarcell', `${id}/reconcile-dispatch`, 'POST', evidence, admin)).status, 409);
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='manual-op'").first<{phase:string}>())?.phase, 'UNCERTAIN');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_dispatch_reconciliations WHERE operation_id='manual-op' AND outcome='FAILED'").first<{n:number}>())?.n, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM email_deliveries WHERE request_id=(SELECT request_id FROM quotation_dispatch_operations WHERE operation_id='manual-op')").first<{n:number}>())?.n, 0);
});

test('administrator cannot resolve historical uncertainty on assertion alone', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const admin = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-historical-reconcile', 'Terms');
  const h = makeHarness(db, createAuthenticationService(fixture.transport), { now: () => new Date('2026-11-02T00:00:00Z') });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {job_id:'JOB-RACE-1',title:'Historical',line_items:[{description:'Item',quantity:1,unit_price:10}]}, admin)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  await db.prepare("INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_name,request_id,details_json,created_at) VALUES('legacy-event','solarcell',?,'EMAIL_DISPATCH_UNCERTAIN','Fixture','legacy-request','{}','2026')").bind(id).run();
  const body={historical_reference:'legacy-request',outcome:'FAILED',evidence_reference:'provider-case-legacy'};
  assert.equal((await h.callWorkspace('solarcell', `${id}/reconcile-dispatch`, 'POST', body, admin)).status, 409);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_dispatch_reconciliations WHERE quote_id=? AND historical_reference='legacy-request'").bind(id).first<{n:number}>())?.n,0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM email_deliveries WHERE request_id='legacy-request'").first<{n:number}>())?.n,0);
});

for (const terminal of ['refuse', 'revoke', 'expire'] as const) {
  test(`follow-up completion preserves ${terminal} during dispatch`, async t => {
    const db = await setupQuotationDb(t);
    const fixture = await createFirebaseFixture();
    const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
    await seedPublishedQuoteTerms(db, 'solarcell', `v-race-${terminal}`, 'Terms');
    let time = new Date('2026-11-02T00:00:00Z');
    let release!: () => void; let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = makeHarness(db, createAuthenticationService(fixture.transport), { now: () => time, emailDispatcher: async req => {
      if (req.category !== 'QUOTE_SENT') { entered(); await gate; }
      return {deliveryId:'synthetic',status:'SENT',transport:'test'};
    } });
    const created = await (await h.callWorkspace('solarcell', '', 'POST', {job_id:'JOB-RACE-1',title:'Terminal race',line_items:[{description:'Item',quantity:1,unit_price:10}]}, staff)).json() as {quotation:{id:string}};
    const id=created.quotation.id;
    const sent=await (await h.callWorkspace('solarcell', `${id}/send`, 'POST', {recipient_email:'x@example.invalid'}, staff)).json() as {acceptance_token:string};
    time=new Date('2026-11-05T00:00:00Z');
    const dispatch=h.callWorkspace('solarcell', `${id}/follow-ups/dispatch`, 'POST', {stage:'STAGE_1_COURTESY',recipient_email:'x@example.invalid'}, staff);
    await started;
    if (terminal === 'refuse') assert.equal((await h.callPublic(sent.acceptance_token,'refuse','POST',{reason:'Declined'})).status,200);
    if (terminal === 'revoke') assert.equal((await h.callWorkspace('solarcell',`${id}/revoke`,'POST',{reason:'Withdrawn'},staff)).status,200);
    if (terminal === 'expire') { time=new Date('2026-12-02T00:00:00Z'); assert.equal((await h.callWorkspace('solarcell',id,'GET',undefined,staff)).status,200); }
    release();
    const response=await (await dispatch).json() as {quotation:{acceptance_status:string;follow_ups:Array<{stage:string;status:string}>;events:Array<{event_type:string}>}};
    assert.equal(response.quotation.acceptance_status, terminal === 'refuse' ? 'REFUSED' : terminal === 'revoke' ? 'REVOKED' : 'EXPIRED');
    assert.equal(response.quotation.follow_ups.find(x=>x.stage==='STAGE_1_COURTESY')?.status,'CANCELLED');
    assert.ok(response.quotation.events.some(x=>x.event_type==='FOLLOW_UP_SENT'));
  });
}

test('operator attestation cannot release a dispatch still in flight', async t => {
  const db = await setupQuotationDb(t); const fixture = await createFirebaseFixture();
  const staff = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const admin = await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-inflight-reconcile', 'Terms');
  let entered!: () => void; let release!: () => void; let calls=0;
  const started=new Promise<void>(r=>{entered=r}); const gate=new Promise<void>(r=>{release=r});
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z'),emailDispatcher:async()=>{calls++;entered();await gate;return {deliveryId:'synthetic',status:'SENT',transport:'test'}}});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'In flight',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  const sending=h.callWorkspace('solarcell',`${id}/send`,'POST',{recipient_email:'x@example.invalid',operation_id:'inflight-op'},staff);
  await started;
  const attempted=await h.callWorkspace('solarcell',`${id}/reconcile-dispatch`,'POST',{operation_id:'inflight-op',outcome:'FAILED',evidence_reference:'case-1'},admin);
  assert.equal(attempted.status,409);
  assert.equal((await h.callWorkspace('solarcell',`${id}/reconcile-dispatch`,'POST',{operation_id:'inflight-op',outcome:'UNRESOLVED',evidence_reference:'case-1'},admin)).status,202);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_dispatch_reconciliations WHERE operation_id='inflight-op' AND outcome='UNRESOLVED'").first<{n:number}>())?.n,1);
  assert.equal((await h.callWorkspace('solarcell',`${id}/resend`,'POST',{recipient_email:'x@example.invalid',operation_id:'new-op'},staff)).status,409);
  release(); await sending;
  assert.equal(calls,1);
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='inflight-op'").first<{phase:string}>())?.phase,'SENT');
});

test('administrator demotion at reconciliation write prevents an attestation', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-admin-demotion','Terms');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z'),emailDispatcher:async()=>{throw new Error('uncertain')}});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Demotion',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  await h.callWorkspace('solarcell',`${id}/send`,'POST',{recipient_email:'x@example.invalid',operation_id:'demotion-op'},staff);
  const batch=db.batch.bind(db);
  db.batch=async statements=>{
    if(statements.some(s=>s.query.includes('INSERT INTO quotation_dispatch_reconciliations'))) {
      await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.ownerAdmin.userId,workspaceId:'solarcell',nextRole:'office_staff'});
    }
    return batch(statements);
  };
  const result=await h.callWorkspace('solarcell',`${id}/reconcile-dispatch`,'POST',{operation_id:'demotion-op',outcome:'FAILED',evidence_reference:'case-1'},admin);
  assert.notEqual(result.status,200);
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='demotion-op'").first<{phase:string}>())?.phase,'UNCERTAIN');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_dispatch_reconciliations WHERE operation_id='demotion-op'").first<{n:number}>())?.n,0);
});

test('dispatch and reconciliation records cannot be replaced', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-immutable-dispatch','Terms');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z')});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Immutable',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:'immutable-op'},staff);
  const original=await db.prepare("SELECT * FROM quotation_dispatch_operations WHERE operation_id='immutable-op'").first<Record<string,unknown>>();
  assert.ok(original);
  await assert.rejects(db.prepare(`INSERT OR REPLACE INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,request_id,phase,created_at,updated_at)
    VALUES('solarcell',?,'immutable-op','SEND',?,?,'replacement','CLAIMED','2026','2026')`).bind(id,'a'.repeat(64),G01_TEST_AUTH.officeStaff.userId).run());
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='immutable-op'").first<{phase:string}>())?.phase,'SENT');
  await db.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,historical_reference,actor_user_id,outcome,evidence_reference,request_id,created_at)
    VALUES('immutable-audit','solarcell',?,'legacy',?,'UNRESOLVED','case','audit','2026')`).bind(id,G01_TEST_AUTH.officeStaff.userId).run();
  await assert.rejects(db.prepare(`INSERT OR REPLACE INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,historical_reference,actor_user_id,outcome,evidence_reference,request_id,created_at)
    VALUES('immutable-audit','solarcell',?,'legacy',?,'FAILED','case','audit','2026')`).bind(id,G01_TEST_AUTH.officeStaff.userId).run());
});

test('administrator can recover a manual acceptance link without storing a raw token', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-link-recovery','Terms');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z')});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Link',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  const first=await (await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:'manual-send'},staff)).json() as {acceptance_token:string};
  assert.equal((await h.callWorkspace('solarcell',`${id}/recover-link`,'POST',{},staff)).status,403);
  const result=await h.callWorkspace('solarcell',`${id}/recover-link`,'POST',{},admin);
  assert.equal(result.status,200);
  const recovered=await result.json() as {acceptance_token:string};
  assert.notEqual(recovered.acceptance_token,first.acceptance_token);
  assert.equal((await h.callPublic(first.acceptance_token)).status,200);
  assert.equal((await h.callPublic(recovered.acceptance_token)).status,200);
  const rows=await db.prepare('SELECT * FROM quotation_events WHERE quote_id=?').bind(id).all();
  assert.equal(JSON.stringify(rows.results).includes(recovered.acceptance_token),false);
});

test('administrator can audit an unresolved follow-up without releasing its claim', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-unresolved-followup','Terms');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z')});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Follow-up',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:'send-followup'},staff);
  await db.prepare("UPDATE quotation_follow_ups SET email_delivery_id='CLAIM:missing-delivery' WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(id).run();
  const body={stage:'STAGE_1_COURTESY',outcome:'UNRESOLVED',evidence_reference:'provider-case-1'};
  assert.equal((await h.callWorkspace('solarcell',`${id}/follow-ups/reconcile`,'POST',body,staff)).status,403);
  assert.equal((await h.callWorkspace('solarcell',`${id}/follow-ups/reconcile`,'POST',body,admin)).status,202);
  assert.equal((await db.prepare("SELECT email_delivery_id FROM quotation_follow_ups WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(id).first<{email_delivery_id:string}>())?.email_delivery_id,'CLAIM:missing-delivery');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_dispatch_reconciliations WHERE quote_id=? AND outcome='UNRESOLVED'").bind(id).first<{n:number}>())?.n,1);
});

test('only an administrator can inspect unresolved dispatches and their investigation history', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-recovery-visibility','Terms');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z'),emailDispatcher:async()=>{throw new Error('unknown')}});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Recovery visibility',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  await h.callWorkspace('solarcell',`${id}/send`,'POST',{recipient_email:'x@example.invalid',operation_id:'visibility-op'},staff);
  await h.callWorkspace('solarcell',`${id}/reconcile-dispatch`,'POST',{operation_id:'visibility-op',outcome:'UNRESOLVED',evidence_reference:'case-1'},admin);
  assert.equal((await h.callWorkspace('solarcell',`${id}/dispatch-recovery`,'GET',undefined,staff)).status,403);
  assert.equal((await h.callWorkspace('cctv',`${id}/dispatch-recovery`,'GET',undefined,admin)).status,403);
  const result=await h.callWorkspace('solarcell',`${id}/dispatch-recovery`,'GET',undefined,admin); assert.equal(result.status,200);
  const data=await result.json() as {operations:Array<{operation_id:string;phase:string}>;investigations:Array<{operation_id:string;outcome:string}>};
  assert.ok(data.operations.some(x=>x.operation_id==='visibility-op' && x.phase==='UNCERTAIN'));
  assert.ok(data.investigations.some(x=>x.operation_id==='visibility-op' && x.outcome==='UNRESOLVED'));
});

test('automated quote follow-ups are due-gated, retry sandbox failures, and dispatch once from persisted recipients', async t => {
  const db=await setupQuotationDb(t); const fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-auto-followup','Terms');
  let now=new Date('2026-11-05T02:00:00.000Z');
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{
    now:()=>now,
    emailDispatcher:async(req):Promise<QuoteEmailDispatchResult>=>({deliveryId:`synthetic-${req.category}`,status:'SENT',transport:'synthetic_fixture'}),
  });
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Automated follow-up',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};
  const quoteId=created.quotation.id;
  assert.equal((await h.callWorkspace('solarcell',`${quoteId}/send`,'POST',{recipient_email:'quote-customer@example.invalid'},staff)).status,200);
  await db.prepare("UPDATE quotation_follow_ups SET scheduled_date='2026-11-05' WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).run();
  await db.prepare(`INSERT INTO quotations(id,workspace_id,job_id,brand_id,title,subtotal_cents,gst_cents,total_cents,acceptance_status,expires_at,created_at,updated_at)
    VALUES('isolated-cctv-quote','cctv','foreign-job','cctv','Foreign workspace',100,10,110,'SENT','2026-12-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')`).run();
  await db.prepare(`INSERT INTO quotation_follow_ups(id,workspace_id,quote_id,stage,scheduled_date,status,channel,created_at,updated_at)
    VALUES('isolated-cctv-followup','cctv','isolated-cctv-quote','STAGE_1_COURTESY','2026-11-05','SCHEDULED','EMAIL_SIMULATED','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')`).run();
  const env={DB:db,ENVIRONMENT:'test',QUOTE_FOLLOWUP_AUTOMATION_ENABLED:'true',EMAIL_SANDBOX_ONLY:'true'};
  const disabled=await dispatchDueQuotationFollowUps({...env,QUOTE_FOLLOWUP_AUTOMATION_ENABLED:undefined},now);
  assert.deepEqual(disabled,{considered:0,sent:0,failed:0,uncertain:0});
  const early=await dispatchDueQuotationFollowUps(env,new Date('2026-11-04T12:00:00.000Z'));
  assert.deepEqual(early,{considered:0,sent:0,failed:0,uncertain:0},'Brisbane business date gates early execution');
  let attempts=0;
  const synthetic=async(message:{workspaceId:string;to:string;stage:string;quoteId:string;followUpId:string})=>{
    attempts++; assert.equal(message.workspaceId,'solarcell'); assert.equal(message.to,'quote-customer@example.invalid');
    return attempts===1?{status:'FAILED' as const,transport:'synthetic_failure'}:{status:'SANDBOX_LOGGED' as const,deliveryId:'synthetic-followup-receipt',transport:'synthetic_success'};
  };
  const failed=await dispatchDueQuotationFollowUps(env,now,synthetic);
  assert.deepEqual(failed,{considered:2,sent:0,failed:1,uncertain:0},'foreign workspace candidate is counted but skipped without its own successful-send receipt');
  const stage1=await db.prepare("SELECT status,email_delivery_id FROM quotation_follow_ups WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).first<{status:string;email_delivery_id:string|null}>();
  assert.equal(stage1?.status,'SCHEDULED'); assert.equal(stage1?.email_delivery_id,null,'definitive failure releases the claim for cron retry');
  const retried=await dispatchDueQuotationFollowUps(env,now,async message=>{
    assert.equal(message.to,'quote-customer@example.invalid');
    assert.equal(message.workspaceId,'solarcell','missing initial receipt in another workspace is never reused');
    return {status:'SANDBOX_LOGGED',deliveryId:'synthetic-followup-receipt',transport:'synthetic_success'};
  });
  assert.equal(retried.sent,1);
  const duplicate=await dispatchDueQuotationFollowUps(env,now);
  assert.equal(duplicate.sent,0,'sent follow-ups cannot be claimed again');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quotation_events WHERE quote_id=? AND event_type='FOLLOW_UP_SENT'").bind(quoteId).first<{n:number}>())?.n,1);
  let parallelAttempts=0;
  await db.prepare("UPDATE quotation_follow_ups SET status='SCHEDULED',sent_at=NULL,email_delivery_id=NULL WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).run();
  const concurrentDispatcher=async()=>{parallelAttempts++;await new Promise(resolve=>setTimeout(resolve,10));return {status:'SANDBOX_LOGGED' as const,deliveryId:'parallel-synthetic',transport:'synthetic_success'};};
  await Promise.all([dispatchDueQuotationFollowUps(env,now,concurrentDispatcher),dispatchDueQuotationFollowUps(env,now,concurrentDispatcher)]);
  assert.equal(parallelAttempts,1,'atomic claim prevents duplicate concurrent dispatch');
  await db.prepare("UPDATE quotation_follow_ups SET status='SCHEDULED',sent_at=NULL,email_delivery_id=NULL WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).run();
  const productionSandbox=await dispatchDueQuotationFollowUps(env,now);
  assert.equal(productionSandbox.sent,1,'default scheduler uses the existing forced-sandbox email provider');
  const delivery=await db.prepare(`SELECT d.status,d.transport_mode FROM email_deliveries d JOIN quotation_follow_ups f
    ON f.email_delivery_id=d.id WHERE f.quote_id=? AND f.stage='STAGE_1_COURTESY'`).bind(quoteId).first<{status:string;transport_mode:string}>();
  assert.equal(delivery?.status,'SENT'); assert.equal(delivery?.transport_mode,'SANDBOX_SYNTHETIC');
  await db.prepare("UPDATE quotation_follow_ups SET status='SCHEDULED',sent_at=NULL,email_delivery_id=NULL WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).run();
  const uncertain=await dispatchDueQuotationFollowUps(env,now,async()=>({status:'UNCERTAIN',deliveryId:'uncertain-synthetic-receipt',transport:'synthetic_fixture'}));
  assert.equal(uncertain.uncertain,1);
  const held=await db.prepare("SELECT status,email_delivery_id FROM quotation_follow_ups WHERE quote_id=? AND stage='STAGE_1_COURTESY'").bind(quoteId).first<{status:string;email_delivery_id:string}>();
  assert.equal(held?.status,'SCHEDULED'); assert.equal(held?.email_delivery_id,'uncertain-synthetic-receipt');
  assert.equal((await dispatchDueQuotationFollowUps(env,now)).sent,0,'uncertain delivery remains claimed for receipt reconciliation, never silently retried');
});

test('quotation creation rejects unrepresentable gross, preserves zero and prevents overlapping POSTs', async () => {
  await withJsdom('http://localhost/', async ({ dom, container, settle }) => {
    let posts = 0; let sent: any; let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const job = { id:'JOB-TEST',workspace_id:'solarcell',job_type_id:'JT',policy_id:'POL',title:'Synthetic job',status:'OPEN',version:1,assignee_id:null,customer_name:'Test',site_address:'Fixture' };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/compliance-jobs')) return Response.json({ jobs:[job], after:null });
      if (url.includes('/quotations?')) return Response.json({ quotations:[] });
      if (url.endsWith('/quotations') && init?.method === 'POST') { posts++; sent=JSON.parse(String(init.body)); await pending; return Response.json({detail:'Synthetic rejection'},{status:503}); }
      return Response.json([]);
    }) as typeof fetch;
    const session:Session={profile:{user:{id:'u1',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};
    const root=createRoot(container);
    try {
      await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(QuotesAcceptanceView))))});
      for(let i=0;i<60&&!Array.from(container.querySelectorAll('button')).some(b=>b.textContent?.includes('Prepare / Link MYOB Quote'));i++) await settle();
      const open=Array.from(container.querySelectorAll('button')).find(b=>b.textContent?.includes('Prepare / Link MYOB Quote'));assert.ok(open);await act(async()=>{open.click()});
      const amount=container.querySelector<HTMLInputElement>('input[type="number"]')!;assert.ok(amount);const form=amount.closest('form')!;
      await act(async()=>{setDomInputValue(amount,'5.00',dom.window)});
      await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,30))});
      assert.equal(posts,0,'a gross amount which cannot be represented exactly must not be silently changed');
      await act(async()=>{setDomInputValue(amount,'0',dom.window)});
      await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,40))});
      assert.equal(posts,1,'a pending draft must not be posted twice');assert.equal(sent.line_items[0].unit_price,0,'zero must not use a default amount');
      await act(async()=>{release();await new Promise(r=>setTimeout(r,40))});
      const submit=form.querySelector<HTMLButtonElement>('button[type="submit"]')!;assert.equal(submit.disabled,false,'failure must permit retry');
      await act(async()=>{setDomInputValue(amount,'6.00',dom.window)});await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,40))});assert.equal(posts,2);assert.equal(sent.line_items[0].unit_price,5.45,'representable totals retain their exact pre-GST amount');
    } finally { release(); await act(async()=>root.unmount()); }
  });
});

test('quotation draft edit rejects a lost version race without changing items or audit', async t => {
  const db=await setupQuotationDb(t),fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const h=makeHarness(db,createAuthenticationService(fixture.transport));
  const created=await h.callWorkspace('solarcell','','POST',{job_id:'JOB-2026-101',title:'Original',line_items:[{description:'Original item',quantity:1,unit_price:10}]},token);assert.equal(created.status,201);const id=((await created.json()) as {quotation:{id:string}}).quotation.id;
  const originalBatch=db.batch.bind(db);let inject=true;(db as any).batch=async(statements:any[])=>{if(inject && statements.some(s=>/UPDATE quotations\s+SET title/.test(s.query ?? ''))){inject=false;await db.prepare("UPDATE quotations SET title='Winning edit',version=version+1 WHERE id=?").bind(id).run()}return originalBatch(statements)};
  const stale=await h.callWorkspace('solarcell',id,'PATCH',{line_items:[{description:'Stale item',quantity:1,unit_price:20}]},token);
  assert.equal(stale.status,409);const q=await db.prepare('SELECT title FROM quotations WHERE id=?').bind(id).first<{title:string}>();assert.equal(q?.title,'Winning edit');
  const items=await db.prepare('SELECT description FROM quotation_line_items WHERE quote_id=?').bind(id).all<{description:string}>();assert.deepEqual(items.results.map(x=>x.description),['Original item']);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM quotation_events WHERE quote_id=? AND event_type='EDITED'").bind(id).first('n'),0);
  const valid=await h.callWorkspace('solarcell',id,'PATCH',{title:'Accepted edit'},token);assert.equal(valid.status,200);
});

test('quotation decisions cannot commit after expiry while a request body is pending', async t => {
  const db=await setupQuotationDb(t),fixture=await createFirebaseFixture(),auth=createAuthenticationService(fixture.transport);const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const rev=await seedPublishedQuoteTerms(db,'solarcell','v-race','Synthetic terms');let now=new Date('2026-11-02T00:00:00Z');const h=makeHarness(db,auth,{now:()=>now});
  for(const [scope,action] of [['public','accept'],['public','refuse'],['staff','accept'],['staff','refuse']] as const){
    now=new Date('2026-11-02T00:00:00Z');const create=await h.callWorkspace('solarcell','','POST',{job_id:'JOB-2026-101',title:`Synthetic ${scope} ${action}`,line_items:[{description:'Fixture',quantity:1,unit_price:10}]},staff);assert.equal(create.status,201);const id=((await create.json()) as {quotation:{id:string}}).quotation.id;
    const sent=await h.callWorkspace('solarcell',`${id}/send`,'POST',{terms_revision_id:rev},staff);assert.equal(sent.status,200);const payload=await sent.json() as {acceptance_token:string;quotation:{expires_at:string}};const expiry=Date.parse(payload.quotation.expires_at);now=new Date(expiry-1000);
    let begin!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>begin=r),pending=new Promise<void>(r=>release=r);const request=new Request(`http://local/test`,{method:'POST',headers:{Authorization:`Bearer ${staff}`,'Content-Type':'application/json'},body:'{}'});
    Object.defineProperty(request,'json',{value:async()=>{begin();await pending;return action==='accept'?{confirmed:true,accepted_by_name:'Synthetic'}:{reason:'Synthetic'}}});
    const env={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'};const responsePromise=scope==='public'?handlePublicQuotationToken(request,env,payload.acceptance_token,action,`req-${id}`,{now:()=>now}):handleQuotations(request,env,'solarcell',id,action,`req-${id}`,auth,{now:()=>now});
    await entered;now=new Date(expiry+1000);release();const response=await responsePromise;assert.equal(response.status,409,`${scope} ${action} must reject after expiry`);assert.equal((await response.json() as {code:string}).code,'QUOTE_EXPIRED');assert.equal(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(id).first('acceptance_status'),'EXPIRED');
  }
});

test('quotation confirmation is tied to the specific revised quote', async () => {
 await withJsdom('http://localhost/',async({dom,container,settle})=>{
  const job={id:'JOB-CONFIRM',workspace_id:'solarcell',job_type_id:'JT',policy_id:'POL',title:'Synthetic job',status:'OPEN',version:1,assignee_id:null,customer_name:'Fixture',site_address:'Fixture'};
  const quote=(id:string,status:'DRAFT'|'SENT')=>({id,workspace_id:'solarcell',job_id:job.id,customer_id:null,brand_id:'solarcell',title:id,subtotal:10,gst:1,total:11,terms_version:status==='SENT'?'v1':null,terms_content_snapshot:status==='SENT'?'Terms':null,frozen_issuer_snapshot:'Fixture',acceptance_status:status,issued_at:'2026-11-02T00:00:00Z',expires_at:'2030-01-01T00:00:00Z',line_items:[{id:'L',description:'Fixture',quantity:1,unit_price:10,total:10}],follow_ups:[],events:[]});
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{const u=typeof input==='string'?input:input instanceof URL?input.toString():input.url;if(u.includes('/compliance-jobs'))return Response.json({jobs:[job],after:null});if(u.includes('/quotations?'))return Response.json({quotations:[quote('QUOTE-A','SENT')]});if(u.endsWith('/revise'))return Response.json({quotation:quote('QUOTE-B','DRAFT')});if(u.endsWith('/send'))return Response.json({quotation:quote('QUOTE-B','SENT')});return Response.json([])}) as typeof fetch;
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const root=createRoot(container);
  const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<100&&!f();i++)await settle(15);assert.ok(f(),label)};const btn=(s:string)=>Array.from(container.querySelectorAll('button')).find(x=>x.textContent?.includes(s));
  try{await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(QuotesAcceptanceView))))});await wait(()=>!!btn('Supersede & Create Revision Draft'),'sent quote loaded');const check=container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;assert.ok(check);const k=Object.keys(check).find(x=>x.startsWith('__reactProps$'))!;await act(async()=>{(check as any)[k].onChange({target:{checked:true}})});assert.equal(check.checked,true);
   await act(async()=>{btn('Supersede & Create Revision Draft')!.click()});await wait(()=>!!btn('Send & Freeze Terms Snapshot'),'draft B loaded');await act(async()=>{btn('Send & Freeze Terms Snapshot')!.click()});await wait(()=>!!btn('Supersede & Create Revision Draft'),'B sent');const next=container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;assert.ok(next);assert.equal(next.checked,false,'a revised quote requires a fresh confirmation');
  }finally{await act(async()=>root.unmount())}
 });
});

test('manual quotation staging then send replays the same send operation once', async t => {
  const db = await setupQuotationDb(t);
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  await seedPublishedQuoteTerms(db, 'solarcell', 'v-manual-send-replay', 'Terms');
  let calls = 0;
  const h = makeHarness(db, createAuthenticationService(fixture.transport), {
    now: () => new Date('2026-11-02T00:00:00Z'),
    emailDispatcher: async () => { calls++; return { deliveryId: `synthetic-${calls}`, status: 'SENT', transport: 'test' }; },
  });
  const created = await (await h.callWorkspace('solarcell', '', 'POST', {
    job_id: 'JOB-RACE-1', title: 'Manual staging', line_items: [{description:'Item', quantity:1, unit_price:10}],
  }, token)).json() as {quotation:{id:string}};
  const id=created.quotation.id;
  assert.equal((await h.callWorkspace('solarcell', `${id}/send`, 'POST', {operation_id:'manual-stage'}, token)).status,200);
  assert.equal(calls,0);
  const payload={recipient_email:'x@example.invalid',operation_id:'send-after-manual'};
  assert.equal((await h.callWorkspace('solarcell',`${id}/send`,'POST',payload,token)).status,200);
  const replay=await h.callWorkspace('solarcell',`${id}/send`,'POST',payload,token);
  assert.equal(replay.status,200);
  assert.equal((await replay.json() as {replayed:boolean}).replayed,true);
  assert.equal(calls,1,'identical send replay must not redispatch');
  assert.equal((await h.callWorkspace('solarcell',`${id}/send`,'POST',{...payload,recipient_email:'other@example.invalid'},token)).status,409);
  assert.equal(calls,1);
});

test('quotation action response from an earlier job visit cannot replace a later revision', async () => {
 await withJsdom('http://localhost/',async({dom,container,settle})=>{
  const job=(id:string)=>({id,workspace_id:'solarcell',job_type_id:'JT',policy_id:'POL',title:id,status:'OPEN',version:1,assignee_id:null,customer_name:'Fixture',site_address:'Fixture'});
  const quote=(id:string,jobId:string,status:'DRAFT'|'SENT')=>({id,workspace_id:'solarcell',job_id:jobId,customer_id:null,brand_id:'solarcell',title:id,subtotal:10,gst:1,total:11,terms_version:status==='SENT'?'v1':null,terms_content_snapshot:status==='SENT'?'Terms':null,frozen_issuer_snapshot:'Fixture',acceptance_status:status,issued_at:'2026-11-02T00:00:00Z',expires_at:'2030-01-01T00:00:00Z',line_items:[{id:'L',description:'Fixture',quantity:1,unit_price:10,total:10}],follow_ups:[],events:[]});
  let release!:()=>void; const pending=new Promise<void>(r=>release=r); let reviseCalls=0;
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{const u=typeof input==='string'?input:input instanceof URL?input.toString():input.url;
   if(u.includes('/compliance-jobs'))return Response.json({jobs:[job('JOB-A'),job('JOB-B')],after:null});
   if(u.includes('/quotations?')){const id=new URL(u,'http://localhost').searchParams.get('job_id')!;return Response.json({quotations:[quote(`SENT-${id}`,id,'SENT')]})}
   if(u.endsWith('/revise')){reviseCalls++;if(reviseCalls===1){await pending;return Response.json({quotation:quote('STALE-REVISION','JOB-A','DRAFT')})}return Response.json({quotation:quote('CURRENT-REVISION','JOB-A','DRAFT')})}
   return Response.json([])}) as typeof fetch;
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const root=createRoot(container);
  const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<100&&!f();i++)await settle(15);assert.ok(f(),label)};const btn=(s:string)=>Array.from(container.querySelectorAll('button')).find(x=>x.textContent?.includes(s));
  const choose=async(id:string)=>{const select=container.querySelector<HTMLSelectElement>('#quote-work-order')!;await act(async()=>{select.value=id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}))})};
  try{await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(QuotesAcceptanceView))))});await wait(()=>!!btn('Supersede & Create Revision Draft'),'initial sent quote');await act(async()=>{btn('Supersede & Create Revision Draft')!.click()});await wait(()=>reviseCalls===1,'delayed revision sent');
   await choose('JOB-B');await wait(()=>container.textContent!.includes('SENT-JOB-B'),'job B loaded');await choose('JOB-A');await wait(()=>container.textContent!.includes('SENT-JOB-A')&&!!btn('Supersede & Create Revision Draft'),'job A loaded again');await act(async()=>{btn('Supersede & Create Revision Draft')!.click()});await wait(()=>container.textContent!.includes('CURRENT-REVISION'),'new revision loaded');
   await act(async()=>{release();await new Promise(r=>setTimeout(r,30))});assert.ok(container.textContent!.includes('CURRENT-REVISION'));assert.ok(!container.textContent!.includes('STALE-REVISION'),'old response must not replace current revision');
  }finally{release();await act(async()=>root.unmount())}
 });
});

test('quotation decisions use database time at the write boundary', async t => {
 const db=await setupQuotationDb(t),fixture=await createFirebaseFixture(),auth=createAuthenticationService(fixture.transport);const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
 await seedPublishedQuoteTerms(db,'solarcell','v-write-clock','Terms'); const h=makeHarness(db,auth);
 for(const [scope,action] of [['staff','accept'],['staff','refuse'],['public','accept'],['public','refuse']] as const){
  const created=await h.callWorkspace('solarcell','','POST',{job_id:'JOB-2026-101',title:`${scope} ${action}`,line_items:[{description:'Item',quantity:1,unit_price:10}]},staff);assert.equal(created.status,201);const id=((await created.json()) as {quotation:{id:string}}).quotation.id;
  const sent=await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:`clock-${scope}-${action}`},staff);assert.equal(sent.status,200);const {acceptance_token}=await sent.json() as {acceptance_token:string};
  const deadline=new Date(Date.now()+800).toISOString();await db.prepare('UPDATE quotations SET expires_at=? WHERE id=?').bind(deadline,id).run();
  const oldBatch=db.batch.bind(db);let held=false;(db as any).batch=async(statements:any[])=>{if(!held && statements.some(s=>/SET acceptance_status = '(ACCEPTED|REFUSED)'/.test(s.query??''))){held=true;await new Promise(r=>setTimeout(r,1100))}return oldBatch(statements)};
  const body=action==='accept'?{confirmed:true,accepted_by_name:'Customer'}:{reason:'No thanks'};
  const response=scope==='staff'?await h.callWorkspace('solarcell',`${id}/${action}`,'POST',body,staff):await h.callPublic(acceptance_token,action,'POST',body);
  (db as any).batch=oldBatch;assert.equal(held,true);assert.equal(response.status,409,`${scope} ${action} must reject after expiry at the actual write`);
  assert.notEqual(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(id).first('acceptance_status'),action==='accept'?'ACCEPTED':'REFUSED');
 }
});

test('confirmed quotation delivery refreshes the visible dispatch state and releases the reconciled resend key', async()=>{
 await withJsdom('http://localhost/',async({dom,container,settle})=>{
  const job={id:'JOB-REC',workspace_id:'solarcell',job_type_id:'JT',policy_id:'POL',title:'Job',status:'OPEN',version:1,assignee_id:null,customer_name:'Fixture',site_address:'Fixture'};
  const quote=(status:'DRAFT'|'SENT',resolved=false)=>({id:'Q-REC',workspace_id:'solarcell',job_id:job.id,customer_id:null,brand_id:'solarcell',title:'Recovery',subtotal:10,gst:1,total:11,terms_version:status==='SENT'?'v1':null,terms_content_snapshot:'Terms',frozen_issuer_snapshot:'Fixture',acceptance_status:status,issued_at:'2026-11-02T00:00:00Z',expires_at:'2030-01-01T00:00:00Z',line_items:[{id:'L',description:'Fixture',quantity:1,unit_price:10,total:10}],follow_ups:[],events:status==='SENT'?[{id:'E',quote_id:'Q-REC',event_type:resolved?'EMAIL_DISPATCHED':'EMAIL_DISPATCH_UNCERTAIN',actor_name:'Fixture',details:{status:resolved?'SENT':'UNCERTAIN',recipient_email:'x@example.invalid'},created_at:'2026-11-02'}]:[]});
  let resolved=false;let checks=0;const resendBodies:Record<string,unknown>[]=[];let observedOperation='';globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{const u=typeof input==='string'?input:input instanceof URL?input.toString():input.url;
   if(u.includes('/compliance-jobs'))return Response.json({jobs:[job],after:null});if(u.includes('/quotations?'))return Response.json({quotations:[quote(resolved?'SENT':'DRAFT',resolved)]});
   if(u.endsWith('/send'))return Response.json({quotation:quote('SENT'),email_dispatch:{deliveryId:'uncertain',status:'UNCERTAIN',transport:'test'}});
   if(u.endsWith('/resend')){const body=JSON.parse(String(init?.body??'{}')) as Record<string,unknown>;resendBodies.push(body);if(resendBodies.length===1){observedOperation=String(body.operation_id);return Response.json({quotation:quote('SENT'),email_dispatch:{deliveryId:'uncertain-resend',status:'UNCERTAIN',transport:'test'}})}return Response.json({quotation:quote('SENT'),email_dispatch:{deliveryId:'sent-resend',status:'SENT',transport:'test'}})}
   if(u.endsWith('/reconcile-dispatch')){checks++;if(checks===1)return Response.json({reconciled:false,status:'UNRESOLVED'},{status:202});resolved=true;const body=JSON.parse(String(init?.body??'{}')) as {operation_id?:string};return Response.json({reconciled:true,operation_id:body.operation_id??observedOperation,status:'SENT',delivery_id:'d1',transport:'test'})}
   if(u.endsWith('/dispatch-recovery'))return Response.json({operations:resolved?[]:[{operation_id:observedOperation,action:'RESEND',phase:'UNCERTAIN'}],historical:[],follow_ups:[],investigations:[]});return Response.json([])
  }) as typeof fetch;
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};window.sessionStorage.setItem('cabms:quote-operation:solarcell:Q-REC:/send',JSON.stringify({id:'send-op-1',payload:{recipient_email:'x@example.invalid'}}));const root=createRoot(container);
  const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<100&&!f();i++)await settle(15);assert.ok(f(),label)};const btn=(s:string)=>Array.from(container.querySelectorAll('button')).find(x=>x.textContent?.includes(s));
  try{await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(QuotesAcceptanceView))))});await wait(()=>!!btn('Send & Freeze Terms Snapshot'),'draft loaded');await act(async()=>{btn('Send & Freeze Terms Snapshot')!.click()});await wait(()=>container.textContent!.includes('Email Dispatch Recovery (UNCERTAIN)'),'uncertain state');
   await act(async()=>{btn('Inspect dispatch investigations')!.click()});await wait(()=>!!btn('Check for a recorded delivery outcome'),'investigation loaded');await act(async()=>{btn('Check for a recorded delivery outcome')!.click()});await wait(()=>checks===1,'unresolved check');assert.ok(container.textContent!.includes('Email Dispatch Recovery (UNCERTAIN)'),'unresolved evidence keeps dispatch locked');await act(async()=>{btn('Check for a recorded delivery outcome')!.click()});await wait(()=>resolved,'reconciled');await wait(()=>!!btn('Resend quotation email'),'confirmed delivery unlocks resend');assert.ok(!container.textContent!.includes('Email Dispatch Recovery (UNCERTAIN)'));
   const setInput=(input:HTMLInputElement,value:string)=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));input.dispatchEvent(new dom.window.Event('change',{bubbles:true}))};await wait(()=>!!btn('Resend quotation email')&&!btn('Resend quotation email')!.disabled,'resend control is ready after reconciliation');const firstRecipient=container.querySelector<HTMLInputElement>('input[placeholder="Recipient email for resend"]')!;await act(async()=>setInput(firstRecipient,'x@example.invalid'));await act(async()=>{btn('Resend quotation email')!.click()});await wait(()=>resendBodies.length===1,'first resend enters uncertain state');
   await act(async()=>{btn('Inspect dispatch investigations')!.click()});await wait(()=>!!btn('Check for a recorded delivery outcome'),'resend investigation loaded');await act(async()=>{btn('Check for a recorded delivery outcome')!.click()});await wait(()=>resendBodies.length===1&&checks===3,'unresolved resend inspection');
   await act(async()=>{btn('Check for a recorded delivery outcome')!.click()});await wait(()=>checks===4,'resend reconciled');await wait(()=>!!btn('Resend quotation email')&&!btn('Resend quotation email')!.disabled,'reconciled resend control is released');
   assert.equal(window.sessionStorage.getItem('cabms:quote-operation:solarcell:Q-REC:/resend'),null,'only the matching reconciled resend operation is removed');assert.equal(resendBodies.length,1);assert.equal(resendBodies[0].recipient_email,'x@example.invalid');
   const recipient=container.querySelector<HTMLInputElement>('input[placeholder="Recipient email for resend"]')!,reactPropsKey=Object.keys(recipient).find(key=>key.startsWith('__reactProps$'));assert.ok(reactPropsKey,'mounted resend input has a React change handler');await act(async()=>{(recipient as unknown as Record<string,{onChange:(event:{target:{value:string}})=>void}>)[reactPropsKey!].onChange({target:{value:'different@example.invalid'}})});await act(async()=>{btn('Resend quotation email')!.click()});await wait(()=>resendBodies.length===2,'new recipient resend reaches the API after reconciliation');assert.equal(resendBodies[1].recipient_email,'different@example.invalid');assert.notEqual(resendBodies[1].operation_id,resendBodies[0].operation_id,'new recipient receives a new operation ID');
  }finally{await act(async()=>root.unmount())}
 });
});

test('successful draft creation refreshes the job after A → B → A selection race',async()=>{
 await withJsdom('http://localhost/',async({dom,container,settle})=>{
  const jobs=['JOB-A','JOB-B'].map(id=>({id,workspace_id:'solarcell',job_type_id:'JT',policy_id:'POL',title:id,status:'OPEN',version:1,assignee_id:null,customer_name:'Fixture',site_address:'Fixture'}));
  const created={id:'QUOTE-A-ONCE',workspace_id:'solarcell',job_id:'JOB-A',customer_id:null,brand_id:'solarcell',title:'Delayed draft',subtotal:1450,gst:145,total:1595,terms_version:null,terms_content_snapshot:null,frozen_issuer_snapshot:null,acceptance_status:'DRAFT',issued_at:'2026-11-02T00:00:00Z',expires_at:null,line_items:[{id:'L',description:'Item',quantity:1,unit_price:1450,total:1450}],follow_ups:[],events:[]};
  let release!:()=>void;const pending=new Promise<void>(r=>release=r);let postCount=0,saved=false;const reads:{job:string;rows:number}[]=[];
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{const u=typeof input==='string'?input:input instanceof URL?input.toString():input.url;const url=new URL(u,'http://localhost');
   if(url.pathname.endsWith('/compliance-jobs'))return Response.json({jobs,after:null});
   if(url.pathname.endsWith('/quotations')&&init?.method==='POST'){postCount++;await pending;saved=true;return Response.json({quotation:created},{status:201})}
   if(url.pathname.endsWith('/quotations')&&url.search){const job=url.searchParams.get('job_id')!;const rows=saved&&job==='JOB-A'?[created]:[];reads.push({job,rows:rows.length});return Response.json({quotations:rows})}
   return Response.json([])}) as typeof fetch;
  const session:Session={profile:{user:{id:'owner',email:'owner@example.invalid',display_name:'Owner'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=> 'fixture',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:''};const root=createRoot(container);
  const wait=async(f:()=>boolean,label:string)=>{for(let i=0;i<120&&!f();i++)await settle(15);assert.ok(f(),label)};const btn=(s:string)=>Array.from(container.querySelectorAll('button')).find(x=>x.textContent?.includes(s));
  const choose=async(id:string)=>{const select=container.querySelector<HTMLSelectElement>('#quote-work-order')!;await act(async()=>{select.value=id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}))})};
  try{await act(async()=>{root.render(React.createElement(SessionContext.Provider,{value:session},React.createElement(CabmsProvider,null,React.createElement(QuotesAcceptanceView))))});await wait(()=>!!btn('Prepare / Link MYOB Quote'),'initial A selection');
   await act(async()=>{btn('Prepare / Link MYOB Quote')!.click()});await act(async()=>{btn('Create & Link Quote')!.click()});await wait(()=>postCount===1,'A draft POST is pending');
   await choose('JOB-B');await wait(()=>!!btn('Prepare / Link MYOB Quote'),'B has no draft');await choose('JOB-A');await wait(()=>!!btn('Prepare / Link MYOB Quote'),'second A list read is empty before the POST commits');
   await act(async()=>{release();await new Promise(r=>setTimeout(r,20))});await wait(()=>container.textContent!.includes('QUOTE-A-ONCE'),'successful stale POST invalidates and reloads the active A quotation list');
   assert.equal(postCount,1,'the discovered saved draft prevents a second create');assert.ok(reads.filter(x=>x.job==='JOB-A').length>=3,'A list is refreshed after the successful stale create');
  }finally{release();await act(async()=>root.unmount())}
 });
});

test('staff quotation decisions do not commit after permission is revoked during request', async t=>{
 const db=await setupQuotationDb(t),fixture=await createFirebaseFixture(),auth=createAuthenticationService(fixture.transport);const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
 await seedPublishedQuoteTerms(db,'solarcell','v-decision-privilege','Terms');const h=makeHarness(db,auth,{now:()=>new Date('2026-11-02T00:00:00Z')});
 for(const action of ['accept','refuse'] as const){
  await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'office_staff'});
  const created=await h.callWorkspace('solarcell','','POST',{job_id:'JOB-2026-101',title:action,line_items:[{description:'Item',quantity:1,unit_price:10}]},staff);assert.equal(created.status,201);const id=((await created.json()) as {quotation:{id:string}}).quotation.id;
  assert.equal((await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:`priv-${action}`},staff)).status,200);
  const oldBatch=db.batch.bind(db);let demoted=false;(db as any).batch=async(statements:any[])=>{if(!demoted&&statements.some(s=>/SET acceptance_status = '(ACCEPTED|REFUSED)'/.test(s.query??''))){demoted=true;await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'technician'})}return oldBatch(statements)};
  const result=await h.callWorkspace('solarcell',`${id}/${action}`,'POST',action==='accept'?{accepted_by_name:'Customer'}:{reason:'No thanks'},staff);(db as any).batch=oldBatch;
  assert.equal(demoted,true);assert.equal(result.status,409);assert.equal(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(id).first('acceptance_status'),'SENT');
 }
});

test('proven unstarted quotation send may be reconciled without letting a paused dispatch resume', async t => {
  const db=await setupQuotationDb(t), fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email),admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  await seedPublishedQuoteTerms(db,'solarcell','v-fenced-recovery','Terms');
  let reached!:()=>void, release!:()=>void, calls=0;
  const entered=new Promise<void>(r=>reached=r), gate=new Promise<void>(r=>release=r);
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z'),fencedDispatcher:true,emailDispatcher:async req=>{
    reached();await gate;if(!await req.beginDispatch!()) {const error=new Error('Dispatch fenced');error.name='QuoteDispatchFenceRejected';throw error;}calls++;return {deliveryId:'synthetic',status:'SENT',transport:'test'};
  }});
  const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Fence',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};const id=created.quotation.id;
  const pending=h.callWorkspace('solarcell',`${id}/send`,'POST',{recipient_email:'x@example.invalid',operation_id:'fenced-op'},staff);await entered;
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='fenced-op'").first<{phase:string}>())?.phase,'CLAIMED');
  const result=await h.callWorkspace('solarcell',`${id}/reconcile-dispatch`,'POST',{operation_id:'fenced-op',outcome:'FAILED',evidence_reference:'proved-unstarted'},admin);assert.equal(result.status,200);
  release();assert.equal((await pending).status,409);assert.equal(calls,0);
  assert.equal((await db.prepare("SELECT phase FROM quotation_dispatch_operations WHERE operation_id='fenced-op'").first<{phase:string}>())?.phase,'FAILED');
});

test('quotation validates recipient with delivery validator before claiming',async t=>{
 const db=await setupQuotationDb(t),fixture=await createFirebaseFixture(),staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);await seedPublishedQuoteTerms(db,'solarcell','v-invalid-recipient','Terms');let calls=0;const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z'),emailDispatcher:async()=>{calls++;return {deliveryId:'test',status:'SENT',transport:'test'}}});
 const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Recipient',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};const id=created.quotation.id;
 const invalid=await h.callWorkspace('solarcell',`${id}/send`,'POST',{recipient_email:'person@-example.invalid',operation_id:'recipient-invalid'},staff);assert.equal(invalid.status,422);assert.equal(calls,0);assert.equal(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(id).first('acceptance_status'),'DRAFT');assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM quotation_dispatch_operations WHERE quote_id=?').bind(id).first('n'),0);
});

test('malformed quotation action JSON is rejected without mutating the quote',async t=>{
 const db=await setupQuotationDb(t),fixture=await createFirebaseFixture(),staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email),auth=createAuthenticationService(fixture.transport),env={DB:db,ENVIRONMENT:'test',FIREBASE_PROJECT_ID:'cabms-test'},options={now:()=>new Date('2026-11-02T00:00:00Z')};await seedPublishedQuoteTerms(db,'solarcell','v-malformed-body','Terms');const h=makeHarness(db,auth,options);
 const created=await (await h.callWorkspace('solarcell','','POST',{job_id:'JOB-RACE-1',title:'Malformed',line_items:[{description:'Item',quantity:1,unit_price:10}]},staff)).json() as {quotation:{id:string}};const id=created.quotation.id;
 assert.equal((await h.callWorkspace('solarcell',`${id}/send`,'POST',{operation_id:'manual-stage'},staff)).status,200);
 const response=await handleQuotations(new Request(`http://local/api/v1/workspaces/solarcell/quotations/${id}/revoke`,{method:'POST',headers:{Authorization:`Bearer ${staff}`,'Content-Type':'application/json'},body:'{'}),env,'solarcell',id,'revoke','malformed-request',auth,options);assert.equal(response.status,422);assert.equal(await db.prepare('SELECT acceptance_status FROM quotations WHERE id=?').bind(id).first('acceptance_status'),'SENT');
});

test('quote-first draft records an immutable job intent and converts once only after customer acceptance', async t => {
  const db=await setupQuotationDb(t),fixture=await createFirebaseFixture();
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const tech=await fixture.token(G01_TEST_AUTH.technician.uid,G01_TEST_AUTH.technician.email);
  const h=makeHarness(db,createAuthenticationService(fixture.transport),{now:()=>new Date('2026-11-02T00:00:00Z')});
  await seedPublishedQuoteTerms(db,'solarcell','v-quote-first','Quote first terms');
  await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
    VALUES('CUST-QF','solarcell','MYOB-QF','Quote First Customer','Contact','qf@example.invalid','SYNCED','2026','2026')`).run();
  await db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at) VALUES('CUST-QF','solarcell','solarcell','2026')`).run();
  await db.prepare(`INSERT INTO job_types(id,workspace_id,code,name,brand_id,status,created_at,updated_at)
    VALUES('jt-quote-first','solarcell','qf','Quote First Job','solarcell','ACTIVE','2026','2026')`).run();
  await db.prepare(`INSERT INTO job_type_compliance_policies(id,job_type_id,version,status,created_at,updated_at)
    VALUES('pol-quote-first','jt-quote-first','v1','PUBLISHED','2026','2026')`).run();
  await db.prepare(`UPDATE job_types SET current_policy_version_id='pol-quote-first' WHERE id='jt-quote-first'`).run();
  const createdRes=await h.callWorkspace('solarcell','','POST',{customer_id:'CUST-QF',brand_id:'solarcell',job_type_id:'jt-quote-first',customer_name:'Quote First Customer',job_title:'Solar installation',site_address:'17 Test Road',title:'Solar quote',line_items:[{description:'Solar system',quantity:1,unit_price:1200}]},staff);
  assert.equal(createdRes.status,201);const created=await createdRes.json() as {quotation:{id:string;job_id:string|null;acceptance_status:string}};
  assert.equal(created.quotation.job_id,null);assert.equal(created.quotation.acceptance_status,'DRAFT');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM compliance_jobs').first('n'),12,'draft quote must not create a job');
  const intent=await db.prepare('SELECT customer_id,job_type_id,site_address,converted_job_id FROM quotation_job_intents WHERE quote_id=?').bind(created.quotation.id).first<any>();
  assert.equal(intent.customer_id,'CUST-QF');assert.equal(intent.job_type_id,'jt-quote-first');assert.equal(intent.site_address,'17 Test Road');assert.equal(intent.converted_job_id,null);
  const edit=await h.callWorkspace('solarcell',created.quotation.id,'PATCH',{title:'Revised solar quote',line_items:[{description:'Revised solar system',quantity:1,unit_price:200}]},staff);
  assert.equal(edit.status,200);const edited=await edit.json() as {quotation:{title:string;subtotal:number;gst:number;total:number;job_id:string|null}};
  assert.equal(edited.quotation.title,'Revised solar quote');assert.equal(edited.quotation.subtotal,200);assert.equal(edited.quotation.gst,20);assert.equal(edited.quotation.total,220);assert.equal(edited.quotation.job_id,null);
  assert.equal((await h.callWorkspace('solarcell',created.quotation.id,'PATCH',{customer_id:'ANOTHER-CUSTOMER'},staff)).status,422,'quote-first customer binding cannot drift from its immutable job intent');
  assert.equal((await h.callWorkspace('solarcell',`${created.quotation.id}/create-job`,'POST',{},tech)).status,403);
  const sent=await (await h.callWorkspace('solarcell',`${created.quotation.id}/send`,'POST',{recipient_email:'qf@example.invalid',operation_id:'qf-send'},staff)).json() as {acceptance_token:string};
  assert.equal((await h.callWorkspace('solarcell',`${created.quotation.id}/create-job`,'POST',{},staff)).status,409,'unaccepted quotation cannot convert');
  assert.equal((await h.callPublic(sent.acceptance_token,'accept','POST',{confirmed:true,accepted_by_name:'Quote First Customer'})).status,200);
  const converted=await h.callWorkspace('solarcell',`${created.quotation.id}/create-job`,'POST',{},staff);assert.equal(converted.status,201);
  const job=await converted.json() as {job_id:string;already_converted:boolean};assert.equal(job.already_converted,false);
  assert.equal(await db.prepare('SELECT brand_id FROM compliance_jobs WHERE id=?').bind(job.job_id).first('brand_id'),'solarcell',
    'accepted quote conversion pins the workspace-validated job type brand onto the typed job');
  const stored=await db.prepare('SELECT job_id,acceptance_status FROM quotations WHERE id=?').bind(created.quotation.id).first<{job_id:string;acceptance_status:string}>();
  assert.equal(stored?.job_id,job.job_id);assert.equal(stored?.acceptance_status,'ACCEPTED');
  const retry=await h.callWorkspace('solarcell',`${created.quotation.id}/create-job`,'POST',{},staff);assert.equal(retry.status,200);const retryBody=await retry.json() as {job_id:string;already_converted:boolean};assert.equal(retryBody.job_id,job.job_id);assert.equal(retryBody.already_converted,true,'idempotent retry returns the existing job without creating another');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM compliance_jobs WHERE id=?').bind(job.job_id).first('n'),1);

  const refusedDraft=await h.callWorkspace('solarcell','','POST',{customer_id:'CUST-QF',brand_id:'solarcell',job_type_id:'jt-quote-first',customer_name:'Quote First Customer',job_title:'Second solar installation',site_address:'19 Test Road',title:'Second solar quote',line_items:[{description:'Solar system',quantity:1,unit_price:500}]},staff);
  assert.equal(refusedDraft.status,201);const refusedQuote=(await refusedDraft.json() as {quotation:{id:string}}).quotation.id;
  const refusedLink=await (await h.callWorkspace('solarcell',`${refusedQuote}/send`,'POST',{recipient_email:'qf@example.invalid',operation_id:'qf-send-refusal'},staff)).json() as {acceptance_token:string};
  const refused=await h.callPublic(refusedLink.acceptance_token,'refuse','POST',{reason:'Customer declined the proposed scope'});
  assert.equal(refused.status,200);assert.equal((await h.callWorkspace('solarcell',`${refusedQuote}/create-job`,'POST',{},staff)).status,409);
  assert.equal(await db.prepare('SELECT job_id FROM quotations WHERE id=?').bind(refusedQuote).first('job_id'),null,'refused quote remains unlinked');
  const reviseRefused = await h.callWorkspace('solarcell', `${refusedQuote}/revise`, 'POST', {}, staff);
  assert.equal(reviseRefused.status, 201, 'a refused quote with a valid immutable job intent can be revised');
  const revised = await reviseRefused.json() as { quotation: { id: string; acceptance_status: string } };
  assert.equal(revised.quotation.acceptance_status, 'DRAFT');
  assert.equal(await db.prepare('SELECT supersedes_quote_id FROM quotations WHERE id=?').bind(revised.quotation.id).first('supersedes_quote_id'), refusedQuote);
});

test('scheduled Worker invokes quotation follow-ups only with both automation and sandbox gates enabled', async () => {
  const calls: unknown[] = [];
  const worker = createWorker(undefined, undefined, undefined, undefined, async env => {
    calls.push(env);
    return { considered: 1, sent: 0, failed: 0, uncertain: 0 };
  });
  const tasks: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => { tasks.push(promise); } };
  const base = { DB: {} } as unknown as import('../backend/types.ts').Env;
  await worker.scheduled({ scheduledTime: 1, cron: '0 * * * *' }, { ...base, QUOTE_FOLLOWUP_AUTOMATION_ENABLED: 'true', EMAIL_SANDBOX_ONLY: 'false' }, context);
  assert.equal(calls.length, 0, 'live email gate prevents the scheduler from running');
  await worker.scheduled({ scheduledTime: 2, cron: '0 * * * *' }, { ...base, QUOTE_FOLLOWUP_AUTOMATION_ENABLED: 'true', EMAIL_SANDBOX_ONLY: 'true' }, context);
  await Promise.all(tasks);
  assert.equal(calls.length, 1, 'the approved automation and sandbox gates invoke the due follow-up dispatcher');
});
