import React, { useState } from "react";
import type { WorkbenchBridge } from "../host-bridge";
import type { DeviceItem, HostCaps, ScreenFrameData, UiElementItem } from "../types";

interface Props {
  bridge: WorkbenchBridge;
  device: DeviceItem;
  caps: HostCaps;
  frame: ScreenFrameData | null;
  loading: boolean;
  onRefreshFrame: () => Promise<void>;
  onNotify: (msg: string) => void;
}

export const ScreenPanel: React.FC<Props> = ({
  bridge,
  device,
  caps,
  frame,
  loading,
  onRefreshFrame,
  onNotify,
}) => {
  const [mode, setMode] = useState<"pick" | "interact">("pick");
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [selectedEl, setSelectedEl] = useState<UiElementItem | null>(null);
  const [inputText, setInputText] = useState("");
  const [busy, setBusy] = useState(false);

  const handleCanvasClick = async (e: React.MouseEvent<SVGSVGElement>) => {
    if (!frame || mode !== "interact") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * frame.coordWidth);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * frame.coordHeight);
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
        kind: "tap",
        deviceId: device.id,
        x,
        y,
      });
      onNotify(res.message ?? `Tapped (${x}, ${y})`);
      if (res.success) {
        await new Promise((r) => setTimeout(r, 350));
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
      onNotify(res.message ?? "Action executed");
      if (res.success) {
        await new Promise((r) => setTimeout(r, 350));
        await onRefreshFrame();
      }
    } finally {
      setBusy(false);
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

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="mp-row">
        <button
          className={`mp-btn ${mode === "pick" ? "active" : ""}`}
          onClick={() => setMode("pick")}
        >
          Pick Element
        </button>
        <button
          className={`mp-btn ${mode === "interact" ? "active" : ""}`}
          onClick={() => setMode("interact")}
        >
          Tap Device
        </button>
        <button className="mp-btn" disabled={loading || busy} onClick={() => void onRefreshFrame()}>
          {loading ? "Capturing..." : "Refresh Screen"}
        </button>
        <span className="mp-grow" />
        {frame?.currentScreen && <span className="mp-badge">{frame.currentScreen}</span>}
      </div>

      {frame?.warnings?.length ? (
        <div className="mp-card mp-muted" style={{ fontSize: 11 }}>
          {frame.warnings.join(" | ")}
        </div>
      ) : null}

      <div style={{ textAlign: "center" }}>
        {frame?.imageDataUrl ? (
          <div className="mp-canvas-wrap">
            <img src={frame.imageDataUrl} alt="Device screen" className="mp-canvas-img" />
            <svg
              className="mp-canvas-svg"
              viewBox={`0 0 ${frame.coordWidth} ${frame.coordHeight}`}
              preserveAspectRatio="none"
              style={{ cursor: mode === "interact" ? "crosshair" : "pointer" }}
              onClick={(e) => void handleCanvasClick(e)}
            >
              {mode === "pick" &&
                frame.elements.map((el) => {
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
            </svg>
          </div>
        ) : (
          <div className="mp-card mp-muted" style={{ padding: 24 }}>
            {loading ? "Capturing device frame..." : "Click 'Refresh Screen' to capture live device frame"}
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

      {/* Selected Element Inspector */}
      {selectedEl && (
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
