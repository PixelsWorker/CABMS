import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { productionAuthenticationService, type AuthenticationService } from '../backend/workers/auth.ts';
import type { AuthContext, Env } from '../backend/types.ts';
import { emailService, resolveSenderIdentity, type EmailEnv } from '../backend/services/emailService.ts';
import { configuredCommunicationReviewUrl } from '../backend/modules/communications/operations.ts';
import { prepareCommunication } from '../backend/modules/communications/operations.ts';
import { handleCommunications } from '../backend/workers/routes/communications.ts';

test('relay disconnect after submission is uncertain and quote tokens are not retained', async () => {
  const db = await setupCommunicationsDb();
  const secret = 'qtok_0123456789abcdef0123456789abcdef';
  let providerBody = '';
  const env: EmailEnv = { DB: db, EMAIL_RELAY_URL: 'https://relay.example.invalid', EMAIL_RELAY_API_KEY: 'fixture',
    EMAIL_FETCH_OVERRIDE: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      providerBody = String(init?.body); throw new Error('connection reset');
    }) as typeof fetch };
  const result = await emailService.sendEmail(db, env, { workspaceId: 'solarcell', category: 'QUOTE',
    toEmail: 'customer@example.invalid', subject: 'Quote', bodyText: `https://example.invalid/?quote_token=${secret}`,
    requestId: 'req-token-redaction' });
  assert.ok(providerBody.includes(secret));
  assert.equal(result.delivery.status, 'UNCERTAIN');
  assert.equal(JSON.stringify(result).includes(secret), false);
  const stored = await db.prepare('SELECT body_text, body_html FROM email_deliveries WHERE id=?').bind(result.delivery.id).first();
  assert.equal(JSON.stringify(stored).includes(secret), false);
  await db.prepare('UPDATE email_deliveries SET body_text=? WHERE id=?').bind(`historic link ${secret}`, result.delivery.id).run();
  assert.equal(JSON.stringify(await emailService.listEmailDeliveries(db, 'solarcell')).includes(secret), false);
  assert.equal(emailService.redactEmailText(`provider reported ${secret}`).includes(secret), false);
  const serverError = await emailService.sendEmail(db, { ...env, EMAIL_FETCH_OVERRIDE: (async () => new Response('error', { status: 503 })) as typeof fetch }, {
    workspaceId: 'solarcell', category: 'QUOTE', toEmail: 'customer@example.invalid', subject: 'Quote', bodyText: 'fixture', requestId: 'req-relay-503',
  });
  assert.equal(serverError.delivery.status, 'UNCERTAIN');
  const clientError = await emailService.sendEmail(db, { ...env, EMAIL_FETCH_OVERRIDE: (async () => new Response('error', { status: 400 })) as typeof fetch }, {
    workspaceId: 'solarcell', category: 'QUOTE', toEmail: 'customer@example.invalid', subject: 'Quote', bodyText: 'fixture', requestId: 'req-relay-400',
  });
  assert.equal(clientError.delivery.status, 'UNCERTAIN', 'A relay error without a provider non-acceptance contract is not conclusive');
});

async function setupCommunicationsDb() {
  const db = createLocalD1Database();
  const migrationFiles = [
    '0001_g01_initial_schema.sql',
    '0004_g01_user_account_status.sql',
    '0006_g01_privileged_identity_approvals.sql',
    '0007_g01_bootstrap_completion.sql',
    '0020_communications_email.sql',
  ];
  for (const file of migrationFiles) {
    await db.exec(readFileSync(resolve('migrations', file), 'utf8'));
  }

  const now = '2026-11-28T00:00:00.000Z';
  await db.exec(`
    INSERT INTO users (id, email, display_name, disabled, created_at, updated_at)
    VALUES
      ('usr_admin', 'admin@cabms.invalid', 'Admin User', 0, '${now}', '${now}'),
      ('usr_staff', 'staff@cabms.invalid', 'Office Staff', 0, '${now}', '${now}'),
      ('usr_tech', 'tech@cabms.invalid', 'Field Tech', 0, '${now}', '${now}');

    INSERT INTO user_identity_mappings (id, user_id, provider_id, provider_subject_id, created_at)
    VALUES
      ('uim_1', 'usr_admin', 'firebase', 'sub_admin', '${now}'),
      ('uim_2', 'usr_staff', 'firebase', 'sub_staff', '${now}'),
      ('uim_3', 'usr_tech', 'firebase', 'sub_tech', '${now}');

    INSERT INTO workspaces (id, name, slug, created_at, updated_at)
    VALUES
      ('solarcell', 'SolarCell Energy', 'solarcell', '${now}', '${now}'),
      ('smart_home', 'Smart Home Automation', 'smart-home', '${now}', '${now}');

    INSERT INTO workspace_memberships (id, workspace_id, user_id, role, created_at, updated_at)
    VALUES
      ('wm_1', 'solarcell', 'usr_admin', 'owner_admin', '${now}', '${now}'),
      ('wm_2', 'solarcell', 'usr_staff', 'office_staff', '${now}', '${now}'),
      ('wm_3', 'solarcell', 'usr_tech', 'technician', '${now}', '${now}'),
      ('wm_4', 'smart_home', 'usr_admin', 'owner_admin', '${now}', '${now}');

    INSERT INTO privileged_identity_approvals (
      id, user_id, provider_id, provider_subject_id, workspace_id, role, granted_at, granted_by
    ) VALUES
      ('pia_1', 'usr_admin', 'firebase', 'sub_admin', 'solarcell', 'owner_admin', '${now}', 'usr_admin'),
      ('pia_2', 'usr_admin', 'firebase', 'sub_admin', 'smart_home', 'owner_admin', '${now}', 'usr_admin');

    INSERT INTO workspace_settings (
      workspace_id, trading_name, primary_color, accent_color, logo_glyph,
      contact_email, review_url, updated_at
    ) VALUES (
      'solarcell', 'SolarCell QLD', '#10b981', '#0ea5e9', 'sun',
      'hello@solarcell-qld.example.invalid', 'https://g.page/r/solarcell-qld/review', '${now}'
    );
  `);

  // Route-auth fixtures model migration 0037's project-bound identity columns.
  await db.exec(`ALTER TABLE user_identity_mappings ADD COLUMN firebase_project_id TEXT;
    UPDATE user_identity_mappings SET firebase_project_id='cabms-test';
    ALTER TABLE workspace_memberships ADD COLUMN membership_status TEXT NOT NULL DEFAULT 'ACTIVE'
      CHECK(membership_status IN ('ACTIVE','SUSPENDED','REVOKED'));
    CREATE TABLE g01_environment_identity(singleton INTEGER PRIMARY KEY, firebase_project_id TEXT NOT NULL);
    INSERT INTO g01_environment_identity(singleton,firebase_project_id) VALUES(1,'cabms-test');
    CREATE TABLE g01_protected_firebase_admins(user_id TEXT, provider_id TEXT, provider_subject_id TEXT,
      generation INTEGER, operation_id TEXT, firebase_project_id TEXT);
    CREATE TABLE g01_protected_admin_pair_completions(generation INTEGER, operation_id TEXT, firebase_project_id TEXT);`);

  return db;
}

test('workspace review links resolve independently for all three authorized workspaces', async () => {
  const db = await setupCommunicationsDb();
  await db.exec(`INSERT INTO workspaces (id,name,slug,created_at,updated_at)
    VALUES ('cctv','CCTV','cctv','2026-11-28','2026-11-28');
    INSERT INTO workspace_settings (workspace_id,trading_name,primary_color,accent_color,logo_glyph,review_url,updated_at)
    VALUES ('smart_home','Smart Home','#0284c7','#38bdf8','S','https://demo.google-reviews.invalid/gc-smarthome','2026-11-28'),
      ('cctv','CCTV','#059669','#34d399','C','https://demo.google-reviews.invalid/gc-cctv','2026-11-28');`);
  const expected = {
    solarcell: 'https://g.page/r/solarcell-qld/review',
    smart_home: 'https://demo.google-reviews.invalid/gc-smarthome',
    cctv: 'https://demo.google-reviews.invalid/gc-cctv',
  };
  for (const [workspace, reviewUrl] of Object.entries(expected)) {
    const configured = (await resolveSenderIdentity(db, workspace)).review_url;
    assert.equal(configured, reviewUrl);
    assert.equal(configuredCommunicationReviewUrl(configured), new URL(reviewUrl).toString());
  }
  for (const unsafe of ['http://reviews.example.invalid', 'javascript:alert(1)', 'https://user:pass@example.invalid/review', 'https://example.invalid/review#secret']) {
    assert.equal(configuredCommunicationReviewUrl(unsafe), null);
  }
});

test('staged review operation freezes the configured link for its own workspace only', async () => {
  const links = {
    solarcell: 'https://reviews.example.invalid/solarcell',
    smart_home: 'https://reviews.example.invalid/smart-home',
    cctv: 'https://reviews.example.invalid/cctv',
  };
  for (const [workspace, reviewUrl] of Object.entries(links)) {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const DB = { prepare(sql: string) {
      const statement = {
        sql, values: [] as unknown[],
        bind(...values: unknown[]) { this.values = values; return this; },
        async first() {
          if (sql.includes("name='communication_operations'")) return { ok: 1 };
          if (sql.includes('SELECT p.version, r.id AS revision')) return { version: 1, revision: `rev-${workspace}`, content: 'Review: {{review_url}}' };
          if (sql.includes('SELECT w.name AS workspace_name')) return { workspace_name: workspace, workspace_slug: workspace,
            trading_name: workspace, contact_email: 'office@example.invalid', review_url: reviewUrl };
          if (sql.includes("name = 'workspace_provider_configs'")) return null;
          return null;
        },
        async all() { return { results: [{ email: 'customer@example.invalid', name: 'Synthetic Customer', title: 'Synthetic Job' }] }; },
      };
      statements.push(statement);
      return statement;
    } } as any;
    const prepared = await prepareCommunication({ DB } as Env, {
      workspace, job: 'SYN-JOB-1', kind: 'REVIEW', actor: 'synthetic-staff', now: 1000, completionId: 'complete-op',
    });
    assert.ok(prepared, `${workspace} review operation should be staged`);
    const insert = statements.find(item => item.sql.includes('INSERT INTO communication_operations'));
    assert.ok(insert);
    const frozen = JSON.parse(String(insert.values[12])) as { body: string };
    assert.ok(frozen.body.includes(reviewUrl), `${workspace} uses only its configured review URL`);
    for (const [otherWorkspace, otherLink] of Object.entries(links)) {
      if (otherWorkspace !== workspace) assert.equal(frozen.body.includes(otherLink), false, 'foreign workspace link is not included');
    }
  }
});

