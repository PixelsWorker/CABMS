/**
 * CABMS Google Forms Lead Relay (Google Apps Script)
 *
 * This script runs inside Google Apps Script attached to a Google Form.
 * On every form submission, it captures the response, normalizes the fields to the canonical
 * CABMS schema (snake_case), and securely dispatches the enquiry payload to the CABMS
 * Cloudflare Worker API using X-Enquiry-Intake-Token authentication.
 *
 * Setup Instructions:
 * 1. Open your Google Form.
 * 2. Click Extensions -> Apps Script.
 * 3. Replace any placeholder code with the contents of this file.
 * 4. Update CONFIG with the approved Workspace ID, API URL, and Intake Token.
 * 5. In Project Settings, provision the stable Script Property
 *    cabms_relay_digest_secret with at least 32 random characters. Keep it
 *    protected and unchanged until pending items and 90-day receipts expire.
 *    Do not use an endpoint token or place the secret in this source file.
 * 6. In Apps Script, click the "Triggers" (clock icon) on the left sidebar.
 * 7. Click "+ Add Trigger":
 *    - Function to run: onFormSubmit
 *    - Event source: From form
 *    - Event type: On form submit
 * 8. Save and authorize permissions.
 * 9. Do not run the test function without written owner approval for the exact
 *    destination/workspace. After approval only, set the disposable flag to
 *    true and pass the exact approved workspace and endpoint to testFormRelay;
 *    then turn the flag off.
 *
 * Alternative: To relay via WordPress plugin (keeps HMAC inbound auth), set
 * ENDPOINT_URL to your WordPress site's /wp-json/cabms/v1/google-form-webhook
 * and keep WEBHOOK_SECRET for HMAC signing.
 */

const CONFIG = {
  // Set only after approving the exact endpoint and workspace for this form.
  ENDPOINT_URL: '',

  // Target CABMS Workspace ID: 'solarcell' | 'cctv' | 'smart_home'
  WORKSPACE_ID: '',

  // X-Enquiry-Intake-Token for the workspace (server-side credential, never exposed to frontend)
  // Obtain from CABMS Connect plugin settings in WordPress admin
  INTAKE_TOKEN: '',

  // Legacy HMAC-SHA256 secret for WordPress inbound webhook (if relaying via WP)
  // Only used if ENDPOINT_URL points to a WordPress /wp-json/cabms/v1/google-form-webhook
  WEBHOOK_SECRET: '',

  // Fallback notification email on delivery failure
  ALERT_EMAIL: '',

  // A real enquiry is created by this explicit diagnostic; default stays off.
  ALLOW_DISPOSABLE_TEST_ENQUIRY: false,

  // Source identifier label
  SOURCE_LABEL: 'Google Forms Relay',

  // Optional published-form URL fallback. `source_website` means the URL of the submitting form;
  // WordPress embeds may additionally supply their host page as source_page_url.
  SOURCE_WEBSITE: ''
};

const RELAY_STATE = {
  PENDING_PREFIX: 'cabms_pending_',
  TOMBSTONE_PREFIX: 'cabms_receipt_',
  // Admin must provision a stable >=32-character secret here before deployment and keep it unchanged until pending items and 90-day receipts expire.
  // Never generate it or fall back to an endpoint auth token or submission identity.
  DIGEST_SECRET_PROPERTY: 'cabms_relay_digest_secret',
  MAX_VALUE_BYTES: 8 * 1024,
  MAX_PENDING_COUNT: 100,
  MAX_PENDING_BYTES: 240 * 1024,
  MAX_TOMBSTONE_COUNT: 500,
  MAX_TOMBSTONE_BYTES: 100 * 1024,
  TOMBSTONE_RESERVATION_BYTES: 200,
  MAX_TOTAL_BYTES: 350 * 1024,
  TOMBSTONE_TTL_MS: 90 * 24 * 60 * 60 * 1000,
  REVIEW_AFTER_MS: 7 * 24 * 60 * 60 * 1000,
  ESCALATE_AFTER_MS: 30 * 24 * 60 * 60 * 1000,
  DISPATCH_STALE_MS: 7 * 60 * 1000
};

/**
 * Main Form Submit Trigger Handler
 * @param {Object} e - Form submit event object
 */
