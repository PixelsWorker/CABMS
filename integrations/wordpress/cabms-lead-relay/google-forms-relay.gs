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
 * 4. Update the CONFIG object below with your Workspace ID, API Base URL, and Intake Token.
 * 5. In Apps Script, click the "Triggers" (clock icon) on the left sidebar.
 * 6. Click "+ Add Trigger":
 *    - Function to run: onFormSubmit
 *    - Event source: From form
 *    - Event type: On form submit
 * 7. Save and authorize permissions.
 * 8. Do not run the test function without written owner approval for the exact
 *    destination/workspace. After approval only, set the disposable flag to
 *    true and call testFormRelay('I_APPROVE_DISPOSABLE_TEST'); then turn it off.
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
  TOMBSTONE_RESERVATION_BYTES: 768,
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
  try {
    let formResponse;
    let responseId = '';
    let formId = '';
    let timestampIso = new Date().toISOString();
    let formTitle = 'Google Form';

    if (e && e.response) {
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
      throw new Error('Spreadsheet-row events do not provide an approved immutable response ID; request was not sent. Reconcile from the original Google Form response or sheet.');
    } else {
      throw new Error('Invalid trigger event: Neither e.response nor e.namedValues was provided.');
    }

    // 1. Normalize form items into canonical fields
    const normalizedData = extractAndNormalizeFields(e);

    // 2. Generate deterministic Idempotency-Key
    // Format: gform_{workspace}_{sha256(formId + responseId)}
    idempotencyKey = 'gform_' + CONFIG.WORKSPACE_ID + '_' + relayIdentityHash(formId + ':' + responseId);
    const responseTimeMs = Date.parse(timestampIso);
    if (!Number.isFinite(responseTimeMs)) throw new Error('Form response timestamp is invalid; no request was sent. Reconcile from the original Google Form response.');
    if (Date.now() - responseTimeMs >= RELAY_STATE.TOMBSTONE_TTL_MS) {
      throw new Error('This Form response is outside the 90-day replay window; no request was sent. Reconcile manually from the original Google Form response.');
    }

    // 3. Assemble canonical CABMS payload (snake_case) matching Worker contract
    let payload = {
      workspace_id: CONFIG.WORKSPACE_ID,
      customer_name: normalizedData.customer_name || '',
      email: normalizedData.email || '',
      phone: normalizedData.phone || '',
      service_requested: normalizedData.service_requested || '',
    };

    // Optional fields
    if (normalizedData.address) {
      payload.site_address = normalizedData.address;
    }
    if (normalizedData.notes) {
      payload.notes = normalizedData.notes;
    }
    const activeForm = FormApp.getActiveForm();
    const sourceWebsite = activeForm && typeof activeForm.getPublishedUrl === 'function'
      ? activeForm.getPublishedUrl()
      : CONFIG.SOURCE_WEBSITE;
    if (sourceWebsite) payload.source_website = String(sourceWebsite).trim().slice(0, 200);

    pendingPropertyKey = relayPendingKey(idempotencyKey);
    const state = beginRelayAttempt(idempotencyKey, pendingPropertyKey, payload, timestampIso);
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
      notifyFailure(agingMessage, null, idempotencyKey);
    }
    payload = state.payload;
    const payloadJson = JSON.stringify(payload);

    // 4. Determine authentication mode based on endpoint
    const isWpWebhook = CONFIG.ENDPOINT_URL.includes('/wp-json/cabms/v1/google-form-webhook');
    if (!isWpWebhook) {
      const validationError = workerIntakeValidationError(payload);
      if (validationError) {
        markRelayUncertain(pendingPropertyKey, attemptToken, 'pending');
        const errorMsg = 'Worker intake validation failed locally; no request was sent. ' + validationError + ' Idempotency-Key: ' + idempotencyKey;
        Logger.log(errorMsg);
        notifyFailure(errorMsg, null, idempotencyKey);
        return;
      }
    }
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
      // Follow redirects? No - security requirement for Worker API
      followRedirects: isWpWebhook
    };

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
    Logger.log('Critical error in onFormSubmit. Idempotency-Key: ' + idempotencyKey);
    // A timeout can happen after the receiver persisted the request. Keep the
    // original key visible so recovery retries the exact same logical event.
    if (pendingPropertyKey) {
        try { markRelayUncertain(pendingPropertyKey, attemptToken, 'uncertain'); } catch (stateError) { Logger.log('Relay state update failed; reconcile from the original Form response.'); }
    }
    notifyFailure('Relay could not confirm completion. Reconcile or retry using the original idempotency key.', null, idempotencyKey);
  }
}

function relayIdentityHash(value) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8)).replace(/=+$/, '');
}

