<?php
/** Focused isolated test for hourly retry-sweep registration recovery. */

define('ABSPATH', __DIR__ . '/../cabms-lead-relay/');
$GLOBALS['WP_CRON_EVENTS'] = array();
$GLOBALS['WP_CRON_FAIL'] = true;

function plugin_dir_path($file) { return dirname($file) . '/'; }
function plugin_dir_url($file) { return 'https://example.invalid/plugins/cabms/'; }
function register_activation_hook($file, $callback) {}
function register_deactivation_hook($file, $callback) {}
function add_action($hook, $callback) {}
function wp_next_scheduled($hook, $args = array()) {
    return $GLOBALS['WP_CRON_EVENTS'][$hook] ?? false;
}
function wp_schedule_event($timestamp, $recurrence, $hook, $args = array(), $wp_error = false) {
    if ($GLOBALS['WP_CRON_FAIL']) return false;
    $GLOBALS['WP_CRON_EVENTS'][$hook] = $timestamp;
    return true;
}

require __DIR__ . '/../cabms-lead-relay/cabms-lead-relay.php';

class WP01_Query_Probe {
    public $prefix = 'wp_';
    public $query_template = '';
    public $query_args = array();
    public function prepare($query, ...$args) {
        $this->query_template = $query;
        $this->query_args = $args;
        return $query;
    }
    public function get_results($query) { return array(); }
}
$wpdb = new WP01_Query_Probe();

function cron_assert($condition, $message) {
    if (!$condition) {
        fwrite(STDERR, "FAIL: {$message}\n");
        exit(1);
    }
    echo "PASS: {$message}\n";
}

cron_assert(cabms_lead_relay_ensure_retry_schedule() === false, 'scheduling failure is reported');
cron_assert(empty($GLOBALS['WP_CRON_EVENTS']), 'failed scheduling creates no phantom event');
$GLOBALS['WP_CRON_FAIL'] = false;
cron_assert(cabms_lead_relay_ensure_retry_schedule() === true, 'runtime recovery registers the missing sweep');
$event_count = count($GLOBALS['WP_CRON_EVENTS']);
cron_assert(cabms_lead_relay_ensure_retry_schedule() === true, 'an existing sweep is accepted without duplication');
cron_assert(count($GLOBALS['WP_CRON_EVENTS']) === $event_count, 'recovery is idempotent');
unset($GLOBALS['WP_CRON_EVENTS']['cabms_lead_relay_cron_retry']);
cron_assert(cabms_lead_relay_ensure_retry_schedule() === true, 'a lost event is restored on the next runtime check');

CABMS_Lead_DB::get_retryable_submissions(10, 'cctv');
$workspace_filter_pos = strpos($wpdb->query_template, 'WHERE workspace_id = %s');
$limit_pos = strpos($wpdb->query_template, 'LIMIT %d');
cron_assert($workspace_filter_pos !== false && $limit_pos !== false && $workspace_filter_pos < $limit_pos,
    'workspace restriction is applied in SQL before the retry limit');
cron_assert($wpdb->query_args === array('cctv', 10), 'retry query binds the configured workspace and bounded limit');
cron_assert(CABMS_Lead_DB::get_retryable_submissions(10, '') === array(), 'invalid workspace cannot trigger an unscoped retry sweep');
