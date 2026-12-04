---
name: mobile-webview
description: >-
  Debug hybrid H5 / WebView pages inside iOS (WKWebView via WebInspector) and
  Android (WebView / Chrome via CDP) apps: discover inspectable pages, inspect
  Console logs and Network requests, query DOM selectors, and evaluate live
  JavaScript / JSBridge calls. Use when debugging H5 pages, JSBridge issues,
  white screens, or failed API calls inside a mobile WebView.
---

# Mobile Pilot WebView & Hybrid H5 Debugging

Diagnose and verify H5/WebView issues directly inside native iOS and Android shells.

## Procedure

1. **Discover active WebView pages**:
   - Call `webview_list` (filtered by `platform` or `deviceId` if known).
   - If no targets appear:
     - **Android**: Remind the user that debug builds must call `WebView.setWebContentsDebuggingEnabled(true)`.
     - **iOS physical**: Remind the user to enable `Settings -> Safari -> Advanced -> Web Inspector`, set `webView.isInspectable = true` (iOS 16.4+), and ensure `pymobiledevice3 tunneld` is running.
2. **Inspect runtime state**:
   - Call `webview_inspect` with the chosen `targetId` (and optional CSS `selector` such as `#app`, `.error`, or `button`) to retrieve Console logs, failed HTTP requests, and matching DOM snippets.
   - Because Android CDP Console logs also stream into `LogHub` (`source: "webview"`), call `log_query` to correlate JS console errors directly alongside native bridge logs on one timeline.
3. **Probe JS / JSBridge interactively**:
   - Call `webview_eval` to inspect `window` globals, bridge objects, cookies/localStorage, router state, or trigger test callbacks (async Promises are awaited automatically).
4. **Verify after fix**:
   - Reload the WebView (`webview_eval(expression: "location.reload()")`) or re-trigger the native deep link via `app_deeplink`, then confirm zero console/network errors via `webview_inspect`.
