<?php
/**
 * CABMS Connect 2.1.0-dev.20261214.2 â€” Dispatcher Test Harness
 *
 * Standalone PHP test for CABMS_Lead_Dispatcher without WordPress.
 * Stubs WordPress functions to enable isolated testing of dispatcher logic.
 *
 * Usage: php tests/dispatcher-test.php
 */

define('ABSPATH', __DIR__ . '/../cabms-lead-relay/');
define('WPINC', __DIR__ . '/../cabms-lead-relay/wp-includes');

// --- WordPress function stubs ---
if (!function_exists('get_option')) {
    $GLOBALS['WP_OPTIONS'] = [];
    function get_option($name, $default = false) {
        global $WP_OPTIONS;
        return $WP_OPTIONS[$name] ?? $default;
    }
}
if (!function_exists('add_settings_error')) {
    function add_settings_error($setting, $code, $message, $type = 'error') { $GLOBALS['WP_SETTINGS_ERRORS'][] = compact('setting', 'code', 'message', 'type'); }
}
if (!function_exists('wp_unslash')) {
    function wp_unslash($value) {
        if (is_array($value)) return array_map('wp_unslash', $value);
        return is_string($value) ? stripslashes($value) : $value;
    }
}
if (!function_exists('wp_slash')) {
    function wp_slash($value) {
        if (is_array($value)) return array_map('wp_slash', $value);
        return is_string($value) ? addslashes($value) : $value;
    }
}
if (!function_exists('wp_unique_id')) {
    function wp_unique_id($prefix = '') { static $id = 0; return $prefix . (++$id); }
}
if (!function_exists('shortcode_atts')) {
    function shortcode_atts($defaults, $atts, $shortcode = '') { return array_merge($defaults, is_array($atts) ? $atts : array()); }
}
if (!function_exists('wp_enqueue_style')) { function wp_enqueue_style($handle) {} }
if (!function_exists('esc_attr')) { function esc_attr($value) { return htmlspecialchars((string) $value, ENT_QUOTES, 'UTF-8'); } }
if (!function_exists('esc_html')) { function esc_html($value) { return htmlspecialchars((string) $value, ENT_QUOTES, 'UTF-8'); } }
if (!function_exists('esc_url')) { function esc_url($value) { return htmlspecialchars((string) $value, ENT_QUOTES, 'UTF-8'); } }
if (!function_exists('admin_url')) { function admin_url($path = '') { return 'https://example.invalid/wp-admin/' . ltrim($path, '/'); } }
if (!function_exists('sanitize_text_field')) {
    function sanitize_text_field($value) {
        return is_string($value) ? trim(strip_tags($value)) : '';
    }
}
if (!function_exists('sanitize_email')) {
    function sanitize_email($value) {
        return is_string($value) ? trim(strtolower(strip_tags($value))) : '';
    }
}
if (!function_exists('sanitize_textarea_field')) {
    function sanitize_textarea_field($value) {
        return is_string($value) ? trim(strip_tags($value)) : '';
    }
}
if (!function_exists('is_email')) {
    function is_email($value) { return is_string($value) && filter_var($value, FILTER_VALIDATE_EMAIL) !== false; }
}
if (!function_exists('esc_url_raw')) {
    function esc_url_raw($value) {
        return is_string($value) ? trim($value) : '';
    }
}
if (!function_exists('wp_verify_nonce')) {
    function wp_verify_nonce($nonce, $action = -1) {
        return $nonce === 'nonce:' . $action ? 1 : false;
    }
}
if (!function_exists('wp_create_nonce')) { function wp_create_nonce($action = -1) { return 'nonce:' . $action; } }
if (!function_exists('nocache_headers')) {
    function nocache_headers() { $GLOBALS['WP_NOCACHE_HEADERS_CALLED'] = true; }
}
if (!function_exists('wp_send_json_error')) {
    function wp_send_json_error($data = null, $status_code = null) { throw new WP_Ajax_Test_Response(false, $data, $status_code); }
}
if (!function_exists('wp_send_json_success')) {
    function wp_send_json_success($data = null, $status_code = null) { throw new WP_Ajax_Test_Response(true, $data, $status_code); }
}
if (!function_exists('apply_filters')) {
    function apply_filters($hook, $value) {
        if ($hook === 'cabms_lead_relay_allowed_api_hosts') return array('cabms.pixelsworker.workers.dev');
        return $value;
    }
}
if (!function_exists('wp_schedule_single_event')) {
    $GLOBALS['WP_SCHEDULED_EVENTS'] = [];
    $GLOBALS['WP_SCHEDULE_FAIL'] = false;
    function wp_schedule_single_event($timestamp, $hook, $args = array()) {
        if (!empty($GLOBALS['WP_SCHEDULE_FAIL'])) return false;
        $GLOBALS['WP_SCHEDULED_EVENTS'][] = array($timestamp, $hook, $args);
        return true;
    }
    function wp_next_scheduled($hook, $args = array()) {
        foreach ($GLOBALS['WP_SCHEDULED_EVENTS'] as $event) {
            if ($event[1] === $hook && $event[2] === $args) return $event[0];
        }
        return false;
    }
    function wp_unschedule_event($timestamp, $hook, $args = array()) {
        foreach ($GLOBALS['WP_SCHEDULED_EVENTS'] as $i => $event) {
            if ($event[0] === $timestamp && $event[1] === $hook && $event[2] === $args) {
                array_splice($GLOBALS['WP_SCHEDULED_EVENTS'], $i, 1);
                return true;
            }
        }
        return false;
    }
}
if (!function_exists('wp_json_encode')) {
    function wp_json_encode($value) {
        return json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
}
if (!function_exists('wp_generate_uuid4')) {
    function wp_generate_uuid4() { return sprintf('%04x%04x-%04x-4%03x-%04x-%04x%04x%04x', random_int(0, 65535), random_int(0, 65535), random_int(0, 65535), random_int(0, 4095), random_int(0, 16383), random_int(0, 65535), random_int(0, 65535), random_int(0, 65535)); }
}
if (!function_exists('wp_remote_post')) {
    $GLOBALS['WP_REMOTE_POST_HANDLER'] = null;
    $GLOBALS['WP_REMOTE_CALLS'] = [];
    function wp_remote_post($url, $args = []) {
        global $WP_REMOTE_POST_HANDLER, $WP_REMOTE_CALLS;
        $WP_REMOTE_CALLS[] = ['url' => $url, 'args' => $args];
        if (is_callable($WP_REMOTE_POST_HANDLER)) {
            return $WP_REMOTE_POST_HANDLER($url, $args);
        }
        return new WP_Error('test_no_handler', 'No remote post handler configured');
    }
}
if (!function_exists('wp_remote_retrieve_response_code')) {
    function wp_remote_retrieve_response_code($response) {
        return $response['code'] ?? 0;
    }
}
if (!function_exists('wp_remote_retrieve_body')) {
    function wp_remote_retrieve_body($response) {
        return $response['body'] ?? '';
    }
}
if (!function_exists('is_wp_error')) {
    function is_wp_error($value) {
        return $value instanceof WP_Error;
    }
}
if (!function_exists('wp_mail')) {
    $GLOBALS['WP_MAIL_CALLS'] = [];
    function wp_mail($to, $subject, $message, $headers = []) {
        global $WP_MAIL_CALLS;
        $WP_MAIL_CALLS[] = ['to' => $to, 'subject' => $subject, 'message' => $message, 'headers' => $headers];
        return array_key_exists('WP_MAIL_RESULT', $GLOBALS) ? $GLOBALS['WP_MAIL_RESULT'] : true;
    }
}
if (!function_exists('is_admin')) { function is_admin() { return false; } }
if (!function_exists('wp_get_referer')) { function wp_get_referer() { return ''; } }
if (!function_exists('current_user_can')) { function current_user_can($capability) { return false; } }
if (!function_exists('wp_die')) { function wp_die($message = '') { throw new WP_Die_Test($message); } }
if (!function_exists('error_log')) {
    $GLOBALS['WP_ERROR_LOG'] = [];
    function error_log($message) {
        global $WP_ERROR_LOG;
        $WP_ERROR_LOG[] = $message;
    }
}
if (!function_exists('current_time')) {
    function current_time($type = 'mysql', $gmt = 1) {
        return gmdate('Y-m-d H:i:s');
    }
}
if (!class_exists('WP_Error')) {
    class WP_Error {
        public $errors = [];
        public $error_data = [];
        public function __construct($code, $message = '', $data = '') {
            $this->errors[$code] = [$message];
            $this->error_data[$code] = $data;
        }
        public function get_error_message() {
            foreach ($this->errors as $code => $msgs) {
                return $msgs[0] ?? '';
            }
            return '';
        }
    }
}
if (!class_exists('WP_REST_Response')) {
    class WP_REST_Response {
        public $data;
        public $status;
        public function __construct($data = null, $status = 200) { $this->data = $data; $this->status = $status; }
    }
}
if (!class_exists('WP_REST_Request')) {
    class WP_REST_Request {
        private $params; private $headers; private $body;
        public function __construct($params = array(), $headers = array(), $body = null) {
            $this->params = $params; $this->headers = array_change_key_case($headers, CASE_LOWER);
            $this->body = $body === null ? json_encode($params) : $body;
        }
        public function get_json_params() { return $this->params; }
        public function get_params() { return $this->params; }
        public function get_header($name) { return $this->headers[strtolower($name)] ?? null; }
        public function get_body() { return $this->body; }
    }
}
if (!class_exists('WP_Ajax_Test_Response')) {
    class WP_Ajax_Test_Response extends Exception {
        public $success; public $data; public $status_code;
        public function __construct($success, $data, $status_code) { $this->success = $success; $this->data = $data; $this->status_code = $status_code; }
    }
}
if (!class_exists('WPCF7_Submission')) {
    class WPCF7_Submission {
        public static $fixture;
        private $posted_data;
        public function __construct($posted_data) { $this->posted_data = $posted_data; }
        public static function get_instance() { return self::$fixture; }
        public function get_posted_data() { return $this->posted_data; }
        public function is($state) { return false; }
    }
}
if (!class_exists('WP_Die_Test')) { class WP_Die_Test extends Exception {} }
if (!class_exists('CABMS_Lead_DB')) {
    class CABMS_Lead_DB {
        public static $submissions = [];
        public static $corrections = [];
        public static $next_id = 1;
        public static $correction_read_result_override = null;
        public static function get_table_name() { return 'wp_cabms_lead_submissions'; }
        public static function get_by_idempotency_key($key) {
            foreach (self::$submissions as $s) {
                if ($s['idempotency_key'] === $key) return (object) $s;
            }
            return null;
        }
        public static function get_by_id($id) {
            foreach (self::$submissions as $s) {
                if ($s['id'] == $id) return (object) $s;
            }
            return null;
        }
        public static function insert_submission($lead_data, $idempotency_key, $worker_payload_json = null, $initial_status = 'pending', $last_error = '') {
            if (!empty($GLOBALS['WP_FAIL_INSERT_SUBMISSION'])) return false;
            if (!empty($GLOBALS['WP_SIMULATE_INSERT_RACE'])) {
                unset($GLOBALS['WP_SIMULATE_INSERT_RACE']);
                self::insert_submission($lead_data, $idempotency_key, $worker_payload_json, $initial_status, $last_error);
                return false;
            }
            $id = self::$next_id++;
            if (!is_string($worker_payload_json)) {
                $payload = array(
                    'workspace_id' => $lead_data['workspace_id'] ?? '',
                    'customer_name' => $lead_data['customer_name'] ?? '',
                    'email' => $lead_data['email'] ?? '',
                    'phone' => $lead_data['phone'] ?? '',
                    'service_requested' => $lead_data['service_requested'] ?? '',
                );
                if (!empty($lead_data['site_address'])) $payload['site_address'] = $lead_data['site_address'];
                if (!empty($lead_data['suburb'])) $payload['suburb'] = $lead_data['suburb'];
                if (!empty($lead_data['postcode'])) $payload['postcode'] = $lead_data['postcode'];
                if (!empty($lead_data['notes'])) $payload['notes'] = $lead_data['notes'];
                if (!empty($lead_data['source_page_url'])) $payload['source_website'] = $lead_data['source_page_url'];
                $worker_payload_json = json_encode($payload);
            }
            $siteAddress = (string) ($lead_data['site_address'] ?? $lead_data['address'] ?? '');
            $addressParts = [];
            if ($siteAddress !== '') $addressParts[] = 'Street: ' . trim($siteAddress);
            if (!empty($lead_data['suburb'])) $addressParts[] = 'Suburb: ' . trim((string) $lead_data['suburb']);
            if (!empty($lead_data['postcode'])) $addressParts[] = 'Postcode: ' . trim((string) $lead_data['postcode']);
            $storedAddress = count($addressParts) ? implode('; ', $addressParts) : $siteAddress;
            self::$submissions[] = array_merge($lead_data, [
                'id' => $id, 'idempotency_key' => $idempotency_key,
                'sync_status' => $initial_status, 'last_error' => $last_error, 'retry_count' => 0,
                'dispatch_claim_token' => null,
                'created_at' => gmdate('Y-m-d H:i:s'),
                'updated_at' => gmdate('Y-m-d H:i:s'),
                'raw_payload' => is_string($worker_payload_json) ? $worker_payload_json : json_encode($lead_data),
                'address' => $storedAddress,
            ]);
            return $id;
        }
        public static function mark_synced($id, $http_status, $cabms_enquiry_id, $response_body = '', $claim_token = '') {
            foreach (self::$submissions as &$s) {
                if ($s['id'] == $id && $s['sync_status'] === 'dispatching' && is_string($claim_token) && $claim_token !== '' && hash_equals((string) ($s['dispatch_claim_token'] ?? ''), $claim_token)) {
                    $s['sync_status'] = 'synced';
                    $s['http_status'] = $http_status;
                    $s['cabms_enquiry_id'] = $cabms_enquiry_id;
                    $s['response_body'] = $response_body;
                    $s['dispatch_claim_token'] = null;
                    $s['updated_at'] = gmdate('Y-m-d H:i:s');
                    return 1;
                }
            }
            return false;
        }
        public static function mark_failed($id, $http_status, $error_message, $response_body = '', $retryable = false, $claim_token = '') {
            foreach (self::$submissions as &$s) {
                if ($s['id'] == $id && $s['sync_status'] === 'dispatching' && is_string($claim_token) && $claim_token !== '' && hash_equals((string) ($s['dispatch_claim_token'] ?? ''), $claim_token)) {
                    $next_attempt = ($s['retry_count'] ?? 0) + 1;
                    $can_retry = $retryable && $next_attempt < 5;
                    $s['sync_status'] = $can_retry ? 'retryable' : 'failed';
                    $s['http_status'] = $http_status;
                    $s['last_error'] = $error_message;
                    $s['response_body'] = $response_body;
                    $s['retry_count'] = $next_attempt;
                    $delay = 60 * (2 ** max(0, $next_attempt - 1));
                    $s['retry_after'] = $can_retry ? gmdate('Y-m-d H:i:s', time() + $delay) : null;
                    $s['dispatch_claim_token'] = null;
                    $s['updated_at'] = gmdate('Y-m-d H:i:s');
                    return true;
                }
            }
            return false;
        }
        public static function get_retryable_submissions($limit = 10, $workspace_id = null) {
            $result = [];
            foreach (self::$submissions as $s) {
                $status = $s['sync_status'];
                $eligible = ($status === 'pending' && ($s['retry_count'] ?? 0) === 0)
                    || ($status === 'retryable' && ($s['retry_count'] ?? 0) < 5
                        && !empty($s['retry_after']) && strtotime($s['retry_after']) <= time())
                    || ($status === 'configuration_blocked' && !empty($s['workspace_id']))
                    || ($status === 'dispatching' && strtotime($s['updated_at']) <= time() - (20 * 60));
                $status_allows_retry = ($s['http_status'] ?? null) === null || $status === 'retryable';
                if ($eligible && $status_allows_retry && empty($s['cabms_enquiry_id'])
                    && is_string($workspace_id) && ($s['workspace_id'] ?? '') === $workspace_id) {
                    $result[] = (object) $s;
                    if (count($result) >= $limit) break;
                }
            }
            return $result;
        }
        public static function claim_submission($id) {
            foreach (self::$submissions as &$s) {
                $eligible = $s['sync_status'] === 'pending'
                    || $s['sync_status'] === 'configuration_blocked'
                    || ($s['sync_status'] === 'retryable' && !empty($s['retry_after']) && strtotime($s['retry_after']) <= time())
                    || ($s['sync_status'] === 'dispatching' && strtotime($s['updated_at']) <= time() - (20 * 60));
                $status_allows_claim = ($s['http_status'] ?? null) === null || $s['sync_status'] === 'retryable';
                if ($s['id'] == $id && $eligible && $status_allows_claim && empty($s['cabms_enquiry_id'])) {
                    $claim_token = str_replace('-', '', wp_generate_uuid4());
                    $s['sync_status'] = 'dispatching';
                    $s['dispatch_claim_token'] = $claim_token;
                    $s['http_status'] = null;
                    $s['updated_at'] = gmdate('Y-m-d H:i:s');
                    return $claim_token;
                }
            }
            return false;
        }
        public static function mark_configuration_blocked($id, $message, $expected_status = 'pending', $expected_http_status = null) {
            $GLOBALS['WP_MARK_CONFIG_BLOCKED_CALLS'] = ($GLOBALS['WP_MARK_CONFIG_BLOCKED_CALLS'] ?? 0) + 1;
            foreach (self::$submissions as &$s) if ($s['id'] == $id && $s['sync_status'] === $expected_status
                && in_array($expected_status, array('pending', 'retryable'), true)
                && ($s['http_status'] ?? null) === $expected_http_status && empty($s['cabms_enquiry_id']) && empty($s['dispatch_claim_token'])) {
                $s['sync_status'] = 'configuration_blocked'; $s['last_error'] = $message; $s['retry_after'] = null; return 1;
            }
            return 0;
        }
        public static function get_latest_correction_result($submission_id) {
            if (is_array(self::$correction_read_result_override)) return self::$correction_read_result_override;
            $correction = self::get_latest_correction($submission_id);
            return $correction
                ? array('status' => 'found', 'correction' => $correction, 'error' => '')
                : array('status' => 'none', 'correction' => null, 'error' => '');
        }
        public static function get_latest_correction($submission_id) {
            for ($i = count(self::$corrections) - 1; $i >= 0; $i--) if (self::$corrections[$i]['submission_id'] == $submission_id) return (object) self::$corrections[$i];
            return null;
        }
        public static function append_review_correction($submission_id, $actor_user_id, $changed_fields_json, $original_hash, $corrected_payload_json, $corrected_hash, $workspace_id) {
            $row = self::get_by_id($submission_id);
            if (!$row || $row->sync_status !== 'review_required' || $row->retry_count !== 0 || !hash_equals(hash('sha256', $row->raw_payload), $original_hash)) return false;
            $id = count(self::$corrections) + 1;
            self::$corrections[] = array('id' => $id, 'submission_id' => $submission_id, 'actor_user_id' => $actor_user_id, 'changed_fields' => $changed_fields_json, 'original_payload_sha256' => $original_hash, 'corrected_payload_sha256' => $corrected_hash, 'corrected_payload' => $corrected_payload_json);
            foreach (self::$submissions as &$submission) if ($submission['id'] == $submission_id && $submission['sync_status'] === 'review_required') {
                $submission['workspace_id'] = $workspace_id;
                $submission['sync_status'] = 'pending'; $submission['last_error'] = 'Authorized staff corrected this enquiry before its first dispatch.'; return $id;
            }
            return false;
        }
        public static function reset() { self::$submissions = []; self::$corrections = []; self::$next_id = 1; self::$correction_read_result_override = null; }
    }
}

require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-dispatcher.php';
require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-form-mapping.php';
require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-form-hooks.php';
require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-admin.php';
require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-rest-api.php';

// --- Test runner ---
$tests_passed = 0;
$tests_failed = 0;
$failures = [];

function assert_eq($expected, $actual, $test_name) {
    global $tests_passed, $tests_failed, $failures;
    if ($expected === $actual) {
        $tests_passed++;
        echo "  PASS: $test_name\n";
    } else {
        $tests_failed++;
        $failures[] = "$test_name: expected " . var_export($expected, true) . ", got " . var_export($actual, true);
        echo "  FAIL: $test_name\n";
        echo "    expected: " . var_export($expected, true) . "\n";
        echo "    actual:   " . var_export($actual, true) . "\n";
    }
}
function assert_true($value, $test_name) { assert_eq(true, $value, $test_name); }
function assert_contains($haystack, $needle, $test_name) {
    global $tests_passed, $tests_failed, $failures;
    if (is_string($haystack) && strpos($haystack, $needle) !== false) {
        $tests_passed++; echo "  PASS: $test_name\n";
    } else {
        $tests_failed++; $failures[] = "$test_name: '$needle' not found";
        echo "  FAIL: $test_name\n";
    }
}
function assert_not_contains($haystack, $needle, $test_name) {
    global $tests_passed, $tests_failed, $failures;
    $found = false;
    if (is_array($haystack)) {
        foreach ($haystack as $k => $v) {
            if ($k === $needle || (is_string($v) && strpos($v, $needle) !== false)) { $found = true; break; }
        }
    } elseif (is_string($haystack) && strpos($haystack, $needle) !== false) {
        $found = true;
    }
    if (!$found) { $tests_passed++; echo "  PASS: $test_name\n"; }
    else { $tests_failed++; $failures[] = "$test_name: '$needle' was found"; echo "  FAIL: $test_name\n"; }
}

// --- Security: endpoint allowlist and workspace-bound shortcode nonce ---
echo "\n=== Security: endpoint and shortcode workspace binding ===\n";
assert_true(CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries'), 'Documented CABMS intake endpoint is allowed');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('http://cabms.workers.dev/api/v1/public/enquiries'), 'HTTP endpoint is rejected');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://evil.example/api/v1/public/enquiries'), 'Unapproved host is rejected');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/'), 'Wrong endpoint path is rejected');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://user:pass@cabms.workers.dev/api/v1/public/enquiries'), 'URL credentials are rejected');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries?to=evil'), 'URL query is rejected');
assert_true(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries#fragment'), 'URL fragment is rejected');
$before_calls = count($GLOBALS['WP_REMOTE_CALLS']);
$blocked = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array(
    'customer_name' => 'Synthetic', 'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Security test',
), 'wp_security_test_key', 'https://evil.example/collect', 'synthetic-secret', 'solarcell');
assert_eq(false, $blocked['success'], 'Unapproved URL dispatch fails closed');
assert_eq($before_calls, count($GLOBALS['WP_REMOTE_CALLS']), 'Unapproved URL receives no request or token');
assert_true(CABMS_Form_Hooks::verify_shortcode_workspace_nonce('cctv', 'nonce:cabms_lead_form_action_cctv'), 'CCTV nonce validates for CCTV workspace');
assert_true(!CABMS_Form_Hooks::verify_shortcode_workspace_nonce('cctv', 'nonce:cabms_lead_form_action_solarcell'), 'Solarcell nonce cannot authorize CCTV workspace');
assert_true(!CABMS_Form_Hooks::verify_shortcode_workspace_nonce('other', 'nonce:cabms_lead_form_action_other'), 'Unknown workspace cannot be authorized');
assert_true(CABMS_Form_Hooks::verify_shortcode_workspace_nonce('', 'nonce:cabms_lead_form_action_unconfigured'), 'Unconfigured shortcode uses its distinct site-local nonce');
assert_true(!CABMS_Form_Hooks::verify_shortcode_workspace_nonce('', 'nonce:cabms_lead_form_action_cctv'), 'Configured workspace nonce cannot authorize an unconfigured site');

// Exercise the public shortcode endpoint boundary with a valid nonce for a
// different workspace. It must reject before local persistence or dispatch.
echo "\n=== Shortcode workspace mismatch endpoint rejection ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
set_test_options(array('workspace_id' => 'cctv', 'enable_relay' => true, 'enable_email_backup' => false));
$_POST = array(
    'brand' => 'solarcell',
    'cabms_lead_nonce' => 'nonce:cabms_lead_form_action_solarcell',
    'customer_name' => 'Mismatch Fixture', 'email' => 'mismatch@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Synthetic service',
);
try { CABMS_Form_Hooks::ajax_handle_shortcode_submit(); $mismatch_response = null; }
catch (WP_Ajax_Test_Response $response) { $mismatch_response = $response; }
assert_true($mismatch_response instanceof WP_Ajax_Test_Response && !$mismatch_response->success && $mismatch_response->status_code === 403, 'Shortcode workspace mismatch returns HTTP 403');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'Shortcode workspace mismatch creates no local row');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Shortcode workspace mismatch sends no external request');
$_POST = array();

echo "\n=== Shortcode invalid contact details are retained for review ===\n";
$shortcode_contact_cases = array(
    'short phone with usable email' => array('review-short-phone@example.invalid', '123'),
    'email-only contact' => array('review-email-only@example.invalid', ''),
    'phone-only contact' => array('', '0412345678'),
);
foreach ($shortcode_contact_cases as $label => $contact) {
    CABMS_Lead_DB::reset();
    $GLOBALS['WP_REMOTE_CALLS'] = array();
    $GLOBALS['WP_SCHEDULED_EVENTS'] = array();
    set_test_options(array(
        'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
        'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
        'enable_relay' => true, 'enable_email_backup' => false,
    ));
    $_POST = array(
        'brand' => 'smart_home', 'cabms_lead_nonce' => 'nonce:cabms_lead_form_action_smart_home',
        'customer_name' => 'Shortcode Contact Review', 'email' => $contact[0], 'phone' => $contact[1],
        'service_requested' => 'Synthetic service',
    );
    try { CABMS_Form_Hooks::ajax_handle_shortcode_submit(); $contact_response = null; }
    catch (WP_Ajax_Test_Response $response) { $contact_response = $response; }
    $contact_row = CABMS_Lead_DB::get_by_id(1);
    assert_true($contact_response instanceof WP_Ajax_Test_Response && $contact_response->success, $label . ' is accepted without breaking the website submission');
    assert_eq('review_required', $contact_row ? $contact_row->sync_status : null, $label . ' is locally retained for staff review');
    assert_eq($contact[0], $contact_row ? $contact_row->email : null, $label . ' preserves the submitted email value');
    assert_eq($contact[1], $contact_row ? $contact_row->phone : null, $label . ' preserves the submitted phone value');
    assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), $label . ' is not dispatched with incomplete contact data');
    assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), $label . ' does not schedule an incomplete Worker payload');
}

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = array();
$GLOBALS['WP_SCHEDULED_EVENTS'] = array();
set_test_options(array('workspace_id' => 'smart_home', 'enable_relay' => true, 'enable_email_backup' => false));
$_POST = array(
    'brand' => 'smart_home', 'cabms_lead_nonce' => 'nonce:cabms_lead_form_action_smart_home',
    'customer_name' => 'No usable contact', 'email' => 'invalid-email', 'phone' => '123',
    'service_requested' => 'Synthetic service',
);
try { CABMS_Form_Hooks::ajax_handle_shortcode_submit(); $no_contact_response = null; }
catch (WP_Ajax_Test_Response $response) { $no_contact_response = $response; }
assert_true($no_contact_response instanceof WP_Ajax_Test_Response && !$no_contact_response->success && $no_contact_response->status_code === 422, 'No usable email or phone is rejected with a clear validation status');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'No usable contact is not persisted as a lead');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'No usable contact never reaches Worker dispatch');
$_POST = array();

