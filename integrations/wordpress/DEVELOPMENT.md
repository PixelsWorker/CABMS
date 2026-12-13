# CABMS Connect v2.0.0 — Development Guide

This document covers development, testing, packaging and release procedures
for the CABMS Connect WordPress plugin.

## Directory Layout

```
integrations/wordpress/
├── cabms-lead-relay/          Installable plugin (production-ready)
├── tests/                     Automated tests and PHP test harness
├── docker/                    Reusable WordPress/MySQL test environment
├── scripts/                   Build and packaging
├── config.example.php         Example settings (no real credentials)
├── README.md                  Overview and installation
└── DEVELOPMENT.md             This file
```

## Prerequisites

- PHP 8.3+ with `mysqli`, `pdo_sqlite`, `sqlite3` extensions
- Docker + Docker Compose (for isolated WordPress/MySQL testing)
- Wrangler + Node.js (for CABMS Worker local testing)
- Git

## Local Development Setup

### 1. Clone the Repository

```bash
git clone https://github.com/PixelsWorker/CABMS.git
cd CABMS
git checkout feat/wordpress-integration
```

### 2. Start the Test Environment (Docker)

```bash
cd integrations/wordpress/docker
docker-compose up -d
```

WordPress will be available at `http://localhost:8090/`.
MySQL will be available at `127.0.0.1:3307`.

### 3. Install and Activate the Plugin

1. Copy `cabms-lead-relay/` to `wp-content/plugins/` in your WordPress test site.
2. Activate **CABMS Connect** in the WordPress admin.
3. Navigate to **CABMS Connect > Settings**.
4. Configure:
   - Active Brand / Workspace ID
   - CABMS API Base URL
   - X-Enquiry-Intake-Token for each workspace
   - Staff Notification Emails
5. Click **Save Configuration**.
6. Run the disposable test lead only after the owner approves the exact synthetic payload, workspace, and destination; otherwise leave it unused.

### 4. Run the Dispatcher Tests

```bash
cd integrations/wordpress/tests
php dispatcher-test.php
```

All dispatcher regression assertions should pass. The test harness validates:
- Successful dispatch (HTTP 201)
- Invalid token rejection (HTTP 401)
- Workspace mismatch rejection (HTTP 403)
- Idempotency key reused (HTTP 409, not retryable)
- Intake unconfirmed retry (HTTP 409, retryable)
- 5xx server error retry
- Transport error retry
- 422 validation error (not retryable)
- 413 payload too large (not retryable)
- Local idempotency (duplicate submission ignored)
- PII redaction in error logs

### 5. Run CABMS Worker Tests

The CABMS Worker backend tests validate the `/api/v1/public/enquiries` endpoint:

```bash
cd "$(git rev-parse --show-toplevel)"
CABMS_DISPOSABLE_D1_TEST=1 npm run test:workerd
npx tsx --test tests/workerd/wp05_intake_identity.test.ts
```

This runs:
- `g01_d1_worker_binding.test.ts` — Worker/D1 binding integration
- `demo_journey_workerd.test.ts` — Demo journey workflow
- `wp05_intake_identity.test.ts` — Public intake workspace binding

## Building the Installable ZIP

```bash
cd integrations/wordpress/scripts
chmod +x package-plugin.sh
bash package-plugin.sh
```

Output: `cabms-lead-relay.zip` with SHA-256 checksum printed to stdout.

The ZIP contains only the plugin files — no credentials, test configuration,
logs, database dumps or evidence directories.

## Form Adapters

The plugin supports the following form sources:

