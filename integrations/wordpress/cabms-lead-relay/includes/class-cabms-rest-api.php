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
            $params = $request->get_json_params();
            if (!is_array($params) || !$params) $params = $request->get_params();
            if (!is_array($params)) return self::validation_error('The request payload must be an object.');

            $raw_fields = array(
                'customer_name' => $params['customer_name'] ?? $params['name'] ?? '',
                'email' => $params['email'] ?? '',
                'phone' => $params['phone'] ?? $params['tel'] ?? '',
                'service_requested' => $params['service_requested'] ?? '',
                'site_address' => $params['site_address'] ?? $params['address'] ?? '',
                'notes' => $params['notes'] ?? '',
            );
            foreach ($raw_fields as $field => $value) {
                if (!is_scalar($value)) return self::validation_error('The request contains a malformed field.');
                $raw_fields[$field] = (string) $value;
                if (strlen($raw_fields[$field]) > 8192) return self::validation_error('The request contains a field that exceeds the accepted size.');
            }

            $lead_data = array(
                'customer_name' => sanitize_text_field($raw_fields['customer_name']),
                'email' => sanitize_email($raw_fields['email']),
                'phone' => sanitize_text_field($raw_fields['phone']),
                'site_address' => sanitize_textarea_field($raw_fields['site_address']),
                'service_requested' => sanitize_text_field($raw_fields['service_requested']),
                'notes' => sanitize_textarea_field($raw_fields['notes']),
            );

            if (!self::worker_fields_within_contract($lead_data)) {
                return self::validation_error('The request contains a field outside the accepted CABMS limits.');
            }

            $email_usable = is_email($lead_data['email']);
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
            $body_key = $params['idempotency_key'] ?? '';
            if (!is_scalar($header_key)) $header_key = '';
            if (!is_scalar($body_key)) return self::validation_error('The idempotency key is malformed.');
            $idempotency_key = sanitize_text_field((string) ($header_key !== '' ? $header_key : $body_key));
            $lead_data['idempotency_key'] = $idempotency_key;

            $source_name = $params['source_form_name'] ?? 'Google Form Submission';
            $source_url = $params['source_page_url'] ?? '';
            if (!is_scalar($source_name) || !is_scalar($source_url)) {
                return self::validation_error('The request metadata is malformed.');
            }

            $result = CABMS_Lead_Dispatcher::process_lead(
                $lead_data,
                'google_forms',
                sanitize_text_field((string) $source_name),
                esc_url_raw((string) $source_url),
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
                && !empty($result['idempotency_key']);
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
        preg_match_all('~https?://\S+~i', $data['notes'], $urls);
        return count($urls[0]) <= 3;
    }

    private static function worker_string_length($value) {
        if (!is_string($value)) return PHP_INT_MAX;
        $code_points = preg_match_all('/./us', $value);
        $supplementary = preg_match_all('/[\x{10000}-\x{10FFFF}]/u', $value);
        if ($code_points === false || $supplementary === false) return PHP_INT_MAX;
        return $code_points + $supplementary;
    }
}
