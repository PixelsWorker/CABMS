import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const LIFECYCLE_TEST = 'tests/workerd/myob_contract_lifecycle.test.ts';

type LifecycleResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: {
    name: string;
    message: string;
    code?: string;
    errno?: number;
    syscall?: string;
    path?: string;
  };
  stdout: string;
  stderr: string;
};

function runLifecycle(tmpRoot: string): LifecycleResult {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', LIFECYCLE_TEST],
    { cwd: tmpRoot, env, encoding: 'utf8', timeout: 240_000 },
  );
  const spawnError = res.error as (Error & NodeJS.ErrnoException) | undefined;
  return {
    status: res.status,
    signal: res.signal,
    ...(spawnError ? {
      spawnError: {
        name: spawnError.name,
        message: spawnError.message,
        ...(spawnError.code ? { code: spawnError.code } : {}),
        ...(spawnError.errno !== undefined ? { errno: spawnError.errno } : {}),
        ...(spawnError.syscall ? { syscall: spawnError.syscall } : {}),
        ...(spawnError.path ? { path: spawnError.path } : {}),
      },
    } : {}),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function formatLifecycleResult(result: LifecycleResult): string {
  return [
    `status=${result.status}`,
    `signal=${result.signal ?? 'none'}`,
    `spawnError=${result.spawnError ? JSON.stringify(result.spawnError) : 'none'}`,
    `stdout:\n${result.stdout}`,
    `stderr:\n${result.stderr}`,
  ].join('\n');
}

function removeDisposableCopy(label: string, tmpRoot: string): void {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(`${label} failed to clean its owned disposable copy at ${tmpRoot}: ${detail}`, { cause: error });
  }
}

function patchDisposableMigrationRunner(tmpRoot: string): void {
  const harnessPath = path.join(tmpRoot, 'tests', 'support', 'myobContractHarness.ts');
  const harness = fs.readFileSync(harnessPath, 'utf8');
  const original = `    for (const m of loadVerifiedMigrations()) {
      const cleaned = new TextDecoder()
        .decode(m.bytes)
        .replace(/--.*$/gm, '')
        .replace(/\\r?\\n/g, ' ')
        .trim();
      if (cleaned) await db.exec(cleaned);
    }`;
  const replacement = `    for (const m of loadVerifiedMigrations()) {
      const sql = new TextDecoder().decode(m.bytes);
      if (m.name === '0043_manual_job_workflow.sql') {
        const statements = splitMigrationSqlStatements(sql);
        await db.batch(statements.map(statement => db.prepare(statement)));
      } else {
        const cleaned = sql.replace(/--.*$/gm, '').replace(/\\r?\\n/g, ' ').trim();
        if (cleaned) await db.exec(cleaned);
      }
    }`;
  assert.equal(harness.split(original).length, 2, 'the disposable harness must have the expected single migration loop');
  const prelude = `
function splitMigrationSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const header: string[] = [];
  let start = 0;
  let token = '';
  let quote: "'" | '"' | '\\u0060' | ']' | null = null;
  let lineComment = false;
  let blockComment = false;
  let trigger = false;
  let blockDepth = 0;
  const flushToken = () => {
    if (!token) return;
    const word = token.toUpperCase();
    token = '';
    header.push(word);
    if (header.length > 3) header.shift();
    if (!trigger && header.at(-1) === 'TRIGGER' && header.some(part => part === 'CREATE')) trigger = true;
    if (trigger) {
      if (word === 'BEGIN' || word === 'CASE') blockDepth++;
      else if (word === 'END' && blockDepth > 0) blockDepth--;
    }
  };
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (lineComment) { if (ch === '\\n') lineComment = false; continue; }
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (quote) {
      if (ch === quote) {
        if (next === quote && quote !== ']') i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-') { flushToken(); lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { flushToken(); blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '\\u0060') { flushToken(); quote = ch; continue; }
    if (ch === '[') { flushToken(); quote = ']'; continue; }
    if (/[A-Za-z_]/.test(ch)) { token += ch; continue; }
    flushToken();
    if (ch === ';' && (!trigger || blockDepth === 0)) {
      const statement = sql.slice(start, i + 1).trim();
      if (statement) statements.push(statement);
      start = i + 1;
      header.length = 0;
      trigger = false;
      blockDepth = 0;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}
`;
  fs.writeFileSync(harnessPath, `${prelude}${harness.replace(original, replacement)}`, 'utf8');
}

