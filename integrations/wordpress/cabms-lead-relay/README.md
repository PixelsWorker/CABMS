# CABMS Connect — WordPress Plugin

**Display Name:** CABMS Connect
**Plugin Slug:** `cabms-lead-relay` (unchanged for compatibility)
**Version:** 2.0.0

Production-grade WordPress lead capture plugin for the three CABMS business brands:
- **Solarcell** (`solarcell`): [https://solarcell.au/](https://solarcell.au/) *(Staging: `olive-fox-647779.hostingersite.com`)*
- **Gold Coast CCTV** (`cctv`): [https://goldcoastcctvsecurity.com.au/](https://goldcoastcctvsecurity.com.au/) *(Staging: `aqua-swallow-710312.hostingersite.com`)*
- **Gold Coast Smart Home Solutions** (`smart_home`): [https://goldcoastsmarthomesolutions.com.au/](https://goldcoastsmarthomesolutions.com.au/) *(Staging: `deepskyblue-dinosaur-739968.hostingersite.com`)*

---

## Features

1. **Automatic Form Interception (Option A)**:
   - **Elementor Pro Forms**: Hooks into `elementor_pro/forms/new_record` and parses fields automatically.
   - **Contact Form 7**: Hooks into `wpcf7_before_send_mail` and normalizes posted data.
   - **Custom CCTV Quote Form**: Intercepts POST submissions on the CCTV website with built-in honeypot anti-spam verification (`website_address_hp`).

2. **Standardized Shortcode Fallbacks (Option B)**:
   - `[cabms_contact_form]`: Renders an accessible, responsive lead form with CSRF nonce and honeypot protection.
   - `[cabms_cctv_quote_form]`: Renders the 2-column On-Site CCTV Quote Request hero component.
   - `[cabms_google_form url="..."]`: Embeds an accessible Google Form iframe into any WordPress page.

3. **Google Forms Ingestion via Google Apps Script**:
   - Bundles `google-forms-relay.gs` to forward Google Form responses directly to CABMS Worker API or via the plugin's REST API endpoint:
     `POST /wp-json/cabms/v1/google-form-webhook`

4. **Dual-Write Reliability**:
   - **Local Database Audit Log**: Records every submission to `wp_cabms_lead_submissions` first with status `pending`, `synced`, or `failed`, storing the payload, HTTP code, and timestamps.
   - **Instant Email Notifications**: Per-site email backup so no customer inquiry is ever missed (configure per business to avoid cross-business PII disclosure).
   - **X-Enquiry-Intake-Token Authentication**: Sends `POST /api/v1/public/enquiries` to Cloudflare Worker with:
     - `Idempotency-Key` (deterministic, stable across retries)
     - `X-Enquiry-Intake-Token` (workspace-bound, server-side only)
     - RFC 9457 Problem Details error handling

5. **Built-in Auto-Retry & Admin Controls**:
   - Hourly WP-Cron retries for failed/pending submissions (max 5 attempts).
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

1. Copy the `cabms-lead-relay` folder into `wp-content/plugins/` on each WordPress site (or zip the folder and upload via **Plugins > Add New > Upload Plugin**).
2. Activate the plugin in **Plugins**.
3. Go to **CABMS Connect** in the WordPress admin menu.
4. Select the **Active Brand / Workspace ID** for **this** site:
   - `solarcell` for Solarcell (solarcell.au)
   - `cctv` for Gold Coast CCTV (goldcoastcctvsecurity.com.au)
   - `smart_home` for Gold Coast Smart Home Solutions (goldcoastsmarthomesolutions.com.au)
5. Enter the **CABMS API Base URL** (single endpoint for all workspaces):
   `https://cabms.workers.dev/api/v1/public/enquiries`
6. Enter the **X-Enquiry-Intake-Token** for each workspace (obtain from CABMS admin):
   - **Solarcell** token
   - **Smart Home** token
   - **CCTV** token
   *Only the token for the active workspace is required, but all three can be configured.*
7. (Optional) Enter the **Legacy HMAC Secret** if using Google Forms → WordPress webhook path.
8. Configure **Staff Notification Emails** (per-site, comma-separated).
9. Click **Save Configuration**, then click **Send Test Lead to CABMS** to verify the connection.

---

## Configuration Reference

| Setting | Description | Required |
|---------|-------------|----------|
| Active Brand / Workspace ID | The CABMS tenant for this WordPress site | Yes |
| CABMS API Base URL | Single intake endpoint (default: `https://cabms.workers.dev/api/v1/public/enquiries`) | Yes |
| X-Enquiry-Intake-Token — Solarcell | Workspace-bound token for `solarcell` | For Solarcell site |
| X-Enquiry-Intake-Token — Smart Home | Workspace-bound token for `smart_home` | For Smart Home site |
| X-Enquiry-Intake-Token — CCTV | Workspace-bound token for `cctv` | For CCTV site |
| Legacy HMAC Secret | For Google Forms → WP webhook inbound auth | If using Google Forms relay via WP |
| Enable Remote Dispatch | Toggle CABMS Worker API forwarding | Yes |
| Enable Email Backup | Toggle local WordPress email notifications | Yes |
| Staff Notification Emails | Comma-separated, per-site | Recommended |

---

## Supported Shortcodes

### `[cabms_contact_form]`
Standard contact/quote form. Attributes:
- `title` — Form title (default: "Request a Free Quote & Inspection")
- `button_text` — Submit button text (default: "Submit Request")
- `brand` — Workspace ID override (default: active workspace from settings)
- `layout` — Set to `cctv` to render CCTV quote form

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
  ENDPOINT_URL: 'https://cabms.workers.dev/api/v1/public/enquiries', // or WP webhook URL
  WORKSPACE_ID: 'solarcell', // or 'cctv', 'smart_home'
  INTAKE_TOKEN: 'your_x_enquiry_intake_token', // for direct Worker API
  WEBHOOK_SECRET: '', // only for WP webhook path
  ALERT_EMAIL: 'admin@solarcell.au',
  SOURCE_LABEL: 'Google Forms Relay'
};
```

### Two Deployment Modes:
1. **Direct to Worker API** (recommended): Set `ENDPOINT_URL` to Worker API, provide `INTAKE_TOKEN`. Uses `X-Enquiry-Intake-Token` auth.
2. **Via WordPress Webhook**: Set `ENDPOINT_URL` to `https://yoursite.com/wp-json/cabms/v1/google-form-webhook`, provide `WEBHOOK_SECRET`. Uses legacy HMAC auth.

---

## Admin Interface

### Settings & Credentials Tab
- Workspace selection
- API base URL
- Three per-workspace intake token fields (password inputs, show/hide)
- Legacy HMAC secret for Google Forms inbound
- Feature toggles
- Staff email configuration
- Active workspace status card
- **Test Connection** button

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

**Critical:** Retries always use the **original payload** and **same idempotency key**.

---

## Security

- **Server-side credentials only**: Intake tokens never exposed to frontend or client-side code.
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
| Elementor Pro | Fuzzy (name/email/phone/address/service/message) | Site setting | Native + honeypot |
| Contact Form 7 | Fuzzy (name/email/phone/address/service/message) | Site setting | CF7 spam filter + honeypot |
| Custom CCTV POST | Explicit (name/phone/email/suburb/property_type/project_details) | Hardcoded `cctv` | Honeypot (`website_address_hp`) |
| `[cabms_contact_form]` | Explicit fields | Shortcode `brand` attr or site setting | CSRF nonce + honeypot |
| `[cabms_cctv_quote_form]` | Explicit fields + pill selector | Hardcoded `cctv` | CSRF nonce + honeypot |
| Google Forms (Apps Script) | Fuzzy classification | Script `WORKSPACE_ID` | N/A (trusted source) |

---

## Testing Checklist

- [ ] Plugin installs and activates without errors
- [ ] Settings save correctly (tokens masked in UI)
- [ ] Test Connection returns 201/200 with valid token
- [ ] Test Connection returns 401 with invalid token
- [ ] Elementor Pro form submission → CABMS enquiry created
- [ ] Contact Form 7 submission → CABMS enquiry created
- [ ] Custom CCTV POST → CABMS enquiry created (workspace `cctv`)
- [ ] `[cabms_contact_form]` AJAX submit → CABMS enquiry created
- [ ] `[cabms_cctv_quote_form]` AJAX submit → CABMS enquiry created
- [ ] Google Forms relay (direct) → CABMS enquiry created
- [ ] Google Forms relay (via WP webhook) → CABMS enquiry created
- [ ] Duplicate submission (same idempotency key) → 200 replay, no duplicate
- [ ] Failed submission retries via WP-Cron (hourly, max 5)
- [ ] Manual retry from admin → success
- [ ] Email backup sent to configured addresses
- [ ] No tokens/PII in error logs
- [ ] HTTPS enforced, no redirects followed

---

## Changelog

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