function relayPendingKey(idempotencyKey) { return RELAY_STATE.PENDING_PREFIX + relayIdentityHash(idempotencyKey); }
function relayTombstoneKey(idempotencyKey) { return RELAY_STATE.TOMBSTONE_PREFIX + relayIdentityHash(idempotencyKey); }
function relayUtf8Bytes(value) { return Utilities.newBlob(String(value), 'text/plain').getBytes().length; }
function relayPayloadDigest(idempotencyKey, payload) {
  const digestKey = PropertiesService.getScriptProperties().getProperty(RELAY_STATE.DIGEST_SECRET_PROPERTY);
  if (typeof digestKey !== 'string' || digestKey.length < 32) throw new Error('A protected stable relay digest secret is required in ScriptProperties; no request was sent.');
  const signature = Utilities.computeHmacSha256Signature(JSON.stringify(payload), digestKey);
  return signature.map(byte => ('0' + (byte & 255).toString(16)).slice(-2)).join('');
}

function withRelayLock(callback) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return callback(); } finally { lock.releaseLock(); }
}

function relayStoreSnapshot(properties) {
  const all = properties.getProperties();
  const snapshot = { allBytes: 0, pendingCount: 0, pendingBytes: 0, tombstoneCount: 0, tombstoneBytes: 0, oversizedValues: 0 };
  Object.keys(all).forEach(key => {
    const valueBytes = relayUtf8Bytes(all[key]);
    const pairBytes = relayUtf8Bytes(key) + valueBytes;
    if (valueBytes > RELAY_STATE.MAX_VALUE_BYTES) snapshot.oversizedValues++;
    snapshot.allBytes += pairBytes;
    if (key.indexOf(RELAY_STATE.PENDING_PREFIX) === 0) { snapshot.pendingCount++; snapshot.pendingBytes += pairBytes; }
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
      if (Number(tombstone.expires_at_ms) <= nowMs) properties.deleteProperty(key);
    } catch (error) {
      // Malformed state is retained for manual reconciliation, never dispatched over.
    }
  });
}

function ensureRelayAdmission(properties, key, value) {
  const pairBytes = relayUtf8Bytes(key) + relayUtf8Bytes(value);
  if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Submission exceeds the Apps Script relay record size limit; no request was sent.');
  const snapshot = relayStoreSnapshot(properties);
  if (snapshot.oversizedValues > 0) throw new Error('ScriptProperties contains a value above the relay safety limit; no new request was sent.');
  const isReplacement = properties.getProperty(key) !== null;
  const pendingCount = snapshot.pendingCount - (isReplacement ? 1 : 0);
  const pendingBytes = snapshot.pendingBytes - (isReplacement ? relayUtf8Bytes(key) + relayUtf8Bytes(properties.getProperty(key)) : 0);
  if (pendingCount >= RELAY_STATE.MAX_PENDING_COUNT || pendingBytes + pairBytes > RELAY_STATE.MAX_PENDING_BYTES) throw new Error('Pending relay capacity is full; no request was sent. The original Form response remains available for reconciliation.');
  if (!isReplacement && snapshot.tombstoneCount + snapshot.pendingCount >= RELAY_STATE.MAX_TOMBSTONE_COUNT) throw new Error('Relay receipt capacity is reserved for existing submissions; no request was sent.');
  if (!isReplacement && snapshot.tombstoneBytes + (snapshot.pendingCount + 1) * RELAY_STATE.TOMBSTONE_RESERVATION_BYTES > RELAY_STATE.MAX_TOMBSTONE_BYTES) throw new Error('Relay receipt storage is full; no request was sent. The original Form response remains available for reconciliation.');
  const availableTombstoneReserve = Math.max(0, RELAY_STATE.MAX_TOMBSTONE_BYTES - snapshot.tombstoneBytes);
  if (snapshot.allBytes - (isReplacement ? relayUtf8Bytes(key) + relayUtf8Bytes(properties.getProperty(key)) : 0) + pairBytes + availableTombstoneReserve > RELAY_STATE.MAX_TOTAL_BYTES) throw new Error('Combined relay storage capacity is full; no request was sent. The original Form response remains available for reconciliation.');
}