test('synthetic review delivery uses each workspace link and deduplicates the same job across all workspaces', async () => {
  const db = await setupCommunicationsDb();
  const now = '2026-11-28T00:00:00.000Z';
  await db.exec(`INSERT INTO workspaces (id,name,slug,created_at,updated_at)
    VALUES ('cctv','CCTV','cctv','${now}','${now}');
    INSERT INTO workspace_settings (workspace_id,trading_name,primary_color,accent_color,logo_glyph,contact_email,review_url,updated_at)
    VALUES ('smart_home','Gold Coast Smart Home Solutions','#0284c7','#38bdf8','S','admin@example.invalid','https://reviews.example.invalid/smart-home','${now}'),
      ('cctv','Gold Coast CCTV','#059669','#34d399','C','admin@example.invalid','https://reviews.example.invalid/cctv','${now}');`);
  const expected = {
    solarcell: 'https://g.page/r/solarcell-qld/review',
    smart_home: 'https://reviews.example.invalid/smart-home',
    cctv: 'https://reviews.example.invalid/cctv',
  };
  for (const [workspace, reviewUrl] of Object.entries(expected)) {
    const jobId = `SYN-REVIEW-${workspace}`;
    const recipient = `review-${workspace}@example.invalid`;
    const outcome = workspace === 'smart_home' ? 'FAILED' as const : 'SENT' as const;
    const sent = await emailService.dispatchReviewRequest(db, { DB: db, EMAIL_SANDBOX_ONLY: 'true' }, {
      workspaceId: workspace, jobId, recipientEmail: recipient, recipientName: `Synthetic ${workspace}`,
      actorUserId: 'usr_admin', requestId: `review-${workspace}`, simulateOutcome: outcome,
    });
    assert.equal(sent.is_synthetic, true, `${workspace} must use mock delivery`);
    assert.equal(sent.review_request.review_url, reviewUrl);
    assert.equal(sent.review_request.status, outcome);
    assert.equal(sent.delivery?.status, outcome);
    const stored = await db.prepare(`SELECT body_text,status,recipient_email FROM email_deliveries
      WHERE workspace_id=? AND job_id=? AND category='REVIEW_REQUEST'`).bind(workspace, jobId)
      .first<{body_text:string;status:string;recipient_email:string}>();
    assert.ok(stored?.body_text.includes(reviewUrl), `${workspace} email body uses only its own review URL`);
    assert.equal(stored?.recipient_email, recipient);
    for (const [otherWorkspace, otherUrl] of Object.entries(expected)) {
      if (otherWorkspace !== workspace) assert.equal(stored?.body_text.includes(otherUrl), false, 'no other workspace review URL may leak');
    }

    const retry = await emailService.dispatchReviewRequest(db, { DB: db, EMAIL_SANDBOX_ONLY: 'true' }, {
      workspaceId: workspace, jobId, recipientEmail: recipient, recipientName: `Synthetic ${workspace}`,
      actorUserId: 'usr_admin', requestId: `review-${workspace}-replay`, simulateOutcome: 'SENT',
    });
    assert.equal(retry.deduplicated, outcome === 'SENT');
    if (outcome === 'FAILED') {
      assert.equal(retry.review_request.status, 'SENT', `${workspace} may be retried after a definite failure`);
      assert.equal(retry.delivery?.status, 'SENT');
    }
    const deliveries = await db.prepare(`SELECT count(*) AS count FROM email_deliveries
      WHERE workspace_id=? AND job_id=? AND category='REVIEW_REQUEST'`).bind(workspace, jobId).first<{count:number}>();
    assert.equal(deliveries?.count, outcome === 'FAILED' ? 2 : 1,
      `${workspace} only creates a second delivery for an explicit retry after a definite failure`);
  }
});

function makeAuth(user: AuthContext | null): AuthenticationService {
  return {
    ...productionAuthenticationService,
    authenticateRequest: async () => user,
  };
}

const ADMIN_AUTH: AuthContext = {
  userId: 'usr_admin',
  email: 'admin@cabms.invalid',
  displayName: 'Admin User',
  providerId: 'firebase',
  providerSubjectId: 'sub_admin',
};

const STAFF_AUTH: AuthContext = {
  userId: 'usr_staff',
  email: 'staff@cabms.invalid',
  displayName: 'Office Staff',
  providerId: 'firebase',
  providerSubjectId: 'sub_staff',
};

const TECH_AUTH: AuthContext = {
  userId: 'usr_tech',
  email: 'tech@cabms.invalid',
  displayName: 'Field Tech',
  providerId: 'firebase',
  providerSubjectId: 'sub_tech',
};

test('emailService defaults to SANDBOX_SYNTHETIC and resolves business-specific sender identity', async () => {
  const db = await setupCommunicationsDb();
  const status = emailService.getTransportStatus({ DB: db });
  assert.equal(status.mode, 'SANDBOX_SYNTHETIC');
  assert.equal(status.is_synthetic, true);

  const solarSender = await emailService.resolveSenderIdentity(db, 'solarcell');
  assert.equal(solarSender.sender_name, 'SolarCell QLD');
  assert.equal(solarSender.sender_email, 'hello@solarcell-qld.example.invalid');
  assert.equal(solarSender.is_synthetic_sender, false);

  const smartSender = await emailService.resolveSenderIdentity(db, 'smart_home');
  assert.equal(smartSender.sender_name, 'Smart Home Automation');
  assert.equal(smartSender.sender_email, 'noreply@smart-home.cabms-demo.invalid');
  assert.equal(smartSender.is_synthetic_sender, true);
});

test('Gmail transport remains workspace-gated and sandboxed until approved sender and receipt schema exist', async () => {
  const db = await setupCommunicationsDb();
  const env: EmailEnv = {
    DB: db,
    GOOGLE_GMAIL_LIVE_ENABLED: 'true',
    GOOGLE_GMAIL_DELIVERY_SCHEMA_READY: 'true',
    GOOGLE_GMAIL_WORKSPACES_JSON: JSON.stringify({ solarcell: true }),
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
    GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN: 'synthetic-refresh',
    EMAIL_FETCH_OVERRIDE: (async () => { throw new Error('must not contact provider'); }) as typeof fetch,
  };
  assert.equal((await emailService.getWorkspaceTransportStatus(db, 'solarcell', env)).mode, 'SANDBOX_SYNTHETIC');
  assert.equal((await emailService.getWorkspaceTransportStatus(db, 'smart_home', env)).mode, 'SANDBOX_SYNTHETIC');
  const delivery = await emailService.sendEmail(db, env, { workspaceId: 'solarcell', category: 'GENERAL', toEmail: 'recipient@example.invalid', subject: 'Synthetic', bodyText: 'No live send', requestId: 'gmail-gate-missing-schema' });
  assert.equal(delivery.is_synthetic, true);
  assert.equal(delivery.delivery.status, 'SENT');
  assert.equal(delivery.transport_mode, 'SANDBOX_SYNTHETIC');
});