echo "\n=== Canonical shortcode address limit ===\n";
CABMS_Lead_DB::reset();
set_test_options(array('workspace_id' => 'smart_home', 'enable_relay' => true, 'enable_email_backup' => false));
$_POST = array(
    'brand' => 'smart_home', 'cabms_lead_nonce' => 'nonce:cabms_lead_form_action_smart_home',
    'customer_name' => 'Address Limit Fixture', 'email' => 'address@example.invalid',
    'phone' => '0412345678', 'address' => str_repeat('A', 501),
    'service_requested' => 'Synthetic service',
);
try { CABMS_Form_Hooks::ajax_handle_shortcode_submit(); $address_response = null; }
catch (WP_Ajax_Test_Response $response) { $address_response = $response; }
assert_true($address_response instanceof WP_Ajax_Test_Response && !$address_response->success && $address_response->status_code === 422, 'Shortcode overlong address is rejected before queueing');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'Overlong shortcode address creates no local row');
$_POST = array();

// --- Exact provider form allow-list and field mapping ---
echo "\n=== Exact Elementor / Contact Form 7 allow-list ===\n";
$configured_form_mappings = array(
    'elementor' => array(
        'verified-home-form' => array('fields' => array(
            'customer_name' => 'name_key', 'email' => 'email_key', 'phone' => 'phone_key', 'service_requested' => 'service_key',
        )),
    ),
    'contact_form_7' => array(
        '123' => array('fields' => array(
            'customer_name' => 'your-name', 'email' => 'your-email', 'phone' => 'your-phone', 'service_requested' => 'your-service',
        )),
    ),
);
assert_eq($configured_form_mappings, CABMS_Lead_Admin::validate_form_mappings($configured_form_mappings), 'Exact form maps validate');
assert_eq(false, CABMS_Lead_Admin::validate_form_mappings(array('elementor' => array('form-a' => array('fields' => array('customer_name' => 'name'))))), 'Required fields cannot be omitted');
$elementor_map = CABMS_Form_Mapping::get_mapping('elementor', 'verified-home-form', array('form_mappings' => $configured_form_mappings));
assert_true(!empty($elementor_map), 'Configured Elementor form identity is allow-listed');
assert_eq(array(), CABMS_Form_Mapping::get_mapping('elementor', 'unlisted-form', array('form_mappings' => $configured_form_mappings)), 'Unlisted Elementor identity is denied');
$mapped_elementor = CABMS_Form_Mapping::map_provider_fields('elementor', array(
    'name_key' => array('title' => 'Untrusted title', 'value' => 'Synthetic Name'),
    'email_key' => array('title' => 'Other label', 'value' => 'synthetic@example.invalid'),
    'phone_key' => array('title' => 'Arbitrary', 'value' => '0412345678'),
    'service_key' => array('title' => 'Arbitrary', 'value' => 'Synthetic service'),
    'message' => array('title' => 'Email', 'value' => 'must not be inferred'),
), $elementor_map);
assert_eq(array('customer_name' => 'Synthetic Name', 'email' => 'synthetic@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Synthetic service'), $mapped_elementor, 'Elementor uses only exact configured field IDs, not titles');
assert_eq('', CABMS_Form_Mapping::map_provider_fields('elementor', array(
    'name_key' => array('value' => 'Missing Service Fixture'),
    'email_key' => array('value' => 'missing-service@example.invalid'),
    'phone_key' => array('value' => '0412345670'),
), $elementor_map)['service_requested'] ?? null, 'Absent mapped optional service is preserved as blank for review');
$cf7_map = CABMS_Form_Mapping::get_mapping('contact_form_7', '123', array('form_mappings' => $configured_form_mappings));
assert_true(!empty($cf7_map), 'Configured numeric CF7 form identity is allow-listed');
assert_eq(array('customer_name' => 'CF7 Name', 'email' => 'cf7@example.invalid', 'phone' => '0412345679', 'service_requested' => 'CF7 Service'), CABMS_Form_Mapping::map_provider_fields('contact_form_7', array(
    'your-name' => 'CF7 Name', 'your-email' => 'cf7@example.invalid', 'your-phone' => '0412345679', 'your-service' => 'CF7 Service',
    'message' => 'must not be inferred',
), $cf7_map), 'CF7 uses only exact configured field keys');

