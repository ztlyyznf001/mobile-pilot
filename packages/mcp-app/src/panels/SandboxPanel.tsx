import React, { useState } from "react";
import type { WorkbenchBridge } from "../host-bridge";
import type { DeviceItem, HostCaps, SandboxEntryItem } from "../types";

interface Props {
  bridge: WorkbenchBridge;
  device: DeviceItem;
  bundleId?: string;
  workspaceRoot?: string;
  caps: HostCaps;
  onNotify: (msg: string) => void;
}

export const SandboxPanel: React.FC<Props> = ({
  bridge,
  device,
  bundleId,
  workspaceRoot,
  caps,
  onNotify,
}) => {
  const [curPath, setCurPath] = useState(".");
  const [entries, setEntries] = useState<SandboxEntryItem[]>([]);
  const [previewTitle, setPreviewTitle] = useState("");
  const [previewContent, setPreviewContent] = useState("");
  const [sqliteDbPath, setSqliteDbPath] = useState("");
  const [sqlTables, setSqlTables] = useState<string[]>([]);
  const [sqlQuery, setSqlQuery] = useState("");
  const [sqlRows, setSqlRows] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);

  const listDir = async (targetPath: string) => {
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{
        success?: boolean;
        entries?: SandboxEntryItem[];
        message?: string;
      }>("app_action", {
        kind: "sandbox_list",
        deviceId: device.id,
        bundleId,
        workspaceRoot,
        path: targetPath,
      });
      if (res.success) {
        setCurPath(targetPath);
        setEntries(res.entries ?? []);
      } else {
        onNotify(res.message ?? "Unable to list sandbox directory");
      }
    } finally {
      setBusy(false);
    }
  };

  const openFile = async (entry: SandboxEntryItem) => {
    if (entry.kind === "dir") {
      await listDir(entry.path);
      return;
    }

    const lower = entry.name.toLowerCase();
    if (lower.endsWith(".sqlite") || lower.endsWith(".sqlite3") || lower.endsWith(".db")) {
      setBusy(true);
      try {
        const res = await bridge.callServerTool<{
          success?: boolean;
          tables?: string[];
          message?: string;
        }>("app_action", {
          kind: "sandbox_sqlite",
          deviceId: device.id,
          bundleId,
          workspaceRoot,
          dbPath: entry.path,
          mode: "tables",
        });
        if (res.success) {
          setSqliteDbPath(entry.path);
          const tables = res.tables ?? [];
          setSqlTables(tables);
          setSqlRows([]);
          if (tables[0]) setSqlQuery(`SELECT * FROM "${tables[0]}" LIMIT 25`);
        } else {
          onNotify(res.message ?? "Failed to open SQLite DB");
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      const res = await bridge.callServerTool<{
        success?: boolean;
        parsed?: unknown;
        text?: string;
        format?: string;
        message?: string;
      }>("app_action", {
        kind: "sandbox_read",
        deviceId: device.id,
        bundleId,
        workspaceRoot,
        path: entry.path,
      });
      setSqliteDbPath("");
      setPreviewTitle(`${entry.path} (${res.format ?? "file"})`);
      setPreviewContent(
        res.parsed !== undefined
          ? JSON.stringify(res.parsed, null, 2)
          : res.text ?? res.message ?? "(empty)",
      );
    } finally {
      setBusy(false);
    }
  };

  const runSql = async () => {
    if (!sqliteDbPath || !sqlQuery.trim()) return;
    setBusy(true);
    try {
      const res = await bridge.callServerTool<{
        success?: boolean;
        rows?: Array<Record<string, unknown>>;
        message?: string;
      }>("app_action", {
        kind: "sandbox_sqlite",
        deviceId: device.id,
        bundleId,
        workspaceRoot,
        dbPath: sqliteDbPath,
        mode: "query",
        sql: sqlQuery,
      });
      if (res.success) {
        setSqlRows(res.rows ?? []);
        onNotify(res.message ?? `Returned ${(res.rows ?? []).length} row(s)`);
      } else {
        onNotify(res.message ?? "SQL query rejected or failed");
      }
    } finally {
      setBusy(false);
    }
  };

  const goUp = () => {
    if (curPath === "." || !curPath.includes("/")) {
      void listDir(".");
      return;
    }
    const parent = curPath.split("/").slice(0, -1).join("/") || ".";
    void listDir(parent);
  };

  const sqlColumns = sqlRows[0] ? Object.keys(sqlRows[0]) : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="mp-row">
        <button className="mp-btn primary" disabled={busy} onClick={() => void listDir(curPath)}>
          {busy ? "Loading..." : "Browse Sandbox"}
        </button>
        {curPath !== "." && (
          <button className="mp-btn" disabled={busy} onClick={goUp}>
            .. Up
          </button>
        )}
        <span className="mp-mono mp-muted mp-grow">/{curPath === "." ? "" : curPath}</span>
      </div>

      <div className="mp-card" style={{ maxHeight: 190, overflow: "auto" }}>
        {entries.length === 0 ? (
          <div className="mp-muted">
            Click &quot;Browse Sandbox&quot; (ensure Bundle ID / Workspace is configured in header).
          </div>
        ) : (
          entries.map((e) => (
            <div
              key={e.path}
              className="mp-row"
              style={{
                padding: "3px 4px",
                borderBottom: "1px solid var(--color-border-secondary, rgba(255,255,255,0.06))",
                cursor: "pointer",
              }}
              onClick={() => void openFile(e)}
            >
              <span>{e.kind === "dir" ? "📁" : "📄"}</span>
              <span className="mp-mono mp-grow">{e.name}</span>
              <span className="mp-muted mp-mono">{e.size !== undefined ? `${e.size} B` : ""}</span>
            </div>
          ))
        )}
      </div>

      {sqliteDbPath && (
        <div className="mp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="mp-row">
            <strong>SQLite (Read-Only): {sqliteDbPath}</strong>
          </div>
          <div className="mp-row">
            {sqlTables.map((t) => (
              <button
                key={t}
                className="mp-btn"
                onClick={() => setSqlQuery(`SELECT * FROM "${t}" LIMIT 25`)}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="mp-row">
            <input
              className="mp-input mp-grow mp-mono"
              value={sqlQuery}
              onChange={(e) => setSqlQuery(e.target.value)}
              placeholder="SELECT * FROM ... LIMIT 25"
            />
            <button className="mp-btn primary" disabled={busy} onClick={() => void runSql()}>
              Run SQL
            </button>
          </div>
          {sqlRows.length > 0 && (
            <div style={{ overflow: "auto", maxHeight: 200 }}>
              <table className="mp-table mp-mono">
                <thead>
                  <tr>
                    {sqlColumns.map((col) => (
                      <th key={col}>{col}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sqlRows.map((row, idx) => (
                    <tr key={idx}>
                      {sqlColumns.map((col) => (
                        <td key={col}>{String(row[col] ?? "")}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {previewContent && !sqliteDbPath && (
        <div className="mp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="mp-row">
            <strong className="mp-mono mp-grow">{previewTitle}</strong>
            {caps.canUpdateContext && (
              <button
                className="mp-btn"
                onClick={() =>
                  void bridge
                    .attachContext(`[Sandbox File: ${previewTitle}]\n${previewContent.slice(0, 4000)}`)
                    .then((ok) => onNotify(ok ? "Attached file content to chat" : "Unavailable"))
                }
              >
                Attach to Chat
              </button>
            )}
          </div>
          <pre className="mp-pre mp-mono">{previewContent}</pre>
        </div>
      )}
    </div>
  );
};