function onFormSubmit(e) {
  let idempotencyKey = 'unknown';
  let pendingPropertyKey = '';
  let attemptToken = '';
  let requestDispatchStarted = false;
  let spreadsheetRowEvent = false;
  try {
    let formResponse;
    let responseId = '';
    let formId = '';
    let timestampIso = new Date().toISOString();
    let formTitle = 'Google Form';
    let storedRetryPayload = null;

    if (e && e.cabmsStoredRelayRetry === true) {
      idempotencyKey = String(e.idempotencyKey || '').trim();
      if (!/^gform_[a-z0-9_]+_[A-Za-z0-9_-]{43}$/i.test(idempotencyKey)) throw new Error('Stored retry identity is malformed; no request was sent.');
      pendingPropertyKey = relayPendingKey(idempotencyKey);
      const savedRetry = readStoredRelayRetry(idempotencyKey, pendingPropertyKey);
      if (savedRetry.action === 'already_received' || savedRetry.action === 'busy') return;
      storedRetryPayload = savedRetry.payload;
      timestampIso = savedRetry.response_timestamp;
    } else if (e && e.response) {
      // Direct Form Trigger (FormApp)
      formResponse = e.response;
      responseId = String(formResponse.getId() || '').trim();
      timestampIso = formResponse.getTimestamp().toISOString();
      const form = FormApp.getActiveForm();
      if (form) {
        formTitle = form.getTitle();
        formId = String(form.getId() || '').trim();
      }
      if (!formId || !responseId) throw new Error('Direct Form event has no stable Form ID or FormResponse ID; request was not sent. Reconcile from the original Google Form response.');
    } else if (e && e.namedValues) {
      spreadsheetRowEvent = true;
      throw new Error('Spreadsheet-row events do not provide an approved immutable response ID; request was not sent. Reconcile from the original Google Form response or sheet.');
    } else {
      throw new Error('Invalid trigger event: Neither e.response nor e.namedValues was provided.');
    }

    // 1. Normalize form items into canonical fields
    const normalizedData = storedRetryPayload === null ? extractAndNormalizeFields(e) : null;

    // 2. Generate deterministic Idempotency-Key
    // Format: gform_{workspace}_{sha256(formId + responseId)}
    if (storedRetryPayload === null) idempotencyKey = 'gform_' + CONFIG.WORKSPACE_ID + '_' + relayIdentityHash(formId + ':' + responseId);
    const responseTimeMs = Date.parse(timestampIso);
    if (!Number.isFinite(responseTimeMs)) throw new Error('Form response timestamp is invalid; no request was sent. Reconcile from the original Google Form response.');

    // 3. Assemble canonical CABMS payload (snake_case) matching Worker contract
    let payload = storedRetryPayload || {
      workspace_id: CONFIG.WORKSPACE_ID,
      customer_name: normalizedData.customer_name || '',
      email: normalizedData.email || '',
      phone: normalizedData.phone || '',
      service_requested: normalizedData.service_requested || '',
    };

    // Optional fields
    if (storedRetryPayload === null && normalizedData.address) {
      payload.site_address = normalizedData.address;
    }
    if (storedRetryPayload === null && normalizedData.notes) {
      payload.notes = normalizedData.notes;
    }
    if (storedRetryPayload === null) {
      const activeForm = FormApp.getActiveForm();
      const sourceWebsite = activeForm && typeof activeForm.getPublishedUrl === 'function'
        ? activeForm.getPublishedUrl()
        : CONFIG.SOURCE_WEBSITE;
      if (sourceWebsite) payload.source_website = String(sourceWebsite).trim().slice(0, 200);
    }

    // Reject locally invalid direct Worker submissions before reserving a
    // pending slot. No outbound request has started, so these are not uncertain
    // deliveries and can be corrected at the source without poisoning identity.
    const isWpWebhook = CONFIG.ENDPOINT_URL.includes('/wp-json/cabms/v1/google-form-webhook');
    if (!isWpWebhook) {
      const validationError = workerIntakeValidationError(payload);
      if (validationError) {
        const errorMsg = 'Worker intake validation failed locally; no request was sent. ' + validationError + ' Idempotency-Key: ' + idempotencyKey;
        Logger.log(errorMsg);
        notifyFailure(errorMsg, null, idempotencyKey);
        return;
      }
    }

    if (!pendingPropertyKey) pendingPropertyKey = relayPendingKey(idempotencyKey);
    const state = beginRelayAttempt(idempotencyKey, pendingPropertyKey, payload, timestampIso, relayIdentityHash(CONFIG.ENDPOINT_URL));
    if (state.action === 'already_received') {
      Logger.log('CABMS already has a durable receipt for this submission. Idempotency-Key: ' + idempotencyKey);
      return;
    }
    if (state.action === 'busy') {
      Logger.log('CABMS relay already has an active attempt for this submission. Idempotency-Key: ' + idempotencyKey);
      return;
    }
    if (state.action === 'conflict') {
      pendingPropertyKey = '';
      throw new Error('Stored response identity conflicts with this payload; no request was sent. Reconcile manually from the original Form response.');
    }
    attemptToken = state.attemptToken;
    if (state.reviewAlert) {
      const agingMessage = state.reviewAlert === 'escalated'
        ? 'An uncertain CABMS relay is at least 30 days old and needs owner escalation.'
        : 'An uncertain CABMS relay is at least 7 days old and needs review.';
      Logger.log(agingMessage + ' Idempotency-Key: ' + idempotencyKey);
      const sent = notifyFailure(agingMessage, null, idempotencyKey);
      completeRelayNotice(pendingPropertyKey, attemptToken, state.reviewAlert, sent);
    }
    payload = state.payload;
    const payloadJson = JSON.stringify(payload);

    // 4. Determine authentication mode based on endpoint
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
      'X-CABMS-Source': 'Google-Apps-Script'
    };

    if (isWpWebhook) {
      // Legacy HMAC auth for WordPress inbound webhook
      const timestampUnix = Math.floor(new Date().getTime() / 1000).toString();
      const signature = computeHmacSha256(timestampUnix + '.' + payloadJson, CONFIG.WEBHOOK_SECRET);
      headers['X-CABMS-Timestamp'] = timestampUnix;
      headers['X-CABMS-Signature'] = signature;
    } else {
      // New X-Enquiry-Intake-Token auth for direct Worker API
      headers['X-Enquiry-Intake-Token'] = CONFIG.INTAKE_TOKEN;
    }

    const options = {
      method: 'post',
      contentType: 'application/json',
      headers: headers,
      payload: payloadJson,
      muteHttpExceptions: true,
      // The configured endpoint must be the final approved HTTPS destination.
      followRedirects: false
    };

    requestDispatchStarted = true;
    const response = UrlFetchApp.fetch(CONFIG.ENDPOINT_URL, options);
    const statusCode = response.getResponseCode();
    const responseBody = response.getContentText();

    Logger.log('CABMS Relay Response Code: ' + statusCode);
    let responseData = null;
    try {
      responseData = JSON.parse(responseBody);
    } catch (parseError) {
      responseData = null;
    }

    if (isWpWebhook) {
      if (statusCode >= 200 && statusCode < 300 && responseData && responseData.success === true
          && (responseData.local_saved === true || responseData.submission_id)) {
        if (responseData.delivery_status === 'delivered' && responseData.cabms_enquiry_id) {
          Logger.log('CABMS delivery was already confirmed. Enquiry ID: ' + responseData.cabms_enquiry_id);
        } else if (responseData.relay_queued === true) {
          Logger.log('Google Form response is saved locally and a WordPress Cron dispatch is scheduled. CABMS receipt is pending. Local row: ' + responseData.submission_id + '. Idempotency-Key: ' + idempotencyKey);
        } else if (responseData.relay_blocked === true || responseData.manual_review === true) {
          Logger.log('Google Form response is saved locally but was not sent to CABMS. Review the WordPress queue row: ' + responseData.submission_id + '. Idempotency-Key: ' + idempotencyKey);
        } else {
          Logger.log('WordPress accepted or found this local submission, but CABMS delivery is not confirmed. Review local row: ' + responseData.submission_id + '. Idempotency-Key: ' + idempotencyKey);
        }
      } else {
        const errorMsg = 'WordPress did not confirm durable local acceptance (HTTP ' + statusCode + '). The Google Form response remains available for recovery. Idempotency-Key: ' + idempotencyKey;
        Logger.log(errorMsg);
        markRelayUncertain(pendingPropertyKey, attemptToken, 'uncertain');
        notifyFailure(errorMsg, null, idempotencyKey);
        return;
      }
      if (!settleRelayReceipt(idempotencyKey, pendingPropertyKey, payload, String(responseData.submission_id || responseData.cabms_enquiry_id || 'wordpress-local-saved'), 'accepted_by_wordpress', attemptToken)) Logger.log('Stale relay attempt could not update receipt state; active attempt retains ownership.');
    } else if ((statusCode === 201 || statusCode === 200) && responseData && responseData.enquiry
        && typeof responseData.enquiry.id === 'string' && responseData.enquiry.id.trim() !== '') {
      Logger.log((statusCode === 200 ? 'CABMS confirmed an existing enquiry. ' : 'CABMS created an enquiry. ')
        + 'Enquiry ID: ' + responseData.enquiry.id + '. Idempotency-Key: ' + idempotencyKey);
      if (!settleRelayReceipt(idempotencyKey, pendingPropertyKey, payload, responseData.enquiry.id, 'confirmed_by_worker', attemptToken)) Logger.log('Stale relay attempt could not update receipt state; active attempt retains ownership.');
    } else {
      const problemCode = responseData && typeof responseData.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(responseData.code) ? responseData.code : '';
      const errorMsg = problemCode === 'INTAKE_UNCONFIRMED'
        ? 'CABMS returned INTAKE_UNCONFIRMED. Reconcile or retry using the same original idempotency key: ' + idempotencyKey
        : 'CABMS delivery is unconfirmed (HTTP ' + statusCode + '). ' + problemCode + ' Idempotency-Key: ' + idempotencyKey;
      Logger.log(errorMsg);
      markRelayUncertain(pendingPropertyKey, attemptToken, 'uncertain');
      notifyFailure(errorMsg, null, idempotencyKey);
    }
  } catch (err) {
    const reason = spreadsheetRowEvent
      ? 'Spreadsheet row trigger is unsupported; no request was sent and no ScriptProperties reconciliation record was saved. Use the Google Form From form trigger and original Google Form response; the row remains in the source sheet.'
      : requestDispatchStarted
        ? 'Request dispatch was attempted but completion is unconfirmed; CABMS may have persisted it. Retry only with the original idempotency key and stored payload.'
        : 'Relay stopped before request dispatch; no request was sent. Reconcile or retry from the original Google Form response using its original idempotency key.';
    Logger.log(reason + ' Idempotency-Key: ' + idempotencyKey);
    if (pendingPropertyKey && attemptToken) {
      try { markRelayUncertain(pendingPropertyKey, attemptToken, requestDispatchStarted ? 'uncertain' : 'pending'); } catch (stateError) { Logger.log('Relay state update failed; reconcile from the original Google Form response.'); }
    }
    notifyFailure(reason, null, idempotencyKey);
  }
}

