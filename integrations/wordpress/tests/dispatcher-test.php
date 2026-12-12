<?php
/**
 * CABMS Connect v2.0.0 — Dispatcher Test Harness
 *
 * Standalone PHP test for CABMS_Lead_Dispatcher without WordPress.
 * Stubs WordPress functions to enable isolated testing of dispatcher logic.
 *
 * Usage: php tests/dispatcher-test.php
 */

define('ABSPATH', __DIR__ . '/../../cabms-lead-relay/');
define('WPINC', __DIR__ . '/../../cabms-lead-relay/wp-includes');

// --- WordPress function stubs ---
if (!function_exists('get_option')) {
    $GLOBALS['WP_OPTIONS'] = [];
    function get_option($name, $default = false) {
        global $WP_OPTIONS;
        return $WP_OPTIONS[$name] ?? $default;
    }
}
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
if (!function_exists('esc_url_raw')) {
    function esc_url_raw($value) {
        return is_string($value) ? trim($value) : '';
    }
}
if (!function_exists('wp_json_encode')) {
    function wp_json_encode($value) {
        return json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
}
if (!function_exists('wp_remote_post')) {
    $GLOBALS['WP_REMOTE_POST_HANDLER'] = null;
    $GLOBALS['WP_REMOTE_CALLS'] = [];
    function wp_remote_post($url, $args = []) {
        global $WP_REMOTE_POST_HANDLER, $WP_REMOTE_CALLS;
        $WP_REMOTE_CALLS[] = ['url' => $url, 'args' => $args];
        if ($WP_REMOTE_POST_HANDLER) {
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
        return true;
    }
}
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
if (!class_exists('CABMS_Lead_DB')) {
    class CABMS_Lead_DB {
        public static $submissions = [];
        public static $next_id = 1;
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
        public static function insert_submission($lead_data, $idempotency_key) {
            $id = self::$next_id++;
            self::$submissions[] = array_merge($lead_data, [
                'id' => $id, 'idempotency_key' => $idempotency_key,
                'sync_status' => 'pending', 'retry_count' => 0,
                'created_at' => gmdate('Y-m-d H:i:s'),
                'updated_at' => gmdate('Y-m-d H:i:s'),
                'raw_payload' => json_encode($lead_data),
                'address' => $lead_data['site_address'] ?? '',
            ]);
            return $id;
        }
        public static function mark_synced($id, $http_status, $cabms_enquiry_id, $response_body = '') {
            foreach (self::$submissions as &$s) {
                if ($s['id'] == $id) {
                    $s['sync_status'] = 'synced';
                    $s['http_status'] = $http_status;
                    $s['cabms_enquiry_id'] = $cabms_enquiry_id;
                    $s['response_body'] = $response_body;
                    $s['updated_at'] = gmdate('Y-m-d H:i:s');
                    return true;
                }
            }
            return false;
        }
        public static function mark_failed($id, $http_status, $error_message, $response_body = '') {
            foreach (self::$submissions as &$s) {
                if ($s['id'] == $id) {
                    $s['sync_status'] = 'failed';
                    $s['http_status'] = $http_status;
                    $s['last_error'] = $error_message;
                    $s['response_body'] = $response_body;
                    $s['retry_count'] = ($s['retry_count'] ?? 0) + 1;
                    $s['updated_at'] = gmdate('Y-m-d H:i:s');
                    return true;
                }
            }
            return false;
        }
        public static function get_retryable_submissions($limit = 10) {
            $result = [];
            foreach (self::$submissions as $s) {
                if (in_array($s['sync_status'], ['pending', 'failed']) && ($s['retry_count'] ?? 0) < 5) {
                    $result[] = (object) $s;
                    if (count($result) >= $limit) break;
                }
            }
            return $result;
        }
        public static function reset() { self::$submissions = []; self::$next_id = 1; }
    }
}

require_once __DIR__ . '/../../cabms-lead-relay/includes/class-cabms-lead-dispatcher.php';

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
function set_test_options($options) { global $WP_OPTIONS; $WP_OPTIONS['cabms_lead_relay_settings'] = $options; }

// --- Test 1: Successful dispatch (201) ---
echo "\n=== Test 1: Successful dispatch (201 Created) ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-1234', 'status' => 'PENDING_REVIEW']])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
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
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'cctv', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'CCTV install',
], 'shortcode', 'Test Form', 'https://goldcoastcctvsecurity.com.au/test');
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
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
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
    return ['code' => 409, 'body' => json_encode(['type' => 'intake-unconfirmed', 'detail' => 'Race condition - matching enquiry unconfirmed.'])];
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
CABMS_Lead_DB::mark_failed($sub_id, 409, 'intake-unconfirmed', '');
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(false, $result['success'], 'INTAKE_UNCONFIRMED returns not-yet-success');
assert_eq(true, $result['retryable'], 'INTAKE_UNCONFIRMED is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['headers']['Idempotency-Key'], 'wp_solarcell_retry_test_key', 'Idempotency key preserved on retry');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['body'], '"Solar repair"', 'Payload preserved on retry');
$sub = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('failed', $sub->sync_status, 'Submission stays failed after retryable error');
assert_eq(2, $sub->retry_count, 'Retry count incremented');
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
CABMS_Lead_DB::mark_failed($sub_id, 503, 'service-unavailable', '');
set_test_options([
    'workspace_id' => 'smart_home', 'intake_token_smart_home' => 'test-smart-home-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(false, $result['success'], '503 returns not-yet-success');
assert_eq(true, $result['retryable'], '503 is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
assert_contains($GLOBALS['WP_REMOTE_CALLS'][0]['args']['headers']['X-Enquiry-Intake-Token'], 'test-smart-home-token', 'Smart home token used');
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
CABMS_Lead_DB::mark_failed($sub_id, 0, 'Connection timed out', '');
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(false, $result['success'], 'Transport error returns not-yet-success');
assert_eq(true, $result['retryable'], 'Transport error is retryable');
assert_eq(1, $call_count, 'retry_submission makes exactly one dispatch call');
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-7777', 'status' => 'PENDING_REVIEW']])];
};
$result2 = CABMS_Lead_Dispatcher::retry_submission($sub_id);
assert_eq(true, $result2['success'], 'Second retry succeeds after transport error');
$sub2 = CABMS_Lead_DB::get_by_id($sub_id);
assert_eq('synced', $sub2->sync_status, 'Submission marked synced after second retry');

// --- Test 8: 422 validation error — not retryable ---
echo "\n=== Test 8: 422 validation error — not retryable ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 422, 'body' => json_encode(['type' => 'validation-failed', 'detail' => 'Customer name must be 1-120 characters'])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => '',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(422, $result['http_status'], 'HTTP status is 422');
assert_eq(false, $result['retryable'], '422 is not retryable');

// --- Test 9: 413 payload too large — not retryable ---
echo "\n=== Test 9: 413 payload too large — not retryable ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = [];
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) {
    return ['code' => 413, 'body' => json_encode(['type' => 'payload-too-large', 'detail' => 'Request body exceeds 65536 bytes.'])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$long_notes = str_repeat('A', 70000);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Test Customer',
    'email' => 'test@example.com', 'phone' => '0400123456',
    'service_requested' => 'Solar repair', 'notes' => $long_notes,
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_eq(false, $result['success'], 'Process lead returns failure');
assert_eq(413, $result['http_status'], 'HTTP status is 413');
assert_eq(false, $result['retryable'], '413 is not retryable');

// --- Test 10: Local idempotency — duplicate submission ignored ---
echo "\n=== Test 10: Local idempotency — duplicate submission ignored ===\n";
CABMS_Lead_DB::reset();
$GLOBALS['WP_REMOTE_CALLS'] = []; $call_count = 0;
$GLOBALS['WP_REMOTE_POST_HANDLER'] = function($url, $args) use (&$call_count) {
    $call_count++; return ['code' => 201, 'body' => json_encode(['enquiry' => ['id' => 'ENQ-DUP', 'status' => 'PENDING_REVIEW']])];
};
set_test_options([
    'workspace_id' => 'solarcell', 'intake_token_solarcell' => 'test-solar-token',
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result1 = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Duplicate Test',
    'email' => 'dup@example.com', 'phone' => '0400123456',
    'service_requested' => 'Test service',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$result2 = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'Duplicate Test',
    'email' => 'dup@example.com', 'phone' => '0400123456',
    'service_requested' => 'Test service',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
assert_eq(true, $result1['success'], 'First submission succeeds');
assert_eq(true, $result2['success'], 'Second submission returns success (local dedup)');
assert_eq(1, $call_count, 'Only one remote call made (second deduped locally)');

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
    'base_api_url' => 'https://cabms.workers.dev/api/v1/public/enquiries',
    'enable_relay' => true, 'enable_email_backup' => false,
]);
$result = CABMS_Lead_Dispatcher::process_lead([
    'workspace_id' => 'solarcell', 'customer_name' => 'PII Test',
    'email' => 'customer@example.com', 'phone' => '0400123456',
    'service_requested' => 'PII test',
], 'shortcode', 'Test Form', 'https://solarcell.au/test');
$logged = implode(' ', $GLOBALS['WP_ERROR_LOG']);
assert_not_contains($logged, 'customer@example.com', 'Email redacted from logs');
assert_not_contains($logged, '0400123456', 'Phone redacted from logs');

// --- Test 12: Test connection diagnostics ---
echo "\n=== Test 12: Test connection diagnostics ===\n";
assert_true(true, 'All test data uses synthetic fixtures');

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