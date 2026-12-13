<?php
/**
 * Isolated schema-upgrade test for the existing WordPress queue table.
 * Usage: php tests/schema-upgrade-test.php
 */

$fixture_root = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'cabms-wp-schema-' . bin2hex(random_bytes(6));
$upgrade_include = $fixture_root . DIRECTORY_SEPARATOR . 'wp-admin' . DIRECTORY_SEPARATOR . 'includes';
mkdir($upgrade_include, 0777, true);
file_put_contents($upgrade_include . DIRECTORY_SEPARATOR . 'upgrade.php', "<?php // dbDelta is supplied by this harness.\n");
define('ABSPATH', $fixture_root . DIRECTORY_SEPARATOR);

$GLOBALS['CABMS_TEST_OPTIONS'] = array();
function get_option($name, $default = false) {
    return $GLOBALS['CABMS_TEST_OPTIONS'][$name] ?? $default;
}
function update_option($name, $value, $autoload = null) {
    $GLOBALS['CABMS_TEST_OPTIONS'][$name] = $value;
    return true;
}
function wp_generate_uuid4() { return '00000000-0000-4000-8000-000000000013'; }
function current_time($type = 'mysql', $gmt = 1) { return gmdate('Y-m-d H:i:s'); }
function wp_json_encode($value, $flags = 0) { return json_encode($value, $flags); }
function sanitize_text_field($value) { return is_string($value) ? trim(strip_tags($value)) : ''; }
function sanitize_email($value) { return is_string($value) ? trim($value) : ''; }
function sanitize_textarea_field($value) { return is_string($value) ? trim(strip_tags($value)) : ''; }
function esc_url_raw($value) { return is_string($value) ? trim($value) : ''; }

class CABMS_Schema_Upgrade_Test_DB {
    public $prefix = 'wp_';
    public $columns = array(
        'id' => true, 'idempotency_key' => true, 'raw_payload' => true,
        'customer_name' => 'varchar(255)', 'email' => 'varchar(255)', 'phone' => 'varchar(64)', 'service_requested' => 'varchar(255)',
    );
    public $tables = array();
    public $table_engines = array('wp_cabms_lead_submissions' => 'InnoDB');
    public $indexes = array('wp_cabms_lead_submissions' => array('uk_idempotency', 'idx_sync_status', 'idx_workspace', 'idx_created_at'));
    public $dbdelta_calls = 0;
    public $query_calls = 0;
    public $column_type_reads = 0;
    public $fail_upgrade = false;
    public $submission = null;
    public $corrections = array();
    public $insert_id = 0;
    public $idempotency_collation = 'utf8mb4_unicode_520_ci';
    public $fail_collation_upgrade = false;

