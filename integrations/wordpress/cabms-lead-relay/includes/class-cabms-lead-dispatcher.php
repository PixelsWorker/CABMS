<?php
/**
 * CABMS Lead Dispatcher
 *
 * Handles payload normalization, X-Enquiry-Intake-Token authentication,
 * local DB insertion, standard email notifications, and HTTP dispatch
 * to the CABMS Cloudflare Worker API (POST /api/v1/public/enquiries).
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Lead_Dispatcher {

    /**
     * Maximum payload size for CABMS intake (64KB per Worker contract)
     */
    private const MAX_PAYLOAD_BYTES = 64 * 1024;

    public static function get_configured_workspace_id($options = null) {
        if (!is_array($options)) {
            $options = get_option('cabms_lead_relay_settings', array());
        }

        $allowed_workspaces = array('solarcell', 'smart_home', 'cctv');
        $workspace_id = isset($options['workspace_id']) && is_string($options['workspace_id'])
            ? sanitize_text_field($options['workspace_id'])
            : '';

        return in_array($workspace_id, $allowed_workspaces, true) ? $workspace_id : '';
    }

    public static function get_workspace_intake_token($options, $workspace_id) {
        if (!is_array($options)
            || !in_array($workspace_id, array('solarcell', 'smart_home', 'cctv'), true)
            || $workspace_id !== self::get_configured_workspace_id($options)) {
            return '';
        }

        $token = isset($options['intake_token']) && is_string($options['intake_token'])
            ? trim($options['intake_token'])
            : '';
        $token_workspace = isset($options['intake_token_workspace_id']) && is_string($options['intake_token_workspace_id'])
            ? $options['intake_token_workspace_id']
            : '';

        if ($token !== '' && $token_workspace === $workspace_id) {
            return $token;
        }

        // Compatibility for existing installations until the settings are next saved.
        if ($token === '' && $token_workspace === '') {
            $legacy_key = 'intake_token_' . $workspace_id;
            return isset($options[$legacy_key]) && is_string($options[$legacy_key])
                ? trim($options[$legacy_key])
                : '';
        }

        return '';
    }

    public static function get_configured_api_url($options = null) {
        if (!is_array($options)) {
            $options = get_option('cabms_lead_relay_settings', array());
        }

        $url = isset($options['base_api_url']) && is_string($options['base_api_url'])
            ? trim($options['base_api_url'])
            : '';

        return self::is_allowed_api_url($url) ? rtrim($url, '/') : '';
    }

    /**
     * Accept only the documented CABMS intake endpoint. Operators can add a
     * separately reviewed HTTPS host for a private development environment
     * with the cabms_lead_relay_allowed_api_hosts filter.
     */
    public static function is_allowed_api_url($url) {
        if (!is_string($url) || $url === '' || preg_match('/[\x00-\x20\\\\]/', $url)) {
            return false;
        }

        $parts = parse_url($url);
        if (!is_array($parts)
            || strtolower($parts['scheme'] ?? '') !== 'https'
            || empty($parts['host'])
            || isset($parts['user'])
            || isset($parts['pass'])
            || (isset($parts['port']) && (int) $parts['port'] !== 443)
            || isset($parts['query'])
            || isset($parts['fragment'])
            || !in_array($parts['path'] ?? '', array('/api/v1/public/enquiries', '/api/v1/public/enquiries/'), true)) {
            return false;
        }

        // No public destination is approved by default. Deployment must add the
        // verified CABMS Worker host through this code-level allow-list.
        $allowed_hosts = array();
        if (function_exists('apply_filters')) {
            $allowed_hosts = apply_filters('cabms_lead_relay_allowed_api_hosts', $allowed_hosts);
        }
        if (!is_array($allowed_hosts)) {
            return false;
        }

        $host = strtolower($parts['host']);
        $allowed_hosts = array_map('strtolower', array_filter($allowed_hosts, 'is_string'));
        return in_array($host, $allowed_hosts, true);
    }

    /**
     * Process an incoming lead from any form source
     *
     * @param array $raw_data Raw form data
     * @param string $source_type 'elementor_pro' | 'contact_form_7' | 'custom_form' | 'google_forms' | 'shortcode' | 'admin_test_probe'
     * @param string $form_name Name or ID of the originating form
     * @param string $page_url URL where form was submitted
     * @return array Result status array
     */
    public static function process_lead($raw_data, $source_type = 'unknown', $form_name = '', $page_url = '', $manual_review_reason = '') {
        $options = get_option('cabms_lead_relay_settings', array());

        $workspace_id = self::get_configured_workspace_id($options);
        // Workspace routing and credentials come only from saved site settings.
        $intake_token = self::get_workspace_intake_token($options, $workspace_id);
        $base_api_url = self::get_configured_api_url($options);
        $enable_relay   = isset($options['enable_relay']) ? (bool) $options['enable_relay'] : true;
        $enable_email   = isset($options['enable_email_backup']) ? (bool) $options['enable_email_backup'] : false;
        $admin_emails = isset($options['notification_emails']) && is_string($options['notification_emails'])
            ? $options['notification_emails']
            : '';
        $configuration_error = '';
        if ($workspace_id === '') {
            $configuration_error = 'Choose one approved workspace for this website. The enquiry is saved locally and will not be sent to CABMS.';
        } elseif (!$enable_relay) {
            $configuration_error = 'Remote dispatch is disabled. The enquiry is saved locally only.';
        } elseif ($intake_token === '') {
            $configuration_error = 'The workspace-bound intake token is missing. The enquiry is saved locally and will not be sent to CABMS.';
        } elseif ($base_api_url === '') {
            $configuration_error = 'The Worker endpoint is missing or not on the approved host list. The enquiry is saved locally and will not be sent to CABMS.';
        }
        $manual_review_reason = is_string($manual_review_reason) ? sanitize_textarea_field($manual_review_reason) : '';

        // 1. Normalize fields into canonical snake_case schema (matches Worker contract)
        $lead = array(
            'workspace_id'      => $workspace_id,
            'customer_name'     => sanitize_text_field($raw_data['customer_name'] ?? $raw_data['name'] ?? ''),
            'email'             => sanitize_email($raw_data['email'] ?? ''),
            'phone'             => sanitize_text_field($raw_data['phone'] ?? $raw_data['tel'] ?? $raw_data['mobile'] ?? ''),
            'site_address'      => sanitize_textarea_field($raw_data['site_address'] ?? $raw_data['address'] ?? ''),
            'suburb'            => sanitize_text_field($raw_data['suburb'] ?? ''),
            'postcode'          => sanitize_text_field($raw_data['postcode'] ?? ''),
            'service_requested' => sanitize_text_field($raw_data['service_requested'] ?? $raw_data['service'] ?? ''),
            'notes'             => sanitize_textarea_field($raw_data['notes'] ?? $raw_data['message'] ?? ''),
            'source_type'       => sanitize_text_field($source_type),
            'source_form_name'  => sanitize_text_field($form_name),
            'source_page_url'   => esc_url_raw(!empty($page_url) ? $page_url : (isset($_SERVER['HTTP_REFERER']) ? $_SERVER['HTTP_REFERER'] : '')),
            'submitted_at'      => gmdate('Y-m-d\TH:i:s\Z'),
        );

        $missing_required_fields = array();
        if ($lead['customer_name'] === '') {
            $missing_required_fields[] = 'customer name';
        }
        if ($lead['service_requested'] === '') {
            $missing_required_fields[] = 'service selection';
        }
        if ($missing_required_fields && $manual_review_reason === '') {
            $manual_review_reason = 'Manual review required: ' . implode(' and ', $missing_required_fields) . ' is blank.';
        }
        $review_required = $manual_review_reason !== '';
        if ($review_required && $configuration_error !== '') {
            $manual_review_reason .= ' ' . $configuration_error;
        }

        // 2. Generate a key only when the caller did not supply one. Every
        // Worker-valid nonempty string is meaningful, including the string "0".
        $key_supplied = array_key_exists('idempotency_key', $raw_data);
        if ($key_supplied) {
            if (!is_string($raw_data['idempotency_key'])) {
                return array('success' => false, 'submission_id' => null, 'error' => 'The idempotency key is malformed.', 'retryable' => false);
            }
            $idempotency_key = sanitize_text_field($raw_data['idempotency_key']);
            if (!preg_match('/^[A-Za-z0-9._:-]{1,128}$/', $idempotency_key)) {
                return array('success' => false, 'submission_id' => null, 'error' => 'The idempotency key is malformed.', 'retryable' => false);
            }
        } else {
            $idempotency_key = 'wp_' . $workspace_id . '_' . str_replace('-', '', wp_generate_uuid4());
        }

        $worker_payload = self::build_worker_payload($lead, $workspace_id);
        $worker_payload_json = wp_json_encode($worker_payload);
        if (!is_string($worker_payload_json) || $worker_payload_json === '') {
            return array('success' => false, 'submission_id' => null, 'error' => 'Unable to encode the CABMS request.', 'retryable' => false);
        }

        // 3. Deduplication: if idempotency key already exists locally, ignore duplicate
        $existing = CABMS_Lead_DB::get_by_idempotency_key($idempotency_key);
        if ($existing) {
            $existing_payload = isset($existing->raw_payload) && is_string($existing->raw_payload) ? $existing->raw_payload : '';
            if ($existing_payload !== $worker_payload_json) {
                return array(
                    'success' => false,
                    'submission_id' => (int) $existing->id,
                    'idempotency_key' => $idempotency_key,
                    'error' => 'Idempotency key is already bound to a different enquiry payload; the existing enquiry was preserved.',
                    'retryable' => false,
                );
            }
            return array(
                'success'         => true,
                'submission_id'   => (int) $existing->id,
                'idempotency_key' => $idempotency_key,
                'message'         => 'Duplicate submission ignored (local idempotency).',
            );
        }

        // 4. Save to local WordPress database first (dual-write local logging)
        $initial_status = $review_required
            ? 'review_required'
            : ($configuration_error !== '' ? 'configuration_blocked' : 'pending');
        $initial_error = $review_required
            ? $manual_review_reason
            : ($configuration_error !== '' ? $configuration_error : '');
        $sub_id = CABMS_Lead_DB::insert_submission(
            $lead,
            $idempotency_key,
            $worker_payload_json,
            $initial_status,
            $initial_error
        );
        if (!$sub_id) {
            error_log('[CABMS Lead Relay] Failed to save submission to local database.');
        } else {
            $lead['submission_id'] = (int) $sub_id;
        }

        // A failed insert means there is no durable receipt to reconcile; do not POST.
        if (!$sub_id) {
            // A concurrent request may have won the unique-key insert after
            // the initial lookup. Reconcile only an exact payload match; never
            // claim this request is saved when the winner is different.
            $winner = CABMS_Lead_DB::get_by_idempotency_key($idempotency_key);
            if ($winner) {
                $winner_payload = isset($winner->raw_payload) && is_string($winner->raw_payload) ? $winner->raw_payload : '';
                if ($winner_payload !== $worker_payload_json) {
                    return array('success' => false, 'submission_id' => (int) $winner->id,
                        'idempotency_key' => $idempotency_key, 'http_status' => 409,
                        'error' => 'Idempotency key is already associated with a different enquiry payload; the existing enquiry was preserved.',
                        'retryable' => false);
                }
                return array('success' => true, 'submission_id' => (int) $winner->id,
                    'idempotency_key' => $idempotency_key, 'local_saved' => true,
                    'delivery_status' => (string) $winner->sync_status,
                    'message' => 'Concurrent duplicate reconciled to the existing local submission.');
            }
            return array('success' => false, 'submission_id' => null, 'error' => 'Lead could not be saved to the local delivery queue.', 'retryable' => false);
        }

        // Provider forms can accept a legitimate visitor submission while a
        // required Worker field is blank in the optional form UI. Persist it
        // atomically as review-only; never schedule or transmit an incomplete
        // Worker payload, and never invent the missing business classification.
        if ($review_required) {
            $notification_status = $enable_email && $admin_emails !== ''
                ? self::send_staff_email($lead, $admin_emails, 'review_required')
                : 'not_configured';
            return array(
                'success' => true,
                'submission_id' => $sub_id,
                'idempotency_key' => $idempotency_key,
                'local_saved' => true,
                'relay_blocked' => true,
                'manual_review' => true,
                'delivery_status' => 'review_required',
                'staff_notification_status' => $notification_status,
                'error' => $manual_review_reason,
            );
        }

        if ($configuration_error !== '') {
            $notification_status = $enable_email && $admin_emails !== ''
                ? self::send_staff_email($lead, $admin_emails, 'configuration_blocked')
                : 'not_configured';
            return array('success' => true, 'submission_id' => $sub_id, 'idempotency_key' => $idempotency_key,
                'local_saved' => true, 'relay_blocked' => true, 'delivery_status' => 'configuration_blocked',
                'staff_notification_status' => $notification_status, 'error' => $configuration_error);
        }

        // Persist first, then enqueue. The form request never waits on Worker HTTP.
        $dispatch_queued = self::schedule_submission_dispatch($sub_id, time() + 1);
        $delivery_status = $dispatch_queued ? 'queued' : 'pending';
        $notification_status = $enable_email && $admin_emails !== ''
            ? self::send_staff_email($lead, $admin_emails, $delivery_status)
            : 'not_configured';
        return array('success' => true, 'submission_id' => $sub_id, 'idempotency_key' => $idempotency_key,
            'local_saved' => true, 'relay_queued' => $dispatch_queued,
            'delivery_status' => $delivery_status, 'staff_notification_status' => $notification_status,
            'message' => $dispatch_queued
                ? 'Saved locally; WordPress Cron has a dispatch event scheduled. CABMS receipt is still pending.'
                : 'Saved locally; dispatch remains pending because WordPress could not confirm a Cron event.');
    }

    /**
     * Queue a best-effort WP-Cron event. A scheduled event is not a CABMS receipt;
     * WP-Cron still depends on the host's cron/loopback execution.
     */
    private static function schedule_submission_dispatch($submission_id, $timestamp = null) {
        if (!function_exists('wp_schedule_single_event')) {
            return false;
        }
        $hook = 'cabms_lead_relay_dispatch_submission';
        $args = array((int) $submission_id);
        $timestamp = is_numeric($timestamp) ? max(time() + 1, (int) $timestamp) : time() + 1;
        $existing = function_exists('wp_next_scheduled') ? wp_next_scheduled($hook, $args) : false;
        if ($existing !== false && (int) $existing === $timestamp) {
            return true;
        }
        if ($existing !== false) {
            if (!function_exists('wp_unschedule_event') || wp_unschedule_event((int) $existing, $hook, $args) !== true) {
                return false;
            }
        }
        $scheduled = wp_schedule_single_event($timestamp, $hook, $args);
        if ($scheduled === true) {
            return true;
        }
        $confirmed = function_exists('wp_next_scheduled') ? wp_next_scheduled($hook, $args) : false;
        return $confirmed !== false && (int) $confirmed === $timestamp;
    }

    /** Shared admin wrapper for confirming the existing one-shot dispatch event. */
    public static function queue_admin_dispatch($submission_id) {
        return self::schedule_submission_dispatch((int) $submission_id, time() + 1);
    }

    /** Persist failure, then schedule only a retryable row for its stored due time. */
    private static function mark_dispatch_failed($submission_id, $http_status, $error, $response_body, $retryable, $claim_token) {
        $saved = CABMS_Lead_DB::mark_failed($submission_id, $http_status, $error, $response_body, $retryable, $claim_token);
        if ($retryable && $saved !== false) {
            $row = CABMS_Lead_DB::get_by_id($submission_id);
            if ($row && $row->sync_status === 'retryable' && is_string($row->retry_after) && $row->retry_after !== '') {
                $retry_at = strtotime($row->retry_after . ' UTC');
                if ($retry_at !== false) {
                    self::schedule_submission_dispatch($submission_id, max(time() + 1, $retry_at + 5));
                }
            }
        }
        return $saved;
    }

    /**
     * Dispatch payload to CABMS Cloudflare Worker API (POST /api/v1/public/enquiries)
     *
     * @param int    $submission_id Local DB submission ID
     * @param array  $lead          Normalized lead data
     * @param string $idempotency_key Deterministic idempotency key
     * @param string $base_api_url  Base API URL (e.g. https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries)
     * @param string $intake_token  X-Enquiry-Intake-Token for the workspace
     * @param string $workspace_id  Workspace ID for explicit routing
     * @return array Result status array
     */
    public static function dispatch_to_cabms($submission_id, $lead, $idempotency_key, $base_api_url, $intake_token, $workspace_id, $exact_payload_json = null, $claim_token = null) {
        $options = get_option('cabms_lead_relay_settings', array());
        $configured_workspace = self::get_configured_workspace_id($options);
        $configured_token = self::get_workspace_intake_token($options, $configured_workspace);
        $configured_url = self::get_configured_api_url($options);
        if ($configured_workspace === ''
            || $workspace_id !== $configured_workspace
            || $configured_token === ''
            || !hash_equals($configured_token, is_string($intake_token) ? $intake_token : '')
            || $configured_url === ''
            || $configured_url !== rtrim((string) $base_api_url, '/')
            || !self::is_allowed_api_url($base_api_url)) {
            $error = 'CABMS API endpoint is not an approved HTTPS intake URL';
            if ($submission_id) {
                self::mark_dispatch_failed($submission_id, 0, $error, '', false, $claim_token);
            }
            return array(
                'success'       => false,
                'submission_id' => $submission_id,
                'http_status'   => 0,
                'error'         => $error,
                'retryable'     => false,
            );
        }

        // Build payload matching Worker contract exactly
        $payload = array(
            'workspace_id'      => $workspace_id,
            'customer_name'     => $lead['customer_name'],
            'email'             => $lead['email'],
            'phone'             => $lead['phone'],
            'service_requested' => $lead['service_requested'],
        );

        // Optional fields
        if (!empty($lead['site_address'])) {
            $payload['site_address'] = $lead['site_address'];
        }
        if (!empty($lead['notes'])) {
            $payload['notes'] = $lead['notes'];
        }
        if (!empty($lead['source_page_url'])) {
            $payload['source_website'] = $lead['source_page_url'];
        }

        $payload_json = is_string($exact_payload_json) ? $exact_payload_json : wp_json_encode($payload);
        $decoded_payload = json_decode($payload_json, true);
        if (!is_array($decoded_payload)) {
            if ($submission_id) {
                self::mark_dispatch_failed($submission_id, 0, 'Stored CABMS request payload is invalid JSON.', '', false, $claim_token);
            }
            return array('success' => false, 'submission_id' => $submission_id, 'error' => 'Stored CABMS request payload is invalid JSON.', 'retryable' => false);
        }

        // Enforce payload size limit (Worker enforces 64KB)
        if (strlen($payload_json) > self::MAX_PAYLOAD_BYTES) {
            $error = 'Payload exceeds 64KB limit';
            if ($submission_id) {
                self::mark_dispatch_failed($submission_id, 413, $error, wp_json_encode(array(
                    'diagnostic' => $error,
                    'original_payload_preserved' => true,
                )), false, $claim_token);
            }
            return array(
                'success'       => false,
                'submission_id' => $submission_id,
                'http_status'   => 413,
                'error'         => $error,
                'retryable'     => false,
            );
        }

        $headers = array(
            'Content-Type'           => 'application/json',
            'Idempotency-Key'        => $idempotency_key,
            'X-Enquiry-Intake-Token' => $intake_token,
            'X-CABMS-Source'         => 'WordPress-Relay',
        );

        $response = wp_remote_post($base_api_url, array(
            'method'      => 'POST',
            'timeout'     => 15,
            'redirection' => 0, // No redirects - security requirement
            'httpversion' => '1.1',
            'headers'     => $headers,
            'body'        => $payload_json,
            'sslverify'   => true, // Enforce TLS verification
        ));

        // Transport-level failure (timeout, DNS, connection refused, SSL error)
        if (is_wp_error($response)) {
            error_log('[CABMS Lead Relay] Transport error during remote intake.');

            if ($submission_id) {
                self::mark_dispatch_failed($submission_id, 0, 'Transport error during remote intake.', '', true, $claim_token);
            }
            return array(
                'success'       => false,
                'submission_id' => $submission_id,
                'http_status'   => 0,
                'error'         => 'Transport error',
                'retryable'     => true, // Retry with same key/payload
            );
        }

        $http_code = wp_remote_retrieve_response_code($response);
        $body_raw  = wp_remote_retrieve_body($response);
        $body_data = json_decode($body_raw, true);

        // Handle response per Worker contract
        return self::handle_cabms_response($submission_id, $idempotency_key, $http_code, $body_raw, $body_data, $payload_json, $claim_token);
    }

    /**
     * Handle CABMS Worker API response
     */
    private static function handle_cabms_response($submission_id, $idempotency_key, $http_code, $body_raw, $body_data, $original_payload, $claim_token = null) {
        // Success: 201 Created or 200 Replay
        if ($http_code === 201 || $http_code === 200) {
            $enquiry_id = '';
            if (is_array($body_data)) {
                $enquiry = $body_data['enquiry'] ?? array();
                $enquiry_id = $enquiry['id'] ?? '';
            }
            if (!is_string($enquiry_id) || trim($enquiry_id) === '') {
                $error = 'Worker returned success without a valid persistence receipt.';
                if ($submission_id) {
                    self::mark_dispatch_failed($submission_id, $http_code, $error, '', true, $claim_token);
                }
                return array(
                    'success'       => false,
                    'submission_id' => $submission_id,
                    'http_status'   => $http_code,
                    'error'         => $error,
                    'retryable'     => true,
                );
            }
            if ($submission_id) {
                $saved = CABMS_Lead_DB::mark_synced($submission_id, $http_code, $enquiry_id, $body_raw, $claim_token);
                if ($saved !== 1) {
                    // A stale dispatching row can be reclaimed safely using the same Worker key/body.
                    return array('success' => false, 'submission_id' => $submission_id, 'http_status' => $http_code, 'error' => 'Worker receipt could not be persisted locally; retry will reconcile with the same idempotency key.', 'retryable' => true);
                }
            }
            return array(
                'success'          => true,
                'submission_id'    => $submission_id,
                'http_status'      => $http_code,
                'cabms_enquiry_id' => $enquiry_id,
                'retryable'        => false,
            );
        }

        // Error: Parse RFC 9457 Problem Details
        $error_code    = 'UNKNOWN_ERROR';
        $error_detail  = 'HTTP ' . $http_code;
        $retryable     = false;

        if (is_array($body_data)) {
            $code = self::read_problem_string($body_data, 'code');
            $type = self::read_problem_string($body_data, 'type');
            $detail = self::read_problem_string($body_data, 'detail');
            $title = self::read_problem_string($body_data, 'title');
            $legacy_message = self::read_problem_string($body_data, 'message');
            $error_code = $code !== '' ? $code : ($type !== '' ? $type : $error_code);
            $error_detail = $detail !== '' ? $detail : ($title !== '' ? $title : ($legacy_message !== '' ? $legacy_message : $error_detail));

            $validation_errors = array();
            if (isset($body_data['errors']) && is_array($body_data['errors'])) {
                foreach ($body_data['errors'] as $entry) {
                    if (!is_array($entry)) continue;
                    $pointer = self::read_problem_string($entry, 'pointer');
                    $message = self::read_problem_string($entry, 'message');
                    if ($message !== '') {
                        $validation_errors[] = ($pointer !== '' ? $pointer . ': ' : '') . $message;
                    }
                    if (count($validation_errors) >= 5) break;
                }
            }
            if ($validation_errors) {
                $error_detail .= ' ' . implode(' ', $validation_errors);
            }
        } else {
            $error_detail = 'HTTP ' . $http_code . ' with an unreadable Worker problem response.';
        }

        // Classify error per Worker contract
        switch ($http_code) {
            case 401:
                $error_detail = 'Invalid or missing X-Enquiry-Intake-Token';
                $retryable = false; // Credential issue - fatal
                break;
            case 403:
                $error_detail = 'Intake token not authorized for this workspace';
                $retryable = false; // Config issue - fatal
                break;
            case 409:
                if (str_contains($error_code, 'IDEMPOTENCY_KEY_REUSED')) {
                    $error_detail = 'Idempotency key reused for different payload';
                    $retryable = false; // FATAL - do not retry
                } elseif (str_contains($error_code, 'INTAKE_UNCONFIRMED')) {
                    $error_detail = 'Race condition - matching enquiry unconfirmed';
                    $retryable = true; // Retry with SAME key and payload
                } else {
                    $error_detail = 'Conflict: ' . $error_detail;
                    $retryable = false;
                }
                break;
            case 413:
                $error_detail = 'Payload too large (exceeds 64KB)';
                $retryable = false; // Fatal
                $response_body = wp_json_encode(array('diagnostic' => $error_detail, 'original_payload_preserved' => true));
                break;
            case 422:
                $error_detail = 'Validation failed: ' . $error_detail;
                $retryable = false; // Fatal - payload invalid
                break;
            case 408:
                $error_detail = 'Worker request timed out';
                $retryable = true;
                break;
            case 429:
                $error_detail = 'Rate limited';
                $retryable = true; // Retry with bounded backoff
                break;
            case 503:
                $error_detail = 'Service unavailable (storage not ready)';
                $retryable = true; // Retry
                break;
            default:
                if ($http_code >= 500) {
                    $error_detail = 'Server error: ' . $error_detail;
                    $retryable = true; // Retry on 5xx
                } else {
                    $retryable = false;
                }
                break;
        }

        // Redact sensitive data from logged error
        $safe_error = self::redact_credentials($error_detail);
        if ($submission_id) {
            self::mark_dispatch_failed($submission_id, $http_code, $safe_error, $body_raw, $retryable, $claim_token);
        }

        return array(
            'success'       => false,
            'submission_id' => $submission_id,
            'http_status'   => $http_code,
            'error'         => $safe_error,
            'error_code'    => $error_code,
            'retryable'     => $retryable,
        );
    }

    /** Return only scalar text fields from the Worker RFC 9457 problem body. */
    private static function read_problem_string($body, $key) {
        if (!is_array($body) || !isset($body[$key]) || !is_string($body[$key])) {
            return '';
        }
        return trim($body[$key]);
    }

    /**
     * Retry a previously failed or pending submission
     * Uses ORIGINAL payload and SAME idempotency key
     */
    public static function retry_submission($submission_id) {
        $row = CABMS_Lead_DB::get_by_id($submission_id);
        if (!$row) {
            return array('success' => false, 'error' => 'Submission not found');
        }

        // Only retry if status allows
        if (!in_array($row->sync_status, array('pending', 'retryable', 'dispatching', 'configuration_blocked'), true)) {
            return array('success' => false, 'error' => 'Submission not eligible for retry (status: ' . $row->sync_status . ')');
        }

        // Enforce max retry limit
        if ($row->retry_count >= 5) {
            return array('success' => false, 'error' => 'Maximum retry attempts (5) exceeded');
        }

        $options = get_option('cabms_lead_relay_settings', array());
        $enable_relay = isset($options['enable_relay']) ? (bool) $options['enable_relay'] : true;

        if (!$enable_relay) {
            return array('success' => false, 'error' => 'Remote relay is disabled in settings.');
        }

        $workspace_id = self::get_configured_workspace_id($options);
        if ($workspace_id === '' || $workspace_id !== $row->workspace_id) {
            return array('success' => false, 'error' => 'Submission workspace does not match this site configuration.');
        }
        $intake_token = self::get_workspace_intake_token($options, $workspace_id);

        if (empty($intake_token)) {
            return array('success' => false, 'error' => 'Intake token not configured for workspace: ' . $workspace_id);
        }

        $base_api_url = self::get_configured_api_url($options);
        if ($base_api_url === '') {
            return array('success' => false, 'error' => 'An approved CABMS API destination is not configured.');
        }

        // The original row remains immutable. The latest correction event, when
        // present, is the exact dispatch snapshot for the first attempt and retries.
        $correction_result = CABMS_Lead_DB::get_latest_correction_result($row->id);
        if (!is_array($correction_result) || !isset($correction_result['status'])
            || !in_array($correction_result['status'], array('found', 'none'), true)) {
            $read_error = 'Correction audit could not be read. No Worker request was sent; inspect the database and retry after recovery.';
            // Only pending/retryable rows can be administratively blocked by this
            // CAS helper. A stale dispatching row is still left unclaimed here;
            // its existing claim token remains the sole completion authority.
            $blocked = in_array($row->sync_status, array('pending', 'retryable'), true)
                ? CABMS_Lead_DB::mark_configuration_blocked($row->id, $read_error, $row->sync_status,
                    isset($row->http_status) ? (int) $row->http_status : null)
                : 0;
            return array('success' => false, 'submission_id' => (int) $row->id, 'error' => $read_error,
                'blocked' => $blocked === 1, 'retryable' => false, 'request_sent' => false);
        }
        $correction = $correction_result['status'] === 'found' ? $correction_result['correction'] : null;
        $dispatch_json = $correction
            ? (string) $correction->corrected_payload
            : (string) $row->raw_payload;
        $payload = json_decode($dispatch_json, true);
        $allowed_keys = array('workspace_id', 'customer_name', 'email', 'phone', 'service_requested', 'site_address', 'suburb', 'postcode', 'notes', 'source_website');
        if (!is_array($payload) || array_diff(array_keys($payload), $allowed_keys) || ($payload['workspace_id'] ?? '') !== $workspace_id) {
            return array('success' => false, 'error' => 'Stored request payload is invalid or does not match the configured workspace.');
        }

        $claim_token = CABMS_Lead_DB::claim_submission($row->id);
        if (!is_string($claim_token) || $claim_token === '') {
            return array('success' => false, 'error' => 'Submission is already claimed or its retry backoff has not elapsed.');
        }

        // Use SAME idempotency key (critical for Worker deduplication)
        $idempotency_key = $row->idempotency_key;

        return self::dispatch_to_cabms($row->id, $payload, $idempotency_key, $base_api_url, $intake_token, $workspace_id, $dispatch_json, $claim_token);
    }

    /** Apply an authorized correction to a pristine review row, then queue first dispatch. */
    public static function correct_review_required_submission($submission_id, $input, $actor_user_id, $confirm_workspace_assignment = false, $expected_workspace_id = '') {
        $row = CABMS_Lead_DB::get_by_id($submission_id);
        if (!$row || $row->sync_status !== 'review_required' || (int) $row->retry_count !== 0
            || !empty($row->http_status) || !empty($row->cabms_enquiry_id) || !empty($row->dispatch_claim_token)) {
            return array('success' => false, 'error' => 'This enquiry has already left review status or may have been dispatched; its payload cannot be edited.');
        }
        if (!is_array($input)) {
            return array('success' => false, 'error' => 'Corrected enquiry fields are missing.');
        }
        $options = get_option('cabms_lead_relay_settings', array());
        $workspace_id = self::get_configured_workspace_id($options);
        $original = json_decode((string) $row->raw_payload, true);
        $saved_workspace = (string) $row->workspace_id;
        $payload_workspace = is_array($original) ? (string) ($original['workspace_id'] ?? '') : '';
        $assign_workspace = $saved_workspace === '' && $payload_workspace === '';
        if ($workspace_id === '' || $expected_workspace_id !== $workspace_id || !is_array($original)
            || ($assign_workspace && $confirm_workspace_assignment !== true)
            || (!$assign_workspace && ($workspace_id !== $saved_workspace || $payload_workspace !== $workspace_id))) {
            return array('success' => false, 'error' => 'Correct this enquiry only from its configured workspace site.');
        }
        $allowed_fields = array('customer_name', 'email', 'phone', 'service_requested', 'site_address', 'notes');
        foreach (array_keys($input) as $field) {
            if (!in_array($field, $allowed_fields, true)) {
                return array('success' => false, 'error' => 'Workspace, source, and idempotency fields cannot be edited.');
            }
            if (!is_scalar($input[$field])) {
                return array('success' => false, 'error' => 'Correction fields must contain plain text values.');
            }
        }
        $corrected = array(
            'workspace_id' => $workspace_id,
            'customer_name' => sanitize_text_field($input['customer_name'] ?? ''),
            'email' => sanitize_email($input['email'] ?? ''),
            'phone' => sanitize_text_field($input['phone'] ?? ''),
            'service_requested' => sanitize_text_field($input['service_requested'] ?? ''),
        );
        $site_address = sanitize_textarea_field($input['site_address'] ?? '');
        $notes = sanitize_textarea_field($input['notes'] ?? '');
        $source_website = isset($original['source_website']) && is_string($original['source_website']) ? $original['source_website'] : '';
        if ($site_address !== '') $corrected['site_address'] = $site_address;
        if ($notes !== '') $corrected['notes'] = $notes;
        if ($source_website !== '') $corrected['source_website'] = $source_website;

        $valid = CABMS_Form_Mapping::worker_string_length($corrected['customer_name']) >= 1 && CABMS_Form_Mapping::worker_string_length($corrected['customer_name']) <= 120
            && is_email($corrected['email']) && CABMS_Form_Mapping::worker_string_length($corrected['email']) <= 254
            && CABMS_Form_Mapping::worker_string_length($corrected['phone']) >= 4 && CABMS_Form_Mapping::worker_string_length($corrected['phone']) <= 40
            && CABMS_Form_Mapping::worker_string_length($corrected['service_requested']) >= 1 && CABMS_Form_Mapping::worker_string_length($corrected['service_requested']) <= 500
            && CABMS_Form_Mapping::worker_string_length($site_address) <= 500 && CABMS_Form_Mapping::worker_string_length($notes) <= 2000;
        preg_match_all('~https?://~i', $notes, $urls);
        if (!$valid || count($urls[0]) > 3) {
            return array('success' => false, 'error' => 'Enter a name (1–120), valid email, phone (4–40), service (1–500), address (up to 500), and notes (up to 2000 characters; at most three URLs).');
        }

        $changed_fields = array();
        foreach (array('workspace_id', 'customer_name', 'email', 'phone', 'service_requested', 'site_address', 'notes') as $field) {
            $old = (string) ($original[$field] ?? '');
            $new = (string) ($corrected[$field] ?? '');
            if ($old !== $new) $changed_fields[] = $field;
        }
        if (empty($changed_fields)) {
            return array('success' => false, 'error' => 'No correction was made. Change a field before saving.');
        }
        $corrected_json = wp_json_encode($corrected);
        if (!is_string($corrected_json) || $corrected_json === '') {
            return array('success' => false, 'error' => 'The corrected enquiry could not be encoded safely.');
        }
        $correction_id = CABMS_Lead_DB::append_review_correction(
            $row->id,
            (int) $actor_user_id,
            wp_json_encode($changed_fields),
            hash('sha256', (string) $row->raw_payload),
            $corrected_json,
            hash('sha256', $corrected_json),
            $workspace_id,
            $expected_workspace_id
        );
        if (!$correction_id) {
            return array('success' => false, 'error' => 'The enquiry changed state or the correction audit could not be saved; nothing was queued for dispatch.');
        }
        return array('success' => true, 'correction_id' => $correction_id, 'submission_id' => (int) $row->id, 'idempotency_key' => (string) $row->idempotency_key);
    }

    private static function build_worker_payload($lead, $workspace_id) {
        $payload = array(
            'workspace_id'      => $workspace_id,
            'customer_name'     => $lead['customer_name'],
            'email'             => $lead['email'],
            'phone'             => $lead['phone'],
            'service_requested' => $lead['service_requested'],
        );
        if ($lead['site_address'] !== '') $payload['site_address'] = $lead['site_address'];
        if ($lead['suburb'] !== '') $payload['suburb'] = $lead['suburb'];
        if ($lead['postcode'] !== '') $payload['postcode'] = $lead['postcode'];
        if ($lead['notes'] !== '') $payload['notes'] = $lead['notes'];
        if ($lead['source_page_url'] !== '') $payload['source_website'] = $lead['source_page_url'];
        return $payload;
    }

    /**
     * Redact credentials and PII from error messages for safe logging
     */
    private static function redact_credentials(string $message): string {
        // Redact tokens (alphanumeric strings 32+ chars that look like secrets)
        $message = preg_replace('/[a-zA-Z0-9._:-]{32,}/', '[REDACTED]', $message);
        // Redact email addresses
        $message = preg_replace('/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/', '[EMAIL]', $message);
        // Redact phone numbers (Australian format)
        $message = preg_replace('/(?:\+61|0)[2-9]\d{8}/', '[PHONE]', $message);
        // Redact potential URLs with credentials
        $message = preg_replace('/https?:\/\/[^:\/\s]+:[^@\/\s]+@/', 'https://[REDACTED]@', $message);
        return $message;
    }

    /**
     * Send email notification to business staff so no lead is ever lost
     * Per-business email configuration to avoid cross-business PII disclosure
     */
    private static function send_staff_email($lead, $recipients_str, $delivery_status) {
        $recipients = array_map('trim', explode(',', (string) $recipients_str));
        $to = array_values(array_unique(array_filter($recipients, 'is_email')));
        if (empty($to)) {
            return false;
        }

        $subject = sprintf('[New Lead] %s — %s (%s)', $lead['service_requested'] ?: 'Website Lead', $lead['customer_name'], strtoupper($lead['workspace_id']));

        $message  = "A new lead has been submitted on the website:\n\n";
        $message .= "--------------------------------------------------------\n";
        $message .= "Brand / Workspace:  " . strtoupper($lead['workspace_id']) . "\n";
        $message .= "Customer Name:      " . $lead['customer_name'] . "\n";
        $message .= "Email:              " . $lead['email'] . "\n";
        $message .= "Phone:              " . $lead['phone'] . "\n";
        $message .= "Address / Suburb:   " . $lead['site_address'] . "\n";
        $message .= "Service Requested:  " . $lead['service_requested'] . "\n";
        $message .= "Form Source:        " . $lead['source_type'] . " (" . $lead['source_form_name'] . ")\n";
        $message .= "Page URL:           " . $lead['source_page_url'] . "\n";
        $message .= "Submitted At:       " . $lead['submitted_at'] . "\n";
        $message .= "--------------------------------------------------------\n\n";
        $message .= "Notes / Message:\n" . $lead['notes'] . "\n\n";
        $message .= "WordPress local receipt: saved (submission " . (int) ($lead['submission_id'] ?? 0) . ").\n";
        $message .= "CABMS delivery state: " . sanitize_text_field($delivery_status) . ".\n";
        if ($delivery_status === 'queued' || $delivery_status === 'pending') {
            $message .= "CABMS has not yet acknowledged a persistence receipt.\n";
        }

        $headers = array('Content-Type: text/plain; charset=UTF-8');
        if (!empty($lead['email'])) {
            $headers[] = 'Reply-To: ' . $lead['customer_name'] . ' <' . $lead['email'] . '>';
        }

        return wp_mail($to, $subject, $message, $headers) ? 'accepted' : 'failed';
    }
}
