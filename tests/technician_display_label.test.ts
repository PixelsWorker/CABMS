import assert from 'node:assert/strict';
import test from 'node:test';
import { technicianDisplayLabel } from '../src/utils/technicianDisplayLabel.ts';

test('technician option labels remain readable when display names are absent or blank', () => {
  assert.equal(technicianDisplayLabel(undefined), 'Technician (name not set)');
  assert.equal(technicianDisplayLabel(null), 'Technician (name not set)');
  assert.equal(technicianDisplayLabel('   '), 'Technician (name not set)');
  assert.equal(technicianDisplayLabel('  Field Technician  '), 'Field Technician');
});
