#!/usr/bin/env bash
# Build a verified, installable CABMS Lead Relay archive.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "${SCRIPT_DIR}/../cabms-lead-relay" && pwd)"
PLUGIN_NAME="cabms-lead-relay"
OUTPUT="${1:-${SCRIPT_DIR}/../cabms-lead-relay.zip}"

# Normalize the extension before the overwrite check, so `release` and
# `release.zip` cannot address different guard paths.
BASE="${OUTPUT##*/}"
if [[ "$BASE" == *.* ]]; then
    EXT="${BASE##*.}"
    if [[ "${EXT,,}" != "zip" ]]; then
        echo "ERROR: Output must have a .zip extension: ${OUTPUT}" >&2
        exit 2
    fi
    OUTPUT="${OUTPUT%.*}.zip"
else
    OUTPUT="${OUTPUT}.zip"
fi

if [[ ! -d "$PLUGIN_DIR" || ! -f "$PLUGIN_DIR/cabms-lead-relay.php" ]]; then
    echo "ERROR: Plugin source is incomplete: ${PLUGIN_DIR}" >&2
    exit 1
fi
mkdir -p "$(dirname "$OUTPUT")"
OUTPUT="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"
TMP="${OUTPUT}.tmp.$$"
INVENTORY="${OUTPUT}.inventory.tmp.$$"
CHECKSUM="${OUTPUT}.sha256"
CHECKSUM_TMP="${CHECKSUM}.tmp.$$"
INVENTORY_FINAL="${OUTPUT}.inventory"
if [[ -e "$OUTPUT" || -L "$OUTPUT" || -e "$CHECKSUM" || -L "$CHECKSUM" || -e "$INVENTORY_FINAL" || -L "$INVENTORY_FINAL" ]]; then
    echo "ERROR: Output or its evidence sidecars already exist; choose a fresh output path: ${OUTPUT}" >&2
    exit 1
fi
cleanup() { rm -f -- "$TMP" "$INVENTORY" "$CHECKSUM_TMP"; }
trap cleanup EXIT

echo "=== CABMS Connect Plugin Packaging ==="
echo "Plugin source: ${PLUGIN_DIR}"
echo "Output: ${OUTPUT}"
cd "$(dirname "$PLUGIN_DIR")"
zip -r "$TMP" "$PLUGIN_NAME" \
    -x '*/\.*' '*/.git/*' '*/.git/**' '*/__pycache__/*' '*/node_modules/*' \
    '*.log' '*.sql' '*.env' '*.env.*' '*/wp-config*' \
    '*/credentials*' '*/*credential*' '*/secret*' '*/*secret*' \
    '*/config.php' '*/config.*.php' '*/evidence/*' '*/evidence/**' \
    "$PLUGIN_NAME/tests/*" "$PLUGIN_NAME/docker/*" \
    "$PLUGIN_NAME/scripts/*" "$PLUGIN_NAME/docs/*" \
    "$PLUGIN_NAME/config.example.php" > /dev/null

# Check archive integrity and verify that the ZIP contains only this plugin's
# tree and none of the forbidden local-only content.
unzip -t "$TMP" >/dev/null
unzip -Z1 "$TMP" > "$INVENTORY"
if [[ ! -s "$INVENTORY" ]] || ! awk -F/ -v root="$PLUGIN_NAME" '
    $1 != root { bad=1 }
    /(^|\/)(\.git|tests|docker|scripts|docs|evidence)(\/|$)/ { bad=1 }
    /(^|\/)(credentials[^/]*|[^/]*credential[^/]*|secret[^/]*|[^/]*secret[^/]*|config\.php|config\.[^/]*\.php|wp-config[^/]*)$/ { bad=1 }
    /(^|\/)(\.env([^/]*)?|wp-config[^/]*|[^/]*\.log|[^/]*\.sql)$/ { bad=1 }
    END { exit bad }
' "$INVENTORY"; then
    echo "ERROR: Archive inventory contains forbidden or unexpected entries" >&2
    cat "$INVENTORY" >&2
    exit 1
fi

if [[ -e "$OUTPUT" || -L "$OUTPUT" || -e "$CHECKSUM" || -L "$CHECKSUM" || -e "$INVENTORY_FINAL" || -L "$INVENTORY_FINAL" ]]; then
    echo "ERROR: Output or its evidence sidecars appeared during packaging; refusing to replace: ${OUTPUT}" >&2
    exit 1
fi
HASH="$(sha256sum "$TMP" | awk '{print $1}')"
printf '%s  %s\n' "$HASH" "$OUTPUT" > "$CHECKSUM_TMP"
mv -- "$TMP" "$OUTPUT"
mv -- "$INVENTORY" "$INVENTORY_FINAL"
mv -- "$CHECKSUM_TMP" "$CHECKSUM"
echo "Archive verified: ${OUTPUT}"
echo "Inventory: ${INVENTORY_FINAL}"
cat "$CHECKSUM"
