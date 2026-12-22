import assert from 'node:assert/strict';
import test from 'node:test';
import { jobsClient, JobError, type Job } from '../src/services/complianceJobsClient.ts';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

const job: Job = {
  id: 'job-recovery', workspace_id: 'solarcell', title: 'Recovery job', status: 'OPEN', version: 1,
  policy_id: null, assignee_id: null, technician: null, photo_cap: null, photo_count: 0,
};

function response(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('operational recovery retries the requested job with the original key and payload', async () => {
  const originalFetch = globalThis.fetch;
  const calls: { method: string; url: string; key: string | null; body?: string }[] = [];
  let writes = 0;
  setApiBase('http://localhost');
  try {
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      calls.push({ method, url, key: new Headers(init.headers).get('Idempotency-Key'), ...(typeof init.body === 'string' ? { body: init.body } : {}) });
      if (method === 'PUT') {
        writes++;
        return writes === 1 ? response(503, { code: 'SERVICE_UNAVAILABLE' }) : response(200, {
          primary_workspace_id: 'solarcell', job_id: job.id, owner_workspace_id: 'solarcell',
          title: 'Recovered title', site_address: 'Recovered site', detail_version: 1,
          archived_at: null, archive_version: 0, notes: [],
        });
      }
      if (url.endsWith('/operational') && method === 'GET') {
        const hasKey = new Headers(init.headers).has('Idempotency-Key');
        return hasKey ? response(404, { code: 'RESOURCE_NOT_FOUND' }) : response(200, {
          primary_workspace_id: 'solarcell', job_id: job.id, owner_workspace_id: 'solarcell',
          title: 'Recovery job', site_address: 'Original site', detail_version: 0,
          archived_at: null, archive_version: 0, notes: [],
        });
      }
      if (url.endsWith('/compliance-jobs/job-recovery')) return response(200, { job, requirements: [] });
      return response(404, { code: 'RESOURCE_NOT_FOUND' });
    };

    const client = jobsClient(async () => 'fixture-token');
    let failure: unknown;
    try { await client.updateOperationalDetail(job, 0, { title: 'Recovered title', site_address: 'Recovered site' }, 'operational-recovery-key'); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof JobError && failure.reconcile, 'uncertain operational write exposes recovery');
    await failure.reconcile();

    const puts = calls.filter(call => call.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.deepEqual(puts.map(call => call.key), ['operational-recovery-key', 'operational-recovery-key']);
    assert.equal(puts[0].body, puts[1].body);
    assert.ok(calls.every(call => call.url.includes('/solarcell/compliance-jobs/job-recovery') && !call.url.includes('/job-b/') && !call.url.includes('/workspaces/cctv/')),
      'recovery remains scoped to the requested job and workspace');
  } finally {
    globalThis.fetch = originalFetch;
    resetApiBase();
  }
});