function relayIdentityHash(value) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8)).replace(/=+$/, '');
}

function relayPendingKey(idempotencyKey) { return RELAY_STATE.PENDING_PREFIX + relayIdentityHash(idempotencyKey); }
function relayTombstoneKey(idempotencyKey) { return RELAY_STATE.TOMBSTONE_PREFIX + relayIdentityHash(idempotencyKey); }
function relayUtf8Bytes(value) { return Utilities.newBlob(String(value), 'text/plain').getBytes().length; }
function relayDigestBytes(message) {
  const digestKey = PropertiesService.getScriptProperties().getProperty(RELAY_STATE.DIGEST_SECRET_PROPERTY);
  if (typeof digestKey !== 'string' || digestKey.length < 32) throw new Error('A protected stable relay digest secret is required in ScriptProperties; no request was sent.');
  return Utilities.computeHmacSha256Signature(message, digestKey);
}
function relayPayloadDigest(idempotencyKey, payload) {
  return Utilities.base64EncodeWebSafe(relayDigestBytes('cabms-google-forms-relay-v2\n' + idempotencyKey + '\n' + JSON.stringify(payload))).replace(/=+$/, '');
}
function relayLegacyPayloadDigest(payload) {
  return relayDigestBytes(JSON.stringify(payload)).map(byte => ('0' + (byte & 255).toString(16)).slice(-2)).join('');
}
function relayReceiptExpiry(receipt) {
  return Number(receipt && receipt.v === 2 ? receipt.x : receipt && receipt.expires_at_ms);
}
function relayReceiptMatches(receipt, idempotencyKey, digest, allowLegacy) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.v === 2) return receipt.d === digest;
  return allowLegacy === true && receipt.submission_id === idempotencyKey && receipt.payload_digest === digest;
}
function relayMakeReceipt(digest, receiptId, status, expiresAt) {
  const statusCode = status === 'confirmed_by_worker' ? 'w' : status === 'accepted_by_wordpress' ? 'p' : status === 'abandoned' ? 'a' : 'm';
  return { v: 2, d: digest, r: String(receiptId || '').slice(0, 40), s: statusCode, x: expiresAt };
}

function withRelayLock(callback) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return callback(); } finally { lock.releaseLock(); }
}

function relayStoreSnapshot(properties) {
  const all = properties.getProperties();
  const snapshot = { allBytes: 0, pendingCount: 0, pendingBytes: 0, pendingReservedBytes: 0, tombstoneCount: 0, tombstoneBytes: 0, oversizedValues: 0 };
  Object.keys(all).forEach(key => {
    const valueBytes = relayUtf8Bytes(all[key]);
    const pairBytes = relayUtf8Bytes(key) + valueBytes;
    if (valueBytes > RELAY_STATE.MAX_VALUE_BYTES) snapshot.oversizedValues++;
    snapshot.allBytes += pairBytes;
    if (key.indexOf(RELAY_STATE.PENDING_PREFIX) === 0) {
      snapshot.pendingCount++;
      snapshot.pendingBytes += pairBytes;
      try { snapshot.pendingReservedBytes += relayUtf8Bytes(key) + relayReservedPendingBytes(JSON.parse(all[key])); }
      catch (error) { snapshot.pendingReservedBytes += RELAY_STATE.MAX_VALUE_BYTES + 1; }
    }
    if (key.indexOf(RELAY_STATE.TOMBSTONE_PREFIX) === 0) { snapshot.tombstoneCount++; snapshot.tombstoneBytes += pairBytes; }
  });
  return snapshot;
}

