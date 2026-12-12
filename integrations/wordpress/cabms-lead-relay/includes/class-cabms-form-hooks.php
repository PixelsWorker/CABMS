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
    }

    /**
     * 1. Elementor Pro Form Submission Hook
     */
    public static function handle_elementor_pro($record, $handler) {
        try {
            $raw_fields = $record->get('fields');
            $form_name  = $record->get_form_settings('form_name') ?: 'Elementor Form';

            $extracted = array();
            foreach ($raw_fields as $field_id => $field_info) {
                $id    = strtolower($field_id);
                $title = isset($field_info['title']) ? strtolower($field_info['title']) : '';
                $val   = isset($field_info['value']) ? $field_info['value'] : '';

                if (is_array($val)) {
                    $val = implode(', ', $val);
                }

                if (preg_match('/name/i', $id) || preg_match('/name/i', $title)) {
                    $extracted['customer_name'] = $val;
                } elseif (preg_match('/email/i', $id) || preg_match('/email/i', $title)) {
                    $extracted['email'] = $val;
                } elseif (preg_match('/phone|tel|mobile/i', $id) || preg_match('/phone|tel|mobile/i', $title)) {
                    $extracted['phone'] = $val;
                } elseif (preg_match('/address|suburb|street|location/i', $id) || preg_match('/address|suburb|street|location/i', $title)) {
                    $extracted['address'] = isset($extracted['address']) ? $extracted['address'] . ', ' . $val : $val;
                } elseif (preg_match('/service|type|system|request/i', $id) || preg_match('/service|type|system|request/i', $title)) {
                    $extracted['service_requested'] = $val;
                } elseif (preg_match('/message|note|comment|detail/i', $id) || preg_match('/message|note|comment|detail/i', $title)) {
                    $extracted['notes'] = isset($extracted['notes']) ? $extracted['notes'] . "\n" . $val : $val;
                } else {
                    $extracted['notes'] = (isset($extracted['notes']) ? $extracted['notes'] . "\n" : '') . ($field_info['title'] ?? $field_id) . ': ' . $val;
                }
            }

            CABMS_Lead_Dispatcher::process_lead(
                $extracted,
                'elementor_pro',
                $form_name,
                wp_get_referer()
            );
        } catch (Exception $e) {
            error_log('[CABMS Lead Relay] Error in handle_elementor_pro: ' . $e->getMessage());
        }
    }

    /**
     * 2. Contact Form 7 Submission Hook
     */
    public static function handle_cf7($contact_form) {
        try {
            if (!class_exists('WPCF7_Submission')) {
                return;
            }

            $submission = WPCF7_Submission::get_instance();
            if (!$submission) {
                return;
            }

            // Filter out spam submissions detected by CF7 / Akismet / reCAPTCHA
            if (method_exists($submission, 'is') && $submission->is('spam')) {
                return;
            }

            $posted_data = $submission->get_posted_data();
            $form_title  = method_exists($contact_form, 'title') ? $contact_form->title() : 'Contact Form 7';

            $extracted = array();
            foreach ($posted_data as $key => $val) {
                if (strpos($key, '_wpcf7') === 0) continue;
                $k = strtolower($key);
                $str_val = is_array($val) ? implode(', ', $val) : (string)$val;

                if (preg_match('/name/i', $k)) {
                    $extracted['customer_name'] = $str_val;
                } elseif (preg_match('/email/i', $k)) {
                    $extracted['email'] = $str_val;
                } elseif (preg_match('/phone|tel|mobile/i', $k)) {
                    $extracted['phone'] = $str_val;
                } elseif (preg_match('/address|suburb|street|location/i', $k)) {
                    $extracted['address'] = isset($extracted['address']) ? $extracted['address'] . ', ' . $str_val : $str_val;
                } elseif (preg_match('/service|type|subject/i', $k)) {
                    $extracted['service_requested'] = $str_val;
                } elseif (preg_match('/message|note|body/i', $k)) {
                    $extracted['notes'] = isset($extracted['notes']) ? $extracted['notes'] . "\n" . $str_val : $str_val;
                }
            }

            CABMS_Lead_Dispatcher::process_lead(
                $extracted,
                'contact_form_7',
                $form_title,
                wp_get_referer()
            );
        } catch (Exception $e) {
            error_log('[CABMS Lead Relay] Error in handle_cf7: ' . $e->getMessage());
        }
    }

    /**
     * 3. CCTV Custom Quote Form / Standard POST Interceptor
     */
    public static function handle_custom_post_forms() {
        if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || is_admin()) {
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

            $extracted = array(
                'customer_name'     => sanitize_text_field(wp_unslash($name)),
                'email'             => sanitize_email(wp_unslash($email)),
                'phone'             => sanitize_text_field(wp_unslash($phone)),
                'address'           => sanitize_text_field(wp_unslash($suburb)),
                'service_requested' => sanitize_text_field(wp_unslash($_POST['property_type'] ?? $_POST['service'] ?? 'Residential Home')),
                'notes'             => sanitize_textarea_field(wp_unslash($_POST['project_details'] ?? $_POST['security_priorities'] ?? $_POST['message'] ?? $_POST['notes'] ?? '')),
                'workspace_id'      => 'cctv',
            );

            CABMS_Lead_Dispatcher::process_lead(
                $extracted,
                'custom_cctv_form',
                'Gold Coast CCTV Quote Form',
                wp_get_referer()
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
        $workspace_id = !empty($options['workspace_id']) ? $options['workspace_id'] : 'solarcell';

        $defaults = array(
            'title'        => 'Request a Free Quote & Inspection',
            'button_text'  => 'Submit Request',
            'brand'        => $workspace_id,
        );
        $atts = shortcode_atts($defaults, $atts, 'cabms_contact_form');

        $nonce = wp_create_nonce('cabms_lead_form_action');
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
                    <label for="cabms_name">Full Name <span class="required">*</span></label>
                    <input type="text" id="cabms_name" name="customer_name" required placeholder="e.g. John Smith" autocomplete="name" />
                </div>

                <div class="cabms-form-row">
                    <div class="cabms-form-group">
                        <label for="cabms_phone">Phone Number <span class="required">*</span></label>
                        <input type="tel" id="cabms_phone" name="phone" required placeholder="e.g. 0448 765 274" autocomplete="tel" />
                    </div>

                    <div class="cabms-form-group">
                        <label for="cabms_email">Email Address <span class="required">*</span></label>
                        <input type="email" id="cabms_email" name="email" required placeholder="e.g. john@example.com" autocomplete="email" />
                    </div>
                </div>

                <div class="cabms-form-row">
                    <div class="cabms-form-group">
                        <label for="cabms_address">Property Address / Suburb</label>
                        <input type="text" id="cabms_address" name="address" placeholder="e.g. Surfers Paradise, QLD 4217" autocomplete="street-address" />
                    </div>

                    <div class="cabms-form-group">
                        <label for="cabms_service">Service Required</label>
                        <select id="cabms_service" name="service_requested">
                            <option value="Solar Inverter Repair">Solar Inverter Repair</option>
                            <option value="Solar Panel Health Check">Solar Panel Health Check</option>
                            <option value="CCTV Camera Installation">CCTV Camera Installation</option>
                            <option value="Smart Home Automation">Smart Home Automation</option>
                            <option value="General Service / Other">General Service / Other</option>
                        </select>
                    </div>
                </div>

                <div class="cabms-form-group">
                    <label for="cabms_notes">Details or Symptoms</label>
                    <textarea id="cabms_notes" name="notes" rows="4" placeholder="Please describe the issue, inverter brand/model, or security requirements..."></textarea>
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
            'image'        => 'https://aqua-swallow-710312.hostingersite.com/wp-content/uploads/2026/10/Installing-a-Security-Camera-Under-the-Eaves-1.png',
            'licence'      => 'QLD Lic #4911274',
            'brand'        => 'cctv',
        );
        $atts = shortcode_atts($defaults, $atts, 'cabms_cctv_quote_form');

        $nonce = wp_create_nonce('cabms_lead_form_action');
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
                                <label for="cctv_name_<?php echo esc_attr($nonce); ?>">Your Name <span class="required">*</span></label>
                                <input type="text" id="cctv_name_<?php echo esc_attr($nonce); ?>" name="customer_name" required placeholder="e.g. David Smith" autocomplete="name" />
                            </div>
                            <div class="cabms-form-group">
                                <label for="cctv_phone_<?php echo esc_attr($nonce); ?>">Phone Number <span class="required">*</span></label>
                                <input type="tel" id="cctv_phone_<?php echo esc_attr($nonce); ?>" name="phone" required placeholder="e.g. 0400 000 000" autocomplete="tel" />
                            </div>
                        </div>

                        <div class="cabms-form-row">
                            <div class="cabms-form-group">
                                <label for="cctv_email_<?php echo esc_attr($nonce); ?>">Email Address <span class="required">*</span></label>
                                <input type="email" id="cctv_email_<?php echo esc_attr($nonce); ?>" name="email" required placeholder="e.g. david@example.com.au" autocomplete="email" />
                            </div>
                            <div class="cabms-form-group">
                                <label for="cctv_suburb_<?php echo esc_attr($nonce); ?>">Property Suburb <span class="required">*</span></label>
                                <input type="text" id="cctv_suburb_<?php echo esc_attr($nonce); ?>" name="address" required placeholder="e.g. Southport, Robina, Broadbeach" autocomplete="address-level2" />
                            </div>
                        </div>

                        <div class="cabms-form-group">
                            <label>Property Type</label>
                            <div class="cabms-pill-selector">
                                <label class="cabms-pill-item">
                                    <input type="radio" name="service_requested" value="Residential Home" checked />
                                    <span class="cabms-pill-btn">Residential Home</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="service_requested" value="Commercial / Office" />
                                    <span class="cabms-pill-btn">Commercial / Office</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="service_requested" value="Retail / Restaurant" />
                                    <span class="cabms-pill-btn">Retail / Restaurant</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="service_requested" value="Warehouse / Industrial" />
                                    <span class="cabms-pill-btn">Warehouse / Industrial</span>
                                </label>
                                <label class="cabms-pill-item">
                                    <input type="radio" name="service_requested" value="Body Corporate" />
                                    <span class="cabms-pill-btn">Body Corporate</span>
                                </label>
                            </div>
                        </div>

                        <div class="cabms-form-group">
                            <label for="cctv_notes_<?php echo esc_attr($nonce); ?>">Project Details / Security Priorities</label>
                            <textarea id="cctv_notes_<?php echo esc_attr($nonce); ?>" name="notes" rows="4" placeholder="Tell us about the property layout, driveway, front door, cash register, loading zone or issues with an existing system..."></textarea>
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
        // Nonce check
        if (!isset($_POST['cabms_lead_nonce']) || !wp_verify_nonce($_POST['cabms_lead_nonce'], 'cabms_lead_form_action')) {
            wp_send_json_error('Security validation failed. Please refresh the page and try again.', 403);
        }

        // Honeypot check
        if (!empty($_POST['cabms_hp_field'])) {
            wp_send_json_error('Spam detected.', 400);
        }

        $customer_name = sanitize_text_field(wp_unslash($_POST['customer_name'] ?? ''));
        $email         = sanitize_email(wp_unslash($_POST['email'] ?? ''));
        $phone         = sanitize_text_field(wp_unslash($_POST['phone'] ?? ''));

        if (empty($customer_name) || (empty($email) && empty($phone))) {
            wp_send_json_error('Please provide your name and at least an email or phone number.', 400);
        }

        $lead = array(
            'workspace_id'      => sanitize_text_field(wp_unslash($_POST['brand'] ?? 'solarcell')),
            'customer_name'     => $customer_name,
            'email'             => $email,
            'phone'             => $phone,
            'address'           => sanitize_text_field(wp_unslash($_POST['address'] ?? '')),
            'service_requested' => sanitize_text_field(wp_unslash($_POST['service_requested'] ?? 'Quote Request')),
            'notes'             => sanitize_textarea_field(wp_unslash($_POST['notes'] ?? '')),
        );

        $result = CABMS_Lead_Dispatcher::process_lead(
            $lead,
            'shortcode',
            'CABMS Standard Contact Shortcode',
            wp_get_referer()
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
