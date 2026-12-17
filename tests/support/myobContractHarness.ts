import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { createFirebaseFixture } from './firebaseTokens.ts';
import { installG01TestAuthFixtures } from './g01SyntheticFixtures.ts';
import { FakeMyobProvider } from './fakeMyobProvider.ts';

const req = createRequire(import.meta.url);
const wranglerDir = req.resolve('wrangler');
const { Miniflare, Response: MfResponse } = createRequire(wranglerDir)('miniflare');

export interface ContractHarnessOptions {
  allowSandboxWrites?: boolean;
  enableSalesScope?: boolean;
  companyGuid?: string;
}

export async function createMyobContractHarness(options: ContractHarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-contract-'));
  const outfile = join(dir, 'worker.mjs');
  await build({
    entryPoints: [resolve('tests/support/myobContractWorker.ts')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*', 'cloudflare:*'],
  });
  const workerCode = readFileSync(outfile, 'utf8');

  const companyGuid = options.companyGuid ?? 'ed1538a2-94c4-4188-81c6-c21ee5bff73c';
  const clientId = 'fixture-client-id';
  const clientSecret = 'fixture-client-secret';
  const companyFileToken = 'fixture-cf-token';
  const secret = randomUUID();
  const fixture = await createFirebaseFixture();
  const fakeMyob = new FakeMyobProvider({
    companyGuid,
    clientId,
    clientSecret,
    companyFileToken,
    enableSalesScope: options.enableSalesScope,
  });
  const unexpectedOutboundCalls: string[] = [];

  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'cabms-contract-worker',
          compatibilityDate: '2026-10-28',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'worker.mjs',
            modules: {
              'worker.mjs': {
                type: 'esm',
                contents: workerCode,
              },
            },
          },
          env: {
            DB: { type: 'd1', id: 'myob-contract-db' },
            PRIVATE_EVIDENCE: { type: 'r2', name: 'myob-contract-r2' },
            ENVIRONMENT: { type: 'text', value: 'test' },
            FIREBASE_PROJECT_ID: { type: 'text', value: 'cabms-test' },
            TEST_SECRET: { type: 'text', value: secret },
            TEST_CLOCK_BASE_MS: { type: 'text', value: String(Date.now()) },
            MYOB_ACCOUNTING_MODE: { type: 'text', value: 'sandbox' },
            MYOB_SANDBOX_WORKSPACE: { type: 'text', value: 'solarcell' },
            MYOB_SANDBOX_COMPANY_GUID: { type: 'text', value: companyGuid },
            MYOB_CLIENT_ID: { type: 'text', value: clientId },
            MYOB_CLIENT_SECRET: { type: 'text', value: clientSecret },
            MYOB_COMPANY_FILE_TOKEN: { type: 'text', value: companyFileToken },
            MYOB_CALLBACK_URI: { type: 'text', value: 'https://cabms.test/oauth/myob' },
            MYOB_TOKEN_ENCRYPTION_KEY: { type: 'text', value: 'ab'.repeat(32) },
            MYOB_SANDBOX_APPROVED_WRITES: { type: 'text', value: options.allowSandboxWrites ? 'true' : 'false' },
            MYOB_SANDBOX_APPROVED_SALES_SCOPE: { type: 'text', value: options.enableSalesScope ? 'true' : 'false' },
            MYOB_SANDBOX_TEST_INVOICE_JOB_IDS: { type: 'text', value: options.allowSandboxWrites ? 'JOB-INV-1' : '' },
            MYOB_SANDBOX_TEST_CUSTOMER_IDS: { type: 'text', value: 'CUST-ALLOWED,CUST-FOREIGN,CUST-COLLISION,CUST-CONFLICT-OWNER' },
          },
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            async handler(request: Request) {
              const url = new URL(request.url);
              if (url.href === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
                return new MfResponse(JSON.stringify(fixture.jwks()), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=0' },
                });
              }
              if (url.origin === 'https://secure.myob.com' || url.origin === 'https://api.myob.com') {
                const bodyText = request.body ? await request.text() : '';
                const res = await fakeMyob.handle(url, request.method, request.headers, bodyText);
                const resBody = await res.text();
                return new MfResponse(resBody || null, {
                  status: res.status,
                  headers: Object.fromEntries(res.headers.entries()),
                });
              }
              unexpectedOutboundCalls.push(`${request.method} ${url.href}`);
              return new MfResponse('Unexpected outbound host blocked', { status: 502 });
            },
          },
        },
      },
    ],
  });

  try {
    const db = (await mf.getD1Database('DB')) as D1Database;
    for (const m of loadVerifiedMigrations()) {
      const cleaned = new TextDecoder()
        .decode(m.bytes)
        .replace(/--.*$/gm, '')
        .replace(/\r?\n/g, ' ')
        .trim();
      if (cleaned) await db.exec(cleaned);
    }
    await installG01TestAuthFixtures(db);

    return {
      mf,
      db,
    fixture,
    fakeMyob,
    secret,
    companyGuid,
    unexpectedOutboundCalls,
    async fetch(path: string, bearer: string, data?: object) {
      return mf.dispatchFetch(`http://localhost${path}`, {
        method: data ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          'X-Fixture-Secret': secret,
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    },
    async advanceClock(deltaMs: number) {
      const res = await mf.dispatchFetch('http://localhost/__test/advance-clock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Fixture-Secret': secret },
        body: JSON.stringify({ deltaMs }),
      });
      return res.json() as Promise<{ nowMs: number }>;
    },
    async close() {
      await mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  } catch (err) {
    await mf.dispose();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