function purgeExpiredRelayTombstones(properties, nowMs) {
  const all = properties.getProperties();
  Object.keys(all).forEach(key => {
    if (key.indexOf(RELAY_STATE.TOMBSTONE_PREFIX) !== 0) return;
    try {
      const tombstone = JSON.parse(all[key]);
      const expiry = relayReceiptExpiry(tombstone);
      const identityHash = key.substring(RELAY_STATE.TOMBSTONE_PREFIX.length);
      const matchingPendingKey = RELAY_STATE.PENDING_PREFIX + identityHash;
      // If PII cleanup repeatedly failed, retain its receipt past expiry until
      // the pending record can be removed. Otherwise a later maintenance pass
      // could expose the still-present payload to an unsafe replay path.
      if (Number.isFinite(expiry) && expiry <= nowMs && properties.getProperty(matchingPendingKey) === null) properties.deleteProperty(key);
    } catch (error) {
      // Malformed state is retained for manual reconciliation, never dispatched over.
    }
  });
}

function reconcileSettledRelayPending(properties, nowMs) {
  const all = properties.getProperties();
  let removed = 0;
  Object.keys(all).forEach(pendingKey => {
    if (pendingKey.indexOf(RELAY_STATE.PENDING_PREFIX) !== 0) return;
    try {
      const pending = JSON.parse(all[pendingKey]);
      const identity = String(pending.submission_id || '');
      if (!identity || pendingKey !== relayPendingKey(identity) || !pending.payload) return;
      const actualDigest = pending.digest_version === 2
        ? relayPayloadDigest(identity, pending.payload)
        : relayLegacyPayloadDigest(pending.payload);
      if (!pending.payload_digest || actualDigest !== pending.payload_digest) return;
      const receipt = JSON.parse(properties.getProperty(relayTombstoneKey(identity)) || 'null');
      if (!receipt || !relayReceiptMatches(receipt, identity, pending.payload_digest, true)) return;
      // Matching receipt protects against redelivery even if expiry has passed.
      // A failed property delete leaves the PII untouched for another pass.
      properties.deleteProperty(pendingKey);
      removed++;
    } catch (error) {
      // Malformed/unmatched data remains for manual reconciliation.
    }
  });
  return removed;
}

function relayPendingHasReceipt(properties, pendingKey, record) {
  try {
    if (!record || !record.submission_id || !record.payload) return false;
    const digest = record.digest_version === 2
      ? relayPayloadDigest(record.submission_id, record.payload)
      : relayLegacyPayloadDigest(record.payload);
    if (digest !== record.payload_digest) return false;
    const receipt = JSON.parse(properties.getProperty(relayTombstoneKey(record.submission_id)) || 'null');
    return relayReceiptMatches(receipt, record.submission_id, record.payload_digest, true);
  } catch (error) { return false; }
}

function relayReservedPendingBytes(record) {
  const finalShape = Object.assign({}, record, {
    attempt_token: 'x'.repeat(128),
    review_flagged_at_ms: 9999999999999,
    escalated_at_ms: 9999999999999,
    review_notice_sent_at_ms: 9999999999999,
    escalation_notice_sent_at_ms: 9999999999999,
    review_notice_claimed_at_ms: 9999999999999,
    escalation_notice_claimed_at_ms: 9999999999999,
    review_notice_claim_token: 'x'.repeat(128),
    escalation_notice_claim_token: 'x'.repeat(128)
  });
  return relayUtf8Bytes(JSON.stringify(finalShape));
}

function relayNoticeField(kind, suffix) {
  return (kind === 'escalated' ? 'escalation' : 'review') + '_notice_' + suffix;
}

function claimRelayNotice(record, kind, token, nowMs) {
  const sentField = relayNoticeField(kind, 'sent_at_ms');
  const claimedField = relayNoticeField(kind, 'claimed_at_ms');
  const tokenField = relayNoticeField(kind, 'claim_token');
  if (record[sentField]) return false;
  if (record[tokenField] && nowMs - Number(record[claimedField] || nowMs) < RELAY_STATE.DISPATCH_STALE_MS) return false;
  record[claimedField] = nowMs;
  record[tokenField] = token;
  return true;
}

function completeRelayNotice(pendingKey, token, kind, delivered) {
  try {
    return withRelayLock(() => {
      const properties = PropertiesService.getScriptProperties();
      const raw = properties.getProperty(pendingKey);
      if (raw === null) return false;
      const record = JSON.parse(raw);
      const tokenField = relayNoticeField(kind, 'claim_token');
      if (record[tokenField] !== token) return false;
      if (delivered) {
        const sentAt = Date.now();
        record[relayNoticeField(kind, 'sent_at_ms')] = sentAt;
        // Escalation contains the prior review notice and supersedes it.
        if (kind === 'escalated') record.review_notice_sent_at_ms = sentAt;
      }
      delete record[relayNoticeField(kind, 'claim_token')];
      delete record[relayNoticeField(kind, 'claimed_at_ms')];
      if (relayReservedPendingBytes(record) > RELAY_STATE.MAX_VALUE_BYTES) return false;
      properties.setProperty(pendingKey, JSON.stringify(record));
      return delivered;
    });
  } catch (error) { return false; }
}

function relayNoticeIsCurrent(notice) {
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const raw = properties.getProperty(notice.pending_key);
    if (raw === null) return false;
    const record = JSON.parse(raw);
    if (record[relayNoticeField(notice.kind, 'claim_token')] !== notice.notice_token
        || record[relayNoticeField(notice.kind, 'sent_at_ms')]
        || relayPendingHasReceipt(properties, notice.pending_key, record)) return false;
    const threshold = notice.kind === 'escalated' ? RELAY_STATE.ESCALATE_AFTER_MS : RELAY_STATE.REVIEW_AFTER_MS;
    return Date.now() - Number(record.created_at_ms || Date.now()) >= threshold;
  });
}

