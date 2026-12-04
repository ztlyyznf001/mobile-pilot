import React, { useEffect, useRef, useState } from "react";
import type { WorkbenchBridge } from "../host-bridge";
import type { CrashReportItem, DeviceItem, HostCaps, LogEntryItem } from "../types";

interface Props {
  bridge: WorkbenchBridge;
  device: DeviceItem;
  workspaceRoot?: string;
  bundleId?: string;
  caps: HostCaps;
  onNotify: (msg: string) => void;
}

export const LogsPanel: React.FC<Props> = ({
  bridge,
  device,
  workspaceRoot,
  bundleId,
  caps,
  onNotify,
}) => {
  const [logs, setLogs] = useState<LogEntryItem[]>([]);
  const [minLevel, setMinLevel] = useState<string>("info");
  const [regex, setRegex] = useState("");
  const [autoPoll, setAutoPoll] = useState(true);
  const [backend, setBackend] = useState("idle");
  const [crashes, setCrashes] = useState<CrashReportItem[]>([]);
  const [loadingCrash, setLoadingCrash] = useState(false);
  const cursorRef = useRef<number>(0);

  const pollOnce = async (reset = false) => {
    const res = await bridge.callServerTool<{
      entries?: LogEntryItem[];
      nextCursor?: number;
      collectorBackend?: string;
    }>("app_log_poll", {
      deviceId: device.id,
      action: "poll",
      sinceCursor: reset ? undefined : cursorRef.current || undefined,
      minLevel,
      regex: regex.trim() || undefined,
      limit: 120,
    });
    if (res.collectorBackend) setBackend(res.collectorBackend);
    if (typeof res.nextCursor === "number") cursorRef.current = res.nextCursor;
    const incoming = res.entries ?? [];
    if (reset) {
      setLogs(incoming);
    } else if (incoming.length > 0) {
      setLogs((prev) => [...prev, ...incoming].slice(-400));
    }
  };

  useEffect(() => {
    cursorRef.current = 0;
    setLogs([]);
    void pollOnce(true);
  }, [device.id, minLevel]);

  useEffect(() => {
    if (!autoPoll) return;
    const id = setInterval(() => {
      void pollOnce(false);
    }, 2200);
    return () => clearInterval(id);
  }, [autoPoll, device.id, minLevel, regex]);

  const handleClear = async () => {
    await bridge.callServerTool("app_log_poll", { deviceId: device.id, action: "clear" });
    cursorRef.current = 0;
    setLogs([]);
  };

  const handleInspectCrashes = async () => {
    setLoadingCrash(true);
    try {
      const res = await bridge.callServerTool<{ reports?: CrashReportItem[]; message?: string }>(
        "app_action",
        {
          kind: "crash_inspect",
          deviceId: device.id,
          workspaceRoot,
          bundleId,
        },
      );
      setCrashes(res.reports ?? []);
      onNotify(res.message ?? `Found ${(res.reports ?? []).length} crash report(s)`);
    } finally {
      setLoadingCrash(false);
    }
  };

  const handleAskAiLogs = async () => {
    const recentErrors = logs
      .filter((l) => l.level === "error" || l.level === "fatal" || l.level === "warn")
      .slice(-20);
    const sample = (recentErrors.length > 0 ? recentErrors : logs.slice(-20))
      .map((l) => `[${l.level.toUpperCase()}] ${l.process ?? ""} ${l.tag ?? ""}: ${l.message}`)
      .join("\n");
    const ok = await bridge.sendMessage(
      `Diagnose these ${device.platform} logs from ${device.name} (${bundleId ?? "active app"}):\n\n\`\`\`\n${sample}\n\`\`\``,
    );
    onNotify(ok ? "Sent recent logs to Agent for diagnosis" : "Messaging unavailable on this view");
  };

  const handleAskAiCrash = async (crash: CrashReportItem) => {
    const ok = await bridge.sendMessage(
      `Investigate this ${crash.platform} ${crash.kind} in ${crash.process} (${crash.exceptionType ?? "unknown"}):\n\n\`\`\`\n${crash.excerpt}\n\`\`\``,
    );
    onNotify(ok ? "Sent crash report to Agent" : "Messaging unavailable on this view");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%" }}>
      <div className="mp-row">
        <select className="mp-select" value={minLevel} onChange={(e) => setMinLevel(e.target.value)}>
          <option value="verbose">Verbose+</option>
          <option value="debug">Debug+</option>
          <option value="info">Info+</option>
          <option value="warn">Warn+</option>
          <option value="error">Error+</option>
        </select>
        <input
          className="mp-input mp-grow"
          placeholder="Filter regex / keyword..."
          value={regex}
          onChange={(e) => setRegex(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void pollOnce(true);
          }}
        />
        <button className={`mp-btn ${autoPoll ? "active" : ""}`} onClick={() => setAutoPoll((v) => !v)}>
          {autoPoll ? "Live" : "Paused"}
        </button>
        <button className="mp-btn" onClick={() => void handleClear()}>
          Clear
        </button>
      </div>

      <div className="mp-row">
        <span className="mp-badge">{backend}</span>
        <span className="mp-muted" style={{ fontSize: 11 }}>
          {logs.length} lines
        </span>
        <span className="mp-grow" />
        <button className="mp-btn" disabled={loadingCrash} onClick={() => void handleInspectCrashes()}>
          {loadingCrash ? "Checking..." : "Pull Crashes"}
        </button>
        {caps.canMessage && (
          <button className="mp-btn primary" disabled={logs.length === 0} onClick={() => void handleAskAiLogs()}>
            Ask AI
          </button>
        )}
      </div>

      {crashes.length > 0 && (
        <div className="mp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="mp-row">
            <strong>Recent Crashes ({crashes.length})</strong>
            <span className="mp-grow" />
            <button className="mp-btn" onClick={() => setCrashes([])}>
              Hide
            </button>
          </div>
          {crashes.map((c) => (
            <div key={c.id} style={{ borderTop: "1px solid var(--color-border-secondary, rgba(255,255,255,0.08))", paddingTop: 6 }}>
              <div className="mp-row">
                <span className="mp-badge error">{c.exceptionType ?? c.kind}</span>
                <strong>{c.process}</strong>
                {c.symbolicated && <span className="mp-badge android">symbolicated</span>}
                <span className="mp-grow" />
                {caps.canMessage && (
                  <button className="mp-btn primary" onClick={() => void handleAskAiCrash(c)}>
                    Diagnose Crash
                  </button>
                )}
              </div>
              <div className="mp-mono" style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 2 }}>
                {c.frames.slice(0, 8).map((f) => (
                  <div key={f.index} style={{ opacity: f.isAppFrame ? 1 : 0.7 }}>
                    #{f.index} {f.binary ?? ""} {f.symbol}{" "}
                    {f.file ? (
                      f.file.startsWith("/") ? (
                        <button
                          className="mp-link-btn"
                          onClick={() => void bridge.openWorkspaceFile(f.file!)}
                        >
                          ({f.file}:{f.line ?? "?"})
                        </button>
                      ) : (
                        <span className="mp-muted">
                          ({f.file}:{f.line ?? "?"})
                        </span>
                      )
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mp-log-list mp-mono">
        {logs.length === 0 ? (
          <div className="mp-muted" style={{ padding: 16, textAlign: "center" }}>
            Waiting for logs from {device.name}...
          </div>
        ) : (
          logs.map((entry) => (
            <div key={entry.id} className={`mp-log-row ${entry.level}`}>
              <span className="mp-muted">{entry.timestamp.slice(11, 19)}</span>
              <span className={`mp-badge ${entry.level}`}>{entry.level.slice(0, 4).toUpperCase()}</span>
              <span className="mp-muted" title={entry.tag ?? entry.process}>
                {(entry.source === "webview" ? "[H5] " : "") + (entry.tag ?? entry.process ?? "-").slice(0, 14)}
              </span>
              <span>{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
