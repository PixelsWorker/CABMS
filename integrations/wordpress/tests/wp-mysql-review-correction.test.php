<?php
/**
 * Real WordPress/MySQL regression for review correction SQL formats.
 *
 * Run from the workspace with the approved disposable WordPress container:
 *   Get-Content -Raw integrations/wordpress/tests/wp-mysql-review-correction.test.php |
 *     docker exec -i cabms-wp-test-wordpress php
 *
 * Uses one uniquely keyed synthetic row and removes that row and its audit
 * record in finally. No Worker request or external provider call is made.
 */

require '/var/www/html/wp-load.php';
require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-db.php';
require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-admin.php';
require_once '/var/www/html/wp-content/plugins/cabms-lead-relay/includes/class-cabms-lead-dispatcher.php';

function mysql_check($condition, $message) {
    if (!$condition) {
        fwrite(STDERR, "FAIL: {$message}\n");
        throw new RuntimeException($message);
    }
    echo "PASS: {$message}\n";
}

global $wpdb;
$original_site_options = get_option('cabms_lead_relay_settings', false);
$original_user_id = get_current_user_id();
$submission_id = 0;
$correction_id = 0;
$extra_ids = array();
$submission_table = CABMS_Lead_DB::get_table_name();
$audit_table = CABMS_Lead_DB::get_correction_table_name();
$idempotency_key = 'pr43_mysql_review_' . bin2hex(random_bytes(12));
$original_payload = array(
    'workspace_id' => 'smart_home',
    'customer_name' => 'Synthetic Review Contact',
    'email' => 'review@example.invalid',
    'phone' => '123',
    'service_requested' => 'Home security',
);
$original_json = wp_json_encode($original_payload);
$corrected_payload = $original_payload;
$corrected_payload['phone'] = '0412345678';
$corrected_json = wp_json_encode($corrected_payload);

