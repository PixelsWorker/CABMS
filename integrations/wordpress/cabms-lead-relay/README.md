# CABMS Connect — WordPress Plugin

**Display Name:** CABMS Connect
**Plugin Slug:** `cabms-lead-relay` (unchanged for compatibility)
**Version:** 2.1.0-dev.20261214.2 (development prerelease; not a production release)

Candidate WordPress connector for the three CABMS business sites:
- **Solarcell** (`solarcell`): [https://solarcell.com.au/](https://solarcell.com.au/)
- **Gold Coast CCTV Security** (`cctv`): [https://goldcoastcctvsecurity.com.au/](https://goldcoastcctvsecurity.com.au/)
- **Gold Coast Smart Home Solutions** (`smart_home`): [https://goldcoastsmarthomesolutions.com.au/](https://goldcoastsmarthomesolutions.com.au/)

The plugin is designed for reuse across these sites, with one explicitly configured workspace and credential per installation. Production installation and per-site credentials are not verified here. The CABMS Worker destination is `https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries`; PHP/browser acceptance remains incomplete, so outbound dispatch must remain disabled until the destination and workspace credential are approved for each installation.

This package is a development prerelease for isolated validation. It is not an approved stable rollout or evidence of site activation.

---

## Features

1. **Automatic Form Interception (Option A)**:
   - **Elementor Pro Forms**: Receives the provider hook, then forwards only an explicitly allow-listed form ID with exact configured field IDs.
   - **Contact Form 7**: Receives the provider hook, then forwards only an explicitly allow-listed numeric form ID with exact configured field names.
   - **CCTV standalone mailer**: Read-only markup inspection found form ID `cctvContactForm` and action `/mailer/send-mail.php`; endpoint source and WordPress bootstrap behavior remain unverified. The optional mirror is disabled unless the explicit `CABMS_CCTV_STANDALONE_MIRROR_APPROVED` constant is true, the site workspace is `cctv`, and the exact form ID is configured. It observes the submit without cancelling or replacing the native mailer, and reports only a durable local WordPress receipt. Keep it disabled until the owner separately approves and browser-accepts the exact site wiring.

2. **Standardized Shortcode Fallbacks (Option B)**:
   - `[cabms_contact_form]`: Renders an accessible, responsive lead form with CSRF nonce and honeypot protection.
   - `[cabms_cctv_quote_form]`: Renders the 2-column On-Site CCTV Quote Request hero component.
   - `[cabms_google_form url="..."]`: Embeds an accessible Google Form iframe into any WordPress page.

3. **Google Forms Ingestion via Google Apps Script**:
   - Bundles `google-forms-relay.gs` to forward Google Form responses directly to CABMS Worker API or via the plugin's REST API endpoint:
     `POST /wp-json/cabms/v1/google-form-webhook`

4. **Dual-Write Reliability**:
   - **Local Database Audit Log**: Intended to persist the original request and idempotency key before remote dispatch. Verify the current queue implementation and PHP tests before enabling it.
   - **Email Notifications**: Disabled until the site owner verifies the notification recipients for that business. Never use a global or fallback recipient for enquiry personal data.
   - **X-Enquiry-Intake-Token Authentication**: Sends `POST /api/v1/public/enquiries` to Cloudflare Worker with:
     - `Idempotency-Key` (stored and reused for the same queued submission)
     - `X-Enquiry-Intake-Token` (workspace-bound, server-side only)
     - RFC 9457 Problem Details error handling

5. **Retry & Admin Controls**:
   - Only retryable failures may be scheduled; authentication, authorization, validation, and idempotency-payload conflicts are terminal. Retryable operations use bounded backoff and a persistent original idempotency key.
   - Admin UI in WordPress (`CABMS Connect`) with status filter, submission details, test connection probe, and manual one-click **Retry**.
   - Credentials and PII redacted from logs.

---

## Architecture

```
WordPress Site (CABMS Connect Plugin)
    │
    ├─ Local DB: wp_cabms_lead_submissions (audit log, idempotency, retry state)
    ├─ Email: Per-site staff notifications
    │
    ├─ Direct to CABMS Worker: POST /api/v1/public/enquiries
    │   ├─ Headers: Content-Type, Idempotency-Key, X-Enquiry-Intake-Token
    │   ├─ Payload: workspace_id, customer_name, email, phone, service_requested, [site_address, notes, source_website]
    │   └─ Responses: 201/200/401/403/409/413/422/5xx
    │
    └─ Google Forms Relay (Apps Script) → Worker API or WP Webhook
```

---

## Installation

This is a candidate handoff checklist, not production installation authorization. Do not install the current ZIP until PHP dispatcher, website compatibility, and browser acceptance pass and the site owner approves installation.

1. On each separately approved site, install the reviewed `cabms-lead-relay` package.
2. Activate it and open **CABMS Connect**.
3. Select the one workspace assigned to this WordPress site: `solarcell`, `smart_home`, or `cctv`.
4. Set the exact approved HTTPS Worker intake URL. The code-level host allow-list starts empty; the verified host must be explicitly added by the authorized maintainer. A placeholder hostname is not an approved destination.
5. Enter only this site's workspace-bound intake token. Switching the configured workspace clears a mismatched token; never copy credentials between sites.
6. Configure Elementor/CF7 mappings using exact IDs and field keys verified from the site's server-side form configuration. Leave the map empty to disable those adapters.
7. Add staff notification recipients only after verifying that each address is authorized to receive that business's enquiry data. Email remains disabled otherwise.
8. The disposable test action defaults off. Use it only after the owner approves the exact synthetic test, workspace, and destination.

Review corrections require both the submissions and correction-audit tables to use InnoDB. The plugin checks actual table engines on activation and before protected operations; it does not convert existing tables. If an existing installation is nontransactional, correction/dispatch schema checks fail closed and an operator must plan a separately approved database migration.

---

## Configuration Reference

| Setting | Description | Required |
|---------|-------------|----------|
| Active Brand / Workspace ID | One CABMS tenant assigned to this WordPress site | Yes |
| CABMS API Base URL | Exact approved HTTPS intake endpoint; host allow-list is empty until explicitly configured | Yes for outbound relay |
| Workspace Intake Token | One token bound to the selected workspace on this site | Yes for outbound relay |
| Elementor/CF7 Form Mappings | JSON allow-list keyed by exact form IDs and exact field names/IDs | Per enabled provider form |
| CCTV Form Identity | Exact `cctvContactForm` ID required by the optional standalone-mailer mirror | Only when that adapter is approved and used |
| Legacy HMAC Secret | For inbound Google Forms webhook authentication | Only if using that path |
| Enable Remote Dispatch | Toggle CABMS Worker forwarding | Optional; host and token must also be valid |
| Enable Email Backup | Local WordPress email notification toggle | Optional; keep disabled until recipient is verified |
| Staff Notification Emails | Verified addresses authorized to receive this site's enquiry data | Optional |

### Candidate provider mappings for isolated tests

These exact form IDs and source keys are used by the synthetic adapter fixtures. They are not auto-installed as WordPress options and do not prove the current live site still uses these forms. Worker dispatch and email backup must remain disabled until the real site configuration and endpoints are independently approved.

```json
{
  "elementor": {
    "687ec7b": {
      "fields": {
        "customer_name": "name",
        "email": "email",
        "phone": "field_a659a2d",
        "suburb": "field_52227cf",
        "postcode": "field_5a60a68",
        "service_requested": "field_22f3066",
        "notes": "message"
      }
    }
  },
  "contact_form_7": {
    "11347": {
      "fields": {
        "customer_name": "your-name",
        "email": "your-email",
        "phone": "your-phone",
        "site_address": "your-address",
        "postcode": "your-number",
        "notes": "your-message"
      },
      "values": {
        "service_requested": "Solar Installation — Free Quote"
      }
    }
  }
}
```

The adapter sends `site_address`, `suburb`, and `postcode` separately using the Worker’s optional canonical keys. The Worker preserves them as labeled segments in its existing bounded `site_address` column; WordPress also keeps a labeled address in its existing local address column. No migration or extra Worker key is required. Static values are supported only for `service_requested`; visitors cannot override a configured value. Smart Home's `service_requested` remains the selected Job Type field. The CCTV mirror uses its separately configured exact form ID and maps the observed `name`, `email`, `phone`, `suburb`, `property_type`, and `message` keys into the local queue.

### Secure Worker host allow-list

The plugin rejects every outbound host by default. After the exact production Worker origin is independently verified and approved, add only that hostname through the documented WordPress filter in a site-owned must-use plugin (for example, `wp-content/mu-plugins/cabms-worker-allowlist.php`):

```php
<?php
add_filter('cabms_lead_relay_allowed_api_hosts', static function ($hosts) {
    $hosts = is_array($hosts) ? $hosts : array();
    $hosts[] = 'cabms.pixelsworker.workers.dev';
    return array_values(array_unique($hosts));
});
```

### Optional GitHub Release update notices

Update notices are disabled by default. The opt-in checker reads only releases from the existing `PixelsWorker/CABMS` repository, accepts only the version-matched `CABMS-Connect-{version}.zip` asset for the validated release tag, and offers the update through the normal WordPress administrator update screen. It does not install updates automatically; CABMS Connect is excluded from WordPress automatic plugin updates. No GitHub credential or repository-visibility change is used. The repository must be reachable anonymously for this feature; private-repository authentication is not supported.

After a stable release is approved and its version-matched asset (for example, `CABMS-Connect-2.2.0.zip`) is attached, an administrator may enable stable notices for that installation in `wp-config.php`:

```php
define('CABMS_CONNECT_GITHUB_UPDATES_ENABLED', true);
// Stable is the default. Development prereleases require this separate setting
// and should only be enabled on an isolated development WordPress site.
// define('CABMS_CONNECT_UPDATE_CHANNEL', 'development');
```

Stable rollout remains opt-in per installation. Before a manual update, preserve the current plugin ZIP and make a verified database backup. For rollback, disable the update-notice constant, restore the saved plugin ZIP using WordPress' normal plugin upload/replace flow, then verify the plugin and retained local lead queue. Do not delete the plugin's database tables during rollback. This development prerelease has no published GitHub Release or update asset.

The hostname above is the verified Worker destination. The plugin still requires HTTPS, the exact `/api/v1/public/enquiries` path, no URL credentials/query/fragment, TLS verification, and redirects disabled. This code-level allow-list example does not configure a production site or authorize transmitting real enquiries.

---
## Supported Shortcodes

### `[cabms_contact_form]`
Standard contact/quote form. Attributes:
- `title` — Form title (default: "Request a Free Quote & Inspection")
- `button_text` — Submit button text (default: "Submit Request")
- `brand` - Display-only legacy attribute. Workspace always comes from this site's saved configuration; form input and shortcode attributes cannot select another workspace.
- `layout` — Set to `cctv` to render CCTV quote form

Shortcode nonces are workspace-bound. A separate CCTV mirror nonce is fetched from `admin-ajax.php` with cache disabled, so the nonce is not embedded in cached page HTML. The website's actual cache provider still needs browser acceptance; nonce validation remains enabled.

### `[cabms_cctv_quote_form]`
Specialized 2-column On-Site CCTV Quote Request hero. Attributes:
- `title`, `kicker`, `subtitle`, `image`, `licence`, `brand` (fixed to `cctv`)

### `[cabms_google_form url="..."]`
Embeds a Google Form iframe. Attributes:
- `url` — Google Form URL (required)
- `height` — Iframe height (default: 800)
- `width` — Iframe width (default: 100%)
- `title` — Iframe title (default: "Google Form Lead Submission")

---

## Google Forms Relay (Apps Script)

Use `google-forms-relay.gs` in your Google Form's Apps Script project.

### Configuration (in script):
```javascript
const CONFIG = {
  ENDPOINT_URL: 'https://<approved-worker-host>/api/v1/public/enquiries', // replace only after host verification
  WORKSPACE_ID: '<workspace configured for this form>', // solarcell, smart_home, or cctv
  INTAKE_TOKEN: '<workspace-bound secret stored securely>', // never commit or expose
  WEBHOOK_SECRET: '', // only for WP webhook path
  ALERT_EMAIL: '', // set a verified business recipient only
  SOURCE_LABEL: 'Google Forms Relay',
  SOURCE_WEBSITE: '' // optional published-form URL fallback
};
```

The example is valid JavaScript as shown. Attach this script to the Google Form and create a **From form → On form submit** trigger. Run `installRelayAgingTrigger()` once to add a daily time-based scan for seven-day review and thirty-day escalation notices; the function is idempotent and does not alter form triggers. Direct Worker payload validation happens before reserving pending storage. Requests that may have reached a receiver keep their original key and payload for safe retry or verified receipt reconciliation. After 90 days, an operator may close a verified unresolved record with `manuallyCloseAbandonedRelayAttempt(formId, responseId, 'I_CONFIRM_ABANDON_NO_RECEIPT')`; this writes an explicit no-receipt tombstone and never reports delivery. Do not attach a spreadsheet trigger: row events do not carry the immutable `FormResponse.getId()` required for safe replay handling. Spreadsheet-row events fail closed before relay persistence: no ScriptProperties reconciliation record is saved, the row remains in the source sheet, and no request is sent. Use the Form trigger and recover from the original Google Form response.

Google Form answers are mapped using question-title text heuristics (for example, titles containing name, email, phone, address, service, or notes). Review the synthetic mappings before enabling a form; ambiguous question titles may be retained as notes rather than mapped to a canonical field.

Before enabling the trigger, an authorized operator must provision the Script Property `cabms_relay_digest_secret` in **Project Settings → Script Properties**. Use a protected high-entropy value of at least 32 characters; never print or log it, commit it, place it in source, or share it with an endpoint token. Keep it unchanged while any pending payload or 90-day receipt exists. Secret loss or rotation requires manual reconciliation; do not silently regenerate it. The relay fails closed when this property is absent or too short. It is used only to create identity-bound payload digests and is never sent to CABMS.

The relay stores pending payloads in a maximum of 100 bounded records (240 KiB combined) and compact, PII-free version-2 receipts (100 KiB combined, 90-day expiry). Each serialized pending record is admitted only when its maximum claim token and both aging timestamps still fit the 8 KiB property-value limit. Admission reserves one eventual receipt slot for every pending payload: `completed receipts + pending records` cannot exceed 500. At full pending capacity (100), no more than 400 completed receipts can coexist; settlement replaces a pending slot with its receipt and does not consume extra reserved capacity. New submissions fail closed when either count or byte reservation is full. Legacy version-1 receipts remain readable through their original expiry and are not interpreted as version 2. If a receipt has expired but repeated storage failures prevent deletion of its matching pending PII, maintenance retains that receipt until PII cleanup succeeds; it is then purged.

MailApp notices use at-least-once delivery: if MailApp accepts a message but execution stops before the sent marker is saved, a later scan can send a duplicate notice. The relay retries failed notices and suppresses notices whose durable sent marker is present; email delivery itself cannot provide exactly-once guarantees.

For recovery after an ambiguous delivery, use the explicit `retryStoredRelayAttempt(idempotencyKey, 'I_RETRY_STORED_PAYLOAD')` function from the Apps Script editor after confirming the exact response. It sends the immutable stored payload with the original idempotency key, and refuses if the configured workspace or endpoint no longer matches the original. Do not reconstruct a retry by resubmitting a changed Form response.

`testFormRelay(confirmation, approvedWorkspace, approvedEndpoint)` is disabled by default and sends a real disposable enquiry when enabled. Only run it after the owner approves the exact endpoint/workspace and disposable record. Set `ALLOW_DISPOSABLE_TEST_ENQUIRY` to `true` for that approved run and pass the exact confirmation string `I_APPROVE_DISPOSABLE_TEST` plus the approved workspace and endpoint; the helper rejects any target that differs from current configuration. Restore the flag to `false` afterward. Unit tests use synthetic transports and never invoke the live test function.

### Two Deployment Modes:
1. **Direct to Worker API** (recommended): Set `ENDPOINT_URL` to Worker API, provide `INTAKE_TOKEN`. Uses `X-Enquiry-Intake-Token` auth.
2. **Via WordPress Webhook**: Set `ENDPOINT_URL` to `https://yoursite.com/wp-json/cabms/v1/google-form-webhook`, provide `WEBHOOK_SECRET`. Uses legacy HMAC auth.

`source_website` records the published Google Form URL. Set `SOURCE_WEBSITE` only as a fallback when the direct Form trigger cannot resolve its active form URL. For an embedded form, an optional `source_page_url` in the WordPress webhook payload takes precedence and records the host page; the direct Worker API has only `source_website`, so it records the published form URL. The WordPress webhook preserves either value in the local queue and Worker payload.

Google Forms delivery uses a direct Form trigger and `FormResponse.getId()` for stable response-level idempotency. Spreadsheet-row triggers are unsupported; do not install one. To recover a rejected row event, use the original Google Form response with the **From form → On form submit** trigger.

---

## Admin Interface

### Settings & Credentials Tab
- Workspace selection
- API base URL
- One workspace-bound intake token field with save/clear status
- Exact Elementor and CF7 form allow-lists and field mappings
- Legacy HMAC secret for Google Forms inbound
- Feature toggles
- Staff email configuration
- Active workspace status card
- **Disposable Test Enquiry** action; off by default and requires saved opt-in plus per-run confirmation

### Submissions Audit Log Tab
- Paginated table with filters: All / Synced / Failed / Pending
- Columns: ID, Submitted, Customer, Contact, Service, Source, Sync Status, HTTP, Enquiry ID / Error, Action
- **Retry** button for failed/pending submissions
- Pagination controls

---

## Error Handling & Retry Logic

| HTTP Status | Meaning | Retryable | Action |
|-------------|---------|-----------|--------|
| 201 | Created | No | Mark `synced` |
| 200 | Replay (duplicate) | No | Mark `synced` |
| 401 | Invalid token | **No** | Fatal - check token config |
| 403 | Token/workspace mismatch | **No** | Fatal - check workspace mapping |
| 409 `IDEMPOTENCY_KEY_REUSED` | Key used for different payload | **No** | Fatal - investigate duplicate |
| 409 `INTAKE_UNCONFIRMED` | Race condition | **Yes** | Retry with SAME key/payload |
| 413 | Payload > 64KB | **No** | Fatal - reduce payload |
| 422 | Validation error | **No** | Fatal - check field mappings |
| 429 | Rate limited | **Yes** | Retry with backoff |
| 503 | Storage not ready | **Yes** | Retry |
| 5xx / Timeout | Server/transport failure | **Yes** | Retry with SAME key/payload |

**Receipt rule:** HTTP 201 creation and HTTP 200 deduplication count as persisted only when the response includes a nonempty `enquiry.id`. For `409 INTAKE_UNCONFIRMED`, reconcile or retry with the original idempotency key and unchanged payload.

---

## Security

- **Server-side credentials only**: Intake tokens never exposed to frontend or client-side code.
- **Endpoint allowlist**: Dispatch accepts only the documented HTTPS CABMS intake host and enquiry path. Credentials, query strings, fragments, and redirects are rejected. Private development hosts require an explicit `cabms_lead_relay_allowed_api_hosts` filter in trusted WordPress code.
- **Workspace-bound public form nonce**: The AJAX nonce is scoped to the workspace selected while rendering the shortcode. Editing the submitted `brand` value cannot switch which workspace token is used.
- **HTTPS enforced**: TLS verification enabled, redirects blocked (`redirection => 0`).
- **PII/credential redaction**: Error logs automatically redact tokens, emails, phones, URLs with credentials.
- **CSRF protection**: Nonce verification on all AJAX submissions.
- **Honeypot spam protection**: Hidden fields on all forms (`cabms_hp_field`, `website_address_hp`).
- **Input sanitization**: All fields sanitized per WordPress standards.
- **Idempotency**: Deterministic keys prevent duplicate processing.

---

## Database Schema

Table: `wp_cabms_lead_submissions`

| Column | Type | Description |
|--------|------|-------------|
| id | BIGINT UNSIGNED | Primary key |
| workspace_id | VARCHAR(64) | CABMS workspace (solarcell/cctv/smart_home) |
| idempotency_key | VARCHAR(128) | Unique deterministic key |
| customer_name | VARCHAR(255) | Lead name |
| email | VARCHAR(255) | Lead email |
| phone | VARCHAR(64) | Lead phone |
| address | TEXT | Site address/suburb |
| service_requested | VARCHAR(255) | Service requested |
| notes | TEXT | Additional notes |
| source_type | VARCHAR(64) | elementor_pro, contact_form_7, shortcode, etc. |
| source_form_name | VARCHAR(255) | Form identifier |
| source_page_url | TEXT | Referrer URL |
| raw_payload | LONGTEXT | Full JSON payload |
| sync_status | VARCHAR(32) | pending, synced, failed |
| http_status | SMALLINT | HTTP response code |
| cabms_enquiry_id | VARCHAR(128) | CABMS enquiry ID (on success) |
| response_body | TEXT | Worker response body |
| retry_count | TINYINT | Retry attempts (max 5) |
| last_error | TEXT | Last error message (redacted) |
| created_at | DATETIME | Submission timestamp (UTC) |
| updated_at | DATETIME | Last update timestamp (UTC) |

Indexes: `uk_idempotency` (unique), `idx_sync_status`, `idx_workspace`, `idx_created_at`

---

## Compatibility Matrix

| Form Type | Field Mapping | Workspace Routing | Spam Protection |
|-----------|---------------|-------------------|-----------------|
| Elementor Pro | Exact configured field IDs; no mapping means no relay | Exact form ID allow-list plus site setting | Elementor native processing |
| Contact Form 7 | Exact configured field names; no mapping means no relay | Exact numeric form ID allow-list plus site setting | CF7 native spam checks |
| Custom CCTV standalone form | Exact configured form ID and fixed source-field map; optional mirror is disabled by default | Site setting must be `cctv`; the administrator must explicitly enter the verified form ID (no default is configured) | Native `/mailer/send-mail.php` request is left intact; endpoint compatibility and browser acceptance remain unverified |
| `[cabms_contact_form]` | Explicit fields | Site setting only; submitted brand is rejected if mismatched | Workspace-bound nonce + honeypot |
| `[cabms_cctv_quote_form]` | Explicit fields + pill selector | Hardcoded `cctv` | CSRF nonce + honeypot |
| Google Forms (Apps Script) | Explicit configured field map | Script configuration and workspace token | Source-specific |

---

## Testing Checklist

- [ ] Plugin installs and activates without errors
- [ ] Settings save correctly (tokens masked in UI)
- [ ] Test Connection is limited to an explicitly approved disposable record; successful Worker receipts require HTTP 201/200 and nonempty `enquiry.id`
- [ ] Invalid token is visible as a terminal configuration error and is not automatically retried
- [ ] Elementor Pro form submission → CABMS enquiry created
- [ ] Contact Form 7 submission → CABMS enquiry created
- [ ] CCTV form ID matches configured value; mismatches do not dispatch
- [ ] Standalone CCTV mailer behavior verified in an isolated copy before any site change
- [ ] `[cabms_contact_form]` AJAX submit → CABMS enquiry created
- [ ] `[cabms_cctv_quote_form]` AJAX submit → CABMS enquiry created
- [ ] Google Forms relay (direct) → CABMS enquiry created
- [ ] Google Forms relay (via WP webhook) → CABMS enquiry created
- [ ] Duplicate submission (same idempotency key) → 200 replay, no duplicate
- [ ] Retryable failures use bounded backoff and the original persisted idempotency key; terminal failures never auto-retry
- [ ] `INTAKE_UNCONFIRMED` reconciles or retries only with the same key and original payload
- [ ] Email sent only to individually verified, authorized site recipients
- [ ] No tokens/PII in error logs
- [ ] HTTPS enforced, no redirects followed, and only the approved host is allow-listed

---

## Changelog

### 2.1.0-dev.20261214.2 (development prerelease)
- Corrected update-notice matching to require the exact `CABMS-Connect-{version}.zip` asset derived from the validated GitHub release tag.
- Added regression coverage for version/asset mismatch rejection.
- Not for production rollout; no GitHub release has been published.

### 2.1.0-dev.20261214.1 (development prerelease)
- Added optional, default-off GitHub Release update notices for the existing repository; update installation remains manual-only.
- Added exact candidate Solarcell CF7 and Smart Home Elementor mappings for synthetic tests and preserved a disabled-by-default CCTV standalone mirror.
- Preserved suburb and postcode separately for Worker intake and labeled address retention.
- Added fixed `service_requested` mappings for approved static values, including the Solarcell quote form fixture.
- Not for production rollout; actual site wiring, plugin activation, and external provider acceptance are not verified.

### 2.0.0 (2026-12-12)
- **BREAKING**: Replaced HMAC-SHA256 outbound auth with `X-Enquiry-Intake-Token`
- **BREAKING**: Changed endpoint from `/api/v1/workspaces/{id}/enquiries` to `/api/v1/public/enquiries`
- Added per-workspace intake token configuration (3 tokens)
- Added base API URL setting (single endpoint)
- Implemented RFC 9457 error handling with retry classification
- Added `IDEMPOTENCY_KEY_REUSED` vs `INTAKE_UNCONFIRMED` distinction
- Added credential/PII redaction in logs
- Enforced TLS verification, blocked redirects
- Updated Google Forms relay for new auth (dual-mode)
- Renamed display name to "CABMS Connect" (slug unchanged)
- Added active workspace status card in admin
- Per-site email backup configuration

### 1.0.0
- Initial release with HMAC-SHA256 signed webhook dispatch
- Elementor Pro, CF7, custom CCTV, shortcode, Google Forms support
- Local audit log, email backup, WP-Cron retry, admin UI

---

## Support

- Repository: https://github.com/PixelsWorker/CABMS
- Issues: https://github.com/PixelsWorker/CABMS/issues
- CABMS Worker API: See `/contracts/` in repository