function ensureRelayAdmission(properties, key, value) {
  const record = JSON.parse(value);
  const reservedValueBytes = relayReservedPendingBytes(record);
  if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES || reservedValueBytes > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Submission exceeds the Apps Script relay record size limit, including claim and aging metadata; no request was sent.');
  const snapshot = relayStoreSnapshot(properties);
  if (snapshot.oversizedValues > 0) throw new Error('ScriptProperties contains a value above the relay safety limit; no new request was sent.');
  const isReplacement = properties.getProperty(key) !== null;
  const pendingCount = snapshot.pendingCount - (isReplacement ? 1 : 0);
  let replacedReservedBytes = 0;
  if (isReplacement) {
    const previousValue = properties.getProperty(key);
    replacedReservedBytes = relayUtf8Bytes(key) + relayReservedPendingBytes(JSON.parse(previousValue));
  }
  const projectedPendingReservedBytes = snapshot.pendingReservedBytes - replacedReservedBytes + relayUtf8Bytes(key) + reservedValueBytes;
  if (pendingCount >= RELAY_STATE.MAX_PENDING_COUNT || projectedPendingReservedBytes > RELAY_STATE.MAX_PENDING_BYTES) throw new Error('Pending relay capacity is full; no request was sent. The original Form response remains available for reconciliation.');
  if (!isReplacement && snapshot.tombstoneCount + snapshot.pendingCount >= RELAY_STATE.MAX_TOMBSTONE_COUNT) throw new Error('Relay receipt capacity is reserved for existing submissions; no request was sent.');
  // The replacement continues to reserve one final receipt just like a new
  // record; only the existing outcome reservation is being reused.
  const projectedPendingCount = pendingCount + 1;
  if (snapshot.tombstoneBytes + projectedPendingCount * RELAY_STATE.TOMBSTONE_RESERVATION_BYTES > RELAY_STATE.MAX_TOMBSTONE_BYTES) throw new Error('Relay receipt storage is full; no request was sent. The original Form response remains available for reconciliation.');
  const fixedBytes = snapshot.allBytes - snapshot.pendingBytes;
  if (fixedBytes + projectedPendingReservedBytes + projectedPendingCount * RELAY_STATE.TOMBSTONE_RESERVATION_BYTES > RELAY_STATE.MAX_TOTAL_BYTES) throw new Error('Combined relay storage capacity is full; no request was sent. The original Form response remains available for reconciliation.');
}

function beginRelayAttempt(idempotencyKey, pendingKey, submittedPayload, responseTimestamp) {
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const responseTimeMs = Date.parse(responseTimestamp);
    const admissionNow = Date.now();
    if (!Number.isFinite(responseTimeMs) || admissionNow - responseTimeMs >= RELAY_STATE.TOMBSTONE_TTL_MS) throw new Error('This Form response is outside the 90-day replay window; no request was sent. Reconcile manually from the original Google Form response.');
    reconcileSettledRelayPending(properties, Date.now());
    purgeExpiredRelayTombstones(properties, Date.now());
    // Recheck the age after lock acquisition and maintenance work, immediately
    // before the admission/claim write can occur.
    const now = Date.now();
    const tombstoneKey = relayTombstoneKey(idempotencyKey);
    const tombstoneJson = properties.getProperty(tombstoneKey);
    const currentDigest = relayPayloadDigest(idempotencyKey, submittedPayload);
    if (tombstoneJson !== null) {
      const tombstone = JSON.parse(tombstoneJson);
      const receiptDigest = tombstone.v === 2 ? currentDigest : relayLegacyPayloadDigest(submittedPayload);
      if (!relayReceiptMatches(tombstone, idempotencyKey, receiptDigest, true)) return { action: 'conflict' };
      const stalePending = properties.getProperty(pendingKey);
      if (stalePending !== null) { try { properties.deleteProperty(pendingKey); } catch (error) { /* receipt still suppresses dispatch */ } }
      return { action: 'already_received' };
    }
    if (now - responseTimeMs >= RELAY_STATE.TOMBSTONE_TTL_MS) throw new Error('This Form response is outside the 90-day replay window; no request was sent. Reconcile manually from the original Google Form response.');

    const existingJson = properties.getProperty(pendingKey);
    let record;
    const attemptToken = Utilities.getUuid();
    if (existingJson !== null) {
      record = JSON.parse(existingJson);
      if (record.submission_id !== idempotencyKey || record.digest_version !== 2
          || relayPayloadDigest(idempotencyKey, record.payload) !== currentDigest
          || record.destination_digest !== relayIdentityHash(CONFIG.ENDPOINT_URL)
          || record.payload.workspace_id !== CONFIG.WORKSPACE_ID) return { action: 'conflict' };
      if (record.status === 'dispatching' && now - Number(record.attempt_started_at_ms || now) < RELAY_STATE.DISPATCH_STALE_MS) return { action: 'busy' };
      record.status = 'dispatching';
      record.updated_at_ms = now;
      record.attempt_started_at_ms = now;
    } else {
      record = { submission_id: idempotencyKey, digest_version: 2, payload_digest: currentDigest, destination_digest: relayIdentityHash(CONFIG.ENDPOINT_URL), payload: submittedPayload, status: 'dispatching', created_at_ms: now, updated_at_ms: now, response_timestamp: responseTimestamp, attempt_started_at_ms: now, review_flagged_at_ms: null, escalated_at_ms: null };
    }
    record.attempt_token = attemptToken;
    const age = now - Number(record.created_at_ms || now);
    let reviewAlert = '';
    if (age >= RELAY_STATE.ESCALATE_AFTER_MS) {
      if (!record.escalated_at_ms) record.escalated_at_ms = now;
      if (claimRelayNotice(record, 'escalated', attemptToken, now)) reviewAlert = 'escalated';
    } else if (age >= RELAY_STATE.REVIEW_AFTER_MS) {
      if (!record.review_flagged_at_ms) record.review_flagged_at_ms = now;
      if (claimRelayNotice(record, 'review', attemptToken, now)) reviewAlert = 'review';
    }
    const json = JSON.stringify(record);
    if (relayReservedPendingBytes(record) > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Submission exceeds the Apps Script relay record size limit, including claim and aging metadata; no request was sent.');
    if (existingJson === null) ensureRelayAdmission(properties, pendingKey, json);
    properties.setProperty(pendingKey, json);
    return { action: 'dispatch', payload: record.payload, reviewAlert: reviewAlert, attemptToken: attemptToken };
  });
}

function readStoredRelayRetry(idempotencyKey, pendingKey) {
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const receipt = JSON.parse(properties.getProperty(relayTombstoneKey(idempotencyKey)) || 'null');
    if (receipt && relayReceiptExpiry(receipt) > Date.now()) return { action: 'already_received' };
    const raw = properties.getProperty(pendingKey);
    if (raw === null) throw new Error('No stored retry payload exists for that key; no request was sent.');
    const record = JSON.parse(raw);
    const payload = record.payload;
    if (!payload || record.submission_id !== idempotencyKey || record.digest_version !== 2
        || relayPayloadDigest(idempotencyKey, payload) !== record.payload_digest
        || record.destination_digest !== relayIdentityHash(CONFIG.ENDPOINT_URL)
        || payload.workspace_id !== CONFIG.WORKSPACE_ID) throw new Error('Stored retry identity, payload, workspace, or approved destination does not match; no request was sent.');
    const responseTimeMs = Date.parse(record.response_timestamp);
    if (!Number.isFinite(responseTimeMs) || Date.now() - responseTimeMs >= RELAY_STATE.TOMBSTONE_TTL_MS) throw new Error('Stored Form response is outside the 90-day retry window; reconcile manually.');
    if (record.status === 'dispatching' && Date.now() - Number(record.attempt_started_at_ms || Date.now()) < RELAY_STATE.DISPATCH_STALE_MS) return { action: 'busy' };
    return { action: 'retry', payload: payload, response_timestamp: record.response_timestamp };
  });
}

