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
        $sanitized = array();

        // Active workspace for this site
        $allowed_workspaces = array('solarcell', 'cctv', 'smart_home');
        $sanitized['workspace_id'] = !empty($input['workspace_id']) && in_array($input['workspace_id'], $allowed_workspaces, true)
            ? sanitize_text_field($input['workspace_id'])
            : 'solarcell';

        // Base API URL (single endpoint for all workspaces)
        $sanitized['base_api_url'] = !empty($input['base_api_url'])
            ? esc_url_raw($input['base_api_url'])
            : 'https://cabms.workers.dev/api/v1/public/enquiries';

        // Per-workspace X-Enquiry-Intake-Token (server-side only)
        $sanitized['intake_token_solarcell']  = !empty($input['intake_token_solarcell'])  ? sanitize_text_field($input['intake_token_solarcell'])  : '';
        $sanitized['intake_token_smart_home'] = !empty($input['intake_token_smart_home']) ? sanitize_text_field($input['intake_token_smart_home']) : '';
        $sanitized['intake_token_cctv']       = !empty($input['intake_token_cctv'])       ? sanitize_text_field($input['intake_token_cctv'])       : '';

        // Legacy HMAC secret kept for Google Forms inbound webhook (independent auth)
        $sanitized['webhook_secret'] = !empty($input['webhook_secret']) ? sanitize_text_field($input['webhook_secret']) : '';

        // Feature flags
        $sanitized['enable_relay']        = isset($input['enable_relay']) ? (bool) $input['enable_relay'] : true;
        $sanitized['enable_email_backup'] = isset($input['enable_email_backup']) ? (bool) $input['enable_email_backup'] : true;

        // Staff notification emails (comma-separated)
        $sanitized['notification_emails'] = !empty($input['notification_emails'])
            ? sanitize_text_field($input['notification_emails'])
            : get_option('admin_email');

        return $sanitized;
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

        $workspace_id       = !empty($options['workspace_id']) ? $options['workspace_id'] : 'solarcell';
        $base_api_url       = !empty($options['base_api_url']) ? $options['base_api_url'] : 'https://cabms.workers.dev/api/v1/public/enquiries';
        $intake_token_sc    = !empty($options['intake_token_solarcell']) ? $options['intake_token_solarcell'] : '';
        $intake_token_sh    = !empty($options['intake_token_smart_home']) ? $options['intake_token_smart_home'] : '';
        $intake_token_cctv  = !empty($options['intake_token_cctv']) ? $options['intake_token_cctv'] : '';
        $webhook_secret     = !empty($options['webhook_secret']) ? $options['webhook_secret'] : '';
        $enable_relay       = isset($options['enable_relay']) ? (bool) $options['enable_relay'] : true;
        $enable_email       = isset($options['enable_email_backup']) ? (bool) $options['enable_email_backup'] : true;
        $admin_emails       = !empty($options['notification_emails']) ? $options['notification_emails'] : get_option('admin_email');

        // Check if active workspace has token configured
        $active_token = '';
        switch ($workspace_id) {
            case 'solarcell':    $active_token = $intake_token_sc; break;
            case 'smart_home':   $active_token = $intake_token_sh; break;
            case 'cctv':         $active_token = $intake_token_cctv; break;
        }

        ?>
        <div class="wrap">
            <h1><span class="dashicons dashicons-rest-api" style="font-size:30px; width:30px; height:30px; margin-right:8px;"></span> CABMS Connect</h1>
            <p class="description">
                Dual-write lead capture connector for Solarcell, Gold Coast CCTV, and Gold Coast Smart Home Solutions.
                Captures submissions from Elementor Pro, Contact Form 7, custom forms, and Google Forms, records a local audit log, and forwards payloads to the CABMS Cloudflare Worker API via <code>X-Enquiry-Intake-Token</code> authentication.
            </p>

            <?php if (isset($_GET['retry_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>Lead retry succeeded! Record updated to <strong>synced</strong>.</p></div>
            <?php elseif (isset($_GET['retry_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Lead retry failed: <?php echo esc_html(urldecode($_GET['retry_error'])); ?></p></div>
            <?php elseif (isset($_GET['test_success'])): ?>
                <div class="notice notice-success is-dismissible"><p>Test connection to CABMS successful! Server responded with HTTP <?php echo esc_html($_GET['test_status'] ?? '200'); ?>.</p></div>
            <?php elseif (isset($_GET['test_error'])): ?>
                <div class="notice notice-error is-dismissible"><p>Test connection failed: <?php echo esc_html(urldecode($_GET['test_error'])); ?></p></div>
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
                                            <option value="solarcell" <?php selected($workspace_id, 'solarcell'); ?>>solarcell (Solarcell — solarcell.au)</option>
                                            <option value="cctv" <?php selected($workspace_id, 'cctv'); ?>>cctv (Gold Coast CCTV — goldcoastcctvsecurity.com.au)</option>
                                            <option value="smart_home" <?php selected($workspace_id, 'smart_home'); ?>>smart_home (Gold Coast Smart Home Solutions — goldcoastsmarthomesolutions.com.au)</option>
                                        </select>
                                        <p class="description">Select the CABMS brand tenant for <strong>this</strong> WordPress site. Each site maps to one workspace.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="base_api_url">CABMS API Base URL</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[base_api_url]" type="url" id="base_api_url" value="<?php echo esc_attr($base_api_url); ?>" class="large-text" placeholder="https://cabms.workers.dev/api/v1/public/enquiries" />
                                        <p class="description">Single intake endpoint for all workspaces. Workspace routing is handled by the <code>X-Enquiry-Intake-Token</code> header. Default: <code>https://cabms.workers.dev/api/v1/public/enquiries</code></p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="intake_token_solarcell">X-Enquiry-Intake-Token — Solarcell</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[intake_token_solarcell]" type="password" id="intake_token_solarcell" value="<?php echo esc_attr($intake_token_sc); ?>" class="regular-text" autocomplete="off" />
                                        <button type="button" class="button" onclick="var p=document.getElementById('intake_token_solarcell');p.type=(p.type==='password'?'text':'password');">Show/Hide</button>
                                        <p class="description">Workspace-bound intake token for <strong>solarcell</strong>. Obtain from CABMS admin. Never exposed to frontend.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="intake_token_smart_home">X-Enquiry-Intake-Token — Smart Home</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[intake_token_smart_home]" type="password" id="intake_token_smart_home" value="<?php echo esc_attr($intake_token_sh); ?>" class="regular-text" autocomplete="off" />
                                        <button type="button" class="button" onclick="var p=document.getElementById('intake_token_smart_home');p.type=(p.type==='password'?'text':'password');">Show/Hide</button>
                                        <p class="description">Workspace-bound intake token for <strong>smart_home</strong>. Obtain from CABMS admin. Never exposed to frontend.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="intake_token_cctv">X-Enquiry-Intake-Token — CCTV</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[intake_token_cctv]" type="password" id="intake_token_cctv" value="<?php echo esc_attr($intake_token_cctv); ?>" class="regular-text" autocomplete="off" />
                                        <button type="button" class="button" onclick="var p=document.getElementById('intake_token_cctv');p.type=(p.type==='password'?'text':'password');">Show/Hide</button>
                                        <p class="description">Workspace-bound intake token for <strong>cctv</strong>. Obtain from CABMS admin. Never exposed to frontend.</p>
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="webhook_secret">Legacy HMAC Secret (Google Forms Inbound)</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[webhook_secret]" type="password" id="webhook_secret" value="<?php echo esc_attr($webhook_secret); ?>" class="regular-text" autocomplete="off" />
                                        <button type="button" class="button" onclick="var p=document.getElementById('webhook_secret');p.type=(p.type==='password'?'text':'password');">Show/Hide</button>
                                        <p class="description">HMAC-SHA256 secret for <strong>inbound</strong> Google Forms webhook (<code>POST /wp-json/cabms/v1/google-form-webhook</code>). Independent of outbound intake tokens. Required if using Google Forms relay.</p>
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
                                    </td>
                                </tr>

                                <tr>
                                    <th scope="row"><label for="notification_emails">Staff Notification Emails</label></th>
                                    <td>
                                        <input name="cabms_lead_relay_settings[notification_emails]" type="text" id="notification_emails" value="<?php echo esc_attr($admin_emails); ?>" class="large-text" placeholder="admin@solarcell.au, admin@goldcoastcctvsecurity.com.au" />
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
                            <h3 style="margin-top:0;">Test Webhook Connection</h3>
                            <p class="description" style="margin-bottom:15px;">Sends a synthetic test lead to your CABMS endpoint to verify network, TLS, and <code>X-Enquiry-Intake-Token</code> validation.</p>
                            <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                <input type="hidden" name="action" value="cabms_test_connection" />
                                <?php wp_nonce_field('cabms_test_connection_action', 'cabms_test_nonce'); ?>
                                <button type="submit" class="button button-secondary" <?php disabled(empty($active_token)); ?>>
                                    Send Test Lead to CABMS
                                </button>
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
                        <th style="width: 90px;">Action</th>
                    </tr>
                </thead>
                <tbody>
                    <?php if (empty($submissions)): ?>
                        <tr><td colspan="10" style="text-align:center; padding:20px;">No lead submissions recorded yet.</td></tr>
                    <?php else: ?>
                        <?php foreach ($submissions as $sub): ?>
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
                                        <span class="badge" style="background:#46b450; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">SYNCED</span>
                                    <?php elseif ($sub->sync_status === 'failed'): ?>
                                        <span class="badge" style="background:#dc3232; color:#fff; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">FAILED (<?php echo $sub->retry_count; ?>)</span>
                                    <?php else: ?>
                                        <span class="badge" style="background:#ffb900; color:#000; padding:3px 7px; border-radius:3px; font-weight:600; font-size:11px;">PENDING</span>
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
                                </td>
                                <td>
                                    <?php if ($sub->sync_status !== 'synced'): ?>
                                        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                                            <input type="hidden" name="action" value="cabms_retry_lead" />
                                            <input type="hidden" name="submission_id" value="<?php echo esc_attr($sub->id); ?>" />
                                            <?php wp_nonce_field('cabms_retry_lead_' . $sub->id, 'cabms_retry_nonce'); ?>
                                            <button type="submit" class="button button-small">Retry</button>
                                        </form>
                                    <?php else: ?>
                                        <span style="color:#999; font-size:11px;">Synced</span>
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

    /**
     * Handle synthetic test connection request
     */
    public static function handle_test_connection() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }

        check_admin_referer('cabms_test_connection_action', 'cabms_test_nonce');

        $options = get_option('cabms_lead_relay_settings', array());
        $workspace_id = !empty($options['workspace_id']) ? $options['workspace_id'] : 'solarcell';
        $base_api_url = !empty($options['base_api_url']) ? $options['base_api_url'] : 'https://cabms.workers.dev/api/v1/public/enquiries';

        // Get intake token for active workspace
        $intake_tokens = array(
            'solarcell'    => !empty($options['intake_token_solarcell'])    ? $options['intake_token_solarcell']    : '',
            'smart_home'   => !empty($options['intake_token_smart_home'])   ? $options['intake_token_smart_home']   : '',
            'cctv'         => !empty($options['intake_token_cctv'])         ? $options['intake_token_cctv']         : '',
        );
        $intake_token = $intake_tokens[$workspace_id] ?? '';

        if (empty($intake_token)) {
            $redirect_url = add_query_arg('test_error', urlencode('Intake token not configured for workspace: ' . $workspace_id), admin_url('admin.php?page=cabms-lead-relay&tab=settings'));
            wp_safe_redirect($redirect_url);
            exit;
        }

        $synthetic_lead = array(
            'customer_name'     => 'Mark Test Verification',
            'email'             => 'admin@solarcell.au',
            'phone'             => '0448 765 274',
            'site_address'      => '1/18 Paradise Island, Surfers Paradise QLD 4217',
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