test('Gmail service integration records provider receipts and enforces workspace sender and allowlist with synthetic OAuth/API', async () => {
  const db = await setupCommunicationsDb();
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,sender_name TEXT NOT NULL,sender_email TEXT,reply_to_email TEXT,
    smtp_host TEXT,smtp_port INTEGER,smtp_username TEXT,smtp_use_tls INTEGER,smtp_transport_mode TEXT,version INTEGER,updated_by_user_id TEXT);
    CREATE TABLE workspace_provider_secrets(workspace_id TEXT,secret_key TEXT,secret_value TEXT);
    INSERT INTO workspace_provider_configs VALUES('solarcell','Solarcell Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',2,'usr_admin');
    INSERT INTO workspace_provider_configs VALUES('smart_home','Smart Home Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',2,'usr_admin');
    ALTER TABLE email_deliveries ADD COLUMN provider_name TEXT NOT NULL DEFAULT 'LEGACY' CHECK(provider_name IN ('LEGACY','GOOGLE_GMAIL_API'));
    ALTER TABLE email_delivery_audit_events ADD COLUMN provider_name TEXT NOT NULL DEFAULT 'LEGACY' CHECK(provider_name IN ('LEGACY','GOOGLE_GMAIL_API'));`);
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  let providerStatus = 200;
  const env: EmailEnv = {
    DB: db,
    GOOGLE_GMAIL_LIVE_ENABLED: 'true',
    GOOGLE_GMAIL_DELIVERY_SCHEMA_READY: 'true',
    GOOGLE_GMAIL_WORKSPACES_JSON: JSON.stringify({ solarcell: true }),
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
    GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN: 'synthetic-gmail-consent',
    EMAIL_FETCH_OVERRIDE: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); const headers = new Headers(init?.headers); const body = String(init?.body ?? ''); calls.push({ url, headers, body });
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access', scope: 'https://www.googleapis.com/auth/gmail.send' });
      return providerStatus === 200 ? Response.json({ id: 'synthetic-gmail-receipt' }) : new Response('private provider response', { status: providerStatus });
    }) as typeof fetch,
  };
  const sent = await emailService.sendEmail(db, env, { workspaceId: 'solarcell', category: 'GENERAL', toEmail: 'recipient@example.invalid', subject: 'Synthetic', bodyText: 'Fixture only', fromNameOverride: 'Caller override', fromEmailOverride: 'caller@example.invalid', requestId: 'gmail-workspace-test' });
  assert.equal(sent.delivery.status, 'SENT');
  assert.equal(sent.delivery.transport_mode, 'HTTPS_RELAY', 'transport_mode records HTTPS; provider_name records the actual Gmail service');
  assert.equal(sent.delivery.provider_name, 'GOOGLE_GMAIL_API');
  assert.equal(sent.delivery.sender_name, 'Solarcell Display', 'workspace display name comes from persisted configuration, not caller input');
  assert.equal(sent.delivery.sender_email, 'admin@solarcell.au');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.get('Authorization'), 'Bearer synthetic-access');
  assert.equal(JSON.parse(calls[1].body).raw.length > 0, true);
  const audit = await db.prepare('SELECT provider_name,details_json FROM email_delivery_audit_events WHERE delivery_id=?').bind(sent.delivery.id).first<{provider_name:string;details_json:string}>();
  assert.equal(audit?.provider_name, 'GOOGLE_GMAIL_API');
  assert.equal(JSON.parse(audit!.details_json).provider_name, 'GOOGLE_GMAIL_API');

  const notAllowed = await emailService.sendEmail(db, env, { workspaceId: 'smart_home', category: 'GENERAL', toEmail: 'other@example.invalid', subject: 'Synthetic', bodyText: 'Fixture only', requestId: 'gmail-other-workspace' });
  assert.equal(notAllowed.delivery.transport_mode, 'SANDBOX_SYNTHETIC');
  assert.equal(notAllowed.delivery.provider_name, 'LEGACY');
  assert.equal(calls.length, 2, 'a workspace outside the explicit Gmail allowlist makes no OAuth/API call');

  providerStatus = 400;
  const failed = await emailService.sendEmail(db, env, { workspaceId: 'solarcell', category: 'GENERAL', toEmail: 'recipient@example.invalid', subject: 'Synthetic retry', bodyText: 'Fixture only', requestId: 'gmail-failed-retry' });
  assert.equal(failed.delivery.status, 'FAILED');
  providerStatus = 200;
  const retried = await emailService.retryEmailDelivery(db, env, 'solarcell', failed.delivery.id, 'usr_admin', 'gmail-retry-request');
  assert.equal(retried.ok, true);
  if (retried.ok) { assert.equal(retried.result.delivery.status, 'SENT'); assert.equal(retried.result.delivery.attempt_count, 2); }

  providerStatus = 429;
  const uncertain = await emailService.sendEmail(db, env, { workspaceId: 'solarcell', category: 'GENERAL', toEmail: 'recipient@example.invalid', subject: 'Synthetic uncertain', bodyText: 'Fixture only', requestId: 'gmail-uncertain' });
  assert.equal(uncertain.delivery.status, 'UNCERTAIN');
  const uncertainRetry = await emailService.retryEmailDelivery(db, env, 'solarcell', uncertain.delivery.id, 'usr_admin', 'gmail-uncertain-retry');
  assert.equal(uncertainRetry.ok, false); assert.equal(uncertainRetry.code, 'INVALID_STATE');
  assert.equal(calls.length, 8, 'uncertain acceptance is never silently resent');
});

test('communications route records synthetic Gmail receipts for each approved workspace and fails closed on every missing gate', async () => {
  const db = await setupCommunicationsDb();
  const now = '2026-12-13T00:00:00.000Z';
  await db.exec(`
    INSERT INTO workspaces(id,name,slug,created_at,updated_at) VALUES('cctv','CCTV','cctv','${now}','${now}');
    INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at) VALUES('wm_cctv_admin','cctv','usr_admin','owner_admin','${now}','${now}');
    INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES('pia_cctv_admin','usr_admin','firebase','sub_admin','cctv','owner_admin','${now}','usr_admin');
    CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,sender_name TEXT NOT NULL,sender_email TEXT,reply_to_email TEXT,
      smtp_host TEXT,smtp_port INTEGER,smtp_username TEXT,smtp_use_tls INTEGER,smtp_transport_mode TEXT,version INTEGER,updated_by_user_id TEXT);
    CREATE TABLE workspace_provider_secrets(workspace_id TEXT,secret_key TEXT,secret_value TEXT);
    INSERT INTO workspace_provider_configs VALUES('solarcell','SolarCell Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',1,'usr_admin');
    INSERT INTO workspace_provider_configs VALUES('smart_home','Smart Home Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',1,'usr_admin');
    INSERT INTO workspace_provider_configs VALUES('cctv','CCTV Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',1,'usr_admin');`);

  const proposal = readFileSync(resolve('proposals/0033_google_gmail_transport.proposed.sql'), 'utf8');
  await db.exec(proposal);
  const scope = 'https://www.googleapis.com/auth/gmail.send';
  const calls: string[] = [];
  const env: EmailEnv = {
    DB: db,
    GOOGLE_GMAIL_LIVE_ENABLED: 'true',
    GOOGLE_GMAIL_DELIVERY_SCHEMA_READY: 'true',
    GOOGLE_GMAIL_WORKSPACES_JSON: JSON.stringify({ solarcell: true, smart_home: true, cctv: true }),
    GOOGLE_OAUTH_CLIENT_ID: 'fixture-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN: 'fixture-gmail-consent',
    EMAIL_FETCH_OVERRIDE: (async input => {
      const url = String(input); calls.push(url);
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-token', scope });
      return Response.json({ id: `fixture-gmail-${calls.length}` });
    }) as typeof fetch,
  };

  const routeSend = async (workspace: string, requestId: string, routeEnv: EmailEnv = env) => {
    const response = await handleCommunications(new Request(`http://localhost/api/v1/workspaces/${workspace}/communications/deliveries`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_email: 'synthetic-recipient@example.invalid', subject: 'Synthetic receipt', body_text: 'Fixture only', category: 'GENERAL' }),
    }), routeEnv as Env, workspace, 'deliveries', requestId, makeAuth(ADMIN_AUTH));
    return { status: response.status, body: await response.json() as any };
  };

  for (const [workspace, displayName] of [['solarcell','SolarCell Display'],['smart_home','Smart Home Display'],['cctv','CCTV Display']] as const) {
    const response = await routeSend(workspace, `gmail-route-${workspace}`);
    assert.equal(response.status, 201);
    assert.equal(response.body.delivery.status, 'SENT');
    assert.equal(response.body.delivery.provider_name, 'GOOGLE_GMAIL_API');
    assert.equal(response.body.delivery.sender_email, 'admin@solarcell.au');
    assert.equal(response.body.delivery.sender_name, displayName);
  }
  assert.equal(calls.length, 6, 'each workspace uses synthetic OAuth + API fixtures only');
  assert.equal(await db.prepare("SELECT count(*) FROM email_deliveries WHERE provider_name='GOOGLE_GMAIL_API' AND status='SENT'").first('count(*)'), 3);
  assert.equal(await db.prepare("SELECT count(*) FROM email_delivery_audit_events WHERE provider_name='GOOGLE_GMAIL_API'").first('count(*)'), 3);

  const missingExplicitLive = await routeSend('solarcell', 'gmail-route-no-live-flag', { ...env, GOOGLE_GMAIL_LIVE_ENABLED: undefined });
  assert.equal(missingExplicitLive.body.transport_mode, 'SANDBOX_SYNTHETIC');
  const missingWorkspaceOptIn = await routeSend('smart_home', 'gmail-route-no-workspace-optin', { ...env, GOOGLE_GMAIL_WORKSPACES_JSON: JSON.stringify({ solarcell: true }) });
  assert.equal(missingWorkspaceOptIn.body.transport_mode, 'SANDBOX_SYNTHETIC');
  const missingSchemaGate = await routeSend('cctv', 'gmail-route-no-schema-gate', { ...env, GOOGLE_GMAIL_DELIVERY_SCHEMA_READY: undefined });
  assert.equal(missingSchemaGate.body.transport_mode, 'SANDBOX_SYNTHETIC');
  assert.equal(calls.length, 6, 'missing live, workspace opt-in, or schema gates never reach OAuth');

  const noSchemaDb = await setupCommunicationsDb();
  await noSchemaDb.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,sender_name TEXT NOT NULL,sender_email TEXT,reply_to_email TEXT,
    smtp_host TEXT,smtp_port INTEGER,smtp_username TEXT,smtp_use_tls INTEGER,smtp_transport_mode TEXT,version INTEGER,updated_by_user_id TEXT);
    CREATE TABLE workspace_provider_secrets(workspace_id TEXT,secret_key TEXT,secret_value TEXT);
    INSERT INTO workspace_provider_configs VALUES('solarcell','SolarCell Display','admin@solarcell.au',NULL,NULL,587,NULL,1,'sandbox',1,'usr_admin');`);
  let noSchemaCalls = 0;
  const noSchemaEnv: EmailEnv = { ...env, DB: noSchemaDb, EMAIL_FETCH_OVERRIDE: (async () => { noSchemaCalls++; throw new Error('schema-missing route must remain synthetic'); }) as typeof fetch };
  const actualSchemaMissing = await routeSend('solarcell', 'gmail-route-no-provider-columns', noSchemaEnv);
  assert.equal(actualSchemaMissing.body.transport_mode, 'SANDBOX_SYNTHETIC');
  assert.equal(noSchemaCalls, 0, 'missing Gmail provider receipt columns prevent OAuth and dispatch');

  const wrongScopeEnv: EmailEnv = { ...env, EMAIL_FETCH_OVERRIDE: (async input => {
    const url = String(input); calls.push(url);
    return url === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'fixture-token', scope: 'https://www.googleapis.com/auth/calendar.events' })
      : Response.json({ id: 'should-not-be-sent' });
  }) as typeof fetch };
  const wrongScope = await routeSend('solarcell', 'gmail-route-wrong-scope', wrongScopeEnv);
  assert.equal(wrongScope.body.delivery.status, 'FAILED');
  assert.equal(wrongScope.body.delivery.error_code, 'GMAIL_SEND_CONSENT_REQUIRED');
  assert.equal(calls.length, 7, 'wrong Gmail scope may exchange token but cannot call Gmail send');
  assert.equal(await db.prepare("SELECT count(*) FROM email_delivery_audit_events WHERE request_id='gmail-route-wrong-scope' AND provider_name='GOOGLE_GMAIL_API'").first('count(*)'), 1);
});

test('emailService uses HTTPS_RELAY when configured and never persists or leaks secrets', async () => {
  const db = await setupCommunicationsDb();
  const captured: Array<{ url: string; authHeader: string | null; body: string }> = [];

  const env: EmailEnv = {
    DB: db,
    EMAIL_RELAY_URL: 'https://relay.example.invalid/v1/emails',
    EMAIL_RELAY_API_KEY: 'super_secret_relay_key_12345',
    EMAIL_FETCH_OVERRIDE: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        authHeader: headers.get('Authorization'),
        body: String(init?.body || ''),
      });
      return new Response(JSON.stringify({ id: 'relay_msg_999' }), { status: 200 });
    }) as typeof fetch,
  };

  const status = emailService.getTransportStatus(env);
  assert.equal(status.mode, 'HTTPS_RELAY');
  assert.equal(status.is_synthetic, false);

  const res = await emailService.sendTestEmail(db, env, {
    workspaceId: 'solarcell',
    toEmail: 'customer@example.invalid',
    actorUserId: 'usr_admin',
    requestId: 'req_test_relay_1',
  });

  assert.equal(res.transport_mode, 'HTTPS_RELAY');
  assert.equal(res.is_synthetic, false);
  assert.equal(res.delivery.status, 'SENT');
  assert.equal(res.delivery.provider_message_id, 'relay_msg_999');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].authHeader, 'Bearer super_secret_relay_key_12345');

  // Verify no secret leaked into D1 tables
  const audits = await emailService.listEmailAuditEvents(db, 'solarcell', res.delivery.id);
  assert.equal(audits.length, 1);
  assert.ok(!JSON.stringify(audits).includes('super_secret_relay_key_12345'));
  assert.ok(!JSON.stringify(res.delivery).includes('super_secret_relay_key_12345'));
});

test('emailService redacts sensitive tokens and supports delivery retry', async () => {
  const db = await setupCommunicationsDb();
  const redacted = emailService.redactEmailAuditDetails({
    api_key: 'secret-123',
    smtp_password: 'pw',
    note: 'Failed with Bearer abcdef123456',
  });
  assert.equal(redacted.api_key, '[REDACTED]');
  assert.equal(redacted.smtp_password, '[REDACTED]');
  assert.equal(redacted.note, 'Failed with Bearer [REDACTED]');

  const failed = await emailService.sendTestEmail(db, { DB: db }, {
    workspaceId: 'solarcell',
    toEmail: 'bounce@example.invalid',
    actorUserId: 'usr_admin',
    requestId: 'req_fail_1',
    simulateOutcome: 'FAILED',
  });
  assert.equal(failed.delivery.status, 'FAILED');
  assert.equal(failed.delivery.attempt_count, 1);

  // Cross-workspace retry is rejected
  const crossWs = await emailService.retryEmailDelivery(db, { DB: db }, 'smart_home', failed.delivery.id, 'usr_admin', 'req_retry_cross');
  assert.equal(crossWs.ok, false);
  if (!crossWs.ok) assert.equal(crossWs.code, 'NOT_FOUND');

  // Same-workspace retry succeeds
  const retried = await emailService.retryEmailDelivery(db, { DB: db }, 'solarcell', failed.delivery.id, 'usr_admin', 'req_retry_ok');
  assert.equal(retried.ok, true);
  if (retried.ok) {
    assert.equal(retried.result.delivery.status, 'SENT');
    assert.equal(retried.result.delivery.attempt_count, 2);
  }
});

test('review-request lifecycle enforces deduplication, retry, and uncertain reconciliation', async () => {
  const db = await setupCommunicationsDb();
  const env: Env = { DB: db };

  // 1. Uncertain dispatch -> blocks duplicate -> reconciles to SENT -> still blocks duplicate
  const u1 = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-101',
    recipientEmail: 'owner@example.invalid',
    recipientName: 'Jane Owner',
    actorUserId: 'usr_staff',
    requestId: 'req_rev_1',
    simulateOutcome: 'UNCERTAIN',
  });
  assert.equal(u1.deduplicated, false);
  assert.equal(u1.review_request.status, 'UNCERTAIN');
  assert.equal(u1.review_request.uncertain_reconciliation_needed, 1);

  const dup = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-101',
    recipientEmail: 'owner@example.invalid',
    actorUserId: 'usr_staff',
    requestId: 'req_rev_2',
  });
  assert.equal(dup.deduplicated, true);

  const rec = await emailService.reconcileReviewRequestStatus(db, env, 'solarcell', 'JOB-101', 'SENT', 'usr_admin', 'req_rev_3');
  assert.equal(rec.ok, true);
  if (rec.ok) {
    assert.equal(rec.review_request.status, 'SENT');
    assert.equal(rec.review_request.uncertain_reconciliation_needed, 0);
  }

  // 2. Failed dispatch -> retry -> SENT
  const f1 = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-102',
    recipientEmail: 'owner2@example.invalid',
    actorUserId: 'usr_staff',
    requestId: 'req_rev_4',
    simulateOutcome: 'FAILED',
  });
  assert.equal(f1.review_request.status, 'FAILED');

  const fRetry = await emailService.retryReviewRequestDelivery(db, env, 'solarcell', 'JOB-102', 'usr_staff', 'req_rev_5');
  assert.equal(fRetry.ok, true);
  if (fRetry.ok) {
    assert.equal(fRetry.review_request.status, 'SENT');
    assert.equal(fRetry.review_request.attempt_count, 2);
  }
});

test('handleCommunications enforces RBAC, validation, and workspace-scoped routes', async () => {
  const db = await setupCommunicationsDb();
  const env: Env = { DB: db };

  // Unauthenticated -> 401
  const unauthRes = await handleCommunications(
    new Request('http://localhost/api/v1/workspaces/solarcell/communications/status'),
    env,
    'solarcell',
    'status',
    'req_1',
    makeAuth(null)
  );
  assert.equal(unauthRes.status, 401);

  // Technician -> 403
  const techRes = await handleCommunications(
    new Request('http://localhost/api/v1/workspaces/solarcell/communications/status'),
    env,
    'solarcell',
    'status',
    'req_2',
    makeAuth(TECH_AUTH)
  );
  assert.equal(techRes.status, 403);

  // Office staff -> 200 on status
  const statusRes = await handleCommunications(
    new Request('http://localhost/api/v1/workspaces/solarcell/communications/status'),
    env,
    'solarcell',
    'status',
    'req_3',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as { transport_status: { mode: string; is_synthetic: boolean } };
  assert.equal(statusBody.transport_status.mode, 'SANDBOX_SYNTHETIC');
  assert.equal(statusBody.transport_status.is_synthetic, true);

  // Invalid email -> 422
  const invalidRes = await handleCommunications(
    new Request('http://localhost/api/v1/workspaces/solarcell/communications/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_email: 'not-an-email' }),
    }),
    env,
    'solarcell',
    'test-email',
    'req_4',
    makeAuth(ADMIN_AUTH)
  );
  assert.equal(invalidRes.status, 422);

  // Valid test-email -> 201
  const testRes = await handleCommunications(
    new Request('http://localhost/api/v1/workspaces/solarcell/communications/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_email: 'qa@example.invalid', simulate_outcome: 'FAILED' }),
    }),
    env,
    'solarcell',
    'test-email',
    'req_5',
    makeAuth(ADMIN_AUTH)
  );
  assert.equal(testRes.status, 201);
  const testBody = (await testRes.json()) as { delivery: { id: string; status: string } };
  assert.equal(testBody.delivery.status, 'FAILED');

  // Retry via route -> 200
  const retryRes = await handleCommunications(
    new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${testBody.delivery.id}/retry`, {
      method: 'POST',
    }),
    env,
    'solarcell',
    `deliveries/${testBody.delivery.id}/retry`,
    'req_6',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(retryRes.status, 200);
  const retryBody = (await retryRes.json()) as { delivery: { status: string; attempt_count: number } };
  assert.equal(retryBody.delivery.status, 'SENT');
  assert.equal(retryBody.delivery.attempt_count, 2);
});

