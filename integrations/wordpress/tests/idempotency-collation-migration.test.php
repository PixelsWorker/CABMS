<?php
/** Focused case-sensitive-key migration regression; run only in disposable WP/MySQL. */
require '/var/www/html/wp-load.php';

global $wpdb;
$original_prefix = $wpdb->prefix;
$original_version = get_option('cabms_lead_relay_schema_version', false);
$suffix = bin2hex(random_bytes(4));
$scratch_prefix = 'wp_idem_prop_' . $suffix . '_';
$wpdb->prefix = $scratch_prefix;
$submission_table = $scratch_prefix . 'cabms_lead_submissions';
$correction_table = $scratch_prefix . 'cabms_lead_corrections';
$passed = 0;

function migration_check($condition, $message) {
    global $passed;
    if (!$condition) throw new RuntimeException('FAIL: ' . $message);
    $passed++;
    echo 'PASS: ' . $message . "\n";
}

function insert_probe_key($key) {
    global $wpdb;
    $table = CABMS_Lead_DB::get_table_name();
    $now = current_time('mysql', true);
    return $wpdb->insert($table, array(
        'workspace_id' => 'solarcell', 'idempotency_key' => $key,
        'customer_name' => 'Synthetic', 'email' => 'synthetic@example.invalid',
        'phone' => '12345678', 'service_requested' => 'Synthetic',
        'raw_payload' => '{"synthetic":true}', 'created_at' => $now, 'updated_at' => $now,
    ));
}

try {
    // Create only uniquely prefixed scratch tables in the disposable test DB.
    CABMS_Lead_DB::create_table();
    $status = $wpdb->get_row($wpdb->prepare('SHOW TABLE STATUS WHERE Name = %s', $submission_table));
    migration_check(is_object($status) && strcasecmp((string) $status->Engine, 'InnoDB') === 0, 'scratch submissions table is transactional');
    $before = $wpdb->get_row($wpdb->prepare("SHOW FULL COLUMNS FROM `$submission_table` LIKE %s", 'idempotency_key'));
    $original_collation = is_object($before) ? (string) $before->Collation : '';
    migration_check($original_collation !== '' && stripos($original_collation, '_ci') !== false, 'scratch key column begins case-insensitive');

    migration_check(insert_probe_key('Key-A') !== false, 'legacy key inserts before migration');
    $before_lookup = $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM `$submission_table` WHERE idempotency_key = %s", 'key-a'));
    migration_check((int) $before_lookup === 1, 'case variant aliases the legacy key under its current collation');
    $original_hex = $wpdb->get_var($wpdb->prepare("SELECT HEX(idempotency_key) FROM `$submission_table` WHERE idempotency_key = %s", 'Key-A'));

    // Load the proposed class in a namespace alongside the active plugin class.
    $proposal_path = __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-db.php';
    $proposal_source = file_get_contents($proposal_path);
    if (!is_string($proposal_source)) throw new RuntimeException('Could not read proposed migration class.');
    $proposal_source = preg_replace('/^\s*<\?php/', '', $proposal_source, 1);
    $proposal_source = preg_replace('/\?>\s*$/', '', $proposal_source);
    eval("namespace CABMS_Idempotency_Proposal;\n" . $proposal_source);

    update_option('cabms_lead_relay_schema_version', '4', false);
    migration_check(CABMS_Idempotency_Proposal\CABMS_Lead_DB::ensure_schema(), 'version 4 upgrades through the proposed versioned migration');
    migration_check(get_option('cabms_lead_relay_schema_version') === '5', 'schema version advances only after verification');
    $after = $wpdb->get_row($wpdb->prepare("SHOW FULL COLUMNS FROM `$submission_table` LIKE %s", 'idempotency_key'));
    migration_check(is_object($after) && $after->Collation === 'utf8mb4_bin', 'postflight confirms utf8mb4_bin');
    migration_check($wpdb->get_var($wpdb->prepare("SELECT HEX(idempotency_key) FROM `$submission_table` WHERE BINARY idempotency_key = BINARY %s", 'Key-A')) === $original_hex, 'existing idempotency-key bytes are preserved');

    migration_check((int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM `$submission_table` WHERE idempotency_key = %s", 'key-a')) === 0, 'lowercase lookup no longer aliases existing uppercase key');
    migration_check(insert_probe_key('key-a') !== false, 'case-only distinct key is accepted after migration');
    migration_check((int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM `$submission_table` WHERE idempotency_key = %s", 'Key-A')) === 1, 'uppercase lookup resolves only its exact key');
    migration_check(insert_probe_key('Key-A') === false, 'exact duplicate remains rejected by unique index');

    $rollback_sql = "ALTER TABLE `$submission_table` MODIFY `idempotency_key` varchar(128) CHARACTER SET utf8mb4 COLLATE `$original_collation` NOT NULL";
    migration_check($wpdb->query($rollback_sql) === false, 'rollback is blocked while case-only keys coexist');
    $wpdb->delete($submission_table, array('idempotency_key' => 'key-a'), array('%s'));
    migration_check($wpdb->query($rollback_sql) !== false, 'rollback succeeds after case-only key is reconciled');
    $rolled_back = $wpdb->get_row($wpdb->prepare("SHOW FULL COLUMNS FROM `$submission_table` LIKE %s", 'idempotency_key'));
    migration_check(is_object($rolled_back) && $rolled_back->Collation === $original_collation, 'rollback restores the recorded original collation');

    echo "RESULT: {$passed} checks, 0 failures\n";
} finally {
    $wpdb->query("DROP TABLE IF EXISTS `$correction_table`");
    $wpdb->query("DROP TABLE IF EXISTS `$submission_table`");
    $wpdb->prefix = $original_prefix;
    if ($original_version === false) delete_option('cabms_lead_relay_schema_version');
    else update_option('cabms_lead_relay_schema_version', $original_version, false);
}
