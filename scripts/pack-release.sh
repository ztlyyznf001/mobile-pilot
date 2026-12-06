#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -e "console.log(JSON.parse(require('node:fs').readFileSync('${REPO_ROOT}/plugin.json','utf8')).version)")"
OUT_ROOT="${REPO_ROOT}/dist-release"
STAGE_DIR="${OUT_ROOT}/mobile-pilot"
ARCHIVE_PATH="${OUT_ROOT}/mobile-pilot-v${VERSION}.tar.gz"

echo "==> Packing Mobile Pilot v${VERSION}"

if [ ! -f "${REPO_ROOT}/bundle/server.mjs" ] || [ ! -f "${REPO_ROOT}/bundle/workbench.html" ]; then
  (cd "${REPO_ROOT}" && npm run build && npm run bundle)
fi

rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}"

bash "${REPO_ROOT}/scripts/install-antigravity.sh" "${STAGE_DIR}"

node "${REPO_ROOT}/scripts/validate-plugin.mjs" "${STAGE_DIR}"

rm -f "${ARCHIVE_PATH}"
tar -czf "${ARCHIVE_PATH}" -C "${OUT_ROOT}" mobile-pilot

SIZE="$(du -h "${ARCHIVE_PATH}" | awk '{print $1}')"
echo "==> Release archive ready: ${ARCHIVE_PATH} (${SIZE})"
