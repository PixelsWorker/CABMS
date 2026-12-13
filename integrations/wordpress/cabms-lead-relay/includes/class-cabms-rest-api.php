<?php
/**
 * CABMS REST API Endpoints
 *
 * Provides a dedicated webhook endpoint inside WordPress:
 * POST /wp-json/cabms/v1/google-form-webhook
 * for receiving and relaying leads submitted through Google Forms (Apps Script).
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_REST_API {
    private const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
    private const MAX_WEBHOOK_SOURCE_FIELD_BYTES = 8192;

    public static function init() {
        add_action('rest_api_init', array(__CLASS__, 'register_routes'));
    }

    public static function register_routes() {
        register_rest_route('cabms/v1', '/google-form-webhook', array(
            'methods'             => 'POST',
            'callback'            => array(__CLASS__, 'handle_google_form_webhook'),
            'permission_callback' => array(__CLASS__, 'verify_webhook_permission'),
        ));
    }

    /**
     * Webhook security verification
     */
    public static function verify_webhook_permission($request) {
        $options = get_option('cabms_lead_relay_settings', array());
        $configured_secret = !empty($options['webhook_secret']) ? $options['webhook_secret'] : '';

        // If no secret configured, fail closed
        if (empty($configured_secret) || !is_string($configured_secret)) {
            return new WP_Error(
                'cabms_rest_not_configured',
                'Webhook secret is not configured.',
                array('status' => 503)
            );
        }

        // 1. Check X-CABMS-Signature header HMAC
        $signature = $request->get_header('x-cabms-signature');
        $timestamp = $request->get_header('x-cabms-timestamp');
        $raw_body  = $request->get_body();
        if (is_string($raw_body) && strlen($raw_body) > self::MAX_WEBHOOK_BODY_BYTES) {
            return new WP_Error('cabms_rest_payload_too_large', 'Webhook body exceeds 64 KiB.', array('status' => 413));
        }

        if (!empty($signature) && !empty($timestamp)) {
            // Check timestamp freshness window (within 300 seconds)
            if (!ctype_digit((string) $timestamp) || abs(time() - (int) $timestamp) > 300) {
                return new WP_Error(
                    'cabms_rest_expired_timestamp',
                    'Webhook timestamp is invalid or expired (must be within 300 seconds).',
                    array('status' => 401)
                );
            }

            if (is_string($signature)) {
                $expected_sig = hash_hmac('sha256', $timestamp . '.' . $raw_body, $configured_secret);
                if (hash_equals($expected_sig, $signature)) {
                    return true;
                }
            }
        }

        // 2. Check Authorization Bearer header
        $auth_header = $request->get_header('authorization');
        if (!empty($auth_header) && is_string($auth_header) && preg_match('/Bearer\s+(.*)$/i', $auth_header, $matches)) {
            $token = trim($matches[1]);
            if (is_string($token) && $token !== '' && hash_equals($configured_secret, $token)) {
                return true;
            }
        }

        return new WP_Error(
            'cabms_rest_forbidden',
            'Invalid or missing HMAC signature / webhook secret.',
            array('status' => 403)
        );
    }

    /**
     * Webhook request handler
     */
    public static function handle_google_form_webhook($request) {
        try {
            $raw_body = $request->get_body();
            if (is_string($raw_body) && strlen($raw_body) > self::MAX_WEBHOOK_BODY_BYTES) {
                return new WP_REST_Response(array('success' => false, 'local_saved' => false, 'delivery_status' => 'rejected', 'error' => 'Webhook body exceeds 64 KiB.'), 413);
            }
            $params = $request->get_json_params();
            if (!is_array($params) || !$params) $params = $request->get_params();
            if (!is_array($params)) return self::validation_error('The request payload must be an object.');

            $site_options = get_option('cabms_lead_relay_settings', array());
            $site_workspace = is_array($site_options) && isset($site_options['workspace_id']) && is_string($site_options['workspace_id'])
                ? trim($site_options['workspace_id']) : '';
            $requested_workspace = $params['workspace_id'] ?? null;
            if ($site_workspace === '' || !is_string($requested_workspace) || trim($requested_workspace) !== $site_workspace) {
                return self::validation_error('The requested workspace does not match this WordPress site.');
            }

            $allowed_keys = array('workspace_id', 'brand_id', 'customer_name', 'name', 'email', 'phone', 'tel', 'service_requested', 'site_address', 'address', 'notes', 'source_website', 'source_page_url', 'source_form_name', 'idempotency_key');
            if (array_diff(array_keys($params), $allowed_keys)) return self::validation_error('The request contains an unsupported field.');

            $raw_fields = array(
                'customer_name' => $params['customer_name'] ?? $params['name'] ?? '',
                'email' => $params['email'] ?? '',
                'phone' => $params['phone'] ?? $params['tel'] ?? '',
                'service_requested' => $params['service_requested'] ?? '',
                'site_address' => $params['site_address'] ?? $params['address'] ?? '',
                'notes' => $params['notes'] ?? '',
            );
            foreach ($raw_fields as $field => $value) {
                if (!is_string($value)) return self::validation_error('The request contains a malformed field.');
                $raw_fields[$field] = (string) $value;
                if (strlen($raw_fields[$field]) > self::MAX_WEBHOOK_SOURCE_FIELD_BYTES) return self::validation_error('The request contains a field that exceeds the accepted size.');
            }

            $lead_data = array(
                'workspace_id' => $site_workspace,
                'customer_name' => sanitize_text_field($raw_fields['customer_name']),
                // Classify using the same trim/lowercase/email contract as Worker.
                // The dispatcher sanitizes its local display copy after review classification.
                'email' => strtolower(trim($raw_fields['email'])),
                'phone' => sanitize_text_field($raw_fields['phone']),
                'site_address' => sanitize_textarea_field($raw_fields['site_address']),
                'service_requested' => sanitize_text_field($raw_fields['service_requested']),
                'notes' => sanitize_textarea_field($raw_fields['notes']),
            );

            if (!self::worker_fields_within_contract($lead_data)) {
                return self::validation_error('The request contains a field outside the accepted CABMS limits.');
            }

            $email_usable = CABMS_Form_Mapping::worker_email_is_valid($lead_data['email']);
            $phone_usable = self::worker_string_length($lead_data['phone']) >= 4;
            if (!$email_usable && !$phone_usable) {
                return self::validation_error('Provide at least one valid email address or phone number.');
            }

            $manual_review_issues = array();
            if (trim($lead_data['customer_name']) === '') $manual_review_issues[] = 'customer name is blank';
            if (!$email_usable) $manual_review_issues[] = 'email is invalid or blank';
            if (!$phone_usable) $manual_review_issues[] = 'phone is incomplete';
            if (trim($lead_data['service_requested']) === '') $manual_review_issues[] = 'service selection is blank';
            $manual_review_reason = $manual_review_issues
                ? 'Manual review required: Worker intake validation failed for ' . implode(', ', $manual_review_issues) . '.'
                : '';

            $header_key = $request->get_header('idempotency-key');
            $body_key_present = array_key_exists('idempotency_key', $params);
            $body_key = $body_key_present ? $params['idempotency_key'] : null;
            $header_key_present = $header_key !== null;
            if ($header_key_present && !is_string($header_key)) return self::validation_error('The idempotency key is malformed.');
            if ($body_key_present && !is_string($body_key)) return self::validation_error('The idempotency key is malformed.');
            $key_supplied = $header_key_present || $body_key_present;
            if (!$key_supplied) return self::validation_error('An idempotency key is required.');
            $idempotency_key = $header_key_present ? trim($header_key) : ($body_key_present ? trim($body_key) : '');
            if ($key_supplied && !preg_match('/^[A-Za-z0-9._:-]{1,128}$/', $idempotency_key)) {
                return self::validation_error('The idempotency key is malformed.');
            }
            if ($key_supplied) $lead_data['idempotency_key'] = $idempotency_key;

            $source_name = $params['source_form_name'] ?? 'Google Form Submission';
            // `source_website` is the Google Form's published URL. Prefer an
            // explicit host-page URL when supplied by an embed; otherwise keep
            // the form URL intact through the local queue and Worker payload.
            $source_page_url = $params['source_page_url'] ?? '';
            $source_url = is_string($source_page_url) && trim($source_page_url) !== ''
                ? $source_page_url
                : ($params['source_website'] ?? '');
            if (!is_string($source_name) || !is_string($source_url)) {
                return self::validation_error('The request metadata is malformed.');
            }
            $source_url = self::worker_slice(esc_url_raw((string) $source_url), 200);
            $source_name = sanitize_text_field((string) $source_name);
            if (self::worker_string_length($source_name) > 255) return self::validation_error('The form name exceeds the accepted size.');

            $result = CABMS_Lead_Dispatcher::process_lead(
                $lead_data,
                'google_forms',
                $source_name,
                $source_url,
                $manual_review_reason
            );

            if (!is_array($result)) {
                error_log('[CABMS Lead Relay] Google Forms webhook processing returned no durable result.');
                return self::operational_error();
            }

            if (!empty($result['success'])) {
                $has_receipt = !empty($result['local_saved'])
                    || (isset($result['submission_id']) && is_numeric($result['submission_id']) && (int) $result['submission_id'] > 0);
                if (!$has_receipt) {
                    error_log('[CABMS Lead Relay] Google Forms webhook processing returned no durable receipt.');
                    return self::operational_error();
                }
                return new WP_REST_Response($result, 200);
            }

            $status = isset($result['http_status']) ? (int) $result['http_status'] : 0;
            $retryable = !empty($result['retryable']);
            $has_existing_row = isset($result['submission_id'])
                && is_numeric($result['submission_id']) && (int) $result['submission_id'] > 0;
            if (!$retryable && $status === 422) {
                return new WP_REST_Response(array(
                    'success' => false,
                    'local_saved' => !empty($result['local_saved']),
                    'delivery_status' => !empty($result['local_saved']) ? 'pending' : 'rejected',
                    'error' => 'The enquiry could not be accepted because its data did not pass validation.',
                ), 422);
            }

            $local_idempotency_conflict = $status === 0 && $has_existing_row
                && isset($result['idempotency_key']) && is_string($result['idempotency_key']) && $result['idempotency_key'] !== '';
            if (!$retryable && ($status === 409 || $local_idempotency_conflict)) {
                return new WP_REST_Response(array(
                    'success' => false,
                    'local_saved' => $has_existing_row || !empty($result['local_saved']),
                    'delivery_status' => 'rejected',
                    'error' => 'This idempotency key is already associated with a different enquiry.',
                ), 409);
            }

            error_log('[CABMS Lead Relay] Google Forms webhook processing failed before confirmed acceptance.');
            return self::operational_error();
        } catch (Throwable $error) {
            error_log('[CABMS Lead Relay] Google Forms webhook processing failed unexpectedly.');
            return self::operational_error();
        }
    }

    private static function validation_error($message) {
        return new WP_REST_Response(array(
            'success' => false,
            'local_saved' => false,
            'delivery_status' => 'rejected',
            'error' => $message,
        ), 422);
    }

    private static function operational_error() {
        return new WP_REST_Response(array(
            'success' => false,
            'local_saved' => false,
            'delivery_status' => 'unconfirmed',
            'error' => 'The submission could not be confirmed as saved. Retry using the original idempotency key.',
        ), 503);
    }

    private static function worker_fields_within_contract($data) {
        $limits = array(
            'customer_name' => 120,
            'email' => 254,
            'phone' => 40,
            'service_requested' => 500,
            'site_address' => 500,
            'notes' => 2000,
        );
        foreach ($limits as $field => $limit) {
            if (self::worker_string_length($data[$field]) > $limit) return false;
        }
        preg_match_all('~https?://~i', $data['notes'], $urls);
        return count($urls[0]) <= 3;
    }

    private static function worker_string_length($value) {
        if (!is_string($value)) return PHP_INT_MAX;
        $code_points = preg_match_all('/./us', $value);
        $supplementary = preg_match_all('/[\x{10000}-\x{10FFFF}]/u', $value);
        return $code_points === false || $supplementary === false ? PHP_INT_MAX : $code_points + $supplementary;
    }

    private static function worker_slice($value, $limit) {
        if (!is_string($value)) return '';
        $matched = preg_match_all('/./us', $value, $characters);
        if ($matched === false) return '';
        return implode('', array_slice($characters[0], 0, $limit));
    }

}