/** Explicit owner recovery path. Sends the immutable stored payload and event key. */
function retryStoredRelayAttempt(idempotencyKey, confirmation) {
  if (confirmation !== 'I_RETRY_STORED_PAYLOAD') throw new Error('Stored-payload retry requires the exact owner-approved confirmation.');
  return onFormSubmit({ cabmsStoredRelayRetry: true, idempotencyKey: String(idempotencyKey || '') });
}

function markRelayUncertain(pendingKey, attemptToken, targetStatus) {
  if (!pendingKey || !attemptToken) return false;
  try {
    return withRelayLock(() => {
      const properties = PropertiesService.getScriptProperties();
      const value = properties.getProperty(pendingKey);
      if (value === null) return false;
      const record = JSON.parse(value);
      if (record.status === 'dispatching' && record.attempt_token === attemptToken) {
        record.status = targetStatus === 'pending' ? 'pending' : 'uncertain';
        record.updated_at_ms = Date.now();
        if (relayReservedPendingBytes(record) > RELAY_STATE.MAX_VALUE_BYTES) return false;
        properties.setProperty(pendingKey, JSON.stringify(record));
        return true;
      }
      return false;
    });
  } catch (error) {
    Logger.log('Relay state update failed; reconcile from the original Form response.');
    return false;
  }
}

function settleRelayReceipt(idempotencyKey, pendingKey, payload, receiptId, status, attemptToken) {
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const pendingValue = properties.getProperty(pendingKey);
    if (pendingValue === null) return false;
    const pendingRecord = JSON.parse(pendingValue);
    if (pendingRecord.status !== 'dispatching' || pendingRecord.attempt_token !== attemptToken) return false;
    const existingReceiptKey = relayTombstoneKey(idempotencyKey);
    const existingReceipt = properties.getProperty(existingReceiptKey);
    const payloadDigest = relayPayloadDigest(idempotencyKey, payload);
    const receivedAt = Date.now();
    const tombstone = relayMakeReceipt(payloadDigest, receiptId, status, receivedAt + RELAY_STATE.TOMBSTONE_TTL_MS);
    const value = JSON.stringify(tombstone);
    if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Relay receipt record exceeds the Apps Script property limit; pending submission retained for reconciliation.');
    if (existingReceipt !== null) {
      const previous = JSON.parse(existingReceipt);
      const previousDigest = previous.v === 2 ? payloadDigest : relayLegacyPayloadDigest(payload);
      if (!relayReceiptMatches(previous, idempotencyKey, previousDigest, true)) throw new Error('Conflicting receipt state; pending submission retained for reconciliation.');
    } else {
      const snapshot = relayStoreSnapshot(properties);
      const tombstoneBytes = relayUtf8Bytes(existingReceiptKey) + relayUtf8Bytes(value);
      if (tombstoneBytes > RELAY_STATE.TOMBSTONE_RESERVATION_BYTES) throw new Error('Relay receipt exceeds its reserved capacity; pending submission retained for reconciliation.');
      if (snapshot.tombstoneCount >= RELAY_STATE.MAX_TOMBSTONE_COUNT || snapshot.tombstoneBytes + tombstoneBytes > RELAY_STATE.MAX_TOMBSTONE_BYTES
          || snapshot.allBytes - (pendingValue === null ? 0 : relayUtf8Bytes(pendingKey) + relayUtf8Bytes(pendingValue)) + tombstoneBytes > RELAY_STATE.MAX_TOTAL_BYTES) {
        throw new Error('Reserved receipt capacity unavailable; pending submission retained for reconciliation.');
      }
    }
    properties.setProperty(existingReceiptKey, value);
    properties.deleteProperty(pendingKey);
    return true;
  });
}

function manuallyReconcileRelayReceipt(formId, responseId, receiptId, confirmation) {
  if (confirmation !== 'I_CONFIRM_VERIFIED_RECEIPT') throw new Error('Manual reconciliation requires the exact verified-receipt confirmation.');
  const idempotencyKey = 'gform_' + CONFIG.WORKSPACE_ID + '_' + relayIdentityHash(String(formId) + ':' + String(responseId));
  const pendingKey = relayPendingKey(idempotencyKey);
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const raw = properties.getProperty(pendingKey);
    if (raw === null) throw new Error('No unresolved relay record exists for this Form response.');
    const record = JSON.parse(raw);
    const legacyPending = record.digest_version !== 2;
    const expectedDigest = record.payload && (legacyPending ? relayLegacyPayloadDigest(record.payload) : relayPayloadDigest(idempotencyKey, record.payload));
    if (record.submission_id !== idempotencyKey || !record.payload_digest || !record.payload
        || expectedDigest !== record.payload_digest) throw new Error('Relay record cannot be reconciled automatically; inspect the original Form response and receiver manually.');
    const receiptKey = relayTombstoneKey(idempotencyKey);
    const receivedAt = Date.now();
    if (!String(receiptId || '').trim()) throw new Error('A verified minimal receipt ID is required.');
    const tombstone = relayMakeReceipt(relayPayloadDigest(idempotencyKey, record.payload), receiptId, 'manually_reconciled', receivedAt + RELAY_STATE.TOMBSTONE_TTL_MS);
    const value = JSON.stringify(tombstone);
    const snapshot = relayStoreSnapshot(properties);
    const pairBytes = relayUtf8Bytes(receiptKey) + relayUtf8Bytes(value);
    const pendingBytes = relayUtf8Bytes(pendingKey) + relayUtf8Bytes(raw);
    if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES || snapshot.tombstoneCount >= RELAY_STATE.MAX_TOMBSTONE_COUNT
        || pairBytes > RELAY_STATE.TOMBSTONE_RESERVATION_BYTES
        || snapshot.tombstoneBytes + pairBytes > RELAY_STATE.MAX_TOMBSTONE_BYTES
        || snapshot.allBytes - pendingBytes + pairBytes > RELAY_STATE.MAX_TOTAL_BYTES) {
      throw new Error('Reserved receipt capacity unavailable; unresolved payload remains preserved.');
    }
    properties.setProperty(receiptKey, value);
    properties.deleteProperty(pendingKey);
    return true;
  });
}

