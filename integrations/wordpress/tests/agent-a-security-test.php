<?php
/** Focused security/config regression checks for CABMS Connect. Run with PHP when approved. */
define('ABSPATH', __DIR__ . '/../cabms-lead-relay/');
$GLOBALS['agent_a_options'] = array();
$GLOBALS['agent_a_hosts'] = array();
$GLOBALS['agent_a_remote_calls'] = 0;
function get_option($name, $default = false) { return $name === 'cabms_lead_relay_settings' ? $GLOBALS['agent_a_options'] : $default; }
function sanitize_text_field($value) { return is_string($value) ? trim(strip_tags($value)) : ''; }
function apply_filters($name, $value) { return $name === 'cabms_lead_relay_allowed_api_hosts' ? $GLOBALS['agent_a_hosts'] : $value; }
function wp_remote_post($url, $args = array()) { $GLOBALS['agent_a_remote_calls']++; return array(); }
class CABMS_Lead_DB { public static function mark_failed(...$args) {} }
require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-dispatcher.php';
function check($ok, $message) { if (!$ok) { fwrite(STDERR, "FAIL: $message\n"); exit(1); } }

$GLOBALS['agent_a_options'] = array('workspace_id' => 'smart_home', 'intake_token' => 'secret-home', 'intake_token_workspace_id' => 'smart_home');
check(CABMS_Lead_Dispatcher::get_configured_workspace_id() === 'smart_home', 'uses explicit site workspace');
check(CABMS_Lead_Dispatcher::get_workspace_intake_token($GLOBALS['agent_a_options'], 'cctv') === '', 'does not reuse token across workspaces');
check(CABMS_Lead_Dispatcher::get_workspace_intake_token($GLOBALS['agent_a_options'], 'smart_home') === 'secret-home', 'returns token only for its bound workspace');
check(CABMS_Lead_Dispatcher::get_configured_api_url('') === '', 'missing options do not select a destination');
check(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries'), 'no destination host is approved by default');
$GLOBALS['agent_a_hosts'] = array('cabms.pixelsworker.workers.dev');
$GLOBALS['agent_a_options']['base_api_url'] = 'https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries';
check(CABMS_Lead_Dispatcher::is_allowed_api_url($GLOBALS['agent_a_options']['base_api_url']), 'explicit HTTPS host allow-list accepts exact intake path');
check(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev.evil.test/api/v1/public/enquiries'), 'host suffix spoof is rejected');
check(!CABMS_Lead_Dispatcher::is_allowed_api_url('https://cabms.pixelsworker.workers.dev/api/v1/public/enquiries?next=https://evil.test'), 'query based redirect is rejected');
check(!CABMS_Lead_Dispatcher::is_allowed_api_url('http://cabms.pixelsworker.workers.dev/api/v1/public/enquiries'), 'HTTP is rejected');

$result = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array(), 'agent-a-test', $GLOBALS['agent_a_options']['base_api_url'], 'secret-home', 'cctv');
check(empty($result['success']) && $GLOBALS['agent_a_remote_calls'] === 0, 'cross-workspace dispatch is denied before network access');
$result = CABMS_Lead_Dispatcher::dispatch_to_cabms(null, array(), 'agent-a-test', $GLOBALS['agent_a_options']['base_api_url'], 'wrong-token', 'smart_home');
check(empty($result['success']) && $GLOBALS['agent_a_remote_calls'] === 0, 'mismatched token is denied before network access');
echo "Agent A security checks passed.\n";
