#!/usr/bin/env bash
set -euo pipefail

# Resolve real directory even when invoked via symlink (e.g., ~/.gemini/config/plugins/mobile-pilot)
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
SERVER_PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SERVER_PKG_DIR/../.." && pwd)"

# Enrich PATH for GUI / Antigravity host environments where Homebrew & SDK paths are omitted
EXTRA_PATHS=(
  "/opt/homebrew/bin"
  "/opt/homebrew/sbin"
  "/usr/local/bin"
  "$HOME/.local/bin"
  "$HOME/.volta/bin"
  "$HOME/.fnm/current/bin"
  "$HOME/Library/Android/sdk/platform-tools"
  "$HOME/Library/Android/sdk/emulator"
  "$HOME/Library/Android/sdk/cmdline-tools/latest/bin"
)

if [ -n "${ANDROID_HOME:-}" ]; then
  EXTRA_PATHS+=("$ANDROID_HOME/platform-tools" "$ANDROID_HOME/emulator")
fi
if [ -n "${ANDROID_SDK_ROOT:-}" ]; then
  EXTRA_PATHS+=("$ANDROID_SDK_ROOT/platform-tools" "$ANDROID_SDK_ROOT/emulator")
fi

for p in "${EXTRA_PATHS[@]}"; do
  if [ -d "$p" ] && [[ ":$PATH:" != *":$p:"* ]]; then
    PATH="$p:$PATH"
  fi
done
export PATH

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node"; do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "mobile-pilot-mcp error: Node.js (>=20) not found in PATH ($PATH)" >&2
  exit 1
fi

export MOBILE_PILOT_PLUGIN_ROOT="$REPO_ROOT"
export MOBILE_PILOT_REPO_ROOT="$REPO_ROOT"
exec "$NODE_BIN" "$SERVER_PKG_DIR/dist/index.js" "$@"
