<?php
/**
 * CABMS Lead Database Management
 *
 * Manages the local wp_cabms_lead_submissions table for dual-write reliability,
 * local audit logging, idempotency checks, and retry mechanisms.
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Lead_DB {
    const SCHEMA_VERSION = '5';
    const REVIEW_CORRECTION_STALE_AFTER_SECONDS = 600;

    /**
     * Get table name with WordPress prefix
     */
    public static function get_table_name() {
        global $wpdb;
        return $wpdb->prefix . 'cabms_lead_submissions';
    }

    public static function get_correction_table_name() {
        global $wpdb;
        return $wpdb->prefix . 'cabms_lead_corrections';
    }

    /**
     * Create or update table schema on plugin activation
     */
    public static function create_table() {
        global $wpdb;
        $table_name = self::get_table_name();
        $charset_collate = $wpdb->get_charset_collate();

        $sql = "CREATE TABLE $table_name (
            id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
            workspace_id varchar(64) NOT NULL DEFAULT '',
            idempotency_key varchar(128) NOT NULL,
            customer_name text NOT NULL,
            email text NOT NULL,
            phone text NOT NULL,
            address text,
            service_requested text NOT NULL,
            notes text,
            source_type varchar(64) NOT NULL DEFAULT 'unknown',
            source_form_name varchar(255) NOT NULL DEFAULT '',
            source_page_url text,
            raw_payload longtext NOT NULL,
            sync_status varchar(32) NOT NULL DEFAULT 'pending',
            http_status smallint(5) unsigned DEFAULT NULL,
            cabms_enquiry_id varchar(128) DEFAULT NULL,
            response_body text DEFAULT NULL,
            retry_count tinyint(3) unsigned NOT NULL DEFAULT 0,
            retry_after datetime DEFAULT NULL,
            dispatch_claim_token varchar(64) DEFAULT NULL,
            last_error text DEFAULT NULL,
            created_at datetime NOT NULL,
            updated_at datetime NOT NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uk_idempotency (idempotency_key),
            KEY idx_sync_status (sync_status),
            KEY idx_workspace (workspace_id),
            KEY idx_created_at (created_at)
        ) $charset_collate ENGINE=InnoDB;";

        require_once(ABSPATH . 'wp-admin/includes/upgrade.php');
        dbDelta($sql);

        $corrections = self::get_correction_table_name();
        $correction_sql = "CREATE TABLE $corrections (
            id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
            submission_id bigint(20) unsigned NOT NULL,
            actor_user_id bigint(20) unsigned NOT NULL,
            changed_fields text NOT NULL,
            original_payload_sha256 char(64) NOT NULL,
            corrected_payload_sha256 char(64) NOT NULL,
            corrected_payload longtext NOT NULL,
            created_at datetime NOT NULL,
            PRIMARY KEY (id),
            KEY idx_submission_id (submission_id),
            KEY idx_created_at (created_at)
        ) $charset_collate ENGINE=InnoDB;";
        dbDelta($correction_sql);
    }

    /**
     * Apply a versioned schema upgrade before queue dispatch queries run.
     * Existing installations have no version option and are upgraded once.
     */
    public static function ensure_schema() {
        $installed_version = get_option('cabms_lead_relay_schema_version', '0');
        global $wpdb;
        $table_name = self::get_table_name();
        $audit_table = self::get_correction_table_name();
        // Do not let dbDelta touch an existing nontransactional installation.
        // Correction reservation and audit persistence require both tables to
        // support transactions; conversion is an operator migration decision.
        foreach (array($table_name, $audit_table) as $transaction_table) {
            $status = $wpdb->get_row($wpdb->prepare('SHOW TABLE STATUS WHERE Name = %s', $transaction_table));
            if (is_object($status) && isset($status->Engine) && strcasecmp((string) $status->Engine, 'InnoDB') !== 0) {
                error_log('[CABMS Lead Relay] Correction transactions require InnoDB for both tables; existing tables were not converted. Manual database review is required.');
                return false;
            }
            if (!$status && !empty($wpdb->last_error)) {
                error_log('[CABMS Lead Relay] Could not verify transaction table engines; schema work remains unavailable.');
                return false;
            }
        }
        if (version_compare((string) $installed_version, self::SCHEMA_VERSION, '<')) self::create_table();
        foreach (array($table_name, $audit_table) as $transaction_table) {
            $status = $wpdb->get_row($wpdb->prepare('SHOW TABLE STATUS WHERE Name = %s', $transaction_table));
            if (!is_object($status) || !isset($status->Engine) || strcasecmp((string) $status->Engine, 'InnoDB') !== 0) {
                error_log('[CABMS Lead Relay] Correction transactions require InnoDB for both tables; existing tables were not converted. Manual database review is required.');
                return false;
            }
        }
        if (version_compare((string) $installed_version, self::SCHEMA_VERSION, '>=')) {
            if (!self::idempotency_key_collation_is_ready($table_name)) {
                error_log('[CABMS Lead Relay] Idempotency-key collation does not match the case-sensitive schema; intake remains unavailable.');
                return false;
            }
            return true;
        }
        $column = $wpdb->get_var($wpdb->prepare("SHOW COLUMNS FROM $table_name LIKE %s", 'dispatch_claim_token'));
        if (!is_string($column) || $column !== 'dispatch_claim_token') {
            error_log('[CABMS Lead Relay] Queue schema upgrade did not complete; dispatch remains unavailable.');
            return false;
        }
        foreach (array('customer_name', 'email', 'phone', 'service_requested') as $field) {
            $column = $wpdb->get_row($wpdb->prepare("SHOW COLUMNS FROM $table_name LIKE %s", $field));
            $field_type = is_object($column) && isset($column->Type) ? $column->Type : null;
            if (!is_string($field_type) || strtolower($field_type) !== 'text') {
                error_log('[CABMS Lead Relay] Bounded enquiry field schema upgrade did not complete; dispatch remains unavailable.');
                return false;
            }
        }

        $correction_table = self::get_correction_table_name();
        $exists = $wpdb->get_var($wpdb->prepare('SHOW TABLES LIKE %s', $correction_table));
        if (!is_string($exists) || $exists !== $correction_table) {
            error_log('[CABMS Lead Relay] Correction audit schema upgrade did not complete; manual review dispatch remains unavailable.');
            return false;
        }

        // Schema version 5 aligns WordPress key equality with the Worker's
        // case-sensitive idempotency contract. Upgrade only after the queue's
        // shape, engine, and unique-key index have been verified.
        if (!self::upgrade_idempotency_key_collation($table_name)) {
            error_log('[CABMS Lead Relay] Idempotency-key collation upgrade did not complete; intake remains unavailable.');
            return false;
        }

        update_option('cabms_lead_relay_schema_version', self::SCHEMA_VERSION, false);
        return true;
    }

    /** Verify the exact key type, binary collation, and unique index. */
    private static function idempotency_key_collation_is_ready($table_name) {
        global $wpdb;
        if (!preg_match('/^[A-Za-z0-9_]+$/', (string) $table_name)) return false;
        $column = $wpdb->get_row($wpdb->prepare("SHOW FULL COLUMNS FROM `$table_name` LIKE %s", 'idempotency_key'));
        if (!is_object($column) || strtolower((string) ($column->Type ?? '')) !== 'varchar(128)'
            || strtoupper((string) ($column->Null ?? '')) !== 'NO'
            || (string) ($column->Collation ?? '') !== 'utf8mb4_bin') return false;
        $index = $wpdb->get_row($wpdb->prepare("SHOW INDEX FROM `$table_name` WHERE Key_name = %s AND Column_name = %s", 'uk_idempotency', 'idempotency_key'));
        return is_object($index) && isset($index->Non_unique) && (int) $index->Non_unique === 0;
    }

    /** Apply the version-5 collation change without changing key bytes. */
    private static function upgrade_idempotency_key_collation($table_name) {
        global $wpdb;
        if (!preg_match('/^[A-Za-z0-9_]+$/', (string) $table_name)) return false;
        if (self::idempotency_key_collation_is_ready($table_name)) return true;

        $column = $wpdb->get_row($wpdb->prepare("SHOW FULL COLUMNS FROM `$table_name` LIKE %s", 'idempotency_key'));
        if (!is_object($column) || strtolower((string) ($column->Type ?? '')) !== 'varchar(128)'
            || strtoupper((string) ($column->Null ?? '')) !== 'NO'
            || strpos((string) ($column->Collation ?? ''), 'utf8mb4_') !== 0) return false;
        $index = $wpdb->get_row($wpdb->prepare("SHOW INDEX FROM `$table_name` WHERE Key_name = %s AND Column_name = %s", 'uk_idempotency', 'idempotency_key'));
        if (!is_object($index) || !isset($index->Non_unique) || (int) $index->Non_unique !== 0) return false;
        $target = $wpdb->get_var("SHOW COLLATION LIKE 'utf8mb4_bin'");
        if (!is_string($target) || $target !== 'utf8mb4_bin') return false;

        // DDL may complete while its acknowledgement is lost. Re-read exact
        // metadata after either outcome; never advance the version on guesswork.
        $wpdb->query("ALTER TABLE `$table_name` MODIFY `idempotency_key` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL");
        return self::idempotency_key_collation_is_ready($table_name);
    }

    /**
     * Insert a new submission in 'pending' status
     *
     * @param array $lead_data Normalized lead data for local display columns
     * @param string $idempotency_key Unique key stored with the queued request
     * @param string $worker_payload_json Exact serialized Worker request body
     * @return int|false Inserted ID or false if failed
     */
    public static function insert_submission($lead_data, $idempotency_key, $worker_payload_json, $initial_status = 'pending', $last_error = '') {
        global $wpdb;
        $table_name = self::get_table_name();

        // A unique-key race is a queue failure for this caller. Never return an
        // existing row as if this request had created a durable delivery record.
        if (!is_string($worker_payload_json) || $worker_payload_json === ''
            || !in_array($initial_status, array('pending', 'review_required', 'configuration_blocked'), true)) {
            return false;
        }

        $now = current_time('mysql', 1); // UTC
        $site_address = sanitize_textarea_field($lead_data['site_address'] ?? $lead_data['address'] ?? '');
        $suburb = sanitize_text_field($lead_data['suburb'] ?? '');
        $postcode = sanitize_text_field($lead_data['postcode'] ?? '');
        $address = $site_address;
        if ($suburb !== '' || $postcode !== '') {
            $address_parts = array();
            if ($site_address !== '') $address_parts[] = 'Street: ' . trim($site_address);
            if ($suburb !== '') $address_parts[] = 'Suburb: ' . trim($suburb);
            if ($postcode !== '') $address_parts[] = 'Postcode: ' . trim($postcode);
            $address = implode('; ', $address_parts);
        }

        $inserted = $wpdb->insert(
            $table_name,
            array(
                'workspace_id'      => sanitize_text_field($lead_data['workspace_id'] ?? ''),
                'idempotency_key'   => sanitize_text_field($idempotency_key),
                'customer_name'     => sanitize_text_field($lead_data['customer_name'] ?? 'Website Customer'),
                'email'             => sanitize_email($lead_data['email'] ?? ''),
                'phone'             => sanitize_text_field($lead_data['phone'] ?? ''),
                'address'           => $address,
                'service_requested' => sanitize_text_field($lead_data['service_requested'] ?? ''),
                'notes'             => sanitize_textarea_field($lead_data['notes'] ?? ''),
                'source_type'       => sanitize_text_field($lead_data['source_type'] ?? 'unknown'),
                'source_form_name'  => sanitize_text_field($lead_data['source_form_name'] ?? ''),
                'source_page_url'   => esc_url_raw($lead_data['source_page_url'] ?? ''),
                'raw_payload'       => $worker_payload_json,
                'sync_status'       => $initial_status,
                'retry_count'       => 0,
                'last_error'        => $last_error !== '' ? sanitize_textarea_field($last_error) : null,
                'created_at'        => $now,
                'updated_at'        => $now,
            ),
            array('%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%d', '%s', '%s', '%s')
        );

        return $inserted ? $wpdb->insert_id : false;
    }

    /**
     * Mark submission as successfully synced
     */
    public static function mark_synced($id, $http_status, $cabms_enquiry_id, $response_body = '', $claim_token = '') {
        global $wpdb;
        $table_name = self::get_table_name();
        if (!is_string($cabms_enquiry_id) || trim($cabms_enquiry_id) === '' || !is_string($claim_token) || $claim_token === '') {
            return false;
        }

        return $wpdb->update(
            $table_name,
            array(
                'sync_status'      => 'synced',
                'http_status'      => intval($http_status),
                'cabms_enquiry_id' => sanitize_text_field($cabms_enquiry_id),
                'response_body'    => is_string($response_body) ? $response_body : wp_json_encode($response_body),
                'last_error'       => null,
                'dispatch_claim_token' => null,
                'updated_at'       => current_time('mysql', 1),
            ),
            array('id' => intval($id), 'sync_status' => 'dispatching', 'dispatch_claim_token' => $claim_token,
                'http_status' => null, 'cabms_enquiry_id' => null),
            array('%s', '%d', '%s', '%s', '%s', '%s', '%s'),
            array('%d', '%s', '%s', '%s', '%s')
        );
    }

    /**
     * Mark submission as failed
     */
    public static function mark_failed($id, $http_status, $error_message, $response_body = '', $retryable = false, $claim_token = '') {
        global $wpdb;
        $table_name = self::get_table_name();
        $row = self::get_by_id($id);
        if (!$row || $row->sync_status !== 'dispatching' || !is_string($claim_token) || $claim_token === '' || !hash_equals((string) ($row->dispatch_claim_token ?? ''), $claim_token)) {
            return false;
        }

        // Claim ownership guarantees one completion writer. Backoff is 60, 120,
        // 240, 480 seconds, then capped at one hour; attempts stop at five.
        $next_attempt = (int) $row->retry_count + 1;
        $can_retry = $retryable && $next_attempt < 5;
        $delay_seconds = min(3600, 60 * (2 ** max(0, $next_attempt - 1)));
        $retry_after = $can_retry ? gmdate('Y-m-d H:i:s', time() + $delay_seconds) : null;

        return $wpdb->update(
            $table_name,
            array(
                'sync_status'   => $can_retry ? 'retryable' : 'failed',
                'http_status'   => intval($http_status),
                'last_error'    => sanitize_textarea_field($error_message),
                'response_body' => is_string($response_body) ? $response_body : wp_json_encode($response_body),
                'retry_count'   => $next_attempt,
                'retry_after'   => $retry_after,
                'dispatch_claim_token' => null,
                'updated_at'    => current_time('mysql', 1),
            ),
            array('id' => intval($id), 'sync_status' => 'dispatching', 'dispatch_claim_token' => $claim_token,
                'http_status' => null, 'cabms_enquiry_id' => null),
            array('%s', '%d', '%s', '%s', '%d', '%s', '%s', '%s'),
            array('%d', '%s', '%s', '%s', '%s')
        );
    }

    /**
     * Atomically assign one process ownership of a delivery. The conditional
     * UPDATE is the lock; no transaction remains open during the network call.
     */
    public static function claim_submission($id) {
        if (!self::ensure_schema()) {
            return false;
        }
        global $wpdb;
        $table_name = self::get_table_name();
        $claim_token = str_replace('-', '', wp_generate_uuid4());
        $changed = $wpdb->query(
            $wpdb->prepare(
                "UPDATE $table_name
                 SET sync_status = 'dispatching', dispatch_claim_token = %s, http_status = NULL, updated_at = UTC_TIMESTAMP()
                 WHERE id = %d AND (
                    (sync_status = 'pending' AND retry_count = 0)
                    OR (sync_status = 'configuration_blocked')
                    OR (sync_status = 'retryable' AND retry_count < 5 AND retry_after IS NOT NULL AND retry_after <= UTC_TIMESTAMP())
                    OR (sync_status = 'dispatching' AND updated_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 20 MINUTE))
                 )
                   AND (http_status IS NULL OR sync_status = 'retryable')
                   AND cabms_enquiry_id IS NULL",
                $claim_token,
                intval($id)
            )
        );
        return $changed === 1 ? $claim_token : false;
    }

    /** Mark a durable enquiry as blocked pending site-configuration correction. */
    public static function mark_configuration_blocked($id, $message, $expected_status = 'pending', $expected_http_status = null) {
        if (!in_array($expected_status, array('pending', 'retryable'), true)) {
            return 0;
        }
        global $wpdb;
        $table_name = self::get_table_name();
        return $wpdb->update(
            $table_name,
            array(
                'sync_status' => 'configuration_blocked',
                'last_error' => sanitize_textarea_field($message),
                'retry_after' => null,
                'updated_at' => current_time('mysql', 1),
            ),
            array('id' => intval($id), 'sync_status' => $expected_status,
                'http_status' => $expected_http_status, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null),
            array('%s', '%s', '%s', '%s'),
            array('%d', '%s', '%s', '%s', '%s')
        );
    }

    /** Latest immutable correction snapshot is reused for the initial request and every retry. */
    public static function get_latest_correction_result($submission_id) {
        if (!self::ensure_schema()) {
            return array('status' => 'error', 'correction' => null, 'error' => 'Correction audit schema is unavailable.');
        }
        global $wpdb;
        $table = self::get_correction_table_name();
        $wpdb->last_error = '';
        $correction = $wpdb->get_row($wpdb->prepare(
            "SELECT * FROM $table WHERE submission_id = %d ORDER BY id DESC LIMIT 1",
            intval($submission_id)
        ));
        if (!empty($wpdb->last_error)) {
            return array('status' => 'error', 'correction' => null, 'error' => 'Correction audit could not be read.');
        }
        return $correction
            ? array('status' => 'found', 'correction' => $correction, 'error' => '')
            : array('status' => 'none', 'correction' => null, 'error' => '');
    }

    /** Compatibility accessor; new dispatch code must use the status-bearing result. */
    public static function get_latest_correction($submission_id) {
        $result = self::get_latest_correction_result($submission_id);
        return $result['status'] === 'found' ? $result['correction'] : null;
    }

    /** Return append-only correction metadata in creation order; payloads stay server-side. */
    public static function get_corrections($submission_id) {
        if (!self::ensure_schema()) return array();
        global $wpdb;
        $table = self::get_correction_table_name();
        return $wpdb->get_results($wpdb->prepare(
            "SELECT id, submission_id, actor_user_id, changed_fields, original_payload_sha256, corrected_payload_sha256, created_at FROM $table WHERE submission_id = %d ORDER BY id ASC",
            intval($submission_id)
        ));
    }

    /**
     * Append the correction event before moving the untouched original row to
     * pending. This method never updates or deletes an audit event.
     */
    public static function append_review_correction($submission_id, $actor_user_id, $changed_fields_json, $original_hash, $corrected_payload_json, $corrected_hash, $workspace_id, $expected_workspace_id) {
        if (!self::ensure_schema()
            || !is_string($changed_fields_json) || $changed_fields_json === ''
            || !is_string($original_hash) || !preg_match('/^[a-f0-9]{64}$/', $original_hash)
            || !is_string($corrected_payload_json) || $corrected_payload_json === ''
            || !is_string($corrected_hash) || !preg_match('/^[a-f0-9]{64}$/', $corrected_hash)
            || !in_array($workspace_id, array('solarcell', 'smart_home', 'cctv'), true)
            || !is_string($expected_workspace_id) || $expected_workspace_id !== $workspace_id) {
            return false;
        }
        $row = self::get_by_id($submission_id);
        if (!$row || $row->sync_status !== 'review_required' || (int) $row->retry_count !== 0
            || !empty($row->http_status) || !empty($row->cabms_enquiry_id) || !empty($row->dispatch_claim_token)
            || !hash_equals(hash('sha256', (string) $row->raw_payload), $original_hash)) {
            return false;
        }
        $original_payload = json_decode((string) $row->raw_payload, true);
        $corrected_payload = json_decode($corrected_payload_json, true);
        $saved_workspace = (string) $row->workspace_id;
        if (!is_array($original_payload) || !is_array($corrected_payload)
            || ($corrected_payload['workspace_id'] ?? '') !== $workspace_id
            || ($saved_workspace !== '' && ($saved_workspace !== $workspace_id || ($original_payload['workspace_id'] ?? '') !== $workspace_id))
            || ($saved_workspace === '' && ($original_payload['workspace_id'] ?? '') !== '')) {
            return false;
        }

        global $wpdb;
        $table = self::get_table_name();
        // wpdb::query() reconnects and replays a failed statement after MySQL
        // error 2006. Replaying one statement on a new session would silently
        // move it outside this transaction, so keep every transaction command
        // on the original mysqli handle and fail closed if that session dies.
        $transaction_connection = $wpdb->dbh;
        if (!($transaction_connection instanceof mysqli)) {
            return false;
        }
        $transaction_query = static function ($query) use ($transaction_connection) {
            $query = apply_filters('query', $query);
            if (!is_string($query) || $query === '') {
                return false;
            }
            try {
                return @mysqli_query($transaction_connection, $query);
            } catch (Throwable $error) {
                return false;
            }
        };
        $transaction_rollback = static function () use ($transaction_query) {
            $transaction_query('ROLLBACK');
        };
        if ($transaction_query('START TRANSACTION') === false) {
            return false;
        }
        $reservation_query = $wpdb->prepare(
            "UPDATE $table
             SET sync_status = %s, updated_at = %s
             WHERE id = %d AND sync_status = %s AND retry_count = 0
               AND workspace_id = %s AND http_status IS NULL AND cabms_enquiry_id IS NULL
               AND dispatch_claim_token IS NULL AND raw_payload = %s
               AND %s = %s",
            'correction_in_progress',
            current_time('mysql', 1),
            (int) $submission_id,
            'review_required',
            $saved_workspace,
            (string) $row->raw_payload,
            $expected_workspace_id,
            $workspace_id
        );
        $reserved = $transaction_query($reservation_query);
        if ($reserved === false || mysqli_affected_rows($transaction_connection) !== 1) {
            $transaction_rollback();
            return false;
        }

        $audit_table = self::get_correction_table_name();
        $audit_query = $wpdb->prepare(
            "INSERT INTO $audit_table
             (submission_id, actor_user_id, changed_fields, original_payload_sha256, corrected_payload_sha256, corrected_payload, created_at)
             VALUES (%d, %d, %s, %s, %s, %s, %s)",
            (int) $submission_id,
            (int) $actor_user_id,
            $changed_fields_json,
            $original_hash,
            $corrected_hash,
            $corrected_payload_json,
            current_time('mysql', 1)
        );
        $inserted = $transaction_query($audit_query);
        if ($inserted === false || mysqli_affected_rows($transaction_connection) !== 1) {
            $transaction_rollback();
            return false;
        }
        $correction_id = (int) mysqli_insert_id($transaction_connection);

        $activation_query = $wpdb->prepare(
            "UPDATE $table
             SET workspace_id = %s, sync_status = %s, last_error = %s, updated_at = %s
             WHERE id = %d AND sync_status = %s AND workspace_id = %s AND raw_payload = %s",
            $workspace_id,
            'pending',
            'Authorized staff corrected this enquiry before its first dispatch.'
                . (!empty($row->last_error) ? ' Original review: ' . sanitize_textarea_field((string) $row->last_error) : ''),
            current_time('mysql', 1),
            (int) $submission_id,
            'correction_in_progress',
            $saved_workspace,
            (string) $row->raw_payload
        );
        $activated = $transaction_query($activation_query);
        if ($activated === false || mysqli_affected_rows($transaction_connection) !== 1) {
            $transaction_rollback();
            return false;
        }
        if ($transaction_query('COMMIT') === false) {
            // COMMIT may have succeeded despite a lost acknowledgement. Verify
            // the exact immutable audit entry and activated row before claiming
            // success; otherwise fail closed for manual recovery.
            $saved_row = self::get_by_id($submission_id);
            $saved_audit = $wpdb->get_row($wpdb->prepare(
                "SELECT id, corrected_payload_sha256 FROM $audit_table WHERE id = %d AND submission_id = %d",
                $correction_id,
                (int) $submission_id
            ));
            if ($saved_row && $saved_row->sync_status === 'pending'
                && (string) $saved_row->workspace_id === $workspace_id
                && is_object($saved_audit) && (int) $saved_audit->id === $correction_id
                && hash_equals($corrected_hash, (string) $saved_audit->corrected_payload_sha256)) return $correction_id;
            $transaction_rollback();
            return false;
        }
        return $correction_id;
    }

    /** Explicitly release an interrupted correction reservation after a ten-minute safety window. */
    public static function recover_stale_review_correction($submission_id) {
        if (!self::ensure_schema()) return false;
        global $wpdb;
        $table = self::get_table_name();
        $changed = $wpdb->query($wpdb->prepare(
            "UPDATE $table
             SET sync_status = 'review_required',
                 last_error = 'A prior correction save was interrupted. Inspect the correction audit and original submission before resubmitting.',
                 updated_at = UTC_TIMESTAMP()
             WHERE id = %d AND sync_status = 'correction_in_progress' AND retry_count = 0
               AND http_status IS NULL AND cabms_enquiry_id IS NULL AND dispatch_claim_token IS NULL
               AND updated_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL %d SECOND)",
            intval($submission_id),
            self::REVIEW_CORRECTION_STALE_AFTER_SECONDS
        ));
        return $changed === 1;
    }

    /** UI eligibility check; the update method repeats every guard in SQL. */
    public static function is_stale_review_correction($row) {
        if (!is_object($row) || ($row->sync_status ?? '') !== 'correction_in_progress'
            || (int) ($row->retry_count ?? -1) !== 0 || !empty($row->http_status)
            || !empty($row->cabms_enquiry_id) || !empty($row->dispatch_claim_token)
            || !isset($row->updated_at) || !is_string($row->updated_at)) {
            return false;
        }
        $updated_at = strtotime($row->updated_at . ' UTC');
        return $updated_at !== false && $updated_at <= time() - self::REVIEW_CORRECTION_STALE_AFTER_SECONDS;
    }

    /** Bind a workspace-less blocked enquiry only after an administrator's explicit action. */
    public static function assign_blocked_submission_workspace($id, $workspace_id, $expected_workspace_id = null) {
        global $wpdb;
        if (!in_array($workspace_id, array('solarcell', 'smart_home', 'cctv'), true)
            || $expected_workspace_id !== $workspace_id) {
            return false;
        }
        $row = self::get_by_id($id);
        if (!$row || $row->sync_status !== 'configuration_blocked' || (string) $row->workspace_id !== '') {
            return false;
        }
        $payload = json_decode((string) $row->raw_payload, true);
        if (!is_array($payload) || (string) ($payload['workspace_id'] ?? '') !== '') {
            return false;
        }
        $payload['workspace_id'] = $workspace_id;
        $updated = $wpdb->update(
            self::get_table_name(),
            array('workspace_id' => $workspace_id, 'raw_payload' => wp_json_encode($payload), 'last_error' => 'Workspace assigned by an administrator; verify the enquiry before retrying.', 'updated_at' => current_time('mysql', 1)),
            array('id' => intval($id), 'sync_status' => 'configuration_blocked', 'workspace_id' => '',
                'http_status' => null, 'cabms_enquiry_id' => null, 'dispatch_claim_token' => null,
                'retry_count' => 0, 'raw_payload' => (string) $row->raw_payload),
            array('%s', '%s', '%s', '%s'),
            array('%d', '%s', '%s', '%s', '%s', '%s', '%d', '%s')
        );
        return $updated === 1;
    }

    /**
     * Retrieve by ID
     */
    public static function get_by_id($id) {
        global $wpdb;
        $table_name = self::get_table_name();
        return $wpdb->get_row($wpdb->prepare("SELECT * FROM $table_name WHERE id = %d", intval($id)));
    }

    /**
     * Retrieve by Idempotency Key
     */
    public static function get_by_idempotency_key($key) {
        global $wpdb;
        $table_name = self::get_table_name();
        return $wpdb->get_row($wpdb->prepare("SELECT * FROM $table_name WHERE idempotency_key = %s", $key));
    }

    /**
     * Retrieve pending/failed submissions eligible for retry (retry_count < 5)
     */
    public static function get_retryable_submissions($limit = 10, $workspace_id = null) {
        global $wpdb;
        $table_name = self::get_table_name();
        if (!is_string($workspace_id) || !in_array($workspace_id, array('solarcell', 'smart_home', 'cctv'), true)) {
            return array();
        }
        return $wpdb->get_results(
            $wpdb->prepare(
                "SELECT * FROM $table_name
                 WHERE workspace_id = %s AND (http_status IS NULL OR sync_status = 'retryable')
                   AND cabms_enquiry_id IS NULL AND (
                   (sync_status = 'pending' AND retry_count = 0)
                    OR (sync_status = 'retryable' AND retry_count < 5 AND retry_after IS NOT NULL AND retry_after <= UTC_TIMESTAMP())
                    OR (sync_status = 'configuration_blocked' AND workspace_id <> '')
                    OR (sync_status = 'dispatching' AND updated_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 20 MINUTE))
                 )
                 ORDER BY created_at ASC
                 LIMIT %d",
                $workspace_id,
                intval($limit)
            )
        );
    }

    /**
     * Get paginated submissions for Admin view
     */
    public static function get_submissions($limit = 20, $offset = 0, $status = '') {
        global $wpdb;
        $table_name = self::get_table_name();

        if (!empty($status)) {
            return $wpdb->get_results(
                $wpdb->prepare(
                    "SELECT * FROM $table_name WHERE sync_status = %s ORDER BY id DESC LIMIT %d OFFSET %d",
                    sanitize_text_field($status),
                    intval($limit),
                    intval($offset)
                )
            );
        }

        return $wpdb->get_results(
            $wpdb->prepare(
                "SELECT * FROM $table_name ORDER BY id DESC LIMIT %d OFFSET %d",
                intval($limit),
                intval($offset)
            )
        );
    }

    /**
     * Count total submissions
     */
    public static function count_submissions($status = '') {
        global $wpdb;
        $table_name = self::get_table_name();

        if (!empty($status)) {
            return (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM $table_name WHERE sync_status = %s", sanitize_text_field($status)));
        }

        return (int) $wpdb->get_var("SELECT COUNT(*) FROM $table_name");
    }
}
