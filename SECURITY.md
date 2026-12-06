# Security Policy

## Scope & Safety Model

Mobile Pilot operates directly against local developer workstations, connected physical iOS/Android devices, simulators, and emulators. By design, it enforces the following safety boundaries:

- **Project-Scoped Package Guardrails**: Destructive actions (`uninstall`, `clear_data`) and cross-package lifecycle operations are verified against the active workspace's detected `bundleId` / `applicationId`. System packages (`com.apple.*`, `com.android.*`, `com.google.android.*`) are blocked.
- **Strictly Read-Only SQLite Inspection**: `sandbox_sqlite` only permits `SELECT`, `PRAGMA table_info`, schema inspection, and read-only table listing.
- **Local-Only Sidecar & Proxy**: The Python `ios-sidecar` communicates strictly over stdio JSON-RPC; the embedded `net_mock` proxy binds exclusively to `127.0.0.1` and automatically restores Android `adb reverse` / `http_proxy` settings on stop or process exit.
- **No Telemetry or Remote Upload**: Screenshots, crash logs, UI trees, and sandbox extracts remain strictly on the local machine under the configured `--data-dir` (`${PLUGIN_DATA}`).

## Reporting a Vulnerability

If you discover a security issue (such as command injection, guardrail bypass, unintended file disclosure, or unsafe privilege escalation), please **do not** open a public GitHub issue with exploit details.

Instead, report it privately via [GitHub Security Advisories](https://github.com/ztlyyznf001/mobile-pilot/security/advisories/new). Include:
- Affected version and OS/device setup
- Clear reproduction steps or proof-of-concept
- Potential impact and any suggested mitigation

We will acknowledge receipt promptly and coordinate a fix before public disclosure.
