const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const sourcePath = path.resolve(__dirname, '../cabms-lead-relay/google-forms-relay.gs');
const source = fs.readFileSync(sourcePath, 'utf8');

test('Google Forms leaves missing name and service classification blank', () => {
  const sentPayloads = [];
  let items = [];
  const context = {
    FormApp: { getActiveForm: () => null },
    Utilities: { getUuid: () => 'synthetic-uuid' },
    UrlFetchApp: {
      fetch: (_url, options) => {
        sentPayloads.push(JSON.parse(options.payload));
        return { getResponseCode: () => 201, getContentText: () => JSON.stringify({ success: true, enquiry: { id: 'ENQ-SYNTHETIC' } }) };
      },
    },
    Logger: { log: () => {} },
    MailApp: { sendEmail: () => {} },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: sourcePath });
  vm.runInContext("CONFIG.ENDPOINT_URL='https://worker.invalid/api/v1/public/enquiries'; CONFIG.WORKSPACE_ID='solarcell'; CONFIG.INTAKE_TOKEN='synthetic-token';", context);
  const event = {
    response: {
      getId: () => 'response-1',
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
  assert.equal(sentPayloads[0].service_requested, '', 'missing classification must remain blank for review/validation');
  assert.equal(sentPayloads[0].customer_name, 'Synthetic Person');

  items = [
    { getItem: () => ({ getTitle: () => 'Email Address' }), getResponse: () => 'person@example.invalid' },
    { getItem: () => ({ getTitle: () => 'Contact Number' }), getResponse: () => '0000000000' },
    { getItem: () => ({ getTitle: () => 'Service Required' }), getResponse: () => 'Solar repair' },
  ];
  context.onFormSubmit(event);
  assert.equal(sentPayloads[1].customer_name, '', 'missing name must remain blank for review');
  assert.equal(sentPayloads[1].service_requested, 'Solar repair');
});

test('Google Forms blank service reaches local WordPress review_required persistence', { skip: !process.env.CABMS_WP_TEST_E2E }, async () => {
  const endpoint = process.env.CABMS_WP_TEST_E2E;
  const container = process.env.CABMS_WP_TEST_CONTAINER || 'cabms-wp-test-wordpress';
  const secret = 'synthetic-wp-hmac-secret';
  const sentRequests = [];
  const context = {
    FormApp: { getActiveForm: () => null },
    Utilities: {
      getUuid: () => 'synthetic-uuid',
      computeHmacSha256Signature: (message, key) => [...crypto.createHmac('sha256', key).update(message).digest()],
    },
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
  const setupPhp = `require '/var/www/html/wp-load.php'; update_option('cabms_lead_relay_settings', array('workspace_id'=>'solarcell','intake_token'=>'synthetic-unused','intake_token_workspace_id'=>'solarcell','webhook_secret'=>'${secret}','enable_relay'=>true,'enable_email_backup'=>false));`;
  execFileSync('docker', ['exec', container, 'php', '-r', setupPhp], { stdio: 'pipe' });
  context.onFormSubmit(event);
  assert.equal(sentRequests.length, 1);
  const { url, options } = sentRequests[0];
  let rowId = 0;
  try {
    const response = await fetch(url, { method: 'POST', headers: options.headers, body: options.payload, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const responseText = await response.text();
    assert.match(response.headers.get('content-type') || '', /application\/json/, responseText.slice(0, 500));
    const receipt = JSON.parse(responseText);
    assert.equal(response.status, 200);
    assert.equal(receipt.local_saved, true, JSON.stringify(receipt));
    assert.equal(receipt.manual_review, true);

    rowId = Number(receipt.submission_id);
    assert.ok(Number.isInteger(rowId) && rowId > 0);
    const inspectPhp = `require '/var/www/html/wp-load.php'; require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-db.php'; $row=CABMS_Lead_DB::get_by_id(${rowId}); if (!$row) { fwrite(STDERR, 'row missing'); exit(2); } echo json_encode(array('customer_name'=>$row->customer_name,'service_requested'=>$row->service_requested,'sync_status'=>$row->sync_status));`;
    const stored = JSON.parse(execFileSync('docker', ['exec', container, 'php', '-r', inspectPhp], { encoding: 'utf8', timeout: 10_000 }));
    assert.deepEqual(stored, { customer_name: 'Synthetic Review Visitor', service_requested: '', sync_status: 'review_required' });
  } finally {
    if (rowId > 0) {
      const cleanupPhp = `require '/var/www/html/wp-load.php'; require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-db.php'; global $wpdb; $wpdb->delete(CABMS_Lead_DB::get_table_name(), array('id'=>${rowId}), array('%d'));`;
      execFileSync('docker', ['exec', container, 'php', '-r', cleanupPhp], { stdio: 'pipe', timeout: 10_000 });
    }
  }
});