function beginRelayAttempt(idempotencyKey, pendingKey, submittedPayload, responseTimestamp) {
  return withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const now = Date.now();
    purgeExpiredRelayTombstones(properties, now);
    const tombstoneKey = relayTombstoneKey(idempotencyKey);
    const tombstoneJson = properties.getProperty(tombstoneKey);
    const currentDigest = relayPayloadDigest(idempotencyKey, submittedPayload);
    if (tombstoneJson !== null) {
      const tombstone = JSON.parse(tombstoneJson);
      if (tombstone.submission_id !== idempotencyKey || tombstone.payload_digest !== currentDigest) return { action: 'conflict' };
      const stalePending = properties.getProperty(pendingKey);
      if (stalePending !== null) properties.deleteProperty(pendingKey);
      return { action: 'already_received' };
    }

    const existingJson = properties.getProperty(pendingKey);
    let record;
    const attemptToken = Utilities.getUuid();
    if (existingJson !== null) {
      record = JSON.parse(existingJson);
      if (record.submission_id !== idempotencyKey || relayPayloadDigest(idempotencyKey, record.payload) !== currentDigest) return { action: 'conflict' };
      if (record.status === 'dispatching' && now - Number(record.attempt_started_at_ms || now) < RELAY_STATE.DISPATCH_STALE_MS) return { action: 'busy' };
      record.status = 'dispatching';
      record.updated_at_ms = now;
      record.attempt_started_at_ms = now;
    } else {
      record = { submission_id: idempotencyKey, payload_digest: currentDigest, payload: submittedPayload, status: 'dispatching', created_at_ms: now, updated_at_ms: now, response_timestamp: responseTimestamp, attempt_started_at_ms: now, review_flagged_at_ms: null, escalated_at_ms: null };
      ensureRelayAdmission(properties, pendingKey, JSON.stringify(record));
    }
    record.attempt_token = attemptToken;
    const json = JSON.stringify(record);
    if (relayUtf8Bytes(json) > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Submission exceeds the Apps Script relay record size limit; no request was sent.');
    properties.setProperty(pendingKey, json);
    const age = now - Number(record.created_at_ms || now);
    let reviewAlert = '';
    if (age >= RELAY_STATE.ESCALATE_AFTER_MS && !record.escalated_at_ms) {
      record.escalated_at_ms = now; reviewAlert = 'escalated';
    } else if (age >= RELAY_STATE.REVIEW_AFTER_MS && !record.review_flagged_at_ms) {
      record.review_flagged_at_ms = now; reviewAlert = 'review';
    }
    if (reviewAlert) properties.setProperty(pendingKey, JSON.stringify(record));
    return { action: 'dispatch', payload: record.payload, reviewAlert: reviewAlert, attemptToken: attemptToken };
  });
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
    const tombstone = {
      submission_id: idempotencyKey,
      payload_digest: payloadDigest,
      receipt_id: String(receiptId).slice(0, 200),
      status: status,
      created_at_ms: existingReceipt ? JSON.parse(existingReceipt).created_at_ms : receivedAt,
      received_at_ms: receivedAt,
      expires_at_ms: receivedAt + RELAY_STATE.TOMBSTONE_TTL_MS
    };
    const value = JSON.stringify(tombstone);
    if (relayUtf8Bytes(value) > RELAY_STATE.MAX_VALUE_BYTES) throw new Error('Relay receipt record exceeds the Apps Script property limit; pending submission retained for reconciliation.');
    if (existingReceipt !== null) {
      const previous = JSON.parse(existingReceipt);
      if (previous.submission_id !== idempotencyKey || previous.payload_digest !== payloadDigest) throw new Error('Conflicting receipt state; pending submission retained for reconciliation.');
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
    if (record.submission_id !== idempotencyKey || !record.payload_digest || !record.payload) throw new Error('Relay record cannot be reconciled automatically; inspect the original Form response and receiver manually.');
    const receiptKey = relayTombstoneKey(idempotencyKey);
    const receivedAt = Date.now();
    const tombstone = {
      submission_id: idempotencyKey,
      payload_digest: record.payload_digest,
      receipt_id: String(receiptId || '').slice(0, 200),
      status: 'manually_reconciled',
      created_at_ms: record.created_at_ms,
      received_at_ms: receivedAt,
      expires_at_ms: receivedAt + RELAY_STATE.TOMBSTONE_TTL_MS
    };
    if (!tombstone.receipt_id) throw new Error('A verified minimal receipt ID is required.');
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

function reviewAgingRelayRecords() {
  const notices = withRelayLock(() => {
    const properties = PropertiesService.getScriptProperties();
    const now = Date.now();
    const all = properties.getProperties();
    const due = [];
    Object.keys(all).forEach(key => {
      if (key.indexOf(RELAY_STATE.PENDING_PREFIX) !== 0) return;
      const record = JSON.parse(all[key]);
      const age = now - Number(record.created_at_ms || now);
      let kind = '';
      if (age >= RELAY_STATE.ESCALATE_AFTER_MS && !record.escalated_at_ms) {
        record.escalated_at_ms = now; kind = 'escalated';
      } else if (age >= RELAY_STATE.REVIEW_AFTER_MS && !record.review_flagged_at_ms) {
        record.review_flagged_at_ms = now; kind = 'review';
      }
      if (kind) {
        record.updated_at_ms = now;
        properties.setProperty(key, JSON.stringify(record));
        due.push({ submission_id: record.submission_id, kind: kind });
      }
    });
    return due;
  });
  notices.forEach(notice => {
    const message = notice.kind === 'escalated'
      ? 'An unresolved CABMS relay is at least 30 days old and needs owner escalation.'
      : 'An unresolved CABMS relay is at least 7 days old and needs review.';
    Logger.log(message + ' Idempotency-Key: ' + notice.submission_id);
    notifyFailure(message, null, notice.submission_id);
  });
  return notices.length;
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

    if (CONFIG.ALERT_EMAIL) MailApp.sendEmail(CONFIG.ALERT_EMAIL, subject, body);
  } catch (mailErr) {
    Logger.log('Failure notification email could not be sent.');
  }
}

/**
 * Test function to verify connection from Apps Script editor
 */
function testFormRelay(confirmation) {
  if (CONFIG.ALLOW_DISPOSABLE_TEST_ENQUIRY !== true || confirmation !== 'I_APPROVE_DISPOSABLE_TEST') {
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