try {
    mysql_check(CABMS_Lead_DB::ensure_schema(), 'WordPress plugin schema is available in MySQL');
    foreach (array($submission_table, $audit_table) as $transaction_table) {
        $table_status = $wpdb->get_row($wpdb->prepare('SHOW TABLE STATUS WHERE Name = %s', $transaction_table));
        mysql_check($table_status && strcasecmp((string) $table_status->Engine, 'InnoDB') === 0, 'Correction transaction table uses InnoDB: ' . $transaction_table);
    }
    $submission_id = CABMS_Lead_DB::insert_submission(
        $original_payload,
        $idempotency_key,
        $original_json,
        'review_required',
        'Synthetic review correction SQL regression.'
    );
    mysql_check(is_int($submission_id) && $submission_id > 0, 'Synthetic review row is stored in MySQL');
    $stale_id = CABMS_Lead_DB::insert_submission(
        $original_payload,
        'pr43_mysql_stale_workspace_' . bin2hex(random_bytes(12)),
        $original_json,
        'review_required',
        'Synthetic stale workspace consent regression.'
    );
    if (is_int($stale_id) && $stale_id > 0) $extra_ids[] = $stale_id;
    mysql_check(is_int($stale_id) && $stale_id > 0, 'Stale-consent fixture is stored');
    $stale_corrected = $corrected_payload;
    $stale_corrected_json = wp_json_encode($stale_corrected);
    mysql_check(CABMS_Lead_DB::append_review_correction(
        $stale_id, 1, wp_json_encode(array('phone')), hash('sha256', $original_json),
        $stale_corrected_json, hash('sha256', $stale_corrected_json), 'smart_home', 'cctv'
    ) === false, 'Stale displayed workspace is rejected at correction reservation');
    $stale_row = CABMS_Lead_DB::get_by_id($stale_id);
    mysql_check($stale_row && $stale_row->sync_status === 'review_required' && $stale_row->raw_payload === $original_json,
        'Stale workspace denial leaves original payload and review state unchanged');
    mysql_check((int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $audit_table WHERE submission_id = %d", $stale_id)) === 0,
        'Stale workspace denial appends no correction audit event');
    $previous_suppression = $wpdb->suppress_errors(true);
    $duplicate_insert = CABMS_Lead_DB::insert_submission($original_payload, $idempotency_key, $original_json, 'review_required', 'Duplicate replay');
    mysql_check($duplicate_insert === false, 'MySQL idempotency unique key rejects a duplicate insert');
    $duplicate_winner = CABMS_Lead_DB::get_by_idempotency_key($idempotency_key);
    mysql_check($duplicate_winner && (int) $duplicate_winner->id === $submission_id && $duplicate_winner->raw_payload === $original_json, 'Duplicate lookup recovers the original durable row and payload');
    $conflicting_payload = $original_payload;
    $conflicting_payload['customer_name'] = 'Conflicting Synthetic Contact';
    mysql_check(CABMS_Lead_DB::insert_submission($conflicting_payload, $idempotency_key, wp_json_encode($conflicting_payload), 'review_required') === false, 'Same key with changed payload cannot overwrite the durable row');
    $wpdb->suppress_errors($previous_suppression);
    $no_correction = CABMS_Lead_DB::get_latest_correction_result($submission_id);
    mysql_check($no_correction['status'] === 'none' && $no_correction['correction'] === null, 'Successful empty audit lookup is classified as no correction');

    $reservation_sql = '';
    $query_filter = function ($query) use (&$reservation_sql, $submission_table) {
        if (stripos($query, 'UPDATE') === 0
            && strpos($query, $submission_table) !== false
            && strpos($query, "SET sync_status = 'correction_in_progress'") !== false) {
            $reservation_sql = $query;
        }
        return $query;
    };
    add_filter('query', $query_filter, 10, 1);
    $correction_id = CABMS_Lead_DB::append_review_correction(
        $submission_id,
        1,
        wp_json_encode(array('phone')),
        hash('sha256', $original_json),
        $corrected_json,
        hash('sha256', $corrected_json),
        'smart_home', 'smart_home'
    );
    remove_filter('query', $query_filter, 10);
    mysql_check(is_int($correction_id) && $correction_id > 0, 'Correction reservation, audit insert, and activation succeed');
    mysql_check(strpos($reservation_sql, "AND workspace_id = 'smart_home'") !== false, 'MySQL reservation compares workspace_id as text, not a numeric coercion');
    mysql_check(strpos($reservation_sql, 'AND raw_payload =') !== false, 'MySQL reservation includes the original raw payload guard');
    mysql_check(strpos($reservation_sql, "AND 'smart_home' = 'smart_home'") !== false, 'MySQL reservation compares displayed expected workspace in its CAS');

    $row = CABMS_Lead_DB::get_by_id($submission_id);
    mysql_check($row && $row->sync_status === 'pending', 'Corrected row becomes pending for first dispatch');
    mysql_check($row && $row->workspace_id === 'smart_home', 'Workspace text comparison preserves the authorized workspace');
    mysql_check($row && $row->raw_payload === $original_json, 'Original submitted payload remains immutable');

    $audit = $wpdb->get_row($wpdb->prepare("SELECT * FROM $audit_table WHERE id = %d", $correction_id));
    mysql_check($audit && (int) $audit->submission_id === $submission_id, 'Append-only audit record is linked to the submission');
    mysql_check($audit && hash_equals(hash('sha256', $original_json), $audit->original_payload_sha256), 'Audit records the original payload hash');
    mysql_check($audit && hash_equals(hash('sha256', $corrected_json), $audit->corrected_payload_sha256), 'Audit records the corrected payload hash');
    mysql_check($audit && $audit->corrected_payload === $corrected_json, 'Audit retains the exact corrected dispatch snapshot');
    $latest_correction = CABMS_Lead_DB::get_latest_correction_result($submission_id);
    mysql_check($latest_correction['status'] === 'found' && $latest_correction['correction']->corrected_payload === $corrected_json, 'Existing correction snapshot is classified as found');

    update_option('cabms_lead_relay_settings', array('workspace_id' => 'solarcell'));
    wp_set_current_user(1);
    $review_fixture = (object) array('id' => 987654, 'workspace_id' => '', 'raw_payload' => $original_json);
    $render_form = new ReflectionMethod('CABMS_Lead_Admin', 'render_review_correction_form');
    $render_form->setAccessible(true);
    ob_start();
    $render_form->invoke(null, $review_fixture);
    $correction_form_html = ob_get_clean();
    mysql_check(strpos($correction_form_html, 'name="expected_workspace_id" value="solarcell"') !== false, 'Correction form records the displayed workspace consent');
    mysql_check(strpos($correction_form_html, 'name="cabms_review_nonce"') !== false, 'Correction form retains its nonce-protected admin action');

    $fail_correction_read = function ($query) use ($audit_table) {
        return stripos($query, 'SELECT') === 0 && strpos($query, $audit_table) !== false
            ? 'SELECT * FROM cabms_pr43_intentionally_missing_corrections WHERE submission_id = 0'
            : $query;
    };
    $previous_suppression = $wpdb->suppress_errors(true);
    add_filter('query', $fail_correction_read, 10, 1);
    $correction_read_failure = CABMS_Lead_DB::get_latest_correction_result($submission_id);
    remove_filter('query', $fail_correction_read, 10);
    $wpdb->suppress_errors($previous_suppression);
    mysql_check($correction_read_failure['status'] === 'error' && $correction_read_failure['correction'] === null, 'Audit query failure is distinguished from a successful empty read');

    $repeat = CABMS_Lead_DB::append_review_correction(
        $submission_id,
        1,
        wp_json_encode(array('phone')),
        hash('sha256', $original_json),
        $corrected_json,
        hash('sha256', $corrected_json),
        'smart_home', 'smart_home'
    );
    mysql_check($repeat === false, 'A corrected row cannot be corrected or queued a second time');

    $rollback_payload = $original_payload;
    $rollback_payload['customer_name'] = 'Synthetic Rollback Contact';
    $rollback_json = wp_json_encode($rollback_payload);
    $rollback_id = CABMS_Lead_DB::insert_submission(
        $rollback_payload,
        'pr43_mysql_rollback_' . bin2hex(random_bytes(12)),
        $rollback_json,
        'review_required',
        'Synthetic correction rollback regression.'
    );
    if (is_int($rollback_id) && $rollback_id > 0) $extra_ids[] = $rollback_id;
    mysql_check(is_int($rollback_id) && $rollback_id > 0, 'Rollback fixture is stored');
    $reject_audit_insert = function ($query) use ($audit_table) {
        return stripos($query, 'INSERT INTO') === 0 && strpos($query, $audit_table) !== false
            ? 'INSERT INTO cabms_pr43_intentionally_missing (id) VALUES (1)'
            : $query;
    };
    $previous_suppression = $wpdb->suppress_errors(true);
    add_filter('query', $reject_audit_insert, 10, 1);
    $rollback_result = CABMS_Lead_DB::append_review_correction(
        $rollback_id,
        1,
        wp_json_encode(array('phone')),
        hash('sha256', $rollback_json),
        $corrected_json,
        hash('sha256', $corrected_json),
        'smart_home', 'smart_home'
    );
    remove_filter('query', $reject_audit_insert, 10);
    $wpdb->suppress_errors($previous_suppression);
    mysql_check($rollback_result === false, 'Failed audit persistence rejects the correction');
    mysql_check(CABMS_Lead_DB::get_by_id($rollback_id)->sync_status === 'review_required', 'Audit failure rolls back the correction reservation');
    mysql_check((int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $audit_table WHERE submission_id = %d", $rollback_id)) === 0, 'Failed correction leaves no partial audit event');

    // WordPress wpdb automatically reconnects and retries the current SQL after
    // MySQL error 2006. Kill its session at the audit INSERT to verify that a
    // transaction is not accidentally resumed as independent autocommit writes.
    $reconnect_payload = $original_payload;
    $reconnect_payload['customer_name'] = 'Synthetic Reconnect Contact';
    $reconnect_json = wp_json_encode($reconnect_payload);
    $reconnect_id = CABMS_Lead_DB::insert_submission(
        $reconnect_payload,
        'pr43_mysql_reconnect_' . bin2hex(random_bytes(12)),
        $reconnect_json,
        'review_required',
        'Synthetic transaction reconnect regression.'
    );
    if (is_int($reconnect_id) && $reconnect_id > 0) $extra_ids[] = $reconnect_id;
    mysql_check(is_int($reconnect_id) && $reconnect_id > 0, 'Reconnect transaction fixture is stored');
    $control_host = DB_HOST;
    $control_port = (int) ini_get('mysqli.default_port');
    if (preg_match('/^([^:]+):(\d+)$/', DB_HOST, $host_parts)) {
        $control_host = $host_parts[1];
        $control_port = (int) $host_parts[2];
    }
    $control = mysqli_init();
    mysql_check($control && mysqli_real_connect($control, $control_host, DB_USER, DB_PASSWORD, DB_NAME, $control_port),
        'Second disposable MySQL connection is available for deterministic session interruption');
    $original_thread_id = mysqli_thread_id($wpdb->dbh);
    $reconnect_interruption_injected = false;
    $kill_transaction_connection = function ($query) use (&$reconnect_interruption_injected, $audit_table, $control, $original_thread_id) {
        if (!$reconnect_interruption_injected && stripos($query, 'INSERT INTO') === 0 && strpos($query, $audit_table) !== false) {
            $kill_result = mysqli_query($control, 'KILL CONNECTION ' . (int) $original_thread_id);
            if ($kill_result === false) {
                throw new RuntimeException('Could not interrupt the disposable transaction connection: ' . mysqli_error($control));
            }
            $reconnect_interruption_injected = true;
        }
        return $query;
    };
    $previous_suppression = $wpdb->suppress_errors(true);
    add_filter('query', $kill_transaction_connection, 10, 1);
    $reconnect_result = CABMS_Lead_DB::append_review_correction(
        $reconnect_id,
        1,
        wp_json_encode(array('phone')),
        hash('sha256', $reconnect_json),
        $corrected_json,
        hash('sha256', $corrected_json),
        'smart_home', 'smart_home'
    );
    remove_filter('query', $kill_transaction_connection, 10);
    $wpdb->suppress_errors($previous_suppression);
    $reconnect_row = CABMS_Lead_DB::get_by_id($reconnect_id);
    $reconnect_audit_count = (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $audit_table WHERE submission_id = %d", $reconnect_id));
    $reconnect_replay_observed = $reconnect_audit_count > 0;
    mysql_check($reconnect_interruption_injected,
        'Lost connection was injected immediately before the correction audit INSERT');
    mysql_check(!$reconnect_replay_observed,
        'wpdb reconnect replay was measured by durable audit state; observed replay=' . ($reconnect_replay_observed ? 'yes' : 'no'));
    mysql_check($reconnect_row && $reconnect_row->sync_status === 'review_required'
        && $reconnect_row->raw_payload === $reconnect_json && $reconnect_audit_count === 0,
        'Reconnect interruption leaves original review row and no orphan audit event; observed status='
            . ($reconnect_row->sync_status ?? 'missing') . ', audit_count=' . $reconnect_audit_count
            . ', return=' . var_export($reconnect_result, true));
    $commit_payload = $original_payload;
    $commit_payload['customer_name'] = 'Synthetic Ambiguous Commit Contact';
    $commit_json = wp_json_encode($commit_payload);
    $commit_id = CABMS_Lead_DB::insert_submission(
        $commit_payload,
        'pr43_mysql_commit_ack_' . bin2hex(random_bytes(12)),
        $commit_json,
        'review_required',
        'Synthetic ambiguous commit recovery regression.'
    );
    if (is_int($commit_id) && $commit_id > 0) $extra_ids[] = $commit_id;
    mysql_check(is_int($commit_id) && $commit_id > 0, 'Ambiguous-commit fixture is stored');
    $commit_control = mysqli_init();
    mysql_check($commit_control && mysqli_real_connect($commit_control, $control_host, DB_USER, DB_PASSWORD, DB_NAME, $control_port),
        'Second disposable MySQL connection is available for commit acknowledgment loss');
    $commit_connection = $wpdb->dbh;
    $commit_thread_id = mysqli_thread_id($commit_connection);
    $commit_landed = false;
    $commit_ack_lost = false;
    $ambiguous_commit_verification_observed = false;
    $lose_commit_acknowledgment = function ($query) use (&$commit_landed, &$commit_ack_lost, &$ambiguous_commit_verification_observed,
        $audit_table, $commit_control, $commit_connection, $commit_thread_id) {
        if (!$commit_ack_lost && strtoupper(trim($query)) === 'COMMIT') {
            $commit_landed = mysqli_query($commit_connection, 'COMMIT') !== false;
            if (!$commit_landed) {
                throw new RuntimeException('Could not commit the disposable transaction before injecting lost acknowledgment: ' . mysqli_error($commit_connection));
            }
            $kill_result = mysqli_query($commit_control, 'KILL CONNECTION ' . (int) $commit_thread_id);
            if ($kill_result === false) {
                throw new RuntimeException('Could not interrupt the committed disposable connection: ' . mysqli_error($commit_control));
            }
            $commit_ack_lost = true;
        } elseif ($commit_ack_lost && stripos($query, 'SELECT') === 0 && strpos($query, $audit_table) !== false) {
            $ambiguous_commit_verification_observed = true;
        }
        return $query;
    };
    add_filter('query', $lose_commit_acknowledgment, 10, 1);
    $ambiguous_result = CABMS_Lead_DB::append_review_correction(
        $commit_id,
        1,
        wp_json_encode(array('phone')),
        hash('sha256', $commit_json),
        $corrected_json,
        hash('sha256', $corrected_json),
        'smart_home', 'smart_home'
    );
    remove_filter('query', $lose_commit_acknowledgment, 10);
    $ambiguous_row = CABMS_Lead_DB::get_by_id($commit_id);
    $ambiguous_audit_count = (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $audit_table WHERE submission_id = %d", $commit_id));
    $ambiguous_audit = is_int($ambiguous_result) ? $wpdb->get_row($wpdb->prepare(
        "SELECT id, corrected_payload_sha256 FROM $audit_table WHERE id = %d AND submission_id = %d",
        $ambiguous_result,
        $commit_id
    )) : null;
    mysql_check($commit_landed && $commit_ack_lost && $ambiguous_commit_verification_observed,
        'COMMIT landed, its connection was killed, and the ambiguous-commit verification query ran');
    mysql_check(is_int($ambiguous_result) && $ambiguous_result > 0 && $ambiguous_row
        && $ambiguous_row->sync_status === 'pending' && $ambiguous_row->workspace_id === 'smart_home'
        && is_object($ambiguous_audit) && (int) $ambiguous_audit->id === $ambiguous_result
        && hash_equals(hash('sha256', $corrected_json), (string) $ambiguous_audit->corrected_payload_sha256)
        && $ambiguous_audit_count === 1,
        'Ambiguous commit recovery recognizes the exact committed row and matching single audit receipt');
    mysql_check(CABMS_Lead_DB::append_review_correction(
        $commit_id, 1, wp_json_encode(array('phone')), hash('sha256', $commit_json),
        $corrected_json, hash('sha256', $corrected_json), 'smart_home', 'smart_home'
    ) === false && (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $audit_table WHERE submission_id = %d", $commit_id)) === 1,
        'Ambiguous commit retry cannot append a duplicate audit event or report a false success');

    $blocked_payload = array('workspace_id' => '', 'customer_name' => 'Synthetic Blocked Contact', 'email' => 'blocked@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Security');
    $blocked_json = wp_json_encode($blocked_payload);
    $atomic_blocked_id = CABMS_Lead_DB::insert_submission($blocked_payload, 'pr43_mysql_atomic_blocked_' . bin2hex(random_bytes(12)), $blocked_json, 'configuration_blocked', 'Synthetic missing workspace configuration.');
    if (is_int($atomic_blocked_id) && $atomic_blocked_id > 0) $extra_ids[] = $atomic_blocked_id;
    mysql_check(is_int($atomic_blocked_id) && $atomic_blocked_id > 0, 'Configuration-blocked state can be stored with the original enquiry insert');
    mysql_check(CABMS_Lead_DB::get_by_id($atomic_blocked_id)->sync_status === 'configuration_blocked', 'Atomic blocked insert is visible without a follow-up status update');

    update_option('cabms_lead_relay_settings', array('workspace_id' => '', 'enable_relay' => false, 'enable_email_backup' => false));
    $blocked_process_result = CABMS_Lead_Dispatcher::process_lead(array(
        'customer_name' => 'Synthetic Misconfigured Contact', 'email' => 'misconfigured@example.invalid',
        'phone' => '0412345678', 'service_requested' => 'Security',
        'idempotency_key' => 'pr43_mysql_process_blocked_' . bin2hex(random_bytes(8)),
    ), 'synthetic_test', 'Atomic configuration-blocked insert', 'https://example.invalid/form');
    $process_blocked_row = CABMS_Lead_DB::get_by_id($blocked_process_result['submission_id']);
    $extra_ids[] = (int) $blocked_process_result['submission_id'];
    mysql_check(!empty($blocked_process_result['local_saved']) && $process_blocked_row->sync_status === 'configuration_blocked', 'Misconfigured submission is persisted blocked in its first insert');
    mysql_check(($blocked_process_result['delivery_status'] ?? '') === 'configuration_blocked', 'Misconfigured response reports the durable blocked state');

    update_option('cabms_lead_relay_settings', array(
        'workspace_id' => 'solarcell', 'enable_relay' => true, 'enable_email_backup' => false,
        'intake_token_solarcell' => 'synthetic-only-test-token',
        'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    ));
    $read_failure_payload = array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic Audit Read Failure', 'email' => 'audit@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Security');
    $read_failure_id = CABMS_Lead_DB::insert_submission($read_failure_payload, 'pr43_mysql_audit_read_' . bin2hex(random_bytes(8)), wp_json_encode($read_failure_payload));
    if (is_int($read_failure_id) && $read_failure_id > 0) $extra_ids[] = $read_failure_id;
    mysql_check(is_int($read_failure_id) && $read_failure_id > 0, 'Audit-read failure fixture is stored');
    $pre_http_calls = 0;
    $deny_remote = function ($pre, $args, $url) use (&$pre_http_calls) {
        $pre_http_calls++;
        return new WP_Error('unexpected_network', 'Network request must not be sent by the audit-read failure test.');
    };
    $allow_disposable_destination = function ($hosts) {
        $hosts = is_array($hosts) ? $hosts : array();
        $hosts[] = 'cabms.pixelsworker.workers.dev';
        return array_values(array_unique($hosts));
    };
    $fail_correction_read = function ($query) use ($audit_table) {
        return stripos($query, 'SELECT') === 0 && strpos($query, $audit_table) !== false
            ? 'SELECT * FROM cabms_pr43_intentionally_missing_corrections WHERE submission_id = 0'
            : $query;
    };
    $previous_suppression = $wpdb->suppress_errors(true);
    add_filter('pre_http_request', $deny_remote, 10, 3);
    add_filter('cabms_lead_relay_allowed_api_hosts', $allow_disposable_destination);
    add_filter('query', $fail_correction_read, 10, 1);
    $read_failure_retry = CABMS_Lead_Dispatcher::retry_submission($read_failure_id);
    remove_filter('query', $fail_correction_read, 10);
    remove_filter('cabms_lead_relay_allowed_api_hosts', $allow_disposable_destination);
    remove_filter('pre_http_request', $deny_remote, 10);
    $wpdb->suppress_errors($previous_suppression);
    $read_failure_row = CABMS_Lead_DB::get_by_id($read_failure_id);
    mysql_check(empty($read_failure_retry['success']) && empty($read_failure_retry['request_sent']), 'Correction read failure stops before a Worker request');
    mysql_check($read_failure_retry['error'] === 'Correction audit could not be read. No Worker request was sent; inspect the database and retry after recovery.', 'Correction read failure has a distinct actionable result');
    mysql_check(!empty($read_failure_retry['blocked']) && $read_failure_row->sync_status === 'configuration_blocked', 'Correction read failure is durably blocked before retry scheduling');
    mysql_check($pre_http_calls === 0 && empty($read_failure_row->dispatch_claim_token), 'Correction read failure acquires no dispatch claim and makes no HTTP request');

    $blocked_id = CABMS_Lead_DB::insert_submission($blocked_payload, 'pr43_mysql_blocked_' . bin2hex(random_bytes(12)), $blocked_json);
    if (is_int($blocked_id) && $blocked_id > 0) $extra_ids[] = $blocked_id;
    mysql_check(is_int($blocked_id) && $blocked_id > 0, 'Workspace-less blocked fixture is stored');
    mysql_check(CABMS_Lead_DB::mark_configuration_blocked($blocked_id, 'Synthetic missing workspace configuration.') === 1, 'Pending fixture transitions to configuration-blocked');
    mysql_check(!CABMS_Lead_DB::assign_blocked_submission_workspace($blocked_id, 'solarcell', 'cctv'), 'Stale workspace confirmation cannot rebind a blocked enquiry');
    mysql_check((string) CABMS_Lead_DB::get_by_id($blocked_id)->workspace_id === '', 'Rejected stale confirmation preserves the blank workspace');
    mysql_check(CABMS_Lead_DB::assign_blocked_submission_workspace($blocked_id, 'solarcell', 'solarcell') === true, 'Matching displayed workspace can be atomically assigned');
    $bound_blocked = CABMS_Lead_DB::get_by_id($blocked_id);
    mysql_check($bound_blocked && $bound_blocked->workspace_id === 'solarcell', 'Assigned workspace persists with the blocked row');
    mysql_check(json_decode($bound_blocked->raw_payload, true)['workspace_id'] === 'solarcell', 'Assigned workspace is added to the original dispatch snapshot');
    mysql_check(in_array($blocked_id, array_map(function ($row) { return (int) $row->id; }, CABMS_Lead_DB::get_retryable_submissions(100, 'solarcell')), true), 'Confirmed workspace assignment is recoverable by the hourly retry sweep');

    $audit_retry_payload = array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic Audit Retry', 'email' => 'audit-retry@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Security');
    $audit_retry_id = CABMS_Lead_DB::insert_submission($audit_retry_payload, 'pr43_mysql_audit_retry_' . bin2hex(random_bytes(12)), wp_json_encode($audit_retry_payload));
    if (is_int($audit_retry_id) && $audit_retry_id > 0) $extra_ids[] = $audit_retry_id;
    $audit_retry_claim = CABMS_Lead_DB::claim_submission($audit_retry_id);
    mysql_check(is_string($audit_retry_claim) && CABMS_Lead_DB::mark_failed($audit_retry_id, 503, 'Synthetic due retry', '', true, $audit_retry_claim) === 1,
        'Retry fixture records an HTTP failure under its current owner');
    $wpdb->update($submission_table, array('retry_after' => gmdate('Y-m-d H:i:s', time() - 1)), array('id' => $audit_retry_id), array('%s'), array('%d'));
    mysql_check(CABMS_Lead_DB::mark_configuration_blocked($audit_retry_id, 'Correction audit read failed.', 'retryable', 503) === 1,
        'Correction audit read failure can block a due retry with its recorded HTTP status');
    $audit_retry_row = CABMS_Lead_DB::get_by_id($audit_retry_id);
    mysql_check($audit_retry_row->sync_status === 'configuration_blocked' && (int) $audit_retry_row->http_status === 503
        && $audit_retry_row->retry_after === null, 'Audit-read block preserves diagnostics and clears automatic retry eligibility');
    mysql_check(!in_array($audit_retry_id, array_map(function ($row) { return (int) $row->id; }, CABMS_Lead_DB::get_retryable_submissions(100, 'solarcell')), true),
        'Audit-read blocked row is excluded from the hourly retry sweep');

    $receipt_payload = array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic Receipt Contact', 'email' => 'receipt@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Security');
    $receipt_id = CABMS_Lead_DB::insert_submission($receipt_payload, 'pr43_mysql_receipt_' . bin2hex(random_bytes(12)), wp_json_encode($receipt_payload));
    if (is_int($receipt_id) && $receipt_id > 0) $extra_ids[] = $receipt_id;
    mysql_check(is_int($receipt_id) && $receipt_id > 0, 'Receipt-preservation fixture is stored');
    $claim_token = 'pr43syntheticclaimtoken';
    $wpdb->update($submission_table, array(
        'sync_status' => 'dispatching', 'dispatch_claim_token' => $claim_token,
        'http_status' => 201, 'cabms_enquiry_id' => 'ENQ-PR43-SYNTHETIC',
        'updated_at' => gmdate('Y-m-d H:i:s', time() - 1500),
    ), array('id' => $receipt_id), array('%s', '%s', '%d', '%s', '%s'), array('%d'));
    mysql_check(CABMS_Lead_DB::claim_submission($receipt_id) === false, 'A stale receipt-bearing dispatch cannot be reclaimed');
    mysql_check(CABMS_Lead_DB::mark_failed($receipt_id, 503, 'synthetic late error', '', true, $claim_token) !== 1, 'Late failure cannot overwrite a stored persistence receipt');
    mysql_check(CABMS_Lead_DB::mark_synced($receipt_id, 200, 'ENQ-OVERWRITE', '', $claim_token) !== 1, 'Duplicate completion cannot overwrite an existing persistence receipt');
    $receipt_row = CABMS_Lead_DB::get_by_id($receipt_id);
    mysql_check($receipt_row && $receipt_row->cabms_enquiry_id === 'ENQ-PR43-SYNTHETIC' && (int) $receipt_row->http_status === 201, 'Existing Worker receipt remains intact');
    $eligible_id = CABMS_Lead_DB::insert_submission($receipt_payload, 'pr43_mysql_eligible_' . bin2hex(random_bytes(12)), wp_json_encode($receipt_payload));
    if (is_int($eligible_id) && $eligible_id > 0) $extra_ids[] = $eligible_id;
    mysql_check(is_int($eligible_id) && $eligible_id > 0, 'Eligible retry control fixture is stored');
    $eligible_ids = array_map(function ($row) { return (int) $row->id; }, CABMS_Lead_DB::get_retryable_submissions(100, 'solarcell'));
    mysql_check(in_array($eligible_id, $eligible_ids, true), 'Workspace-scoped retry sweep returns the eligible pending control row');
    mysql_check(!in_array($receipt_id, $eligible_ids, true), 'Receipt-bearing row is excluded while the eligible control proves the sweep ran');
    $wpdb->update($submission_table, array('sync_status' => 'correction_in_progress', 'dispatch_claim_token' => null,
        'updated_at' => gmdate('Y-m-d H:i:s', time() - CABMS_Lead_DB::REVIEW_CORRECTION_STALE_AFTER_SECONDS - 60)),
        array('id' => $receipt_id), array('%s', '%s', '%s'), array('%d'));
    mysql_check(CABMS_Lead_DB::recover_stale_review_correction($receipt_id) === false, 'Interrupted-correction recovery cannot unlock a receipt-bearing row');
    mysql_check(CABMS_Lead_DB::get_by_id($receipt_id)->sync_status === 'correction_in_progress', 'Receipt-bearing recovery row remains locked');

    $blocked_receipt_id = CABMS_Lead_DB::insert_submission($receipt_payload, 'pr43_mysql_blocked_receipt_' . bin2hex(random_bytes(12)), wp_json_encode($receipt_payload));
    if (is_int($blocked_receipt_id) && $blocked_receipt_id > 0) $extra_ids[] = $blocked_receipt_id;
    mysql_check(is_int($blocked_receipt_id) && $blocked_receipt_id > 0, 'Blocked-receipt fixture is stored');
    $wpdb->update($submission_table, array('http_status' => 201, 'cabms_enquiry_id' => 'ENQ-PR43-BLOCKED'), array('id' => $blocked_receipt_id), array('%d', '%s'), array('%d'));
    mysql_check(CABMS_Lead_DB::mark_configuration_blocked($blocked_receipt_id, 'late configuration error') !== 1, 'Configuration failure cannot overwrite a receipt-bearing row');
    mysql_check(CABMS_Lead_DB::get_by_id($blocked_receipt_id)->cabms_enquiry_id === 'ENQ-PR43-BLOCKED', 'Configuration-block attempt preserves the receipt');

    $claim_payload = array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic Claim Contact', 'email' => 'claim@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Security');
    $claim_id = CABMS_Lead_DB::insert_submission($claim_payload, 'pr43_mysql_claim_' . bin2hex(random_bytes(12)), wp_json_encode($claim_payload));
    if (is_int($claim_id) && $claim_id > 0) $extra_ids[] = $claim_id;
    mysql_check(is_int($claim_id) && $claim_id > 0, 'Atomic-claim fixture is stored');
    $first_token = CABMS_Lead_DB::claim_submission($claim_id);
    mysql_check(is_string($first_token) && $first_token !== '', 'First MySQL worker acquires dispatch claim');
    mysql_check(CABMS_Lead_DB::claim_submission($claim_id) === false, 'Concurrent MySQL worker cannot acquire a live claim');
    $wpdb->update($submission_table, array('updated_at' => gmdate('Y-m-d H:i:s', time() - 1500)), array('id' => $claim_id), array('%s'), array('%d'));
    $second_token = CABMS_Lead_DB::claim_submission($claim_id);
    mysql_check(is_string($second_token) && $second_token !== '' && $second_token !== $first_token, 'Expired claim is atomically reclaimed by a new owner');
    mysql_check(CABMS_Lead_DB::mark_failed($claim_id, 503, 'stale owner response', '', true, $first_token) !== 1, 'Stale owner cannot change the reclaimed row');
    mysql_check(CABMS_Lead_DB::mark_synced($claim_id, 201, 'ENQ-PR43-CLAIMED', '{}', $second_token) === 1, 'Current owner can persist the Worker receipt');
    $claim_row = CABMS_Lead_DB::get_by_id($claim_id);
    mysql_check($claim_row && $claim_row->sync_status === 'synced' && $claim_row->cabms_enquiry_id === 'ENQ-PR43-CLAIMED', 'Current owner status and receipt persist together');

    $retry_id = CABMS_Lead_DB::insert_submission($claim_payload, 'pr43_mysql_retry_' . bin2hex(random_bytes(12)), wp_json_encode($claim_payload));
    if (is_int($retry_id) && $retry_id > 0) $extra_ids[] = $retry_id;
    mysql_check(is_int($retry_id) && $retry_id > 0, 'Retryable-failure fixture is stored');
    $initial_retry_claim = CABMS_Lead_DB::claim_submission($retry_id);
    mysql_check(is_string($initial_retry_claim) && $initial_retry_claim !== '', 'Initial attempt acquires a MySQL claim');
    mysql_check(CABMS_Lead_DB::mark_failed($retry_id, 503, 'Synthetic retryable failure', '', true, $initial_retry_claim) === 1,
        'Current owner persists a retryable HTTP failure');
    $failed_retry_row = CABMS_Lead_DB::get_by_id($retry_id);
    mysql_check($failed_retry_row && $failed_retry_row->sync_status === 'retryable' && (int) $failed_retry_row->http_status === 503,
        'Retryable row retains its failure status while waiting for backoff');
    $wpdb->update($submission_table, array('retry_after' => gmdate('Y-m-d H:i:s', time() - 1)),
        array('id' => $retry_id), array('%s'), array('%d'));
    $retry_sweep = CABMS_Lead_DB::get_retryable_submissions(100, 'solarcell');
    mysql_check(in_array($retry_id, array_map(function ($row) { return (int) $row->id; }, $retry_sweep), true),
        'Due retryable row with recorded HTTP status is returned by the retry sweep');
    $retry_claim = CABMS_Lead_DB::claim_submission($retry_id);
    mysql_check(is_string($retry_claim) && $retry_claim !== '', 'Due retryable row with recorded HTTP status is atomically claimed');
    $claimed_retry_row = CABMS_Lead_DB::get_by_id($retry_id);
    mysql_check($claimed_retry_row && $claimed_retry_row->sync_status === 'dispatching'
        && $claimed_retry_row->http_status === null && hash_equals((string) $claimed_retry_row->dispatch_claim_token, $retry_claim),
        'Retry claim atomically clears the prior status and records its owner');
    mysql_check(CABMS_Lead_DB::mark_synced($retry_id, 201, 'ENQ-PR43-RETRY', '{}', $retry_claim) === 1,
        'Retry owner can persist successful completion after status reset');
    $completed_retry_row = CABMS_Lead_DB::get_by_id($retry_id);
    mysql_check($completed_retry_row && $completed_retry_row->sync_status === 'synced'
        && (int) $completed_retry_row->http_status === 201 && $completed_retry_row->cabms_enquiry_id === 'ENQ-PR43-RETRY',
        'Retry success persists its new status and Worker receipt');
    mysql_check(CABMS_Lead_DB::claim_submission($retry_id) === false, 'Retry success receipt prevents another claim');
    $completed_retry_sweep = CABMS_Lead_DB::get_retryable_submissions(100, 'solarcell');
    mysql_check(!in_array($retry_id, array_map(function ($row) { return (int) $row->id; }, $completed_retry_sweep), true),
        'Retry success receipt excludes the row from future sweeps');
} finally {
    wp_set_current_user($original_user_id);
    if (isset($control) && $control instanceof mysqli) {
        mysqli_close($control);
    }
    if (isset($commit_control) && $commit_control instanceof mysqli) {
        mysqli_close($commit_control);
    }
    foreach ($extra_ids as $extra_id) {
        $wpdb->delete($audit_table, array('submission_id' => $extra_id), array('%d'));
        $wpdb->delete($submission_table, array('id' => $extra_id), array('%d'));
    }
    if ($submission_id > 0) {
        $wpdb->delete($audit_table, array('submission_id' => $submission_id), array('%d'));
        $wpdb->delete($submission_table, array('id' => $submission_id), array('%d'));
    }
    if ($original_site_options === false) {
        delete_option('cabms_lead_relay_settings');
    } else {
        update_option('cabms_lead_relay_settings', $original_site_options);
    }
}
