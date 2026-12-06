#!/usr/bin/env bash
set -euo pipefail

# Resolve real plugin/repo root even when invoked through a symlink
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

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

export MOBILE_PILOT_PLUGIN_ROOT="$PLUGIN_ROOT"
export MOBILE_PILOT_REPO_ROOT="$PLUGIN_ROOT"

if [ -f "$PLUGIN_ROOT/bundle/workbench.html" ] && [ -z "${MOBILE_PILOT_APP_HTML:-}" ]; then
  export MOBILE_PILOT_APP_HTML="$PLUGIN_ROOT/bundle/workbench.html"
fi

if [ -z "${MOBILE_PILOT_SIDECAR_DIR:-}" ]; then
  if [ -d "$PLUGIN_ROOT/ios-sidecar/mobile_pilot_ios" ]; then
    export MOBILE_PILOT_SIDECAR_DIR="$PLUGIN_ROOT/ios-sidecar"
  elif [ -d "$PLUGIN_ROOT/packages/ios-sidecar/mobile_pilot_ios" ]; then
    export MOBILE_PILOT_SIDECAR_DIR="$PLUGIN_ROOT/packages/ios-sidecar"
  fi
fi

# Prefer self-contained zero-dependency bundle; fall back to local dev build output
if [ -f "$PLUGIN_ROOT/bundle/server.mjs" ]; then
  exec "$NODE_BIN" "$PLUGIN_ROOT/bundle/server.mjs" "$@"
elif [ -f "$PLUGIN_ROOT/packages/mcp-server/dist/index.js" ]; then
  exec "$NODE_BIN" "$PLUGIN_ROOT/packages/mcp-server/dist/index.js" "$@"
else
  echo "mobile-pilot-mcp error: server bundle not found under $PLUGIN_ROOT (run npm run build && npm run bundle)." >&2
  exit 1
fi