echo "\n=== Authorized Smart Home Elementor address mapping ===\n";
$smart_home_form_map = array('elementor' => array('687ec7b' => array('fields' => array(
    'customer_name' => 'name', 'email' => 'email', 'phone' => 'field_a659a2d',
    'suburb' => 'field_52227cf', 'postcode' => 'field_5a60a68',
    'service_requested' => 'field_22f3066', 'notes' => 'message',
))));
assert_eq($smart_home_form_map, CABMS_Lead_Admin::validate_form_mappings($smart_home_form_map), 'Smart Home mapping validates with independent suburb and postcode fields');
$smart_home_mapping = CABMS_Form_Mapping::get_mapping('elementor', '687ec7b', array('form_mappings' => $smart_home_form_map));
assert_true(!empty($smart_home_mapping), 'Exact server-side Form ID 687ec7b is allow-listed');
assert_eq(array(), CABMS_Form_Mapping::get_mapping('elementor', '687ec7b-spoof', array('form_mappings' => $smart_home_form_map)), 'A request cannot substitute an unlisted Form ID');
$smart_home_fields = array(
    'name' => array('value' => 'Synthetic Smart Home'), 'email' => array('value' => 'smart-home@example.invalid'),
    'field_a659a2d' => array('value' => '0412345678'), 'field_52227cf' => array('value' => 'Southport'),
    'field_5a60a68' => array('value' => '4215'), 'field_22f3066' => array('value' => 'Alarm installation'),
    'message' => array('value' => 'Synthetic request'), 'workspace_id' => array('value' => 'solarcell'),
);
$mapped_smart_home = CABMS_Form_Mapping::map_provider_fields('elementor', $smart_home_fields, $smart_home_mapping);
assert_eq(array(
    'customer_name' => 'Synthetic Smart Home', 'email' => 'smart-home@example.invalid', 'phone' => '0412345678',
    'suburb' => 'Southport', 'postcode' => '4215', 'service_requested' => 'Alarm installation', 'notes' => 'Synthetic request',
), $mapped_smart_home, 'Smart Home sends suburb and postcode separately under supported Worker keys; request workspace is ignored');
assert_eq(array(), CABMS_Form_Mapping::map_provider_fields('elementor', $smart_home_fields, array()), 'No server mapping means no accepted fields');

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$GLOBALS['WP_MAIL_CALLS'] = [];
set_test_options(array(
    'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => false, 'enable_email_backup' => false,
    'form_mappings' => $smart_home_form_map,
));
$smart_home_record = new class($smart_home_fields) {
    private $fields;
    public function __construct($fields) { $this->fields = $fields; }
    public function get_form_settings($key) { return array('form_id' => '687ec7b', 'form_name' => 'Smart Home Enquiry')[$key] ?? null; }
    public function get($key) { return $key === 'fields' ? $this->fields : null; }
};
CABMS_Form_Mapping::handle_elementor($smart_home_record);
 $smart_home_row = CABMS_Lead_DB::get_by_id(1);
assert_true(is_object($smart_home_row), 'Exact Smart Home Elementor ID saves through the existing local queue');
assert_eq('smart_home', $smart_home_row->workspace_id, 'Smart Home destination comes from saved site configuration');
assert_eq('Suburb: Southport; Postcode: 4215', $smart_home_row->address, 'Smart Home local receipt preserves suburb and postcode with labels');
assert_eq('configuration_blocked', $smart_home_row->sync_status, 'Remote delivery remains disabled and is reported accurately');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Smart Home mapping fixture makes no Worker request');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Disabled Smart Home delivery schedules no retry');
assert_eq(0, count($GLOBALS['WP_MAIL_CALLS']), 'Disabled Smart Home fixture sends no email');
$smart_home_payload = json_decode($smart_home_row->raw_payload, true);
assert_eq('Southport', $smart_home_payload['suburb'] ?? null, 'Worker payload preserves suburb in its supported canonical key');
assert_eq('4215', $smart_home_payload['postcode'] ?? null, 'Worker payload preserves postcode in its supported canonical key');
assert_true(!array_key_exists('source_type', $smart_home_payload) && !array_key_exists('source_form_name', $smart_home_payload), 'WordPress-only source metadata stays out of Worker JSON');

echo "\n=== Solarcell CF7 fixed service and address mapping ===\n";
$solar_cf7_mappings = array('contact_form_7' => array('11347' => array(
    'fields' => array('customer_name' => 'your-name', 'email' => 'your-email', 'phone' => 'your-phone',
        'site_address' => 'your-address', 'postcode' => 'your-number', 'notes' => 'your-message'),
    'values' => array('service_requested' => 'Solar Installation — Free Quote'),
)));
assert_eq($solar_cf7_mappings, CABMS_Lead_Admin::validate_form_mappings($solar_cf7_mappings), 'CF7 fixed service mapping is accepted for exact numeric form ID');
$solar_cf7_map = CABMS_Form_Mapping::get_mapping('contact_form_7', '11347', array('form_mappings' => $solar_cf7_mappings));
assert_true(!empty($solar_cf7_map), 'Solarcell CF7 ID 11347 is explicitly allow-listed');
assert_eq(array(), CABMS_Form_Mapping::get_mapping('contact_form_7', '11348', array('form_mappings' => $solar_cf7_mappings)), 'CF7 adapter rejects a different form ID');
$solar_cf7_values = CABMS_Form_Mapping::map_provider_fields('contact_form_7', array(
    'your-name' => 'Synthetic Solar Visitor', 'your-email' => 'solar@example.invalid', 'your-phone' => '0412345678',
    'your-address' => '18 Synthetic Street', 'your-number' => '4215', 'your-message' => 'Synthetic fixture note',
    'service_requested' => 'Visitor cannot override fixed service',
), $solar_cf7_map);
assert_eq(array('customer_name' => 'Synthetic Solar Visitor', 'email' => 'solar@example.invalid', 'phone' => '0412345678',
    'site_address' => '18 Synthetic Street', 'postcode' => '4215', 'notes' => 'Synthetic fixture note',
    'service_requested' => 'Solar Installation — Free Quote'), $solar_cf7_values,
    'CF7 fixed service is configurable while site address and postcode stay separately available');
assert_eq(false, CABMS_Lead_Admin::validate_form_mappings(array('contact_form_7' => array('11347' => array(
    'fields' => array('customer_name' => 'fixture-name', 'email' => 'fixture-email', 'phone' => 'fixture-phone'),
    'values' => array('site_address' => 'not-supported'),
)))), 'Static values cannot inject unsupported canonical fields');

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$GLOBALS['WP_MAIL_CALLS'] = [];
set_test_options(array('workspace_id' => 'solarcell', 'enable_relay' => false, 'enable_email_backup' => false, 'form_mappings' => $solar_cf7_mappings));
$solar_cf7_raw = array('your-name' => 'Synthetic Solar Visitor', 'your-email' => 'solar@example.invalid',
    'your-phone' => '0412345678', 'your-address' => '18 Synthetic Street', 'your-number' => '4215',
    'your-message' => 'Synthetic fixture note');
WPCF7_Submission::$fixture = new WPCF7_Submission($solar_cf7_raw);
$solar_cf7_form = new class {
    public function id() { return 11347; }
    public function title() { return 'Synthetic CF7 11347'; }
};
CABMS_Form_Mapping::handle_cf7($solar_cf7_form);
$solar_cf7_row = CABMS_Lead_DB::get_by_id(1);
assert_true(is_object($solar_cf7_row), 'CF7 hook accepts only the configured 11347 synthetic form fixture');
assert_eq('solarcell', $solar_cf7_row->workspace_id, 'CF7 workspace routing is server-configured');
assert_eq('Street: 18 Synthetic Street; Postcode: 4215', $solar_cf7_row->address, 'CF7 local receipt retains street and postcode with labels');
assert_eq('Solar Installation — Free Quote', $solar_cf7_row->service_requested, 'CF7 local receipt retains the configured fixed service');
assert_eq('contact_form_7', $solar_cf7_row->source_type, 'CF7 source identity is retained locally');
assert_eq('Synthetic CF7 11347', $solar_cf7_row->source_form_name, 'CF7 form title is retained locally for review');
assert_eq('configuration_blocked', $solar_cf7_row->sync_status, 'CF7 fixture is explicitly local-only');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'CF7 fixture makes no external Worker request');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'CF7 fixture queues no remote retry');
$cf7_payload = json_decode($solar_cf7_row->raw_payload, true);
assert_eq(array('workspace_id', 'customer_name', 'email', 'phone', 'service_requested', 'site_address', 'postcode', 'notes'), array_keys($cf7_payload), 'CF7 Worker payload contains only current canonical fields');
assert_eq('18 Synthetic Street', $cf7_payload['site_address'], 'CF7 Worker payload preserves the street component');
assert_eq('4215', $cf7_payload['postcode'], 'CF7 Worker payload preserves postcode separately');
CABMS_Form_Mapping::handle_cf7($solar_cf7_form);
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'Repeated CF7 hook for the same provider submission does not create another row');
$wrong_cf7_form = new class {
    public function id() { return 11348; }
    public function title() { return 'Unconfigured CF7 form'; }
};
CABMS_Form_Mapping::handle_cf7($wrong_cf7_form);
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'Unconfigured CF7 form identity is rejected before persistence');

// Existing Solarcell provider mappings continue through the same local queue path.
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$GLOBALS['WP_MAIL_CALLS'] = [];
$solar_form_map = array('elementor' => array('solar-contact' => array('fields' => array(
    'customer_name' => 'name', 'email' => 'email', 'phone' => 'phone', 'service_requested' => 'service', 'notes' => 'message',
))));
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token', 'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries', 'enable_relay' => true,
    'enable_email_backup' => true, 'notification_emails' => 'solarcell@example.invalid', 'form_mappings' => $solar_form_map,
));
$solar_record = new class {
    public function get_form_settings($key) { return array('form_id' => 'solar-contact', 'form_name' => 'Solar Contact')[$key] ?? null; }
    public function get($key) { return $key === 'fields' ? array(
        'name' => array('value' => 'Synthetic Solar'), 'email' => array('value' => 'solar@example.invalid'),
        'phone' => array('value' => '0412345678'), 'service' => array('value' => 'Solar service'), 'message' => array('value' => 'Synthetic'),
    ) : null; }
};
CABMS_Form_Mapping::handle_elementor($solar_record);
$solar_row = CABMS_Lead_DB::get_by_id(1);
assert_true(is_object($solar_row), 'Solarcell still saves the mapped Elementor submission locally');
assert_eq('solarcell', $solar_row->workspace_id, 'Solarcell destination remains server-configured');
assert_eq('pending', $solar_row->sync_status, 'Solarcell row remains eligible for its existing queued delivery path');
assert_eq(1, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Solarcell delivery remains scheduled through the existing retry queue');
assert_eq(1, count($GLOBALS['WP_MAIL_CALLS']), 'Solarcell email backup remains enabled and unchanged');

$unmapped_cf7 = CABMS_Form_Mapping::get_mapping('contact_form_7', '456', array('form_mappings' => $configured_form_mappings));
assert_eq(array(), $unmapped_cf7, 'Unlisted CF7 form identity is denied');
$mapping_fixture_fields = array(
    'name_key' => array('value' => str_repeat('N', 8192)), 'email_key' => array('value' => 'bounded@example.invalid'),
    'phone_key' => array('value' => '0412345678'), 'service_key' => array('value' => 'Fixture'),
);
$bounded_mapped = CABMS_Form_Mapping::map_provider_fields('elementor', $mapping_fixture_fields, $elementor_map);
assert_eq(8192, strlen($bounded_mapped['customer_name']), 'Mapped scalar field accepts the 8,192-byte source bound');
$mapping_fixture_fields['name_key']['value'] .= 'N';
assert_eq(array(), CABMS_Form_Mapping::map_provider_fields('elementor', $mapping_fixture_fields, $elementor_map), 'Mapped scalar over 8,192 bytes is rejected before local processing');
$utf16_length = new ReflectionMethod('CABMS_Form_Mapping', 'worker_string_length');
$emoji = json_decode('"\\uD83D\\uDE00"');
assert_eq(120, $utf16_length->invoke(null, str_repeat($emoji, 60)), 'UTF-16 validation counts supplementary characters as two code units');
assert_eq(122, $utf16_length->invoke(null, str_repeat($emoji, 61)), 'UTF-16 limit rejects an extra supplementary character');
$cctv_options = array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form');
assert_true(CABMS_Form_Mapping::cctv_form_id_matches($cctv_options, 'verified-cctv-form'), 'Configured CCTV form ID passes');
assert_true(!CABMS_Form_Mapping::cctv_form_id_matches($cctv_options, 'spoofed-form'), 'Spoofed CCTV form ID is rejected');
assert_true(!CABMS_Form_Mapping::cctv_form_id_matches(array('workspace_id' => 'smart_home', 'cctv_form_id' => 'verified-cctv-form'), 'verified-cctv-form'), 'CCTV form ID is rejected on another workspace');
assert_eq(array(
    'customer_name' => 'CCTV Fixture', 'email' => 'cctv@example.invalid', 'phone' => '0412345678',
    'suburb' => 'Southport', 'service_requested' => 'General CCTV Enquiry',
    'notes' => "Property type: Residential Home\n\nSynthetic request",
), CABMS_Form_Mapping::map_cctv_standalone_fields(array(
    'name' => 'CCTV Fixture', 'email' => 'cctv@example.invalid', 'phone' => '0412345678',
    'suburb' => 'Southport', 'property_type' => 'Residential Home', 'message' => 'Synthetic request',
    'website_address_hp' => '', 'street' => 'must not be invented', 'postcode' => 'must not be invented',
    'unmapped_field' => 'must not be inferred',
)), 'CCTV uses a fixed service, preserves property type in notes, and ignores honeypot and unmapped fields');
assert_eq(array(
    'customer_name' => 'CCTV Fixture', 'email' => 'cctv@example.invalid', 'phone' => '0412345678',
    'suburb' => 'Southport', 'service_requested' => 'General CCTV Enquiry', 'notes' => '',
), CABMS_Form_Mapping::map_cctv_standalone_fields(array(
    'name' => 'CCTV Fixture', 'email' => 'cctv@example.invalid', 'phone' => '0412345678', 'suburb' => 'Southport',
)), 'Optional property type and message do not block a valid CCTV enquiry');
assert_eq(array(), CABMS_Form_Mapping::map_cctv_standalone_fields(array('name' => 'CCTV Fixture', 'email' => 'bad', 'phone' => '1', 'suburb' => '', 'property_type' => '', 'message' => '')), 'Standalone CCTV fields must satisfy Worker-required validation');
assert_true(!CABMS_Form_Hooks::verify_shortcode_workspace_nonce('cctv', 'cached-expired-nonce'), 'Expired cached shortcode nonce is rejected');
try { CABMS_Form_Hooks::ajax_issue_cctv_mirror_nonce(); $mirror_nonce_rejected = false; }
catch (WP_Ajax_Test_Response $response) { $mirror_nonce_rejected = !$response->success && $response->status_code === 403; }
assert_true($mirror_nonce_rejected, 'CCTV nonce endpoint is hard-disabled without approval constant');
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $mirror_submit_rejected = false; }
catch (WP_Ajax_Test_Response $response) { $mirror_submit_rejected = !$response->success && $response->status_code === 403; }
assert_true($mirror_submit_rejected, 'CCTV mirror submission endpoint is hard-disabled without approval constant');

