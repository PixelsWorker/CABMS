import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveScheduleWorkflowWorkspace } from '../src/views/ScheduleView.tsx';

const memberships = [
  { workspace_id: 'solarcell', role: 'owner_admin' },
  { workspace_id: 'smart_home', role: 'office_staff' },
  { workspace_id: 'cctv', role: 'technician' },
];

test('All Companies schedule entry requires an explicit non-technician authorized workspace', () => {
  assert.equal(resolveScheduleWorkflowWorkspace('all', 'solarcell', memberships, null), null);
  assert.equal(resolveScheduleWorkflowWorkspace('all', 'solarcell', memberships, 'smart_home'), 'smart_home');
  assert.equal(resolveScheduleWorkflowWorkspace('all', 'solarcell', memberships, 'cctv'), null);
  assert.equal(resolveScheduleWorkflowWorkspace('all', 'solarcell', memberships, 'unknown'), null);
});

test('single-company schedule entry remains bound to the active authorized workspace', () => {
  assert.equal(resolveScheduleWorkflowWorkspace('solarcell', 'solarcell', memberships, null), 'solarcell');
  assert.equal(resolveScheduleWorkflowWorkspace('smart_home', 'solarcell', memberships, null), null);
  assert.equal(resolveScheduleWorkflowWorkspace('cctv', 'cctv', memberships, null), null);
});