/** Explicitly close an unresolved event only after its 90-day replay window. */
function manuallyCloseAbandonedRelayAttempt(formId, responseId, confirmation) {
  if (confirmation !== 'I_CONFIRM_ABANDON_NO_RECEIPT') throw new Error('Closing an abandoned relay record requires the exact no-receipt confirmation.');
  const idempotencyKey = 'gform_' + CONFIG.WORKSPACE_ID + '_' + relayIdentityHash(String(formId) + ':' + String(responseId));
  const pendingKey = relayPendingKey(idempotencyKey);
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const raw = properties.getProperty(pendingKey);
    if (raw === null) throw new Error('No unresolved relay record exists for this Form response.');
    const record = JSON.parse(raw);
    const now = Date.now();
    const responseMs = Date.parse(record.response_timestamp);
    const digest = record.digest_version === 2
      ? relayPayloadDigest(idempotencyKey, record.payload)
      : relayLegacyPayloadDigest(record.payload);
    if (record.status === 'dispatching' || record.submission_id !== idempotencyKey
        || !record.payload || digest !== record.payload_digest
        || !Number.isFinite(responseMs) || now - responseMs < RELAY_STATE.TOMBSTONE_TTL_MS) {
      throw new Error('Only a verified unresolved record older than 90 days can be explicitly closed; no delivery receipt will be claimed.');
    }
    const receiptKey = relayTombstoneKey(idempotencyKey);
    if (properties.getProperty(receiptKey) !== null) throw new Error('A receipt or prior closure already exists for this event.');
    const value = JSON.stringify(relayMakeReceipt(relayPayloadDigest(idempotencyKey, record.payload), '', 'abandoned', now + RELAY_STATE.TOMBSTONE_TTL_MS));
    const pairBytes = relayUtf8Bytes(receiptKey) + relayUtf8Bytes(value);
    const pendingBytes = relayUtf8Bytes(pendingKey) + relayUtf8Bytes(raw);
    const snapshot = relayStoreSnapshot(properties);
    if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES || pairBytes > RELAY_STATE.TOMBSTONE_RESERVATION_BYTES
        || snapshot.tombstoneCount + snapshot.pendingCount > RELAY_STATE.MAX_TOMBSTONE_COUNT
        || snapshot.tombstoneBytes + pairBytes > RELAY_STATE.MAX_TOMBSTONE_BYTES
        || snapshot.allBytes - pendingBytes + pairBytes > RELAY_STATE.MAX_TOTAL_BYTES) {
      throw new Error('Relay storage has no reserved space to close this record; the unresolved payload remains preserved.');
    }
    properties.setProperty(receiptKey, value);
    properties.deleteProperty(pendingKey);
    return true;
  });
}

function reviewAgingRelayRecords() {
  const notices = withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    reconcileSettledRelayPending(properties, Date.now());
    purgeExpiredRelayTombstones(properties, Date.now());
    // Recheck age after maintenance, while still holding the lock and before writes.
    const now = Date.now();
    const all = properties.getProperties();
    const due = [];
    Object.keys(all).forEach(key => {
      if (key.indexOf(RELAY_STATE.PENDING_PREFIX) !== 0) return;
      const record = JSON.parse(all[key]);
      if (relayPendingHasReceipt(properties, key, record)) return;
      const age = now - Number(record.created_at_ms || now);
      let kind = '';
      let changed = false;
      if (age >= RELAY_STATE.ESCALATE_AFTER_MS) {
        if (!record.escalated_at_ms) { record.escalated_at_ms = now; changed = true; }
        if (claimRelayNotice(record, 'escalated', Utilities.getUuid(), now)) kind = 'escalated';
      } else if (age >= RELAY_STATE.REVIEW_AFTER_MS) {
        if (!record.review_flagged_at_ms) { record.review_flagged_at_ms = now; changed = true; }
        if (claimRelayNotice(record, 'review', Utilities.getUuid(), now)) kind = 'review';
      }
      if (kind || changed) {
        record.updated_at_ms = now;
        const nextValue = JSON.stringify(record);
        if (relayReservedPendingBytes(record) <= RELAY_STATE.MAX_VALUE_BYTES) {
          properties.setProperty(key, nextValue);
          if (kind) due.push({ submission_id: record.submission_id, pending_key: key, kind: kind, notice_token: record[relayNoticeField(kind, 'claim_token')] });
        } else {
          delete record[relayNoticeField(kind, 'claim_token')];
          delete record[relayNoticeField(kind, 'claimed_at_ms')];
        }
      }
    });
    return due;
  });
  notices.forEach(notice => {
    if (!relayNoticeIsCurrent(notice)) return;
    const message = notice.kind === 'escalated'
      ? 'An unresolved CABMS relay is at least 30 days old and needs owner escalation.'
      : 'An unresolved CABMS relay is at least 7 days old and needs review.';
    Logger.log(message + ' Idempotency-Key: ' + notice.submission_id);
    const delivered = notifyFailure(message, null, notice.submission_id);
    completeRelayNotice(notice.pending_key, notice.notice_token, notice.kind, delivered);
  });
  return notices.length;
}

/** Run once during operator setup to install the daily 7/30-day review scan. */
function installRelayAgingTrigger() {
  const existing = ScriptApp.getProjectTriggers().some(trigger =>
    trigger.getHandlerFunction() === 'reviewAgingRelayRecords');
  if (!existing) ScriptApp.newTrigger('reviewAgingRelayRecords').timeBased().everyDays(1).create();
}


/**
 * Normalizes question titles and values from form response
 * Supports both Google Form item responses and Sheet namedValues
 */
