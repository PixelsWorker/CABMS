import assert from 'node:assert/strict';
import test from 'node:test';
import { jobsClient, JobError, type Job, type Requirement } from '../src/services/complianceJobsClient.ts';

const job: Job = {
  id: 'job-recovery-fixture', workspace_id: 'solarcell', title: 'Synthetic recovery', status: 'OPEN',
  version: 2, policy_id: 'policy-fixture', assignee_id: 'tech-fixture', technician: 'Synthetic Tech',
  photo_cap: 500000, photo_count: 0,
};
const requirement: Requirement = {
  occurrence_key: 'form-recovery-fixture', revision_id: 'revision-fixture', title: 'Synthetic form', origin: 'INHERITED',
  required: 1, answer_version: 0, signed_digest: null, may_sign: 1, answers: {}, fields: [], photos: [],
};

function response(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('receipt 404 recovery retries only the original mutation with the original idempotency key', async () => {
  const originalFetch = globalThis.fetch;
  const calls: { method: string; key: string | null; url: string; body?: string }[] = [];
  let writeCount = 0;
  try {
    globalThis.fetch = async (input, init = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, key: new Headers(init.headers).get('Idempotency-Key'), url: String(input),
        ...(typeof init.body === 'string' ? { body: init.body } : {}) });
      if (method === 'PATCH') {
        writeCount++;
        return writeCount === 1 ? response(503, { code: 'SERVICE_UNAVAILABLE' }) : response(200, { answer_version: 1 });
      }
      if (String(input).includes('answer-receipt')) return response(404, { code: 'RESOURCE_NOT_FOUND' });
      return response(200, { job, requirements: [requirement] });
    };
    const client = jobsClient(async () => 'synthetic-verified-token');
    let failure: unknown;
    try { await client.save(job, requirement, { result: 'PASS' }, 'same-save-key'); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof JobError && failure.reconcile, 'uncertain write exposes an explicit recovery action');
    assert.equal(writeCount, 1, 'there is no automatic blind write retry');
    await failure.reconcile();
    assert.equal(writeCount, 2, 'a verified missing receipt triggers one deliberate retry');
    const writes = calls.filter(call => call.method === 'PATCH');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes.map(call => call.key), ['same-save-key', 'same-save-key']);
    assert.equal(writes[0].body, writes[1].body, 'recovery reuses the exact payload and key');
    assert.equal(calls.filter(call => call.method === 'GET' && call.url.includes('answer-receipt')).length, 2);
    assert.equal(calls.filter(call => call.method === 'GET' && !call.url.includes('answer-receipt')).length, 1,
      'a missing receipt is retried only after confirming the original job/form is still authorized and available');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('recovery confirms a retry whose response was lost and keeps uncertain state if receipt remains unavailable', async t => {
  await t.test('retry response loss is reconciled from the scoped receipt', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    let receiptReads = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') {
          writes++;
          return response(503, { code: 'SERVICE_UNAVAILABLE' });
        }
        if (String(input).includes('answer-receipt')) {
          receiptReads++;
          return receiptReads < 3 ? response(404, { code: 'RESOURCE_NOT_FOUND' }) : response(200, { operation_id: 'receipt-confirmed' });
        }
        return response(200, { job, requirements: [requirement] });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await failure.reconcile();
      assert.equal(writes, 2);
      assert.equal(receiptReads, 3);
    } finally { globalThis.fetch = originalFetch; }
  });

  await t.test('a failed retry with an absent receipt stays unresolved for a later explicit recovery', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') { writes++; return response(503, { code: 'SERVICE_UNAVAILABLE' }); }
        if (String(input).includes('answer-receipt')) return response(404, { code: 'RESOURCE_NOT_FOUND' });
        return response(200, { job, requirements: [requirement] });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await assert.rejects(failure.reconcile(), error => error instanceof JobError && error.status === 503);
      assert.equal(writes, 2);
    } finally { globalThis.fetch = originalFetch; }
  });

  await t.test('a missing job/form 404 does not trigger another write', async () => {
    const originalFetch = globalThis.fetch;
    let writes = 0;
    try {
      globalThis.fetch = async (input, init = {}) => {
        if (init.method === 'PATCH') { writes++; return response(503, { code: 'SERVICE_UNAVAILABLE' }); }
        return response(404, { code: 'RESOURCE_NOT_FOUND' });
      };
      const client = jobsClient(async () => 'synthetic-verified-token');
      let failure: unknown;
      try { await client.save(job, requirement, { result: 'PASS' }, 'stable-key'); }
      catch (error) { failure = error; }
      assert.ok(failure instanceof JobError && failure.reconcile);
      await assert.rejects(failure.reconcile(), error => error instanceof JobError && error.status === 404);
      assert.equal(writes, 1, 'no mutation retry occurs without a successful target-availability check');
    } finally { globalThis.fetch = originalFetch; }
  });
});