    public function get_charset_collate() { return ''; }
    public function prepare($query, ...$args) {
        $index = 0;
        return preg_replace_callback('/%[sd]/', function ($placeholder) use (&$index, $args) {
            $argument = $args[$index++] ?? null;
            if ($placeholder[0] === '%s') return "'" . str_replace("'", "''", (string) $argument) . "'";
            return (string) (int) $argument;
        }, $query);
    }
    public function get_var($query) {
        if (strpos($query, "SHOW COLLATION LIKE 'utf8mb4_bin'") !== false) return 'utf8mb4_bin';
        if (strpos($query, 'SHOW TABLES LIKE') !== false) {
            preg_match("/SHOW TABLES LIKE '([^']+)'/", $query, $matches);
            $table = $matches[1] ?? '';
            return !empty($this->tables[$table]) ? $table : null;
        }
        if (preg_match("/SHOW COLUMNS FROM [^ ]+ LIKE '([^']+)'/", $query, $matches)) {
            $column = $matches[1];
            if (!isset($this->columns[$column])) return null;
            return in_array($column, array('customer_name', 'email', 'phone', 'service_requested'), true) ? $this->columns[$column] : $column;
        }
        return null;
    }
    public function query($query) {
        $this->query_calls++;
        if (strpos($query, 'ALTER TABLE') !== false && strpos($query, 'idempotency_key') !== false) {
            if ($this->fail_collation_upgrade) return false;
            $this->idempotency_collation = 'utf8mb4_bin';
            return 0;
        }
        if (strpos($query, "SET sync_status = 'correction_in_progress'") !== false) {
            preg_match('/WHERE id = (\d+)/', $query, $id_match);
            $required_id = (int) ($id_match[1] ?? 0);
            if (!$this->submission || $this->submission->id !== $required_id
                || $this->submission->sync_status !== 'review_required' || $this->submission->retry_count !== 0
                || $this->submission->http_status !== null || $this->submission->cabms_enquiry_id !== null
                || $this->submission->dispatch_claim_token !== null) return 0;
            $this->submission->sync_status = 'correction_in_progress';
            $this->submission->updated_at = gmdate('Y-m-d H:i:s');
            return 1;
        }
        if (strpos($query, "SET sync_status = 'dispatching'") !== false) {
            preg_match('/WHERE id = (\d+)/', $query, $id_match);
            preg_match("/dispatch_claim_token = '([^']+)'/", $query, $token_match);
            $required_id = (int) ($id_match[1] ?? 0);
            $row = $this->submission;
            $eligible = $row && $row->id === $required_id && $row->http_status === null
                && $row->cabms_enquiry_id === null && $row->dispatch_claim_token === null
                && (($row->sync_status === 'pending' && $row->retry_count === 0)
                    || $row->sync_status === 'configuration_blocked'
                    || ($row->sync_status === 'retryable' && $row->retry_count < 5 && !empty($row->retry_after) && strtotime($row->retry_after . ' UTC') <= time())
                    || ($row->sync_status === 'dispatching' && strtotime($row->updated_at . ' UTC') <= time() - 1200));
            if (!$eligible || empty($token_match[1])) return 0;
            $row->sync_status = 'dispatching';
            $row->dispatch_claim_token = $token_match[1];
            $row->updated_at = gmdate('Y-m-d H:i:s');
            return 1;
        }
        if (strpos($query, "SET sync_status = 'review_required'") !== false) {
            preg_match('/WHERE id = (\d+)/', $query, $id_match);
            preg_match('/INTERVAL (\d+) SECOND/', $query, $age_match);
            $required_id = (int) ($id_match[1] ?? 0);
            $age = (int) ($age_match[1] ?? 0);
            if (!$this->submission || $this->submission->id !== $required_id
                || $this->submission->sync_status !== 'correction_in_progress'
                || $this->submission->retry_count !== 0 || $this->submission->http_status !== null
                || $this->submission->cabms_enquiry_id !== null || $this->submission->dispatch_claim_token !== null
                || strtotime($this->submission->updated_at . ' UTC') > time() - $age) return 0;
            $this->submission->sync_status = 'review_required';
            $this->submission->updated_at = gmdate('Y-m-d H:i:s');
            return 1;
        }
        return 1;
    }
    public function get_row($query) {
        if (strpos($query, 'SHOW TABLE STATUS') !== false) {
            preg_match("/Name = '([^']+)'/", $query, $matches);
            $table = $matches[1] ?? '';
            return isset($this->table_engines[$table]) ? (object) array('Engine' => $this->table_engines[$table]) : null;
        }
        if (strpos($query, 'SHOW FULL COLUMNS') !== false && strpos($query, 'idempotency_key') !== false) {
            return (object) array('Field' => 'idempotency_key', 'Type' => 'varchar(128)', 'Null' => 'NO', 'Collation' => $this->idempotency_collation);
        }
        if (strpos($query, 'SHOW INDEX') !== false && strpos($query, 'uk_idempotency') !== false) {
            return (object) array('Key_name' => 'uk_idempotency', 'Column_name' => 'idempotency_key', 'Non_unique' => 0);
        }
        if (preg_match("/SHOW COLUMNS FROM [^ ]+ LIKE '([^']+)'/", $query, $matches)) {
            $column = $matches[1];
            if (!isset($this->columns[$column])) return null;
            $this->column_type_reads++;
            $type = in_array($column, array('customer_name', 'email', 'phone', 'service_requested'), true)
                ? $this->columns[$column]
                : 'varchar(64)';
            return (object) array('Field' => $column, 'Type' => $type);
        }
        if (strpos($query, 'wp_cabms_lead_corrections') !== false) {
            preg_match('/submission_id = (\d+)/', $query, $matches);
            $matches_for_submission = array_values(array_filter($this->corrections, fn($event) => $event['submission_id'] === (int) ($matches[1] ?? 0)));
            return empty($matches_for_submission) ? null : (object) end($matches_for_submission);
        }
        return $this->submission;
    }
    public function insert($table, $data, $formats = array()) {
        if ($table === 'wp_cabms_lead_submissions') {
            $this->insert_id = 99;
            $data['id'] = $this->insert_id;
            $data['retry_count'] = 0;
            $data['dispatch_claim_token'] = null;
            $this->submission = (object) $data;
            return 1;
        }
        if ($table !== 'wp_cabms_lead_corrections') return false;
        $this->insert_id = count($this->corrections) + 1;
        $data['id'] = $this->insert_id;
        $this->corrections[] = $data;
        return 1;
    }
    public function update($table, $data, $where, $formats = array(), $where_formats = array()) {
        if ($table !== 'wp_cabms_lead_submissions' || !$this->submission) return false;
        foreach ($where as $key => $value) {
            if (($this->submission->$key ?? null) !== $value) return 0;
        }
        foreach ($data as $key => $value) $this->submission->$key = $value;
        return 1;
    }
}

