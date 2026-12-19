<?php
/** Synthetic unit tests for the opt-in GitHub Release notice adapter. */

define('ABSPATH', __DIR__ . '/../cabms-lead-relay/');
define('CABMS_LEAD_RELAY_PATH', '/synthetic/cabms-lead-relay/');
define('CABMS_LEAD_RELAY_VERSION', '2.1.0-dev.20261214.2');
$GLOBALS['UPDATE_TEST_TRANSIENTS'] = array();
function plugin_basename($path) { return 'cabms-lead-relay/cabms-lead-relay.php'; }
function get_site_transient($key) { return $GLOBALS['UPDATE_TEST_TRANSIENTS'][$key] ?? false; }
function set_site_transient($key, $value, $expiration) { $GLOBALS['UPDATE_TEST_TRANSIENTS'][$key] = $value; return true; }
function is_wp_error($value) { return $value instanceof WP_Error; }
function wp_remote_retrieve_response_code($response) { return $response['response']['code'] ?? 0; }
function wp_remote_retrieve_body($response) { return $response['body'] ?? ''; }
class WP_Error {}

require_once __DIR__ . '/../cabms-lead-relay/includes/class-cabms-lead-updates.php';

$passed = 0;
$failed = 0;
function check_update($condition, $label) {
    global $passed, $failed;
    if ($condition) { $passed++; echo "PASS: {$label}\n"; }
    else { $failed++; fwrite(STDERR, "FAIL: {$label}\n"); }
}
function make_release($tag, $prerelease = false, $asset_url = null, $draft = false, $asset_name = null) {
    $encoded = rawurlencode($tag);
    $version = preg_replace('/^v/', '', $tag);
    $asset_name = $asset_name ?? ('CABMS-Connect-' . $version . '.zip');
    return array(
        'tag_name' => $tag,
        'draft' => $draft,
        'prerelease' => $prerelease,
        'html_url' => 'https://github.com/PixelsWorker/CABMS/releases/tag/' . $encoded,
        'assets' => array(array(
            'name' => $asset_name,
            'browser_download_url' => $asset_url ?? 'https://github.com/PixelsWorker/CABMS/releases/download/' . $encoded . '/' . $asset_name,
        )),
    );
}
function client_for($enabled, $channel, $payload, &$requests) {
    $requester = function ($url) use (&$requests, $payload) {
        $requests[] = $url;
        return array('response' => array('code' => 200), 'body' => json_encode($payload));
    };
    return new CABMS_Lead_Relay_Updates($enabled, $channel, $requester,
        'cabms-lead-relay/cabms-lead-relay.php', '2.1.0-dev.20261214.2');
}

$requests = array();
$input = (object) array('response' => array());
$default = new CABMS_Lead_Relay_Updates(null, null, function ($url) use (&$requests) {
    $requests[] = $url;
    return array('response' => array('code' => 200), 'body' => json_encode(make_release('v9.0.0')));
});
$output = $default->filter_update_transient($input);
check_update($output === $input && count($requests) === 0, 'production default is disabled without an explicit site constant');

$requests = array();
$disabled = client_for(false, 'stable', make_release('v9.0.0'), $requests);
$output = $disabled->filter_update_transient($input);
check_update($output === $input && count($requests) === 0, 'update notices are off by default and perform no network request');

$requests = array();
$stable = client_for(true, 'stable', make_release('v2.2.0'), $requests);
$output = $stable->filter_update_transient((object) array('response' => array()));
check_update(isset($output->response['cabms-lead-relay/cabms-lead-relay.php']), 'stable release creates a WordPress update notice');
check_update($output->response['cabms-lead-relay/cabms-lead-relay.php']->new_version === '2.2.0', 'stable release tag yields the expected version');
check_update($output->response['cabms-lead-relay/cabms-lead-relay.php']->package === 'https://github.com/PixelsWorker/CABMS/releases/download/v2.2.0/CABMS-Connect-2.2.0.zip', 'package URL uses the release-version asset name');
check_update($requests === array('https://api.github.com/repos/PixelsWorker/CABMS/releases/latest'), 'stable channel queries only GitHub latest stable release');

$requests = array();
unset($GLOBALS['UPDATE_TEST_TRANSIENTS']['cabms_connect_release_stable_v1']);
$prereleasePayload = make_release('v2.2.0-beta.1', true);
$stableAgainstPrerelease = client_for(true, 'stable', $prereleasePayload, $requests);
$output = $stableAgainstPrerelease->filter_update_transient((object) array('response' => array()));
check_update(empty($output->response), 'stable channel rejects prerelease release metadata');

$requests = array();
$devPayload = array(make_release('v2.2.0-draft', true, null, true), make_release('v2.2.0-dev.2', true));
$development = client_for(true, 'development', $devPayload, $requests);
$output = $development->filter_update_transient((object) array('response' => array()));
check_update(isset($output->response['cabms-lead-relay/cabms-lead-relay.php']) &&
    $output->response['cabms-lead-relay/cabms-lead-relay.php']->new_version === '2.2.0-dev.2',
    'opt-in development channel skips drafts and can notify a prerelease');
check_update($requests === array('https://api.github.com/repos/PixelsWorker/CABMS/releases?per_page=10'), 'development channel uses the fixed releases-list endpoint');

$requests = array();
unset($GLOBALS['UPDATE_TEST_TRANSIENTS']['cabms_connect_release_stable_v1']);
$wrongVersionAsset = make_release('v2.3.0', false, null, false, 'CABMS-Connect-2.2.0.zip');
$wrongVersion = client_for(true, 'stable', $wrongVersionAsset, $requests);
$output = $wrongVersion->filter_update_transient((object) array('response' => array()));
check_update(empty($output->response), 'asset filename must match the validated release version');

$requests = array();
unset($GLOBALS['UPDATE_TEST_TRANSIENTS']['cabms_connect_release_stable_v1']);
$badAsset = make_release('v2.3.0', false, 'https://attacker.invalid/cabms-connect.zip');
$bad = client_for(true, 'stable', $badAsset, $requests);
$output = $bad->filter_update_transient((object) array('response' => array()));
check_update(empty($output->response), 'untrusted release asset URLs are rejected');

$guard = new CABMS_Lead_Relay_Updates(false, 'stable', null,
    'cabms-lead-relay/cabms-lead-relay.php', '2.1.0-dev.20261214.2');
check_update($guard->disable_automatic_update(true, (object) array('plugin' => 'cabms-lead-relay/cabms-lead-relay.php')) === false,
    'CABMS Connect is never auto-updated by WordPress');
check_update($guard->disable_automatic_update(true, (object) array('plugin' => 'another-plugin/another.php')) === true,
    'other plugins keep their existing auto-update choice');

echo "SUMMARY: Passed {$passed}, Failed {$failed}\n";
exit($failed === 0 ? 0 : 1);
