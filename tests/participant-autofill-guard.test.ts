import assert from 'node:assert/strict';
import test from 'node:test';
import { unavailableParticipantIdentityFields } from '../backend/workers/routes/signComplete.ts';

test('participant signing refuses primary business and technician identity autofill', () => {
  const fields = [
    { key:'issuer', type:'READONLY_AUTOFILL', autofill_source:'business.name' },
    { key:'tech', type:'READONLY_AUTOFILL', autofill_source:'technician.name' },
    { key:'job', type:'READONLY_AUTOFILL', autofill_source:'job.id' },
  ] as Parameters<typeof unavailableParticipantIdentityFields>[1];
  assert.deepEqual(unavailableParticipantIdentityFields(true, fields), ['issuer','tech']);
  assert.deepEqual(unavailableParticipantIdentityFields(false, fields), []);
  assert.deepEqual(unavailableParticipantIdentityFields(true, [fields[2]]), []);
});