$GLOBALS['wpdb'] = new CABMS_Schema_Upgrade_Test_DB();
$GLOBALS['wpdb']->submission = (object) array(
    'id' => 3, 'customer_name' => str_repeat('N', 255), 'email' => str_repeat('e', 240) . '@x.invalid',
    'phone' => str_repeat('4', 64), 'service_requested' => str_repeat('S', 255),
);
$legacy_values = array_map('strlen', array(
    $GLOBALS['wpdb']->submission->customer_name, $GLOBALS['wpdb']->submission->email,
    $GLOBALS['wpdb']->submission->phone, $GLOBALS['wpdb']->submission->service_requested,
));
function dbDelta($sql) {
    $db = $GLOBALS['wpdb'];
    $db->dbdelta_calls++;
    if (!$db->fail_upgrade && preg_match('/^\s*dispatch_claim_token\s+varchar\(64\)/mi', $sql)) {
        $db->columns['dispatch_claim_token'] = true;
    }
    if (!$db->fail_upgrade && preg_match('/CREATE TABLE\s+(wp_cabms_lead_submissions)/i', $sql)) {
        foreach (array('customer_name', 'email', 'phone', 'service_requested') as $field) {
            if (preg_match('/^\s*' . $field . '\s+text\b/mi', $sql)) $db->columns[$field] = 'text';
        }
        preg_match_all('/^\s*(?:UNIQUE KEY|KEY)\s+([A-Za-z0-9_]+)/mi', $sql, $matches);
        $db->indexes['wp_cabms_lead_submissions'] = $matches[1];
    }
    if (!$db->fail_upgrade && preg_match('/CREATE TABLE\s+(wp_cabms_lead_corrections)/i', $sql, $matches)) {
        $db->tables[$matches[1]] = true;
        $db->table_engines[$matches[1]] = 'InnoDB';
    }
    return array();
}

require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-db.php';

$GLOBALS['wpdb']->tables['wp_cabms_lead_submissions'] = true;
$passed = 0;
$failed = 0;
function check($condition, $message) {
    global $passed, $failed;
    if ($condition) {
        $passed++;
        echo "PASS: $message\n";
    } else {
        $failed++;
        echo "FAIL: $message\n";
    }
}

check(!isset($GLOBALS['wpdb']->columns['dispatch_claim_token']), 'Fixture begins as an existing table without the claim token column');
check(CABMS_Lead_DB::ensure_schema(), 'Unversioned existing schema upgrades successfully');
check($GLOBALS['wpdb']->column_type_reads === 4, 'Schema upgrade reads each bounded field type from the SHOW COLUMNS Type value');
check(isset($GLOBALS['wpdb']->columns['dispatch_claim_token']), 'Upgrade adds the dispatch claim token column');
check($GLOBALS['wpdb']->columns['customer_name'] === 'text' && $GLOBALS['wpdb']->columns['email'] === 'text'
    && $GLOBALS['wpdb']->columns['phone'] === 'text' && $GLOBALS['wpdb']->columns['service_requested'] === 'text', 'Upgrade widens all bounded display fields to TEXT');
check(array_map('strlen', array($GLOBALS['wpdb']->submission->customer_name, $GLOBALS['wpdb']->submission->email, $GLOBALS['wpdb']->submission->phone, $GLOBALS['wpdb']->submission->service_requested)) === $legacy_values, 'Schema upgrade preserves existing field values');
check($GLOBALS['wpdb']->indexes['wp_cabms_lead_submissions'] === array('uk_idempotency', 'idx_sync_status', 'idx_workspace', 'idx_created_at'), 'Existing idempotency and queue indexes remain intact');
check(!empty($GLOBALS['wpdb']->tables['wp_cabms_lead_corrections']), 'Upgrade creates the append-only correction audit table');
check(get_option('cabms_lead_relay_schema_version') === CABMS_Lead_DB::SCHEMA_VERSION, 'Schema version is recorded only after the column is verified');
check($GLOBALS['wpdb']->idempotency_collation === 'utf8mb4_bin', 'Schema v5 upgrades idempotency collation to utf8mb4_bin');
$dbdelta_after_upgrade = $GLOBALS['wpdb']->dbdelta_calls;
check(CABMS_Lead_DB::ensure_schema(), 'Current schema version is accepted without another upgrade');
check($GLOBALS['wpdb']->dbdelta_calls === $dbdelta_after_upgrade, 'Current schema does not rerun dbDelta');