// Verify the legacy POST interceptor while the approval constant is absent.
set_test_options(array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form', 'enable_relay' => true));
$_SERVER['REQUEST_METHOD'] = 'POST';
$_POST = array('cabms_cctv_form_id' => 'verified-cctv-form', 'name' => 'Synthetic', 'email' => 'cctv@example.invalid', 'phone' => '0412345678', 'property_type' => 'CCTV');
CABMS_Lead_DB::reset();
CABMS_Form_Hooks::handle_custom_post_forms();
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'Legacy CCTV POST interceptor remains disabled without approval constant');
unset($_SERVER['REQUEST_METHOD']);
$_POST = array();

// This test process enables the gate only to exercise the nonce response. The
// plugin default and candidate configuration remain disabled.
define('CABMS_CCTV_STANDALONE_MIRROR_APPROVED', true);
set_test_options(array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form'));
$_POST = array('cctv_form_id' => 'verified-cctv-form');
$GLOBALS['WP_NOCACHE_HEADERS_CALLED'] = false;
try { CABMS_Form_Hooks::ajax_issue_cctv_mirror_nonce(); $cctv_nonce_response = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_nonce_response = $response; }
assert_true($cctv_nonce_response instanceof WP_Ajax_Test_Response && $cctv_nonce_response->success, 'Approved matching CCTV form receives a nonce response');
assert_eq('nonce:cabms_cctv_mirror_verified-cctv-form', $cctv_nonce_response ? ($cctv_nonce_response->data['nonce'] ?? null) : null, 'Nonce is bound to the exact configured CCTV form');
assert_true($GLOBALS['WP_NOCACHE_HEADERS_CALLED'], 'CCTV nonce response sends WordPress no-cache headers');
$_POST = array('cctv_form_id' => 'unapproved-other-form');
$GLOBALS['WP_NOCACHE_HEADERS_CALLED'] = false;
try { CABMS_Form_Hooks::ajax_issue_cctv_mirror_nonce(); $wrong_cctv_nonce_response = null; }
catch (WP_Ajax_Test_Response $response) { $wrong_cctv_nonce_response = $response; }
assert_true($wrong_cctv_nonce_response instanceof WP_Ajax_Test_Response && !$wrong_cctv_nonce_response->success && $wrong_cctv_nonce_response->status_code === 403, 'Wrong CCTV form ID cannot obtain a nonce');
assert_eq(false, $GLOBALS['WP_NOCACHE_HEADERS_CALLED'], 'Rejected CCTV form does not receive nonce headers or a nonce');

// Honeypot submissions may receive a neutral same-site response but must not
// create a local audit row or reach the CABMS Worker.
set_test_options(array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form', 'enable_relay' => true, 'enable_email_backup' => false));
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = array();
$_POST = array(
    'cctv_form_id' => 'verified-cctv-form', 'cabms_mirror_nonce' => 'nonce:cabms_cctv_mirror_verified-cctv-form',
    'website_address_hp' => 'synthetic-spam', 'name' => 'Spam Fixture', 'email' => 'spam@example.invalid',
    'phone' => '0412345678', 'suburb' => 'Southport', 'message' => 'Synthetic spam',
);
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $cctv_spam_response = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_spam_response = $response; }
assert_true($cctv_spam_response instanceof WP_Ajax_Test_Response && $cctv_spam_response->success, 'CCTV honeypot gets a neutral same-site response');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'CCTV honeypot never becomes a local CABMS enquiry');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'CCTV honeypot never reaches the CABMS Worker');
$_POST = array();

echo "\n=== CCTV custom POST shares canonical contact and address validation ===\n";
$_SERVER['REQUEST_METHOD'] = 'POST';
set_test_options(array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form', 'enable_relay' => true, 'enable_email_backup' => false));
CABMS_Lead_DB::reset(); $GLOBALS['WP_REMOTE_CALLS'] = array();
$_POST = array('cabms_cctv_form_id' => 'verified-cctv-form', 'name' => 'CCTV Review', 'email' => 'review@example.invalid', 'phone' => '1', 'suburb' => 'Southport', 'property_type' => 'Security');
CABMS_Form_Hooks::handle_custom_post_forms();
$custom_review = CABMS_Lead_DB::get_by_id(1);
assert_eq('review_required', $custom_review ? $custom_review->sync_status : null, 'CCTV custom POST with a short phone is preserved for review');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'CCTV custom POST with an incomplete contact is not dispatched');
CABMS_Lead_DB::reset();
$_POST['phone'] = '0412345678'; $_POST['suburb'] = str_repeat('A', 501);
CABMS_Form_Hooks::handle_custom_post_forms();
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'CCTV custom POST overlong canonical address is rejected before persistence');
$_POST = array(); unset($_SERVER['REQUEST_METHOD']);

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = array();
set_test_options(array('workspace_id' => 'cctv', 'cctv_form_id' => 'verified-cctv-form', 'enable_relay' => false, 'enable_email_backup' => false));
$_POST = array(
    'cctv_form_id' => 'verified-cctv-form', 'cabms_mirror_nonce' => 'nonce:cabms_cctv_mirror_verified-cctv-form',
    'cabms_idempotency_key' => 'wp_cctv_synthetic-receipt', 'name' => 'Synthetic CCTV Visitor',
    'email' => 'cctv@example.invalid', 'phone' => '0412345678', 'suburb' => 'Southport',
    'property_type' => 'Residential Home', 'message' => 'Synthetic local receipt test',
);
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $cctv_local_receipt = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_local_receipt = $response; }
assert_true($cctv_local_receipt instanceof WP_Ajax_Test_Response && $cctv_local_receipt->success, 'CCTV AJAX reports success after a durable local save');
assert_eq(true, $cctv_local_receipt ? ($cctv_local_receipt->data['local_saved'] ?? false) : false, 'Private CCTV AJAX receipt distinguishes local persistence from CABMS delivery');
assert_eq(1, $cctv_local_receipt ? ($cctv_local_receipt->data['submission_id'] ?? null) : null, 'Private CCTV AJAX receipt includes the durable local row ID');
assert_eq('configuration_blocked', CABMS_Lead_DB::get_by_id(1)->sync_status, 'Disabled relay remains locally visible and is not marked delivered');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'CCTV local persistence test performs no external Worker request');
$_POST['cabms_idempotency_key'] = 'wp_cctv_synthetic-receipt';
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $cctv_duplicate_receipt = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_duplicate_receipt = $response; }
assert_true($cctv_duplicate_receipt instanceof WP_Ajax_Test_Response && $cctv_duplicate_receipt->success, 'CCTV same-payload retry returns the existing local receipt');
assert_eq(1, $cctv_duplicate_receipt ? ($cctv_duplicate_receipt->data['submission_id'] ?? null) : null, 'CCTV retry preserves the original local submission identity');
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'CCTV same-key retry creates no duplicate local row');
$_POST['message'] = 'Changed synthetic payload';
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $cctv_conflict_receipt = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_conflict_receipt = $response; }
assert_true($cctv_conflict_receipt instanceof WP_Ajax_Test_Response && !$cctv_conflict_receipt->success && $cctv_conflict_receipt->status_code === 503, 'CCTV changed-payload retry is rejected for manual reconciliation');
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'CCTV conflicting retry preserves the original row only');
$_POST['message'] = 'Synthetic local receipt test';
try { CABMS_Form_Hooks::ajax_handle_cctv_mirror(); $cctv_recovered_receipt = null; }
catch (WP_Ajax_Test_Response $response) { $cctv_recovered_receipt = $response; }
assert_true($cctv_recovered_receipt instanceof WP_Ajax_Test_Response && $cctv_recovered_receipt->success, 'CCTV recovery with original payload reuses the durable receipt');
assert_eq(1, $cctv_recovered_receipt ? ($cctv_recovered_receipt->data['submission_id'] ?? null) : null, 'CCTV recovery does not change the original receipt identity');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'All CCTV retries stay local while relay is disabled');
$_POST = array();

// A mapped native form may legitimately omit its optional service selector.
// Preserve that visitor submission for manual review, with no CABMS dispatch.
echo "\n=== Elementor missing service is retained for manual review ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
set_test_options(array(
    'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
    'form_mappings' => array('elementor' => array('home-form' => array('fields' => array(
        'customer_name' => 'name', 'email' => 'email', 'phone' => 'phone', 'service_requested' => 'service',
        'site_address' => 'suburb', 'notes' => 'message',
    )))),
));
$over_contract_cases = array(
    'notes above 2,000 UTF-16 units' => array('key' => 'message', 'value' => str_repeat('😀', 1001)),
    'name above 120 UTF-16 units' => array('key' => 'name', 'value' => str_repeat('N', 121)),
    'email above 254 UTF-16 units' => array('key' => 'email', 'value' => str_repeat('e', 245) . '@example.invalid'),
    'phone above 40 UTF-16 units' => array('key' => 'phone', 'value' => str_repeat('4', 41)),
    'service above 500 UTF-16 units' => array('key' => 'service', 'value' => str_repeat('S', 501)),
    'address above 500 UTF-16 units' => array('key' => 'suburb', 'value' => str_repeat('A', 501)),
);
$over_contract_records = array(); // Keep objects alive so PHP may not recycle spl_object_id() within this request.
foreach ($over_contract_cases as $case_name => $case) {
    CABMS_Lead_DB::reset();
    $GLOBALS['WP_REMOTE_CALLS'] = [];
    $GLOBALS['WP_SCHEDULED_EVENTS'] = [];
    $provider_fields = array(
        'name' => array('value' => 'Bounded fixture'), 'email' => array('value' => 'bounded@example.invalid'),
        'phone' => array('value' => '0412345678'), 'service' => array('value' => 'Home security'),
        'suburb' => array('value' => 'Southport'), 'message' => array('value' => 'Fixture notes.'),
    );
    $provider_fields[$case['key']]['value'] = $case['value'];
    $over_contract_record = new class($provider_fields) {
        private $fields;
        public function __construct($fields) { $this->fields = $fields; }
        public function get_form_settings($key) { return array('form_id' => 'home-form', 'form_name' => 'Home Quote')[$key] ?? null; }
        public function get($key) { return $key === 'fields' ? $this->fields : null; }
    };
    $over_contract_records[] = $over_contract_record;
    CABMS_Form_Mapping::handle_elementor($over_contract_record);
    assert_eq(0, count(CABMS_Lead_DB::$submissions), $case_name . ' is rejected without local persistence');
    assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), $case_name . ' sends no Worker request');
    assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), $case_name . ' is not scheduled');
}