test('communications rejects malformed percent-encoded identifiers without dispatch', async () => {
  const db=await setupCommunicationsDb(); const env:Env={DB:db};
  for(const path of ['deliveries/%ZZ/retry','reviews/%ZZ/retry','reviews/%ZZ/reconcile']) {
    const response=await handleCommunications(new Request(`http://localhost/api/v1/workspaces/solarcell/communications/${path}`,{method:'POST'}),env,'solarcell',path,'invalid-path',makeAuth(STAFF_AUTH));
    assert.equal(response.status,422);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM email_deliveries').first<{n:number}>())?.n,0);
});

test('SMTP refuses header and envelope injection before opening a socket', async () => {
  let connections=0;
  const connect=()=>{connections++;throw new Error('socket must not open')};
  const base={fromName:'Fixture',fromEmail:'sender@example.invalid',toEmail:'recipient@example.invalid',subject:'Subject',bodyText:'Fixture'};
  for(const payload of [{...base,subject:'Subject\r\nBcc: bad@example.invalid'},{...base,fromName:'Name\nBcc: bad@example.invalid'},{...base,toEmail:'recipient@example.invalid\r\nDATA'}]) {
    const result=await emailService.dispatchViaSmtpTcp({SMTP_HOST:'smtp.example.invalid',SMTP_PORT:'465',SMTP_USER:'fixture',SMTP_PASS:'fixture'},payload,undefined,connect);
    assert.equal(result.status,'FAILED'); assert.equal(result.errorCode,'SMTP_INVALID_HEADER');
  }
  assert.equal(connections,0);
});

test('P1 #4 & #5 regression: workspace provider settings wire into emailService and SMTP requires TLS before AUTH', async () => {
  const db = await setupCommunicationsDb();
  const now = new Date().toISOString();
  await db.exec(`INSERT OR IGNORE INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('cctv', 'CCTV', 'cctv', '${now}', '${now}');`);
  const sql0019 = readFileSync(resolve('migrations/0019_settings_providers.sql'), 'utf8');
  await db.exec(sql0019);
  await db.prepare('DELETE FROM workspace_provider_configs WHERE workspace_id = ?').bind('solarcell').run();

  await db.exec(`
    INSERT INTO workspace_provider_configs (
      workspace_id, sender_name, sender_email, reply_to_email, smtp_host, smtp_port, smtp_username,
      smtp_use_tls, smtp_transport_mode, version, updated_at, updated_by_user_id
    ) VALUES (
      'solarcell', 'SolarCell Configured Desk', 'dispatch@solarcell-custom.example.invalid',
      'reply@solarcell-custom.example.invalid', 'smtp.solarcell.example.invalid', 587, 'mailer',
      0, 'smtp_relay', 1, '${now}', 'usr_admin'
    );
    INSERT INTO workspace_provider_secrets (workspace_id, secret_key, secret_value, updated_at, updated_by_user_id)
    VALUES ('solarcell', 'smtp_secret', 'super-secret-smtp-pass', '${now}', 'usr_admin');
  `);

  // Sender identity reflects persisted workspace_provider_configs
  const sender = await emailService.resolveSenderIdentity(db, 'solarcell');
  assert.equal(sender.sender_name, 'SolarCell Configured Desk');
  assert.equal(sender.sender_email, 'dispatch@solarcell-custom.example.invalid');
  assert.equal(sender.reply_to_email, 'reply@solarcell-custom.example.invalid');

  // With smtp_use_tls = 0, live SMTP transport MUST remain disabled (SANDBOX_SYNTHETIC)
  const tlsDisabledStatus = await emailService.getWorkspaceTransportStatus(db, 'solarcell');
  assert.equal(tlsDisabledStatus.mode, 'SANDBOX_SYNTHETIC');
  assert.equal(tlsDisabledStatus.is_synthetic, true);
  assert.match(tlsDisabledStatus.reason, /TLS/i);

  // Enabling TLS alone must not trust the legacy D1 SMTP secret.
  await db.prepare(`UPDATE workspace_provider_configs SET smtp_use_tls = 1 WHERE workspace_id = 'solarcell'`).run();
  const d1SecretOnlyStatus = await emailService.getWorkspaceTransportStatus(db, 'solarcell');
  assert.equal(d1SecretOnlyStatus.mode, 'SANDBOX_SYNTHETIC', 'legacy D1 smtp_secret is ignored');
  const tlsEnabledStatus = await emailService.getWorkspaceTransportStatus(db, 'solarcell', {
    DB: db, SMTP_PASS: 'worker-environment-fixture-password', SMTP_USE_TLS: 'true',
  });
  assert.equal(tlsEnabledStatus.mode, 'SMTP_TCP');
  assert.equal(tlsEnabledStatus.is_synthetic, false);

  // dispatchViaSmtpTcp refuses plaintext (useTls: false) before any socket or AUTH
  const plaintextBlocked = await emailService.dispatchViaSmtpTcp(
    {},
    { fromName: 'Test', fromEmail: 'a@example.invalid', toEmail: 'b@example.invalid', subject: 'Hi', bodyText: 'Hello' },
    { host: 'smtp.example.invalid', port: 587, user: 'u', pass: 'p', useTls: false }
  );
  assert.equal(plaintextBlocked.status, 'FAILED');
  assert.equal(plaintextBlocked.errorCode, 'SMTP_TLS_REQUIRED');

  // dispatchViaSmtpTcp refuses server that omits STARTTLS before sending AUTH LOGIN
  const sentCommands: string[] = [];
  const fakeNoStartTlsSocket = () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const responses = ['220 smtp.example.invalid ESMTP\r\n', '250-smtp.example.invalid\r\n250 AUTH LOGIN\r\n'];
    let idx = 0;
    return {
      readable: new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (idx < responses.length) ctrl.enqueue(encoder.encode(responses[idx++]));
          else ctrl.close();
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) { sentCommands.push(decoder.decode(chunk).trim()); },
      }),
      close: async () => undefined,
    };
  };
  const noStartTlsRes = await emailService.dispatchViaSmtpTcp(
    {},
    { fromName: 'Test', fromEmail: 'a@example.invalid', toEmail: 'b@example.invalid', subject: 'Hi', bodyText: 'Hello' },
    { host: 'smtp.example.invalid', port: 587, user: 'u', pass: 'secret-never-sent', useTls: true },
    fakeNoStartTlsSocket
  );
  assert.equal(noStartTlsRes.status, 'FAILED');
  assert.equal(noStartTlsRes.errorCode, 'SMTP_TLS_REQUIRED');
  assert.ok(!sentCommands.some(c => c.includes('AUTH LOGIN') || c.includes(btoa('secret-never-sent'))));
});

