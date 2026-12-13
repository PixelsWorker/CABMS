const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../cabms-lead-relay/assets/js/cctv-standalone-mirror.js');
const source = fs.readFileSync(sourcePath, 'utf8');

class SyntheticFormData {
  constructor(form) {
    this.values = new Map();
    if (form && form.values) {
      for (const [name, value] of Object.entries(form.values)) this.values.set(name, Array.isArray(value) ? [...value] : [value]);
    }
  }
  set(name, value) { this.values.set(name, [value]); }
  append(name, value) { this.values.set(name, [...(this.values.get(name) || []), value]); }
  get(name) { return (this.values.get(name) || [])[0] ?? null; }
  getAll(name) { return [...(this.values.get(name) || [])]; }
}

test('CCTV mirror reuses a pending key for retries and rotates after receipt or changed details', async () => {
  const pendingRequests = [];
  const listeners = {};
  const form = {
    values: { name: 'First Visitor', email: 'first@example.invalid', phone: '0412345678', suburb: 'Southport', property_type: 'Residential', message: 'First enquiry' },
    dataset: {},
    addEventListener: (event, callback) => { listeners[event] = callback; },
    reset: () => {
      form.values = { name: '', email: '', phone: '', suburb: '', property_type: '', message: '' };
      if (listeners.reset) listeners.reset();
    },
  };
  const context = {
    window: { CABMSCCTVMirror: { ajaxUrl: '/wp-admin/admin-ajax.php', formId: 'cctvContactForm' }, crypto: { randomUUID: (() => { let n = 0; return () => `synthetic-${++n}`; })() }, location: { href: 'https://cctv.example.invalid/contact' } },
    document: { readyState: 'complete', getElementById: id => id === 'cctvContactForm' ? form : null },
    FormData: SyntheticFormData,
    URLSearchParams,
    crypto: null,
    fetch: (_url, options) => {
      if (options.body instanceof URLSearchParams) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { nonce: 'synthetic-nonce' } }) });
      }
      const body = options.body;
      return new Promise(resolve => pendingRequests.push({ body, resolve }));
    },
  };
  vm.createContext(context);
  context.crypto = context.window.crypto;
  vm.runInContext(source, context, { filename: sourcePath });
  await new Promise(resolve => setImmediate(resolve));

  const submit = () => listeners.submit({ preventDefault() {} });
  const requestKey = index => pendingRequests[index].body.get('cabms_idempotency_key');
  const flush = () => new Promise(resolve => setImmediate(resolve));

  submit();
  await flush();
  const firstKey = requestKey(0);

  // A native form reset can happen independently of CABMS. Until CABMS gives
  // a local persistence receipt, resubmitting the same snapshot must reuse the key.
  form.reset();
  form.values = { name: 'First Visitor', email: 'first@example.invalid', phone: '0412345678', suburb: 'Southport', property_type: 'Residential', message: 'First enquiry' };
  submit();
  await flush();
  assert.equal(requestKey(1), firstKey, 'uncertain retry keeps the original key across form reset');

  form.values.message = 'Changed enquiry';
  submit();
  await flush();
  const changedKey = requestKey(2);
  assert.notEqual(changedKey, firstKey, 'changed details receive a distinct submission key');

  const localReceipt = submissionId => ({
    ok: true,
    json: () => Promise.resolve({ success: true, data: { local_saved: true, submission_id: submissionId } }),
  });
  pendingRequests[0].resolve(localReceipt(101));
  await flush();
  submit();
  await flush();
  assert.equal(requestKey(3), changedKey, 'an earlier receipt does not clear the newer pending submission key');

  pendingRequests[2].resolve(localReceipt(102));
  await flush();
  submit();
  await flush();
  const nextKey = requestKey(4);
  assert.notEqual(nextKey, changedKey, 'a new submission after a persistence receipt gets a new key');

  pendingRequests[4].resolve({ ok: true, json: () => Promise.resolve({ success: false, data: { message: 'local save failed' } }) });
  await flush();
  submit();
  await flush();
  assert.equal(requestKey(5), nextKey, 'failed local persistence keeps the key available for safe retry');

  for (const request of pendingRequests) request.resolve(localReceipt(103));
});

test('CCTV mirror retries nonce prefetch after a transient failure without stopping native submit', async () => {
  const listeners = {};
  const mirrorPosts = [];
  let nonceCalls = 0;
  let nativePrevented = false;
  const form = {
    values: { name: 'Retry Visitor', email: 'retry@example.invalid', phone: '0412345678', suburb: 'Southport', property_type: 'Residential', message: 'Retry nonce' },
    dataset: {},
    addEventListener: (event, callback) => { listeners[event] = callback; },
  };
  const context = {
    window: { CABMSCCTVMirror: { ajaxUrl: '/wp-admin/admin-ajax.php', formId: 'cctvContactForm' }, crypto: { randomUUID: () => 'nonce-retry-key' }, location: { href: 'https://cctv.example.invalid/contact' } },
    document: { readyState: 'complete', getElementById: id => id === 'cctvContactForm' ? form : null },
    FormData: SyntheticFormData,
    URLSearchParams,
    fetch: (_url, options) => {
      if (options.body instanceof URLSearchParams) {
        nonceCalls += 1;
        return nonceCalls === 1
          ? Promise.reject(new Error('synthetic transient nonce failure'))
          : Promise.resolve({ json: () => Promise.resolve({ success: true, data: { nonce: 'recovered-nonce' } }) });
      }
      mirrorPosts.push(options.body);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { local_saved: true, submission_id: 201 } }) });
    },
  };
  vm.createContext(context);
  context.crypto = context.window.crypto;
  vm.runInContext(source, context, { filename: sourcePath });
  const flush = () => new Promise(resolve => setImmediate(resolve));

  listeners.submit({ preventDefault() { nativePrevented = true; } });
  await flush();
  assert.equal(mirrorPosts.length, 0, 'failed nonce prefetch sends no mirror request');

  listeners.submit({ preventDefault() { nativePrevented = true; } });
  await flush();
  assert.equal(nonceCalls, 2, 'next submit retries nonce acquisition');
  assert.equal(mirrorPosts.length, 1, 'recovered nonce permits the local mirror request');
  assert.equal(mirrorPosts[0].get('cabms_mirror_nonce'), 'recovered-nonce', 'mirror uses the recovered nonce');
  assert.equal(nativePrevented, false, 'mirror never prevents the native CCTV submit');
});
