import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import {
  assertSandboxSettings, hasControlOrCrlf, MYOB_SHARED_SANDBOX_04_GUID, MyobError, normalizeGuid,
  type MyobSandboxSettings,
} from '../../backend/modules/accounting/myob/security.ts';

const req = createRequire(import.meta.url);
const { Miniflare } = createRequire(req.resolve('wrangler'))('miniflare');

const RECEIPT_PATH = resolve('.myob-preflight-receipt.json');
const ENV_DEV_PATH = resolve('.env.dev');

function loadEnvDev(): Record<string, string> {
  if (!existsSync(ENV_DEV_PATH)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(ENV_DEV_PATH, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

async function main() {
  if (process.env.CABMS_MYOB_PREFLIGHT_CONFIRM !== '1') {
    throw new Error('Preflight blocked: set CABMS_MYOB_PREFLIGHT_CONFIRM=1 to run.');
  }
  if (existsSync(RECEIPT_PATH)) {
    throw new Error('Preflight blocked: one-shot receipt already exists.');
  }
  const fileEnv = loadEnvDev();
  const getVar = (k: string) => process.env[k] ?? fileEnv[k] ?? '';
  if (getVar('ENVIRONMENT') !== 'development' || getVar('MYOB_ACCOUNTING_MODE') !== 'sandbox') {
    throw new Error('Preflight blocked: requires ENVIRONMENT=development and MYOB_ACCOUNTING_MODE=sandbox.');
  }
  if (normalizeGuid(getVar('MYOB_SANDBOX_COMPANY_GUID')) !== MYOB_SHARED_SANDBOX_04_GUID) {
    throw new Error('Preflight blocked: MYOB_SANDBOX_COMPANY_GUID must match Shared Sandbox 04.');
  }
  const settings: MyobSandboxSettings = {
    workspaceId: getVar('MYOB_SANDBOX_WORKSPACE') || 'solarcell',
    companyGuid: getVar('MYOB_SANDBOX_COMPANY_GUID'),
    forbiddenGuid: getVar('MYOB_FORBIDDEN_PRODUCTION_GUID') || undefined,
    clientId: getVar('MYOB_CLIENT_ID'),
    clientSecret: getVar('MYOB_CLIENT_SECRET'),
    redirectUri: getVar('MYOB_CALLBACK_URI'),
    enableSalesScope: getVar('MYOB_SANDBOX_APPROVED_SALES_SCOPE') === 'true',
    allowSandboxWrites: false,
    approvedCustomerIds: new Set<string>(),
    companyFileToken: getVar('MYOB_COMPANY_FILE_TOKEN') || undefined,
  };
  assertSandboxSettings(settings);
  if (hasControlOrCrlf(settings.clientId) || hasControlOrCrlf(settings.clientSecret) ||
      (settings.companyFileToken !== undefined && hasControlOrCrlf(settings.companyFileToken))) {
    throw new MyobError('INVALID_REQUEST', undefined, undefined, 'local_exception', undefined, undefined, 'invalid_header');
  }

  const dir = mkdtempSync(join(tmpdir(), 'cabms-myob-preflight-'));
  try {
    const securityPath = resolve('backend/modules/accounting/myob/security.ts').replaceAll('\\', '/');
    const transportPath = resolve('backend/modules/accounting/myob/transport.ts').replaceAll('\\', '/');
    const workerEntry = join(dir, 'worker.ts');
    writeFileSync(workerEntry, `
import { MyobError, requestTokens, type MyobSandboxSettings } from ${JSON.stringify(securityPath)};
import { SandboxMyobTransport } from ${JSON.stringify(transportPath)};

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    const payload = await request.json() as { settings: Omit<MyobSandboxSettings, 'approvedCustomerIds'> };
    const settings: MyobSandboxSettings = { ...payload.settings, allowSandboxWrites: false, approvedCustomerIds: new Set() };
    const started = Date.now();
    if (url.pathname === '/probe-a') {
      try {
        await requestTokens(settings, { code: 'synthetic-invalid-preflight-code' }, globalThis.fetch, Date.now());
        return Response.json({ probe: 'A', unexpected_ok: true, duration_ms: Date.now() - started });
      } catch (error) {
        if (error instanceof MyobError) {
          return Response.json({
            probe: 'A',
            error_code: error.code,
            upstream_status: error.upstreamStatus,
            failure_kind: error.failureKind,
            exception_hint: error.exceptionHint,
            duration_ms: Date.now() - started,
          });
        }
        return Response.json({ probe: 'A', error_code: 'INTERNAL_ERROR', failure_kind: 'local_exception', duration_ms: Date.now() - started });
      }
    }
    if (url.pathname === '/probe-b') {
      const transport = new SandboxMyobTransport(settings, async () => 'synthetic-invalid-bearer-token', globalThis.fetch);
      try {
        const status = await transport.verifyCustomerAccess(settings.workspaceId);
        return Response.json({ probe: 'B', upstream_status: status, duration_ms: Date.now() - started });
      } catch (error) {
        if (error instanceof MyobError) {
          return Response.json({
            probe: 'B',
            error_code: error.code,
            upstream_status: error.upstreamStatus,
            failure_kind: error.failureKind,
            exception_hint: error.exceptionHint,
            duration_ms: Date.now() - started,
          });
        }
        return Response.json({ probe: 'B', error_code: 'INTERNAL_ERROR', failure_kind: 'local_exception', duration_ms: Date.now() - started });
      }
    }
    return new Response('not found', { status: 404 });
  },
};
`);
    const outfile = join(dir, 'worker.mjs');
    await build({
      entryPoints: [workerEntry],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'browser'],
      external: ['node:*', 'cloudflare:*'],
    });
    const workerCode = readFileSync(outfile, 'utf8');
    const mf = new Miniflare({
      workers: [{
        config: {
          name: 'myob-preflight',
          compatibilityDate: '2026-10-28',
          compatibilityFlags: ['nodejs_compat'],
          manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { contents: workerCode, type: 'esm' } } },
        },
      }],
    });
    try {
      const runId = `preflight_${randomUUID()}`;
      writeFileSync(RECEIPT_PATH, JSON.stringify({ run_id: runId, started_at: new Date().toISOString() }));
      const body = JSON.stringify({ settings: { ...settings, approvedCustomerIds: undefined } });
      const probeA = await (await mf.dispatchFetch('http://localhost/probe-a', { method: 'POST', body })).json();
      const probeB = await (await mf.dispatchFetch('http://localhost/probe-b', { method: 'POST', body })).json();
      console.log(JSON.stringify({ run_id: runId, max_requests: 2, writes_enabled: false, probe_a: probeA, probe_b: probeB }));
    } finally {
      await mf.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.log(JSON.stringify({
    ok: false,
    error_code: error instanceof MyobError ? error.code : 'PREFLIGHT_BLOCKED',
    failure_kind: error instanceof MyobError ? error.failureKind : 'local_exception',
    exception_hint: error instanceof MyobError ? error.exceptionHint : undefined,
  }));
  process.exitCode = 1;
});
