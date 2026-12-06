#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DEST="${1:-${HOME}/.gemini/config/plugins/mobile-pilot}"

echo "==> Installing Mobile Pilot Antigravity plugin (self-contained bundle)"
echo "    Source: ${REPO_ROOT}"
echo "    Target: ${PLUGIN_DEST}"

if [ ! -f "${REPO_ROOT}/bundle/server.mjs" ] || [ ! -f "${REPO_ROOT}/bundle/workbench.html" ]; then
  echo "==> Building workspace and self-contained bundle..."
  (cd "${REPO_ROOT}" && npm run build && npm run bundle)
fi

chmod +x "${REPO_ROOT}/bin/mobile-pilot-mcp.sh"

mkdir -p "${PLUGIN_DEST}/bin" "${PLUGIN_DEST}/bundle"
cp "${REPO_ROOT}/plugin.json" "${PLUGIN_DEST}/plugin.json"
cp "${REPO_ROOT}/mcp_config.json" "${PLUGIN_DEST}/mcp_config.json"
cp "${REPO_ROOT}/README.md" "${PLUGIN_DEST}/README.md"
cp "${REPO_ROOT}/LICENSE" "${PLUGIN_DEST}/LICENSE" 2>/dev/null || true

rm -rf \
  "${PLUGIN_DEST}/bin" \
  "${PLUGIN_DEST}/bundle" \
  "${PLUGIN_DEST}/assets" \
  "${PLUGIN_DEST}/rules" \
  "${PLUGIN_DEST}/skills" \
  "${PLUGIN_DEST}/agents" \
  "${PLUGIN_DEST}/ios-sidecar"

mkdir -p "${PLUGIN_DEST}/bin" "${PLUGIN_DEST}/bundle" "${PLUGIN_DEST}/ios-sidecar"
cp "${REPO_ROOT}/bin/mobile-pilot-mcp.sh" "${PLUGIN_DEST}/bin/mobile-pilot-mcp.sh"
chmod +x "${PLUGIN_DEST}/bin/mobile-pilot-mcp.sh"

cp "${REPO_ROOT}/bundle/server.mjs" "${PLUGIN_DEST}/bundle/server.mjs"
cp "${REPO_ROOT}/bundle/workbench.html" "${PLUGIN_DEST}/bundle/workbench.html"

cp -R "${REPO_ROOT}/assets" "${PLUGIN_DEST}/assets"
cp -R "${REPO_ROOT}/rules" "${PLUGIN_DEST}/rules"
cp -R "${REPO_ROOT}/skills" "${PLUGIN_DEST}/skills"
cp -R "${REPO_ROOT}/agents" "${PLUGIN_DEST}/agents"

# Copy Python iOS sidecar cleanly (without dev .venv or __pycache__)
cp "${REPO_ROOT}/packages/ios-sidecar/pyproject.toml" "${PLUGIN_DEST}/ios-sidecar/pyproject.toml"
cp -R "${REPO_ROOT}/packages/ios-sidecar/mobile_pilot_ios" "${PLUGIN_DEST}/ios-sidecar/mobile_pilot_ios"
find "${PLUGIN_DEST}/ios-sidecar" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
find "${PLUGIN_DEST}/ios-sidecar" -type f -name "*.pyc" -delete 2>/dev/null || true

echo "==> Installed self-contained plugin to ${PLUGIN_DEST}"
echo "    Zero node_modules required. Run 'mobile-doctor' or open the Mobile Pilot Workbench."
