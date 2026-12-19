import test from 'node:test';
import assert from 'node:assert/strict';
import { membershipsForJobTypeScope } from '../src/views/TemplatesSettingsView.tsx';

const memberships = [
  { workspace_id: 'solarcell', name: 'Solarcell', role: 'owner_admin' },
  { workspace_id: 'smart_home', name: 'Smart Home', role: 'office_staff' },
  { workspace_id: 'cctv', name: 'CCTV', role: 'technician' },
  { workspace_id: 'unknown', name: 'Unknown', role: 'owner_admin' },
  { workspace_id: 'solarcell', name: 'Duplicate', role: 'owner_admin' },
];

test('All Companies job-type scope includes only unique supported non-technician memberships', () => {
  assert.deepEqual(membershipsForJobTypeScope(memberships, 'all'), memberships.slice(0, 2));
});

test('individual job-type scope returns only that authorized non-technician workspace', () => {
  assert.deepEqual(membershipsForJobTypeScope(memberships, 'smart_home'), [memberships[1]]);
  assert.deepEqual(membershipsForJobTypeScope(memberships, 'cctv'), []);
});
