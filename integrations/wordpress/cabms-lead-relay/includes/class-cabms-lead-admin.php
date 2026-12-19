<?php
/**
 * CABMS Lead Relay Admin Interface
 *
 * Provides the settings page, submission audit log table,
 * test connection tool, and manual retry controls in WordPress Admin.
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Lead_Admin {

    public static function init() {
        add_action('admin_menu', array(__CLASS__, 'register_admin_menu'));
        add_action('admin_init', array(__CLASS__, 'register_settings'));
        add_action('admin_post_cabms_retry_lead', array(__CLASS__, 'handle_manual_retry'));
        add_action('admin_post_cabms_assign_workspace_retry', array(__CLASS__, 'handle_assign_workspace_retry'));
        add_action('admin_post_cabms_correct_review_submission', array(__CLASS__, 'handle_review_correction'));
        add_action('admin_post_cabms_recover_review_correction', array(__CLASS__, 'handle_review_correction_recovery'));
        add_action('admin_post_cabms_test_connection', array(__CLASS__, 'handle_test_connection'));
    }

    public static function register_admin_menu() {
        add_menu_page(
            'CABMS Connect',
            'CABMS Connect',
            'manage_options',
            'cabms-lead-relay',
            array(__CLASS__, 'render_admin_page'),
            'dashicons-rest-api',
            56
        );
    }

    public static function register_settings() {
        register_setting('cabms_lead_relay_group', 'cabms_lead_relay_settings', array(__CLASS__, 'sanitize_settings'));
    }

    /**
     * Sanitize and validate settings before save
     */
    public static function sanitize_settings($input) {
        $input = is_array($input) ? $input : array();
        $existing = get_option('cabms_lead_relay_settings', array());
        $existing = is_array($existing) ? $existing : array();
        $sanitized = array();

        // Active workspace for this site
        $allowed_workspaces = array('solarcell', 'cctv', 'smart_home');
        $workspace_input = isset($input['workspace_id']) && is_string($input['workspace_id']) ? sanitize_text_field($input['workspace_id']) : '';
        if ($workspace_input === '' || in_array($workspace_input, $allowed_workspaces, true)) {
            $sanitized['workspace_id'] = $workspace_input;
        } else {
            $sanitized['workspace_id'] = CABMS_Lead_Dispatcher::get_configured_workspace_id($existing);
            add_settings_error('cabms_lead_relay_settings', 'invalid_workspace', 'Invalid workspace selection. The previous workspace was retained; choose Solarcell, Smart Home, or CCTV.', 'error');
        }

        // Base API URL (single endpoint for all workspaces)
        $api_url = isset($input['base_api_url']) && is_string($input['base_api_url'])
            ? esc_url_raw($input['base_api_url'])
            : '';
        if ($api_url === '' || CABMS_Lead_Dispatcher::is_allowed_api_url($api_url)) {
            $sanitized['base_api_url'] = $api_url;
        } else {
            $sanitized['base_api_url'] = isset($existing['base_api_url']) && is_string($existing['base_api_url']) && CABMS_Lead_Dispatcher::is_allowed_api_url($existing['base_api_url']) ? $existing['base_api_url'] : '';
            add_settings_error('cabms_lead_relay_settings', 'invalid_api_url', 'The HTTPS endpoint is not approved. The previous approved endpoint was retained; verify the exact host and enquiry path.', 'error');
        }

        // Per-workspace X-Enquiry-Intake-Token (server-side only)
        $token_input = isset($input['intake_token']) && is_string($input['intake_token']) ? trim($input['intake_token']) : '';
        $old_workspace = CABMS_Lead_Dispatcher::get_configured_workspace_id($existing);
        $old_token = CABMS_Lead_Dispatcher::get_workspace_intake_token($existing, $sanitized['workspace_id']);
        if ($token_input !== '') {
            $sanitized['intake_token'] = sanitize_text_field($token_input);
            $sanitized['intake_token_workspace_id'] = $sanitized['workspace_id'];
        } elseif (!empty($input['clear_intake_token'])) {
            $sanitized['intake_token'] = '';
            $sanitized['intake_token_workspace_id'] = '';
        } elseif ($old_workspace === $sanitized['workspace_id'] && $old_token !== '') {
            $sanitized['intake_token'] = $old_token;
            $sanitized['intake_token_workspace_id'] = $sanitized['workspace_id'];
        } else {
            $sanitized['intake_token'] = '';
            $sanitized['intake_token_workspace_id'] = '';
        }

        // Legacy HMAC secret kept for Google Forms inbound webhook (independent auth)
        $sanitized['webhook_secret'] = !empty($input['clear_webhook_secret'])
            ? ''
            : (isset($input['webhook_secret']) && is_string($input['webhook_secret']) && $input['webhook_secret'] !== ''
                ? sanitize_text_field($input['webhook_secret'])
                : (isset($existing['webhook_secret']) ? $existing['webhook_secret'] : ''));
        $sanitized['cctv_form_id'] = isset($input['cctv_form_id']) && is_string($input['cctv_form_id'])
            ? substr(sanitize_text_field($input['cctv_form_id']), 0, 100)
            : (isset($existing['cctv_form_id']) ? $existing['cctv_form_id'] : '');

        // Exact provider form IDs and source field keys. Invalid JSON preserves
        // the previous configuration and surfaces an actionable admin error.
        $mapping_json = isset($input['form_mappings_json']) && is_string($input['form_mappings_json'])
            ? trim(wp_unslash($input['form_mappings_json']))
            : null;
        if ($mapping_json === null) {
            $sanitized['form_mappings'] = isset($existing['form_mappings']) && is_array($existing['form_mappings'])
                ? $existing['form_mappings']
                : array();
        } elseif ($mapping_json === '') {
            $sanitized['form_mappings'] = array();
        } else {
            $decoded_mappings = json_decode($mapping_json, true);
            $validated_mappings = self::validate_form_mappings($decoded_mappings);
            if ($validated_mappings === false) {
                add_settings_error(
                    'cabms_lead_relay_settings',
                    'invalid_form_mappings',
                    'Form mapping JSON is invalid. Existing mappings were preserved. Check exact provider form IDs and map customer_name, email, phone, and service_requested to exact field keys.',
                    'error'
                );
                $sanitized['form_mappings'] = isset($existing['form_mappings']) && is_array($existing['form_mappings'])
                    ? $existing['form_mappings']
                    : array();
            } else {
                $sanitized['form_mappings'] = $validated_mappings;
            }
        }

        // Feature flags
        $sanitized['enable_relay']        = isset($input['enable_relay']) ? (bool) $input['enable_relay'] : true;
        $sanitized['enable_email_backup'] = isset($input['enable_email_backup']) ? (bool) $input['enable_email_backup'] : false;
        $sanitized['allow_disposable_test_enquiries'] = !empty($input['allow_disposable_test_enquiries']);

        // Staff notification emails (comma-separated)
        $email_input = isset($input['notification_emails']) && is_string($input['notification_emails']) ? sanitize_text_field($input['notification_emails']) : '';
        $email_addresses = array_values(array_filter(array_map('trim', explode(',', $email_input)), 'strlen'));
        $valid_addresses = array_values(array_unique(array_filter($email_addresses, 'is_email')));
        $sanitized['notification_emails'] = count($email_addresses) === count($valid_addresses) ? implode(', ', $valid_addresses) : '';
        if (!empty($email_addresses) && count($valid_addresses) !== count($email_addresses)) {
            add_settings_error('cabms_lead_relay_settings', 'invalid_notification_emails', 'One or more notification addresses are invalid. Backup email is disabled until corrected.', 'error');
        }

        return $sanitized;
    }

    public static function validate_form_mappings($mappings) {
        if (!is_array($mappings)) {
            return false;
        }
        $providers = array('elementor', 'contact_form_7');
        $allowed_fields = array('customer_name', 'email', 'phone', 'service_requested', 'site_address', 'suburb', 'postcode', 'notes');
        $required_fields = array('customer_name', 'email', 'phone');
        foreach ($mappings as $provider => $provider_forms) {
            if (!in_array($provider, $providers, true) || !is_array($provider_forms)) {
                return false;
            }
            foreach ($provider_forms as $form_id => $definition) {
                $form_id_string = is_int($form_id) ? (string) $form_id : $form_id;
                if (!is_string($form_id_string) || $form_id_string === '' || strlen($form_id_string) > 100
                    || ($provider === 'contact_form_7' && !preg_match('/^[0-9]+$/', $form_id_string))
                    || ($provider === 'elementor' && !preg_match('/^[A-Za-z0-9_-]{1,100}$/', $form_id_string))
                    || !is_array($definition) || array_diff(array_keys($definition), array('fields', 'values'))
                    || !isset($definition['fields']) || !is_array($definition['fields'])) {
                    return false;
                }
                $fields = $definition['fields'];
                $values = isset($definition['values']) && is_array($definition['values']) ? $definition['values'] : array();
                if (isset($definition['values']) && !is_array($definition['values'])) return false;
                foreach ($fields as $canonical => $source_key) {
                    if (!in_array($canonical, $allowed_fields, true)
                        || !is_string($source_key)
                        || !preg_match('/^[A-Za-z0-9_.:-]{1,100}$/', $source_key)) {
                        return false;
                    }
                }
                foreach ($values as $canonical => $value) {
                    if ($canonical !== 'service_requested' || isset($fields[$canonical]) || !is_string($value)
                        || trim($value) === '' || CABMS_Form_Mapping::worker_string_length($value) > 500) return false;
                }
                foreach ($required_fields as $required) {
                    if (!isset($fields[$required])) return false;
                }
                if (!isset($fields['service_requested']) && !isset($values['service_requested'])) {
                    return false;
                }
                if (count(array_unique(array_values($fields))) !== count($fields)) {
                    return false;
                }
            }
        }
        return $mappings;
    }

    /**
     * Render settings and audit log page
     */
    public static function render_admin_page() {
        if (!current_user_can('manage_options')) {
            return;
        }

        $active_tab = isset($_GET['tab']) ? sanitize_text_field($_GET['tab']) : 'settings';
        $options = get_option('cabms_lead_relay_settings', array());
        $form_mappings_json = isset($options['form_mappings']) && is_array($options['form_mappings'])
            ? wp_json_encode($options['form_mappings'], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES)
            : '{}';

        $workspace_id       = CABMS_Lead_Dispatcher::get_configured_workspace_id($options);
        $base_api_url       = CABMS_Lead_Dispatcher::get_configured_api_url($options);
        $active_token       = CABMS_Lead_Dispatcher::get_workspace_intake_token($options, $workspace_id);
        $allow_disposable_tests = !empty($options['allow_disposable_test_enquiries']);
        $webhook_secret_configured = !empty($options['webhook_secret']);
        $enable_relay       = isset($options['enable_relay']) ? (bool) $options['enable_relay'] : true;
        $enable_email       = isset($options['enable_email_backup']) ? (bool) $options['enable_email_backup'] : false;
        $admin_emails       = isset($options['notification_emails']) && is_string($options['notification_emails']) ? $options['notification_emails'] : '';

        ?>
        <div class="wrap">
            <h1><span class="dashicons dashicons-rest-api" style="font-size:30px; width:30px; height:30px; margin-right:8px;"></span> CABMS Connect</h1>
            <?php settings_errors('cabms_lead_relay_settings'); ?>
            <?php if ($enable_relay && $workspace_id === ''): ?>
                <div class="notice notice-error"><p>Enquiries are stored locally. Select this site's approved workspace before enabling CABMS delivery.</p></div>
            <?php elseif ($enable_relay && $active_token === ''): ?>
                <div class="notice notice-error"><p>Enquiries are stored locally. Configure a token bound to this site's selected workspace.</p></div>
            <?php elseif ($enable_relay && $base_api_url === ''): ?>
                <div class="notice notice-error"><p>Enquiries are stored locally. Configure the exact Worker endpoint and add its verified hostname to the trusted code-level allow-list.</p></div>
            <?php endif; ?>
            <p class="description">
                Single-site connector for Solarcell, Gold Coast Smart Home Solutions, or Gold Coast CCTV Security.
                Elementor and Contact Form 7 relays require exact per-form allow-lists and field maps. The saved site workspace controls routing; the connector does not select a workspace from form data.
            </p>

            <?php if (isset($_GET['retry_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>Lead retry succeeded! Record updated to <strong>synced</strong>.</p></div>
            <?php elseif (isset($_GET['retry_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Lead retry failed: <?php echo esc_html(urldecode($_GET['retry_error'])); ?></p></div>
            <?php elseif (isset($_GET['test_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>Test connection to CABMS successful! Server responded with HTTP <?php echo esc_html($_GET['test_status'] ?? '200'); ?>.</p></div>
            <?php elseif (isset($_GET['test_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Test connection failed: <?php echo esc_html(urldecode($_GET['test_error'])); ?></p></div>
            <?php elseif (isset($_GET['review_correction_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>Correction saved to the audit history. The original submission and idempotency key are preserved. WordPress Cron has an event scheduled; CABMS delivery is still pending its receipt.</p></div>
            <?php elseif (isset($_GET['review_correction_pending'])): ?>
                <div class="notice notice-warning is-dismissible"><p>Correction and audit history were saved locally, but WordPress could not confirm a Cron event. Delivery remains pending; no synchronous request was sent.</p></div>
            <?php elseif (isset($_GET['review_correction_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Correction was not queued: <?php echo esc_html(urldecode($_GET['review_correction_error'])); ?></p></div>
            <?php elseif (isset($_GET['review_recovery_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>The interrupted correction reservation was returned to manual review. Inspect the original and audit history before submitting again.</p></div>
            <?php elseif (isset($_GET['review_recovery_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Recovery was not applied: <?php echo esc_html(urldecode($_GET['review_recovery_error'])); ?></p></div>
            <?php elseif (isset($_GET['workspace_assignment_queued'])): ?>
                <div class="notice notice-success is-dismissible"><p>Workspace assignment was saved locally. A dispatch event is scheduled; CABMS delivery is still pending its receipt.</p></div>
            <?php elseif (isset($_GET['workspace_assignment_pending'])): ?>
                <div class="notice notice-warning is-dismissible"><p>Workspace assignment was saved locally, but WordPress could not confirm a Cron event. The row remains blocked until settings are corrected and dispatch is retried; no synchronous request was sent.</p></div>
            <?php endif; ?>

            <h2 class="nav-tab-wrapper" style="margin-top:20px;">
                <a href="?page=cabms-lead-relay&tab=settings" class="nav-tab <?php echo $active_tab === 'settings' ? 'nav-tab-active' : ''; ?>">Settings & Credentials</a>
                <a href="?page=cabms-lead-relay&tab=logs" class="nav-tab <?php echo $active_tab === 'logs' ? 'nav-tab-active' : ''; ?>">
                    Submissions Audit Log (<?php echo CABMS_Lead_DB::count_submissions(); ?>)
                </a>
            </h2>

            <?php if ($active_tab === 'settings'): ?>
                <div style="display: flex; gap: 24px; margin-top: 20px;">
                    <div style="flex: 2; background: #fff; padding: 20px 24px; border: 1px solid #ccd0d4; border-radius: 4px;">
                        <form method="post" action="options.php">
                            <?php settings_fields('cabms_lead_relay_group'); ?>

                            <table class="form-table" role="presentation">
                                <tr>
                                    <th scope="row"><label for="workspace_id">Active Brand / Workspace ID</label></th>
                                    <td>
                                        <select name="cabms_lead_relay_settings[workspace_id]" id="workspace_id" class="regular-text">
                                            <option value="" <?php selected($workspace_id, ''); ?>>Select this site's workspace</option>
                                            <option value="solarcell" <?php selected($workspace_id, 'solarcell'); ?>>solarcell (Solarcell — solarcell.com.au)</option>
                                            <option value="cctv" <?php selected($workspace_id, 'cctv'); ?>>cctv (Gold Coast CCTV — goldcoastcctvsecurity.com.au)</option>
                                            <option value="smart_home" <?php selected($workspace_id, 'smart_home'); ?>>smart_home (Gold Coast Smart Home Solutions — goldcoastsmarthomesolutions.com.au)</option>
                                        </select>
                                        <p class="description">Select the CABMS brand tenant for <strong>this</strong> WordPress site. Each site maps to one workspace.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="base_api_url">CABMS API Base URL</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[base_api_url]" type="url" id="base_api_url" value="<?php echo esc_attr($base_api_url); ?>" class="large-text" placeholder="https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries" />
                                        <p class="description">HTTPS only. The verified Worker destination is <code>cabms.pixelsworker.workers.dev</code>; each site still starts with an empty host allow-list. Add this exact host to trusted WordPress code after site configuration approval. Other hosts, credentials, queries, fragments, and redirects are rejected.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="intake_token">Workspace Intake Token</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[intake_token]" type="password" id="intake_token" value="" class="regular-text" autocomplete="new-password" />
                                        <p class="description">Enter a token for the selected workspace. A saved token is retained when this field is blank. Status: <strong><?php echo $active_token !== '' ? 'configured' : 'not configured'; ?></strong></p>
                                        <label><input type="checkbox" name="cabms_lead_relay_settings[clear_intake_token]" value="1" /> Clear saved token</label>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="webhook_secret">Legacy HMAC Secret (Google Forms Inbound)</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[webhook_secret]" type="password" id="webhook_secret" value="" class="regular-text" autocomplete="new-password" />
                                        <label><input type="checkbox" name="cabms_lead_relay_settings[clear_webhook_secret]" value="1" /> Clear saved secret</label>
                                        <p class="description">Status: <strong><?php echo $webhook_secret_configured ? 'configured' : 'not configured'; ?></strong></p>
                                        <p class="description">HMAC-SHA256 secret for <strong>inbound</strong> Google Forms webhook (<code>POST /wp-json/cabms/v1/google-form-webhook</code>). Independent of outbound intake tokens. Required if using Google Forms relay.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="cctv_form_id">CCTV Form Identity</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[cctv_form_id]" type="text" id="cctv_form_id" value="<?php echo esc_attr($options['cctv_form_id'] ?? ''); ?>" class="regular-text" placeholder="cctvContactForm" />
                                        <p class="description">Optional mirror for the existing standalone CCTV mailer. Read-only markup inspection found form ID <code>cctvContactForm</code>; endpoint source and native result handling are unverified. The mirror remains disabled unless <code>CABMS_CCTV_STANDALONE_MIRROR_APPROVED</code> is explicitly true, this site's workspace is <code>cctv</code>, and the exact ID is configured. The current mirror starts before the native mailer result and is not approved for use.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="form_mappings_json">Elementor / Contact Form 7 Allow-list and Field Mappings</label></th>
                                    <td>
                                        <textarea name="cabms_lead_relay_settings[form_mappings_json]" id="form_mappings_json" rows="12" class="large-text code"><?php echo esc_textarea($form_mappings_json); ?></textarea>
                                        <p class="description">JSON object keyed by exact provider and form ID. Map <code>customer_name</code>, <code>email</code>, and <code>phone</code> to exact field IDs/names. Map <code>service_requested</code> to an exact field, or set a fixed <code>values.service_requested</code> string for a form whose service is known. Optional <code>site_address</code>, <code>suburb</code>, and <code>postcode</code> are sent only under their supported canonical keys; the Worker preserves them in its bounded site address and rejects invalid postcode/address values. Optional <code>notes</code> maps to an exact source field. No title, label, substring, or visitor-supplied workspace is used. Leave empty to disable provider relay. Invalid JSON preserves the last valid configuration and displays an error.</p>
                                        <p class="description">The approved Smart Home candidate mapping uses exact Elementor form ID <code>687ec7b</code> and the configured field IDs for name, email, phone, Job Type, suburb, postcode, and message. Apply it only on the Smart Home site; it is not auto-installed or proof of live-site activation. No Contact Form 7 mapping is enabled unless its numeric ID and field names are confirmed.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row">Relay Activation</th>
                                    <td>
                                        <label for="enable_relay">
                                            <input name="cabms_lead_relay_settings[enable_relay]" type="hidden" value="0" />
                                            <input name="cabms_lead_relay_settings[enable_relay]" type="checkbox" id="enable_relay" value="1" <?php checked($enable_relay, true); ?> />
                                            Enable remote dispatch to CABMS Worker API
                                        </label>
                                        <br />
                                        <label for="enable_email_backup">
                                            <input name="cabms_lead_relay_settings[enable_email_backup]" type="hidden" value="0" />
                                            <input name="cabms_lead_relay_settings[enable_email_backup]" type="checkbox" id="enable_email_backup" value="1" <?php checked($enable_email, true); ?> />
                                            Enable local WordPress email backup notifications
                                        </label>
                                        <br />
                                        <label for="allow_disposable_test_enquiries">
                                            <input name="cabms_lead_relay_settings[allow_disposable_test_enquiries]" type="checkbox" id="allow_disposable_test_enquiries" value="1" <?php checked($allow_disposable_tests, true); ?> />
                                            Allow disposable test enquiries after owner approval
                                        </label>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="notification_emails">Staff Notification Emails</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[notification_emails]" type="text" id="notification_emails" value="<?php echo esc_attr($admin_emails); ?>" class="large-text" placeholder="verified-recipient@your-business.example" />
                                        <p class="description">Comma-separated email addresses to receive instant lead copies. <strong>Configure per-site</strong> to avoid cross-business PII disclosure.</p>
                                    </td>
                                </tr>
                            </table>

                            <?php submit_button('Save Configuration'); ?>
                        </form>
                    </div>

                    <div style="flex: 1;">
                        <!-- Test Connection Card -->
                        <div style="background: #fff; padding: 18px 20px; border: 1px solid #ccd0d4; border-radius: 4px; margin-bottom: 20px;">
                            <h3 style="margin-top:0;">Disposable Test Enquiry</h3>
                            <p class="description" style="margin-bottom:15px;">Creates an enquiry record; this is not read-only. Use only after the owner approves this exact disposable non-production target.</p>
                            <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                <input type="hidden" name="action" value="cabms_test_connection" />
                                <?php wp_nonce_field('cabms_test_connection_action', 'cabms_test_nonce'); ?>
                                <label><input type="checkbox" name="confirm_disposable_test" value="1" required <?php disabled(!$allow_disposable_tests); ?> /> I confirm this workspace and endpoint are approved for a disposable test enquiry.</label>
                                <p><button type="submit" class="button button-secondary" <?php disabled(empty($active_token) || empty($base_api_url) || !$allow_disposable_tests); ?>>Create Disposable Test Enquiry</button></p>
                                <?php if (empty($active_token)): ?>
                                    <p class="description" style="color:#dc3232; margin-top:8px;">Configure the intake token for the active workspace (<strong><?php echo esc_html($workspace_id); ?></strong>) to enable test.</p>
                                <?php endif; ?>
                            </form>
                        </div>

                        <!-- Integration Webhook Info Card -->
                        <div style="background: #fff; padding: 18px 20px; border: 1px solid #ccd0d4; border-radius: 4px;">
                            <h3 style="margin-top:0;">Google Forms Webhook URL</h3>
                            <p class="description">Use this URL in your Google Apps Script relay (<code>google-forms-relay.gs</code>):</p>
                            <code style="display:block; padding:8px; background:#f0f0f1; word-break:break-all;">
                                <?php echo esc_url(home_url('/wp-json/cabms/v1/google-form-webhook')); ?>
                            </code>
                            <p class="description" style="margin-top:10px;">
                                Supported shortcodes:<br />
                                <code>[cabms_contact_form brand="<?php echo esc_attr($workspace_id); ?>"]</code><br />
                                <code>[cabms_cctv_quote_form]</code><br />
                                <code>[cabms_google_form url="https://docs.google.com/forms/d/e/.../viewform"]</code>
                            </p>
                        </div>

                        <!-- Active Workspace Status Card -->
                        <div style="background: #fff; padding: 18px 20px; border: 1px solid #ccd0d4; border-radius: 4px; margin-top: 20px;">
                            <h3 style="margin-top:0;">Active Workspace Status</h3>
                            <table class="form-table" role="presentation" style="margin-top:10px;">
                                <tr>
                                    <th scope="row" style="width:200px;">Workspace</th>
                                    <td><strong><?php echo esc_html(strtoupper($workspace_id)); ?></strong></td>
                                </tr>
                                <tr>
                                    <th scope="row">Intake Token Configured</th>
                                    <td>
                                        <?php if (!empty($active_token)): ?>
                                            <span class="badge" style="background:#46b450; color:#fff; padding:3px 7px; border-radius:3px;">YES</span>
                                        <?php else: ?>
                                            <span class="badge" style="background:#dc3232; color:#fff; padding:3px 7px; border-radius:3px;">NO</span>
                                        <?php endif; ?>
                                    </td>
                                </tr>
                                <tr>
                                    <th scope="row">API Base URL</th>
                                    <td><code><?php echo esc_html($base_api_url); ?></code></td>
                                </tr>
                                <tr>
                                    <th scope="row">Remote Relay</th>
                                    <td><?php echo $enable_relay ? '<span style="color:#46b450;">Enabled</span>' : '<span style="color:#dc3232;">Disabled</span>'; ?></td>
                                </tr>
                                <tr>
                                    <th scope="row">Email Backup</th>
                                    <td><?php echo $enable_email ? '<span style="color:#46b450;">Enabled</span>' : '<span style="color:#dc3232;">Disabled</span>'; ?></td>
                                </tr>
                            </table>
                        </div>
                    </div>
                </div>

            <?php elseif ($active_tab === 'logs'): ?>
                <!-- Submissions Log Table -->
                <?php self::render_logs_table(); ?>
            <?php endif; ?>
        </div>
        <?php
    }

    /**
     * Render Submissions Audit Log Table
     */
    private static function render_logs_table() {
        $filter_status = isset($_GET['filter_status']) ? sanitize_text_field($_GET['filter_status']) : '';
        $paged = isset($_GET['paged']) ? max(1, intval($_GET['paged'])) : 1;
        $limit = 20;
        $offset = ($paged - 1) * $limit;

        $submissions = CABMS_Lead_DB::get_submissions($limit, $offset, $filter_status);
        $total_items = CABMS_Lead_DB::count_submissions($filter_status);
        $total_pages = ceil($total_items / $limit);

        ?>
        <div style="margin-top: 20px;">
            <ul class="subsubsub">
                <li><a href="?page=cabms-lead-relay&tab=logs" class="<?php echo empty($filter_status) ? 'current' : ''; ?>">All (<?php echo CABMS_Lead_DB::count_submissions(); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=synced" class="<?php echo $filter_status === 'synced' ? 'current' : ''; ?>">Synced (<?php echo CABMS_Lead_DB::count_submissions('synced'); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=failed" class="<?php echo $filter_status === 'failed' ? 'current' : ''; ?>">Failed (<?php echo CABMS_Lead_DB::count_submissions('failed'); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=configuration_blocked" class="<?php echo $filter_status === 'configuration_blocked' ? 'current' : ''; ?>">Configuration blocked (<?php echo CABMS_Lead_DB::count_submissions('configuration_blocked'); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=review_required" class="<?php echo $filter_status === 'review_required' ? 'current' : ''; ?>">Manual review (<?php echo CABMS_Lead_DB::count_submissions('review_required'); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=correction_in_progress" class="<?php echo $filter_status === 'correction_in_progress' ? 'current' : ''; ?>">Correction recovery (<?php echo CABMS_Lead_DB::count_submissions('correction_in_progress'); ?>)</a> |</li>
                <li><a href="?page=cabms-lead-relay&tab=logs&filter_status=pending" class="<?php echo $filter_status === 'pending' ? 'current' : ''; ?>">Pending (<?php echo CABMS_Lead_DB::count_submissions('pending'); ?>)</a></li>
            </ul>

            <table class="wp-list-table widefat fixed striped" style="margin-top: 10px;">
                <thead>
                    <tr>
                        <th style="width: 50px;">ID</th>
                        <th style="width: 140px;">Submitted</th>
                        <th style="width: 130px;">Customer</th>
                        <th style="width: 130px;">Contact</th>
                        <th style="width: 130px;">Service</th>
                        <th style="width: 110px;">Source</th>
                        <th style="width: 90px;">Sync Status</th>
                        <th style="width: 60px;">HTTP</th>
                        <th>Enquiry ID / Error</th>
                        <th style="width: 280px;">Action / Manual review</th>
                    </tr>
                </thead>
                <tbody>
                    <?php if (empty($submissions)): ?>
                        <tr><td colspan="10" style="text-align:center; padding:20px;">No lead submissions recorded yet.</td></tr>
                    <?php else: ?>
                        <?php foreach ($submissions as $sub): ?>
                            <?php
                            $retry_at = !empty($sub->retry_after) ? strtotime((string) $sub->retry_after . ' UTC') : false;
                            $retry_is_due = $retry_at !== false && $retry_at <= time();
                            ?>
                            <tr>
                                <td>#<?php echo esc_html($sub->id); ?></td>
                                <td><?php echo esc_html($sub->created_at); ?> UTC</td>
                                <td><strong><?php echo esc_html($sub->customer_name); ?></strong></td>
                                <td>
                                    <?php if ($sub->phone): ?><a href="tel:<?php echo esc_attr($sub->phone); ?>"><?php echo esc_html($sub->phone); ?></a><br /><?php endif; ?>
                                    <?php if ($sub->email): ?><small><?php echo esc_html($sub->email); ?></small><?php endif; ?>
                                </td>
                                <td><?php echo esc_html($sub->service_requested); ?></td>
                                <td>
                                    <code><?php echo esc_html($sub->source_type); ?></code>
                                    <br /><small><?php echo esc_html($sub->source_form_name); ?></small>
                                </td>
                                <td>
                                    <?php if ($sub->sync_status === 'synced'): ?>
                                        <span class="badge" style="background:#46b450; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">DELIVERED</span>
                                    <?php elseif ($sub->sync_status === 'failed'): ?>
                                        <span class="badge" style="background:#dc3232; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">FAILED — <?php echo (int) $sub->retry_count >= 5 ? 'EXHAUSTED' : 'TERMINAL'; ?></span>
                                    <?php elseif ($sub->sync_status === 'configuration_blocked'): ?>
                                        <span class="badge" style="background:#b32d2e; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">CONFIGURATION BLOCKED</span>
                                    <?php elseif ($sub->sync_status === 'review_required'): ?>
                                        <span class="badge" style="background:#8c5e00; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">MANUAL REVIEW REQUIRED</span>
                                    <?php elseif ($sub->sync_status === 'correction_in_progress'): ?>
                                        <span class="badge" style="background:#8c5e00; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">CORRECTION SAVE IN PROGRESS</span>
                                    <?php elseif ($sub->sync_status === 'retryable'): ?>
                                        <span class="badge" style="background:#dba617; color:#111; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;"><?php echo $retry_is_due ? 'RETRY DUE' : 'RETRY SCHEDULED'; ?> (<?php echo $sub->retry_count; ?>)</span>
                                    <?php elseif ($sub->sync_status === 'dispatching'): ?>
                                        <span class="badge" style="background:#2271b1; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">DISPATCHING</span>
                                    <?php else: ?>
                                        <span class="badge" style="background:#ffb900; color:#000; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">SAVED LOCALLY - PENDING</span>
                                    <?php endif; ?>
                                </td>
                                <td><?php echo $sub->http_status ? esc_html($sub->http_status) : '-'; ?></td>
                                <td>
                                    <?php if ($sub->cabms_enquiry_id): ?>
                                        <code><?php echo esc_html($sub->cabms_enquiry_id); ?></code>
                                    <?php endif; ?>
                                    <?php if ($sub->last_error): ?>
                                        <span style="color:#dc3232; display:block; font-size:12px;"><?php echo esc_html($sub->last_error); ?></span>
                                    <?php endif; ?>
                                    <?php $correction_history = CABMS_Lead_DB::get_corrections($sub->id); ?>
                                    <?php if (!empty($correction_history)): ?>
                                        <details><summary>Correction audit (<?php echo count($correction_history); ?>)</summary>
                                            <ul><?php foreach ($correction_history as $event): $changed = json_decode((string) $event->changed_fields, true); ?>
                                                <li><?php echo esc_html($event->created_at); ?> UTC — user #<?php echo esc_html($event->actor_user_id); ?> changed <?php echo esc_html(implode(', ', is_array($changed) ? $changed : array())); ?></li>
                                            <?php endforeach; ?></ul>
                                        </details>
                                    <?php endif; ?>
                                </td>
                                <td>
                                    <?php if ($sub->sync_status === 'review_required'): ?>
                                        <?php self::render_review_correction_form($sub); ?>
                                    <?php elseif ($sub->sync_status === 'correction_in_progress'): ?>
                                        <?php if (CABMS_Lead_DB::is_stale_review_correction($sub)): ?>
                                            <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                                <input type="hidden" name="action" value="cabms_recover_review_correction" />
                                                <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                                <?php wp_nonce_field('cabms_recover_review_' . $sub->id, 'cabms_recovery_nonce'); ?>
                                                <p>A correction save is older than ten minutes. Review its audit entry and original submission before recovering.</p>
                                                <label><input type="checkbox" name="confirm_interrupted_correction" value="1" required /> Return this row to manual review; do not dispatch</label>
                                                <button type="submit" class="button button-small">Recover to review</button>
                                            </form>
                                        <?php else: ?>
                                            <span style="font-size:11px;">A correction save is active. Recovery is available only after ten minutes and explicit confirmation.</span>
                                        <?php endif; ?>
                                    <?php elseif ($sub->sync_status === 'configuration_blocked' && (string) $sub->workspace_id === ''): ?>
                                        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                            <input type="hidden" name="action" value="cabms_assign_workspace_retry" />
                                            <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                            <input type="hidden" name="expected_workspace_id" value="<?php echo esc_attr(CABMS_Lead_Dispatcher::get_configured_workspace_id()); ?>" />
                                            <?php wp_nonce_field('cabms_assign_workspace_' . $sub->id . '_workspace_' . CABMS_Lead_Dispatcher::get_configured_workspace_id(), 'cabms_assign_nonce'); ?>
                                            <label><input type="checkbox" name="confirm_workspace_assignment" value="1" required /> Assign to this site's configured workspace <strong><?php echo esc_html(CABMS_Lead_Dispatcher::get_configured_workspace_id()); ?></strong> after review</label>
                                            <button type="submit" class="button button-small">Review and queue</button>
                                        </form>
                                    <?php elseif ($sub->sync_status === 'failed'): ?>
                                        <span style="font-size:11px;">Terminal failure; this row has no retry action.</span>
                                    <?php elseif ($sub->sync_status === 'retryable' && !$retry_is_due): ?>
                                        <span style="font-size:11px;">Retry is scheduled for <?php echo esc_html($sub->retry_after); ?> UTC.</span>
                                    <?php elseif ($sub->sync_status === 'dispatching'): ?>
                                        <span style="font-size:11px;">Dispatch is active; wait for its receipt or recovery state.</span>
                                    <?php elseif ($sub->sync_status === 'pending'): ?>
                                        <span style="font-size:11px; display:block;">Saved locally; delivery is pending.</span>
                                        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                            <input type="hidden" name="action" value="cabms_retry_lead" />
                                            <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                            <?php wp_nonce_field('cabms_retry_lead_' . $sub->id, 'cabms_retry_nonce'); ?>
                                            <button type="submit" class="button button-small">Dispatch now</button>
                                        </form>
                                    <?php elseif ($sub->sync_status === 'retryable' && $retry_is_due): ?>
                                        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                            <input type="hidden" name="action" value="cabms_retry_lead" />
                                            <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                            <?php wp_nonce_field('cabms_retry_lead_' . $sub->id, 'cabms_retry_nonce'); ?>
                                            <button type="submit" class="button button-small">Retry now</button>
                                        </form>
                                    <?php elseif ($sub->sync_status === 'configuration_blocked'): ?>
                                        <span style="font-size:11px; display:block;">Correct the workspace, token, and approved endpoint settings before retrying.</span>
                                        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                            <input type="hidden" name="action" value="cabms_retry_lead" />
                                            <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                            <?php wp_nonce_field('cabms_retry_lead_' . $sub->id, 'cabms_retry_nonce'); ?>
                                            <button type="submit" class="button button-small">Retry after configuration</button>
                                        </form>
                                    <?php else: ?>
                                        <span style="color:#999; font-size:11px;">No action available for this status.</span>
                                    <?php endif; ?>
                                </td>
                            </tr>
                        <?php endforeach; ?>
                    <?php endif; ?>
                </tbody>
            </table>

            <?php if ($total_pages > 1): ?>
                <div class="tablenav"><div class="tablenav-pages">
                    <span class="pagination-links">
                        <?php for ($i = 1; $i <= $total_pages; $i++): ?>
                            <a class="page-numbers <?php echo $i === $paged ? 'current' : ''; ?>" href="?page=cabms-lead-relay&tab=logs&paged=<?php echo $i; ?><?php echo !empty($filter_status) ? '&filter_status=' . esc_attr($filter_status) : ''; ?>"><?php echo $i; ?></a>
                        <?php endfor; ?>
                    </span>
                </div></div>
            <?php endif; ?>
        </div>
        <?php
    }

    /**
     * Handle manual retry request
     */
    public static function handle_manual_retry() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }

        $id = isset($_POST['submission_id']) ? intval($_POST['submission_id']) : 0;
        check_admin_referer('cabms_retry_lead_' . $id, 'cabms_retry_nonce');

        $result = CABMS_Lead_Dispatcher::retry_submission($id);

        $redirect_url = admin_url('admin.php?page=cabms-lead-relay&tab=logs');
        if (!empty($result['success'])) {
            $redirect_url = add_query_arg('retry_success', '1', $redirect_url);
        } else {
            $redirect_url = add_query_arg('retry_error', urlencode($result['error'] ?? 'Unknown retry error'), $redirect_url);
        }

        wp_safe_redirect($redirect_url);
        exit;
    }

    /** Render editable correction fields only while the record is still review-only. */
    private static function render_review_correction_form($submission) {
        $latest = CABMS_Lead_DB::get_latest_correction($submission->id);
        $payload = $latest ? json_decode((string) $latest->corrected_payload, true) : json_decode((string) $submission->raw_payload, true);
        $payload = is_array($payload) ? $payload : array();
        $configured_workspace = CABMS_Lead_Dispatcher::get_configured_workspace_id();
        $fields = array(
            'customer_name' => 'Customer name', 'email' => 'Email', 'phone' => 'Phone',
            'service_requested' => 'Service', 'site_address' => 'Site address', 'notes' => 'Notes',
        );
        ?>
        <details>
            <summary>Review and correct before first dispatch</summary>
            <p class="description">Only this site’s authorized administrators can correct this enquiry. Source and idempotency key are fixed. A blank original workspace can be bound only to this site’s current workspace after explicit confirmation. Saving appends an audit record and queues the first dispatch. Any dispatch attempt locks the payload.</p>
            <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                <input type="hidden" name="action" value="cabms_correct_review_submission" />
                <input type="hidden" name="submission_id" value="<?php echo esc_attr($submission->id); ?>" />
                <input type="hidden" name="expected_workspace_id" value="<?php echo esc_attr($configured_workspace); ?>" />
                <?php wp_nonce_field('cabms_correct_review_' . $submission->id . '_workspace_' . $configured_workspace, 'cabms_review_nonce'); ?>
                <?php if ((string) ($submission->workspace_id ?? '') === '' && $configured_workspace !== ''): ?>
                    <label style="display:block; margin:8px 0;"><input type="checkbox" name="confirm_workspace_assignment" value="1" required /> Bind this enquiry to the site’s configured workspace: <strong><?php echo esc_html($configured_workspace); ?></strong></label>
                <?php elseif ((string) ($submission->workspace_id ?? '') === ''): ?>
                    <p class="notice notice-error">Choose an approved workspace in settings before correcting or dispatching this enquiry.</p>
                <?php endif; ?>
                <?php foreach ($fields as $key => $label): ?>
                    <label style="display:block; margin:5px 0;"><?php echo esc_html($label); ?>
                        <?php if ($key === 'notes'): ?>
                            <textarea name="corrected[<?php echo esc_attr($key); ?>]" rows="3" maxlength="2000" style="width:100%;"><?php echo esc_textarea($payload[$key] ?? ''); ?></textarea>
                        <?php else: ?>
                            <input type="text" name="corrected[<?php echo esc_attr($key); ?>]" value="<?php echo esc_attr($payload[$key] ?? ''); ?>" style="width:100%;" />
                        <?php endif; ?>
                    </label>
                <?php endforeach; ?>
                <button type="submit" class="button button-small">Save corrections and queue</button>
            </form>
        </details>
        <?php
    }

    /** Permission- and nonce-protected correction path for a pristine review row. */
    public static function handle_review_correction() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }
        $id = isset($_POST['submission_id']) ? intval($_POST['submission_id']) : 0;
        $expected_workspace = isset($_POST['expected_workspace_id']) && is_string($_POST['expected_workspace_id'])
            ? sanitize_text_field(wp_unslash($_POST['expected_workspace_id']))
            : '';
        check_admin_referer('cabms_correct_review_' . $id . '_workspace_' . $expected_workspace, 'cabms_review_nonce');
        $corrected = isset($_POST['corrected']) && is_array($_POST['corrected']) ? wp_unslash($_POST['corrected']) : array();
        $confirm_workspace_assignment = !empty($_POST['confirm_workspace_assignment']);
        $current_workspace = CABMS_Lead_Dispatcher::get_configured_workspace_id();
        $redirect = admin_url('admin.php?page=cabms-lead-relay&tab=logs&filter_status=review_required');
        if ($expected_workspace === '' || $expected_workspace !== $current_workspace) {
            wp_safe_redirect(add_query_arg('review_correction_error', urlencode('Workspace configuration changed since this correction form was displayed. Review the current destination and confirm again.'), $redirect));
            exit;
        }
        $result = CABMS_Lead_Dispatcher::correct_review_required_submission($id, $corrected, get_current_user_id(), $confirm_workspace_assignment, $expected_workspace);
        if (!empty($result['success'])) {
            $scheduled = CABMS_Lead_Dispatcher::queue_admin_dispatch($id);
            $redirect = add_query_arg($scheduled ? 'review_correction_success' : 'review_correction_pending', '1', $redirect);
        } else {
            $redirect = add_query_arg('review_correction_error', urlencode($result['error'] ?? 'Unknown correction error'), $redirect);
        }
        wp_safe_redirect($redirect);
        exit;
    }

    /** Explicit, permission-controlled recovery; this path never schedules dispatch. */
    public static function handle_review_correction_recovery() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }
        $id = isset($_POST['submission_id']) ? intval($_POST['submission_id']) : 0;
        check_admin_referer('cabms_recover_review_' . $id, 'cabms_recovery_nonce');
        $redirect = admin_url('admin.php?page=cabms-lead-relay&tab=logs');
        if (empty($_POST['confirm_interrupted_correction'])) {
            $redirect = add_query_arg('review_recovery_error', urlencode('Explicit confirmation is required; no dispatch was scheduled.'), $redirect);
        } elseif (!CABMS_Lead_DB::recover_stale_review_correction($id)) {
            $redirect = add_query_arg('review_recovery_error', urlencode('The row is not stale or has an attempt, receipt, or active claim; it remains locked.'), $redirect);
        } else {
            $redirect = add_query_arg('review_recovery_success', '1', $redirect);
        }
        wp_safe_redirect($redirect);
        exit;
    }

    public static function handle_assign_workspace_retry() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }
        $id = isset($_POST['submission_id']) ? intval($_POST['submission_id']) : 0;
        $expected_workspace = isset($_POST['expected_workspace_id']) && is_string($_POST['expected_workspace_id'])
            ? sanitize_text_field(wp_unslash($_POST['expected_workspace_id']))
            : '';
        check_admin_referer('cabms_assign_workspace_' . $id . '_workspace_' . $expected_workspace, 'cabms_assign_nonce');
        if (empty($_POST['confirm_workspace_assignment'])) {
            wp_die('Workspace assignment requires explicit confirmation.');
        }
        $workspace_id = CABMS_Lead_Dispatcher::get_configured_workspace_id();
        if ($workspace_id === '' || $expected_workspace === '' || $expected_workspace !== $workspace_id
            || !CABMS_Lead_DB::assign_blocked_submission_workspace($id, $workspace_id, $expected_workspace)) {
            wp_die('This enquiry cannot be reassigned. Verify it is blocked and has no saved workspace.');
        }
        $scheduled = CABMS_Lead_Dispatcher::queue_admin_dispatch($id);
        $redirect = admin_url('admin.php?page=cabms-lead-relay&tab=logs');
        $redirect = add_query_arg($scheduled ? 'workspace_assignment_queued' : 'workspace_assignment_pending', '1', $redirect);
        wp_safe_redirect($redirect);
        exit;
    }

    /**
     * Handle synthetic test connection request
     */
    public static function handle_test_connection() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }

        check_admin_referer('cabms_test_connection_action', 'cabms_test_nonce');

        $options = get_option('cabms_lead_relay_settings', array());
        if (empty($options['allow_disposable_test_enquiries']) || empty($_POST['confirm_disposable_test'])) {
            $redirect_url = add_query_arg('test_error', urlencode('Disposable test enquiry is not explicitly authorized for this site.'), admin_url('admin.php?page=cabms-lead-relay&tab=settings'));
            wp_safe_redirect($redirect_url);
            exit;
        }
        $workspace_id = CABMS_Lead_Dispatcher::get_configured_workspace_id($options);
        $base_api_url = CABMS_Lead_Dispatcher::get_configured_api_url($options);
        $intake_token = CABMS_Lead_Dispatcher::get_workspace_intake_token($options, $workspace_id);

        if ($workspace_id === '' || $intake_token === '' || $base_api_url === '') {
            $redirect_url = add_query_arg('test_error', urlencode('Workspace, allowed API URL, and matching intake token must be configured.'), admin_url('admin.php?page=cabms-lead-relay&tab=settings'));
            wp_safe_redirect($redirect_url);
            exit;
        }

        $synthetic_lead = array(
            'customer_name'     => 'CABMS Disposable QA',
            'email'             => 'cabms-qa@example.invalid',
            'phone'             => '0000000000',
            'site_address'      => 'Synthetic test address',
            'service_requested' => 'Test Lead Webhook Connection',
            'notes'             => 'Synthetic verification lead generated from WordPress admin.',
            'source_type'       => 'admin_test_probe',
            'source_form_name'  => 'CABMS Admin Diagnostics',
            'source_page_url'   => admin_url('admin.php?page=cabms-lead-relay'),
            'submitted_at'      => gmdate('Y-m-d\TH:i:s\Z'),
        );

        $idempotency_key = 'test_' . $workspace_id . '_' . time();

        $result = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, $synthetic_lead, $idempotency_key, $base_api_url, $intake_token, $workspace_id);

        $redirect_url = admin_url('admin.php?page=cabms-lead-relay&tab=settings');
        if (!empty($result['success'])) {
            $redirect_url = add_query_arg(array('test_success' => '1', 'test_status' => $result['http_status'] ?? '200'), $redirect_url);
        } else {
            $redirect_url = add_query_arg('test_error', urlencode($result['error'] ?? 'Connection failure'), $redirect_url);
        }

        wp_safe_redirect($redirect_url);
        exit;
    }
}