$GLOBALS['wpdb']->idempotency_collation = 'utf8mb4_unicode_520_ci';
$GLOBALS['wpdb']->fail_collation_upgrade = true;
update_option('cabms_lead_relay_schema_version', '4', false);
check(!CABMS_Lead_DB::ensure_schema(), 'Failed idempotency collation change keeps the schema unavailable');
check(get_option('cabms_lead_relay_schema_version') === '4', 'Failed collation change does not advance schema version');
$GLOBALS['wpdb']->fail_collation_upgrade = false;
check(CABMS_Lead_DB::ensure_schema(), 'Retry completes collation migration from version 4');
check(get_option('cabms_lead_relay_schema_version') === CABMS_Lead_DB::SCHEMA_VERSION, 'Schema version advances after verified collation retry');

$before_nontransactional_check = $GLOBALS['wpdb']->dbdelta_calls;
$GLOBALS['wpdb']->table_engines['wp_cabms_lead_submissions'] = 'MyISAM';
update_option('cabms_lead_relay_schema_version', '0', false);
check(!CABMS_Lead_DB::ensure_schema(), 'Existing nontransactional table fails schema check closed');
check($GLOBALS['wpdb']->dbdelta_calls === $before_nontransactional_check, 'Nontransactional existing table is rejected before dbDelta can alter it');
$GLOBALS['wpdb']->table_engines['wp_cabms_lead_submissions'] = 'InnoDB';
update_option('cabms_lead_relay_schema_version', CABMS_Lead_DB::SCHEMA_VERSION, false);

update_option('cabms_lead_relay_schema_version', '0', false);
unset($GLOBALS['wpdb']->columns['dispatch_claim_token']);
$GLOBALS['wpdb']->fail_upgrade = false;
$GLOBALS['wpdb']->submission = (object) array('id' => 13, 'sync_status' => 'pending', 'retry_count' => 0,
    'retry_after' => null, 'http_status' => null, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null,
    'updated_at' => gmdate('Y-m-d H:i:s'));
$claim_before_upgrade = CABMS_Lead_DB::claim_submission(13);
check(is_string($claim_before_upgrade) && $claim_before_upgrade !== '', 'Existing eligible pending row is claimed after automatic legacy schema upgrade');
check(isset($GLOBALS['wpdb']->columns['dispatch_claim_token']), 'Claim query sees the new column after automatic upgrade');
check($GLOBALS['wpdb']->submission->sync_status === 'dispatching' && $GLOBALS['wpdb']->submission->dispatch_claim_token === $claim_before_upgrade, 'Post-upgrade claim query atomically stores status and returned ownership token on the eligible row');
$GLOBALS['wpdb']->submission = (object) array('id' => 14, 'sync_status' => 'failed', 'retry_count' => 5,
    'retry_after' => null, 'http_status' => 503, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null,
    'updated_at' => gmdate('Y-m-d H:i:s'));
check(CABMS_Lead_DB::claim_submission(14) === false, 'Schema-upgraded claim refuses an ineligible failed row');

update_option('cabms_lead_relay_schema_version', '0', false);
unset($GLOBALS['wpdb']->columns['dispatch_claim_token']);
$GLOBALS['wpdb']->fail_upgrade = true;
check(!CABMS_Lead_DB::ensure_schema(), 'Failed schema upgrade is reported as unavailable');
check(get_option('cabms_lead_relay_schema_version') === '0', 'Failed upgrade does not advance the stored schema version');
$before_claim_query = $GLOBALS['wpdb']->query_calls;
check(CABMS_Lead_DB::claim_submission(12) === false, 'Queue claim fails closed while the schema is outdated');
check($GLOBALS['wpdb']->query_calls === $before_claim_query, 'No claim SQL runs before the required column exists');

