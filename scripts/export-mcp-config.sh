#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_PATH="${REPO_ROOT}/packages/mcp-server/bin/mobile-pilot-mcp.sh"
DATA_DIR="${HOME}/.mobile-pilot/data"

cat <<EOF
{
  "mcpServers": {
    "mobile-pilot": {
      "command": "bash",
      "args": [
        "${BIN_PATH}",
        "--data-dir=${DATA_DIR}"
      ]
    }
  }
}
EOF
