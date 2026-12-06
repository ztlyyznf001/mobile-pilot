import React, { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchBridge } from "../host-bridge";
import type {
  DeviceItem,
  HostCaps,
  LiveActionItem,
  LiveFrameData,
  ScreenFrameData,
  UiElementItem,
} from "../types";

interface Props {
  bridge: WorkbenchBridge;
  device: DeviceItem;
  caps: HostCaps;
  frame: ScreenFrameData | null;
  loading: boolean;
  onRefreshFrame: () => Promise<void>;
  onNotify: (msg: string) => void;
}

interface ActiveRipple extends LiveActionItem {
  receivedAt: number;
}

interface DragState {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  startedAt: number;
}

const BACKEND_LABEL: Record<string, string> = {
  "wda-mjpeg": "WDA MJPEG",
  "wda-http": "WDA HTTP",
  "simctl-live": "Simctl",
  "adb-screencap": "ADB Live",
  "adb-screencap-png": "ADB PNG",
};

export const ScreenPanel: React.FC<Props> = ({
  bridge,
  device,
  caps,
  frame,
  loading,
  onRefreshFrame,
  onNotify,
}) => {
  const [mode, setMode] = useState<"interact" | "pick">("interact");
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [liveImageUrl, setLiveImageUrl] = useState<string | undefined>(frame?.imageDataUrl);
  const [liveCoordW, setLiveCoordW] = useState<number>(
    frame?.coordWidth ?? (device.platform === "ios" ? 393 : 1080),
  );
  const [liveCoordH, setLiveCoordH] = useState<number>(
    frame?.coordHeight ?? (device.platform === "ios" ? 852 : 2400),
  );
  const [liveBackend, setLiveBackend] = useState<string>("");
  const [liveFps, setLiveFps] = useState<number>(0);
  const [wdaActive, setWdaActive] = useState<boolean>(false);
  const [liveError, setLiveError] = useState<string>("");
  const [bootstrappingWda, setBootstrappingWda] = useState(false);

  const [ripples, setRipples] = useState<ActiveRipple[]>([]);
  const [latestAction, setLatestAction] = useState<ActiveRipple | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [selectedEl, setSelectedEl] = useState<UiElementItem | null>(null);
  const [inputText, setInputText] = useState("");
  const [busy, setBusy] = useState(false);

  const seqRef = useRef<number>(0);
  const actionSeqRef = useRef<number>(0);

  // Sync element tree snapshot updates into live coordinates / image fallback
  useEffect(() => {
    if (!frame) return;
    if (frame.coordWidth) setLiveCoordW(frame.coordWidth);
    if (frame.coordHeight) setLiveCoordH(frame.coordHeight);
    if (frame.imageDataUrl && !liveImageUrl) {
      setLiveImageUrl(frame.imageDataUrl);
    }
  }, [frame, liveImageUrl]);

  // Reset stream state when switching device
  useEffect(() => {
    seqRef.current = 0;
    actionSeqRef.current = 0;
    setLiveImageUrl(undefined);
    setLiveFps(0);
    setLiveBackend("");
    setLiveError("");
    setRipples([]);
    setLatestAction(null);
    setSelectedEl(null);
    setLiveCoordW(device.platform === "ios" ? 393 : 1080);
    setLiveCoordH(device.platform === "ios" ? 852 : 2400);
  }, [device.id, device.platform]);

  // Expire visual action ripples & HUD ticker cleanly
  useEffect(() => {
    if (ripples.length === 0 && !latestAction) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setRipples((prev) => prev.filter((r) => now - r.receivedAt < 1300));
      setLatestAction((prev) => (prev && now - prev.receivedAt < 3500 ? prev : null));
    }, 250);
    return () => window.clearInterval(timer);
  }, [ripples.length, latestAction]);

  // Real-time adaptive live streaming loop
  useEffect(() => {
    if (!liveEnabled || !caps.canServerTools) return;
    let cancelled = false;
    let timerId: number | undefined;

    const tick = async () => {
      if (cancelled) return;
      let nextDelay = 150;
      try {
        const res = await bridge.callServerTool<LiveFrameData>("app_live_frame", {
          deviceId: device.id,
          action: "poll",
          sinceSeq: seqRef.current || undefined,
          sinceActionSeq: actionSeqRef.current || undefined,
          maxDimension: 640,
        });
        if (cancelled) return;

        if (res.coordWidth) setLiveCoordW(res.coordWidth);
        if (res.coordHeight) setLiveCoordH(res.coordHeight);
        setLiveBackend(res.backend ?? "");
        setLiveFps(res.fps ?? 0);
        setWdaActive(Boolean(res.wdaActive));

        if (res.ok) {
          setLiveError("");
          if (!res.unchanged && res.imageDataUrl) {
            seqRef.current = res.seq;
            setLiveImageUrl(res.imageDataUrl);
          }
        } else if (res.error) {
          setLiveError(res.error);
        }

        if (res.recentActions && res.recentActions.length > 0) {
          actionSeqRef.current = res.lastActionSeq;
          const now = Date.now();
          const stamped: ActiveRipple[] = res.recentActions.map((a) => ({ ...a, receivedAt: now }));
          setRipples((prev) => [...prev.slice(-8), ...stamped]);
          setLatestAction(stamped[stamped.length - 1] ?? null);
        } else if (res.lastActionSeq > actionSeqRef.current) {
          actionSeqRef.current = res.lastActionSeq;
        }

        // Adapt polling pace to active stream backend and visibility
        if (document.hidden) {
          nextDelay = 1000;
        } else if (res.backend === "wda-mjpeg") {
          nextDelay = 65; // ~15 FPS smooth real-time video
        } else if (res.backend === "wda-http") {
          nextDelay = 90;
        } else if (res.backend?.startsWith("adb")) {
          nextDelay = 100;
        } else {
          nextDelay = 160;
        }
      } catch (err) {
        if (!cancelled) {
          setLiveError(err instanceof Error ? err.message : String(err));
          nextDelay = 800;
        }
      }

      if (!cancelled) {
        timerId = window.setTimeout(() => void tick(), nextDelay);
      }
    };

    void tick();

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      void bridge
        .callServerTool("app_live_frame", { deviceId: device.id, action: "stop" })
        .catch(() => {});
    };
  }, [liveEnabled, caps.canServerTools, bridge, device.id]);

  // Switch to Pick Element mode -> fetch clickable UI element boxes on demand
  const handleSelectMode = useCallback(
    (nextMode: "interact" | "pick") => {
      setMode(nextMode);
      if (nextMode === "pick") {
        void onRefreshFrame();
      }
    },
    [onRefreshFrame],
  );

  const toDeviceCoords = (
    e: React.PointerEvent<SVGSVGElement>,
  ): { x: number; y: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(liveCoordW, Math.round(((e.clientX - rect.left) / rect.width) * liveCoordW)));
    const y = Math.max(0, Math.min(liveCoordH, Math.round(((e.clientY - rect.top) / rect.height) * liveCoordH)));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (mode !== "interact" || busy) return;
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toDeviceCoords(e);
    setDrag({
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
      startedAt: Date.now(),
    });
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    const pt = toDeviceCoords(e);
    setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  };

  const handlePointerUp = async (e: React.PointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
    const endPt = toDeviceCoords(e);
    const startX = drag.startX;
    const startY = drag.startY;
    const elapsed = Date.now() - drag.startedAt;
    const dist = Math.hypot(endPt.x - startX, endPt.y - startY);
    setDrag(null);

    setBusy(true);
    try {
      let res: { success?: boolean; message?: string };
      if (dist > 14) {
        const dur = Math.min(Math.max(elapsed, 160), 650);
        res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
          kind: "swipe",
          deviceId: device.id,
          x: startX,
          y: startY,
          endX: endPt.x,
          endY: endPt.y,
          durationMs: dur,
        });
      } else if (elapsed >= 550) {
        res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
          kind: "long_press",
          deviceId: device.id,
          x: startX,
          y: startY,
          durationMs: Math.min(elapsed, 1500),
        });
      } else {
        res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
          kind: "tap",
          deviceId: device.id,
          x: startX,
          y: startY,
        });
      }
      if (!res.success && res.message) {
        onNotify(res.message);
      }
      if (!liveEnabled && res.success) {
        await new Promise((r) => setTimeout(r, 250));
        await onRefreshFrame();
      }
    } finally {
      setBusy(false);
    }
  };

  const runKeyOrSwipe = async (payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
        deviceId: device.id,
        ...payload,
      });
      if (!res.success || payload.kind === "type_text") {
        onNotify(res.message ?? "Action executed");
      }
      if (!liveEnabled && res.success) {
        await new Promise((r) => setTimeout(r, 250));
        await onRefreshFrame();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleBootstrapWda = async () => {
    setBootstrappingWda(true);
    onNotify("Starting iOS WebDriverAgent (unlocks 15 FPS MJPEG stream + direct touch)...");
    try {
      const res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
        kind: "ios_wda_bootstrap",
        deviceId: device.id,
      });
      onNotify(res.message ?? (res.success ? "WDA ready — upgrading to 15 FPS stream!" : "WDA start failed"));
      if (res.success) {
        setWdaActive(true);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBootstrappingWda(false);
    }
  };

  const handleAttachElement = async () => {
    if (!selectedEl || !frame) return;
    const summary = [
      `[Mobile Pilot Selected Element]`,
      `Device: ${device.name} (${device.platform}/${device.kind}, id=${device.id})`,
      frame.currentScreen ? `Screen: ${frame.currentScreen}` : null,
      `Element: #${selectedEl.id} [${selectedEl.role}]`,
      selectedEl.text ? `Text: "${selectedEl.text}"` : null,
      selectedEl.label ? `Label: "${selectedEl.label}"` : null,
      selectedEl.identifier ? `Identifier: ${selectedEl.identifier}` : null,
      `Bounds: x=${selectedEl.bounds.x}, y=${selectedEl.bounds.y}, w=${selectedEl.bounds.width}, h=${selectedEl.bounds.height}`,
      frame.screenshotPath ? `Screenshot: ${frame.screenshotPath}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const ok = await bridge.attachContext(summary);
    onNotify(ok ? "Attached element context to your next chat message" : "Context attach unavailable on this view");
  };

  const handleAskAboutElement = async () => {
    if (!selectedEl || !frame) return;
    const prompt = `Inspect this ${device.platform} UI element on ${device.name} (${frame.currentScreen ?? "active screen"}): #${selectedEl.id} [${selectedEl.role}] text="${selectedEl.text ?? selectedEl.label ?? ""}" id="${selectedEl.identifier ?? ""}" bounds=${JSON.stringify(selectedEl.bounds)}.`;
    const ok = await bridge.sendMessage(prompt);
    onNotify(ok ? "Sent element details to Agent" : "Messaging unavailable on this view");
  };

  const displayImage = liveImageUrl ?? frame?.imageDataUrl;
  const isFastStream = liveBackend === "wda-mjpeg" || liveBackend === "wda-http";
  const backendLabel = BACKEND_LABEL[liveBackend] ?? (liveBackend || "connecting");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {/* Live Stream & Mode Toolbar */}
      <div className="mp-row">
        <button
          className={`mp-live-pill ${!liveEnabled ? "paused" : isFastStream ? "fast" : ""}`}
          style={{ cursor: "pointer" }}
          title={liveEnabled ? "Pause real-time mirror" : "Resume real-time mirror"}
          onClick={() => setLiveEnabled((v) => !v)}
        >
          <span className="mp-live-dot" />
          {liveEnabled ? `LIVE · ${liveFps.toFixed(liveFps >= 10 ? 0 : 1)} fps · ${backendLabel}` : "PAUSED"}
        </button>

        <button
          className={`mp-btn ${mode === "interact" ? "active" : ""}`}
          onClick={() => handleSelectMode("interact")}
          title="Click to tap, drag to swipe, hold to long-press directly on device"
        >
          Live Control
        </button>
        <button
          className={`mp-btn ${mode === "pick" ? "active" : ""}`}
          onClick={() => handleSelectMode("pick")}
          title="Inspect accessibility hierarchy bounding boxes"
        >
          Pick Element
        </button>

        {mode === "pick" && (
          <button className="mp-btn" disabled={loading || busy} onClick={() => void onRefreshFrame()}>
            {loading ? "Scanning..." : "↻ Tree"}
          </button>
        )}

        {device.platform === "ios" && !wdaActive && (
          <button
            className="mp-btn primary"
            disabled={bootstrappingWda}
            title="Start managed WebDriverAgent for 15 FPS MJPEG live video + direct iOS touch control"
            onClick={() => void handleBootstrapWda()}
          >
            {bootstrappingWda ? "Starting WDA..." : "⚡ 15 FPS (WDA)"}
          </button>
        )}

        <span className="mp-grow" />
        {frame?.currentScreen && <span className="mp-badge">{frame.currentScreen}</span>}
      </div>

      {liveError && !displayImage ? (
        <div className="mp-card mp-muted" style={{ fontSize: 11 }}>
          {liveError}
        </div>
      ) : null}

      {/* Interactive Live Mirror Canvas */}
      <div style={{ textAlign: "center" }}>
        {displayImage ? (
          <div className="mp-canvas-wrap">
            <img src={displayImage} alt="Live device screen" className="mp-canvas-img" />
            <svg
              className="mp-canvas-svg"
              viewBox={`0 0 ${liveCoordW} ${liveCoordH}`}
              preserveAspectRatio="none"
              style={{ cursor: mode === "interact" ? (drag ? "grabbing" : "crosshair") : "pointer" }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={(e) => void handlePointerUp(e)}
              onPointerCancel={() => setDrag(null)}
            >
              {/* Pick Element Bounding Boxes */}
              {mode === "pick" &&
                (frame?.elements ?? []).map((el) => {
                  const isHovered = hoveredId === el.id;
                  const isSelected = selectedEl?.id === el.id;
                  const stroke = isSelected
                    ? "#f97316"
                    : isHovered
                      ? "#38bdf8"
                      : el.clickable
                        ? "rgba(16,185,129,0.75)"
                        : "rgba(148,163,184,0.35)";
                  return (
                    <g
                      key={el.id}
                      onMouseEnter={() => setHoveredId(el.id)}
                      onMouseLeave={() => setHoveredId(null)}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setSelectedEl(el);
                      }}
                    >
                      <rect
                        x={el.bounds.x}
                        y={el.bounds.y}
                        width={Math.max(2, el.bounds.width)}
                        height={Math.max(2, el.bounds.height)}
                        fill={
                          isSelected
                            ? "rgba(249,115,22,0.18)"
                            : isHovered
                              ? "rgba(56,189,248,0.16)"
                              : "transparent"
                        }
                        stroke={stroke}
                        strokeWidth={isSelected || isHovered ? 3 : 1.5}
                      />
                    </g>
                  );
                })}

              {/* Active User Drag Vector Preview */}
              {drag && Math.hypot(drag.curX - drag.startX, drag.curY - drag.startY) > 10 && (
                <g>
                  <line
                    x1={drag.startX}
                    y1={drag.startY}
                    x2={drag.curX}
                    y2={drag.curY}
                    stroke="#38bdf8"
                    strokeWidth={Math.max(3, liveCoordW * 0.01)}
                    strokeDasharray="8 5"
                    strokeLinecap="round"
                  />
                  <circle cx={drag.startX} cy={drag.startY} r={Math.max(6, liveCoordW * 0.018)} fill="#38bdf8" opacity={0.7} />
                  <circle cx={drag.curX} cy={drag.curY} r={Math.max(8, liveCoordW * 0.022)} fill="none" stroke="#38bdf8" strokeWidth={3} />
                </g>
              )}

              {/* Real-Time Agent & User Touch Ripples / Swipe Trails */}
              {ripples.map((r) => {
                const color = r.actor === "agent" ? "#f97316" : "#38bdf8";
                const radius = Math.max(12, liveCoordW * 0.04);
                if (r.x !== undefined && r.y !== undefined && r.endX !== undefined && r.endY !== undefined) {
                  return (
                    <g key={r.seq}>
                      <line
                        x1={r.x}
                        y1={r.y}
                        x2={r.endX}
                        y2={r.endY}
                        stroke={color}
                        strokeWidth={Math.max(4, liveCoordW * 0.012)}
                        strokeLinecap="round"
                        opacity={0.85}
                      />
                      <circle cx={r.endX} cy={r.endY} r={radius * 0.7} fill={color} className="mp-ripple" />
                    </g>
                  );
                }
                if (r.x !== undefined && r.y !== undefined) {
                  return (
                    <g key={r.seq}>
                      <circle
                        cx={r.x}
                        cy={r.y}
                        r={radius}
                        fill="none"
                        stroke={color}
                        strokeWidth={Math.max(3, liveCoordW * 0.01)}
                        className="mp-ripple"
                      />
                      <circle cx={r.x} cy={r.y} r={Math.max(4, liveCoordW * 0.014)} fill={color} opacity={0.9} />
                    </g>
                  );
                }
                return null;
              })}
            </svg>

            {/* Floating Real-Time Action HUD */}
            {latestAction && (
              <div className={`mp-hud-ticker ${latestAction.actor}`}>
                <span>
                  {latestAction.actor === "agent" ? "🤖 Agent" : "👆 You"} ·{" "}
                  <strong>{latestAction.action}</strong>
                  {latestAction.label ? ` ${latestAction.label}` : ""}
                </span>
                {latestAction.x !== undefined && latestAction.y !== undefined && (
                  <span className="mp-mono mp-muted">
                    ({latestAction.x},{latestAction.y})
                  </span>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="mp-card mp-muted" style={{ padding: 24 }}>
            {liveEnabled ? "Connecting live device mirror..." : "Mirror paused — click PAUSED to resume live stream"}
          </div>
        )}
      </div>

      {/* Quick Gesture & Input Bar */}
      <div className="mp-row">
        <button className="mp-btn" disabled={busy} onClick={() => void runKeyOrSwipe({ kind: "press_key", key: "back" })}>
          Back
        </button>
        <button className="mp-btn" disabled={busy} onClick={() => void runKeyOrSwipe({ kind: "press_key", key: "home" })}>
          Home
        </button>
        <button className="mp-btn" disabled={busy} onClick={() => void runKeyOrSwipe({ kind: "swipe", direction: "up" })}>
          Scroll ↓
        </button>
        <button className="mp-btn" disabled={busy} onClick={() => void runKeyOrSwipe({ kind: "swipe", direction: "down" })}>
          Scroll ↑
        </button>
        <input
          className="mp-input mp-grow"
          placeholder="Type text (UTF-8 / 中文)..."
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && inputText.trim()) {
              void runKeyOrSwipe({ kind: "type_text", inputText });
              setInputText("");
            }
          }}
        />
        <button
          className="mp-btn"
          disabled={busy || !inputText.trim()}
          onClick={() => {
            void runKeyOrSwipe({ kind: "type_text", inputText });
            setInputText("");
          }}
        >
          Send
        </button>
      </div>

      {/* Selected Element Inspector (Pick Mode) */}
      {selectedEl && mode === "pick" && (
        <div className="mp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="mp-row">
            <strong>
              #{selectedEl.id} [{selectedEl.role}]
            </strong>
            {selectedEl.clickable && <span className="mp-badge android">clickable</span>}
            <span className="mp-grow" />
            <button
              className="mp-btn"
              disabled={busy}
              onClick={() =>
                void runKeyOrSwipe({ kind: "tap", x: selectedEl.center.x, y: selectedEl.center.y })
              }
            >
              Tap Element
            </button>
          </div>
          <div className="mp-mono mp-muted">
            {selectedEl.text ? `text="${selectedEl.text}" ` : ""}
            {selectedEl.identifier ? `id=${selectedEl.identifier} ` : ""}
            {`bounds=(${selectedEl.bounds.x},${selectedEl.bounds.y} ${selectedEl.bounds.width}x${selectedEl.bounds.height})`}
          </div>
          <div className="mp-row">
            {caps.canUpdateContext && (
              <button className="mp-btn primary" onClick={() => void handleAttachElement()}>
                Attach to Chat Context
              </button>
            )}
            {caps.canMessage && (
              <button className="mp-btn" onClick={() => void handleAskAboutElement()}>
                Ask AI to Inspect
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