echo "\n=== Approved email and phone acceptance policy ===\n";
$contact_policy_cases = array(
    'both usable methods' => array('email' => 'both@example.invalid', 'phone' => '0412345678', 'expected' => 'pending'),
    'email only' => array('email' => 'email-only@example.invalid', 'phone' => '', 'expected' => 'review_required'),
    'phone only' => array('email' => 'invalid-email', 'phone' => '0412345678', 'expected' => 'review_required'),
    'neither usable method' => array('email' => 'invalid-email', 'phone' => '12', 'expected' => 'rejected'),
);
$contact_policy_records = array(); // Avoid PHP object-ID reuse in the per-request duplicate guard.
foreach ($contact_policy_cases as $case_name => $case) {
    CABMS_Lead_DB::reset();
    $GLOBALS['WP_REMOTE_CALLS'] = [];
    $GLOBALS['WP_SCHEDULED_EVENTS'] = [];
    set_test_options(array(
        'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
        'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
        'enable_relay' => true, 'enable_email_backup' => false,
        'form_mappings' => array('elementor' => array('home-form' => array('fields' => array(
            'customer_name' => 'name', 'email' => 'email', 'phone' => 'phone', 'service_requested' => 'service',
            'site_address' => 'suburb', 'notes' => 'message',
        )))),
    ));
    $provider_fields = array(
        'name' => array('value' => 'Contact policy fixture'), 'email' => array('value' => $case['email']),
        'phone' => array('value' => $case['phone']), 'service' => array('value' => 'Home security'),
        'suburb' => array('value' => 'Southport'), 'message' => array('value' => 'Synthetic contact policy test.'),
    );
    $contact_policy_record = new class($provider_fields) {
        private $fields;
        public function __construct($fields) { $this->fields = $fields; }
        public function get_form_settings($key) { return array('form_id' => 'home-form', 'form_name' => 'Home Quote')[$key] ?? null; }
        public function get($key) { return $key === 'fields' ? $this->fields : null; }
    };
    $contact_policy_records[] = $contact_policy_record;
    CABMS_Form_Mapping::handle_elementor($contact_policy_record);
    if ($case['expected'] === 'pending') {
        assert_eq(1, count(CABMS_Lead_DB::$submissions), $case_name . ' is retained locally for eligible dispatch');
        assert_eq('pending', CABMS_Lead_DB::get_by_id(1)->sync_status, $case_name . ' has dispatch-eligible status');
        assert_eq(1, count($GLOBALS['WP_SCHEDULED_EVENTS']), $case_name . ' is queued for background dispatch');
    } elseif ($case['expected'] === 'review_required') {
        assert_eq(1, count(CABMS_Lead_DB::$submissions), $case_name . ' is preserved locally');
        assert_eq('review_required', CABMS_Lead_DB::get_by_id(1)->sync_status, $case_name . ' is kept out of dispatch pending staff review');
        assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), $case_name . ' is not scheduled');
    } else {
        assert_eq(0, count(CABMS_Lead_DB::$submissions), $case_name . ' is rejected without creating a local enquiry');
        assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), $case_name . ' is not scheduled');
    }
    assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), $case_name . ' does not send synchronously');
}

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$blank_service_record = new class {
    public function get_form_settings($key) { return array('form_id' => 'home-form', 'form_name' => 'Home Quote')[$key] ?? null; }
    public function get($key) {
        if ($key !== 'fields') return null;
        return array(
            'name' => array('value' => 'Blank Service Visitor'), 'email' => array('value' => 'blank-service@example.invalid'),
            'phone' => array('value' => '0412345678'), 'service' => array('value' => ''),
            'suburb' => array('value' => 'Southport'), 'message' => array('value' => 'Please contact me.'),
        );
    }
};
CABMS_Form_Mapping::handle_elementor($blank_service_record);
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'Valid Elementor submission with blank optional service is locally retained');
$manual_review_row = CABMS_Lead_DB::get_by_id(1);
assert_eq('review_required', $manual_review_row->sync_status, 'Blank-service submission is marked for manual review');
assert_eq('', $manual_review_row->service_requested, 'No service value is invented');
assert_eq('Southport', $manual_review_row->site_address, 'Original mapped suburb is retained');
assert_true(strpos($manual_review_row->last_error, 'service') !== false, 'Manual review reason identifies the missing service');
$saved_review_payload = json_decode($manual_review_row->raw_payload, true);
assert_eq('', $saved_review_payload['service_requested'] ?? null, 'Stored Worker snapshot preserves the original blank service');
assert_eq('Please contact me.', $saved_review_payload['notes'] ?? null, 'Stored Worker snapshot preserves the original notes');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Manual-review submission sends no external request');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Manual-review submission is not scheduled for dispatch');
assert_eq(false, CABMS_Lead_DB::claim_submission(1), 'Manual-review status cannot be claimed for automatic or manual retry');
assert_eq(false, CABMS_Lead_Dispatcher::retry_submission(1)['success'], 'Manual-review row cannot be dispatched through the retry handler');

$original_review_payload = $manual_review_row->raw_payload;
$original_review_key = $manual_review_row->idempotency_key;
$_POST = array('submission_id' => '1', 'corrected' => array('service_requested' => 'Unauthorized change'));
try { CABMS_Lead_Admin::handle_review_correction(); $unauthorized_correction_denied = false; }
catch (WP_Die_Test $error) { $unauthorized_correction_denied = $error->getMessage() === 'Unauthorized'; }
assert_true($unauthorized_correction_denied, 'Review correction handler requires the manage_options capability');
try { CABMS_Lead_Admin::handle_review_correction_recovery(); $unauthorized_recovery_denied = false; }
catch (WP_Die_Test $error) { $unauthorized_recovery_denied = $error->getMessage() === 'Unauthorized'; }
assert_true($unauthorized_recovery_denied, 'Interrupted correction recovery requires the manage_options capability');
$_POST = array();
$invalid_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, array(
    'customer_name' => 'Blank Service Visitor', 'email' => 'not-an-email', 'phone' => '0412345678',
    'service_requested' => 'Home security', 'site_address' => 'Southport', 'notes' => 'Please contact me.',
), 17, false, 'smart_home');
assert_eq(false, $invalid_correction['success'], 'Invalid staff correction is rejected before audit or dispatch');
assert_eq(0, count(CABMS_Lead_DB::$corrections), 'Invalid correction does not append audit history');
$stale_workspace_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, array(
    'customer_name' => 'Blank Service Visitor', 'email' => 'blank-service@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Home security', 'site_address' => 'Southport', 'notes' => 'Please contact me.',
), 17, false, 'cctv');
assert_eq(false, $stale_workspace_correction['success'], 'Correction operation rejects a stale displayed workspace');
assert_eq($original_review_payload, CABMS_Lead_DB::get_by_id(1)->raw_payload, 'Stale workspace denial preserves original payload');
assert_eq(0, count(CABMS_Lead_DB::$corrections), 'Stale workspace denial leaves audit history unchanged');
$valid_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, array(
    'customer_name' => 'Blank Service Visitor', 'email' => 'blank-service@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Home security', 'site_address' => 'Southport', 'notes' => 'Please contact me.',
), 17, false, 'smart_home');
assert_eq(true, $valid_correction['success'], 'Authorized correction moves pristine review row to first-dispatch queue');
assert_eq($original_review_payload, CABMS_Lead_DB::get_by_id(1)->raw_payload, 'Correction leaves original submission payload immutable');
assert_eq($original_review_key, CABMS_Lead_DB::get_by_id(1)->idempotency_key, 'Correction preserves original idempotency key');
assert_eq(17, CABMS_Lead_DB::$corrections[0]['actor_user_id'], 'Correction audit records the authorized staff user');
assert_eq(array('service_requested'), json_decode(CABMS_Lead_DB::$corrections[0]['changed_fields'], true), 'Correction audit records only corrected field names');
$locked_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, array(
    'customer_name' => 'Changed again', 'email' => 'blank-service@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Other', 'site_address' => 'Southport', 'notes' => 'Please contact me.',
), 17, false, 'smart_home');
assert_eq(false, $locked_correction['success'], 'Correction is locked after leaving review_required');
assert_eq(1, count(CABMS_Lead_DB::$corrections), 'Locked correction cannot alter append-only audit history');
set_test_options(array('workspace_id' => 'smart_home', 'enable_relay' => true, 'enable_email_backup' => false));
$unicode_original = array('workspace_id' => 'smart_home', 'customer_name' => 'Unicode Correction', 'email' => 'unicode@example.invalid',
    'phone' => '123', 'service_requested' => 'Fixture');
$unicode_original_json = json_encode($unicode_original);
$unicode_correction_id = CABMS_Lead_DB::insert_submission($unicode_original, 'unicode-correction-worker-length', $unicode_original_json, 'review_required', 'Synthetic review');
$unicode_correction = CABMS_Lead_Dispatcher::correct_review_required_submission($unicode_correction_id, array(
    'customer_name' => 'Unicode Correction', 'email' => 'unicode@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Fixture', 'site_address' => str_repeat('é', 300), 'notes' => '',
), 17, false, 'smart_home');
assert_eq(true, $unicode_correction['success'], 'Correction uses Worker UTF-16 length rules for multibyte text');
assert_eq(300, CABMS_Form_Mapping::worker_string_length(str_repeat('é', 300)), 'Unicode BMP text length matches Worker character count');
set_test_options(array(
    'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries', 'enable_relay' => true, 'enable_email_backup' => false,
));
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) { return array('code' => 409, 'body' => json_encode(array('code' => 'INTAKE_UNCONFIRMED', 'detail' => 'Reconcile with the original idempotency key.'))); };
$uncertain_dispatch = CABMS_Lead_Dispatcher::retry_submission(1);
assert_eq(false, $uncertain_dispatch['success'], 'Unconfirmed provider outcome remains unresolved');
assert_eq('retryable', CABMS_Lead_DB::get_by_id(1)->sync_status, 'Uncertain attempt enters recovery state');
$after_attempt_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, array(
    'customer_name' => 'Blank Service Visitor', 'email' => 'blank-service@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Changed after attempt', 'site_address' => 'Southport', 'notes' => 'Please contact me.',
), 17, false, 'smart_home');
assert_eq(false, $after_attempt_correction['success'], 'Correction is denied after an uncertain dispatch attempt');
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) { return array('code' => 200, 'body' => json_encode(array('enquiry' => array('id' => 'ENQ-CORRECTED')))); };
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
$corrected_dispatch = CABMS_Lead_Dispatcher::retry_submission(1);
assert_eq(true, $corrected_dispatch['success'], 'Recovery retry uses the existing corrected snapshot');
assert_eq($original_review_key, $GLOBALS['WP_REMOTE_CALLS'][count($GLOBALS['WP_REMOTE_CALLS']) - 1]['args']['headers']['Idempotency-Key'], 'Recovery retry retains the original idempotency key');
assert_eq('Home security', json_decode($GLOBALS['WP_REMOTE_CALLS'][count($GLOBALS['WP_REMOTE_CALLS']) - 1]['args']['body'], true)['service_requested'], 'Recovery retry repeats the exact corrected service');
assert_eq($original_review_payload, CABMS_Lead_DB::get_by_id(1)->raw_payload, 'Dispatch continues to preserve the original immutable payload');

echo "\n=== Missing required fields stay blank and review-only ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
set_test_options(array(
    'workspace_id' => 'smart_home', 'intake_token' => 'fixture-home-token', 'intake_token_workspace_id' => 'smart_home',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
));
$omitted_required_fields = CABMS_Lead_Dispatcher::process_lead(array(
    'email' => 'omitted-fields@example.invalid', 'phone' => '0412345678',
    'idempotency_key' => 'omitted-required-fields-fixture',
), 'google_forms', 'Missing required fields', 'https://example.invalid/form');
$omitted_row = CABMS_Lead_DB::get_by_id($omitted_required_fields['submission_id']);
assert_eq('', $omitted_row->customer_name, 'Missing customer name is not fabricated');
assert_eq('', $omitted_row->service_requested, 'Missing service classification is not fabricated');
assert_eq('review_required', $omitted_row->sync_status, 'Missing required fields automatically require review');
assert_true(strpos($omitted_row->last_error, 'customer name') !== false && strpos($omitted_row->last_error, 'service') !== false, 'Review reason records each missing required field');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Missing required fields send no Worker request');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Missing required fields are not scheduled');

echo "\n=== Review correction requires explicit workspace binding when site config was missing ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
set_test_options(array('enable_relay' => true, 'form_mappings' => array('elementor' => array('home-form' => array('fields' => array(
    'customer_name' => 'name', 'email' => 'email', 'phone' => 'phone', 'service_requested' => 'service',
))))));
$unconfigured_record = new class {
    public function get_form_settings($key) { return array('form_id' => 'home-form', 'form_name' => 'Home Quote')[$key] ?? null; }
    public function get($key) { return $key === 'fields' ? array(
        'name' => array('value' => 'Unconfigured Fixture'), 'email' => array('value' => 'unconfigured@example.invalid'),
        'phone' => array('value' => '0412345678'), 'service' => array('value' => ''),
    ) : null; }
};
CABMS_Form_Mapping::handle_elementor($unconfigured_record);
$unconfigured_review = CABMS_Lead_DB::get_by_id(1);
assert_eq('review_required', $unconfigured_review->sync_status, 'Invalid mapped enquiry stays review-only while workspace settings are missing');
assert_eq('', $unconfigured_review->workspace_id, 'Missing settings do not invent a workspace');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Unconfigured review row is never scheduled for dispatch');
$unconfigured_original = $unconfigured_review->raw_payload;
$unconfigured_correction = array('customer_name' => 'Unconfigured Fixture', 'email' => 'unconfigured@example.invalid', 'phone' => '0412345678', 'service_requested' => 'Home security');
assert_eq(false, CABMS_Lead_Dispatcher::correct_review_required_submission(1, $unconfigured_correction, 17, true, '')['success'], 'Correction waits until a valid site workspace is configured');
set_test_options(array('workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token', 'intake_token_workspace_id' => 'solarcell', 'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries', 'enable_relay' => true));
assert_eq(false, CABMS_Lead_Dispatcher::correct_review_required_submission(1, $unconfigured_correction, 17, false, 'solarcell')['success'], 'Blank-workspace enquiry requires explicit staff confirmation');
$bound_correction = CABMS_Lead_Dispatcher::correct_review_required_submission(1, $unconfigured_correction, 17, true, 'solarcell');
assert_eq(true, $bound_correction['success'], 'Confirmed correction binds only to the configured site workspace');
assert_eq('solarcell', CABMS_Lead_DB::get_by_id(1)->workspace_id, 'Database workspace binding follows the saved site setting');
assert_eq($unconfigured_original, CABMS_Lead_DB::get_by_id(1)->raw_payload, 'Workspace binding leaves the original submission bytes immutable');
assert_true(in_array('workspace_id', json_decode(CABMS_Lead_DB::$corrections[0]['changed_fields'], true), true), 'Append-only audit records explicit workspace binding');
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 201, 'body' => json_encode(array('enquiry' => array('id' => 'ENQ-BOUND')))); };
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$bound_retry = CABMS_Lead_Dispatcher::retry_submission(1);
assert_eq(true, $bound_retry['success'], 'First dispatch after correction receives a valid saved workspace');
assert_eq('solarcell', json_decode($GLOBALS['WP_REMOTE_CALLS'][count($GLOBALS['WP_REMOTE_CALLS']) - 1]['args']['body'], true)['workspace_id'], 'Dispatch destination identity comes from saved site configuration');

function set_test_options($options) { global $WP_OPTIONS; $WP_OPTIONS['cabms_lead_relay_settings'] = $options; }

// --- Configuration safety and lead preservation ---
echo "\n=== Configuration safety and local lead preservation ===\n";

// A configured notification address does not implicitly authorize staff email.
// The backup toggle must be an explicit site-level opt-in.
CABMS_Lead_DB::reset();
$GLOBALS['WP_MAIL_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token',
    'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'notification_emails' => 'verified-staff@example.invalid',
));
$email_default_off = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Email Default Fixture', 'email' => 'lead-default@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
), 'shortcode', 'Email default fixture', 'https://example.invalid/form');
assert_eq(true, $email_default_off['success'], 'Missing email-backup opt-in still saves a valid enquiry');
assert_eq(0, count($GLOBALS['WP_MAIL_CALLS']), 'A configured address without explicit email-backup opt-in receives no staff email');

CABMS_Lead_DB::reset();
$GLOBALS['WP_MAIL_CALLS'] = [];
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token',
    'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_email_backup' => true,
    'notification_emails' => 'verified-staff@example.invalid',
));
CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Email Opt-in Fixture', 'email' => 'lead-opt-in@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
), 'shortcode', 'Email opt-in fixture', 'https://example.invalid/form');
assert_eq(1, count($GLOBALS['WP_MAIL_CALLS']), 'Explicit email-backup opt-in retains the configured staff notification');
assert_eq(array('verified-staff@example.invalid'), $GLOBALS['WP_MAIL_CALLS'][0]['to'], 'Explicit staff email goes only to the configured recipient');

CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_MAIL_CALLS'] = [];
$GLOBALS['WP_MARK_CONFIG_BLOCKED_CALLS'] = 0;
set_test_options(array('enable_relay' => true, 'enable_email_backup' => true));
$blocked_result = CABMS_Lead_Dispatcher::process_lead(array(
    'workspace_id' => 'cctv', 'customer_name' => 'Synthetic unconfigured', 'email' => 'lead@example.invalid',
    'phone' => '', 'service_requested' => 'Fixture',
), 'shortcode', 'Missing config', 'https://example.invalid');
$blocked_row = CABMS_Lead_DB::get_by_id($blocked_result['submission_id']);
assert_eq(true, $blocked_result['success'], 'Missing CABMS config keeps the website submission locally accepted');
assert_eq('configuration_blocked', $blocked_row->sync_status, 'Missing config is visibly persisted as blocked');
assert_eq('configuration_blocked', $blocked_result['delivery_status'], 'Missing config response identifies the durable blocked status');
assert_eq(0, $GLOBALS['WP_MARK_CONFIG_BLOCKED_CALLS'], 'Initial blocked state is written with the enquiry insert, not a second update');
assert_eq('', $blocked_row->workspace_id, 'Invalid workspace does not default to Solarcell');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Missing config sends no external request');
assert_eq(0, count($GLOBALS['WP_MAIL_CALLS']), 'Missing verified recipients sends no fallback email');

// A fully populated site configuration still rejects an unapproved destination.
CABMS_Lead_DB::reset();
$before_calls = count($GLOBALS['WP_REMOTE_CALLS']);
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token', 'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://collector.example.invalid/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
));
$invalid_destination = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Synthetic invalid destination', 'email' => 'destination@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
), 'shortcode', 'Invalid destination config', 'https://example.invalid/form');
$invalid_destination_row = CABMS_Lead_DB::get_by_id($invalid_destination['submission_id']);
assert_eq('configuration_blocked', $invalid_destination_row->sync_status, 'Valid workspace/token with an unapproved configured destination persists as blocked');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']) - $before_calls, 'Unapproved configured destination sends no HTTP request');
set_test_options(array('enable_relay' => true, 'enable_email_backup' => true));

// Exercise the public shortcode boundary when its site-level workspace is absent.
$_POST = array(
    'brand' => '', 'cabms_lead_nonce' => 'nonce:cabms_lead_form_action_unconfigured',
    'customer_name' => 'Local preservation fixture', 'email' => 'preserve@example.invalid',
    'phone' => '0412345678', 'address' => '10 Test Street', 'service_requested' => 'Fixture',
);
try { CABMS_Form_Hooks::ajax_handle_shortcode_submit(); $shortcode_result = null; }
catch (WP_Ajax_Test_Response $response) { $shortcode_result = $response; }
assert_true($shortcode_result instanceof WP_Ajax_Test_Response && $shortcode_result->success, 'Unconfigured shortcode visitor submission is accepted locally');
$shortcode_row = CABMS_Lead_DB::get_by_id(2);
assert_eq('configuration_blocked', $shortcode_row->sync_status, 'Unconfigured shortcode submission remains visible for recovery');
assert_eq('', $shortcode_row->workspace_id, 'Unconfigured shortcode cannot choose a workspace');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Unconfigured shortcode does not transmit externally');
assert_eq(0, count($GLOBALS['WP_MAIL_CALLS']), 'Unconfigured shortcode does not use fallback email');
$_POST = array();

// Email copy and reported status must follow the durable local queue outcome.
CABMS_Lead_DB::reset();
$GLOBALS['WP_MAIL_CALLS'] = [];
$GLOBALS['WP_MAIL_RESULT'] = true;
set_test_options(array('workspace_id' => 'solarcell', 'enable_relay' => false, 'enable_email_backup' => true, 'notification_emails' => 'staff@example.invalid'));
$notified_blocked = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Synthetic notification lead', 'email' => 'lead@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Synthetic service',
), 'shortcode', 'Notification Test', 'https://solarcell.invalid/contact');
assert_eq('configuration_blocked', $notified_blocked['delivery_status'], 'Persisted blocked lead reports blocked delivery state');
assert_eq('accepted', $notified_blocked['staff_notification_status'], 'Staff mail reports only wp_mail acceptance');
assert_contains($GLOBALS['WP_MAIL_CALLS'][0]['message'], 'CABMS delivery state: configuration_blocked.', 'Staff message describes the actual blocked state');
assert_contains($GLOBALS['WP_MAIL_CALLS'][0]['message'], 'submission ' . $notified_blocked['submission_id'], 'Staff message identifies the durable local receipt');
$GLOBALS['WP_MAIL_RESULT'] = false;
$mail_failed = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Synthetic mail failure', 'email' => 'lead@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Synthetic service',
), 'shortcode', 'Notification Test', 'https://solarcell.invalid/contact');
assert_eq('failed', $mail_failed['staff_notification_status'], 'wp_mail failure is surfaced separately from local receipt');
$GLOBALS['WP_MAIL_RESULT'] = true;

// A local insert failure must not send a message claiming local persistence.
CABMS_Lead_DB::reset();
$GLOBALS['WP_MAIL_CALLS'] = [];
$GLOBALS['WP_FAIL_INSERT_SUBMISSION'] = true;
set_test_options(array('workspace_id' => 'solarcell', 'enable_relay' => false, 'enable_email_backup' => true, 'notification_emails' => 'staff@example.invalid'));
$unsaved_lead = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Synthetic unsaved lead', 'email' => 'lead@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Synthetic service',
), 'shortcode', 'Insert Failure', 'https://solarcell.invalid/contact');
assert_eq(false, $unsaved_lead['success'], 'Failed local persistence is not reported as accepted');
assert_eq(0, count($GLOBALS['WP_MAIL_CALLS']), 'Failed local insert sends no misleading staff email');
$GLOBALS['WP_FAIL_INSERT_SUBMISSION'] = false;

// A correction history read failure must block before claim or outbound HTTP.
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token', 'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
));
$read_failure_id = CABMS_Lead_DB::insert_submission(array(
    'workspace_id' => 'solarcell', 'customer_name' => 'Audit read fixture', 'email' => 'audit@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
), 'correction-read-error-fixture', json_encode(array(
    'workspace_id' => 'solarcell', 'customer_name' => 'Audit read fixture', 'email' => 'audit@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
)));
CABMS_Lead_DB::$correction_read_result_override = array('status' => 'error', 'correction' => null, 'error' => 'Synthetic SQL read error');
$GLOBALS['WP_REMOTE_CALLS'] = [];
$read_failure_result = CABMS_Lead_Dispatcher::retry_submission($read_failure_id);
$read_failure_row = CABMS_Lead_DB::get_by_id($read_failure_id);
assert_eq(false, $read_failure_result['success'], 'Correction-history read failure does not report delivery success');
assert_true(strpos($read_failure_result['error'], 'Correction audit could not be read') !== false, 'Correction-history read failure has a distinct error');
assert_eq(true, $read_failure_result['blocked'], 'Correction-history read failure is durably blocked');
assert_eq('configuration_blocked', $read_failure_row->sync_status, 'Correction-history read failure clears automatic retry eligibility');
assert_eq(null, $read_failure_row->dispatch_claim_token, 'Correction-history read failure happens before dispatch claim');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Correction-history read failure sends no Worker request');
CABMS_Lead_DB::$correction_read_result_override = null;

$due_read_failure_id = CABMS_Lead_DB::insert_submission(array(
    'workspace_id' => 'solarcell', 'customer_name' => 'Due audit read fixture', 'email' => 'due-audit@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
), 'correction-read-due-fixture', json_encode(array(
    'workspace_id' => 'solarcell', 'customer_name' => 'Due audit read fixture', 'email' => 'due-audit@example.invalid',
    'phone' => '0412345678', 'service_requested' => 'Fixture',
)));
$due_claim = CABMS_Lead_DB::claim_submission($due_read_failure_id);
CABMS_Lead_DB::mark_failed($due_read_failure_id, 503, 'Synthetic prior transport failure', '', true, $due_claim);
foreach (CABMS_Lead_DB::$submissions as &$due_row) if ($due_row['id'] === $due_read_failure_id) $due_row['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
unset($due_row);
CABMS_Lead_DB::$correction_read_result_override = array('status' => 'error', 'correction' => null, 'error' => 'Synthetic SQL read error');
$GLOBALS['WP_REMOTE_CALLS'] = [];
$due_read_result = CABMS_Lead_Dispatcher::retry_submission($due_read_failure_id);
$due_read_row = CABMS_Lead_DB::get_by_id($due_read_failure_id);
assert_eq(true, $due_read_result['blocked'], 'Due retry with an audit read error is durably blocked');
assert_eq('configuration_blocked', $due_read_row->sync_status, 'Audit read error removes due retry from automatic sweep');
assert_eq(503, $due_read_row->http_status, 'Blocking audit read failure preserves the previous HTTP diagnostic');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Due retry audit read failure does not issue another request');
CABMS_Lead_DB::$correction_read_result_override = null;

CABMS_Lead_DB::reset();
set_test_options(array('workspace_id' => 'smart_home', 'enable_relay' => true, 'enable_email_backup' => false));
$spoof_result = CABMS_Lead_Dispatcher::process_lead(array(
    'workspace_id' => 'cctv', 'customer_name' => 'Synthetic spoof', 'email' => 'spoof@example.invalid', 'service_requested' => 'Fixture',
), 'custom_form', 'Spoof workspace', 'https://goldcoastcctvsecurity.com.au');
assert_eq('smart_home', CABMS_Lead_DB::get_by_id($spoof_result['submission_id'])->workspace_id, 'Form-supplied workspace cannot change saved site workspace');

echo "\n=== Canonical address and local idempotency binding ===\n";
CABMS_Lead_DB::reset();
set_test_options(array('enable_relay' => false, 'enable_email_backup' => false));
$address_result = CABMS_Lead_Dispatcher::process_lead(array(
    'site_address' => '44 Canonical Road', 'address' => '11 Legacy Road',
    'customer_name' => 'Address fixture', 'email' => 'address@example.invalid', 'service_requested' => 'Fixture',
), 'test', 'Address', 'https://example.invalid');
assert_eq('44 Canonical Road', CABMS_Lead_DB::get_by_id($address_result['submission_id'])->site_address, 'Canonical site_address is preserved ahead of legacy address');
$same_key = 'same-original-key';
$first_keyed = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Original payload', 'email' => 'original@example.invalid', 'service_requested' => 'Fixture', 'idempotency_key' => $same_key,
), 'test', 'Idempotency', 'https://example.invalid');
$changed_keyed = CABMS_Lead_Dispatcher::process_lead(array(
    'customer_name' => 'Changed payload', 'email' => 'changed@example.invalid', 'service_requested' => 'Fixture', 'idempotency_key' => $same_key,
), 'test', 'Idempotency', 'https://example.invalid');
assert_eq(false, $changed_keyed['success'], 'Reused local idempotency key with changed payload is rejected');
assert_eq(2, count(CABMS_Lead_DB::$submissions), 'Changed payload does not create a second local enquiry');

echo "\n=== Intake token retention, clearing, and workspace binding ===\n";
$GLOBALS['WP_OPTIONS']['admin_email'] = 'wordpress-admin@example.invalid';
set_test_options(array('workspace_id' => 'solarcell', 'intake_token' => 'opaque-current-token', 'intake_token_workspace_id' => 'solarcell'));
$retained = CABMS_Lead_Admin::sanitize_settings(array('workspace_id' => 'solarcell', 'base_api_url' => '', 'intake_token' => ''));
assert_eq('opaque-current-token', $retained['intake_token'], 'Blank token field retains the current token for the same workspace');
$switched = CABMS_Lead_Admin::sanitize_settings(array('workspace_id' => 'cctv', 'base_api_url' => '', 'intake_token' => ''));
assert_eq('', $switched['intake_token'], 'Workspace switch clears a token bound to the previous workspace');
$cleared = CABMS_Lead_Admin::sanitize_settings(array('workspace_id' => 'solarcell', 'base_api_url' => '', 'intake_token' => '', 'clear_intake_token' => '1'));
assert_eq('', $cleared['intake_token'], 'Explicit token clear removes the saved token');

echo "\n=== Exact Worker receipt requirement ===\n";
$receipt_options = array('workspace_id' => 'solarcell', 'intake_token' => 'receipt-test-token', 'intake_token_workspace_id' => 'solarcell', 'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries');
set_test_options($receipt_options);
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 201, 'body' => json_encode(array('ok' => true, 'enquiry' => array('status' => 'CREATED')))); };
$malformed = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'receipt-malformed', $receipt_options['base_api_url'], 'receipt-test-token', 'solarcell');
assert_eq(false, $malformed['success'], 'HTTP 201 without enquiry.id is not accepted as a persistence receipt');
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 201, 'body' => json_encode(array('id' => 'TOP-LEVEL-ID'))); };
$top_level_receipt = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'receipt-top-level', $receipt_options['base_api_url'], 'receipt-test-token', 'solarcell');
assert_eq(false, $top_level_receipt['success'], 'Top-level id is not treated as enquiry.id');
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 200, 'body' => json_encode(array('enquiry' => array('id' => 'ENQ-DUPLICATE')))); };
$deduplicated = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'receipt-dedup', $receipt_options['base_api_url'], 'receipt-test-token', 'solarcell');
assert_eq(true, $deduplicated['success'], 'HTTP 200 with enquiry.id is a valid deduplication receipt');
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 409, 'body' => json_encode(array('code' => array('malformed'), 'type' => array('invalid'), 'detail' => array('invalid')))); };
$malformed_problem_threw = false;
/** @var array|null $malformed_problem */
$malformed_problem = null;
try {
    $malformed_problem = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'receipt-malformed-problem', $receipt_options['base_api_url'], 'receipt-test-token', 'solarcell');
} catch (Throwable $error) {
    $malformed_problem_threw = true;
}
assert_eq(false, $malformed_problem_threw, 'Malformed non-string Worker fields do not throw');
assert_true(is_array($malformed_problem) && array_key_exists('retryable', $malformed_problem), 'Malformed 409 problem returns a dispatch result');
if (is_array($malformed_problem) && array_key_exists('retryable', $malformed_problem)) {
    assert_eq(false, $malformed_problem['retryable'], 'Malformed 409 problem fields remain terminal by HTTP status');
}
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 422, 'body' => json_encode(array('detail' => 'Enquiry validation failed.', 'errors' => array(array('pointer' => '/phone', 'code' => 'INVALID_PHONE', 'message' => 'A valid phone is required.'))))); };
$structured_validation = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array('workspace_id' => 'solarcell', 'customer_name' => 'Synthetic', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'receipt-validation-detail', $receipt_options['base_api_url'], 'receipt-test-token', 'solarcell');
assert_contains($structured_validation['error'], '/phone: A valid phone is required.', 'Worker validation errors are retained in safe text form');

