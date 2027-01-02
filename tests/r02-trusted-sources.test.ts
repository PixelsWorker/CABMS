import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFormDefinition } from '../backend/modules/forms/formSchema.ts';
import { validateFormAnswers } from '../backend/modules/forms/formAnswers.ts';

test('only established server-resolved autofill sources are accepted', () => {
  const sources = [
    'job.id', 'job.title', 'customer.name', 'site.address', 'business.name', 'technician.name',
  ];
  const fields = sources.map((source, index) => ({
    key: `trusted_${index}`, label: source, type: 'READONLY_AUTOFILL', autofill_source: source,
  }));
  assert.deepEqual(validateFormDefinition({ sections: [{ title: 'Trusted source fields', fields }] }), []);
});

test('resolved values still pass per-field constraints before persistence', () => {
  const fields = [{ key: 'site', type: 'READONLY_AUTOFILL', required: true,
    validation: { max_length: 8 } }];
  assert.ok(validateFormAnswers(fields, { site: '123456789' }).some(error => error.includes('invalid answer')),
    'overlong server-derived text is rejected');
  assert.ok(validateFormAnswers(fields, {}).some(error => error.includes('required')),
    'a required source that is unavailable cannot silently persist as absent');
});

test('unverified personal and legal-identity data is not added as a trusted source', () => {
  for (const source of [
    'technician.licence', 'technician.registration', 'customer.email', 'customer.phone',
    'customer.contact_person', 'customer.abn', 'job.customer_phone', 'user.email',
    'business.contact_email', 'business.contact_phone', 'business.address', 'business.stored_abn',
    'business.stored_electrical_licence', 'business.stored_acma_cabler_registration', 'business.stored_qbcc_licence',
  ]) {
    assert.ok(validateFormDefinition({ sections: [{ title: 'Invalid', fields: [
      { key: 'value', label: 'Value', type: 'READONLY_AUTOFILL', autofill_source: source },
    ] }] }).length > 0, source);
  }
});