| Form Source | Handler | Workspace Routing | Spam Protection |
|-------------|---------|-------------------|-----------------|
| Elementor Pro | `elementor_pro/forms/new_record` | Site setting | Native + honeypot |
| Contact Form 7 | `wpcf7_before_send_mail` | Site setting | CF7 spam filter + honeypot |
| Custom CCTV POST | POST interceptor | Hardcoded `cctv` | Honeypot fields |
| `[cabms_contact_form]` | Shortcode AJAX | Shortcode `brand` attr | CSRF nonce + honeypot |
| `[cabms_cctv_quote_form]` | Shortcode AJAX | Hardcoded `cctv` | CSRF nonce + honeypot |
| Google Forms (Apps Script) | Form question-title classification heuristics | Script `WORKSPACE_ID` | N/A (trusted source) |

## API Contract

The plugin dispatches to `POST /api/v1/public/enquiries` on the CABMS Worker.

**Headers:**
- `Content-Type: application/json`
- `Idempotency-Key` (deterministic, max 128 chars)
- `X-Enquiry-Intake-Token` (workspace-bound, server-side only)
- `X-CABMS-Source: WordPress-Relay`

**Required Payload Fields:**
- `workspace_id` (string)
- `customer_name` (string, 1-120 chars)
- `email` (string, valid email, max 254)
- `phone` (string, 4-40 chars)
- `service_requested` (string, 1-500 chars)

**Optional Fields:**
- `site_address` (string, max 500)
- `notes` (string, max 2000, max 3 URLs)
- `source_website` (string, max 200)

**Response Handling:**
- 201 Created — Enquiry created, mark `synced`
- 200 Replay — Duplicate idempotency key, mark `synced`
- 401 Unauthorized — Fatal, credential issue
- 403 Forbidden — Fatal, workspace mismatch
- 409 `IDEMPOTENCY_KEY_REUSED` — Fatal, do not retry
- 409 `INTAKE_UNCONFIRMED` — Retryable, same key/payload
- 413 Payload Too Large — Fatal
- 422 Validation Error — Fatal
- 429 Rate Limited — Retryable with backoff
- 503 Service Unavailable — Retryable
- 5xx / Timeout — Retryable with same key/payload

## Security

- Server-side credentials only — intake tokens never exposed to frontend
- TLS verification enforced (`sslverify => true`)
- Redirects blocked (`redirection => 0`)
- Credential/PII redaction in error logs (tokens, emails, phones, URLs)
- CSRF nonce verification on all AJAX submissions
- Honeypot spam protection on all forms
- Input sanitization per WordPress standards
- Deterministic idempotency keys prevent duplicate processing

## Retry Logic

- `retry_submission()` dispatches once per call
- WP-Cron (hourly) retries failed/pending submissions (max 5 attempts)
- Retries always use the original payload + same idempotency key
- `IDEMPOTENCY_KEY_REUSED` is fatal — never retry
- `INTAKE_UNCONFIRMED` is retryable — retry with same key/payload

## Release Checklist

- [ ] All dispatcher tests pass (`php tests/dispatcher-test.php`)
- [ ] All CABMS Worker tests pass (`npm run test:workerd`)
- [ ] WordPress installation and activation verified
- [ ] Test connection returns HTTP 201
- [ ] Each form adapter tested against all three workspaces
- [ ] Duplicate prevention verified
- [ ] Retry recovery verified
- [ ] Error handling verified (401/403/409/413/422/429/503/5xx)
- [ ] PII/credential redaction verified in logs
- [ ] Plugin ZIP built and SHA-256 checksum recorded
- [ ] Git commit created on `feat/wordpress-integration`
- [ ] PR created to `dev` (do not merge without approval)

## Outstanding Acceptance Items

These items remain outstanding and do not block development:

- **Browser acceptance:** Antigravity browser testing against the Docker WordPress installation
- **Authenticated CABMS EnquiriesView:** Requires browser-based auth to the CABMS Worker
- **Concurrent retry testing:** Single-threaded retry verified; parallel not tested
- **Client-specific form integration:** Elementor Pro, Contact Form 7 and CCTV custom forms not installed in test WordPress; dispatcher logic verified via unit tests

## Credentials

Never commit real credentials to version control. Use `config.example.php` as a template and
create `config.php` with your actual values locally only.