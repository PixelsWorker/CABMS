# CABMS WordPress Integration

This directory contains the CABMS Connect WordPress plugin and its development tooling.

## Directory Layout

```
integrations/wordpress/
├── cabms-lead-relay/          Installable plugin (production-ready)
│   ├── cabms-lead-relay.php   Main plugin file
│   ├── google-forms-relay.gs  Google Apps Script relay
│   ├── README.md              Plugin documentation
│   ├── assets/css/            Shortcode form styling
│   └── includes/              Core PHP classes
├── tests/                     Automated tests and PHP test harness
│   ├── dispatcher-test.php    Standalone dispatcher test harness
│   └── fixtures/              Synthetic test data only
├── docker/                    Reusable WordPress/MySQL test environment
│   ├── docker-compose.yml
│   ├── Dockerfile.wordpress
│   └── init-mysql/
├── scripts/                   Build and packaging
│   └── package-plugin.sh      Creates installable plugin ZIP
├── config.example.php         Example settings (no real credentials)
└── DEVELOPMENT.md             Development, testing and release instructions
```

## Plugin Installation

1. Copy `cabms-lead-relay/` to `wp-content/plugins/` on your WordPress site.
2. Activate **CABMS Connect** in the WordPress admin.
3. Configure the three `X-Enquiry-Intake-Token` values in **CABMS Connect > Settings**.
4. Set the **CABMS API Base URL** (default: `https://cabms.workers.dev/api/v1/public/enquiries`).
5. Configure per-site staff notification emails.
6. Run the disposable test lead only after the owner approves the exact synthetic payload, workspace, and destination; otherwise leave it unused.

## Development Testing

1. Start the test environment:
   ```bash
   cd integrations/wordpress/docker
   docker-compose up -d
   ```
2. Configure WordPress via `http://localhost:8090/wp-admin/`.
3. Install and activate the plugin from `cabms-lead-relay/`.
4. Configure test intake tokens in the plugin settings.
5. Run the dispatcher tests:
   ```bash
   php tests/dispatcher-test.php
   ```
6. Run CABMS Worker tests (requires Wrangler):
   ```bash
   CABMS_DISPOSABLE_D1_TEST=1 npm run test:workerd
   npx tsx --test tests/workerd/wp05_intake_identity.test.ts
   ```

## Building the Installable ZIP

```bash
cd integrations/wordpress/scripts
bash package-plugin.sh
```

Output: `cabms-lead-relay.zip` with SHA-256 checksum.

## Important

- **This is not yet finally accepted.** Browser acceptance, concurrency testing and client-specific form integration remain outstanding.
- Do not use production credentials in the test environment.
- Do not send real customer emails during testing.
- Keep the plugin directory installable; test infrastructure lives outside it.