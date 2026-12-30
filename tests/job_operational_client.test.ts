import test from 'node:test';
import assert from 'node:assert/strict';
import { JobError, jobsClient, type Job } from '../src/services/complianceJobsClient.ts';
import { resetApiBase, setApiBase } from '../src/services/g01Client.ts';

test('operational-data client scopes edits and private records to the owning business', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: BodyInit | null | undefined }> = [];
  setApiBase('http://localhost');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body });
    return Response.json({
      primary_workspace_id: 'solarcell',
      job_id: 'job-1',
      owner_workspace_id: 'solarcell',
      title: 'Synthetic work order',
      site_address: 'Synthetic site',
      detail_version: 0,
      archived_at: null,
      archive_version: 0,
      notes: [],
    }, { status: init?.method === 'POST' || init?.method === 'DELETE' ? 201 : 200 });
  }) as typeof fetch;

  const job: Job = {
    id: 'job-1',
    workspace_id: 'solarcell',
    title: 'Synthetic work order',
    status: 'OPEN',
    version: 1,
    policy_id: null,
    assignee_id: null,
    technician: null,
    photo_cap: null,
    photo_count: 0,
    archive_version: 0,
  };
  const api = jobsClient(async () => 'fixture-token');
  const current = () => true;
  try {
    await api.operationalData(job, current);
    await api.addJobNote(job, 'Private to Solarcell', 'note-key', current);
    await api.updateOperationalDetail(job, 0, { title: 'Updated title', site_address: 'Updated site' }, 'detail-key', current);
    await api.archiveJob(job, 'ARCHIVE', 0, 'archive-key', current);

    const expectedRoot = '/api/v1/workspaces/solarcell/primary-workspaces/solarcell/compliance-jobs/job-1/operational';
    assert.deepEqual(requests.map(({ url, method }) => [new URL(url).pathname, method]), [
      [expectedRoot, 'GET'],
      [expectedRoot + '/notes', 'POST'],
      [expectedRoot + '/detail', 'PUT'],
      [expectedRoot + '/archive', 'POST'],
    ]);
    assert.deepEqual(JSON.parse(String(requests[3].body)), { action: 'ARCHIVE' });
  } finally {
    globalThis.fetch = originalFetch;
    resetApiBase();
  }
});

test('job client supports the opt-in numbered page contract without changing legacy cursor listing', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string }> = [];
  const job: Job = {
    id: 'job-page-1', workspace_id: 'solarcell', title: 'Page fixture', status: 'OPEN', version: 1,
    policy_id: null, assignee_id: null, technician: null, photo_cap: null, photo_count: 0,
  };
  const secondJob: Job = { ...job, id: 'job-page-2', title: 'Second cursor page' };
  setApiBase('http://localhost');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET' });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/job-page-1')) return Response.json({
      job, requirements: [], customer_contact: { contact_person: 'Contact fixture', email: 'contact@example.invalid', phone: null },
    });
    if (parsed.searchParams.has('page')) return Response.json({ jobs: [job], page: 2, page_size: 10, total_count: 21, total_pages: 3 });
    if (parsed.searchParams.get('after') === 'job-page-1') return Response.json({ jobs: [secondJob], after: null });
    return Response.json({ jobs: [job], after: 'job-page-1' });
  }) as typeof fetch;
  const api = jobsClient(async () => 'fixture-token');
  try {
    const page = await api.listPage('solarcell', { page: 2, pageSize: 10, q: ' pump ', status: 'OPEN', includeArchived: true });
    assert.deepEqual([page.page, page.page_size, page.total_count, page.total_pages], [2, 10, 21, 3]);
    const detail = await api.detail('solarcell', 'job-page-1');
    assert.deepEqual(detail.customer_contact, { contact_person: 'Contact fixture', email: 'contact@example.invalid', phone: null });
    const legacy = await api.list('solarcell');
    assert.deepEqual(legacy.map(row => row.id), ['job-page-1', 'job-page-2']);

    const pagedUrl = new URL(requests[0].url);
    assert.equal(pagedUrl.pathname, '/api/v1/workspaces/solarcell/compliance-jobs');
    assert.deepEqual([...pagedUrl.searchParams.entries()], [
      ['page', '2'], ['page_size', '10'], ['q', 'pump'], ['status', 'OPEN'], ['include_archived', '1'],
    ]);
    assert.equal(new URL(requests[1].url).pathname, '/api/v1/workspaces/solarcell/compliance-jobs/job-page-1');
    const legacyUrl = new URL(requests[2].url);
    assert.equal(legacyUrl.pathname, '/api/v1/workspaces/solarcell/compliance-jobs');
    assert.equal(legacyUrl.searchParams.has('page'), false);
    assert.equal(legacyUrl.searchParams.has('after'), false);
    const nextCursorUrl = new URL(requests[3].url);
    assert.equal(nextCursorUrl.searchParams.get('after'), 'job-page-1');
  } finally {
    globalThis.fetch = originalFetch;
    resetApiBase();
  }
});

test('job page client propagates paginated endpoint validation failures', async () => {
  const originalFetch = globalThis.fetch;
  setApiBase('http://localhost');
  globalThis.fetch = (async () => Response.json({ code: 'INVALID_FIELD', detail: 'Invalid page size' }, { status: 400 })) as typeof fetch;
  const api = jobsClient(async () => 'fixture-token');
  try {
    await assert.rejects(api.listPage('solarcell', { page: 1, pageSize: 101 }), (error: unknown) =>
      error instanceof JobError && error.status === 400 && error.problem.code === 'INVALID_FIELD');
  } finally {
    globalThis.fetch = originalFetch;
    resetApiBase();
  }
});

test('global job page client uses the authorized cross-workspace endpoint and forwards supported filters', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; authorization?: string }> = [];
  setApiBase('http://localhost');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('Authorization') ?? undefined });
    return Response.json({ jobs: [], page: 2, page_size: 10, total_count: 25, total_pages: 3 });
  }) as typeof fetch;
  const api = jobsClient(async () => 'fixture-token');
  try {
    const result = await api.listAllPage({ page: 2, pageSize: 10, q: ' pump ', status: 'OPEN', includeArchived: true });
    assert.deepEqual([result.page, result.page_size, result.total_count, result.total_pages], [2, 10, 25, 3]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].authorization, 'Bearer fixture-token');
    const url = new URL(requests[0].url);
    assert.equal(url.pathname, '/api/v1/compliance-jobs');
    assert.deepEqual([...url.searchParams.entries()], [
      ['page', '2'], ['page_size', '10'], ['q', 'pump'], ['status', 'OPEN'], ['include_archived', '1'],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    resetApiBase();
  }
});