test('Thread #11 regression: concurrent dispatchReviewRequest sends at most 1 email', async () => {
  const db = await setupCommunicationsDb();
  let sendCalls = 0;
  let relayStatus = 200;

  const env: EmailEnv = {
    DB: db,
    EMAIL_RELAY_URL: 'https://relay.example.invalid/v1/emails',
    EMAIL_RELAY_API_KEY: 'relay_secret_key',
    EMAIL_FETCH_OVERRIDE: (async () => {
      sendCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      if (relayStatus !== 200) {
        return new Response('relay error', { status: relayStatus });
      }
      return new Response(JSON.stringify({ id: `relay_msg_${sendCalls}` }), { status: 200 });
    }) as typeof fetch,
  };

  // 1. Overlapping initial dispatches for same job send exactly once
  const results = await Promise.all([
    emailService.dispatchReviewRequest(db, env, {
      workspaceId: 'solarcell',
      jobId: 'JOB-CONC-1',
      recipientEmail: 'cust1@example.invalid',
      actorUserId: 'usr_staff',
      requestId: 'req_conc_1',
    }),
    emailService.dispatchReviewRequest(db, env, {
      workspaceId: 'solarcell',
      jobId: 'JOB-CONC-1',
      recipientEmail: 'cust1@example.invalid',
      actorUserId: 'usr_staff',
      requestId: 'req_conc_2',
    }),
    emailService.dispatchReviewRequest(db, env, {
      workspaceId: 'solarcell',
      jobId: 'JOB-CONC-1',
      recipientEmail: 'cust1@example.invalid',
      actorUserId: 'usr_staff',
      requestId: 'req_conc_3',
    }),
  ]);

  assert.equal(sendCalls, 1);
  assert.equal(results.filter(r => !r.deduplicated).length, 1);
  assert.equal(results.filter(r => r.deduplicated && r.delivery === null).length, 2);

  const deliveries = await emailService.listEmailDeliveries(db, 'solarcell', { jobId: 'JOB-CONC-1' });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, 'SENT');

  const reviews = await emailService.listReviewRequests(db, 'solarcell', 'JOB-CONC-1');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].status, 'SENT');
  assert.equal(reviews[0].attempt_count, 1);

  // 2. Overlapping dispatches on a FAILED review request also send at most once
  relayStatus = 400; // Synthetic relay explicitly rejects the request.
  const failedFirst = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-CONC-2',
    recipientEmail: 'cust2@example.invalid',
    actorUserId: 'usr_staff',
    requestId: 'req_conc_fail_1',
  });
  assert.equal(failedFirst.review_request.status, 'FAILED');
  assert.equal(sendCalls, 2);

  relayStatus = 200;
  const retryRace = await Promise.all([
    emailService.dispatchReviewRequest(db, env, {
      workspaceId: 'solarcell',
      jobId: 'JOB-CONC-2',
      recipientEmail: 'cust2@example.invalid',
      actorUserId: 'usr_staff',
      requestId: 'req_conc_retry_1',
    }),
    emailService.dispatchReviewRequest(db, env, {
      workspaceId: 'solarcell',
      jobId: 'JOB-CONC-2',
      recipientEmail: 'cust2@example.invalid',
      actorUserId: 'usr_staff',
      requestId: 'req_conc_retry_2',
    }),
  ]);

  assert.equal(sendCalls, 3);
  assert.equal(retryRace.filter(r => !r.deduplicated).length, 1);
  assert.equal(retryRace.filter(r => r.deduplicated).length, 1);
  const reviews2 = await emailService.listReviewRequests(db, 'solarcell', 'JOB-CONC-2');
  assert.equal(reviews2[0].status, 'SENT');
  assert.equal(reviews2[0].attempt_count, 2);
});

