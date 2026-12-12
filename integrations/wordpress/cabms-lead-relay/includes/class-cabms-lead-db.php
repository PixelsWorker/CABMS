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

    /**
     * Get table name with WordPress prefix
     */
    public static function get_table_name() {
        global $wpdb;
        return $wpdb->prefix . 'cabms_lead_submissions';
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
            workspace_id varchar(64) NOT NULL DEFAULT 'solarcell',
            idempotency_key varchar(128) NOT NULL,
            customer_name varchar(255) NOT NULL,
            email varchar(255) NOT NULL DEFAULT '',
            phone varchar(64) NOT NULL DEFAULT '',
            address text,
            service_requested varchar(255) NOT NULL DEFAULT '',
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
            last_error text DEFAULT NULL,
            created_at datetime NOT NULL,
            updated_at datetime NOT NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uk_idempotency (idempotency_key),
            KEY idx_sync_status (sync_status),
            KEY idx_workspace (workspace_id),
            KEY idx_created_at (created_at)
        ) $charset_collate;";

        require_once(ABSPATH . 'wp-admin/includes/upgrade.php');
        dbDelta($sql);
    }

    /**
     * Insert a new submission in 'pending' status
     *
     * @param array $lead_data Normalized lead data
     * @param string $idempotency_key Deterministic unique key
     * @return int|false Inserted ID or false if failed
     */
    public static function insert_submission($lead_data, $idempotency_key) {
        global $wpdb;
        $table_name = self::get_table_name();

        // Check for duplicate idempotency key
        $existing = self::get_by_idempotency_key($idempotency_key);
        if ($existing) {
            return $existing->id;
        }

        $now = current_time('mysql', 1); // UTC

        $inserted = $wpdb->insert(
            $table_name,
            array(
                'workspace_id'      => sanitize_text_field($lead_data['workspace_id'] ?? 'solarcell'),
                'idempotency_key'   => sanitize_text_field($idempotency_key),
                'customer_name'     => sanitize_text_field($lead_data['customer_name'] ?? 'Website Customer'),
                'email'             => sanitize_email($lead_data['email'] ?? ''),
                'phone'             => sanitize_text_field($lead_data['phone'] ?? ''),
                'address'           => sanitize_textarea_field($lead_data['address'] ?? ''),
                'service_requested' => sanitize_text_field($lead_data['service_requested'] ?? ''),
                'notes'             => sanitize_textarea_field($lead_data['notes'] ?? ''),
                'source_type'       => sanitize_text_field($lead_data['source_type'] ?? 'unknown'),
                'source_form_name'  => sanitize_text_field($lead_data['source_form_name'] ?? ''),
                'source_page_url'   => esc_url_raw($lead_data['source_page_url'] ?? ''),
                'raw_payload'       => wp_json_encode($lead_data),
                'sync_status'       => 'pending',
                'retry_count'       => 0,
                'created_at'        => $now,
                'updated_at'        => $now,
            ),
            array('%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%d', '%s', '%s')
        );

        return $inserted ? $wpdb->insert_id : false;
    }

    /**
     * Mark submission as successfully synced
     */
    public static function mark_synced($id, $http_status, $cabms_enquiry_id, $response_body = '') {
        global $wpdb;
        $table_name = self::get_table_name();

        return $wpdb->update(
            $table_name,
            array(
                'sync_status'      => 'synced',
                'http_status'      => intval($http_status),
                'cabms_enquiry_id' => sanitize_text_field($cabms_enquiry_id),
                'response_body'    => is_string($response_body) ? $response_body : wp_json_encode($response_body),
                'last_error'       => null,
                'updated_at'       => current_time('mysql', 1),
            ),
            array('id' => intval($id)),
            array('%s', '%d', '%s', '%s', '%s', '%s'),
            array('%d')
        );
    }

    /**
     * Mark submission as failed
     */
    public static function mark_failed($id, $http_status, $error_message, $response_body = '') {
        global $wpdb;
        $table_name = self::get_table_name();

        return $wpdb->query(
            $wpdb->prepare(
                "UPDATE $table_name 
                 SET sync_status = 'failed',
                     http_status = %d,
                     last_error = %s,
                     response_body = %s,
                     retry_count = retry_count + 1,
                     updated_at = %s
                 WHERE id = %d",
                intval($http_status),
                sanitize_textarea_field($error_message),
                is_string($response_body) ? $response_body : wp_json_encode($response_body),
                current_time('mysql', 1),
                intval($id)
            )
        );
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
    public static function get_retryable_submissions($limit = 10) {
        global $wpdb;
        $table_name = self::get_table_name();
        return $wpdb->get_results(
            $wpdb->prepare(
                "SELECT * FROM $table_name 
                 WHERE sync_status IN ('pending', 'failed') AND retry_count < 5
                 ORDER BY created_at ASC 
                 LIMIT %d",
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
