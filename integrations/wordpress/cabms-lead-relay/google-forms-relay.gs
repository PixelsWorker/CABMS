/**
 * CABMS Google Forms Lead Relay (Google Apps Script)
 *
 * This script runs inside Google Apps Script attached to a Google Form or Google Sheet.
 * On every form submission, it captures the response, normalizes the fields to the canonical
 * CABMS schema (snake_case), and securely dispatches the enquiry payload to the CABMS
 * Cloudflare Worker API using X-Enquiry-Intake-Token authentication.
 *
 * Setup Instructions:
 * 1. Open your Google Form (or connected Google Sheet).
 * 2. Click Extensions -> Apps Script.
 * 3. Replace any placeholder code with the contents of this file.
 * 4. Update the CONFIG object below with your Workspace ID, API Base URL, and Intake Token.
 * 5. In Apps Script, click the "Triggers" (clock icon) on the left sidebar.
 * 6. Click "+ Add Trigger":
 *    - Function to run: onFormSubmit
 *    - Event source: From form (or From spreadsheet)
 *    - Event type: On form submit
 * 7. Save and authorize permissions.
 * 8. Run `testFormRelay()` in the Apps Script editor to test delivery with synthetic data.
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
  SOURCE_LABEL: 'Google Forms Relay'
};

/**
 * Main Form Submit Trigger Handler
 * @param {Object} e - Form submit event object
 */
function onFormSubmit(e) {
  try {
    let formResponse;
    let responseId = '';
    let timestampIso = new Date().toISOString();
    let formTitle = 'Google Form';

    if (e && e.response) {
      // Direct Form Trigger (FormApp)
      formResponse = e.response;
      responseId = formResponse.getId();
      timestampIso = formResponse.getTimestamp().toISOString();
      const form = FormApp.getActiveForm();
      if (form) formTitle = form.getTitle();
    } else if (e && e.namedValues) {
      // Spreadsheet Trigger (SpreadsheetApp): keep retries for this row on the same Worker key.
      const eventRange = e.range;
      const eventSheet = eventRange && typeof eventRange.getSheet === 'function' ? eventRange.getSheet() : null;
      if (!eventRange || typeof eventRange.getRow !== 'function' || !eventSheet || typeof eventSheet.getSheetId !== 'function') {
        throw new Error('Spreadsheet event has no stable row identity; no CABMS request was sent.');
      }
      responseId = 'sheet_' + eventSheet.getSheetId() + '_' + eventRange.getRow();
      formTitle = SpreadsheetApp.getActiveSpreadsheet().getName();
    } else {
      throw new Error('Invalid trigger event: Neither e.response nor e.namedValues was provided.');
    }

    // 1. Normalize form items into canonical fields
    const normalizedData = extractAndNormalizeFields(e);

    // 2. Generate deterministic Idempotency-Key
    // Format: gform_{workspace}_{responseId}
    const idempotencyKey = 'gform_' + CONFIG.WORKSPACE_ID + '_' + (responseId || Utilities.getUuid());

    // 3. Assemble canonical CABMS payload (snake_case) matching Worker contract
    const payload = {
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
    if (FormApp.getActiveForm()) {
      payload.source_website = FormApp.getActiveForm().getPublishedUrl();
    }

    const payloadJson = JSON.stringify(payload);

    // 4. Determine authentication mode based on endpoint
    const isWpWebhook = CONFIG.ENDPOINT_URL.includes('/wp-json/cabms/v1/google-form-webhook');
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
        notifyFailure(errorMsg, null, idempotencyKey);
      }
    } else if ((statusCode === 201 || statusCode === 200) && responseData && responseData.enquiry
        && typeof responseData.enquiry.id === 'string' && responseData.enquiry.id.trim() !== '') {
      Logger.log((statusCode === 200 ? 'CABMS confirmed an existing enquiry. ' : 'CABMS created an enquiry. ')
        + 'Enquiry ID: ' + responseData.enquiry.id + '. Idempotency-Key: ' + idempotencyKey);
    } else {
      const problemCode = responseData && typeof responseData.code === 'string' ? responseData.code : '';
      const problemDetail = responseData && typeof responseData.detail === 'string' ? responseData.detail : '';
      const errorMsg = problemCode === 'INTAKE_UNCONFIRMED'
        ? 'CABMS returned INTAKE_UNCONFIRMED. Reconcile or retry using the same original idempotency key: ' + idempotencyKey
        : 'CABMS delivery is unconfirmed (HTTP ' + statusCode + '). ' + problemCode + ' ' + problemDetail + ' Idempotency-Key: ' + idempotencyKey;
      Logger.log(errorMsg);
      notifyFailure(errorMsg, null, idempotencyKey);
    }
  } catch (err) {
    Logger.log('Critical error in onFormSubmit: ' + err.toString());
    notifyFailure(err.toString(), null, 'unknown');
  }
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

  if (/^(full\s*)?name$|contact\s*name|your\s*name|first.*last/i.test(lowerTitle)) {
    if (!result.customer_name) result.customer_name = value;
  } else if (/e-?mail(\s*address)?/i.test(lowerTitle)) {
    if (!result.email) result.email = value;
  } else if (/phone|mobile|cell|contact\s*number|tel/i.test(lowerTitle)) {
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
function notifyFailure(errorMessage, payload, idempotencyKey) {
  try {
    const subject = '[CABMS Alert] Google Form Lead Relay Failed (' + CONFIG.WORKSPACE_ID + ')';
    let body = 'A lead submitted via Google Forms could not be automatically relayed to CABMS.\n\n';
    body += 'Error Details:\n' + errorMessage + '\n\n';
    body += 'Idempotency Key: ' + idempotencyKey + '\n\n';

    if (payload) {
      body += 'Submitted Lead Details:\n';
      body += 'Name: ' + payload.customer_name + '\n';
      body += 'Email: ' + payload.email + '\n';
      body += 'Phone: ' + payload.phone + '\n';
      body += 'Address: ' + (payload.site_address || payload.address || '') + '\n';
      body += 'Service: ' + payload.service_requested + '\n';
      body += 'Notes:\n' + payload.notes + '\n\n';
    }

    body += 'Please manually enter this lead into CABMS or review your webhook connection.\n';

    if (CONFIG.ALERT_EMAIL) MailApp.sendEmail(CONFIG.ALERT_EMAIL, subject, body);
  } catch (mailErr) {
    Logger.log('Failed to send failure notification email: ' + mailErr.toString());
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
