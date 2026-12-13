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

  var noncePromise = getNonce();

  function attach() {
    var form = document.getElementById(config.formId);
    if (!form || form.dataset.cabmsMirrorBound === '1') return;
    form.dataset.cabmsMirrorBound = '1';
    form.addEventListener('submit', function () {
      // Capture the exact fields before the existing mailer handler can reset the form.
      var snapshot = new FormData(form);
      var key = form.dataset.cabmsIdempotencyKey || ('wp_cctv_' + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now() + '_' + Math.random().toString(16).slice(2)));
      form.dataset.cabmsIdempotencyKey = key;

      // This mirror is fire-and-forget. It does not prevent, delay, or replace
      // the existing /mailer/send-mail.php submission or its visitor response.
      noncePromise.then(function (nonce) {
        if (!nonce) return;
        var body = new FormData();
        body.set('action', 'cabms_submit_cctv_mirror');
        body.set('cctv_form_id', config.formId);
        body.set('cabms_mirror_nonce', nonce);
        body.set('cabms_idempotency_key', key);
        body.set('page_url', window.location.href);
        ['name', 'email', 'phone', 'suburb', 'property_type', 'message', 'website_address_hp'].forEach(function (field) {
          snapshot.getAll(field).forEach(function (value) { body.append(field, value); });
        });
        fetch(config.ajaxUrl, { method: 'POST', body: body, credentials: 'same-origin', keepalive: true })
          .catch(function () { /* CABMS mirroring must not interrupt the original mailer. */ });
      });
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
  else attach();
})();
