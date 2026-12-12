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

    /**
     * Process an incoming lead from any form source
     *
     * @param array $raw_data Raw form data
     * @param string $source_type 'elementor_pro' | 'contact_form_7' | 'custom_form' | 'google_forms' | 'shortcode' | 'admin_test_probe'
     * @param string $form_name Name or ID of the originating form
     * @param string $page_url URL where form was submitted
     * @return array Result status array
     */
    public static function process_lead($raw_data, $source_type = 'unknown', $form_name = '', $page_url = '') {
        $options = get_option('cabms_lead_relay_settings', array());

        $default_workspace = !empty($options['workspace_id']) ? $options['workspace_id'] : 'solarcell';
        $allowed_workspaces = array('solarcell', 'cctv', 'smart_home');
        if (!empty($raw_data['workspace_id']) && in_array($raw_data['workspace_id'], $allowed_workspaces, true)) {
            $workspace_id = $raw_data['workspace_id'];
        } else {
            $workspace_id = $default_workspace;
        }

        // Per-workspace intake tokens (server-side only)
        $intake_tokens = array(
            'solarcell'    => !empty($options['intake_token_solarcell'])    ? $options['intake_token_solarcell']    : '',
            'smart_home'   => !empty($options['intake_token_smart_home'])   ? $options['intake_token_smart_home']   : '',
            'cctv'         => !empty($options['intake_token_cctv'])         ? $options['intake_token_cctv']         : '',
        );
        $intake_token = $intake_tokens[$workspace_id] ?? '';

        $base_api_url   = !empty($options['base_api_url']) ? rtrim($options['base_api_url'], '/') : 'https://cabms.workers.dev/api/v1/public/enquiries';
        $enable_relay   = isset($options['enable_relay']) ? (bool) $options['enable_relay'] : true;
        $enable_email   = isset($options['enable_email_backup']) ? (bool) $options['enable_email_backup'] : true;
        $admin_emails   = !empty($options['notification_emails']) ? $options['notification_emails'] : get_option('admin_email');

        // 1. Normalize fields into canonical snake_case schema (matches Worker contract)
        $lead = array(
            'workspace_id'      => $workspace_id,
            'customer_name'     => sanitize_text_field($raw_data['customer_name'] ?? $raw_data['name'] ?? 'Website Customer'),
            'email'             => sanitize_email($raw_data['email'] ?? ''),
            'phone'             => sanitize_text_field($raw_data['phone'] ?? $raw_data['tel'] ?? $raw_data['mobile'] ?? ''),
            'site_address'      => sanitize_textarea_field($raw_data['address'] ?? $raw_data['suburb'] ?? ''),
            'service_requested' => sanitize_text_field($raw_data['service_requested'] ?? $raw_data['service'] ?? 'General Inquiry'),
            'notes'             => sanitize_textarea_field($raw_data['notes'] ?? $raw_data['message'] ?? ''),
            'source_type'       => sanitize_text_field($source_type),
            'source_form_name'  => sanitize_text_field($form_name),
            'source_page_url'   => esc_url_raw(!empty($page_url) ? $page_url : (isset($_SERVER['HTTP_REFERER']) ? $_SERVER['HTTP_REFERER'] : '')),
            'submitted_at'      => gmdate('Y-m-d\TH:i:s\Z'),
        );

        // 2. Generate deterministic Idempotency-Key (stable across retries)
        // Hash: workspace, contact identity, form fields, notes hash, minute bucket
        $hash_basis = implode('|', array(
            $workspace_id,
            $lead['email'],
            $lead['phone'],
            $lead['customer_name'],
            $lead['source_type'],
            $lead['source_form_name'],
            $lead['service_requested'],
            md5($lead['notes']),
            gmdate('Y-m-d-H-i'),
        ));
        $idempotency_key = 'wp_' . $workspace_id . '_' . substr(hash('sha256', $hash_basis), 0, 32);

        // Allow explicit idempotency key if passed (e.g. from Google Forms relay)
        if (!empty($raw_data['idempotency_key'])) {
            $idempotency_key = sanitize_text_field($raw_data['idempotency_key']);
        }

        // Validate idempotency key format (Worker regex: ^[A-Za-z0-9._:-]{1,128}$)
        if (!preg_match('/^[A-Za-z0-9._:-]{1,128}$/', $idempotency_key)) {
            error_log('[CABMS Lead Relay] Invalid idempotency key format: ' . $idempotency_key);
            $idempotency_key = 'wp_' . $workspace_id . '_' . substr(hash('sha256', $hash_basis . microtime(true)), 0, 32);
        }

        // 3. Deduplication: if idempotency key already exists locally, ignore duplicate
        $existing = CABMS_Lead_DB::get_by_idempotency_key($idempotency_key);
        if ($existing) {
            return array(
                'success'         => true,
                'submission_id'   => (int) $existing->id,
                'idempotency_key' => $idempotency_key,
                'message'         => 'Duplicate submission ignored (local idempotency).',
            );
        }

        // 4. Save to local WordPress database first (dual-write local logging)
        $sub_id = CABMS_Lead_DB::insert_submission($lead, $idempotency_key);
        if (!$sub_id) {
            error_log('[CABMS Lead Relay] Failed to save submission to local database.');
        }

        // 5. Send standard WordPress email notification to business staff
        if ($enable_email) {
            self::send_staff_email($lead, $admin_emails);
        }

        // 6. Forward to CABMS Worker API
        if ($enable_relay && !empty($intake_token)) {
            return self::dispatch_to_cabms($sub_id, $lead, $idempotency_key, $base_api_url, $intake_token, $workspace_id);
        }

        return array(
            'success'         => true,
            'submission_id'   => $sub_id,
            'idempotency_key' => $idempotency_key,
            'message'         => 'Lead saved locally. CABMS remote dispatch is disabled or intake token not configured.',
        );
    }

    /**
     * Dispatch payload to CABMS Cloudflare Worker API (POST /api/v1/public/enquiries)
     *
     * @param int    $submission_id Local DB submission ID
     * @param array  $lead          Normalized lead data
     * @param string $idempotency_key Deterministic idempotency key
     * @param string $base_api_url  Base API URL (e.g. https://cabms.workers.dev/api/v1/public/enquiries)
     * @param string $intake_token  X-Enquiry-Intake-Token for the workspace
     * @param string $workspace_id  Workspace ID for explicit routing
     * @return array Result status array
     */
    public static function dispatch_to_cabms($submission_id, $lead, $idempotency_key, $base_api_url, $intake_token, $workspace_id) {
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

        $payload_json = wp_json_encode($payload);

        // Enforce payload size limit (Worker enforces 64KB)
        if (strlen($payload_json) > self::MAX_PAYLOAD_BYTES) {
            $error = 'Payload exceeds 64KB limit';
            if ($submission_id) {
                CABMS_Lead_DB::mark_failed($submission_id, 413, $error, $payload_json);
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
            $error_message = $response->get_error_message();
            // Redact potential credentials from error logs
            $safe_error = self::redact_credentials($error_message);
            error_log('[CABMS Lead Relay] Transport error: ' . $safe_error);

            if ($submission_id) {
                CABMS_Lead_DB::mark_failed($submission_id, 0, 'Transport error: ' . $safe_error, '');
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
        return self::handle_cabms_response($submission_id, $idempotency_key, $http_code, $body_raw, $body_data, $payload_json);
    }

    /**
     * Handle CABMS Worker API response
     */
    private static function handle_cabms_response($submission_id, $idempotency_key, $http_code, $body_raw, $body_data, $original_payload) {
        // Success: 201 Created or 200 Replay
        if ($http_code === 201 || $http_code === 200) {
            $enquiry_id = '';
            if (is_array($body_data)) {
                $enquiry = $body_data['enquiry'] ?? $body_data;
                $enquiry_id = $enquiry['id'] ?? $enquiry['enquiry_id'] ?? '';
            }
            if ($submission_id) {
                CABMS_Lead_DB::mark_synced($submission_id, $http_code, $enquiry_id, $body_raw);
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
            $error_code   = $body_data['type'] ?? $body_data['code'] ?? $error_code;
            $error_detail = $body_data['detail'] ?? $body_data['title'] ?? $body_data['message'] ?? $error_detail;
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
                break;
            case 422:
                $error_detail = 'Validation failed: ' . $error_detail;
                $retryable = false; // Fatal - payload invalid
                break;
            case 429:
                $error_detail = 'Rate limited';
                $retryable = true; // Retry with backoff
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
            CABMS_Lead_DB::mark_failed($submission_id, $http_code, $safe_error, $body_raw);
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
        if (!in_array($row->sync_status, array('pending', 'failed'), true)) {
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

        // Per-workspace intake tokens
        $intake_tokens = array(
            'solarcell'    => !empty($options['intake_token_solarcell'])    ? $options['intake_token_solarcell']    : '',
            'smart_home'   => !empty($options['intake_token_smart_home'])   ? $options['intake_token_smart_home']   : '',
            'cctv'         => !empty($options['intake_token_cctv'])         ? $options['intake_token_cctv']         : '',
        );
        $workspace_id = $row->workspace_id;
        $intake_token = $intake_tokens[$workspace_id] ?? '';

        if (empty($intake_token)) {
            return array('success' => false, 'error' => 'Intake token not configured for workspace: ' . $workspace_id);
        }

        $base_api_url = !empty($options['base_api_url']) ? rtrim($options['base_api_url'], '/') : 'https://cabms.workers.dev/api/v1/public/enquiries';

        // Reconstruct ORIGINAL lead payload from stored raw_payload
        $lead = json_decode($row->raw_payload, true);
        if (!is_array($lead)) {
            // Fallback to column data
            $lead = array(
                'customer_name'     => $row->customer_name,
                'email'             => $row->email,
                'phone'             => $row->phone,
                'site_address'      => $row->address,
                'service_requested' => $row->service_requested,
                'notes'             => $row->notes,
                'source_type'       => $row->source_type,
                'source_form_name'  => $row->source_form_name,
                'source_page_url'   => $row->source_page_url,
                'submitted_at'      => $row->created_at,
                'workspace_id'      => $row->workspace_id,
            );
        }

        // Use SAME idempotency key (critical for Worker deduplication)
        $idempotency_key = $row->idempotency_key;

        return self::dispatch_to_cabms($row->id, $lead, $idempotency_key, $base_api_url, $intake_token, $workspace_id);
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
    private static function send_staff_email($lead, $recipients_str) {
        $recipients = array_map('trim', explode(',', $recipients_str));
        $to = array_filter($recipients, 'is_email');
        if (empty($to)) {
            $to = array(get_option('admin_email'));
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
        $message .= "This lead was logged locally in WordPress and queued for CABMS sync.\n";

        $headers = array('Content-Type: text/plain; charset=UTF-8');
        if (!empty($lead['email'])) {
            $headers[] = 'Reply-To: ' . $lead['customer_name'] . ' <' . $lead['email'] . '>';
        }

        @wp_mail($to, $subject, $message, $headers);
    }
}