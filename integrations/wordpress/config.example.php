<?php
/**
 * CABMS Connect v2.0.0 — Example Configuration
 *
 * COPY THIS FILE TO config.php AND FILL IN YOUR ACTUAL VALUES.
 * NEVER COMMIT REAL CREDENTIALS TO VERSION CONTROL.
 *
 * This file contains only example values. Replace all placeholder values
 * with your actual CABMS workspace credentials before deployment.
 */

return [

    // Active brand / workspace ID for this WordPress site
    // Options: 'solarcell', 'cctv', 'smart_home'
    'workspace_id' => 'solarcell',

    // CABMS API base URL (single endpoint for all workspaces)
    // Default: https://cabms.workers.dev/api/v1/public/enquiries
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',

    // X-Enquiry-Intake-Token per workspace (server-side credentials)
    // Obtain these from CABMS admin. Never expose to frontend.
    'intake_token_solarcell' => 'REPLACE_WITH_YOUR_SOLARCELL_TOKEN',
    'intake_token_smart_home' => 'REPLACE_WITH_YOUR_SMART_HOME_TOKEN',
    'intake_token_cctv' => 'REPLACE_WITH_YOUR_CCTV_TOKEN',

    // Legacy HMAC secret for Google Forms inbound webhook
    // Only required if using Google Forms → WordPress webhook path
    'webhook_secret' => 'REPLACE_WITH_YOUR_WEBHOOK_SECRET',

    // Feature flags
    'enable_relay' => true,
    'enable_email_backup' => true,

    // Staff notification emails (comma-separated, per-site)
    // Configure per-business to avoid cross-business PII disclosure
    'notification_emails' => 'REPLACE_WITH_YOUR_STAFF_EMAIL',
];