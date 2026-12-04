import React, { useCallback, useEffect, useRef, useState } from "react";
import { WorkbenchBridge } from "./host-bridge";
import { LogsPanel } from "./panels/LogsPanel";
import { SandboxPanel } from "./panels/SandboxPanel";
import { ScreenPanel } from "./panels/ScreenPanel";
import { WebViewPanel } from "./panels/WebViewPanel";
import type {
  DeviceItem,
  HostCaps,
  ScreenFrameData,
  WorkbenchInitData,
  WorkbenchPrefs,
} from "./types";

type TabKey = "screen" | "logs" | "webview" | "sandbox";

export const App: React.FC = () => {
  const [devices, setDevices] = useState<DeviceItem[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [workspaceRoot, setWorkspaceRoot] = useState<string>("");
  const [bundleId, setBundleId] = useState<string>("");
  const [tab, setTab] = useState<TabKey>("screen");
  const [caps, setCaps] = useState<HostCaps>({
    canMessage: false,
    canUpdateContext: false,
    canServerTools: false,
  });
  const [frame, setFrame] = useState<ScreenFrameData | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [darkAppearance, setDarkAppearance] = useState(false);
  const [deeplinkUrl, setDeeplinkUrl] = useState("");
  const [toast, setToast] = useState<string>("");

  const applyInitData = useCallback((data: WorkbenchInitData) => {
    setDevices(data.devices ?? []);
    const p: WorkbenchPrefs = data.prefs ?? {};
    const resolvedId =
      p.selectedDeviceId && data.devices.some((d) => d.id === p.selectedDeviceId)
        ? p.selectedDeviceId
        : data.devices[0]?.id ?? "";
    setSelectedDeviceId(resolvedId);
    if (p.workspaceRoot) setWorkspaceRoot(p.workspaceRoot);
    if (p.bundleId) setBundleId(p.bundleId);
    else if (data.detectedProject?.ios?.defaultBundleId) {
      setBundleId(data.detectedProject.ios.defaultBundleId);
    } else if (data.detectedProject?.android?.defaultApplicationId) {
      setBundleId(data.detectedProject.android.defaultApplicationId);
    }
    if (p.activeTab) setTab(p.activeTab);
  }, []);

  const bridgeRef = useRef<WorkbenchBridge | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = new WorkbenchBridge(applyInitData);
  }
  const bridge = bridgeRef.current;

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  const refreshDevices = useCallback(async () => {
    const data = await bridge.callServerTool<WorkbenchInitData>("app_workbench_state", {
      workspaceRoot: workspaceRoot || undefined,
    });
    applyInitData(data);
  }, [bridge, workspaceRoot, applyInitData]);

  useEffect(() => {
    let mounted = true;
    void bridge.connect().then((hostCaps) => {
      if (!mounted) return;
      setCaps(hostCaps);
      if (hostCaps.canServerTools) {
        void bridge
          .callServerTool<WorkbenchInitData>("app_workbench_state", {})
          .then((data) => {
            if (mounted && data.devices) applyInitData(data);
          })
          .catch(() => {});
      }
    });
    return () => {
      mounted = false;
    };
  }, [bridge, applyInitData]);

  const activeDevice = devices.find((d) => d.id === selectedDeviceId) ?? devices[0];

  const refreshFrame = useCallback(async () => {
    if (!activeDevice) return;
    setFrameLoading(true);
    try {
      const data = await bridge.callServerTool<ScreenFrameData>("app_screen_frame", {
        deviceId: activeDevice.id,
        maxDimension: 720,
      });
      setFrame(data);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    } finally {
      setFrameLoading(false);
    }
  }, [activeDevice, bridge, notify]);

  const persistPrefs = useCallback(
    (patch: Partial<WorkbenchPrefs>) => {
      void bridge.callServerTool("app_save_prefs", patch).catch(() => {});
    },
    [bridge],
  );

  const handleSelectDevice = (id: string) => {
    setSelectedDeviceId(id);
    setFrame(null);
    persistPrefs({ selectedDeviceId: id });
  };

  const handleSelectTab = (next: TabKey) => {
    setTab(next);
    persistPrefs({ activeTab: next });
  };

  const handleOpenDeeplink = async () => {
    if (!activeDevice || !deeplinkUrl.trim()) return;
    const res = await bridge.callServerTool<{ message?: string }>("app_action", {
      kind: "deeplink",
      deviceId: activeDevice.id,
      bundleId: bundleId || undefined,
      url: deeplinkUrl.trim(),
    });
    notify(res.message ?? "Deep link dispatched");
  };

  const handleRestartApp = async () => {
    if (!activeDevice) return;
    const res = await bridge.callServerTool<{ message?: string }>("app_action", {
      kind: "restart",
      deviceId: activeDevice.id,
      bundleId: bundleId || undefined,
      workspaceRoot: workspaceRoot || undefined,
    });
    notify(res.message ?? "Restarted app");
  };

  const handleToggleAppearance = async () => {
    if (!activeDevice) return;
    const nextDark = !darkAppearance;
    const res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
      kind: nextDark ? "appearance_dark" : "appearance_light",
      deviceId: activeDevice.id,
    });
    if (res.success) setDarkAppearance(nextDark);
    notify(res.message ?? `Switched to ${nextDark ? "dark" : "light"} mode`);
  };

  return (
    <div className="mp-shell">
      <div className="mp-header">
        <div className="mp-row">
          <span className="mp-brand">
            <span
              className={`mp-dot ${
                activeDevice?.state === "connected" || activeDevice?.state === "booted"
                  ? "ok"
                  : activeDevice
                    ? "warn"
                    : ""
              }`}
            />
            Mobile Pilot
          </span>
          <select
            className="mp-select mp-grow"
            value={activeDevice?.id ?? ""}
            onChange={(e) => handleSelectDevice(e.target.value)}
          >
            {devices.length === 0 ? (
              <option value="">No connected devices</option>
            ) : (
              devices.map((d) => (
                <option key={d.id} value={d.id}>
                  [{d.platform.toUpperCase()} {d.kind === "physical" ? "Real" : "Sim"}] {d.name}{" "}
                  {d.osVersion ? `(${d.osVersion})` : ""}
                </option>
              ))
            )}
          </select>
          <button className="mp-btn" onClick={() => void refreshDevices()}>
            ↻
          </button>
          <button
            className={`mp-btn ${showConfig ? "active" : ""}`}
            onClick={() => setShowConfig((v) => !v)}
          >
            Config
          </button>
        </div>

        <div className="mp-row">
          {activeDevice && (
            <span className={`mp-badge ${activeDevice.platform}`}>
              {activeDevice.platform} / {activeDevice.kind}
            </span>
          )}
          <input
            className="mp-input mp-grow"
            placeholder="Deep link URL (myapp://...)"
            value={deeplinkUrl}
            onChange={(e) => setDeeplinkUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleOpenDeeplink();
            }}
          />
          <button className="mp-btn" disabled={!activeDevice || !deeplinkUrl.trim()} onClick={() => void handleOpenDeeplink()}>
            Open URL
          </button>
          <button className="mp-btn" disabled={!activeDevice} onClick={() => void handleRestartApp()}>
            Restart App
          </button>
          <button
            className="mp-btn"
            disabled={!activeDevice}
            title="Toggle Device Dark / Light Appearance"
            onClick={() => void handleToggleAppearance()}
          >
            {darkAppearance ? "☀ Light" : "☾ Dark"}
          </button>
        </div>

        {showConfig && (
          <div className="mp-row" style={{ paddingTop: 4 }}>
            <input
              className="mp-input mp-grow"
              placeholder="Workspace root (/path/to/project)"
              value={workspaceRoot}
              onChange={(e) => setWorkspaceRoot(e.target.value)}
            />
            <input
              className="mp-input mp-grow"
              placeholder="Bundle / Application ID"
              value={bundleId}
              onChange={(e) => setBundleId(e.target.value)}
            />
            <button
              className="mp-btn primary"
              onClick={() => {
                persistPrefs({ workspaceRoot, bundleId });
                void refreshDevices();
                notify("Saved workbench target config");
              }}
            >
              Save
            </button>
          </div>
        )}
      </div>

      <div className="mp-tabs">
        {(
          [
            ["screen", "Screen & UI"],
            ["logs", "Logs & Crash"],
            ["webview", "WebView"],
            ["sandbox", "Sandbox & DB"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            className={`mp-tab ${tab === key ? "active" : ""}`}
            onClick={() => handleSelectTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="mp-body">
        {toast && (
          <div className="mp-toast">
            <span>{toast}</span>
            <button className="mp-btn" onClick={() => setToast("")}>
              ×
            </button>
          </div>
        )}

        {!activeDevice ? (
          <div className="mp-card" style={{ padding: 20, textAlign: "center" }}>
            <p style={{ margin: "0 0 8px" }}>No active iOS/Android device or simulator detected.</p>
            <p className="mp-muted" style={{ margin: 0 }}>
              Connect a physical device via USB/Wi-Fi or boot an iOS Simulator / Android Emulator,
              then click ↻ to refresh.
            </p>
          </div>
        ) : tab === "screen" ? (
          <ScreenPanel
            bridge={bridge}
            device={activeDevice}
            caps={caps}
            frame={frame}
            loading={frameLoading}
            onRefreshFrame={refreshFrame}
            onNotify={notify}
          />
        ) : tab === "logs" ? (
          <LogsPanel
            bridge={bridge}
            device={activeDevice}
            workspaceRoot={workspaceRoot || undefined}
            bundleId={bundleId || undefined}
            caps={caps}
            onNotify={notify}
          />
        ) : tab === "webview" ? (
          <WebViewPanel bridge={bridge} device={activeDevice} caps={caps} onNotify={notify} />
        ) : (
          <SandboxPanel
            bridge={bridge}
            device={activeDevice}
            bundleId={bundleId || undefined}
            workspaceRoot={workspaceRoot || undefined}
            caps={caps}
            onNotify={notify}
          />
        )}
      </div>
    </div>
  );
};
