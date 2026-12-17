/**
 * Local operator adapter for a remote Cloudflare D1 binding.
 * Runs a short-lived local Wrangler Worker; it is not a deployed application route.
 * Dry-run is the default. No remote invocation is made by importing this module.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { SignedProtectedAdminPairManifest } from './approvalManifest.ts';

export type CloudPairMode = 'dry-run' | 'apply' | 'reconcile';
export interface CloudPairInput {
  environment: string;
  accountId: string;
  databaseName: string;
  databaseId: string;
  firebaseProjectId: string;
  operatorUid: string;
  manifestPath: string;
  trustedKeyId: string;
  trustedPublicKeyPath: string;
  mode: CloudPairMode;
  confirmedTarget?: string;
}

export function parseProtectedPairCloudArgs(args: readonly string[]): CloudPairInput {
  const values = new Map<string, string>();
  let mode: CloudPairMode = 'dry-run';
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--dry-run' || arg === '--apply' || arg === '--reconcile') {
      if (values.has('--mode')) throw new Error('Conflicting protected-pair operation modes');
      mode = arg === '--dry-run' ? 'dry-run' : arg.slice(2) as CloudPairMode;
      values.set('--mode', mode);
      continue;
    }
    if (!arg.startsWith('--') || index + 1 >= args.length || args[index + 1].startsWith('--')) throw new Error('Malformed protected-pair cloud arguments');
    if (values.has(arg)) throw new Error(`Duplicate argument ${arg}`);
    values.set(arg, args[++index]);
  }
  const required = ['--environment','--account-id','--database-name','--database-id','--firebase-project-id','--operator-uid','--manifest','--trusted-key-id','--trusted-public-key'];
  for (const name of required) if (!values.get(name)?.trim()) throw new Error(`Missing required argument ${name}`);
  const target = `${values.get('--environment')}/${values.get('--account-id')}/${values.get('--database-id')}/${values.get('--firebase-project-id')}`;
  const confirmedTarget = values.get('--confirm-target');
  if (mode === 'apply' && confirmedTarget !== target) throw new Error(`Apply requires --confirm-target ${target}`);
  if (mode !== 'apply' && confirmedTarget) throw new Error('--confirm-target is valid only with --apply');
  const environment = values.get('--environment')!;
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(environment)) throw new Error('Invalid environment label');
  for (const [name, value] of [['account ID', values.get('--account-id')!], ['database name', values.get('--database-name')!], ['database ID', values.get('--database-id')!], ['Firebase project ID', values.get('--firebase-project-id')!]]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(value)) throw new Error(`Invalid ${name}`);
  }
  return { environment, accountId: values.get('--account-id')!, databaseName: values.get('--database-name')!, databaseId: values.get('--database-id')!,
    firebaseProjectId: values.get('--firebase-project-id')!, operatorUid: values.get('--operator-uid')!, manifestPath: values.get('--manifest')!,
    trustedKeyId: values.get('--trusted-key-id')!, trustedPublicKeyPath: values.get('--trusted-public-key')!, mode, confirmedTarget };
}

export function buildCloudPairWranglerConfig(input: CloudPairInput, options: {main:string; secret:string; host:string}): Record<string, unknown> {
  if (!input.environment || !input.databaseId || !input.firebaseProjectId || !options.secret || !options.host) throw new Error('PAIR_CLOUD_TARGET_REQUIRED');
  return {
    name: `cabms-pair-operator-${input.environment}`,
    main: options.main,
    compatibility_date: '2026-12-15',
    compatibility_flags: ['nodejs_compat'],
    account_id: input.accountId,
    d1_databases: [{ binding: 'DB', database_name: input.databaseName, database_id: input.databaseId, remote: true }],
    vars: {
      PAIR_ENVIRONMENT: input.environment,
      PAIR_ACCOUNT_ID: input.accountId,
      PAIR_DATABASE_ID: input.databaseId,
      FIREBASE_PROJECT_ID: input.firebaseProjectId,
      OPERATOR_SECRET: options.secret,
      OPERATOR_HOST: options.host,
    },
  };
}

export async function removeCloudPairScratchWithRetry(
  scratchPath: string,
  tempRootPath: string,
  remove: (path: string, options: { recursive: boolean; force: boolean }) => void = rmSync,
  pause: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolvePause => setTimeout(resolvePause, milliseconds)),
): Promise<void> {
  const tempRoot = realpathSync(tempRootPath);
  const real = realpathSync(scratchPath);
  const relativePath = relative(tempRoot, real);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath) ||
      !basename(real).startsWith('cabms-pair-cloud-')) throw new Error('PAIR_OPERATOR_TEMP_TARGET_CHECK_FAILED');
  for (let attempt = 0; ; attempt++) {
    try {
      remove(real, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt >= 7) throw error;
      await pause(100 * (attempt + 1));
    }
  }
}

export async function runProtectedAdminPairCloud(args: readonly string[]): Promise<Record<string, unknown>> {
  const input = parseProtectedPairCloudArgs(args);
  const signed = JSON.parse(readFileSync(input.manifestPath, 'utf8')) as SignedProtectedAdminPairManifest;
  if (signed.signing_key_id !== input.trustedKeyId) throw new Error('Manifest signing key ID does not match trusted key selection');
  if (signed.manifest.target_id !== input.databaseId || signed.manifest.firebase_project_id !== input.firebaseProjectId) throw new Error('Manifest target does not match explicitly selected D1/Firebase target');
  const trustedPublicKey = readFileSync(input.trustedPublicKeyPath, 'utf8');

  const tempRoot = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(tempRoot, 'cabms-pair-cloud-'));
  const secret = randomBytes(32).toString('base64url');
  let worker: ChildProcess | undefined;
  let diagnostics = '';
  try {
    const port = await unusedPort();
    const host = `127.0.0.1:${port}`;
    const configPath = join(scratch, 'wrangler.json');
    const main = fileURLToPath(new URL('./cloudProtectedAdminPairWorker.ts', import.meta.url));
    writeFileSync(configPath, JSON.stringify(buildCloudPairWranglerConfig(input, { main, secret, host })), { mode: 0o600, flag: 'wx' });
    const require = createRequire(import.meta.url);
    const wranglerPackage = require.resolve('wrangler/package.json');
    const wranglerCli = join(dirname(wranglerPackage), 'bin', 'wrangler.js');
    worker = spawn(process.execPath, [wranglerCli, 'dev', '--config', configPath, '--ip', '127.0.0.1', '--port', String(port), '--log-level', 'error'],
      { cwd: resolve(dirname(fileURLToPath(import.meta.url)), '../..'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const capture = (chunk: unknown) => { diagnostics = (diagnostics + String(chunk).replaceAll(secret, '[redacted]')).slice(-3000); };
    worker.stdout?.on('data', capture);
    worker.stderr?.on('data', capture);
    const base = `http://${host}`;
    await waitUntilReady(worker, base, diagnosticsRef => { diagnostics = diagnosticsRef; });
    const response = await fetch(`${base}/operate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', host },
      body: JSON.stringify({ mode: input.mode, confirmedTarget: input.confirmedTarget, operatorUid: input.operatorUid,
        signed, trustedKeyId: input.trustedKeyId, trustedPublicKey }),
    });
    const result = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `PAIR_OPERATOR_HTTP_${response.status}`);
    return result;
  } finally {
    if (worker) await stopWorker(worker);
    const real = realpathSync(scratch);
    const relative = resolve(real).startsWith(resolve(tempRoot) + sep) ? real.slice(resolve(tempRoot).length + 1) : '';
    if (!relative || relative.startsWith(`..${sep}`) || !real.startsWith(join(tempRoot, 'cabms-pair-cloud-'))) throw new Error('PAIR_OPERATOR_TEMP_TARGET_CHECK_FAILED');
    await removeCloudPairScratchWithRetry(real, tempRoot);
    void diagnostics;
  }
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolveListen => server.once('listening', resolveListen));
  const port = (server.address() as {port:number}).port;
  await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  return port;
}

async function waitUntilReady(worker: ChildProcess, base: string, setDiagnostics: (value:string) => void): Promise<void> {
  const deadline = Date.now() + 30_000;
  let logs = '';
  worker.stdout?.on('data', chunk => { logs = (logs + String(chunk)).slice(-3000); });
  worker.stderr?.on('data', chunk => { logs = (logs + String(chunk)).slice(-3000); });
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) { setDiagnostics(logs); throw new Error(`WRANGLER_LOCAL_OPERATOR_EXITED: ${sanitizeWranglerLogs(logs)}`); }
    try {
      const response = await fetch(`${base}/health`, { headers: { host: new URL(base).host } });
      if (response.status === 200) return;
    } catch { /* local Worker is still starting */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 200));
  }
  setDiagnostics(logs);
  throw new Error(`WRANGLER_LOCAL_OPERATOR_START_TIMEOUT: ${sanitizeWranglerLogs(logs)}`);
}

function sanitizeWranglerLogs(value: string): string {
  return value.replace(/(?:Bearer\s+)?[A-Za-z0-9_-]{32,}/g, '[redacted]').replace(/[\r\n]+/g, ' ').slice(-1000);
}

async function stopWorker(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = new Promise<void>(resolveExit => worker.once('exit', () => resolveExit()));
  worker.kill('SIGTERM');
  await Promise.race([exited, new Promise<void>(resolveWait => setTimeout(resolveWait, 5000))]);
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill('SIGKILL');
    await Promise.race([exited, new Promise<void>(resolveWait => setTimeout(resolveWait, 3000))]);
  }
  if (worker.exitCode === null && worker.signalCode === null) throw new Error('WRANGLER_LOCAL_OPERATOR_DID_NOT_STOP');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProtectedAdminPairCloud(process.argv.slice(2)).then(result => process.stdout.write(`${JSON.stringify(result)}\n`)).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Protected pair cloud operator failed'}\n`);
    process.exitCode = 1;
  });
}