function verifyMutationInDisposableCopy(
  label: string,
  mutate: (tmpRoot: string) => void,
  expectedFailurePattern: RegExp,
) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cabms-mut-'));
  let testError: unknown;
  let testFailed = false;
  try {
    fs.cpSync(path.join(ROOT, 'backend'), path.join(tmpRoot, 'backend'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'contracts'), path.join(tmpRoot, 'contracts'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'tests'), path.join(tmpRoot, 'tests'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(tmpRoot, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'migrations'), path.join(tmpRoot, 'migrations'), 'junction');
    fs.symlinkSync(path.join(ROOT, 'src'), path.join(tmpRoot, 'src'), 'junction');
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'junction');
    patchDisposableMigrationRunner(tmpRoot);

    // 1. Baseline: unmodified workerd contract lifecycle MUST PASS in the same tmpdir copy
    const baseline = runLifecycle(tmpRoot);
    assert.equal(baseline.status, 0, `${label} baseline must pass:\n${formatLifecycleResult(baseline)}`);

    // 2. Introduce exactly one historical defect
    mutate(tmpRoot);

    // 3. Execute real workerd contract lifecycle against mutated copy
    const mutated = runLifecycle(tmpRoot);
    assert.notEqual(mutated.status, 0, `${label} must fail workerd contract lifecycle:\n${formatLifecycleResult(mutated)}`);

    // 4. Assert failure at the expected assertion/diagnostic stage (not missing deps or syntax errors)
    const output = mutated.stdout + mutated.stderr;
    assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND|SyntaxError/);
    assert.match(output, expectedFailurePattern, `${label} failed at unexpected stage:\n${formatLifecycleResult(mutated)}`);
  } catch (error) {
    testError = error;
    testFailed = true;
  }

  try {
    removeDisposableCopy(label, tmpRoot);
  } catch (cleanupError) {
    if (testFailed) {
      throw new AggregateError([testError, cleanupError], `${label} failed and disposable-copy cleanup also failed`);
    }
    throw cleanupError;
  }

  if (testFailed) {
    throw testError;
  }
}

test('Mutation A: restoring redirect: "error" in security.ts & transport.ts fails real workerd contract lifecycle', () => {
  verifyMutationInDisposableCopy(
    'Mutation A',
    (tmpRoot) => {
      for (const file of ['security.ts', 'transport.ts']) {
        const p = path.join(tmpRoot, 'backend', 'modules', 'accounting', 'myob', file);
        const src = fs.readFileSync(p, 'utf8');
        fs.writeFileSync(p, src.replaceAll("redirect: 'manual'", "redirect: 'error'"), 'utf8');
      }
    },
    /503|PROVIDER_UNAVAILABLE|AssertionError/,
  );
});

test('Mutation B: restoring exact-count scope validation in security.ts fails real workerd contract lifecycle', () => {
  verifyMutationInDisposableCopy(
    'Mutation B',
    (tmpRoot) => {
      const secPath = path.join(tmpRoot, 'backend', 'modules', 'accounting', 'myob', 'security.ts');
      const src = fs.readFileSync(secPath, 'utf8');
      const mutated = src.replace(
        'const unexpectedCount = [...actual].filter(s => !expectedSet.has(s) && !PERMITTED_EXTRA_SCOPES.has(s)).length;',
        'const unexpectedCount = [...actual].filter(s => !expectedSet.has(s)).length;',
      );
      fs.writeFileSync(secPath, mutated, 'utf8');
    },
    /403|AUTHORIZATION_REQUIRED|AssertionError/,
  );
});

test('Mutation C: restoring this.fetcher(...) in transport.ts fails real workerd contract lifecycle', () => {
  verifyMutationInDisposableCopy(
    'Mutation C',
    (tmpRoot) => {
      const trPath = path.join(tmpRoot, 'backend', 'modules', 'accounting', 'myob', 'transport.ts');
      const src = fs.readFileSync(trPath, 'utf8');
      const mutated = src
        .replace('const fetcher = this.fetcher;', '')
        .replace('await fetcher(', 'await this.fetcher(');
      fs.writeFileSync(trPath, mutated, 'utf8');
    },
    /503|PROVIDER_UNAVAILABLE|AssertionError/,
  );
});
