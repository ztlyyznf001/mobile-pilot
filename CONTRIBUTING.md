# Contributing to Mobile Pilot

Thank you for your interest in contributing to **Mobile Pilot**!

## Prerequisites

- **Node.js** `>= 20` and **npm** `>= 10`
- **Python** `>= 3.10` (optional `uv` for the iOS 17+ `pymobiledevice3` sidecar)
- **macOS + Xcode 15+** for iOS physical-device / Simulator testing
- **Android SDK Platform-Tools (`adb`)** for Android testing

## Development Setup

```bash
git clone https://github.com/ztlyyznf001/mobile-pilot.git
cd mobile-pilot

# Install workspace dependencies
npm install

# Build all TypeScript packages & single-file MCP App UI
npm run build

# Rebuild the self-contained zero-node_modules bundle/
npm run bundle

# Run strict plugin validation and automated tests
npm run validate
npm test
PYTHONPATH=packages/ios-sidecar python3 -m unittest discover -s packages/ios-sidecar/tests -v
```

## Installing Your Local Changes into Antigravity

```bash
npm run build && npm run bundle && npm run install:plugin
```

This stages a self-contained copy into `~/.gemini/config/plugins/mobile-pilot` matching the exact Marketplace distribution layout.

## Pull Request Checklist

1. **Regenerate `bundle/`** whenever you modify `packages/shared`, `packages/mcp-server`, or `packages/mcp-app`:
   ```bash
   npm run build && npm run bundle
   ```
2. **Pass strict validation & tests**:
   ```bash
   npm run typecheck && npm run validate && npm test
   ```
3. **Preserve Safety Guardrails**:
   - Keep `sandbox_sqlite` strictly read-only.
   - Never bypass project-scoped package guardrails or mutate system packages (`com.apple.*`, `com.android.*`).
   - Never hardcode personal user paths or credentials.
4. Add unit tests for new parsers, drivers, or services under `packages/mcp-server/tests/` or `packages/ios-sidecar/tests/`.
