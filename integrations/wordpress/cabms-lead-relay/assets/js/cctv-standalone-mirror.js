(function () {
  'use strict';

  var config = window.CABMSCCTVMirror;
  if (!config || !config.ajaxUrl || !config.formId) return;

  function getNonce() {
    var body = new URLSearchParams({ action: 'cabms_get_cctv_mirror_nonce', cctv_form_id: config.formId });
    return fetch(config.ajaxUrl, { method: 'POST', body: body, credentials: 'same-origin', cache: 'no-store' })
      .then(function (response) { return response.json(); })
      .then(function (result) { return result && result.success && result.data && result.data.nonce ? result.data.nonce : ''; })
      .catch(function () { return ''; });
  }

  var noncePromise = null;

  function nonceForSubmit() {
    if (!noncePromise) {
      noncePromise = getNonce().then(function (nonce) {
        if (!nonce) noncePromise = null;
        return nonce;
      });
    }
    return noncePromise;
  }
  // A signature stays in memory only. Same-payload retries keep their key;
  // changed details get a fresh key. A key is retired only after local WP
  // persistence is acknowledged, so an uncertain response cannot duplicate a lead.
  var idempotencyKeysBySnapshot = new Map();
  var mirroredFields = ['name', 'email', 'phone', 'suburb', 'property_type', 'message', 'website_address_hp'];

  function snapshotSignature(snapshot) {
    return JSON.stringify(mirroredFields.map(function (field) {
      return [field, snapshot.getAll(field).map(function (value) { return String(value); })];
    }));
  }

  function idempotencyKeyFor(snapshot) {
    var signature = snapshotSignature(snapshot);
    var key = idempotencyKeysBySnapshot.get(signature);
    if (!key) {
      key = 'wp_cctv_' + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now() + '_' + Math.random().toString(16).slice(2));
      idempotencyKeysBySnapshot.set(signature, key);
    }
    return { signature: signature, key: key };
  }

  function attach() {
    var form = document.getElementById(config.formId);
    if (!form || form.dataset.cabmsMirrorBound === '1') return;
    form.dataset.cabmsMirrorBound = '1';
    form.addEventListener('submit', function () {
      // Capture the exact fields before the existing mailer handler can reset the form.
      var snapshot = new FormData(form);
      var submission = idempotencyKeyFor(snapshot);

      // This mirror is fire-and-forget. It does not prevent, delay, or replace
      // the existing /mailer/send-mail.php submission or its visitor response.
      nonceForSubmit().then(function (nonce) {
        if (!nonce) return;
        var body = new FormData();
        body.set('action', 'cabms_submit_cctv_mirror');
        body.set('cctv_form_id', config.formId);
        body.set('cabms_mirror_nonce', nonce);
        body.set('cabms_idempotency_key', submission.key);
        body.set('page_url', window.location.href);
        mirroredFields.forEach(function (field) {
          snapshot.getAll(field).forEach(function (value) { body.append(field, value); });
        });
        fetch(config.ajaxUrl, { method: 'POST', body: body, credentials: 'same-origin', keepalive: true })
          .then(function (response) {
            return response.json().then(function (result) {
              var receipt = result && result.success && result.data;
              if (response.ok && receipt && receipt.local_saved === true && Number.isInteger(receipt.submission_id) && receipt.submission_id > 0
                && idempotencyKeysBySnapshot.get(submission.signature) === submission.key) {
                idempotencyKeysBySnapshot.delete(submission.signature);
              }
            });
          })
          .catch(function () { /* Preserve the key after an uncertain result; the native mailer is unaffected. */ });
      });
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
  else attach();
})();
