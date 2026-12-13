#!/usr/bin/env bash
#
# CABMS Connect v2.0.0 — Plugin ZIP Packaging Script
#
# Creates an installable plugin ZIP from the cabms-lead-relay directory.
# Excludes credentials, test configuration, logs, database dumps and evidence.
#
# Usage:
#   ./package-plugin.sh [output.zip]
#
# Output defaults to ../cabms-lead-relay.zip relative to this script.
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "${SCRIPT_DIR}/../cabms-lead-relay" && pwd)"
OUTPUT="${1:-${SCRIPT_DIR}/../cabms-lead-relay.zip}"
PLUGIN_NAME="cabms-lead-relay"

echo "=== CABMS Connect v2.0.0 Plugin Packaging ==="
echo "Plugin source: ${PLUGIN_DIR}"
echo "Output: ${OUTPUT}"

# Verify plugin directory exists
if [ ! -d "${PLUGIN_DIR}" ]; then
    echo "ERROR: Plugin directory not found: ${PLUGIN_DIR}" >&2
    exit 1
fi

# Verify main plugin file exists
if [ ! -f "${PLUGIN_DIR}/cabms-lead-relay.php" ]; then
    echo "ERROR: Main plugin file not found: ${PLUGIN_DIR}/cabms-lead-relay.php" >&2
    exit 1
fi

# Do not replace an earlier delivery artifact without an explicit new path.
if [ -e "${OUTPUT}" ]; then
    echo "ERROR: Output already exists; choose a fresh output path: ${OUTPUT}" >&2
    exit 1
fi
mkdir -p "$(dirname "${OUTPUT}")"
OUTPUT="$(cd "$(dirname "${OUTPUT}")" && pwd)/$(basename "${OUTPUT}")"

# Create a WordPress-installable ZIP with one top-level plugin directory.
cd "$(dirname "${PLUGIN_DIR}")"
zip -r "${OUTPUT}" "${PLUGIN_NAME}" \
    -x '*/\.*' \
    -x '*__pycache__*' \
    -x '*node_modules*' \
    -x '*.log' \
    -x '*.sql' \
    -x '*.env' \
    -x '*.env.*' \
    -x 'wp-config*' \
    -x "${PLUGIN_NAME}/tests/*" \
    -x "${PLUGIN_NAME}/docker/*" \
    -x "${PLUGIN_NAME}/scripts/*" \
    -x "${PLUGIN_NAME}/docs/*" \
    -x "${PLUGIN_NAME}/config.example.php" 2>&1 | tail -20

echo ""
echo "=== Package Complete ==="
echo "Output: ${OUTPUT}"
echo "SHA-256:"
sha256sum "${OUTPUT}"
echo ""
echo "File listing:"
unzip -l "${OUTPUT}"
