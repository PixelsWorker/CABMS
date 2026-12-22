import test from 'node:test';
import assert from 'node:assert/strict';
import { jobsClient, type Job } from '../src/services/complianceJobsClient.ts';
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
