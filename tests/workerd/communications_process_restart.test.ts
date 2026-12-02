import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { G01_TEST_AUTH, renderG01TestAuthSql } from '../support/g01SyntheticFixtures.ts';

const time = Date.parse('2026-11-28T00:00:00.000Z');
const visit = new Date(time + 86_400_000).toISOString();
const fixtureInput = JSON.stringify({ subject: 'Restart fixture', body: 'Synthetic', html: '<p>Synthetic</p>', visitStart: visit });

for (const pause of ['accepted', 'claimed'] as const) {
  test(`communications actual Worker restart after ${pause}`, { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cabms-communications-restart-'));
    const secret = randomUUID();
    const events: string[] = [];
    let signalBoundary!: () => void;
    const boundaryReached = new Promise<void>(resolve => { signalBoundary = resolve; });
    const observer = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        events.push(request.url ?? '');
        if (request.headers['x-test-pause'] === 'true') signalBoundary();
        else response.end();
      });
    });
    observer.listen(0, '127.0.0.1');
    await once(observer, 'listening');
    const observerPort = (observer.address() as { port: number }).port;
    const portProbe = createServer().listen(0, '127.0.0.1');
    await once(portProbe, 'listening');
    const port = (portProbe.address() as { port: number }).port;
    await new Promise<void>(done => portProbe.close(() => done()));
    const config = join(dir, 'wrangler.json');
    const persist = join(dir, 'state');
    const seed = join(dir, 'seed.sql');
    const office = G01_TEST_AUTH.officeStaff.userId;
    const admin = G01_TEST_AUTH.ownerAdmin.userId;
    const technician = G01_TEST_AUTH.technician.userId;
    const runtimeEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
    const cli = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
    const dbName = 'communications-restart-disposable';
    writeFileSync(config, JSON.stringify({
      name: dbName, main: resolve('tests/support/communicationsRestartWorker.ts'),
      compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_name: dbName, database_id: dbName }],
      vars: { ENVIRONMENT: 'test', EMAIL_SANDBOX_ONLY: 'true', TEST_SECRET: secret, TEST_OBSERVER: `http://127.0.0.1:${observerPort}` },
    }));
    writeFileSync(seed, loadVerifiedMigrations().map(m => m.bytes.toString('utf8')).join('\n') + '\n' + renderG01TestAuthSql() + `
      INSERT INTO compliance_operations VALUES('restart-create','solarcell','${office}','CREATE','restart-job',0,'${'a'.repeat(64)}');
      INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,assignee_id,operation_id,customer_name,site_address)
        VALUES('restart-job','solarcell','jt-solar-service','pol-solar-service-v1','Fixture','${technician}','restart-create','Fixture','Fixture');
      INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,sync_status,created_at,updated_at)
        VALUES('restart-customer','solarcell','synthetic','Fixture','Fixture','fixture@example.invalid','SYNCED','2026','2026');
      INSERT INTO website_enquiries(id,workspace_id,customer_name,email,phone,service_requested,status,dedup_fingerprint,matched_customer_id,converted_job_id)
        VALUES('restart-enquiry','solarcell','Fixture','fixture@example.invalid','0000','Fixture','CONVERTED_TO_JOB','${'a'.repeat(64)}','restart-customer','restart-job');
      INSERT INTO document_templates(id,workspace_id,code,name,template_type,status,created_at,updated_at)
        VALUES('restart-template','solarcell','RESTART','Fixture','EMAIL_COVER','ACTIVE','2026','2026');
      INSERT INTO template_revisions(id,template_id,version,status,content,created_at,updated_at,approved_at)
        VALUES('restart-revision','restart-template','v1','PUBLISHED','Fixture cover','2026','2026','2026');
      INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,status,reason,actor_id,operation_key)
        VALUES('solarcell','restart-visit',1,'restart-job','${technician}','${visit}','SCHEDULED','','${office}','restart-visit-key');
      INSERT INTO communication_policies VALUES('solarcell','REMINDER',1,86400,'Australia/Brisbane','restart-revision',1,'${admin}',${time});
      INSERT INTO communication_operations(workspace_id,operation_id,kind,job_id,visit_id,visit_version,recipient_email,template_revision_id,
        policy_version,frozen_input_json,due_at_ms,created_at_ms,updated_at_ms)
        VALUES('solarcell','restart-communication','REMINDER','restart-job','restart-visit',1,'fixture@example.invalid','restart-revision',
          1,'${fixtureInput}',${time},${time},${time});
    `);

    let worker: ChildProcess | undefined;
    let diagnostics = '';
    const call = (path: string, method = 'GET') => fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'X-Test-Secret': secret },
    });
    async function start() {
      worker = spawn(process.execPath, [cli, 'dev', '--local', '--persist-to', persist, '--config', config,
        '--port', String(port), '--ip', '127.0.0.1'], {
        env: runtimeEnv, cwd: process.cwd(), windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      worker.stdout?.on('data', b => { diagnostics += String(b); });
      worker.stderr?.on('data', b => { diagnostics += String(b); });
      for (let attempt = 0; attempt < 100; attempt++) {
        if (worker.exitCode !== null) break;
        try { if ((await call('/health')).ok) return; } catch {}
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      throw new Error(`Disposable Worker did not start.\n${diagnostics}`);
    }
    async function stop() {
      if (!worker?.pid || worker.exitCode !== null || worker.signalCode !== null) return;
      const exited = once(worker, 'exit');
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-worker.pid, 'SIGKILL');
      await exited;
    }

    async function state() {
      const response = await call('/state');
      assert.equal(response.status, 200);
      const data = await response.json() as { results: Array<{ state: string; claim_token: string; delivery_id: string; receipt: string }> };
      assert.equal(data.results.length, 1);
      return data.results[0];
    }
    try {
      execFileSync(process.execPath, [cli, 'd1', 'execute', dbName, '--local', '--persist-to', persist, '--config', config, '--file', seed],
        { env: runtimeEnv, cwd: process.cwd(), timeout: 60_000, stdio: 'pipe' });
      await start();
      const firstPID = worker!.pid;
      const pending = call(`/tick?time=${time}&pause=${pause}`, 'POST').catch(() => undefined);
      await Promise.race([boundaryReached, new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Worker did not reach ${pause}.\n${diagnostics}`)), 20_000).unref())]);
      const before = await state();
      assert.equal(before.state, 'CLAIMED');
      assert.equal(before.receipt, pause === 'accepted' ? 'SENT' : 'QUEUED');
      assert.ok(before.claim_token && before.delivery_id);
      await stop();
      await pending;
      await start();
      assert.notEqual(worker!.pid, firstPID);
      assert.deepEqual(await state(), before);
      for (let i = 0; i < 2; i++) assert.equal((await call(`/tick?time=${time + 600_000}`, 'POST')).status, 200);
      const recovered = await state();
      assert.deepEqual(recovered, { ...before, state: pause === 'accepted' ? 'SYNTHETIC_ACCEPTED' : 'UNCERTAIN' });
      assert.deepEqual(events, pause === 'accepted' ? ['/claimed', '/accepted'] : ['/claimed']);
    } finally {
      await stop();
      observer.closeAllConnections();
      await new Promise<void>(done => observer.close(() => done()));
    }
  });
}

