---
name: mobile-doctor
description: >-
  Diagnose and set up the local iOS and Android real-device debugging environment
  (Xcode, devicectl, Apple signing identities, pymobiledevice3 sidecar, iOS 17+
  RSD tunneld, adb, wireless debugging, scrcpy, JDK). Use when setting up
  Mobile Pilot for the first time, or when a physical phone fails to connect,
  stream logs, or capture screenshots.
---

# Mobile Pilot Environment Doctor

Run a structured health check of both iOS and Android physical-device toolchains and guide the user through any missing one-time setup steps.

## Procedure

1. Call the `device_doctor` MCP tool to collect toolchain checks and currently detected devices.
2. Summarize results in a compact status table grouped by **iOS**, **iOS Python Sidecar**, **Android**, and **Connected Devices**.
3. For any item with status `error` or `warn`, surface the exact `fixCommand` / `fixHint` returned by `device_doctor`:
   - **Missing `pymobiledevice3` in sidecar (`sidecar.python`)**:
     Present the exact `fixCommand` reported by `device_doctor` (which installs into the writable plugin data venv via `uv sync` without modifying a read-only plugin directory). If PyPI is slow on the user's network, note that they can prepend `UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple` or their preferred mirror.
   - **iOS 17+ RSD Tunnel (`sidecar.tunneld`) not running**:
     Explain that iOS 17+ physical-device live syslog, screenshots, GPS simulation, and WebInspector require a local privileged tunnel started once per reboot using the exact `fixCommand` returned by `device_doctor` (`sudo "<venv>/bin/pymobiledevice3" remote tunneld`).
     Note that basic `xcodebuild`, `devicectl` install/launch, and iOS Simulators still work without `tunneld`.
   - **iOS Developer Mode disabled or device untrusted**:
     Guide user: Settings -> Privacy & Security -> Developer Mode -> On, then unlock and tap Trust on the Mac prompt.
   - **Android device `unauthorized`**:
     Ask user to unlock phone and accept the "Allow USB debugging" RSA prompt (check "Always allow from this computer").
   - **Android Wireless Debugging**:
     Ask for the pairing `IP:PORT` + 6-digit code and call `device_connect` with `action: "android_wifi_pair"`, followed by `action: "android_wifi_connect"`.
4. After applying any fix, re-run `device_doctor` (or `device_list`) to verify the device is healthy and ready.
