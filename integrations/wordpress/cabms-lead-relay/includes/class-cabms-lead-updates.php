<?php
/**
 * Optional, administrator-initiated CABMS Connect update notices from GitHub Releases.
 */

if (!defined('ABSPATH')) {
    exit;
}

class CABMS_Lead_Relay_Updates {
    const REPOSITORY = 'PixelsWorker/CABMS';
    const RELEASE_ASSET = 'cabms-connect.zip';

    private $enabled;
    private $channel;
    private $plugin_file;
    private $version;
    private $requester;

    public function __construct($enabled = null, $channel = null, $requester = null, $plugin_file = null, $version = null) {
        $this->enabled = $enabled === null
            ? (defined('CABMS_CONNECT_GITHUB_UPDATES_ENABLED') && CABMS_CONNECT_GITHUB_UPDATES_ENABLED === true)
            : $enabled === true;
        $configured_channel = $channel === null
            ? (defined('CABMS_CONNECT_UPDATE_CHANNEL') ? CABMS_CONNECT_UPDATE_CHANNEL : 'stable')
            : $channel;
        $this->channel = $configured_channel === 'development' ? 'development' : 'stable';
        $this->plugin_file = $plugin_file !== null
            ? $plugin_file
            : plugin_basename(CABMS_LEAD_RELAY_PATH . 'cabms-lead-relay.php');
        $this->version = $version !== null ? $version : CABMS_LEAD_RELAY_VERSION;
        $this->requester = is_callable($requester) ? $requester : null;
    }

    public static function init() {
        $updates = new self();
        add_filter('pre_set_site_transient_update_plugins', array($updates, 'filter_update_transient'));
        // Update notices are manual-only. WordPress automatic plugin updates stay disabled.
        add_filter('auto_update_plugin', array($updates, 'disable_automatic_update'), 10, 2);
    }

    public function disable_automatic_update($update, $item) {
        if (is_object($item) && isset($item->plugin) && $item->plugin === $this->plugin_file) {
            return false;
        }
        return $update;
    }

    public function filter_update_transient($transient) {
        if (!$this->enabled || !is_object($transient) || !isset($transient->response) || !is_array($transient->response)) {
            return $transient;
        }

        $release = $this->get_release();
        if (!$release || version_compare($release['version'], $this->version, '<=')) {
            return $transient;
        }

        $transient->response[$this->plugin_file] = (object) array(
            'slug' => 'cabms-lead-relay',
            'plugin' => $this->plugin_file,
            'new_version' => $release['version'],
            'url' => $release['release_url'],
            'package' => $release['package_url'],
        );
        return $transient;
    }

    private function get_release() {
        $cache_key = 'cabms_connect_release_' . $this->channel . '_v1';
        $cached = get_site_transient($cache_key);
        if (is_array($cached) && isset($cached['version'], $cached['release_url'], $cached['package_url'])) {
            return $cached;
        }

        $endpoint = $this->channel === 'development'
            ? 'https://api.github.com/repos/' . self::REPOSITORY . '/releases?per_page=10'
            : 'https://api.github.com/repos/' . self::REPOSITORY . '/releases/latest';
        $response = $this->requester
            ? call_user_func($this->requester, $endpoint)
            : wp_remote_get($endpoint, array(
                'timeout' => 4,
                'redirection' => 0,
                'headers' => array(
                    'Accept' => 'application/vnd.github+json',
                    'User-Agent' => 'CABMS-Connect-WordPress-Update-Checker',
                    'X-GitHub-Api-Version' => '2022-11-28',
                ),
            ));

        if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
            return false;
        }
        $decoded = json_decode(wp_remote_retrieve_body($response), true);
        if (!is_array($decoded)) {
            return false;
        }
        $releases = isset($decoded['tag_name']) ? array($decoded) : $decoded;
        foreach ($releases as $release) {
            $valid = $this->validate_release($release);
            if ($valid) {
                set_site_transient($cache_key, $valid, 21600);
                return $valid;
            }
        }
        return false;
    }

    private function validate_release($release) {
        if (!is_array($release) || !empty($release['draft']) ||
            ($this->channel === 'stable' && !empty($release['prerelease'])) ||
            !isset($release['tag_name'], $release['html_url'], $release['assets']) ||
            !is_string($release['tag_name']) || !is_string($release['html_url']) || !is_array($release['assets'])) {
            return false;
        }

        if (!preg_match('/^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/', $release['tag_name'], $matches)) {
            return false;
        }
        $version = $matches[1];
        $tag = rawurlencode($release['tag_name']);
        $expected_release_url = 'https://github.com/' . self::REPOSITORY . '/releases/tag/' . $tag;
        if ($release['html_url'] !== $expected_release_url) {
            return false;
        }

        $expected_package_url = 'https://github.com/' . self::REPOSITORY . '/releases/download/' . $tag . '/' . self::RELEASE_ASSET;
        foreach ($release['assets'] as $asset) {
            if (is_array($asset) && isset($asset['name'], $asset['browser_download_url']) &&
                $asset['name'] === self::RELEASE_ASSET && $asset['browser_download_url'] === $expected_package_url) {
                return array(
                    'version' => $version,
                    'release_url' => $expected_release_url,
                    'package_url' => $expected_package_url,
                );
            }
        }
        return false;
    }
}