function extractAndNormalizeFields(e) {
  const result = {
    customer_name: '',
    email: '',
    phone: '',
    address: '',
    service_requested: '',
    notes: ''
  };

  const extraNotes = [];

  if (e.response) {
    // Process FormApp item responses
    const itemResponses = e.response.getItemResponses();
    for (let i = 0; i < itemResponses.length; i++) {
      const itemResponse = itemResponses[i];
      const title = itemResponse.getItem().getTitle().trim();
      const value = itemResponse.getResponse();
      const stringValue = Array.isArray(value) ? value.join(', ') : (value ? String(value).trim() : '');

      classifyField(title, stringValue, result, extraNotes);
    }
    if (!result.email && typeof e.response.getRespondentEmail === 'function') {
      const respondentEmail = String(e.response.getRespondentEmail() || '').trim();
      if (respondentEmail) result.email = respondentEmail.toLowerCase();
    }
  } else if (e.namedValues) {
    // Process SpreadsheetApp namedValues
    for (const title in e.namedValues) {
      if (title === 'Timestamp') continue;
      const valArray = e.namedValues[title];
      const stringValue = Array.isArray(valArray) ? valArray.join(', ').trim() : String(valArray).trim();
      classifyField(title, stringValue, result, extraNotes);
    }
  }

  // Append any uncategorized question-answers into notes
  if (extraNotes.length > 0) {
    result.notes = (result.notes ? result.notes + '\n\n' : '') +
      '--- Additional Form Details ---\n' + extraNotes.join('\n');
  }

  return result;
}

/**
 * Fuzzy matches question titles into canonical fields
 */
function classifyField(title, value, result, extraNotes) {
  if (!value) return;
  const lowerTitle = title.toLowerCase();
  value = String(value).trim();
  if (!value) return;

  if (/^(full\s*)?name$|contact\s*name|your\s*name|first.*last/i.test(lowerTitle)) {
    if (!result.customer_name) result.customer_name = value;
  } else if (/e-?mail(\s*address)?/i.test(lowerTitle)) {
    if (!result.email) result.email = value.toLowerCase();
  } else if (/\b(?:phone|mobile|cell)\b|\bcontact\s*number\b|\btel(?:ephone)?\b/i.test(lowerTitle)) {
    if (!result.phone) result.phone = value;
  } else if (/address|street|suburb|location|property\s*address/i.test(lowerTitle)) {
    if (!result.address) {
      result.address = value;
    } else {
      result.address += ', ' + value;
    }
  } else if (/service|work\s*required|installation|system|project\s*type|inquiry\s*type/i.test(lowerTitle)) {
    if (!result.service_requested) result.service_requested = value;
  } else if (/message|notes?|details|description|comments?|issue|problem/i.test(lowerTitle)) {
    result.notes = (result.notes ? result.notes + '\n' : '') + value;
  } else {
    extraNotes.push(title + ': ' + value);
  }
}

/** Mirror the public Worker intake limits before direct dispatch. */
function workerIntakeValidationError(payload) {
  const emailPattern = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  if (typeof payload.customer_name !== 'string' || payload.customer_name.trim().length < 1 || payload.customer_name.trim().length > 120) return 'Customer name must be 1–120 characters.';
  if (typeof payload.email !== 'string' || payload.email.trim().length > 254 || !emailPattern.test(payload.email.trim().toLowerCase())) return 'A valid email address is required.';
  if (typeof payload.phone !== 'string' || payload.phone.trim().length < 4 || payload.phone.trim().length > 40) return 'Phone number must be 4–40 characters.';
  if (typeof payload.service_requested !== 'string' || payload.service_requested.trim().length < 1 || payload.service_requested.trim().length > 500) return 'Requested service must be 1–500 characters.';
  if (typeof payload.site_address === 'string' && payload.site_address.trim().length > 500) return 'Site address must be at most 500 characters.';
  if (typeof payload.notes === 'string') {
    if (payload.notes.trim().length > 2000) return 'Notes must be at most 2,000 characters.';
    if ((payload.notes.match(/https?:\/\//gi) || []).length > 3) return 'Notes may contain at most three URLs.';
  }
  return '';
}

/**
 * Computes HMAC-SHA256 signature in hexadecimal format (for WordPress webhook)
 */
function computeHmacSha256(message, secret) {
  const rawSignature = Utilities.computeHmacSha256Signature(message, secret);
  return rawSignature.map(function(byte) {
    return ('0' + (byte & 0xFF).toString(16)).slice(-2);
  }).join('');
}

/**
 * Sends failure alert email to admin
 */
function notifyFailure(errorMessage, unusedPayload, idempotencyKey) {
  try {
    const subject = '[CABMS Alert] Google Form Lead Relay Failed (' + CONFIG.WORKSPACE_ID + ')';
    let body = 'A lead submitted via Google Forms could not be automatically relayed to CABMS.\n\n';
    body += 'Error Details:\n' + errorMessage + '\n\n';
    body += 'Idempotency Key: ' + idempotencyKey + '\n\n';

    body += 'Please manually enter this lead into CABMS or review your webhook connection.\n';

    if (!CONFIG.ALERT_EMAIL) return false;
    MailApp.sendEmail(CONFIG.ALERT_EMAIL, subject, body);
    return true;
  } catch (mailErr) {
    Logger.log('Failure notification email could not be sent.');
    return false;
  }
}

/**
 * Test function to verify connection from Apps Script editor
 */
function testFormRelay(confirmation, approvedWorkspace, approvedEndpoint) {
  if (CONFIG.ALLOW_DISPOSABLE_TEST_ENQUIRY !== true || confirmation !== 'I_APPROVE_DISPOSABLE_TEST'
      || approvedWorkspace !== CONFIG.WORKSPACE_ID || approvedEndpoint !== CONFIG.ENDPOINT_URL) {
    Logger.log('No enquiry sent. Enable the disposable test flag and pass the exact per-run confirmation only after owner approval for this workspace and destination.');
    return;
  }
  Logger.log('Running testFormRelay...');
  const fakeEvent = {
    response: {
      getId: function() { return 'test_resp_' + Math.floor(Math.random() * 100000); },
      getTimestamp: function() { return new Date(); },
      getItemResponses: function() {
        return [
          {
            getItem: function() { return { getTitle: function() { return 'Your Name'; } }; },
            getResponse: function() { return 'CABMS Disposable QA'; }
          },
          {
            getItem: function() { return { getTitle: function() { return 'Email Address'; } }; },
            getResponse: function() { return 'cabms-qa@example.invalid'; }
          },
          {
            getItem: function() { return { getTitle: function() { return 'Contact Number'; } }; },
            getResponse: function() { return '0000000000'; }
          },
          {
            getItem: function() { return { getTitle: function() { return 'Site Address'; } }; },
            getResponse: function() { return 'Synthetic test address'; }
          },
          {
            getItem: function() { return { getTitle: function() { return 'Service Required'; } }; },
            getResponse: function() { return 'Synthetic test service'; }
          },
          {
            getItem: function() { return { getTitle: function() { return 'Detailed Notes'; } }; },
            getResponse: function() { return 'Synthetic verification enquiry.'; }
          }
        ];
      }
    }
  };

  onFormSubmit(fakeEvent);
}
