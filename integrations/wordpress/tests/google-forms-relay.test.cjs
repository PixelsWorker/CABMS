const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const TEST_RELAY_DIGEST_SECRET = 'synthetic-test-only-relay-digest-secret-32chars';
const WP_TEST_WEBHOOK_PATH = '/wp-json/cabms/v1/google-form-webhook';
function isApprovedWpTestEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false;
  const authority = endpoint.match(/^https?:\/\/([^/?#]*)/i)?.[1];
  if (!authority || authority.includes('@') || endpoint.includes('?') || endpoint.includes('#')) return false;
  try {
    const url = new URL(endpoint);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
      && url.username === '' && url.password === ''
      && url.pathname === WP_TEST_WEBHOOK_PATH
      && url.search === '' && url.hash === '';
  } catch {
    return false;
  }
}

function makeProperties(includeDigestSecret = true) {
  const values = new Map();
  if (includeDigestSecret) values.set('cabms_relay_digest_secret', TEST_RELAY_DIGEST_SECRET);
  return {
    getProperty: key => values.has(key) ? values.get(key) : null,
    setProperty: (key, value) => { values.set(key, value); return this; },
    deleteProperty: key => values.delete(key),
    getProperties: () => Object.fromEntries(values),
  };
}
function makeUtilities() {
  let uuidCounter = 0;
  return {
    getUuid: () => 'synthetic-uuid-' + (++uuidCounter),
    DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
    computeDigest: (_algorithm, value) => [...crypto.createHash('sha256').update(String(value), 'utf8').digest()].map(byte => byte > 127 ? byte - 256 : byte),
    base64EncodeWebSafe: bytes => Buffer.from(bytes.map(byte => byte & 0xff)).toString('base64url'),
    computeHmacSha256Signature: (message, key) => [...crypto.createHmac('sha256', key).update(message).digest()],
    newBlob: value => ({ getBytes: () => [...Buffer.from(String(value), 'utf8')] }),
  };
}
function makeLockService(state = {}) {
  let locked = false;
  return { getScriptLock: () => ({
    waitLock: () => { if (state.failNext > 0) { state.failNext--; throw new Error('synthetic lock failure'); } if (locked) throw new Error('lock busy'); locked = true; },
    releaseLock: () => { locked = false; },
  }) };
}
function makeFormEvent(id, options = {}) {
  const items = [
    ['Name', options.name || 'Synthetic Person'],
    ['Email', options.email || 'person@example.invalid'],
    ['Phone', options.phone || '0412345678'],
    ['Service Required', options.service || 'Synthetic service'],
  ];
  if (options.notes !== undefined) items.push(['Message', options.notes]);
  return { response: {
    getId: () => id,
    getTimestamp: () => new Date(options.timestamp || '2026-12-13T00:00:00Z'),
    getItemResponses: () => items.map(([title, answer]) => ({
      getItem: () => ({ getTitle: () => title }), getResponse: () => answer,
    })),
  } };
}
function getRelayRecords(properties) {
  return Object.entries(properties.getProperties())
    .filter(([key]) => key.startsWith('cabms_pending_') || key.startsWith('cabms_receipt_'))
    .map(([, value]) => JSON.parse(value));
}

const sourcePath = path.resolve(__dirname, '../cabms-lead-relay/google-forms-relay.gs');
const source = fs.readFileSync(sourcePath, 'utf8');

test('README Google Forms CONFIG example parses and setup documents the gated direct Form trigger', () => {
  const readme = fs.readFileSync(path.resolve(__dirname, '../cabms-lead-relay/README.md'), 'utf8');
  const section = readme.split('## Google Forms Relay (Apps Script)')[1];
  const configBlock = section && section.match(/### Configuration \(in script\):\s*```javascript\s*([\s\S]*?)\s*```/);
  assert.ok(configBlock, 'README includes a complete CONFIG example');
  assert.doesNotThrow(() => new vm.Script(configBlock[1]), 'README CONFIG example is valid JavaScript');
  assert.match(readme, /From form.*On form submit/);
  assert.match(readme, /Do not attach a spreadsheet trigger/);
  assert.match(readme, /no ScriptProperties reconciliation record is saved/i);
  assert.match(readme, /Use the Form trigger and recover from the original Google Form response/i);
  assert.match(readme, /I_APPROVE_DISPOSABLE_TEST/);
  assert.match(readme, /cabms_relay_digest_secret/);
  assert.match(readme, /completed receipts \+ pending records` cannot exceed 500/);
  assert.match(readme, /retryStoredRelayAttempt/);
  assert.match(readme, /high-entropy value of at least 32 characters/);
  assert.match(readme, /Secret loss or rotation requires manual reconciliation/);
  assert.match(readme, /installRelayAgingTrigger\(\).*daily time-based scan/s);
  assert.match(source, /function installRelayAgingTrigger\(\)/);
  assert.match(source, /ALLOW_DISPOSABLE_TEST_ENQUIRY !== true/);
  assert.match(source, /confirmation !== 'I_APPROVE_DISPOSABLE_TEST'/);
});

test('Payload digest uses protected stable secret, is deterministic, and is not keyed by submission identity', () => {
  const properties = makeProperties();
  const context = { Utilities: makeUtilities(), PropertiesService: { getScriptProperties: () => properties } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  const payload = { workspace_id: 'solarcell', customer_name: 'Synthetic Person', email: 'person@example.invalid' };
  const identityA = context.relayPayloadDigest('submission-A', payload);
  const retryA = context.relayPayloadDigest('submission-A', payload);
  const changed = context.relayPayloadDigest('submission-A', { ...payload, email: 'other@example.invalid' });
  assert.equal(identityA, retryA, 'same canonical payload has stable digest across retries');
  assert.notEqual(identityA, changed, 'different canonical payload has a different keyed digest');
  assert.notEqual(identityA, context.relayPayloadDigest('submission-B', payload), 'digest is bound to the event identity');
  const identityKeyDigest = crypto.createHmac('sha256', 'submission-A').update(JSON.stringify(payload)).digest('hex');
  assert.notEqual(identityA, identityKeyDigest, 'submission identity is never used as the HMAC key');
  assert.equal(identityA, crypto.createHmac('sha256', TEST_RELAY_DIGEST_SECRET).update('cabms-google-forms-relay-v2\nsubmission-A\n' + JSON.stringify(payload)).digest('base64url'));
  assert.doesNotMatch(identityA + JSON.stringify(payload), new RegExp(TEST_RELAY_DIGEST_SECRET));
});

test('Missing protected digest secret fails closed without fallback to endpoint auth tokens', () => {
  const properties = makeProperties(false); let fetches = 0; const logs = [];
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'missing-key-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; } }, Logger: { log: value => logs.push(String(value)) }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='a-long-endpoint-auth-token-that-is-not-a-digest-key';", context);
  context.onFormSubmit(makeFormEvent('missing-secret'));
  assert.equal(fetches, 0);
  assert.deepEqual(properties.getProperties(), {});
  assert.doesNotMatch(logs.join('\n'), /endpoint-auth-token|Synthetic Person|person@example/);
});

test('Google Forms does not send Worker-invalid data directly', () => {
  const sentPayloads = [];
  const alerts = [];
  const properties = makeProperties();
  let items = [];
  let responseId = 'blank-service-response';
  const logs = [];
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'form-1', getTitle: () => 'Test' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: {
      fetch: (_url, options) => {
        sentPayloads.push(JSON.parse(options.payload));
        return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ success: true, enquiry: { id: 'ENQ-SYNTHETIC' } }) };
      },
    },
    Logger: { log: value => logs.push(String(value)) },
    MailApp: { sendEmail: (_to, _subject, body) => alerts.push(body) },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token'; CONFIG.ALERT_EMAIL='qa@example.invalid';", context);
  const event = {
    response: {
      getId: () => responseId,
      getTimestamp: () => new Date('2026-12-13T00:00:00Z'),
      getItemResponses: () => items,
    },
  };
  items = [
        { getItem: () => ({ getTitle: () => 'Your Name' }), getResponse: () => 'Synthetic Person' },
        { getItem: () => ({ getTitle: () => 'Email Address' }), getResponse: () => 'person@example.invalid' },
        { getItem: () => ({ getTitle: () => 'Contact Number' }), getResponse: () => '0000000000' },
  ];
  context.onFormSubmit(event);
  assert.equal(sentPayloads.length, 0, 'blank service is not sent directly to the strict Worker contract');

  items = [
    { getItem: () => ({ getTitle: () => 'Email Address' }), getResponse: () => 'person@example.invalid' },
    { getItem: () => ({ getTitle: () => 'Contact Number' }), getResponse: () => '0000000000' },
    { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Solar repair' },
  ];
  context.onFormSubmit(event);
  assert.equal(sentPayloads.length, 0, 'blank name is not sent directly to the strict Worker contract');
  assert.equal(alerts.length, 2, 'incomplete direct submissions are reported for manual recovery');
  assert.match(alerts[0], /gform_solarcell_[A-Za-z0-9_-]{43}/);
  responseId = 'missing-name-response';
  context.onFormSubmit(event);
  assert.equal(Object.keys(properties.getProperties()).filter(key => key.startsWith('cabms_pending_')).length, 0, 'locally invalid direct Form responses do not consume pending capacity');
  assert.match(logs.join('\n'), /no request was sent/i);
  assert.doesNotMatch(logs.join('\n'), /may have reached|could have persisted/i, 'pre-send validation is not reported as ambiguous dispatch');
});

test('Google Forms keeps telephone classification precise, normalizes email, and preserves form URL', () => {
  const sent = [];
  const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'form-1', getTitle: () => 'Synthetic Form', getPublishedUrl: () => 'https://docs.google.com/forms/d/synthetic/viewform' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => { sent.push(JSON.parse(options.payload)); return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-SYNTHETIC' } }) }; } },
    Logger: { log: () => {} },
    MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit({ response: {
    getId: () => 'response-precise-classification', getTimestamp: () => new Date(),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Full Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Email Address' }), getResponse: () => 'PERSON@EXAMPLE.INVALID' },
      { getItem: () => ({ getTitle: () => 'Telephone' }), getResponse: () => '0412345678' },
      { getItem: () => ({ getTitle: () => 'Hotel type' }), getResponse: () => 'Apartment' },
      { getItem: () => ({ getTitle: () => 'Tell us about the issue' }), getResponse: () => 'Synthetic detail' },
      { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Synthetic service' },
    ],
  } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].email, 'person@example.invalid');
  assert.equal(sent[0].phone, '0412345678');
  assert.match(sent[0].notes, /Hotel type: Apartment/);
  assert.match(sent[0].notes, /Synthetic detail/);
  assert.equal(sent[0].source_website, 'https://docs.google.com/forms/d/synthetic/viewform');
});

test('Respondent email fills only an unmapped email and redirect following is disabled in both modes', () => {
  const calls = [];
  const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'respondent-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => { calls.push(options); return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ success: true, local_saved: true, submission_id: '17' }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit({ response: {
    getId: () => 'respondent-email', getTimestamp: () => new Date(), getRespondentEmail: () => 'COLLECTED@EXAMPLE.INVALID',
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Phone' }), getResponse: () => '0412345678' },
      { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Synthetic service' },
    ],
  } });
  assert.equal(JSON.parse(calls[0].payload).email, 'collected@example.invalid');
  assert.equal(calls[0].followRedirects, false);
  vm.runInContext("CONFIG.ENDPOINT_URL='https://site.invalid/wp-json/cabms/v1/google-form-webhook'; CONFIG.WEBHOOK_SECRET='synthetic-secret';", context);
  context.onFormSubmit(makeFormEvent('redirect-off-wp'));
  assert.equal(calls[1].followRedirects, false);
});

test('Aging trigger installer creates one daily maintenance trigger and is idempotent', () => {
  const triggers = []; let created = 0;
  const context = { ScriptApp: {
    getProjectTriggers: () => triggers,
    newTrigger: name => ({ timeBased: () => ({ everyDays: days => ({ create: () => { created++; triggers.push({ getHandlerFunction: () => name, days }); } }) }) }),
  } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  context.installRelayAgingTrigger(); context.installRelayAgingTrigger();
  assert.equal(created, 1);
  assert.equal(triggers[0].days, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'reviewAgingRelayRecords');
});

test('Explicit abandoned-record closure requires age and confirmation without claiming delivery', () => {
  const properties = makeProperties();
  const context = { Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties }, Logger: { log: () => {} } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.WORKSPACE_ID='solarcell';", context);
  const identity = 'gform_solarcell_' + context.relayIdentityHash('old-form:old-response');
  const payload = { workspace_id: 'solarcell', customer_name: 'Synthetic', email: 'person@example.invalid', phone: '0412345678', service_requested: 'Synthetic', notes: '' };
  const record = { submission_id: identity, digest_version: 2, payload_digest: context.relayPayloadDigest(identity, payload), payload,
    status: 'uncertain', response_timestamp: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString() };
  const pendingKey = context.relayPendingKey(identity);
  properties.setProperty(pendingKey, JSON.stringify(record));
  assert.throws(() => context.manuallyCloseAbandonedRelayAttempt('old-form', 'old-response', 'wrong'), /exact no-receipt confirmation/);
  assert.equal(properties.getProperty(pendingKey) !== null, true, 'failed confirmation preserves the unresolved record');
  assert.equal(context.manuallyCloseAbandonedRelayAttempt('old-form', 'old-response', 'I_CONFIRM_ABANDON_NO_RECEIPT'), true);
  const receiptKey = context.relayTombstoneKey(identity);
  assert.equal(properties.getProperty(pendingKey), null, 'verified aged payload PII is removed after explicit closure');
  assert.equal(JSON.parse(properties.getProperty(receiptKey)).s, 'a', 'compact tombstone records abandoned-without-receipt outcome');
});

test('Aging notice is skipped when a verified receipt appears before send', () => {
  const properties = makeProperties();
  const context = { Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.WORKSPACE_ID='solarcell';", context);
  const id = 'gform_solarcell_' + context.relayIdentityHash('aging-form:aging-response');
  const pendingKey = context.relayPendingKey(id);
  const payload = { workspace_id: 'solarcell', customer_name: 'Synthetic', email: 'person@example.invalid', phone: '0412345678', service_requested: 'Synthetic' };
  const record = { submission_id: id, digest_version: 2, payload_digest: context.relayPayloadDigest(id, payload), payload,
    status: 'uncertain', created_at_ms: Date.now() - 8 * 24 * 60 * 60 * 1000,
    review_notice_claim_token: 'notice-token', review_notice_claimed_at_ms: Date.now() };
  properties.setProperty(pendingKey, JSON.stringify(record));
  const receiptKey = context.relayTombstoneKey(id);
  properties.setProperty(receiptKey, JSON.stringify(context.relayMakeReceipt(record.payload_digest, 'WP-17', 'accepted_by_wordpress', Date.now() + 90 * 24 * 60 * 60 * 1000)));
  assert.equal(context.relayNoticeIsCurrent({ pending_key: pendingKey, kind: 'review', notice_token: 'notice-token' }), false);
});

test('Disposable enquiry confirmation must bind the current workspace and endpoint', () => {
  let fetches = 0; const logs = [];
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'synthetic-test-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => makeProperties() },
    UrlFetchApp: { fetch: () => { fetches++; } }, Logger: { log: value => logs.push(String(value)) }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ALLOW_DISPOSABLE_TEST_ENQUIRY=true; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.INTAKE_TOKEN='synthetic';", context);
  context.testFormRelay('I_APPROVE_DISPOSABLE_TEST', 'solarcell', 'https://other.invalid/api/v1/public/enquiries');
  assert.equal(fetches, 0, 'a target different from the reviewed endpoint cannot send the disposable enquiry');
  assert.match(logs.join('\n'), /No enquiry sent/);
});

test('Google Forms ambiguous fetch failure reports the original idempotency key', () => {
  const alerts = [];
  const logs = [];
  const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'form-1', getTitle: () => 'Test' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { throw new Error('synthetic timeout after send'); } },
    Logger: { log: value => logs.push(String(value)) },
    MailApp: { sendEmail: (_to, _subject, body) => alerts.push(body) },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token'; CONFIG.ALERT_EMAIL='qa@example.invalid';", context);
  context.onFormSubmit({ response: {
    getId: () => 'stable-response-42', getTimestamp: () => new Date(),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Email' }), getResponse: () => 'person@example.invalid' },
      { getItem: () => ({ getTitle: () => 'Phone' }), getResponse: () => '0412345678' },
      { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Synthetic service' },
    ],
  } });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /gform_solarcell_[A-Za-z0-9_-]{43}/);
  assert.doesNotMatch(alerts[0], /Idempotency Key: unknown/);
  assert.match(logs.join('\n'), /dispatch was attempted.*may have persisted/i);
});

test('Spreadsheet row events fail closed without storing raw answers', () => {
  const sentKeys = [];
  const properties = makeProperties();
  const logs = [];
  let activeForm = null;
  const context = {
    FormApp: { getActiveForm: () => activeForm }, Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: {
      fetch: (_url, options) => {
        sentKeys.push(options.headers['Idempotency-Key']);
        return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-SYNTHETIC' } }) };
      },
    },
    Logger: { log: value => logs.push(String(value)) },
    MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='smart_home'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);

  const event = {
    namedValues: {
      'Your Name': ['Synthetic Contact'],
      'Email Address': ['spreadsheet@example.invalid'],
      'Contact Number': ['0412345678'],
      'Service Required': ['Synthetic installation'],
    },
    range: { getRow: () => 2, getSheet: () => ({ getSheetId: () => 0 }) },
  };
  context.onFormSubmit(event);
  assert.equal(sentKeys.length, 0);
  assert.deepEqual(properties.getProperties(), { cabms_relay_digest_secret: TEST_RELAY_DIGEST_SECRET }, 'spreadsheet event stores no pending reconciliation record');
  assert.match(logs.join('\n'), /spreadsheet row trigger.*unsupported.*no request was sent/i);
  activeForm = { getId: () => 'sheet-control-form', getTitle: () => 'Synthetic' };
  context.onFormSubmit(makeFormEvent('sheet-control-response'));
  assert.equal(sentKeys.length, 1, 'valid secret and a valid Form event prove dispatch works');
});

test('Direct Form identity is bounded; uncertain retries preserve payload and conflicts fail closed', () => {
  const requests = [];
  let interrupt = true; let activeFormId = 'form-stable-1';
  const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => activeFormId, getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => { requests.push({ key: options.headers['Idempotency-Key'], payload: options.payload }); if (interrupt) { interrupt = false; throw new Error('interrupted after request'); } return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-1' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const makeEvent = (id, email = 'person@example.invalid') => ({ response: {
    getId: () => id, getTimestamp: () => new Date('2026-12-13T00:00:00Z'),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Email' }), getResponse: () => email },
      { getItem: () => ({ getTitle: () => 'Phone' }), getResponse: () => '0412345678' },
      { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Synthetic service' },
    ],
  } });
  context.onFormSubmit(makeEvent('response-1', 'first@example.invalid'));
  context.onFormSubmit(makeEvent('response-1', 'changed@example.invalid'));
  context.onFormSubmit(makeEvent('response-1', 'first@example.invalid'));
  context.onFormSubmit(makeEvent('response-1', 'changed-after-confirmation@example.invalid'));
  context.onFormSubmit(makeEvent('response-2'));
  activeFormId = 'form-stable-2';
  context.onFormSubmit(makeEvent('response-1'));
  assert.equal(requests.length, 4);
  assert.equal(requests[0].key, requests[1].key);
  assert.equal(requests[0].payload, requests[1].payload, 'uncertain retry preserves the originally saved payload');
  assert.notEqual(requests[0].key, requests[2].key, 'distinct response IDs get distinct keys');
  assert.notEqual(requests[0].key, requests[3].key, 'different Form IDs get distinct keys for same response ID');
  const receipts = getRelayRecords(properties);
  assert.equal(receipts.length, 3, 'each accepted Form/response event has one receipt tombstone');
  assert.ok(receipts.every(record => record.v === 2 && record.s === 'w'));
  assert.ok(receipts.every(record => !JSON.stringify(record).match(/Synthetic Person|first@example|0412345678|site_address|notes|"payload":/)), 'tombstones contain no submission PII or raw payload');
  for (const { key } of requests) {
    assert.ok(key.length <= 128);
    assert.match(key, /^[A-Za-z0-9._:-]{1,128}$/);
  }
});

test('Direct Form missing identity is not dispatched or stored; original response is the reconciliation source', () => {
  const properties = makeProperties(false); let sends = 0;
  const context = { FormApp: { getActiveForm: () => ({ getId: () => '', getTitle: () => 'Test' }) }, Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties }, UrlFetchApp: { fetch: () => { sends++; } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  context.onFormSubmit({ response: { getId: () => '', getTimestamp: () => new Date('2026-12-13T05:30:00+05:30'), getItemResponses: () => [] } });
  assert.equal(sends, 0);
  assert.deepEqual(properties.getProperties(), {});
});

test('Worker 200 replay confirms the same event key and separate responses create one event record each', () => {
  const requests = []; const properties = makeProperties(); let calls = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'form-replay', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => {
      requests.push({ key: options.headers['Idempotency-Key'], payload: options.payload });
      calls++;
      return { getResponseCode: () => calls === 1 ? 201 : 200, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-SYNTHETIC-1' } }) };
    } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const makeEvent = id => ({ response: {
    getId: () => id, getTimestamp: () => new Date('2026-12-13T00:00:00Z'),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Email' }), getResponse: () => 'person@example.invalid' },
      { getItem: () => ({ getTitle: () => 'Phone' }), getResponse: () => '0412345678' },
      { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Synthetic service' },
    ],
  } });
  context.onFormSubmit(makeEvent('response-replay'));
  context.onFormSubmit(makeEvent('response-replay'));
  context.onFormSubmit(makeEvent('response-distinct'));
  assert.equal(requests.length, 2, 'a durable tombstone suppresses duplicate network dispatch');
  assert.notEqual(requests[0].key, requests[1].key, 'a separate response receives a distinct key');
  const records = getRelayRecords(properties);
  assert.equal(records.length, 2, 'same response produces one tombstone; distinct response produces one more');
  assert.ok(records.every(record => record.v === 2 && record.s === 'w'));
});

test('WordPress webhook retries preserve the same deterministic identity and payload', () => {
  const requests = []; let first = true; const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'wp-form-1', getTitle: () => 'Synthetic WP Form' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => {
      requests.push({ key: options.headers['Idempotency-Key'], payload: options.payload, signature: options.headers['X-CABMS-Signature'] });
      if (first) { first = false; throw new Error('interrupted after WP accepted request'); }
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ success: true, local_saved: true, manual_review: true, submission_id: 42 }) };
    } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://site.invalid/wp-json/cabms/v1/google-form-webhook'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.WEBHOOK_SECRET='synthetic-secret';", context);
  const event = { response: {
    getId: () => 'wp-response-42', getTimestamp: () => new Date('2026-12-13T00:00:00Z'),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Synthetic Person' },
      { getItem: () => ({ getTitle: () => 'Email' }), getResponse: () => 'person@example.invalid' },
      { getItem: () => ({ getTitle: () => 'Phone' }), getResponse: () => '0412345678' },
    ],
  } };
  context.onFormSubmit(event); context.onFormSubmit(event); context.onFormSubmit(event);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].key, requests[1].key);
  assert.equal(requests[0].payload, requests[1].payload);
  assert.match(requests[0].signature, /^[A-Za-z0-9_-]+$/);
  assert.match(requests[1].signature, /^[A-Za-z0-9_-]+$/);
  const receipts = getRelayRecords(properties);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].v, 2);
  assert.equal(receipts[0].s, 'p');
  assert.ok(!JSON.stringify(receipts[0]).match(/Synthetic Person|person@example|0412345678|"payload":/));
});

test('Workspace mismatch response never settles a WordPress acceptance receipt', () => {
  const properties = makeProperties(); const calls = []; const logs = [];
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'solar-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (_url, options) => { calls.push(options); return { getResponseCode: () => 422, getContentText: () => JSON.stringify({ success: false, local_saved: false, error: 'workspace mismatch' }) }; } },
    Logger: { log: value => logs.push(String(value)) }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://site.invalid/wp-json/cabms/v1/google-form-webhook'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.WEBHOOK_SECRET='synthetic-secret';", context);
  context.onFormSubmit(makeFormEvent('workspace-mismatch'));
  assert.equal(JSON.parse(calls[0].payload).workspace_id, 'solarcell');
  const keys = Object.keys(properties.getProperties());
  assert.equal(keys.filter(key => key.startsWith('cabms_receipt_')).length, 0, 'a mismatch cannot create an accepted receipt');
  assert.equal(getRelayRecords(properties).filter(record => record.status === 'uncertain').length, 1, 'the original event stays recoverable under its original key');
  assert.match(logs.join('\n'), /did not confirm durable local acceptance/i);
});

test('Concurrent duplicate Form events claim once while the first network request is active', () => {
  const properties = makeProperties(); let context; let fetches = 0; let nested = false;
  context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'concurrent-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => {
      fetches++;
      if (!nested) { nested = true; context.onFormSubmit(makeFormEvent('same-response')); }
      return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-CONCURRENT' } }) };
    } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit(makeFormEvent('same-response'));
  assert.equal(fetches, 1, 'second invocation sees dispatching state and does not send');
  const records = getRelayRecords(properties);
  assert.equal(records.length, 1);
  assert.equal(records[0].v, 2);
  assert.equal(records[0].s, 'w');
});

test('Lock acquisition failures cannot mutate another attempt or settle a receipt', () => {
  const properties = makeProperties(); const lockState = {}; let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'lock-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(lockState), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; throw new Error('ambiguous first delivery'); } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const event = makeFormEvent('lock-response');
  context.onFormSubmit(event);
  const idempotencyKey = 'gform_solarcell_' + context.relayIdentityHash('lock-form:lock-response');
  const pendingKey = context.relayPendingKey(idempotencyKey);
  const uncertainBeforeLockFailure = properties.getProperty(pendingKey);
  lockState.failNext = 1;
  context.onFormSubmit(event);
  assert.equal(fetches, 1, 'a failed initial lock acquisition does not dispatch');
  assert.equal(properties.getProperty(pendingKey), uncertainBeforeLockFailure, 'lock failure has no token and cannot mutate another attempt state');

  const receiptProperties = makeProperties(); const receiptLockState = {}; let receiptFetches = 0;
  const receiptContext = {
    FormApp: { getActiveForm: () => ({ getId: () => 'receipt-lock-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(receiptLockState), PropertiesService: { getScriptProperties: () => receiptProperties },
    UrlFetchApp: { fetch: () => {
      receiptFetches++;
      receiptLockState.failNext = 2;
      return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-LOCK' } }) };
    } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(receiptContext); vm.runInContext(source, receiptContext, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", receiptContext);
  receiptContext.onFormSubmit(makeFormEvent('receipt-lock-response'));
  const receiptIdempotencyKey = 'gform_solarcell_' + receiptContext.relayIdentityHash('receipt-lock-form:receipt-lock-response');
  const receiptPendingKey = receiptContext.relayPendingKey(receiptIdempotencyKey);
  const stillOwned = JSON.parse(receiptProperties.getProperty(receiptPendingKey));
  assert.equal(receiptFetches, 1);
  assert.equal(stillOwned.status, 'dispatching', 'failed receipt lock cannot clear or rewrite the active attempt');
  assert.ok(stillOwned.attempt_token);
  assert.equal(receiptProperties.getProperty(receiptContext.relayTombstoneKey(receiptIdempotencyKey)), null);
});

test('Stale attempt failures and successes cannot mutate a newer attempt state', () => {
  const runRace = staleAttemptResult => {
    const properties = makeProperties(); let context; let calls = 0; let firstToken = ''; let secondToken = '';
    const contextDate = Date;
    const contextSetup = {
      FormApp: { getActiveForm: () => ({ getId: () => 'stale-form', getTitle: () => 'Synthetic' }) },
      Date: contextDate, Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
      UrlFetchApp: { fetch: () => {
        calls++;
        const idempotencyKey = 'gform_solarcell_' + context.relayIdentityHash('stale-form:stale-response');
        const pendingKey = context.relayPendingKey(idempotencyKey);
        const active = JSON.parse(properties.getProperty(pendingKey));
        if (calls === 1) {
          firstToken = active.attempt_token;
          const originalNow = Date.now;
          try {
            Date.now = () => originalNow() + 8 * 60 * 1000;
            context.onFormSubmit(makeFormEvent('stale-response'));
          } finally { Date.now = originalNow; }
          if (staleAttemptResult === 'failure') throw new Error('late failure from stale attempt');
          return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-STALE-A' } }) };
        }
        secondToken = active.attempt_token;
        return { getResponseCode: () => 503, getContentText: () => JSON.stringify({ code: 'TEMPORARY' }) };
      } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
    };
    context = contextSetup;
    vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
    vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
    context.onFormSubmit(makeFormEvent('stale-response'));
    const idempotencyKey = 'gform_solarcell_' + context.relayIdentityHash('stale-form:stale-response');
    const pendingKey = context.relayPendingKey(idempotencyKey);
    const record = JSON.parse(properties.getProperty(pendingKey));
    assert.notEqual(firstToken, secondToken, 'stale recovery claims a fresh attempt token');
    assert.equal(record.attempt_token, secondToken, 'late completion cannot overwrite the newer attempt owner');
    assert.equal(record.status, 'uncertain', 'newer attempt uncertainty remains intact');
    assert.equal(properties.getProperty(context.relayTombstoneKey(idempotencyKey)), null, 'stale success cannot settle the newer attempt');
  };
  runRace('failure');
  runRace('success');
});

test('Pending record count cap blocks new submissions but permits existing retry and receipt settlement', () => {
  const properties = makeProperties(); let mode = 'interrupt'; let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'capacity-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; if (mode === 'interrupt') throw new Error('ambiguous timeout'); return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-CAPACITY' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  for (let i = 0; i < 100; i++) context.onFormSubmit(makeFormEvent('capacity-' + i));
  const pendingBefore = getRelayRecords(properties);
  assert.equal(pendingBefore.length, 100);
  assert.ok(pendingBefore.every(record => record.status === 'uncertain'));
  context.onFormSubmit(makeFormEvent('capacity-blocked'));
  assert.equal(fetches, 100, 'new identity is rejected at count cap');
  mode = 'receipt';
  context.onFormSubmit(makeFormEvent('capacity-0'));
  assert.equal(fetches, 101, 'existing identity retries at cap');
  const finalRecords = getRelayRecords(properties);
  assert.equal(finalRecords.length, 100);
  assert.equal(finalRecords.filter(record => record.v === 2).length, 1);
});

test('Oversized UTF-8 pending values fail closed before any network request', () => {
  const properties = makeProperties(false); let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'size-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; return { getResponseCode: () => 201, getContentText: () => '{"enquiry":{"id":"ENQ"}}' }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit(makeFormEvent('oversized', { notes: 'é'.repeat(5000) }));
  assert.equal(fetches, 0);
  assert.deepEqual(properties.getProperties(), {});
});

test('Pending byte budget and combined ScriptProperties budget reject new identities', () => {
  const properties = makeProperties(); let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'bytes-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; return { getResponseCode: () => 201, getContentText: () => '{"enquiry":{"id":"ENQ"}}' }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  for (let i = 0; i < 100; i++) context.onFormSubmit(makeFormEvent('bytes-' + i, { notes: 'x'.repeat(2100) }));
  const records = Object.entries(properties.getProperties()).filter(([key]) => key.startsWith('cabms_pending_'));
  const pendingBytes = records.reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
  assert.ok(records.length < 100, 'pending byte cap fills before the count cap for these records');
  assert.ok(pendingBytes <= 240 * 1024);
  assert.equal(fetches, 0, 'incomplete oversized notes remain local for review');

  const totalProperties = makeProperties();
  for (let i = 0; i < 43; i++) totalProperties.setProperty('config_' + i, 'm'.repeat(8 * 1024 - 10));
  const totalContext = {
    FormApp: { getActiveForm: () => ({ getId: () => 'total-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => totalProperties },
    UrlFetchApp: { fetch: () => { fetches++; } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(totalContext); vm.runInContext(source, totalContext, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", totalContext);
  totalContext.onFormSubmit(makeFormEvent('total-blocked', { notes: 'x'.repeat(6000) }));
  assert.equal(fetches, 0, 'combined 350 KB budget includes unrelated config/meta properties');
  assert.equal(Object.keys(totalProperties.getProperties()).length, 44);
});

test('Receipt tombstone expires after 90 days and an old Form response cannot redispatch', () => {
  const properties = makeProperties(); let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'expiry-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-EXPIRY' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const original = makeFormEvent('expired-response');
  context.onFormSubmit(original);
  const tombstoneKey = context.relayTombstoneKey('gform_solarcell_' + context.relayIdentityHash('expiry-form:expired-response'));
  const tombstone = JSON.parse(properties.getProperty(tombstoneKey));
  assert.ok(Math.abs((tombstone.x - Date.now()) - 90 * 24 * 60 * 60 * 1000) < 100);
  tombstone.x = 1;
  properties.setProperty(tombstoneKey, JSON.stringify(tombstone));
  context.onFormSubmit(makeFormEvent('fresh-response'));
  assert.equal(properties.getProperty(tombstoneKey), null, 'expired PII-free tombstone is removed on the next valid event');
  context.onFormSubmit(makeFormEvent('expired-response', { timestamp: '2026-01-01T00:00:00Z' }));
  assert.equal(fetches, 2, 'old response remains fail-closed after tombstone expiry');
});

test('Authorized manual receipt settlement replaces PII payload near total capacity', () => {
  const properties = makeProperties(); const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'manual-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { throw new Error('ambiguous timeout'); } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit(makeFormEvent('manual-response'));
  let totalBytes = () => Object.entries(properties.getProperties()).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
  let filler = 0;
  while (totalBytes() < 349 * 1024) {
    const remaining = 349 * 1024 - totalBytes();
    const keyName = 'meta_' + filler++;
    const valueLength = Math.max(0, Math.min(8000, remaining - Buffer.byteLength(keyName)));
    properties.setProperty(keyName, 'm'.repeat(valueLength));
  }
  assert.ok(totalBytes() >= 349 * 1024);
  const key = 'gform_solarcell_' + context.relayIdentityHash('manual-form:manual-response');
  assert.throws(() => context.manuallyReconcileRelayReceipt('manual-form', 'manual-response', 'ENQ-MANUAL', 'wrong'), /exact verified-receipt confirmation/);
  assert.equal(context.manuallyReconcileRelayReceipt('manual-form', 'manual-response', 'ENQ-MANUAL', 'I_CONFIRM_VERIFIED_RECEIPT'), true);
  const savedProperties = properties.getProperties();
  assert.equal(Object.keys(savedProperties).filter(name => name.startsWith('cabms_pending_')).length, 0);
  const receiptKey = 'cabms_receipt_' + context.relayIdentityHash(key);
  const tombstone = JSON.parse(savedProperties[receiptKey]);
  assert.equal(tombstone.v, 2);
  assert.equal(tombstone.s, 'm');
  assert.ok(tombstone.r.startsWith('ENQ-MANUAL'));
  assert.ok(!JSON.stringify(tombstone).match(/Synthetic Person|person@example|0412345678|"payload":/));
  assert.ok(totalBytes() <= 350 * 1024, 'settlement succeeds within reserved combined capacity');
});

test('Unresolved records are flagged at 7 days and escalated at 30 days without PII logs', () => {
  const properties = makeProperties(); const alerts = []; let clock = Date.now();
  class TestDate extends Date { static now() { return clock; } }
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'aging-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { throw new Error('timeout'); } }, Logger: { log: message => alerts.push(String(message)) },
    MailApp: { sendEmail: (_to, _subject, body) => alerts.push(String(body)) },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token'; CONFIG.ALERT_EMAIL='qa@example.invalid';", context);
  const event = makeFormEvent('aging-response');
  context.onFormSubmit(event);
  const pendingKey = 'cabms_pending_' + context.relayIdentityHash('gform_solarcell_' + context.relayIdentityHash('aging-form:aging-response'));
  const record = JSON.parse(properties.getProperty(pendingKey));
  record.created_at_ms = clock - 7 * 24 * 60 * 60 * 1000;
  properties.setProperty(pendingKey, JSON.stringify(record));
  assert.equal(context.reviewAgingRelayRecords(), 1);
  const reviewed = JSON.parse(properties.getProperty(pendingKey));
  assert.ok(reviewed.review_flagged_at_ms > 0);
  reviewed.created_at_ms = clock - 30 * 24 * 60 * 60 * 1000;
  delete reviewed.escalated_at_ms;
  properties.setProperty(pendingKey, JSON.stringify(reviewed));
  assert.equal(context.reviewAgingRelayRecords(), 1);
  const escalated = JSON.parse(properties.getProperty(pendingKey));
  assert.ok(escalated.escalated_at_ms > 0);
  const logText = alerts.join('\n');
  assert.doesNotMatch(logText, /Synthetic Person|person@example\.invalid|0412345678/);
  assert.match(logText, /7 days old/);
  assert.match(logText, /30 days old/);
  assert.ok(Buffer.byteLength(properties.getProperty(pendingKey)) <= 8 * 1024, 'aging metadata stays within the Apps Script value limit');
});

test('Aging notice retries after MailApp failure and never resends a notice that succeeded', () => {
  const properties = makeProperties(); let clock = Date.now(); let failFirstAgingEmail = true; let agingEmails = 0;
  class TestDate extends Date { static now() { return clock; } }
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'notice-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { throw new Error('synthetic ambiguous request'); } }, Logger: { log: () => {} },
    MailApp: { sendEmail: (_to, _subject, body) => { if (/at least 7 days old/.test(body)) { agingEmails++; if (failFirstAgingEmail) { failFirstAgingEmail = false; throw new Error('synthetic mail failure'); } } } },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token'; CONFIG.ALERT_EMAIL='qa@example.invalid';", context);
  context.onFormSubmit(makeFormEvent('notice-response', { timestamp: new Date(clock).toISOString() }));
  const key = 'gform_solarcell_' + context.relayIdentityHash('notice-form:notice-response');
  const pendingKey = context.relayPendingKey(key);
  const pending = JSON.parse(properties.getProperty(pendingKey));
  pending.created_at_ms = clock - 8 * 24 * 60 * 60 * 1000;
  properties.setProperty(pendingKey, JSON.stringify(pending));
  context.reviewAgingRelayRecords();
  context.reviewAgingRelayRecords();
  context.reviewAgingRelayRecords();
  assert.equal(agingEmails, 2, 'failed notice retries once; successful notice is recorded and not resent');
  assert.ok(JSON.parse(properties.getProperty(pendingKey)).review_notice_sent_at_ms);
});

test('Retry-triggered aging alert retries failed mail without resending a delivered alert after receipt', () => {
  const properties = makeProperties(); let clock = Date.now(); let failFirstAgingEmail = true; let agingEmails = 0; let fetches = 0;
  class TestDate extends Date { static now() { return clock; } }
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'retry-notice-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; if (fetches === 1) throw new Error('ambiguous first request'); if (fetches === 2) return { getResponseCode: () => 503, getContentText: () => '{"code":"TEMPORARY"}' }; return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-NOTICE' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: (_to, _subject, body) => { if (/at least 7 days old/.test(body)) { agingEmails++; if (failFirstAgingEmail) { failFirstAgingEmail = false; throw new Error('synthetic aging mail failure'); } } } },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token'; CONFIG.ALERT_EMAIL='qa@example.invalid';", context);
  const event = makeFormEvent('retry-notice-response', { timestamp: new Date(clock).toISOString() });
  context.onFormSubmit(event);
  const key = 'gform_solarcell_' + context.relayIdentityHash('retry-notice-form:retry-notice-response');
  const pendingKey = context.relayPendingKey(key);
  const pending = JSON.parse(properties.getProperty(pendingKey));
  pending.created_at_ms = clock - 8 * 24 * 60 * 60 * 1000;
  properties.setProperty(pendingKey, JSON.stringify(pending));
  context.onFormSubmit(event); context.onFormSubmit(event); context.onFormSubmit(event);
  assert.equal(fetches, 3, 'two retry attempts precede one confirmed receipt; final replay is suppressed');
  assert.equal(agingEmails, 2, 'failed retry-triggered notice is retried once and delivered notice is not resent');
  assert.equal(properties.getProperty(pendingKey), null);
});

test('Receipt v2 compacts to a bounded pair and repeated receipt churn stays within configured storage caps', () => {
  const properties = makeProperties(); let clock = Date.now();
  class TestDate extends Date { static now() { return clock; } }
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'churn-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-' + 'x'.repeat(38) } }) }) },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  for (let i = 0; i < 500; i++) {
    context.onFormSubmit(makeFormEvent('churn-' + i, { timestamp: new Date(clock).toISOString() }));
    clock += 1;
  }
  const entries = Object.entries(properties.getProperties()).filter(([key]) => key.startsWith('cabms_receipt_'));
  assert.equal(entries.length, 500);
  assert.ok(entries.every(([key, value]) => Buffer.byteLength(key) + Buffer.byteLength(value) <= 200));
  assert.ok(entries.reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0) <= 100 * 1024);
  assert.ok(Object.values(properties.getProperties()).every(value => Buffer.byteLength(value) <= 8 * 1024));
  assert.ok(entries.every(([, value]) => { const receipt = JSON.parse(value); return receipt.v === 2 && /^[A-Za-z0-9_-]{43}$/.test(receipt.d) && receipt.r.length <= 40 && receipt.s.length === 1 && Number.isFinite(receipt.x); }));
});

test('Stored retry uses original idempotency key and exact payload and refuses changed workspace or endpoint', () => {
  const properties = makeProperties(); const requests = []; let fail = true;
  let endpoint = 'https://worker.invalid/api/v1/public/enquiries';
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'stored-retry-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (url, options) => { requests.push({ url, key: options.headers['Idempotency-Key'], payload: options.payload }); if (fail) { fail = false; throw new Error('synthetic interruption'); } return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-STORED' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const event = makeFormEvent('stored-response', { notes: 'original note' });
  context.onFormSubmit(event);
  const key = 'gform_solarcell_' + context.relayIdentityHash('stored-retry-form:stored-response');
  const original = JSON.parse(properties.getProperty(context.relayPendingKey(key))).payload;
  endpoint = 'https://other.invalid/api/v1/public/enquiries';
  vm.runInContext("CONFIG.ENDPOINT_URL='https://other.invalid/api/v1/public/enquiries';", context);
  context.retryStoredRelayAttempt(key, 'I_RETRY_STORED_PAYLOAD');
  assert.equal(requests.length, 1, 'destination mismatch sends nothing');
  endpoint = 'https://worker.invalid/api/v1/public/enquiries';
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries';", context);
  vm.runInContext("CONFIG.WORKSPACE_ID='smart_home';", context);
  context.retryStoredRelayAttempt(key, 'I_RETRY_STORED_PAYLOAD');
  vm.runInContext("CONFIG.WORKSPACE_ID='solarcell';", context);
  context.retryStoredRelayAttempt(key, 'I_RETRY_STORED_PAYLOAD');
  assert.equal(requests[1].key, requests[0].key);
  assert.deepEqual(JSON.parse(requests[1].payload), original);
});

test('Maintenance reconciles only exact digest receipts before aging and expiry; interrupted pending deletion preserves safe retry behavior', () => {
  let clock = Date.now(); let failDelete = false; let sends = 0;
  class TestDate extends Date { static now() { return clock; } }
  const base = makeProperties();
  const wrapped = {
    getProperty: key => base.getProperty(key),
    setProperty: (key, value) => base.setProperty(key, value),
    deleteProperty: key => { if (failDelete && key.startsWith('cabms_pending_')) throw new Error('synthetic delete interruption'); return base.deleteProperty(key); },
    getProperties: () => base.getProperties(),
  };
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'reconcile-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => wrapped },
    UrlFetchApp: { fetch: () => { sends++; return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-RECON' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  failDelete = true; context.onFormSubmit(makeFormEvent('reconcile-response', { timestamp: new Date(clock).toISOString() }));
  const key = 'gform_solarcell_' + context.relayIdentityHash('reconcile-form:reconcile-response');
  const pendingKey = context.relayPendingKey(key);
  assert.ok(base.getProperty(pendingKey), 'failed delete leaves original payload for safe recovery');
  const receiptKey = context.relayTombstoneKey(key);
  const exactReceipt = JSON.parse(base.getProperty(receiptKey));
  exactReceipt.d = 'x'.repeat(43);
  base.setProperty(receiptKey, JSON.stringify(exactReceipt));
  context.reviewAgingRelayRecords();
  assert.ok(base.getProperty(pendingKey), 'mismatched digest cannot authorize PII deletion');
  exactReceipt.d = JSON.parse(base.getProperty(pendingKey)).payload_digest;
  base.setProperty(receiptKey, JSON.stringify(exactReceipt));
  assert.equal(context.reviewAgingRelayRecords(), 0, 'receipt matched pending record is not aged or alerted');
  assert.equal(sends, 1);
  failDelete = false;
  assert.equal(context.reviewAgingRelayRecords(), 0);
  assert.equal(base.getProperty(pendingKey), null, 'maintenance removes PII only after exact receipt digest match');
  assert.ok(base.getProperty(context.relayTombstoneKey(key)));
});

test('Repeated PII cleanup failures retain an expired receipt until cleanup succeeds', () => {
  let clock = Date.UTC(2026, 0, 1); let failDelete = true; let sends = 0;
  class TestDate extends Date { static now() { return clock; } }
  const base = makeProperties();
  const wrapped = {
    getProperty: key => base.getProperty(key),
    setProperty: (key, value) => base.setProperty(key, value),
    deleteProperty: key => { if (failDelete && key.startsWith('cabms_pending_')) throw new Error('synthetic repeated cleanup interruption'); return base.deleteProperty(key); },
    getProperties: () => base.getProperties(),
  };
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'cleanup-expiry-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => wrapped },
    UrlFetchApp: { fetch: () => { sends++; return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-CLEANUP-EXPIRY' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const event = makeFormEvent('cleanup-expiry-response', { timestamp: new Date(clock).toISOString() });
  context.onFormSubmit(event);
  const key = 'gform_solarcell_' + context.relayIdentityHash('cleanup-expiry-form:cleanup-expiry-response');
  const pendingKey = context.relayPendingKey(key); const receiptKey = context.relayTombstoneKey(key);
  assert.ok(base.getProperty(pendingKey), 'first cleanup failure preserves original payload');
  clock += 90 * 24 * 60 * 60 * 1000 + 1;
  context.reviewAgingRelayRecords();
  assert.ok(base.getProperty(pendingKey), 'repeated cleanup failure retains pending payload for exact reconciliation');
  assert.ok(base.getProperty(receiptKey), 'expired receipt remains while matching PII is still present');
  context.onFormSubmit(event);
  assert.equal(sends, 1, 'expired replay cannot create a second Worker request while cleanup is blocked');
  failDelete = false;
  context.reviewAgingRelayRecords();
  assert.equal(base.getProperty(pendingKey), null, 'later maintenance removes PII after exact digest receipt matches');
  assert.equal(base.getProperty(receiptKey), null, 'receipt expires after successful PII cleanup');
});

test('Admission reserves receipt outcomes across churn and settlement replaces one reserved pending slot', () => {
  const properties = makeProperties(); let mode = 'success'; let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'reserve-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; if (mode === 'interrupt') throw new Error('synthetic ambiguous transport'); return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-RESERVE' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  for (let i = 0; i < 400; i++) context.onFormSubmit(makeFormEvent('reserve-done-' + i));
  mode = 'interrupt';
  for (let i = 0; i < 100; i++) context.onFormSubmit(makeFormEvent('reserve-pending-' + i));
  const keyFor = i => 'gform_solarcell_' + context.relayIdentityHash('reserve-form:reserve-pending-' + i);
  let all = Object.entries(properties.getProperties());
  assert.equal(all.filter(([key]) => key.startsWith('cabms_receipt_')).length, 400);
  assert.equal(all.filter(([key]) => key.startsWith('cabms_pending_')).length, 100);
  const rejectedKey = keyFor(101);
  context.onFormSubmit(makeFormEvent('reserve-pending-101'));
  assert.equal(fetches, 500, 'new admission fails closed at 400 completed plus 100 reserved slots');
  assert.equal(properties.getProperty(context.relayPendingKey(rejectedKey)), null);
  mode = 'success'; context.onFormSubmit(makeFormEvent('reserve-pending-0'));
  all = Object.entries(properties.getProperties());
  assert.equal(all.filter(([key]) => key.startsWith('cabms_receipt_')).length, 401);
  assert.equal(all.filter(([key]) => key.startsWith('cabms_pending_')).length, 99);
  assert.equal(fetches, 501, 'settlement remains available and replaces its reserved pending slot');
  assert.ok(all.filter(([key]) => key.startsWith('cabms_receipt_')).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0) <= 100 * 1024);
});

test('Pending admission rejects values whose claim token and two future aging timestamps exceed 8 KiB', () => {
  const properties = makeProperties(); const context = {
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  const identity = 'gform_solarcell_' + 'a'.repeat(43);
  let record = { submission_id: identity, digest_version: 2, payload_digest: 'b'.repeat(43), destination_digest: 'c'.repeat(43), payload: { workspace_id: 'solarcell', customer_name: 'Synthetic', email: '', phone: '', service_requested: 'Test', notes: '' }, status: 'dispatching', created_at_ms: 1800000000000, updated_at_ms: 1800000000000, response_timestamp: '2026-12-13T00:00:00.000Z', attempt_started_at_ms: 1800000000000, review_flagged_at_ms: null, escalated_at_ms: null, attempt_token: 'short-token' };
  while (Buffer.byteLength(JSON.stringify(record)) <= 8 * 1024 && context.relayReservedPendingBytes(record) <= 8 * 1024) record.payload.notes += 'x';
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= 8 * 1024);
  assert.ok(context.relayReservedPendingBytes(record) > 8 * 1024, 'synthetic candidate only crosses limit after reserved metadata is included');
  assert.throws(() => context.ensureRelayAdmission(properties, context.relayPendingKey(identity), JSON.stringify(record)), /claim and aging metadata/);
  assert.deepEqual(properties.getProperties(), { cabms_relay_digest_secret: TEST_RELAY_DIGEST_SECRET }, 'no partial pending value is stored');
});

test('UTF-8 pending value accepts the exact reserved byte boundary and rejects the next multibyte character', () => {
  const properties = makeProperties();
  const context = { Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties } };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  const identity = 'gform_solarcell_' + 'm'.repeat(43);
  const buildRecord = count => ({ submission_id: identity, digest_version: 2, payload_digest: 'd'.repeat(43), destination_digest: 'e'.repeat(43), payload: { workspace_id: 'solarcell', customer_name: 'Synthetic', email: '', phone: '', service_requested: 'Test', notes: 'é'.repeat(count) }, status: 'dispatching', created_at_ms: 1800000000000, updated_at_ms: 1800000000000, response_timestamp: '2026-12-13T00:00:00.000Z', attempt_started_at_ms: 1800000000000, review_flagged_at_ms: null, escalated_at_ms: null, attempt_token: 'short-token' });
  let low = 0, high = 8192;
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (context.relayReservedPendingBytes(buildRecord(mid)) <= 8192) low = mid; else high = mid - 1; }
  const atLimit = buildRecord(low); const overLimit = buildRecord(low + 1);
  assert.ok(context.relayReservedPendingBytes(atLimit) <= 8192);
  assert.ok(context.relayReservedPendingBytes(overLimit) > 8192);
  assert.doesNotThrow(() => context.ensureRelayAdmission(properties, context.relayPendingKey(identity), JSON.stringify(atLimit)));
  assert.throws(() => context.ensureRelayAdmission(properties, context.relayPendingKey(identity), JSON.stringify(overLimit)), /claim and aging metadata/);
  assert.deepEqual(properties.getProperties(), { cabms_relay_digest_secret: TEST_RELAY_DIGEST_SECRET });
});

test('Ninety-day cutoff uses the clock read after lock acquisition and lock contention never changes relay state', () => {
  const responseMs = Date.UTC(2026, 0, 1); let clock = responseMs; let fetches = 0; let lockCalls = 0;
  class TestDate extends Date { static now() { return clock; } }
  const properties = makeProperties();
  const context = {
    Date: TestDate,
    FormApp: { getActiveForm: () => ({ getId: () => 'clock-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(),
    LockService: { getScriptLock: () => ({ waitLock: () => { lockCalls++; clock = responseMs + 90 * 24 * 60 * 60 * 1000; }, releaseLock: () => {} }) },
    PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit(makeFormEvent('clock-cutoff', { timestamp: new Date(responseMs).toISOString() }));
  assert.equal(lockCalls, 1);
  assert.equal(fetches, 0, 'at the exact 90-day boundary the post-lock clock rejects dispatch');
  assert.deepEqual(properties.getProperties(), { cabms_relay_digest_secret: TEST_RELAY_DIGEST_SECRET });

  const contentionProps = makeProperties(); let contentionClock = responseMs;
  class ContendedDate extends Date { static now() { return contentionClock; } }
  const contention = {
    Date: ContendedDate, Utilities: makeUtilities(), PropertiesService: { getScriptProperties: () => contentionProps },
    LockService: { getScriptLock: () => ({ waitLock: () => { throw new Error('synthetic lock contention'); }, releaseLock: () => {} }) },
  };
  vm.createContext(contention); vm.runInContext(source, contention, { filename: sourcePath });
  assert.throws(() => contention.reviewAgingRelayRecords(), /contention/);
  assert.deepEqual(contentionProps.getProperties(), { cabms_relay_digest_secret: TEST_RELAY_DIGEST_SECRET });
});

test('Legacy version-1 receipt is recognized until expiry and never parsed as version 2', () => {
  const properties = makeProperties(); let fetches = 0;
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'legacy-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { fetches++; return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ enquiry: { id: 'ENQ-LEGACY' } }) }; } },
    Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const event = makeFormEvent('legacy-response');
  const payload = { workspace_id: 'solarcell', customer_name: 'Synthetic Person', email: 'person@example.invalid', phone: '0412345678', service_requested: 'Synthetic service' };
  const key = 'gform_solarcell_' + context.relayIdentityHash('legacy-form:legacy-response');
  const legacyDigest = crypto.createHmac('sha256', TEST_RELAY_DIGEST_SECRET).update(JSON.stringify(payload)).digest('hex');
  properties.setProperty(context.relayTombstoneKey(key), JSON.stringify({ submission_id: key, payload_digest: legacyDigest, status: 'confirmed_by_worker', receipt_id: 'ENQ-OLD', expires_at_ms: Date.now() + 60_000 }));
  context.onFormSubmit(event);
  assert.equal(fetches, 0);
  assert.equal(JSON.parse(properties.getProperty(context.relayTombstoneKey(key))).v, undefined);
});

test('A verified manual receipt safely migrates an unchanged legacy pending record to v2', () => {
  const properties = makeProperties();
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'legacy-pending-form', getTitle: () => 'Synthetic' }) },
    Utilities: makeUtilities(), LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: () => { throw new Error('synthetic ambiguous failure'); } }, Logger: { log: () => {} }, MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context); vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  context.onFormSubmit(makeFormEvent('legacy-pending-response'));
  const key = 'gform_solarcell_' + context.relayIdentityHash('legacy-pending-form:legacy-pending-response');
  const pendingKey = context.relayPendingKey(key);
  const record = JSON.parse(properties.getProperty(pendingKey));
  delete record.digest_version; delete record.destination_digest;
  record.payload_digest = crypto.createHmac('sha256', TEST_RELAY_DIGEST_SECRET).update(JSON.stringify(record.payload)).digest('hex');
  properties.setProperty(pendingKey, JSON.stringify(record));
  assert.equal(context.manuallyReconcileRelayReceipt('legacy-pending-form', 'legacy-pending-response', 'ENQ-LEGACY-MANUAL', 'I_CONFIRM_VERIFIED_RECEIPT'), true);
  assert.equal(properties.getProperty(pendingKey), null);
  const migrated = JSON.parse(properties.getProperty(context.relayTombstoneKey(key)));
  assert.equal(migrated.v, 2);
  assert.equal(migrated.d, context.relayPayloadDigest(key, record.payload));
});

test('Google Forms persistence test endpoint is limited to loopback webhook URLs', () => {
  for (const endpoint of [
    'http://127.0.0.1:8090/wp-json/cabms/v1/google-form-webhook',
    'https://localhost/wp-json/cabms/v1/google-form-webhook',
    'http://[::1]:8090/wp-json/cabms/v1/google-form-webhook',
  ]) {
    assert.equal(isApprovedWpTestEndpoint(endpoint), true, endpoint);
  }
  for (const endpoint of [
    'https://example.invalid/wp-json/cabms/v1/google-form-webhook',
    'http://127.0.0.1.evil.invalid/wp-json/cabms/v1/google-form-webhook',
    'http://user@127.0.0.1/wp-json/cabms/v1/google-form-webhook',
    'http://@127.0.0.1/wp-json/cabms/v1/google-form-webhook',
    'http://127.0.0.1/wp-json/cabms/v1/google-form-webhook/extra',
    'http://127.0.0.1/wp-json/cabms/v1/google-form-webhook?redirect=https://example.invalid',
    'http://127.0.0.1/wp-json/cabms/v1/google-form-webhook?',
    'http://127.0.0.1/wp-json/cabms/v1/google-form-webhook#fragment',
    'http://127.0.0.1/wp-json/cabms/v1/google-form-webhook#',
    'ftp://127.0.0.1/wp-json/cabms/v1/google-form-webhook',
    'not a URL',
  ]) {
    assert.equal(isApprovedWpTestEndpoint(endpoint), false, endpoint);
  }
});

test('Google Forms blank service reaches local WordPress review_required persistence', { skip: !process.env.CABMS_WP_TEST_E2E }, async () => {
  const endpoint = process.env.CABMS_WP_TEST_E2E;
  if (!isApprovedWpTestEndpoint(endpoint)) {
    throw new Error('CABMS_WP_TEST_E2E must be an HTTP(S) loopback URL for the exact WordPress webhook path.');
  }
  const container = process.env.CABMS_WP_TEST_CONTAINER || 'cabms-wp-test-wordpress';
  const secret = 'synthetic-wp-hmac-secret';
  const properties = makeProperties();
  const sentRequests = [];
  const context = {
    FormApp: { getActiveForm: () => ({ getId: () => 'synthetic-e2e-form', getTitle: () => 'Synthetic E2E' }) },
    Utilities: {
      ...makeUtilities(),
      computeHmacSha256Signature: (message, key) => [...crypto.createHmac('sha256', key).update(message).digest()],
    },
    LockService: makeLockService(), PropertiesService: { getScriptProperties: () => properties },
    UrlFetchApp: { fetch: (url, options) => {
      sentRequests.push({ url, options });
      return { getResponseCode: () => 200, getContentText: () => '{"success":true,"local_saved":true,"manual_review":true}' };
    } },
    Logger: { log: () => {} },
    MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext(`CONFIG.ENDPOINT_URL=${JSON.stringify(endpoint)}; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.WEBHOOK_SECRET=${JSON.stringify(secret)};`, context);
  const event = { response: {
    getId: () => 'synthetic-blank-service-e2e-' + crypto.randomUUID(),
    getTimestamp: () => new Date('2026-12-13T00:00:00Z'),
    getItemResponses: () => [
      { getItem: () => ({ getTitle: () => 'Your Name' }), getResponse: () => 'Synthetic Review Visitor' },
      { getItem: () => ({ getTitle: () => 'Email Address' }), getResponse: () => 'review-e2e@example.invalid' },
      { getItem: () => ({ getTitle: () => 'Contact Number' }), getResponse: () => '0412345678' },
    ],
  } };
  const settingsSnapshotPhp = `require '/var/www/html/wp-load.php'; global $wpdb; $name='cabms_lead_relay_settings'; $exists=(bool)$wpdb->get_var($wpdb->prepare('SELECT option_id FROM '.$wpdb->options.' WHERE option_name = %s', $name)); echo base64_encode(serialize(array('exists'=>$exists,'value'=>get_option($name, false))));`;
  const originalSettings = execFileSync('docker', ['exec', container, 'php', '-r', settingsSnapshotPhp], { encoding: 'utf8', timeout: 10_000 }).trim();
  let rowId = 0;
  try {
    const setupPhp = `require '/var/www/html/wp-load.php'; update_option('cabms_lead_relay_settings', array('workspace_id'=>'solarcell','intake_token'=>'synthetic-unused','intake_token_workspace_id'=>'solarcell','webhook_secret'=>'${secret}','enable_relay'=>true,'enable_email_backup'=>false));`;
    execFileSync('docker', ['exec', container, 'php', '-r', setupPhp], { stdio: 'pipe' });
    context.onFormSubmit(event);
    assert.equal(sentRequests.length, 1);
    const { url, options } = sentRequests[0];
    const signedTimestamp = options.headers['X-CABMS-Timestamp'];
    assert.equal(options.headers['X-CABMS-Signature'], crypto.createHmac('sha256', secret).update(signedTimestamp + '.' + options.payload).digest('hex'), 'request signature matches the WordPress verifier input');
    const response = await fetch(url, { method: 'POST', headers: options.headers, body: options.payload, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const responseText = await response.text();
    assert.match(response.headers.get('content-type') || '', /application\/json/, responseText.slice(0, 500));
    const receipt = JSON.parse(responseText);
    rowId = Number(receipt.submission_id);
    assert.equal(response.status, 200);
    assert.equal(receipt.local_saved, true, JSON.stringify(receipt));
    assert.equal(receipt.manual_review, true);

    assert.ok(Number.isInteger(rowId) && rowId > 0);
    const inspectPhp = `require '/var/www/html/wp-load.php'; require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-db.php'; $row=CABMS_Lead_DB::get_by_id(${rowId}); if (!$row) { fwrite(STDERR, 'row missing'); exit(2); } echo json_encode(array('customer_name'=>$row->customer_name,'service_requested'=>$row->service_requested,'sync_status'=>$row->sync_status));`;
    const stored = JSON.parse(execFileSync('docker', ['exec', container, 'php', '-r', inspectPhp], { encoding: 'utf8', timeout: 10_000 }));
    assert.deepEqual(stored, { customer_name: 'Synthetic Review Visitor', service_requested: '', sync_status: 'review_required' });
  } finally {
    if (rowId > 0) {
      const cleanupPhp = `require '/var/www/html/wp-load.php'; require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-db.php'; global $wpdb; $wpdb->delete(CABMS_Lead_DB::get_table_name(), array('id'=>${rowId}), array('%d'));`;
      execFileSync('docker', ['exec', container, 'php', '-r', cleanupPhp], { stdio: 'pipe', timeout: 10_000 });
    }
    const restorePhp = `require '/var/www/html/wp-load.php'; $saved=unserialize(base64_decode('${originalSettings}')); if (!empty($saved['exists'])) { update_option('cabms_lead_relay_settings', $saved['value']); } else { delete_option('cabms_lead_relay_settings'); }`;
    execFileSync('docker', ['exec', container, 'php', '-r', restorePhp], { stdio: 'pipe', timeout: 10_000 });
  }
});