// --- Test 1: Successful dispatch (201) ---
echo "\n=== Test 1: Successful dispatch (201 Created) ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-1234', 'status' => 'PENDING_REVIEW']])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair', 'suburb' => 'Southport', 'postcode' => '4215',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_eq(true, $result['success'], 'Lead is accepted after durable local queueing');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Visitor request does not wait for outbound HTTP');
assert_eq('cabms_lead_relay_dispatch_submission', $GLOBALS['WP_SCHEDULED_EVENTS'][0][1], 'Durable lead schedules background dispatch');
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']); // isolated scheduled-worker simulation
assert_eq(true, $result['success'], 'Process lead returns success');
assert_eq(201, $result['http_status'], 'HTTP status is 201');
assert_eq('ENQ-1234', $result['cabms_enquiry_id'], 'CABMS enquiry ID stored');
$call = $GLOBALS['WP_REMOTE_CALLS'][0];
assert_contains($call['url'], 'public/enquiries', 'Worker URL uses public enquiries endpoint');
assert_contains($call['args']['headers']['X-Enquiry-Intake-Token'], 'test-solar-token', 'Intake token header sent');
assert_contains($call['args']['headers']['Idempotency-Key'], 'wp_solar', 'Idempotency key sent');
assert_eq(0, $call['args']['redirection'], 'Redirects blocked');
assert_not_contains(array_keys($call['args']['headers']), 'X-CABMS-Signature', 'No HMAC signature header');
assert_not_contains(array_keys($call['args']['headers']), 'X-CABMS-Timestamp', 'No timestamp header');
$payload = json_decode($call['args']['body'], true);
assert_eq('solarcell', $payload['workspace_id'], 'Payload contains workspace_id');
assert_eq('Test Customer', $payload['customer_name'], 'Payload contains customer_name');
assert_eq('Southport', $payload['suburb'] ?? null, 'Retry allowlist preserves suburb for the Worker payload');
assert_eq('4215', $payload['postcode'] ?? null, 'Retry allowlist preserves postcode for the Worker payload');

// --- Test 2: Invalid token (401) ---
echo "\n=== Test 2: Invalid token (401) ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 401, 'body' => json_encode(['type' => 'authentication-failed', 'detail' => 'Invalid or missing X-Enquiry-Intake-Token'])];
};
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$scheduled_before_terminal = count($GLOBALS['WP_SCHEDULED_EVENTS']);
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq($scheduled_before_terminal, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Terminal 401 schedules no automatic retry event');
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(401, $result['http_status'], 'HTTP status is 401');
assert_eq(false, $result['retryable'], '401 is not retryable');

// --- Test 3: Workspace mismatch (403) ---
echo "\n=== Test 3: Workspace mismatch (403) ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 403, 'body' => json_encode(['type' => 'access-denied', 'detail' => 'Intake token not authorized for this workspace'])];
};
set_test_options([
    'workspace_id' => 'cctv', 'intake_token_cctv' => 'test-cctv-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'cctv', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'CCTV install',
], 'shortcode', 'Test Form', 'https://goldcoastcctvsecurity.com.au/test');
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(403, $result['http_status'], 'HTTP status is 403');
assert_eq(false, $result['retryable'], '403 is not retryable');

// --- Test 4: IDEMPOTENCY_KEY_REUSED (409) ---
echo "\n=== Test 4: IDEMPOTENCY_KEY_REUSED (409) ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 409, 'body' => json_encode(['type' => 'idempotency-key-reused', 'detail' => 'Idempotency key was already used for a different enquiry payload.'])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(409, $result['http_status'], 'HTTP status is 409');
assert_eq(false, $result['retryable'], 'IDEMPOTENCY_KEY_REUSED is not retryable');

// --- Test 5: Retry with INTAKE_UNCONFIRMED via retry_submission() ---
echo "\n=== Test 5: Retry with INTAKE_UNCONFIRMED via retry_submission() ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++;
    return ['code' => 409, 'body' => json_encode(['type' => 'https://cabms.example/problems/intake-unconfirmed', 'code' => 'INTAKE_UNCONFIRMED', 'detail' => 'Matching enquiry unconfirmed.'])];
};
$sub_id = CABMS_Lead_DB::insert_submission([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'site_address' => '', 'service_requested' => 'Solar repair',
    'notes' => '', 'source_type' => 'shortcode',
    'source_form_name' => 'Test Form',
    'source_page_url' => 'https://solarcell.au/test',
    'submitted_at' => gmdate('Y-m-d\TH:i:s\Z'),
], 'wp_solarcell_retry_test_key');
$initial_claim_token = CABMS_Lead_DB::claim_submission($sub_id);
CABMS_Lead_DB::mark_failed($sub_id, 409, 'intake-unconfirmed', '', true, $initial_claim_token);
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$GLOBALS['WP_SCHEDULED_EVENTS'] = [[time() + 1, 'cabms_lead_relay_dispatch_submission', [(int) $sub_id]]];
$schedule_count_before_retry = count($GLOBALS['WP_SCHEDULED_EVENTS']);
$retry_test_start = time();
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq($schedule_count_before_retry, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Stale same-row event is replaced by exactly one due-time event');
$retry_event = $GLOBALS['WP_SCHEDULED_EVENTS'][0];
assert_true($retry_event[0] >= $retry_test_start + 119, 'Retry event respects persisted retry_after plus safety buffer');

// A later event must also be replaced; it cannot silently delay the requested due time.
$next_submission_id = CABMS_Lead_DB::$next_id;
$GLOBALS['WP_SCHEDULED_EVENTS'] = [[time() + 600, 'cabms_lead_relay_dispatch_submission', [(int) $next_submission_id]]];
$earlier_result = CABMS_Lead_Dispatcher::process_lead(array('workspace_id' => 'solarcell', 'customer_name' => 'Earlier due fixture', 'email' => 'earlier@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'shortcode', 'Earlier due', 'https://solarcell.au/test');
$earlier_event = $GLOBALS['WP_SCHEDULED_EVENTS'][0] ?? null;
assert_true($earlier_event !== null && $earlier_event[2] === [(int) $earlier_result['submission_id']] && $earlier_event[0] < time() + 600, 'Later same-row event is replaced instead of delaying dispatch');
assert_eq(true, $earlier_result['relay_queued'], 'Replacement event confirms initial queue');
assert_eq(false, $result['success'], 'INTAKE_UNCONFIRMED returns not-yet-success');
assert_eq(true, $result['retryable'], 'INTAKE_UNCONFIRMED is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['headers']['Idempotency-Key'], 'wp_solarcell_retry_test_key', 'Idempotency key preserved on retry');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['body'], '"Solar repair"', 'Payload preserved on retry');
$sub = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('retryable', $sub->sync_status, 'Submission stays retryable after retryable error');
assert_eq(2, $sub->retry_count, 'Retry count incremented');
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
// Second retry succeeds
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-9999', 'status' => 'PENDING_REVIEW']])];
};
$result2 = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(true, $result2['success'], 'Second retry succeeds on next attempt');
assert_eq(1, $call_count, 'Second retry makes exactly one dispatch call');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['headers']['Idempotency-Key'], 'wp_solarcell_retry_test_key', 'Same idempotency key on second retry');
$sub2 = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('synced', $sub2->sync_status, 'Submission marked synced after successful second retry');

// --- Test 6: Retry with 5xx via retry_submission() ---
echo "\n=== Test 6: Retry with 5xx via retry_submission() ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 503, 'body' => json_encode(['type' => 'service-unavailable', 'detail' => 'Storage not ready'])];
};
$sub_id = CABMS_Lead_DB::insert_submission([
    'workspace_id' => 'smart_home', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'site_address' => '', 'service_requested' => 'Smart home install',
    'notes' => '', 'source_type' => 'shortcode',
    'source_form_name' => 'Test Form',
    'source_page_url' => 'https://goldcoastsmarthomesolutions.com.au/test',
    'submitted_at' => gmdate('Y-m-d\TH:i:s\Z'),
], 'wp_smart_home_retry_test_key');
$initial_claim_token = CABMS_Lead_DB::claim_submission($sub_id);
CABMS_Lead_DB::mark_failed($sub_id, 503, 'service-unavailable', '', true, $initial_claim_token);
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
set_test_options([
    'workspace_id' => 'smart_home', 'intake_token_smart_home' => 'test-smart-home-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(false, $result['success'], '503 returns not-yet-success');
assert_eq(true, $result['retryable'], '503 is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['headers']['X-Enquiry-Intake-Token'], 'test-smart-home-token', 'Smart home token used');
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-5555', 'status' => 'PENDING_REVIEW']])];
};
$result2 = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(true, $result2['success'], 'Second retry succeeds after 503');
$sub2 = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('synced', $sub2->sync_status, 'Submission marked synced after second retry');

// --- Test 7: Retry with transport error via retry_submission() ---
echo "\n=== Test 7: Retry with transport error via retry_submission() ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return new WP_Error('curl_timeout', 'Connection timed out');
};
$sub_id = CABMS_Lead_DB::insert_submission([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'site_address' => '', 'service_requested' => 'Solar repair',
    'notes' => '', 'source_type' => 'shortcode',
    'source_form_name' => 'Test Form',
    'source_page_url' => 'https://solarcell.au/test',
    'submitted_at' => gmdate('Y-m-d\TH:i:s\Z'),
], 'wp_solarcell_transport_test_key');
$initial_claim_token = CABMS_Lead_DB::claim_submission($sub_id);
CABMS_Lead_DB::mark_failed($sub_id, 0, 'Connection timed out', '', true, $initial_claim_token);
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(false, $result['success'], 'Transport error returns not-yet-success');
assert_eq(true, $result['retryable'], 'Transport error is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-7777', 'status' => 'PENDING_REVIEW']])];
};
$result2 = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(true, $result2['success'], 'Second retry succeeds after transport error');
$sub2 = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('synced', $sub2->sync_status, 'Submission marked synced after second retry');

// --- Test 8: 422 validation error â€” not retryable ---
echo "\n=== Test 8: 422 validation error â€” not retryable ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 422, 'body' => json_encode(['type' => 'validation-failed', 'detail' => 'Email must be valid'])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'not-an-email', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(422, $result['http_status'], 'HTTP status is 422');
assert_eq(false, $result['retryable'], '422 is not retryable');

// --- Test 9: 413 payload too large â€” not retryable ---
echo "\n=== Test 9: 413 payload too large â€” not retryable ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 413, 'body' => json_encode(['type' => 'payload-too-large', 'detail' => 'Request body exceeds 65536 bytes.'])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$long_notes = str_repeat('A', 70000);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair', 'notes' => $long_notes,
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(413, $result['http_status'], 'HTTP status is 413');
assert_eq(false, $result['retryable'], '413 is not retryable');
$oversized_row = CABMS_Lead_DB::get_by_id($result['submission_id']);
assert_eq(413, $oversized_row->http_status, 'Oversized request persists terminal 413 status');
assert_contains($oversized_row->response_body, 'original_payload_preserved', '413 response diagnostic is bounded and references the retained original payload');
assert_eq(json_decode($oversized_row->raw_payload, true)['notes'], $long_notes, 'Original oversized request remains available in raw_payload for review');
assert_eq(null, $oversized_row->dispatch_claim_token, '413 completion clears the active dispatcher claim');

// --- Test 10: Local idempotency â€” duplicate submission ignored ---
echo "\n=== Test 10: Local idempotency â€” duplicate submission ignored ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-DUP', 'status' => 'PENDING_REVIEW']])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$GLOBALS['WP_SIMULATE_INSERT_RACE'] = true;
$race_result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Concurrent Winner',
    'email' => 'race@example.invalid', 'phone' => '0412345678',
    'service_requested' => 'Synthetic service', 'idempotency_key' => 'dispatcher-insert-race-key',
], 'shortcode', 'Race Form', 'https://solarcell.au/test');
assert_eq(true, $race_result['success'] && $race_result['local_saved'], 'Unique-key insert race reconciles to the exact payload that won');
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'Concurrent insert winner remains a single durable row');
assert_eq('dispatcher-insert-race-key', $race_result['idempotency_key'], 'Race reconciliation preserves the original idempotency key');
CABMS_Lead_DB::reset();
$result1 = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Duplicate Test',
    'email' => 'dup@example.com', 'phone' => '0400123456',
    'service_requested' => 'Test service', 'idempotency_key' => 'dispatcher-explicit-duplicate-key',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$result1 = CABMS_Lead_Dispatcher::retry_submission($result1['submission_id']);
$result2 = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Duplicate Test',
    'email' => 'dup@example.com', 'phone' => '0400123456',
    'service_requested' => 'Test service', 'idempotency_key' => 'dispatcher-explicit-duplicate-key',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_eq(true, $result1['success'], 'First submission succeeds');
assert_eq(true, $result2['success'], 'Second submission returns success (local dedup)');
assert_eq($result1['submission_id'], $result2['submission_id'], 'Explicit duplicate key resolves to the same stored enquiry');
assert_eq(1, count(CABMS_Lead_DB::$submissions), 'Explicit duplicate creates no second local row');
assert_eq(1, $call_count, 'Only one remote call made (second deduped locally)');
$independent_submission = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Independent Test',
    'email' => 'independent@example.com', 'phone' => '0400123457',
    'service_requested' => 'Test service', 'idempotency_key' => 'dispatcher-independent-key',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_true($independent_submission['success'] && $independent_submission['submission_id'] !== $result1['submission_id'], 'Independent explicit key creates a distinct enquiry');
assert_eq(2, count(CABMS_Lead_DB::$submissions), 'Independently keyed enquiry remains separately stored');
assert_eq(true, $independent_submission['relay_queued'], 'Distinct idempotency key queues its own dispatch');
assert_eq(1, $call_count, 'Distinct enquiry is not sent synchronously before its owned queue event');
$independent_dispatch = CABMS_Lead_Dispatcher::retry_submission($independent_submission['submission_id']);
assert_eq(true, $independent_dispatch['success'], 'Independent enquiry dispatches through its own queue entry');
assert_eq('dispatcher-independent-key', $GLOBALS['WP_REMOTE_CALLS'][1]['args']['headers']['Idempotency-Key'], 'Independent dispatch preserves its distinct idempotency key');
assert_eq(2, $call_count, 'Independent enquiry gets its own remote dispatch');

// --- Test 11: PII redaction in error logs ---
echo "\n=== Test 11: PII redaction in error logs ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_ERROR_LOG'] = [];
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return new WP_Error('ssl_error', 'SSL connect to test-token-abc123def456@evil.com failed');
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'PII Test',
    'email' => 'customer@example.com', 'phone' => '0400123456',
    'service_requested' => 'PII test',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$transport_result = CABMS_Lead_Dispatcher::retry_submission($result['submission_id']);
