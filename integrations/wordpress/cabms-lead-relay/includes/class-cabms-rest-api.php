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
        $params = $request->get_json_params();
        if (empty($params)) {
            $params = $request->get_params();
        }

        $idempotency_key = $request->get_header('idempotency-key') ?: ($params['idempotency_key'] ?? '');

        $lead_data = array(
            'customer_name'     => sanitize_text_field($params['customer_name'] ?? $params['name'] ?? 'Google Form Lead'),
            'email'             => sanitize_email($params['email'] ?? ''),
            'phone'             => sanitize_text_field($params['phone'] ?? $params['tel'] ?? ''),
            'address'           => sanitize_textarea_field($params['address'] ?? ''),
            'service_requested' => sanitize_text_field($params['service_requested'] ?? 'Google Form Inquiry'),
            'notes'             => sanitize_textarea_field($params['notes'] ?? ''),
            'idempotency_key'   => sanitize_text_field($idempotency_key),
        );

        $source_form_name = sanitize_text_field($params['source_form_name'] ?? 'Google Form Submission');
        $source_page_url  = esc_url_raw($params['source_page_url'] ?? '');

        $result = CABMS_Lead_Dispatcher::process_lead(
            $lead_data,
            'google_forms',
            $source_form_name,
            $source_page_url
        );

        if (!empty($result['success'])) {
            return new WP_REST_Response($result, 200);
        } else {
            return new WP_REST_Response($result, 500);
        }
    }
}