$GLOBALS['wpdb']->fail_upgrade = false;
$GLOBALS['wpdb']->submission = (object) array(
    'id' => 55, 'workspace_id' => 'smart_home', 'sync_status' => 'review_required', 'retry_count' => 0,
    'http_status' => null, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null,
    'raw_payload' => '{"workspace_id":"smart_home","service_requested":""}',
);
$original = $GLOBALS['wpdb']->submission->raw_payload;
$corrected_payload = '{"workspace_id":"smart_home","service_requested":"Security"}';
$corrected_hash = hash('sha256', $corrected_payload);
$audit_id = CABMS_Lead_DB::append_review_correction(55, 8, '["service_requested"]', hash('sha256', $original), $corrected_payload, $corrected_hash, 'smart_home', 'smart_home');
check(is_int($audit_id) && $audit_id > 0, 'Pristine review row accepts an append-only correction event');
check($GLOBALS['wpdb']->submission->raw_payload === $original, 'Correction preserves original raw payload bytes');
check($GLOBALS['wpdb']->submission->sync_status === 'pending', 'Successful correction atomically unlocks only first dispatch');
check(count($GLOBALS['wpdb']->corrections) === 1, 'Correction event is appended to the separate audit table');
check(CABMS_Lead_DB::append_review_correction(55, 8, '["service_requested"]', hash('sha256', $original), $corrected_payload, $corrected_hash, 'smart_home', 'smart_home') === false, 'Row cannot be corrected again after leaving review_required');
check(count($GLOBALS['wpdb']->corrections) === 1, 'Denied later correction does not mutate append-only history');
$GLOBALS['wpdb']->submission = (object) array(
    'id' => 56, 'sync_status' => 'correction_in_progress', 'retry_count' => 0,
    'http_status' => null, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null,
    'updated_at' => gmdate('Y-m-d H:i:s'), 'raw_payload' => '{}',
);
check(!CABMS_Lead_DB::is_stale_review_correction($GLOBALS['wpdb']->submission), 'Correction reservation under ten minutes is not recoverable');
check(!CABMS_Lead_DB::recover_stale_review_correction(56), 'Non-stale correction reservation cannot be manually released');
$GLOBALS['wpdb']->submission->updated_at = gmdate('Y-m-d H:i:s', time() - CABMS_Lead_DB::REVIEW_CORRECTION_STALE_AFTER_SECONDS - 1);
check(CABMS_Lead_DB::is_stale_review_correction($GLOBALS['wpdb']->submission), 'Correction reservation beyond the operational threshold is eligible for review');
check(CABMS_Lead_DB::recover_stale_review_correction(56), 'Authorized recovery primitive returns only the stale reservation to review');
check($GLOBALS['wpdb']->submission->sync_status === 'review_required', 'Crash recovery never queues or dispatches the enquiry');

$worker_service = str_repeat('S', 500);
$worker_payload = wp_json_encode(array('workspace_id' => 'solarcell', 'customer_name' => 'Service fixture', 'email' => 'service@example.invalid', 'phone' => '0412345678', 'service_requested' => $worker_service));
$inserted_service = CABMS_Lead_DB::insert_submission(array('workspace_id' => 'solarcell', 'customer_name' => 'Service fixture', 'email' => 'service@example.invalid', 'phone' => '0412345678', 'service_requested' => $worker_service), 'schema-service-500', $worker_payload);
check($inserted_service === 99 && strlen($GLOBALS['wpdb']->submission->service_requested) === 500, 'Existing queue table accepts a Worker-valid 500-character service');
$bounded = str_repeat('x', 8192);
$bounded_payload = wp_json_encode(array('workspace_id' => 'solarcell', 'customer_name' => $bounded, 'email' => $bounded, 'phone' => $bounded, 'service_requested' => $bounded));
$bounded_id = CABMS_Lead_DB::insert_submission(array('workspace_id' => 'solarcell', 'customer_name' => $bounded, 'email' => $bounded, 'phone' => $bounded, 'service_requested' => $bounded), 'schema-bounded-8192', $bounded_payload);
check($bounded_id === 99 && strlen($GLOBALS['wpdb']->submission->customer_name) === 8192
    && strlen($GLOBALS['wpdb']->submission->email) === 8192 && strlen($GLOBALS['wpdb']->submission->phone) === 8192
    && strlen($GLOBALS['wpdb']->submission->service_requested) === 8192, 'Queue stores complete bounded 8,192-byte mapped fields for review');

echo "Summary: $passed passed, $failed failed\n";
unlink($upgrade_include . DIRECTORY_SEPARATOR . 'upgrade.php');
rmdir($upgrade_include);
rmdir(dirname($upgrade_include));
rmdir($fixture_root);
exit($failed === 0 ? 0 : 1);
