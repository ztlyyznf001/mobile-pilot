import React, { useState } from "react";
import type { WorkbenchBridge } from "../host-bridge";
import type { DeviceItem, HostCaps, WebViewTargetItem } from "../types";

interface Props {
  bridge: WorkbenchBridge;
  device: DeviceItem;
  caps: HostCaps;
  onNotify: (msg: string) => void;
}

export const WebViewPanel: React.FC<Props> = ({ bridge, device, caps, onNotify }) => {
  const [targets, setTargets] = useState<WebViewTargetItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [hint, setHint] = useState<string>("");
  const [expr, setExpr] = useState("document.title + ' | ' + location.href");
  const [evalOut, setEvalOut] = useState<string>("");
  const [inspectData, setInspectData] = useState<{
    consoleEntries?: Array<{ id: number; level: string; text: string }>;
    networkEntries?: Array<{ requestId: string; method: string; url: string; status?: number; durationMs?: number; failed?: boolean }>;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadTargets = async () => {
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{ targets?: WebViewTargetItem[]; hint?: string }>(
        "app_action",
        { kind: "webview_list", deviceId: device.id },
      );
      const list = res.targets ?? [];
      setTargets(list);
      setHint(res.hint ?? "");
      if (list[0] && !list.some((t) => t.id === selectedId)) {
        setSelectedId(list[0].id);
      }
    } finally {
      setBusy(false);
    }
  };

  const runEval = async () => {
    if (!expr.trim()) return;
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{ success?: boolean; value?: unknown; exception?: string }>(
        "app_action",
        { kind: "webview_eval", deviceId: device.id, targetId: selectedId || undefined, expression: expr },
      );
      setEvalOut(res.success ? JSON.stringify(res.value, null, 2) : `Error: ${res.exception ?? "failed"}`);
    } finally {
      setBusy(false);
    }
  };

  const runInspect = async () => {
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{
        consoleEntries?: Array<{ id: number; level: string; text: string }>;
        networkEntries?: Array<{ requestId: string; method: string; url: string; status?: number; durationMs?: number; failed?: boolean }>;
        message?: string;
      }>("app_action", {
        kind: "webview_inspect",
        deviceId: device.id,
        targetId: selectedId || undefined,
      });
      setInspectData(res);
      if (res.message) onNotify(res.message);
    } finally {
      setBusy(false);
    }
  };

  const attachWebView = async () => {
    const target = targets.find((t) => t.id === selectedId);
    const text = [
      `[Mobile Pilot WebView Context]`,
      `Device: ${device.name} (${device.platform})`,
      target ? `Target: ${target.title} (${target.url})` : null,
      evalOut ? `Last Eval:\n${evalOut}` : null,
      inspectData?.networkEntries?.length
        ? `Recent Network (${inspectData.networkEntries.length}):\n` +
          inspectData.networkEntries
            .slice(-10)
            .map((n) => `${n.method} ${n.status ?? "ERR"} ${n.url}`)
            .join("\n")
        : null,
    ]
      .filter(Boolean)
      .join("\n");
    const ok = await bridge.attachContext(text);
    onNotify(ok ? "Attached WebView snapshot to chat context" : "Context attach unavailable");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="mp-row">
        <button className="mp-btn primary" disabled={busy} onClick={() => void loadTargets()}>
          {busy ? "Scanning..." : "Scan WebViews"}
        </button>
        <select
          className="mp-select mp-grow"
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
        >
          {targets.length === 0 ? (
            <option value="">No WebView discovered yet</option>
          ) : (
            targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} — {t.url.slice(0, 50)}
              </option>
            ))
          )}
        </select>
        <button className="mp-btn" disabled={busy || !selectedId} onClick={() => void runInspect()}>
          Inspect
        </button>
      </div>

      {hint && <div className="mp-card mp-muted">{hint}</div>}

      <div className="mp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="mp-row">
          <strong>JS Console REPL</strong>
          <span className="mp-grow" />
          {caps.canUpdateContext && (
            <button className="mp-btn" disabled={!selectedId} onClick={() => void attachWebView()}>
              Attach to Chat
            </button>
          )}
        </div>
        <div className="mp-row">
          <input
            className="mp-input mp-grow mp-mono"
            value={expr}
            onChange={(e) => setExpr(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runEval();
            }}
          />
          <button className="mp-btn primary" disabled={busy || !selectedId} onClick={() => void runEval()}>
            Run JS
          </button>
        </div>
        {evalOut && <pre className="mp-pre mp-mono">{evalOut}</pre>}
      </div>

      {inspectData && (
        <>
          <div className="mp-card">
            <strong>Network ({inspectData.networkEntries?.length ?? 0})</strong>
            <div style={{ overflow: "auto", marginTop: 6, maxHeight: 180 }}>
              <table className="mp-table mp-mono">
                <thead>
                  <tr>
                    <th>Method</th>
                    <th>Status</th>
                    <th>ms</th>
                    <th>URL</th>
                  </tr>
                </thead>
                <tbody>
                  {(inspectData.networkEntries ?? []).slice(-30).map((n) => (
                    <tr key={n.requestId} style={{ color: n.failed ? "#f85149" : undefined }}>
                      <td>{n.method}</td>
                      <td>{n.status ?? "FAIL"}</td>
                      <td>{n.durationMs ?? "-"}</td>
                      <td title={n.url}>{n.url}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="mp-card">
            <strong>WebView Console ({inspectData.consoleEntries?.length ?? 0})</strong>
            <pre className="mp-pre mp-mono" style={{ marginTop: 6 }}>
              {(inspectData.consoleEntries ?? [])
                .map((c) => `[${c.level.toUpperCase()}] ${c.text}`)
                .join("\n") || "(empty)"}
            </pre>
          </div>
        </>
      )}
    </div>
  );
};
