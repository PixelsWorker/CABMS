<?php
/**
 * Exact provider form allow-lists and field mappings for CABMS Connect.
 * This class never infers a mapping from labels, titles, or substrings.
 */
if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Form_Mapping {
    private static $handled = array();

    private const MAX_SOURCE_FIELD_BYTES = 8192;
    private const MAX_SOURCE_LIST_ITEMS = 64;

    private const REQUIRED_FIELDS = array('customer_name', 'email', 'phone', 'service_requested');
    private const ALLOWED_FIELDS = array('customer_name', 'email', 'phone', 'service_requested', 'site_address', 'suburb', 'postcode', 'notes');

    /** Keep email classification identical to the Worker intake contract. */
    public static function worker_email_is_valid($email) {
        if (!is_string($email)) return false;
        $email = strtolower(trim($email));
        return strlen($email) <= 254
            && (bool) preg_match("/^[a-zA-Z0-9.!#$%&'*+\\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/", $email);
    }

    public static function handle_elementor($record) {
        try {
            if (!is_object($record) || !method_exists($record, 'get_form_settings') || !method_exists($record, 'get')) {
                return;
            }
            // Elementor's explicit Form ID setting is the only accepted identity.
            $form_id = $record->get_form_settings('form_id');
            $fields = $record->get('fields');
            if (!is_string($form_id) || !is_array($fields)) {
                return;
            }
            $mapping = self::get_mapping('elementor', $form_id);
            $data = self::map_provider_fields('elementor', $fields, $mapping);
            if (!$data || !self::claim_once('elementor', $form_id, $record)) {
                return;
            }
            $form_name = method_exists($record, 'get_form_settings')
                ? (string) $record->get_form_settings('form_name')
                : 'Elementor form';
            $manual_review_reason = self::recoverable_validation_reason($data);
            if ($manual_review_reason !== '') {
                CABMS_Lead_Dispatcher::process_lead($data, 'elementor_pro', $form_name, wp_get_referer(), $manual_review_reason);
                return;
            }
            if (!self::valid_worker_fields($data)) {
                return;
            }
            CABMS_Lead_Dispatcher::process_lead($data, 'elementor_pro', $form_name, wp_get_referer());
        } catch (Throwable $error) {
            error_log('[CABMS Lead Relay] Elementor adapter skipped after an integration error.');
        }
    }

    public static function handle_cf7($contact_form) {
        try {
            if (!is_object($contact_form) || !method_exists($contact_form, 'id') || !class_exists('WPCF7_Submission')) {
                return;
            }
            $submission = WPCF7_Submission::get_instance();
            if (!$submission || (method_exists($submission, 'is') && $submission->is('spam'))) {
                return;
            }
            $form_id = (string) $contact_form->id();
            $mapping = self::get_mapping('contact_form_7', $form_id);
            $posted = $submission->get_posted_data();
            $data = self::map_provider_fields('contact_form_7', is_array($posted) ? $posted : array(), $mapping);
            if (!$data || !self::claim_once('contact_form_7', $form_id, $submission)) {
                return;
            }
            $form_name = method_exists($contact_form, 'title') ? (string) $contact_form->title() : 'Contact Form 7';
            $manual_review_reason = self::recoverable_validation_reason($data);
            if ($manual_review_reason !== '') {
                CABMS_Lead_Dispatcher::process_lead($data, 'contact_form_7', $form_name, wp_get_referer(), $manual_review_reason);
                return;
            }
            if (!self::valid_worker_fields($data)) {
                return;
            }
            CABMS_Lead_Dispatcher::process_lead($data, 'contact_form_7', $form_name, wp_get_referer());
        } catch (Throwable $error) {
            error_log('[CABMS Lead Relay] Contact Form 7 adapter skipped after an integration error.');
        }
    }

    public static function get_mapping($provider, $form_id, $options = null) {
        if (!in_array($provider, array('elementor', 'contact_form_7'), true)
            || !is_string($form_id) || $form_id === '' || strlen($form_id) > 100) {
            return array();
        }
        if ($provider === 'contact_form_7' && !preg_match('/^[0-9]+$/', $form_id)) {
            return array();
        }
        if ($provider === 'elementor' && !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $form_id)) {
            return array();
        }
        if (!is_array($options)) {
            $options = get_option('cabms_lead_relay_settings', array());
        }
        $mapping = $options['form_mappings'][$provider][$form_id] ?? array();
        if (!is_array($mapping) || !isset($mapping['fields']) || !is_array($mapping['fields'])
            || (isset($mapping['values']) && !is_array($mapping['values']))
            || array_diff(array_keys($mapping), array('fields', 'values'))) {
            return array();
        }
        $values = isset($mapping['values']) && is_array($mapping['values']) ? $mapping['values'] : array();
        foreach (self::REQUIRED_FIELDS as $required) {
            if ((!isset($mapping['fields'][$required]) || !is_string($mapping['fields'][$required]) || trim($mapping['fields'][$required]) === '')
                && (!isset($values[$required]) || !is_string($values[$required]) || trim($values[$required]) === '')) {
                return array();
            }
        }
        foreach ($mapping['fields'] as $canonical => $source_key) {
            if (!in_array($canonical, self::ALLOWED_FIELDS, true)
                || !is_string($source_key) || trim($source_key) === '' || strlen($source_key) > 100) {
                return array();
            }
        }
        foreach ($values as $canonical => $value) {
            if ($canonical !== 'service_requested' || isset($mapping['fields'][$canonical])
                || !is_string($value) || trim($value) === '' || self::worker_string_length($value) > 500) {
                return array();
            }
        }
        return $mapping;
    }

    public static function map_provider_fields($provider, $raw_fields, $mapping) {
        if (!in_array($provider, array('elementor', 'contact_form_7'), true)
            || empty($mapping['fields']) || !is_array($mapping['fields']) || !is_array($raw_fields)) {
            return array();
        }
        $mapped = array();
        foreach ($mapping['fields'] as $canonical => $source_key) {
            if (!array_key_exists($source_key, $raw_fields)) {
                $mapped[$canonical] = '';
                continue;
            }
            $value = $raw_fields[$source_key];
            if ($provider === 'elementor') {
                if (!is_array($value) || !array_key_exists('value', $value)) {
                    return array();
                }
                $value = $value['value'];
            }
            if (is_array($value)) {
                if (count($value) > self::MAX_SOURCE_LIST_ITEMS) return array();
                $parts = array();
                $aggregate_bytes = 0;
                foreach ($value as $item) {
                    if (!is_scalar($item)) return array();
                    $part = (string) $item;
                    $aggregate_bytes += strlen($part) + (count($parts) > 0 ? 2 : 0);
                    if ($aggregate_bytes > self::MAX_SOURCE_FIELD_BYTES) return array();
                    $parts[] = $part;
                }
                $value = implode(', ', $parts);
            }
            if (!is_scalar($value) || strlen((string) $value) > self::MAX_SOURCE_FIELD_BYTES) {
                return array();
            }
            $mapped[$canonical] = (string) $value;
        }
        foreach (($mapping['values'] ?? array()) as $canonical => $value) {
            if ($canonical !== 'service_requested' || isset($mapped[$canonical]) || !is_string($value)
                || trim($value) === '' || self::worker_string_length($value) > 500) {
                return array();
            }
            $mapped[$canonical] = trim($value);
        }
        if (isset($mapped['email'])) $mapped['email'] = strtolower(trim($mapped['email']));
        if (isset($mapped['phone'])) $mapped['phone'] = trim($mapped['phone']);
        return $mapped;
    }

    private static function valid_worker_fields($data) {
        return self::valid_mapped_fields($data);
    }

    /** Classify shortcode/provider data before it can enter the dispatch queue. */
    public static function classify_for_dispatch($data) {
        $review_reason = self::recoverable_validation_reason($data);
        if ($review_reason !== '') {
            return array('status' => 'review_required', 'reason' => $review_reason);
        }
        if (!self::valid_worker_fields($data)) {
            return array(
                'status' => 'invalid',
                'message' => 'Provide valid contact information and required enquiry fields before submitting.',
            );
        }
        return array('status' => 'ready', 'reason' => '');
    }

    private static function recoverable_validation_reason($data) {
        if (!is_array($data)) return '';
        $name = trim((string) ($data['customer_name'] ?? ''));
        $email = trim((string) ($data['email'] ?? ''));
        $phone = trim((string) ($data['phone'] ?? ''));
        $service = trim((string) ($data['service_requested'] ?? ''));
        $address = (string) ($data['site_address'] ?? '');
        $suburb = trim((string) ($data['suburb'] ?? ''));
        $postcode = trim((string) ($data['postcode'] ?? ''));
        $notes = (string) ($data['notes'] ?? '');
        preg_match_all('~https?://~i', $notes, $urls);
        // Bounded source inputs that still exceed Worker validation limits are
        // rejected; they are not converted into staff review records.
        if (self::worker_string_length($name) > 120 || self::worker_string_length($email) > 254
            || self::worker_string_length($phone) > 40 || self::worker_string_length($service) > 500
            || self::worker_string_length($address) > 500 || self::worker_string_length($suburb) > 120
            || self::worker_string_length($postcode) > 10 || self::worker_string_length($notes) > 2000
            || count($urls[0]) > 3) {
            return '';
        }
        $email_usable = self::worker_email_is_valid($email);
        $phone_usable = self::worker_string_length($phone) >= 4;
        // No contact method means the allow-listed adapter does not accept or store this enquiry.
        if (!$email_usable && !$phone_usable) return '';
        $issues = array();
        if ($name === '') $issues[] = 'customer name is blank';
        if (!$email_usable) $issues[] = 'email is invalid or blank';
        if (!$phone_usable) $issues[] = 'phone is incomplete';
        if ($service === '') $issues[] = 'service selection is blank';
        if ($postcode !== '' && !preg_match('/^\d{4}$/', $postcode)) $issues[] = 'postcode needs review';
        if (self::persisted_site_address_length($address, $suburb, $postcode) > 500) return '';
        return $issues ? 'Manual review required: Worker intake validation failed for ' . implode(', ', $issues) . '.' : '';
    }

    /** Match JavaScript String.length used by the Worker (UTF-16 code units). */
    public static function worker_string_length($value) {
        if (!is_string($value)) return PHP_INT_MAX;
        $code_points = preg_match_all('/./us', $value);
        $supplementary = preg_match_all('/[\x{10000}-\x{10FFFF}]/u', $value);
        if ($code_points === false || $supplementary === false) return PHP_INT_MAX;
        return $code_points + $supplementary;
    }

    private static function valid_mapped_fields($data) {
        $name = trim((string) ($data['customer_name'] ?? ''));
        $email = trim((string) ($data['email'] ?? ''));
        $phone = trim((string) ($data['phone'] ?? ''));
        $service = trim((string) ($data['service_requested'] ?? ''));
        $address = (string) ($data['site_address'] ?? '');
        $suburb = trim((string) ($data['suburb'] ?? ''));
        $postcode = trim((string) ($data['postcode'] ?? ''));
        $notes = (string) ($data['notes'] ?? '');
        preg_match_all('~https?://~i', $notes, $urls);
        return self::worker_string_length($name) >= 1 && self::worker_string_length($name) <= 120
            && self::worker_string_length($email) <= 254 && self::worker_email_is_valid($email)
            && self::worker_string_length($phone) >= 4 && self::worker_string_length($phone) <= 40
            && self::worker_string_length($service) >= 1 && self::worker_string_length($service) <= 500
            && self::worker_string_length($address) <= 500
            && self::worker_string_length($suburb) <= 120
            && self::worker_string_length($postcode) <= 10
            && ($postcode === '' || (bool) preg_match('/^\d{4}$/', $postcode))
            && self::persisted_site_address_length($address, $suburb, $postcode) <= 500
            && self::worker_string_length($notes) <= 2000 && count($urls[0]) <= 3;
    }

    private static function persisted_site_address_length($address, $suburb, $postcode) {
        if ($suburb === '' && $postcode === '') return self::worker_string_length($address);
        $parts = array();
        if (trim($address) !== '') $parts[] = 'Street: ' . trim($address);
        if ($suburb !== '') $parts[] = 'Suburb: ' . $suburb;
        if ($postcode !== '') $parts[] = 'Postcode: ' . $postcode;
        return self::worker_string_length(implode('; ', $parts));
    }

    private static function claim_once($provider, $form_id, $object) {
        $key = $provider . ':' . $form_id . ':' . spl_object_id($object);
        if (isset(self::$handled[$key])) {
            return false;
        }
        self::$handled[$key] = true;
        return true;
    }

    public static function cctv_form_id_matches($options, $posted_form_id) {
        if (!is_array($options)
            || (isset($options['workspace_id']) ? $options['workspace_id'] : '') !== 'cctv'
            || !isset($options['cctv_form_id']) || !is_string($options['cctv_form_id'])
            || $options['cctv_form_id'] === '' || !is_string($posted_form_id) || $posted_form_id === '') {
            return false;
        }
        return hash_equals($options['cctv_form_id'], $posted_form_id);
    }

    /** Exact source keys observed on the live standalone CCTV contact form. */
    public static function map_cctv_standalone_fields($raw_fields) {
        if (!is_array($raw_fields)) return array();
        $property_type = isset($raw_fields['property_type']) && is_scalar($raw_fields['property_type'])
            ? trim((string) $raw_fields['property_type'])
            : '';
        $message = isset($raw_fields['message']) && is_scalar($raw_fields['message'])
            ? trim((string) $raw_fields['message'])
            : '';
        $notes = $property_type !== '' ? 'Property type: ' . $property_type : '';
        if ($message !== '') {
            $notes .= ($notes !== '' ? "\n\n" : '') . $message;
        }
        $mapped = array(
            'customer_name' => isset($raw_fields['name']) && is_scalar($raw_fields['name']) ? trim((string) $raw_fields['name']) : '',
            'email' => isset($raw_fields['email']) && is_scalar($raw_fields['email']) ? trim((string) $raw_fields['email']) : '',
            'phone' => isset($raw_fields['phone']) && is_scalar($raw_fields['phone']) ? trim((string) $raw_fields['phone']) : '',
            'suburb' => isset($raw_fields['suburb']) && is_scalar($raw_fields['suburb']) ? trim((string) $raw_fields['suburb']) : '',
            'service_requested' => 'General CCTV Enquiry',
            'notes' => $notes,
        );
        $mapped['email'] = strtolower(trim($mapped['email']));
        $mapped['phone'] = trim($mapped['phone']);
        return self::valid_worker_fields($mapped) ? $mapped : array();
    }
}