test('Thread #11 & #12 regression: concurrent retryEmailDelivery and /reviews/:jobId/retry send once', async () => {
  const db = await setupCommunicationsDb();
  let transportCalls = 0;
  let relayStatus = 400;

  const env: EmailEnv = {
    DB: db,
    EMAIL_RELAY_URL: 'https://relay.example.invalid/v1/emails',
    EMAIL_RELAY_API_KEY: 'relay_secret_key',
    EMAIL_FETCH_OVERRIDE: (async () => {
      transportCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      if (relayStatus !== 200) {
        return new Response('relay fail', { status: relayStatus });
      }
      return new Response(JSON.stringify({ id: `relay_retry_${transportCalls}` }), { status: 200 });
    }) as typeof fetch,
  };

  // 1. Concurrent retryEmailDelivery on a FAILED test email sends once
  const failedEmail = await emailService.sendTestEmail(db, env, {
    workspaceId: 'solarcell',
    toEmail: 'retry-race@example.invalid',
    actorUserId: 'usr_admin',
    requestId: 'req_test_fail',
  });
  assert.equal(failedEmail.delivery.status, 'FAILED');
  assert.equal(transportCalls, 1);

  relayStatus = 200;
  const concurrentRetries = await Promise.all([
    emailService.retryEmailDelivery(db, env, 'solarcell', failedEmail.delivery.id, 'usr_admin', 'req_r1'),
    emailService.retryEmailDelivery(db, env, 'solarcell', failedEmail.delivery.id, 'usr_admin', 'req_r2'),
  ]);
  assert.equal(transportCalls, 2);
  assert.equal(concurrentRetries.filter(r => r.ok).length, 1);
  const loser = concurrentRetries.find(r => !r.ok);
  assert.ok(loser && !loser.ok);
  assert.equal(loser.code, 'INVALID_STATE');

  // 2. Concurrent /deliveries/:deliveryId/retry vs /reviews/:jobId/retry on a FAILED review request sends once
  relayStatus = 400;
  const failedReview = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-RACE-RETRY',
    recipientEmail: 'owner@example.invalid',
    actorUserId: 'usr_staff',
    requestId: 'req_rev_fail',
  });
  assert.equal(failedReview.review_request.status, 'FAILED');
  assert.ok(failedReview.delivery);
  const deliveryId = failedReview.delivery!.id;
  assert.equal(transportCalls, 3);

  relayStatus = 200;
  const [delivRouteRes, reviewRouteRes] = await Promise.all([
    handleCommunications(
      new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${deliveryId}/retry`, {
        method: 'POST',
      }),
      env,
      'solarcell',
      `deliveries/${deliveryId}/retry`,
      'req_route_deliv_retry',
      makeAuth(STAFF_AUTH)
    ),
    handleCommunications(
      new Request('http://localhost/api/v1/workspaces/solarcell/communications/reviews/JOB-RACE-RETRY/retry', {
        method: 'POST',
      }),
      env,
      'solarcell',
      'reviews/JOB-RACE-RETRY/retry',
      'req_route_rev_retry',
      makeAuth(STAFF_AUTH)
    ),
  ]);

  assert.equal(transportCalls, 4);
  const statuses = [delivRouteRes.status, reviewRouteRes.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const [syncedReview] = await emailService.listReviewRequests(db, 'solarcell', 'JOB-RACE-RETRY');
  assert.equal(syncedReview.status, 'SENT');
  assert.equal(syncedReview.attempt_count, 2);
  assert.ok(syncedReview.sent_at);
});

test('Thread #12 regression: retrying REVIEW_REQUEST via /deliveries/:deliveryId/retry syncs review_requests for FAILED, UNCERTAIN, and SENT', async () => {
  const db = await setupCommunicationsDb();
  const env: Env = { DB: db };

  const initial = await emailService.dispatchReviewRequest(db, env, {
    workspaceId: 'solarcell',
    jobId: 'JOB-SYNC-1',
    recipientEmail: 'sync@example.invalid',
    actorUserId: 'usr_staff',
    requestId: 'req_sync_init',
    simulateOutcome: 'FAILED',
  });
  assert.equal(initial.review_request.status, 'FAILED');
  assert.ok(initial.delivery);
  const deliveryId = initial.delivery!.id;

  for (const path of [`deliveries/${deliveryId}/retry`, 'reviews/JOB-SYNC-1/retry']) {
    for (const body of ['{', '[]', '{"simulate_outcome":"invalid"}']) {
      const invalid = await handleCommunications(
        new Request(`http://localhost/api/v1/workspaces/solarcell/communications/${path}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        }),
        env, 'solarcell', path, 'req_invalid_retry', makeAuth(STAFF_AUTH),
      );
      assert.equal(invalid.status, 422);
    }
  }
  const [unmodified] = await emailService.listReviewRequests(db, 'solarcell', 'JOB-SYNC-1');
  assert.equal(unmodified.attempt_count, 1);

  // 1. Retry resulting in FAILED keeps review_requests FAILED and updates last_error & attempt_count
  const retryFailRes = await handleCommunications(
    new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${deliveryId}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ simulate_outcome: 'FAILED' }),
    }),
    env,
    'solarcell',
    `deliveries/${deliveryId}/retry`,
    'req_sync_fail',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(retryFailRes.status, 200);
  const [afterFail] = await emailService.listReviewRequests(db, 'solarcell', 'JOB-SYNC-1');
  assert.equal(afterFail.status, 'FAILED');
  assert.equal(afterFail.attempt_count, 2);
  assert.equal(afterFail.sent_at, null);
  assert.match(afterFail.last_error || '', /550/);

  // 2. Retry resulting in UNCERTAIN sets review_requests to UNCERTAIN + uncertain_reconciliation_needed = 1
  const retryUncertainRes = await handleCommunications(
    new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${deliveryId}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ simulate_outcome: 'UNCERTAIN' }),
    }),
    env,
    'solarcell',
    `deliveries/${deliveryId}/retry`,
    'req_sync_uncertain',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(retryUncertainRes.status, 200);
  const [afterUncertain] = await emailService.listReviewRequests(db, 'solarcell', 'JOB-SYNC-1');
  assert.equal(afterUncertain.status, 'UNCERTAIN');
  assert.equal(afterUncertain.uncertain_reconciliation_needed, 1);
  assert.equal(afterUncertain.attempt_count, 3);
  assert.equal(afterUncertain.sent_at, null);
  assert.match(afterUncertain.last_error || '', /504/);

  // Cannot retry while UNCERTAIN
  const blockedRetry = await handleCommunications(
    new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${deliveryId}/retry`, {
      method: 'POST',
    }),
    env,
    'solarcell',
    `deliveries/${deliveryId}/retry`,
    'req_sync_blocked',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(blockedRetry.status, 409);

  // Reconcile UNCERTAIN -> FAILED, then retry via /deliveries/:deliveryId/retry -> SENT
  const reconciled = await emailService.reconcileReviewRequestStatus(
    db,
    env,
    'solarcell',
    'JOB-SYNC-1',
    'FAILED',
    'usr_admin',
    'req_sync_reconcile'
  );
  assert.equal(reconciled.ok, true);

  const retrySentRes = await handleCommunications(
    new Request(`http://localhost/api/v1/workspaces/solarcell/communications/deliveries/${deliveryId}/retry`, {
      method: 'POST',
    }),
    env,
    'solarcell',
    `deliveries/${deliveryId}/retry`,
    'req_sync_sent',
    makeAuth(STAFF_AUTH)
  );
  assert.equal(retrySentRes.status, 200);
  const [afterSent] = await emailService.listReviewRequests(db, 'solarcell', 'JOB-SYNC-1');
  assert.equal(afterSent.status, 'SENT');
  assert.equal(afterSent.uncertain_reconciliation_needed, 0);
  assert.equal(afterSent.last_error, null);
  assert.equal(afterSent.attempt_count, 4);
  assert.ok(afterSent.sent_at);

  const [afterSentDelivery] = await emailService.listEmailDeliveries(db, 'solarcell', { jobId: 'JOB-SYNC-1' });
  assert.equal(afterSentDelivery.status, 'SENT');
  assert.equal(afterSentDelivery.attempt_count, 4);
});

test('Thread #4/#5/#6/#10 audit: resolveSenderIdentity preserves explicit sender_name without sender_email, and SMTP enforces TLS before AUTH', async () => {
  const db = await setupCommunicationsDb();
  const now = new Date().toISOString();
  await db.exec(`INSERT OR IGNORE INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('cctv', 'CCTV', 'cctv', '${now}', '${now}');`);
  await db.exec(readFileSync(resolve('migrations/0019_settings_providers.sql'), 'utf8'));

  // Simulate admin explicitly saving sender_name = 'CABMS Operations' while clearing sender_email
  await db
    .prepare(
      `UPDATE workspace_provider_configs
       SET sender_name = 'CABMS Operations', sender_email = NULL, version = 2, updated_by_user_id = 'usr_admin', updated_at = ?
       WHERE workspace_id = 'solarcell'`
    )
    .bind(now)
    .run();

  const sender = await emailService.resolveSenderIdentity(db, 'solarcell');
  assert.equal(sender.sender_name, 'CABMS Operations');
  assert.equal(sender.sender_email, 'hello@solarcell-qld.example.invalid');

  // Verify STARTTLS upgrade + re-EHLO happens BEFORE AUTH LOGIN on port 587
  const sentBeforeTls: string[] = [];
  const sentAfterTls: string[] = [];
  let tlsActive = false;
  let capturedConnectOpts: { secureTransport?: string; allowHalfOpen?: boolean } | undefined;

  const makeSocket = (responses: string[], sink: string[]) => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let idx = 0;
    return {
      readable: new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (idx < responses.length) ctrl.enqueue(encoder.encode(responses[idx++]));
          else ctrl.close();
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          sink.push(decoder.decode(chunk).trim());
        },
      }),
      close: async () => undefined,
    };
  };

  const startTlsConnect = (_addr: { hostname: string; port: number }, opts?: { secureTransport?: string; allowHalfOpen?: boolean }) => {
    capturedConnectOpts = opts;
    const preTls = makeSocket(
      [
        '220 smtp.example.invalid ESMTP\r\n',
        '250-smtp.example.invalid\r\n250 STARTTLS\r\n',
        '220 Ready to start TLS\r\n',
      ],
      sentBeforeTls
    );
    return {
      ...preTls,
      startTls: () => {
        tlsActive = true;
        return makeSocket(
          [
            '250-smtp.example.invalid\r\n250 AUTH LOGIN\r\n',
            '334 VXNlcm5hbWU6\r\n',
            '334 UGFzc3dvcmQ6\r\n',
            '235 Authentication successful\r\n',
            '250 OK\r\n',
            '250 OK\r\n',
            '354 End data\r\n',
            '250 Queued\r\n',
            '221 Bye\r\n',
          ],
          sentAfterTls
        );
      },
    };
  };

  const startTlsRes = await emailService.dispatchViaSmtpTcp(
    {},
    { fromName: 'Sender', fromEmail: 'from@example.invalid', toEmail: 'to@example.invalid', subject: 'TLS Test', bodyText: 'Body' },
    { host: 'smtp.example.invalid', port: 587, user: 'smtp-user', pass: 'smtp-secret-pass', useTls: true },
    startTlsConnect
  );
  assert.equal(startTlsRes.status, 'SENT');
  assert.equal(tlsActive, true);
  assert.equal(capturedConnectOpts?.secureTransport, 'starttls');
  assert.deepEqual(sentBeforeTls, ['EHLO cabms.workers.local', 'STARTTLS']);
  assert.equal(sentAfterTls[0], 'EHLO cabms.workers.local');
  assert.equal(sentAfterTls[1], 'AUTH LOGIN');

  // Verify implicit TLS on port 465 uses secureTransport: 'on'
  let implicitOpts: { secureTransport?: string } | undefined;
  const implicitRes = await emailService.dispatchViaSmtpTcp(
    {},
    { fromName: 'Sender', fromEmail: 'from@example.invalid', toEmail: 'to@example.invalid', subject: 'Implicit TLS', bodyText: 'Body' },
    { host: 'smtp.example.invalid', port: 465, user: 'smtp-user', pass: 'smtp-secret-pass', useTls: true },
    (_addr, opts) => {
      implicitOpts = opts;
      return makeSocket(
        [
          '220 smtp.example.invalid ESMTP\r\n',
          '250-smtp.example.invalid\r\n250 AUTH LOGIN\r\n',
          '334 VXNlcm5hbWU6\r\n',
          '334 UGFzc3dvcmQ6\r\n',
          '235 Authentication successful\r\n',
          '250 OK\r\n',
          '250 OK\r\n',
          '354 End data\r\n',
          '250 Queued\r\n',
          '221 Bye\r\n',
        ],
        []
      );
    }
  );
  assert.equal(implicitRes.status, 'SENT');
  assert.equal(implicitOpts?.secureTransport, 'on');
});