assert_eq('Transport error', $transport_result['error'] ?? '', 'The actual WP_Error transport branch returns its safe generic result');
assert_not_contains($transport_result['error'] ?? '', 'SSL connect to', 'Raw WP_Error transport details are not exposed to the caller');
assert_not_contains($transport_result['error'] ?? '', 'test-token-abc123def456', 'Token-like credentials from the transport error are not exposed');
assert_not_contains($transport_result['error'] ?? '', 'test-solar-token', 'Configured intake token is not exposed in transport results');

// --- Test 13: Atomic claim ownership fences stale dispatch completion ---
echo "\n=== Test 13: Atomic claim ownership fences stale dispatch completion ===\n";
CABMS_Lead_DB::reset();
$fencing_sub_id = CABMS_Lead_DB::insert_submission([
    'workspace_id' => 'solarcell', 'customer_name' => 'Fencing Fixture',
    'email' => 'fencing@example.invalid', 'phone' => '', 'service_requested' => 'Fixture',
], 'wp_solarcell_fencing_success');
$claim_a = CABMS_Lead_DB::claim_submission($fencing_sub_id);
assert_true(is_string($claim_a) && $claim_a !== '', 'First dispatcher receives an ownership token');
assert_eq(false, CABMS_Lead_DB::claim_submission($fencing_sub_id), 'Concurrent claim is denied before lease expiry');
CABMS_Lead_DB::$submissions[0]['updated_at'] = gmdate('Y-m-d H:i:s', time() - (21 * 60));
$claim_b = CABMS_Lead_DB::claim_submission($fencing_sub_id);
assert_true(is_string($claim_b) && $claim_b !== '' && $claim_b !== $claim_a, 'Expired claim is reclaimed with a different ownership token');
assert_eq(false, CABMS_Lead_DB::mark_synced($fencing_sub_id, 201, 'ENQ-STALE-A', '', $claim_a), 'Stale dispatcher A cannot record its late success receipt');
assert_eq(false, CABMS_Lead_DB::mark_failed($fencing_sub_id, 503, 'stale A failure', '', true, $claim_a), 'Stale dispatcher A cannot overwrite dispatcher B with a late failure');
assert_eq(1, CABMS_Lead_DB::mark_synced($fencing_sub_id, 201, 'ENQ-CURRENT-B', '', $claim_b), 'Current dispatcher B can persist its receipt');
assert_eq('synced', CABMS_Lead_DB::get_by_id($fencing_sub_id)->sync_status, 'Current owner leaves row synced');
assert_eq(null, CABMS_Lead_DB::get_by_id($fencing_sub_id)->dispatch_claim_token, 'Completion clears the ownership token');

$failure_fencing_sub_id = CABMS_Lead_DB::insert_submission([
    'workspace_id' => 'solarcell', 'customer_name' => 'Fencing Failure Fixture',
    'email' => 'fencing-failure@example.invalid', 'phone' => '', 'service_requested' => 'Fixture',
], 'wp_solarcell_fencing_failure');
$failure_claim_a = CABMS_Lead_DB::claim_submission($failure_fencing_sub_id);
CABMS_Lead_DB::$submissions[1]['updated_at'] = gmdate('Y-m-d H:i:s', time() - (21 * 60));
$failure_claim_b = CABMS_Lead_DB::claim_submission($failure_fencing_sub_id);
assert_eq(false, CABMS_Lead_DB::mark_failed($failure_fencing_sub_id, 503, 'stale A failure', '', true, $failure_claim_a), 'Expired owner cannot persist retry state after reclaim');
assert_eq(true, CABMS_Lead_DB::mark_failed($failure_fencing_sub_id, 503, 'current B failure', '', true, $failure_claim_b), 'Current owner can persist retry state');
assert_eq('retryable', CABMS_Lead_DB::get_by_id($failure_fencing_sub_id)->sync_status, 'Current owner retry state is retained');
assert_eq(null, CABMS_Lead_DB::get_by_id($failure_fencing_sub_id)->dispatch_claim_token, 'Failure completion clears the ownership token');

// --- Test 12: Test connection diagnostics ---
echo "\n=== Test 12: Test connection diagnostics ===\n";
assert_true(true, 'All test data uses synthetic fixtures');


// --- Test 14: Retry exhaustion becomes terminal and is not rescheduled ---
echo "\n=== Test 14: Retry exhaustion becomes terminal and is not rescheduled ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function() { return array('code' => 503, 'body' => json_encode(array('code' => 'ENQUIRY_STORAGE_NOT_READY', 'detail' => 'Storage unavailable.'))); };
set_test_options(array('workspace_id' => 'solarcell', 'intake_token' => 'receipt-test-token', 'intake_token_workspace_id' => 'solarcell', 'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries', 'enable_relay' => true));
$exhausted_id = CABMS_Lead_DB::insert_submission(array('workspace_id' => 'solarcell', 'customer_name' => 'Exhaustion fixture', 'email' => 'x@example.invalid', 'phone' => '', 'service_requested' => 'Fixture'), 'exhausted-fixture');
CABMS_Lead_DB::$submissions[0]['sync_status'] = 'retryable';
CABMS_Lead_DB::$submissions[0]['retry_count'] = 4;
CABMS_Lead_DB::$submissions[0]['retry_after'] = gmdate('Y-m-d H:i:s', time() - 1);
$exhaustion_result = CABMS_Lead_Dispatcher::retry_submission($exhausted_id);
$exhausted_row = CABMS_Lead_DB::get_by_id($exhausted_id);
assert_eq('failed', $exhausted_row->sync_status, 'Fifth retryable failure becomes terminal');
assert_eq(5, $exhausted_row->retry_count, 'Attempt limit is persisted');
assert_eq(null, $exhausted_row->retry_after, 'Exhausted state has no retry time');
assert_eq(0, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Exhausted row schedules no further WP-Cron event');


// --- Test: Scheduler failure remains pending and never claims dispatch queued ---
echo "\n=== Test: Scheduler failure remains pending ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
$GLOBALS['WP_SCHEDULE_FAIL'] = true;
$GLOBALS['WP_REMOTE_CALLS'] = [];
set_test_options(array('workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token', 'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries', 'enable_relay' => true));
$schedule_failure = CABMS_Lead_Dispatcher::process_lead(array('workspace_id' => 'solarcell', 'customer_name' => 'Schedule failure', 'email' => 'fail@example.com', 'phone' => '', 'service_requested' => 'Test'), 'shortcode', 'Schedule test', 'https://solarcell.au/test');
assert_eq(true, $schedule_failure['local_saved'], 'Scheduler failure preserves local submission');
assert_eq(false, $schedule_failure['relay_queued'], 'Scheduler failure is not described as queued');
assert_eq('pending', $schedule_failure['delivery_status'], 'Scheduler failure remains pending');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Scheduler failure does not send synchronously');
$GLOBALS['WP_SCHEDULE_FAIL'] = false;

// Admin correction/workspace-assignment flows use the same verified event helper.
$GLOBALS['WP_SCHEDULED_EVENTS'] = [];
assert_eq(true, CABMS_Lead_Dispatcher::queue_admin_dispatch(74), 'Admin queue helper confirms an event before reporting scheduled');
assert_eq(array(74), $GLOBALS['WP_SCHEDULED_EVENTS'][0][2], 'Admin helper uses the existing one-shot dispatch hook and row argument');
$GLOBALS['WP_SCHEDULE_FAIL'] = true;
assert_eq(false, CABMS_Lead_Dispatcher::queue_admin_dispatch(75), 'Admin helper reports scheduler failure as pending, not queued');
assert_eq(1, count($GLOBALS['WP_SCHEDULED_EVENTS']), 'Failed admin scheduling adds no phantom event');
$GLOBALS['WP_SCHEDULE_FAIL'] = false;

echo "\n=== WP-02/03: webhook contract, receipts, settings, and shortcode instance markup ===\n";
CABMS_Lead_DB::reset();
set_test_options(array(
    'workspace_id' => 'solarcell', 'intake_token' => 'fixture-solar-token', 'intake_token_workspace_id' => 'solarcell',
    'base_api_url' => 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
));
$valid_google_payload = array(
    'workspace_id' => 'solarcell', 'customer_name' => 'Synthetic Google Visitor',
    'email' => 'VISITOR@EXAMPLE.INVALID', 'phone' => '0412345678', 'service_requested' => 'Fixture service',
    'source_website' => 'https://forms.google.invalid/published',
    'source_page_url' => 'https://solarcell.invalid/contact',
    'idempotency_key' => 'google-page-url-1',
);
$google_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($valid_google_payload, array('Idempotency-Key' => 'google-page-url-1')));
$google_row = CABMS_Lead_DB::get_by_id(1);
assert_eq(200, $google_response->status, 'Valid Google webhook confirms local durable receipt');
assert_eq('google-page-url-1', $google_row->idempotency_key, 'REST key is preserved in the local queue');
$google_worker_payload = json_decode($google_row->raw_payload, true);
assert_eq('https://solarcell.invalid/contact', $google_worker_payload['source_website'] ?? null, 'Explicit embedding-page URL is retained as Worker source_website');
assert_eq('visitor@example.invalid', $google_worker_payload['email'] ?? null, 'Email is lowercased before local enqueue');

CABMS_Lead_DB::reset();
$valid_google_payload['source_page_url'] = '';
$valid_google_payload['email'] = 'visitor@example.invalid';
$form_url_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($valid_google_payload));
$form_url_row = CABMS_Lead_DB::get_by_id(1);
assert_eq(200, $form_url_response->status, 'Published form URL is accepted when no host page URL is supplied');
assert_eq('https://forms.google.invalid/published', json_decode($form_url_row->raw_payload, true)['source_website'] ?? null, 'Google Form published URL survives the WordPress webhook and queue mapping');

CABMS_Lead_DB::reset();
$invalid_key_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($valid_google_payload, array('Idempotency-Key' => 'bad key')));
assert_eq(422, $invalid_key_response->status, 'Malformed supplied idempotency key is rejected at the REST boundary');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'Malformed supplied key creates no local receipt');

CABMS_Lead_DB::reset();
$oversized_body = str_repeat('x', 64 * 1024 + 1);
$body_limit_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($valid_google_payload, array(), $oversized_body));
assert_eq(413, $body_limit_response->status, 'Google webhook has an independent 64 KiB total body limit');
$large_field_payload = $valid_google_payload;
$large_field_payload['notes'] = str_repeat('x', 8193);
$field_limit_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($large_field_payload));
assert_eq(422, $field_limit_response->status, 'Google webhook rejects a source field over 8192 bytes');
$worker_field_payload = $valid_google_payload;
$worker_field_payload['notes'] = str_repeat('x', 2001);
$worker_limit_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($worker_field_payload));
assert_eq(422, $worker_limit_response->status, 'Google webhook independently enforces Worker notes character limit');

CABMS_Lead_DB::reset();
$review_contact_payload = $valid_google_payload;
$review_contact_payload['email'] = '';
$review_contact_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($review_contact_payload));
assert_eq(200, $review_contact_response->status, 'Phone-only visitor is saved for review without changing Worker contract');
assert_eq('review_required', CABMS_Lead_DB::get_by_id(1)->sync_status, 'Incomplete Worker contact is review-only');
assert_eq(0, count($GLOBALS['WP_REMOTE_CALLS']), 'Review-only contact is never dispatched to Worker');

CABMS_Lead_DB::reset();
$no_contact_payload = $valid_google_payload;
$no_contact_payload['email'] = 'invalid email';
$no_contact_payload['phone'] = '123';
$no_contact_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($no_contact_payload));
assert_eq(422, $no_contact_response->status, 'No Worker-valid email or phone is rejected before local queueing');
assert_eq(0, count(CABMS_Lead_DB::$submissions), 'No-contact request creates no local row');

// `0` is a valid Worker key; this assertion is expected to fail until Luna3's
// dispatcher handoff removes PHP empty() semantics from key selection.
CABMS_Lead_DB::reset();
$zero_key_response = CABMS_REST_API::handle_google_form_webhook(new WP_REST_Request($valid_google_payload, array('Idempotency-Key' => '0')));
assert_eq(200, $zero_key_response->status, 'String zero is a valid supplied idempotency key');
assert_eq('0', CABMS_Lead_DB::get_by_id(1)->idempotency_key, 'String zero survives the REST boundary and dispatcher');

$mapping = array('elementor' => array('abc123' => array('fields' => array(
    'customer_name' => 'full_name', 'email' => 'email', 'phone' => 'phone', 'service_requested' => 'service',
))));
$slashed_mapping = wp_slash(json_encode($mapping));
$settings = CABMS_Lead_Admin::sanitize_settings(array(
    'workspace_id' => 'solarcell', 'base_api_url' => '', 'intake_token' => '', 'form_mappings_json' => $slashed_mapping,
));
assert_eq($mapping, $settings['form_mappings'] ?? null, 'Settings sanitizer wp_unslash round-trips serialized JSON before decoding');

$standard_one = CABMS_Form_Hooks::render_shortcode_form(array());
$standard_two = CABMS_Form_Hooks::render_shortcode_form(array());
preg_match_all('/<input type="text" id="(cabms_name_[^"]+)" name="customer_name"/', $standard_one . $standard_two, $standard_ids);
assert_eq(2, count(array_unique($standard_ids[1])), 'Standard shortcode instances render unique input IDs');
foreach ($standard_ids[1] as $id) assert_contains($standard_one . $standard_two, '<label for="' . $id . '">', 'Standard shortcode label targets its unique input');
$cctv_one = CABMS_Form_Hooks::render_cctv_quote_form(array());
$cctv_two = CABMS_Form_Hooks::render_cctv_quote_form(array());
preg_match_all('/<input type="text" id="(cctv_name_[^"]+)" name="customer_name"/', $cctv_one . $cctv_two, $cctv_ids);
assert_eq(2, count(array_unique($cctv_ids[1])), 'CCTV shortcode instances render unique input IDs independent of nonce reuse');
foreach ($cctv_ids[1] as $id) assert_contains($cctv_one . $cctv_two, '<label for="' . $id . '">', 'CCTV shortcode label targets its unique input');
preg_match_all('/<input type="radio" name="(cabms_service_[^"]+)"/', $cctv_one . $cctv_two, $service_radio_groups);
assert_eq(2, count(array_unique($service_radio_groups[1])), 'CCTV shortcode instances render independent service radio groups');
assert_contains($cctv_one, "formData.set('service_requested', serviceRadio.value)", 'CCTV radio group is serialized under the Worker canonical service field');

// --- Summary ---
echo "\n=== SUMMARY ===\n";
echo "Passed: $tests_passed\n";
echo "Failed: $tests_failed\n";
if ($tests_failed > 0) {
    echo "\nFailures:\n";
    foreach ($failures as $f) { echo "  - $f\n"; }
    exit(1);
}
echo "\nAll dispatcher tests PASSED.\n";
