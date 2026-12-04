#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DEST="${HOME}/.gemini/config/plugins/mobile-pilot"

echo "==> Installing Mobile Pilot Antigravity plugin"
echo "    Source: ${REPO_ROOT}"
echo "    Target: ${PLUGIN_DEST}"

if [ ! -f "${REPO_ROOT}/packages/mcp-server/dist/index.js" ]; then
  echo "==> Building workspace..."
  (cd "${REPO_ROOT}" && npm run build)
fi

chmod +x "${REPO_ROOT}/packages/mcp-server/bin/mobile-pilot-mcp.sh"

mkdir -p "${PLUGIN_DEST}/bin"
cp "${REPO_ROOT}/plugin/plugin.json" "${PLUGIN_DEST}/plugin.json"
cp "${REPO_ROOT}/plugin/mcp_config.json" "${PLUGIN_DEST}/mcp_config.json"

rm -rf "${PLUGIN_DEST}/assets" "${PLUGIN_DEST}/rules" "${PLUGIN_DEST}/skills" "${PLUGIN_DEST}/agents"
cp -R "${REPO_ROOT}/plugin/assets" "${PLUGIN_DEST}/assets"
cp -R "${REPO_ROOT}/plugin/rules" "${PLUGIN_DEST}/rules"
cp -R "${REPO_ROOT}/plugin/skills" "${PLUGIN_DEST}/skills"
if [ -d "${REPO_ROOT}/plugin/agents" ]; then
  cp -R "${REPO_ROOT}/plugin/agents" "${PLUGIN_DEST}/agents"
fi

ln -sfn "${REPO_ROOT}/packages/mcp-server/bin/mobile-pilot-mcp.sh" "${PLUGIN_DEST}/bin/mobile-pilot-mcp.sh"

echo "==> Installed successfully to ${PLUGIN_DEST}"
echo "    Verify in Antigravity Customizations or run mobile-doctor."
