<?php
/**
 * Plugin Name: CABMS Connect
 * Plugin URI: https://github.com/PixelsWorker/CABMS
 * Description: Captures contact & quote form leads from Elementor Pro, Contact Form 7, custom forms, and Google Forms, logs them locally, and securely dispatches them to the CABMS Cloudflare Worker API via X-Enquiry-Intake-Token authentication.
 * Version: 2.1.0-dev.20261214.1
 * Author: PixelsWorker / CABMS Team
 * License: GPLv2 or later
 * Text Domain: cabms-lead-relay
 */

if (!defined('ABSPATH')) {
    exit;
}

define('CABMS_LEAD_RELAY_VERSION', '2.1.0-dev.20261214.1');
define('CABMS_LEAD_RELAY_PATH', plugin_dir_path(__FILE__));
define('CABMS_LEAD_RELAY_URL', plugin_dir_url(__FILE__));

// Require Core Classes
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-lead-db.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-lead-dispatcher.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-form-mapping.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-form-hooks.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-rest-api.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-lead-admin.php';
require_once CABMS_LEAD_RELAY_PATH . 'includes/class-cabms-lead-updates.php';

/**
 * Plugin Activation
 */
register_activation_hook(__FILE__, 'cabms_lead_relay_activate');
function cabms_lead_relay_activate() {
    // 1. Create or update the versioned local submissions schema
    CABMS_Lead_DB::ensure_schema();
    cabms_lead_relay_ensure_retry_schedule();
}

/**
 * Restore the periodic retry sweep if activation scheduling failed or WordPress
 * later lost the event. A scheduled event is only an execution opportunity.
 */
function cabms_lead_relay_ensure_retry_schedule() {
    if (!function_exists('wp_next_scheduled') || !function_exists('wp_schedule_event')) return false;
    if (wp_next_scheduled('cabms_lead_relay_cron_retry')) return true;
    $scheduled = wp_schedule_event(time() + 300, 'hourly', 'cabms_lead_relay_cron_retry');
    if ($scheduled !== true) return false;
    return (bool) wp_next_scheduled('cabms_lead_relay_cron_retry');
}

/**
 * Plugin Deactivation
 */
register_deactivation_hook(__FILE__, 'cabms_lead_relay_deactivate');
function cabms_lead_relay_deactivate() {
    // Clear scheduled cron job
    wp_clear_scheduled_hook('cabms_lead_relay_cron_retry');
}

/**
 * Initialize Plugin Components
 */
function cabms_lead_relay_init() {
    // Plugin updates do not run the activation hook. Upgrade legacy tables
    // before registering any queue-facing components or processing retries.
    CABMS_Lead_DB::ensure_schema();
    cabms_lead_relay_ensure_retry_schedule();
    CABMS_Form_Hooks::init();
    CABMS_REST_API::init();
    CABMS_Lead_Relay_Updates::init();
    if (is_admin()) {
        CABMS_Lead_Admin::init();
    }
}
add_action('plugins_loaded', 'cabms_lead_relay_init');

/**
 * Scheduled Cron Retry Handler
 * Attempts re-dispatch of up to 10 pending/failed submissions
 */
add_action('cabms_lead_relay_cron_retry', 'cabms_run_scheduled_retries');
add_action('cabms_lead_relay_dispatch_submission', 'cabms_dispatch_scheduled_submission');
function cabms_dispatch_scheduled_submission($submission_id) {
    CABMS_Lead_Dispatcher::retry_submission((int) $submission_id);
}

function cabms_run_scheduled_retries() {
    $workspace_id = CABMS_Lead_Dispatcher::get_configured_workspace_id();
    if ($workspace_id === '') return;
    // Filter by this site's workspace in SQL before LIMIT so rows from another
    // workspace cannot starve this site's bounded retry sweep.
    $retryable = CABMS_Lead_DB::get_retryable_submissions(10, $workspace_id);
    if (empty($retryable)) {
        return;
    }

    foreach ($retryable as $sub) {
        CABMS_Lead_Dispatcher::retry_submission($sub->id);
    }
}
