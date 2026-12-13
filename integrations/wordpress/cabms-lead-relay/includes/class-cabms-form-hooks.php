<?php
/**
 * CABMS Form Hooks & Shortcodes
 *
 * Implements hooks for:
 * 1. Elementor Pro Forms (elementor_pro/forms/new_record)
 * 2. Contact Form 7 (wpcf7_before_send_mail)
 * 3. CCTV Custom Quote Form (POST interceptor with honeypot)
 * 4. [cabms_contact_form] Shortcode fallback
 * 5. [cabms_google_form] Google Forms embed shortcode
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Form_Hooks {

    public static function verify_shortcode_workspace_nonce($workspace_id, $nonce) {
        $allowed_workspaces = array('solarcell', 'smart_home', 'cctv');
        $action = $workspace_id === '' ? 'cabms_lead_form_action_unconfigured' : 'cabms_lead_form_action_' . $workspace_id;
        return is_string($workspace_id)
            && ($workspace_id === '' || in_array($workspace_id, $allowed_workspaces, true))
            && is_string($nonce)
            && $nonce !== ''
            && wp_verify_nonce($nonce, $action);
    }

    public static function init() {
        // 1. Elementor Pro Forms hook
        add_action('elementor_pro/forms/new_record', array(__CLASS__, 'handle_elementor_pro'), 10, 2);

        // 2. Contact Form 7 hook (fire before mail send so delivery failures do not drop leads)
        add_action('wpcf7_before_send_mail', array(__CLASS__, 'handle_cf7'), 10, 1);

        // 3. CCTV Custom Quote Form / Standard POST interceptor
        add_action('init', array(__CLASS__, 'handle_custom_post_forms'));

        // 4. Shortcode [cabms_contact_form]
        add_shortcode('cabms_contact_form', array(__CLASS__, 'render_shortcode_form'));

        // 5. Shortcode [cabms_cctv_quote_form] (On-Site CCTV Quote 2-column layout)
        add_shortcode('cabms_cctv_quote_form', array(__CLASS__, 'render_cctv_quote_form'));

        // 6. Shortcode [cabms_google_form url="..."]
        add_shortcode('cabms_google_form', array(__CLASS__, 'render_google_form_shortcode'));

        // AJAX handlers for the shortcode form
        add_action('wp_ajax_cabms_submit_lead', array(__CLASS__, 'ajax_handle_shortcode_submit'));
        add_action('wp_ajax_nopriv_cabms_submit_lead', array(__CLASS__, 'ajax_handle_shortcode_submit'));
        add_action('wp_ajax_cabms_get_cctv_mirror_nonce', array(__CLASS__, 'ajax_issue_cctv_mirror_nonce'));
        add_action('wp_ajax_nopriv_cabms_get_cctv_mirror_nonce', array(__CLASS__, 'ajax_issue_cctv_mirror_nonce'));
        add_action('wp_ajax_cabms_submit_cctv_mirror', array(__CLASS__, 'ajax_handle_cctv_mirror'));
        add_action('wp_ajax_nopriv_cabms_submit_cctv_mirror', array(__CLASS__, 'ajax_handle_cctv_mirror'));

        // Enqueue scripts & styles for shortcode form
        add_action('wp_enqueue_scripts', array(__CLASS__, 'enqueue_assets'));
    }

    /**
     * Enqueue CSS/JS for shortcode form
     */
    public static function enqueue_assets() {
        wp_register_style(
            'cabms-forms-css',
            CABMS_LEAD_RELAY_URL . 'assets/css/cabms-forms.css',
            array(),
            CABMS_LEAD_RELAY_VERSION
        );

        $options = get_option('cabms_lead_relay_settings', array());
        $form_id = isset($options['cctv_form_id']) && is_string($options['cctv_form_id']) ? $options['cctv_form_id'] : '';
        if (defined('CABMS_CCTV_STANDALONE_MIRROR_APPROVED') && CABMS_CCTV_STANDALONE_MIRROR_APPROVED === true
            && CABMS_Lead_Dispatcher::get_configured_workspace_id($options) === 'cctv'
            && CABMS_Form_Mapping::cctv_form_id_matches($options, $form_id)) {
            wp_register_script('cabms-cctv-standalone-mirror', CABMS_LEAD_RELAY_URL . 'assets/js/cctv-standalone-mirror.js', array(), CABMS_LEAD_RELAY_VERSION, true);
            wp_localize_script('cabms-cctv-standalone-mirror', 'CABMSCCTVMirror', array(
                'ajaxUrl' => admin_url('admin-ajax.php'),
                'formId' => $form_id,
            ));
            wp_enqueue_script('cabms-cctv-standalone-mirror');
        }
    }

    /** Issue a short-lived-form nonce on a noncached AJAX response, not in cached HTML. */
    public static function ajax_issue_cctv_mirror_nonce() {
        if (!defined('CABMS_CCTV_STANDALONE_MIRROR_APPROVED') || CABMS_CCTV_STANDALONE_MIRROR_APPROVED !== true) {
            wp_send_json_error('CCTV mirroring is disabled pending explicit architecture and site approval.', 403);
        }
        $options = get_option('cabms_lead_relay_settings', array());
        $form_id = isset($_POST['cctv_form_id']) ? sanitize_text_field(wp_unslash($_POST['cctv_form_id'])) : '';
        if (CABMS_Lead_Dispatcher::get_configured_workspace_id($options) !== 'cctv'
            || !CABMS_Form_Mapping::cctv_form_id_matches($options, $form_id)) {
            wp_send_json_error('CCTV integration is not configured for this form.', 403);
        }
        nocache_headers();
        wp_send_json_success(array('nonce' => wp_create_nonce('cabms_cctv_mirror_' . $form_id)));
    }

    /** Mirror the live standalone CCTV mailer form to the local queue; native mailer is untouched. */
    public static function ajax_handle_cctv_mirror() {
        if (!defined('CABMS_CCTV_STANDALONE_MIRROR_APPROVED') || CABMS_CCTV_STANDALONE_MIRROR_APPROVED !== true) {
            wp_send_json_error('CCTV mirroring is disabled pending explicit architecture and site approval.', 403);
        }
        $response_error = '';
        $response_status = 500;
        $response_data = array();
        try {
            $options = get_option('cabms_lead_relay_settings', array());
            $form_id = isset($_POST['cctv_form_id']) ? sanitize_text_field(wp_unslash($_POST['cctv_form_id'])) : '';
            $nonce = isset($_POST['cabms_mirror_nonce']) ? sanitize_text_field(wp_unslash($_POST['cabms_mirror_nonce'])) : '';
            if (CABMS_Lead_Dispatcher::get_configured_workspace_id($options) !== 'cctv'
                || !CABMS_Form_Mapping::cctv_form_id_matches($options, $form_id)
                || !wp_verify_nonce($nonce, 'cabms_cctv_mirror_' . $form_id)) {
                $response_error = 'CCTV form verification failed.';
                $response_status = 403;
            } elseif (!empty($_POST['website_address_hp'])) {
                $response_data = array('message' => 'received');
            } else {
                $data = CABMS_Form_Mapping::map_cctv_standalone_fields(wp_unslash($_POST));
                if (!$data) {
                    $response_error = 'Required CCTV enquiry fields are missing or invalid.';
                    $response_status = 400;
                } else {
                    if (array_key_exists('cabms_idempotency_key', $_POST)) {
                        $supplied_key = wp_unslash($_POST['cabms_idempotency_key']);
                        $data['idempotency_key'] = is_string($supplied_key) ? sanitize_text_field($supplied_key) : $supplied_key;
                    }
                    $result = CABMS_Lead_Dispatcher::process_lead($data, 'custom_cctv_form', $form_id, isset($_POST['page_url']) ? esc_url_raw(wp_unslash($_POST['page_url'])) : '');
                    $submission_id = is_array($result) && isset($result['submission_id']) && is_numeric($result['submission_id'])
                        ? (int) $result['submission_id']
                        : 0;
                    $saved_row = $submission_id > 0 ? CABMS_Lead_DB::get_by_id($submission_id) : null;
                    if (empty($result['success']) || !$saved_row || (int) $saved_row->id !== $submission_id) {
                        $response_error = 'The enquiry could not be saved to the local CABMS queue.';
                        $response_status = 503;
                    } else {
                        // This private AJAX receipt confirms local persistence only.
                        // It is not evidence that CABMS Worker/D1 delivery has completed.
                        $response_data = array('message' => 'received', 'local_saved' => true, 'submission_id' => $submission_id);
                    }
                }
            }
        } catch (Throwable $error) {
            error_log('[CABMS Lead Relay] CCTV mirror skipped after an integration error.');
            $response_error = 'The original website form is still being processed.';
            $response_status = 500;
        }
        if ($response_error !== '') {
            wp_send_json_error($response_error, $response_status);
        }
        wp_send_json_success($response_data);
    }

    /**
     * 1. Elementor Pro Form Submission Hook
     */
    public static function handle_elementor_pro($record, $handler) {
        // This callback runs after Elementor's actions. Missing mapping or an
        // adapter error skips CABMS only; Elementor retains its own result.
        CABMS_Form_Mapping::handle_elementor($record);
    }

    /**
     * 2. Contact Form 7 Submission Hook
     */
    public static function handle_cf7($contact_form) {
        CABMS_Form_Mapping::handle_cf7($contact_form);
    }

    /**
     * 3. CCTV Custom Quote Form / Standard POST Interceptor
     */
    public static function handle_custom_post_forms() {
        if (!defined('CABMS_CCTV_STANDALONE_MIRROR_APPROVED') || CABMS_CCTV_STANDALONE_MIRROR_APPROVED !== true) {
            return;
        }
        if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || is_admin()) {
            return;
        }

        $options = get_option('cabms_lead_relay_settings', array());
        $configured_workspace = CABMS_Lead_Dispatcher::get_configured_workspace_id($options);
        $configured_form_id = isset($options['cctv_form_id']) && is_string($options['cctv_form_id'])
            ? trim($options['cctv_form_id'])
            : '';
        $posted_form_id = isset($_POST['cabms_cctv_form_id']) && is_string($_POST['cabms_cctv_form_id'])
            ? sanitize_text_field(wp_unslash($_POST['cabms_cctv_form_id']))
            : '';
        if (!CABMS_Form_Mapping::cctv_form_id_matches($options, $posted_form_id)) {
            return;
        }

        // Ensure not double-handled if CF7, Elementor, or AJAX shortcode is processing
        if (isset($_POST['_wpcf7']) || isset($_POST['_elementor_form']) || (isset($_POST['action']) && $_POST['action'] === 'cabms_submit_lead')) {
            return;
        }

        $name   = $_POST['name'] ?? $_POST['your_name'] ?? $_POST['customer_name'] ?? '';
        $phone  = $_POST['phone'] ?? $_POST['phone_number'] ?? $_POST['tel'] ?? '';
        $email  = $_POST['email'] ?? $_POST['email_address'] ?? '';
        $suburb = $_POST['suburb'] ?? $_POST['property_suburb'] ?? $_POST['address'] ?? '';

        // Detect CCTV custom form fields from screenshot or standard HTML form
        if (!empty($name) && (!empty($phone) || !empty($email))) {
            // Check honeypot: if bot filled 'website_address_hp' or 'cabms_hp_field', silently discard
            if (!empty($_POST['website_address_hp']) || !empty($_POST['cabms_hp_field'])) {
                error_log('[CABMS Lead Relay] Spam bot trapped via honeypot.');
                return;
            }

            // Only intercept if it looks like a quote request
            if (empty($suburb) && !isset($_POST['property_type']) && !isset($_POST['project_details']) && !isset($_POST['message'])) {
                return;
            }

            $requested_service = sanitize_text_field(wp_unslash($_POST['property_type'] ?? $_POST['service'] ?? ''));
            $extracted = array(
                'customer_name'     => sanitize_text_field(wp_unslash($name)),
                'email'             => is_string($email) ? strtolower(trim(wp_unslash($email))) : '',
                'phone'             => is_string($phone) ? trim(sanitize_text_field(wp_unslash($phone))) : '',
                'site_address'      => sanitize_text_field(wp_unslash($suburb)),
                'service_requested' => $requested_service,
                'notes'             => sanitize_textarea_field(wp_unslash($_POST['project_details'] ?? $_POST['security_priorities'] ?? $_POST['message'] ?? $_POST['notes'] ?? '')),
                'workspace_id'      => $configured_workspace,
            );

            $validation = CABMS_Form_Mapping::classify_for_dispatch($extracted);
            if (($validation['status'] ?? '') === 'invalid') {
                return;
            }
            $manual_review_reason = ($validation['status'] ?? '') === 'review_required'
                ? (string) ($validation['reason'] ?? 'Manual review required: visitor contact details need verification.')
                : '';
            CABMS_Lead_Dispatcher::process_lead(
                $extracted,
                'custom_cctv_form',
                'Gold Coast CCTV Quote Form',
                wp_get_referer(),
                $manual_review_reason
            );
        }
    }

    /**
     * 4. Shortcode [cabms_contact_form]
     */
    public static function render_shortcode_form($atts) {
        if (is_array($atts) && isset($atts['layout']) && in_array(strtolower($atts['layout']), array('cctv', 'cctv_quote', 'cctv-quote'), true)) {
            return self::render_cctv_quote_form($atts);
        }

        wp_enqueue_style('cabms-forms-css');

        $options = get_option('cabms_lead_relay_settings', array());
        $workspace_id = CABMS_Lead_Dispatcher::get_configured_workspace_id($options);

        $defaults = array(
            'title'        => 'Request a Free Quote & Inspection',
            'button_text'  => 'Submit Request',
            'brand'        => $workspace_id,
        );
        $atts = shortcode_atts($defaults, $atts, 'cabms_contact_form');
        $atts['brand'] = $workspace_id;

        $nonce_action = $workspace_id === '' ? 'cabms_lead_form_action_unconfigured' : 'cabms_lead_form_action_' . $workspace_id;
        $nonce = wp_create_nonce($nonce_action);
        $instance_id = wp_unique_id('cabms-contact-');
        $ajax_url = admin_url('admin-ajax.php');

        ob_start();
        ?>
        <div class="cabms-form-container" data-brand="<?php echo esc_attr($atts['brand']); ?>">
            <h3 class="cabms-form-title"><?php echo esc_html($atts['title']); ?></h3>
            <div class="cabms-form-response" style="display:none;" role="alert"></div>

            <form class="cabms-lead-form" method="post" action="<?php echo esc_url($ajax_url); ?>">
                <input type="hidden" name="action" value="cabms_submit_lead" />
                <input type="hidden" name="cabms_lead_nonce" value="<?php echo esc_attr($nonce); ?>" />
                <input type="hidden" name="brand" value="<?php echo esc_attr($atts['brand']); ?>" />

                <!-- Honeypot anti-spam field -->
                <div style="position: absolute; left: -5000px;" aria-hidden="true">
                    <input type="text" name="cabms_hp_field" tabindex="-1" autocomplete="off" />
                </div>

                <div class="cabms-form-group">
                    <label for="cabms_name_<?php echo esc_attr($instance_id); ?>">Full Name <span class="required">*</span></label>
                    <input type="text" id="cabms_name_<?php echo esc_attr($instance_id); ?>" name="customer_name" required placeholder="e.g. John Smith" autocomplete="name" />
                </div>

                <div class="cabms-form-row">
                    <div class="cabms-form-group">
                        <label for="cabms_phone_<?php echo esc_attr($instance_id); ?>">Phone Number <span class="required">*</span></label>
                        <input type="tel" id="cabms_phone_<?php echo esc_attr($instance_id); ?>" name="phone" required placeholder="e.g. 0448 765 274" autocomplete="tel" />
                    </div>

                    <div class="cabms-form-group">
                        <label for="cabms_email_<?php echo esc_attr($instance_id); ?>">Email Address <span class="required">*</span></label>
                        <input type="email" id="cabms_email_<?php echo esc_attr($instance_id); ?>" name="email" required placeholder="e.g. john@example.com" autocomplete="email" />
                    </div>
                </div>

                <div class="cabms-form-row">
                    <div class="cabms-form-group">
                        <label for="cabms_address_<?php echo esc_attr($instance_id); ?>">Property Address / Suburb</label>
                        <input type="text" id="cabms_address_<?php echo esc_attr($instance_id); ?>" name="address" placeholder="e.g. Surfers Paradise, QLD 4217" autocomplete="street-address" />
                    </div>

                    <div class="cabms-form-group">
                        <label for="cabms_service_<?php echo esc_attr($instance_id); ?>">Service Required</label>
                        <select id="cabms_service_<?php echo esc_attr($instance_id); ?>" name="service_requested">
                            <option value="Solar Inverter Repair">Solar Inverter Repair</option>
                            <option value="Solar Panel Health Check">Solar Panel Health Check</option>
                            <option value="CCTV Camera Installation">CCTV Camera Installation</option>
                            <option value="Smart Home Automation">Smart Home Automation</option>
                            <option value="General Service / Other">General Service / Other</option>
                        </select>
                    </div>
                </div>

                <div class="cabms-form-group">
                    <label for="cabms_notes_<?php echo esc_attr($instance_id); ?>">Details or Symptoms</label>
                    <textarea id="cabms_notes_<?php echo esc_attr($instance_id); ?>" name="notes" rows="4" placeholder="Please describe the issue, inverter brand/model, or security requirements..."></textarea>
                </div>

                <button type="submit" class="cabms-submit-btn">
                    <span><?php echo esc_html($atts['button_text']); ?></span>
                    <span class="cabms-spinner" style="display:none;">⏳ Processing...</span>
                </button>
            </form>
        </div>

        <script>
        (function() {
            document.querySelectorAll('.cabms-lead-form').forEach(function(form) {
                if (form.dataset.cabmsBound) return;
                form.dataset.cabmsBound = '1';
                form.addEventListener('submit', function(e) {
                    e.preventDefault();
                    var container = form.closest('.cabms-form-container') || form.closest('.cabms-quote-form-card');
                    var responseBox = container.querySelector('.cabms-form-response');
                    var submitBtn = form.querySelector('.cabms-submit-btn');
                    var spinner = submitBtn.querySelector('.cabms-spinner');

                    submitBtn.disabled = true;
                    if (spinner) spinner.style.display = 'inline';
                    responseBox.style.display = 'none';

                    var formData = new FormData(form);
                    var serviceRadio = form.querySelector('input[type="radio"][name^="cabms_service_"]:checked');
                    if (serviceRadio) formData.set('service_requested', serviceRadio.value);

                    fetch(form.action, {
                        method: 'POST',
                        body: formData
                    })
                    .then(function(res) { return res.json(); })
                    .then(function(data) {
                        submitBtn.disabled = false;
                        if (spinner) spinner.style.display = 'none';
                        responseBox.style.display = 'block';

                        if (data.success) {
                            responseBox.className = 'cabms-form-response cabms-success';
                            responseBox.innerHTML = '<strong>Thank you!</strong> Your request has been received. Our team will contact you shortly.';
                            form.reset();
                        } else {
                            responseBox.className = 'cabms-form-response cabms-error';
                            responseBox.innerHTML = '<strong>Submission Error:</strong> ' + (data.data || 'Please try again or call our office directly.');
                        }
                    })
                    .catch(function(err) {
                        submitBtn.disabled = false;
                        if (spinner) spinner.style.display = 'none';
                        responseBox.style.display = 'block';
                        responseBox.className = 'cabms-form-response cabms-error';
                        responseBox.innerHTML = 'Network error. Please call our office directly.';
                    });
                });
            });
        })();
        </script>
        <?php
        return ob_get_clean();
    }

    /**
     * Specialized Shortcode [cabms_cctv_quote_form]
     * Renders the 2-column On-Site CCTV Quote Request matching the official design
     */
    public static function render_cctv_quote_form($atts = array()) {
        wp_enqueue_style('cabms-forms-css');

        $defaults = array(
            'title'        => 'Request an On–Site CCTV Quote',
            'kicker'       => 'FAST ONLINE REQUEST',
            'subtitle'     => 'Fill out the details below and we will get back to you promptly with tailored advice and transparent pricing.',
            'image'        => '',
            'licence'      => 'QLD Lic #4911274',
            'brand'        => 'cctv',
        );
        $atts = shortcode_atts($defaults, $atts, 'cabms_cctv_quote_form');
        // This form is specifically for the CCTV workspace; do not let a
        // shortcode attribute or a visitor-submitted field change its route.
        $atts['brand'] = 'cctv';

        $nonce = wp_create_nonce('cabms_lead_form_action_cctv');
        $instance_id = wp_unique_id('cabms-cctv-');
        $ajax_url = admin_url('admin-ajax.php');

        ob_start();
        ?>
        <div class="cabms-quote-hero-wrapper" data-brand="<?php echo esc_attr($atts['brand']); ?>">
            <div class="cabms-quote-container">
                <!-- Left Column: Form Card -->
                <div class="cabms-quote-form-card">
                    <div class="cabms-badge-kicker"><?php echo esc_html($atts['kicker']); ?></div>
                    <h2 class="cabms-quote-headline"><?php echo esc_html($atts['title']); ?></h2>
                    <p class="cabms-quote-lead"><?php echo esc_html($atts['subtitle']); ?></p>

                    <div class="cabms-form-response" style="display:none;" role="alert"></div>

                    <form class="cabms-lead-form cabms-cctv-form" method="post" action="<?php echo esc_url($ajax_url); ?>">
                        <input type="hidden" name="action" value="cabms_submit_lead" />
                        <input type="hidden" name="cabms_lead_nonce" value="<?php echo esc_attr($nonce); ?>" />
                        <input type="hidden" name="brand" value="<?php echo esc_attr($atts['brand']); ?>" />

                        <!-- Honeypot -->
                        <div style="position: absolute; left: -5000px;" aria-hidden="true">
                            <input type="text" name="cabms_hp_field" tabindex="-1" autocomplete="off" />
                        </div>

                        <div class="cabms-form-row">
                            <div class="cabms-form-group">
                                <label for="cctv_name_<?php echo esc_attr($instance_id); ?>">Your Name <span class="required">*</span></label>
                                <input type="text" id="cctv_name_<?php echo esc_attr($instance_id); ?>" name="customer_name" required placeholder="e.g. David Smith" autocomplete="name" />
                            </div>
                            <div class="cabms-form-group">
                                <label for="cctv_phone_<?php echo esc_attr($instance_id); ?>">Phone Number <span class="required">*</span></label>
                                <input type="tel" id="cctv_phone_<?php echo esc_attr($instance_id); ?>" name="phone" required placeholder="e.g. 0400 000 000" autocomplete="tel" />
                            </div>
                        </div>

                        <div class="cabms-form-row">
                            <div class="cabms-form-group">
                                <label for="cctv_email_<?php echo esc_attr($instance_id); ?>">Email Address <span class="required">*</span></label>
                                <input type="email" id="cctv_email_<?php echo esc_attr($instance_id); ?>" name="email" required placeholder="e.g. david@example.com.au" autocomplete="email" />
                            </div>
                            <div class="cabms-form-group">
                                <label for="cctv_suburb_<?php echo esc_attr($instance_id); ?>">Property Suburb <span class="required">*</span></label>
                                <input type="text" id="cctv_suburb_<?php echo esc_attr($instance_id); ?>" name="address" required placeholder="e.g. Southport, Robina, Broadbeach" autocomplete="address-level2" />
                            </div>
                        </div>

                        <div class="cabms-form-group">
                            <label>Property Type <span class="required">*</span></label>
                            <p class="description">Select a property type</p>
                            <div class="cabms-pill-selector">
                                <label class="cabms-pill-item">
                                    <input type="radio" name="cabms_service_<?php echo esc_attr($instance_id); ?>" value="Residential Home" required />
                                    <span class="cabms-pill-btn">Residential Home</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="cabms_service_<?php echo esc_attr($instance_id); ?>" value="Commercial / Office" />
                                    <span class="cabms-pill-btn">Commercial / Office</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="cabms_service_<?php echo esc_attr($instance_id); ?>" value="Retail / Restaurant" />
                                    <span class="cabms-pill-btn">Retail / Restaurant</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="cabms_service_<?php echo esc_attr($instance_id); ?>" value="Warehouse / Industrial" />
                                    <span class="cabms-pill-btn">Warehouse / Industrial</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="cabms_service_<?php echo esc_attr($instance_id); ?>" value="Body Corporate" />
                                    <span class="cabms-pill-btn">Body Corporate</span>
                                </label>
                            </div>
                        </div>

                        <div class="cabms-form-group">
                        <label for="cctv_notes_<?php echo esc_attr($instance_id); ?>">Project Details / Security Priorities</label>
                        <textarea id="cctv_notes_<?php echo esc_attr($instance_id); ?>" name="notes" rows="4" placeholder="Tell us about the property layout, driveway, front door, cash register, loading zone or issues with an existing system..."></textarea>
                        </div>

                        <button type="submit" class="cabms-submit-btn cabms-cctv-submit-btn">
                            <span class="cabms-btn-check">✓</span>
                            <span>Submit Quote Request</span>
                            <span class="cabms-spinner" style="display:none;">⏳ Processing...</span>
                        </button>
                    </form>
                </div>

                <!-- Right Column: Visual Sidebar -->
                <div class="cabms-quote-sidebar">
                    <div class="cabms-image-card">
                        <img src="<?php echo esc_url($atts['image']); ?>" alt="On-Site Consultation • Tailored CCTV Layout" loading="lazy" />
                        <div class="cabms-image-overlay-badge">
                            <div class="cabms-badge-title">On–Site Consultation • Tailored CCTV Layout</div>
                            <div class="cabms-badge-licence"><?php echo esc_html($atts['licence']); ?></div>
                        </div>
                    </div>

                    <div class="cabms-hours-card">
                        <div class="cabms-hours-header">
                            <span class="cabms-hours-clock-icon" aria-hidden="true">🕒</span>
                            <h4>Operating &amp; Consultation Hours</h4>
                        </div>
                        <ul class="cabms-hours-table">
                            <li>
                                <span class="cabms-day">Monday – Friday</span>
                                <span class="cabms-time">7:00 AM – 6:00 PM</span>
                            </li>
                            <li>
                                <span class="cabms-day">Saturday</span>
                                <span class="cabms-time">8:00 AM – 2:00 PM</span>
                            </li>
                            <li>
                                <span class="cabms-day">Sunday &amp; Public Holidays</span>
                                <span class="cabms-time cabms-appt">By Appointment</span>
                            </li>
                            <li class="cabms-emergency-row">
                                <span class="cabms-day">Urgent CCTV Repairs</span>
                                <span class="cabms-time cabms-emergency">Direct Emergency Callout</span>
                            </li>
                        </ul>
                    </div>
                </div>
            </div>
        </div>

        <script>
        (function() {
            document.querySelectorAll('.cabms-lead-form').forEach(function(form) {
                if (form.dataset.cabmsBound) return;
                form.dataset.cabmsBound = '1';
                form.addEventListener('submit', function(e) {
                    e.preventDefault();
                    var container = form.closest('.cabms-form-container') || form.closest('.cabms-quote-form-card');
                    var responseBox = container ? container.querySelector('.cabms-form-response') : null;
                    var submitBtn = form.querySelector('.cabms-submit-btn');
                    var spinner = submitBtn ? submitBtn.querySelector('.cabms-spinner') : null;

                    if (submitBtn) submitBtn.disabled = true;
                    if (spinner) spinner.style.display = 'inline';
                    if (responseBox) responseBox.style.display = 'none';

                    var formData = new FormData(form);
                    var serviceRadio = form.querySelector('input[type="radio"][name^="cabms_service_"]:checked');
                    if (serviceRadio) formData.set('service_requested', serviceRadio.value);

                    fetch(form.action, {
                        method: 'POST',
                        body: formData
                    })
                    .then(function(res) { return res.json(); })
                    .then(function(data) {
                        if (submitBtn) submitBtn.disabled = false;
                        if (spinner) spinner.style.display = 'none';
                        if (responseBox) {
                            responseBox.style.display = 'block';
                            if (data.success) {
                                responseBox.className = 'cabms-form-response cabms-success';
                                responseBox.innerHTML = '<strong>Thank you!</strong> Your quote request has been received. Our team will contact you promptly.';
                                form.reset();
                            } else {
                                responseBox.className = 'cabms-form-response cabms-error';
                                responseBox.innerHTML = '<strong>Submission Error:</strong> ' + (data.data || 'Please try again or call 07 2150 0334 directly.');
                            }
                        }
                    })
                    .catch(function(err) {
                        if (submitBtn) submitBtn.disabled = false;
                        if (spinner) spinner.style.display = 'none';
                        if (responseBox) {
                            responseBox.style.display = 'block';
                            responseBox.className = 'cabms-form-response cabms-error';
                            responseBox.innerHTML = 'Network error. Please call 07 2150 0334 directly.';
                        }
                    });
                });
            });
        })();
        </script>
        <?php
        return ob_get_clean();
    }

    /**
     * AJAX handler for [cabms_contact_form]
     */
    public static function ajax_handle_shortcode_submit() {
        $options = get_option('cabms_lead_relay_settings', array());
        $configured_workspace = CABMS_Lead_Dispatcher::get_configured_workspace_id($options);
        $requested_workspace = isset($_POST['brand']) && is_string($_POST['brand'])
            ? sanitize_text_field(wp_unslash($_POST['brand']))
            : '';
        $nonce = isset($_POST['cabms_lead_nonce']) && is_string($_POST['cabms_lead_nonce'])
            ? sanitize_text_field(wp_unslash($_POST['cabms_lead_nonce']))
            : '';

        // The hidden brand must match this site's server-side workspace and its nonce.
        if ($requested_workspace !== $configured_workspace
            || !self::verify_shortcode_workspace_nonce($requested_workspace, $nonce)) {
            wp_send_json_error('Security validation failed. Please refresh the page and try again.', 403);
        }

        // Honeypot check
        if (!empty($_POST['cabms_hp_field'])) {
            wp_send_json_error('Spam detected.', 400);
        }

        $customer_name = sanitize_text_field(wp_unslash($_POST['customer_name'] ?? ''));
        $email_raw     = $_POST['email'] ?? '';
        $phone_raw     = $_POST['phone'] ?? '';
        $email         = is_string($email_raw) ? strtolower(trim(wp_unslash($email_raw))) : '';
        $phone         = is_string($phone_raw) ? trim(sanitize_text_field(wp_unslash($phone_raw))) : '';

        $lead = array(
            'workspace_id'      => $requested_workspace,
            'customer_name'     => $customer_name,
            'email'             => $email,
            'phone'             => $phone,
            'site_address'      => sanitize_text_field(wp_unslash($_POST['address'] ?? '')),
            'service_requested' => sanitize_text_field(wp_unslash($_POST['service_requested'] ?? '')),
            'notes'             => sanitize_textarea_field(wp_unslash($_POST['notes'] ?? '')),
        );

        $validation = CABMS_Form_Mapping::classify_for_dispatch($lead);
        if (($validation['status'] ?? '') === 'invalid') {
            wp_send_json_error($validation['message'] ?? 'Provide valid contact information and required enquiry fields.', 422);
        }
        $manual_review_reason = ($validation['status'] ?? '') === 'review_required'
            ? (string) ($validation['reason'] ?? 'Manual review required: visitor contact details need verification.')
            : '';

        $result = CABMS_Lead_Dispatcher::process_lead(
            $lead,
            'shortcode',
            'CABMS Standard Contact Shortcode',
            wp_get_referer(),
            $manual_review_reason
        );

        if (!empty($result['success']) || !empty($result['submission_id'])) {
            wp_send_json_success(array('message' => 'received'));
        } else {
            wp_send_json_error('We could not complete your submission. Please try again or call our office.', 500);
        }
    }

    /**
     * 5. Shortcode [cabms_google_form url="..."]
     */
    public static function render_google_form_shortcode($atts) {
        $defaults = array(
            'url'    => '',
            'height' => '800',
            'width'  => '100%',
            'title'  => 'Google Form Lead Submission',
        );
        $atts = shortcode_atts($defaults, $atts, 'cabms_google_form');

        if (empty($atts['url'])) {
            return '<div class="cabms-notice">Please provide a valid Google Form URL in the shortcode: <code>[cabms_google_form url="..."]</code></div>';
        }

        $clean_url = esc_url($atts['url']);
        // If embedded form URL does not have embedded=true, append it
        if (strpos($clean_url, 'embedded=true') === false) {
            $clean_url .= (strpos($clean_url, '?') !== false ? '&' : '?') . 'embedded=true';
        }

        ob_start();
        ?>
        <div class="cabms-google-form-wrapper" style="width:100%; max-width:100%; overflow:hidden;">
            <iframe
                src="<?php echo $clean_url; ?>"
                width="<?php echo esc_attr($atts['width']); ?>"
                height="<?php echo esc_attr($atts['height']); ?>"
                frameborder="0"
                marginheight="0"
                marginwidth="0"
                title="<?php echo esc_attr($atts['title']); ?>"
                style="border: none; max-width: 100%; display: block;"
                loading="lazy">
                Loading…
            </iframe>
        </div>
        <?php
        return ob_get_clean();
    }
}