test('SMTP honors Reply-To, multipart HTML body, and bounded socket read timeout', async () => {
  const sentChunks: string[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const responses = [
    '220 smtp.example.invalid ESMTP\r\n',
    '250-smtp.example.invalid\r\n250 AUTH LOGIN\r\n',
    '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n',
    '235 Authentication successful\r\n',
    '250 OK\r\n',
    '250 OK\r\n',
    '354 End data\r\n',
    '250 Queued\r\n',
    '221 Bye\r\n',
  ];
  let idx = 0;
  const res = await emailService.dispatchViaSmtpTcp(
    {},
    {
      fromName: 'CABMS',
      fromEmail: 'notifications@chinedigital.com.au',
      replyTo: 'accounts@chinedigital.com.au',
      toEmail: 'to@example.invalid',
      subject: 'HTML + Reply-To',
      bodyText: 'Plain text body',
      bodyHtml: '<p>HTML body</p>',
    },
    { host: 'smtp.example.invalid', port: 465, user: 'smtp-user', pass: 'smtp-pass', useTls: true },
    () => ({
      readable: new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (idx < responses.length) ctrl.enqueue(encoder.encode(responses[idx++]));
          else ctrl.close();
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) { sentChunks.push(decoder.decode(chunk)); },
      }),
      close: async () => undefined,
    })
  );
  assert.equal(res.status, 'SENT');
  const fullData = sentChunks.join('');
  assert.ok(fullData.includes('Reply-To: <accounts@chinedigital.com.au>'), 'Expected Reply-To header');
  assert.ok(fullData.includes('multipart/alternative'), 'Expected multipart/alternative for HTML');
  assert.ok(fullData.includes('<p>HTML body</p>'), 'Expected HTML part in SMTP DATA');
});

test('SMTP encodes verified PDF attachments as MIME multipart/mixed with bounded base64 lines', async () => {
  const sentChunks: string[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const responses = [
    '220 smtp.example.invalid ESMTP\r\n', '250 AUTH LOGIN\r\n', '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n', '235 Authentication successful\r\n', '250 OK\r\n',
    '250 OK\r\n', '354 End data\r\n', '250 Queued\r\n', '221 Bye\r\n',
  ];
  let idx = 0;
  const pdfBytes = new Uint8Array([...encoder.encode('%PDF-1.7\n'), 0, 255, 128, 42]);
  const expectedBase64 = btoa(Array.from(pdfBytes, byte => String.fromCharCode(byte)).join(''));
  const res = await emailService.dispatchViaSmtpTcp(
    {},
    {
      fromName: 'CABMS', fromEmail: 'notifications@chinedigital.com.au', toEmail: 'to@example.invalid',
      subject: 'Certificate attachment', bodyText: 'Certificate attached', bodyHtml: '<p>Certificate attached</p>',
      attachments: [{ filename: 'certificate-123.pdf', contentType: 'application/pdf', bytes: pdfBytes }],
    },
    { host: 'smtp.example.invalid', port: 465, user: 'smtp-user', pass: 'smtp-pass', useTls: true },
    () => ({
      readable: new ReadableStream<Uint8Array>({ pull(ctrl) { if (idx < responses.length) ctrl.enqueue(encoder.encode(responses[idx++])); else ctrl.close(); } }),
      writable: new WritableStream<Uint8Array>({ write(chunk) { sentChunks.push(decoder.decode(chunk)); } }),
      close: async () => undefined,
    })
  );
  assert.equal(res.status, 'SENT');
  const fullData = sentChunks.join('');
  assert.match(fullData, /Content-Type: multipart\/mixed; boundary="cabms_mix_[a-f0-9]+"/);
  assert.match(fullData, /Content-Type: multipart\/alternative; boundary="cabms_alt_[a-f0-9]+"/);
  assert.ok(fullData.includes('Content-Disposition: attachment; filename="certificate-123.pdf"'));
  assert.ok(fullData.includes('Content-Type: application/pdf; name="certificate-123.pdf"'));
  assert.ok(fullData.includes(expectedBase64), 'the complete PDF byte payload should be base64-encoded into SMTP DATA');
  const attachmentPart = fullData.split('Content-Disposition: attachment; filename="certificate-123.pdf"')[1];
  assert.ok(attachmentPart?.includes(expectedBase64));
  const encodedAttachment = attachmentPart?.split('\r\n\r\n')[1]?.split('\r\n--')[0] ?? '';
  assert.ok(encodedAttachment.split('\r\n').every(line => line.length <= 76), 'MIME base64 lines must not exceed 76 characters');
  assert.ok(fullData.includes('<p>Certificate attached</p>'), 'HTML body remains nested inside the multipart attachment message');
});

test('SMTP final DATA replies require complete lines and preserve definite rejection', async () => {
  const prefix=['220 Ready\r\n','250 AUTH LOGIN\r\n','334 User\r\n','334 Pass\r\n','235 OK\r\n','250 OK\r\n','250 OK\r\n','354 Go\r\n'];
  for (const [chunks, expected] of [
    [['250 Accepted\r\n','221 Bye\r\n'],'SENT'],
    [['550 Rejected\r\n','221 Bye\r\n'],'FAILED'],
    [[], 'UNCERTAIN'],
    [['250 Accepted\r'], 'UNCERTAIN'],
    [['250 '], 'UNCERTAIN'],
  ] as Array<[string[], 'SENT'|'FAILED'|'UNCERTAIN']>) {
    let i=0;const all=[...prefix,...chunks], enc=new TextEncoder();
    const result=await emailService.dispatchViaSmtpTcp({},
      {fromName:'Fixture',fromEmail:'from@example.invalid',toEmail:'to@example.invalid',subject:'Synthetic',bodyText:'Fixture'},
      {host:'smtp.example.invalid',port:465,user:'fixture',pass:'fixture',useTls:true},
      ()=>({readable:new ReadableStream<Uint8Array>({pull(c){if(i<all.length)c.enqueue(enc.encode(all[i++]));else c.close()}}),writable:new WritableStream<Uint8Array>({write(){}}),close:async()=>{}}));
    assert.equal(result.status,expected,`final reply ${JSON.stringify(chunks)}`);
  }
});

test('SMTP transport resolves host and Worker environment password independently of legacy D1 secret', async () => {
  const db=await setupCommunicationsDb();const now=new Date().toISOString();
  await db.prepare("INSERT OR IGNORE INTO workspaces (id,name,slug,created_at,updated_at) VALUES ('cctv','CCTV','cctv',?,?)").bind(now,now).run();
  await db.exec(readFileSync(resolve('migrations/0019_settings_providers.sql'),'utf8'));
  await db.prepare('DELETE FROM workspace_provider_configs WHERE workspace_id=?').bind('solarcell').run();
  await db.prepare(`INSERT INTO workspace_provider_configs(workspace_id,sender_name,sender_email,smtp_host,smtp_port,smtp_username,smtp_use_tls,smtp_transport_mode,version,updated_at,updated_by_user_id) VALUES('solarcell','Fixture','from@example.invalid','old.example.invalid',465,'fixture',1,'smtp_relay',1,?,'usr_admin')`).bind(now).run();
  await db.prepare(`INSERT INTO workspace_provider_secrets(workspace_id,secret_key,secret_value,updated_at,updated_by_user_id) VALUES('solarcell','smtp_secret','old-secret',?,'usr_admin')`).bind(now).run();
  let changed=false;const wrapper=new Proxy(db,{get(target,key,receiver){
    if(key==='prepare')return (sql:string)=>{
      const stmt=target.prepare(sql);
      if(!/FROM workspace_provider_configs(?:\s| c)/.test(sql)||!/smtp_host/.test(sql))return stmt;
      return {bind(...args:unknown[]){const bound=stmt.bind(...args as any);return {async first(){const row=await bound.first();changed=true;await target.prepare(`UPDATE workspace_provider_secrets SET secret_value='' WHERE workspace_id='solarcell' AND secret_key='smtp_secret'`).run();return row}}}};
    };
    const value=Reflect.get(target,key,receiver);return typeof value==='function'?value.bind(target):value;
  }});
  const status=await emailService.getWorkspaceTransportStatus(wrapper as typeof db,'solarcell',{DB:wrapper as typeof db,SMTP_PASS:'worker-env-password'});assert.equal(changed,true);assert.equal(status.mode,'SMTP_TCP','SMTP remains configured from Worker env after legacy D1 secret changes');
  const replies=['220 Ready\r\n','250 AUTH LOGIN\r\n','334 User\r\n','334 Pass\r\n','235 OK\r\n','250 OK\r\n','250 OK\r\n','354 Go\r\n','250 Accepted\r\n','221 Bye\r\n'];let i=0;const writes:string[]=[],enc=new TextEncoder(),dec=new TextDecoder();
  const sent=await emailService.dispatchViaSmtpTcp({}, {fromName:'Fixture',fromEmail:'from@example.invalid',toEmail:'to@example.invalid',subject:'Synthetic',bodyText:'Fixture'}, {host:'smtp.example.invalid',port:465,user:'fixture',pass:'  spaced  ',useTls:true},()=>({readable:new ReadableStream<Uint8Array>({pull(c){if(i<replies.length)c.enqueue(enc.encode(replies[i++]));else c.close()}}),writable:new WritableStream<Uint8Array>({write(x){writes.push(dec.decode(x))}}),close:async()=>{}}));
  assert.equal(sent.status,'SENT');assert.equal(writes[3],`${btoa('  spaced  ')}\r\n`,'SMTP password whitespace must be preserved');
});

test('failed pre-dispatch retry preparation restores retryable delivery and review together', async () => {
 const db=await setupCommunicationsDb();const env:EmailEnv={DB:db};
 const initial=await emailService.sendTestEmail(db,env,{workspaceId:'solarcell',toEmail:'retry@example.invalid',actorUserId:'usr_admin',requestId:'retry-prep',simulateOutcome:'FAILED'});assert.equal(initial.delivery.status,'FAILED');
 const review=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-RETRY-PREP',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'review-prep',simulateOutcome:'FAILED'});assert.equal(review.review_request.status,'FAILED');assert.ok(review.delivery);
 await db.exec("CREATE TRIGGER synthetic_fail_retry_audit BEFORE INSERT ON email_delivery_audit_events WHEN NEW.event_type='EMAIL_RETRIED' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END;");
 await assert.rejects(emailService.retryEmailDelivery(db,env,'solarcell',initial.delivery.id,'usr_admin','retry-attempt'));
 assert.equal(await db.prepare('SELECT status FROM email_deliveries WHERE id=?').bind(initial.delivery.id).first('status'),'FAILED');
 await assert.rejects(emailService.retryEmailDelivery(db,env,'solarcell',review.delivery!.id,'usr_admin','review-retry-attempt'));
 assert.equal(await db.prepare('SELECT status FROM email_deliveries WHERE id=?').bind(review.delivery!.id).first('status'),'FAILED');
 assert.equal(await db.prepare('SELECT status FROM review_requests WHERE job_id=?').bind('JOB-RETRY-PREP').first('status'),'FAILED');
 await db.exec('DROP TRIGGER synthetic_fail_retry_audit');const retry=await emailService.retryEmailDelivery(db,env,'solarcell',initial.delivery.id,'usr_admin','retry-after-failure');assert.equal(retry.ok,true);
});

test('legacy review links a delivery and never resends after accepted email audit failure', async () => {
 const db=await setupCommunicationsDb(); const env:EmailEnv={DB:db};
 await db.exec("CREATE TRIGGER synthetic_fail_sent_audit BEFORE INSERT ON email_delivery_audit_events WHEN NEW.event_type='EMAIL_SENT' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END;");
 const input={workspaceId:'solarcell',jobId:'JOB-REVIEW-AUDIT',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'review-audit',simulateOutcome:'SENT' as const};
 await assert.rejects(emailService.dispatchReviewRequest(db,env,input));
 const review=await db.prepare('SELECT status,delivery_id FROM review_requests WHERE workspace_id=? AND job_id=?').bind('solarcell',input.jobId).first<{status:string;delivery_id:string|null}>();
 assert.equal(review?.status,'SENT'); assert.ok(review?.delivery_id);
 assert.equal(await db.prepare('SELECT status FROM email_deliveries WHERE id=?').bind(review!.delivery_id).first('status'),'SENT');
 await db.exec('DROP TRIGGER synthetic_fail_sent_audit');
 const again=await emailService.dispatchReviewRequest(db,env,{...input,requestId:'review-audit-retry'});
 assert.equal(again.deduplicated,true);
 const count=await db.prepare("SELECT COUNT(*) AS n FROM email_deliveries WHERE workspace_id=? AND category='REVIEW_REQUEST' AND job_id=?").bind('solarcell',input.jobId).first<{n:number}>(); assert.equal(count?.n,1);
});

test('legacy review replay recovers a durable sent receipt after interruption',async()=>{
 const db=await setupCommunicationsDb();const env:EmailEnv={DB:db};const first=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-REVIEW-RECOVER',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'review-recover',simulateOutcome:'SENT'});
 assert.ok(first.delivery);await db.prepare("UPDATE review_requests SET status='PENDING',sent_at=NULL WHERE workspace_id=? AND job_id=?").bind('solarcell','JOB-REVIEW-RECOVER').run();
 const replay=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-REVIEW-RECOVER',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'review-recover-again',simulateOutcome:'SENT'});
 assert.equal(replay.deduplicated,true);assert.equal(replay.review_request.status,'SENT');assert.equal(replay.review_request.delivery_id,first.delivery.id);
 assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM email_deliveries WHERE category='REVIEW_REQUEST' AND job_id=?").bind('JOB-REVIEW-RECOVER').first('n'),1);
});

test('interrupted review claims recover conclusive receipts and quarantine ambiguous receipts without resending',async()=>{
 const db=await setupCommunicationsDb();const env:EmailEnv={DB:db};
 for(const [jobId,receiptStatus,expected] of [['JOB-INT-FAILED','FAILED','FAILED'],['JOB-INT-UNCERTAIN','UNCERTAIN','UNCERTAIN']] as const){
  const first=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId,recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:`first-${jobId}`,simulateOutcome:receiptStatus});
  assert.ok(first.delivery);await db.prepare("UPDATE review_requests SET status='PENDING',attempt_count=0,updated_at='2020-01-01T00:00:00.000Z' WHERE workspace_id='solarcell' AND job_id=?").bind(jobId).run();
  const replay=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId,recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:`replay-${jobId}`,simulateOutcome:'SENT'});
  assert.equal(replay.deduplicated,true);assert.equal(replay.review_request.status,expected);assert.equal(replay.review_request.attempt_count,1);
  assert.equal(await db.prepare('SELECT COUNT(*) FROM email_deliveries WHERE workspace_id=? AND job_id=? AND category=\'REVIEW_REQUEST\'').bind('solarcell',jobId).first('COUNT(*)'),1,'recovery never creates a replacement delivery');
 }
 const missing=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-INT-MISSING',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'first-missing',simulateOutcome:'SENT'});
 await db.prepare("UPDATE review_requests SET status='PENDING',attempt_count=0,delivery_id=NULL,updated_at='2020-01-01T00:00:00.000Z' WHERE workspace_id='solarcell' AND job_id='JOB-INT-MISSING'").run();
 const recovered=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-INT-MISSING',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'replay-missing',simulateOutcome:'SENT'});
 assert.ok(missing.delivery);assert.equal(recovered.review_request.status,'UNCERTAIN','missing linked receipt is ambiguous');
 assert.equal(await db.prepare("SELECT COUNT(*) FROM email_delivery_audit_events WHERE workspace_id='solarcell' AND event_type='REVIEW_RECONCILED' AND delivery_id IS NULL").first('COUNT(*)'),1);
});

test('review reconciliation is fenced by the observed attempt even when delivery ID is reused',async()=>{
 const db=await setupCommunicationsDb();const env:EmailEnv={DB:db};
 const first=await emailService.dispatchReviewRequest(db,env,{workspaceId:'solarcell',jobId:'JOB-ATTEMPT-FENCE',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'attempt-first',simulateOutcome:'UNCERTAIN'});assert.ok(first.delivery);
 const oldBatch=db.batch.bind(db);let advanced=false;(db as any).batch=async(statements:any[])=>{if(!advanced){advanced=true;await db.prepare("UPDATE review_requests SET attempt_count=attempt_count+1 WHERE workspace_id='solarcell' AND job_id='JOB-ATTEMPT-FENCE' AND status='UNCERTAIN'").run()}return oldBatch(statements)};
 const result=await emailService.reconcileReviewRequestStatus(db,env,'solarcell','JOB-ATTEMPT-FENCE','SENT','usr_admin','attempt-stale-reconcile');(db as any).batch=oldBatch;
 assert.equal(advanced,true);assert.equal(result.ok,false,'stale observation cannot reconcile a later attempt on the same delivery');
 assert.equal(await db.prepare("SELECT status FROM review_requests WHERE job_id='JOB-ATTEMPT-FENCE'").first('status'),'UNCERTAIN');
 assert.equal(await db.prepare("SELECT status FROM email_deliveries WHERE id=?").bind(first.delivery!.id).first('status'),'UNCERTAIN');
 assert.equal(await db.prepare("SELECT COUNT(*) FROM email_delivery_audit_events WHERE request_id='attempt-stale-reconcile'").first('COUNT(*)'),0);
});

test('an unexpected retry transport exception cannot make a review retryable again',async()=>{
 const db=await setupCommunicationsDb();const sandbox:EmailEnv={DB:db};const initial=await emailService.dispatchReviewRequest(db,sandbox,{workspaceId:'solarcell',jobId:'JOB-RETRY-UNCERTAIN',recipientEmail:'review@example.invalid',actorUserId:'usr_admin',requestId:'retry-uncertain-create',simulateOutcome:'FAILED'});assert.equal(initial.review_request.status,'FAILED');assert.ok(initial.delivery);
 const env:EmailEnv={DB:db,EMAIL_RELAY_URL:'https://relay.example.invalid/send',EMAIL_RELAY_API_KEY:'test',get EMAIL_FETCH_OVERRIDE():typeof fetch {throw new Error('Synthetic unexpected transport exception')}};
 await assert.rejects(emailService.retryEmailDelivery(db,env,'solarcell',initial.delivery!.id,'usr_admin','retry-uncertain'));
 assert.equal(await db.prepare('SELECT status FROM email_deliveries WHERE id=?').bind(initial.delivery!.id).first('status'),'UNCERTAIN');
 const review=await db.prepare('SELECT status,uncertain_reconciliation_needed FROM review_requests WHERE job_id=?').bind('JOB-RETRY-UNCERTAIN').first<{status:string;uncertain_reconciliation_needed:number}>();assert.equal(review?.status,'UNCERTAIN');assert.equal(review?.uncertain_reconciliation_needed,1);
 assert.equal((await emailService.retryEmailDelivery(db,env,'solarcell',initial.delivery!.id,'usr_admin','retry-again')).ok,false);
});
