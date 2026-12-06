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

type StreamTransport = "probing" | "direct" | "ipc";

const BACKEND_LABEL: Record<string, string> = {
  "wda-mjpeg": "WDA MJPEG",
  "wda-http": "WDA HTTP",
  "simctl-live": "Simctl",
  "adb-scrcpy-vt": "Android scrcpy",
  "adb-scrcpy-ffmpeg": "Android scrcpy",
  "adb-h264-vt": "Android H.264",
  "adb-h264-ffmpeg": "Android H.264",
  "adb-screencap": "ADB Live",
  "adb-screencap-png": "ADB PNG",
};

function dataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const mimeMatch = header.match(/data:([^;]+)/);
  const mime = mimeMatch?.[1] ?? "image/jpeg";
  const binStr = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function extractJpegsFromChunk(
  carry: Uint8Array,
  chunk: Uint8Array,
): { frames: Uint8Array[]; remainder: Uint8Array } {
  const buf = concatBytes(carry, chunk);
  const frames: Uint8Array[] = [];
  const len = buf.length;
  let offset = 0;

  while (offset < len - 1) {
    let soi = -1;
    let scan = offset;
    while (scan < len - 1) {
      const idx = buf.indexOf(0xff, scan);
      if (idx === -1 || idx >= len - 1) break;
      if (buf[idx + 1] === 0xd8) {
        soi = idx;
        break;
      }
      scan = idx + 1;
    }
    if (soi === -1) return { frames, remainder: new Uint8Array(0) };

    let eoi = -1;
    scan = soi + 2;
    while (scan < len - 1) {
      const idx = buf.indexOf(0xff, scan);
      if (idx === -1 || idx >= len - 1) break;
      if (buf[idx + 1] === 0xd9) {
        eoi = idx + 2;
        break;
      }
      scan = idx + 1;
    }
    if (eoi === -1) {
      const tail = buf.slice(soi);
      return { frames, remainder: tail.length > 4 * 1024 * 1024 ? new Uint8Array(0) : tail };
    }

    frames.push(buf.slice(soi, eoi));
    offset = eoi;
  }

  return { frames, remainder: new Uint8Array(0) };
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
  const [mode, setMode] = useState<"interact" | "pick">("interact");
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [quality, setQuality] = useState<"smooth" | "hd">("smooth");
  const [transport, setTransport] = useState<StreamTransport>("probing");
  const [streamUrl, setStreamUrl] = useState<string>("");
  const [eventsUrl, setEventsUrl] = useState<string>("");
  const [sseFallback, setSseFallback] = useState<boolean>(false);
  const [hasFrame, setHasFrame] = useState<boolean>(false);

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

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const decodingRef = useRef<boolean>(false);
  const pendingBlobRef = useRef<Blob | null>(null);
  const readyBitmapRef = useRef<ImageBitmap | null>(null);
  const rafIdRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const seqRef = useRef<number>(0);
  const actionSeqRef = useRef<number>(0);
  const localRippleSeqRef = useRef<number>(-1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      if (readyBitmapRef.current) {
        readyBitmapRef.current.close();
        readyBitmapRef.current = null;
      }
    };
  }, []);

  /**
   * Decoupled GPU bitmap decode + atomic vsync Canvas paint (full 60/120 FPS, zero flicker).
   * Decoding runs continuously without blocking on rAF; rAF always paints only the freshest decoded frame.
   */
  const enqueueBlob = useCallback((blob: Blob) => {
    pendingBlobRef.current = blob;
    if (decodingRef.current) return;

    const schedulePaint = () => {
      if (rafIdRef.current) return;
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = 0;
        const bmp = readyBitmapRef.current;
        readyBitmapRef.current = null;
        if (!bmp) return;
        const canvas = canvasRef.current;
        if (canvas) {
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
            canvas.width = bmp.width;
            canvas.height = bmp.height;
          }
          const ctx = canvas.getContext("2d", { alpha: false });
          if (ctx) {
            ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
          }
        }
        bmp.close();
      });
    };

    const drain = async () => {
      decodingRef.current = true;
      try {
        while (pendingBlobRef.current && mountedRef.current) {
          const next = pendingBlobRef.current;
          pendingBlobRef.current = null;
          try {
            const bmp = await createImageBitmap(next);
            if (!mountedRef.current) {
              bmp.close();
              return;
            }
            if (readyBitmapRef.current) {
              readyBitmapRef.current.close();
            }
            readyBitmapRef.current = bmp;
            schedulePaint();
            setHasFrame((prev) => (prev ? prev : true));
          } catch {
            // Skip malformed frame without touching currently displayed canvas pixels
          }
        }
      } finally {
        decodingRef.current = false;
      }
    };

    void drain();
  }, []);

  const enqueueDataUrl = useCallback(
    (dataUrl?: string) => {
      if (!dataUrl) return;
      const blob = dataUrlToBlob(dataUrl);
      if (blob) enqueueBlob(blob);
    },
    [enqueueBlob],
  );

  const pushActionVisual = useCallback((items: LiveActionItem[]) => {
    if (items.length === 0) return;
    const now = Date.now();
    const stamped: ActiveRipple[] = items.map((a) => ({ ...a, receivedAt: now }));
    setRipples((prev) => [...prev.slice(-10), ...stamped]);
    setLatestAction(stamped[stamped.length - 1] ?? null);
  }, []);

  // Paint snapshot fallback frame if Pick Element ran before live stream
  useEffect(() => {
    if (!frame) return;
    if (frame.coordWidth) setLiveCoordW(frame.coordWidth);
    if (frame.coordHeight) setLiveCoordH(frame.coordHeight);
    if (frame.imageDataUrl && !hasFrame) {
      enqueueDataUrl(frame.imageDataUrl);
    }
  }, [frame, hasFrame, enqueueDataUrl]);

  // Reset stream state when switching device or quality preset
  useEffect(() => {
    seqRef.current = 0;
    actionSeqRef.current = 0;
    pendingBlobRef.current = null;
    setStreamUrl("");
    setEventsUrl("");
    setSseFallback(false);
    setTransport("probing");
    setLiveFps(0);
    setLiveBackend("");
    setLiveError("");
    setRipples([]);
    setLatestAction(null);
    setSelectedEl(null);
    setLiveCoordW(device.platform === "ios" ? 393 : 1080);
    setLiveCoordH(device.platform === "ios" ? 852 : 2400);
  }, [device.id, device.platform, quality]);

  // Expire visual action ripples & HUD ticker cleanly
  useEffect(() => {
    if (ripples.length === 0 && !latestAction) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setRipples((prev) => prev.filter((r) => now - r.receivedAt < 1100));
      setLatestAction((prev) => (prev && now - prev.receivedAt < 3200 ? prev : null));
    }, 200);
    return () => window.clearInterval(timer);
  }, [ripples.length, latestAction]);

  // Step 1: Bootstrap stream, paint first instant frame on canvas, and obtain Direct MJPEG / SSE URLs
  useEffect(() => {
    if (!liveEnabled || !caps.canServerTools) return;
    let cancelled = false;

    const initStream = async () => {
      try {
        const res = await bridge.callServerTool<LiveFrameData>("app_live_frame", {
          deviceId: device.id,
          action: "poll",
          quality,
        });
        if (cancelled) return;

        if (res.coordWidth) setLiveCoordW(res.coordWidth);
        if (res.coordHeight) setLiveCoordH(res.coordHeight);
        setLiveBackend(res.backend ?? "");
        setLiveFps(res.fps ?? 0);
        setWdaActive(Boolean(res.wdaActive));

        if (res.ok && res.imageDataUrl) {
          seqRef.current = res.seq;
          enqueueDataUrl(res.imageDataUrl);
          setLiveError("");
        } else if (res.error) {
          setLiveError(res.error);
        }

        if (res.lastActionSeq > actionSeqRef.current) {
          actionSeqRef.current = res.lastActionSeq;
        }

        if (res.streamUrl) {
          setStreamUrl(res.streamUrl);
          setEventsUrl(res.eventsUrl ?? "");
        } else {
          setTransport("ipc");
        }
      } catch (err) {
        if (!cancelled) {
          setLiveError(err instanceof Error ? err.message : String(err));
          setTransport("ipc");
        }
      }
    };

    void initStream();

    return () => {
      cancelled = true;
      void bridge
        .callServerTool("app_live_frame", { deviceId: device.id, action: "stop" })
        .catch(() => {});
    };
  }, [liveEnabled, caps.canServerTools, bridge, device.id, quality, enqueueDataUrl]);

  // Step 2A: Direct binary MJPEG fetch stream -> zero-copy Blob -> GPU Canvas (0 flicker, 0 base64!)
  // NOTE: Do NOT put `transport` in deps, otherwise setTransport("direct") aborts the live fetch!
  useEffect(() => {
    if (!liveEnabled || !streamUrl) return;
    const controller = new AbortController();
    let cancelled = false;

    const runDirectFetch = async () => {
      try {
        const resp = await fetch(streamUrl, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`HTTP ${resp.status}`);
        }
        if (cancelled) return;
        setTransport("direct");

        const reader = resp.body.getReader();
        let carry: Uint8Array = new Uint8Array(0);

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          const { frames, remainder } = extractJpegsFromChunk(carry, value);
          carry = remainder;
          const newest = frames[frames.length - 1];
          if (newest && newest.length > 500) {
            enqueueBlob(new Blob([newest.buffer as ArrayBuffer], { type: "image/jpeg" }));
          }
        }
        if (!cancelled) {
          setTransport("ipc");
        }
      } catch {
        if (!cancelled) {
          // Host CSP blocked http://127.0.0.1 or stream disconnected -> fall back cleanly to Turbo IPC
          setTransport("ipc");
        }
      }
    };

    void runDirectFetch();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [liveEnabled, streamUrl, enqueueBlob]);

  // Step 2B: Direct Mode SSE EventSource for 0ms Agent/User ripples + live FPS metadata
  useEffect(() => {
    if (!liveEnabled || transport !== "direct" || !eventsUrl) return;
    let es: EventSource | null = null;
    try {
      es = new EventSource(eventsUrl);
      es.onopen = () => setSseFallback(false);
      es.onerror = () => setSseFallback(true);
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as
            | {
                type: "meta";
                backend?: string;
                fps?: number;
                wdaActive?: boolean;
                coordWidth?: number;
                coordHeight?: number;
                error?: string;
              }
            | { type: "action"; event: LiveActionItem };

          if (msg.type === "meta") {
            if (msg.backend) setLiveBackend(msg.backend);
            if (typeof msg.fps === "number") setLiveFps(msg.fps);
            if (typeof msg.wdaActive === "boolean") setWdaActive(msg.wdaActive);
            if (msg.coordWidth) setLiveCoordW(msg.coordWidth);
            if (msg.coordHeight) setLiveCoordH(msg.coordHeight);
            if (msg.error) setLiveError(msg.error);
            else setLiveError("");
          } else if (msg.type === "action" && msg.event) {
            if (msg.event.seq > actionSeqRef.current) {
              actionSeqRef.current = msg.event.seq;
              pushActionVisual([msg.event]);
            }
          }
        } catch {
          // ignore malformed SSE message
        }
      };
    } catch {
      setSseFallback(true);
    }
    return () => {
      es?.close();
    };
  }, [liveEnabled, transport, eventsUrl, pushActionVisual]);

  // Step 2C: If Direct MJPEG works but SSE failed, lightly long-poll actions/FPS only
  useEffect(() => {
    if (!liveEnabled || transport !== "direct" || !sseFallback || !caps.canServerTools) return;
    let cancelled = false;
    const loop = async () => {
      while (!cancelled) {
        try {
          const res = await bridge.callServerTool<LiveFrameData>("app_live_frame", {
            deviceId: device.id,
            action: "poll",
            sinceSeq: seqRef.current || 1,
            sinceActionSeq: actionSeqRef.current || undefined,
            quality,
            waitForChangeMs: 1200,
          });
          if (cancelled) return;
          if (res.seq) seqRef.current = res.seq;
          if (res.backend) setLiveBackend(res.backend);
          setLiveFps(res.fps ?? 0);
          setWdaActive(Boolean(res.wdaActive));
          if (res.recentActions?.length) {
            actionSeqRef.current = res.lastActionSeq;
            pushActionVisual(res.recentActions);
          }
        } catch {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
  }, [liveEnabled, transport, sseFallback, caps.canServerTools, bridge, device.id, quality, pushActionVisual]);

  // Step 3: Turbo Long-Poll IPC Fallback (also paints straight to flicker-free GPU Canvas!)
  useEffect(() => {
    if (!liveEnabled || !caps.canServerTools || transport !== "ipc") return;
    let cancelled = false;
    let retryTimer: number | undefined;

    const loop = async () => {
      while (!cancelled) {
        if (document.hidden) {
          await new Promise((r) => {
            retryTimer = window.setTimeout(r, 800);
          });
          continue;
        }
        try {
          const res = await bridge.callServerTool<LiveFrameData>("app_live_frame", {
            deviceId: device.id,
            action: "poll",
            sinceSeq: seqRef.current || undefined,
            sinceActionSeq: actionSeqRef.current || undefined,
            quality,
            waitForChangeMs: 1200,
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
              const imgUrl = res.imageDataUrl;
              // Overlap base64/GPU decode with the next long-poll IPC request for maximum FPS
              queueMicrotask(() => enqueueDataUrl(imgUrl));
            }
          } else if (res.error) {
            setLiveError(res.error);
          }

          if (res.recentActions && res.recentActions.length > 0) {
            actionSeqRef.current = res.lastActionSeq;
            pushActionVisual(res.recentActions);
          } else if (res.lastActionSeq > actionSeqRef.current) {
            actionSeqRef.current = res.lastActionSeq;
          }
        } catch (err) {
          if (cancelled) return;
          setLiveError(err instanceof Error ? err.message : String(err));
          await new Promise((r) => {
            retryTimer = window.setTimeout(r, 500);
          });
        }
      }
    };

    void loop();

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [liveEnabled, caps.canServerTools, transport, bridge, device.id, quality, enqueueDataUrl, pushActionVisual]);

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
    if (mode !== "interact") return;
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

    const isSwipe = dist > 14;
    const isLong = !isSwipe && elapsed >= 550;
    pushActionVisual([
      {
        seq: localRippleSeqRef.current--,
        deviceId: device.id,
        actor: "user",
        action: isSwipe ? "swipe" : isLong ? "long_press" : "tap",
        x: startX,
        y: startY,
        ...(isSwipe ? { endX: endPt.x, endY: endPt.y } : {}),
        timestamp: Date.now(),
      },
    ]);

    try {
      let res: { success?: boolean; message?: string };
      if (isSwipe) {
        const dur = Math.min(Math.max(elapsed, 150), 600);
        res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
          kind: "swipe",
          deviceId: device.id,
          x: startX,
          y: startY,
          endX: endPt.x,
          endY: endPt.y,
          durationMs: dur,
        });
      } else if (isLong) {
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
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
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
    onNotify("Starting iOS WebDriverAgent (unlocks 30 FPS direct MJPEG video + direct touch)...");
    try {
      const res = await bridge.callServerTool<{ success?: boolean; message?: string }>("app_action", {
        kind: "ios_wda_bootstrap",
        deviceId: device.id,
      });
      onNotify(res.message ?? (res.success ? "WDA ready — upgrading to 30 FPS stream!" : "WDA start failed"));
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

  const isFastStream =
    liveBackend === "wda-mjpeg" ||
    liveBackend === "wda-http" ||
    liveBackend.startsWith("adb-scrcpy") ||
    liveBackend.startsWith("adb-h264") ||
    transport === "direct";
  const backendLabel = BACKEND_LABEL[liveBackend] ?? (liveBackend || "connecting");
  const transportTag =
    transport === "direct" ? "Canvas Direct" : transport === "ipc" ? "Canvas IPC" : "Canvas";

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
          {liveEnabled
            ? `LIVE · ${liveFps.toFixed(liveFps >= 10 ? 0 : 1)} fps · ${backendLabel}${transportTag ? ` (${transportTag})` : ""}`
            : "PAUSED"}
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

        <button
          className="mp-btn"
          title="Switch between 30 FPS Smooth mode and HD clarity"
          onClick={() => setQuality((q) => (q === "smooth" ? "hd" : "smooth"))}
        >
          {quality === "smooth" ? "⚡ Smooth" : "✨ HD"}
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
            title="Start managed WebDriverAgent for 30 FPS direct MJPEG live video + direct iOS touch control"
            onClick={() => void handleBootstrapWda()}
          >
            {bootstrappingWda ? "Starting WDA..." : "⚡ 30 FPS (WDA)"}
          </button>
        )}

        <span className="mp-grow" />
        {frame?.currentScreen && <span className="mp-badge">{frame.currentScreen}</span>}
      </div>

      {liveError && !hasFrame ? (
        <div className="mp-card mp-muted" style={{ fontSize: 11 }}>
          {liveError}
        </div>
      ) : null}

      {/* Tear-Free, Flicker-Free GPU Canvas Mirror */}
      <div style={{ textAlign: "center" }}>
        <div
          className="mp-canvas-wrap"
          style={{ aspectRatio: `${liveCoordW} / ${liveCoordH}`, height: 460 }}
        >
          <canvas
            ref={canvasRef}
            className="mp-canvas-img"
            style={{ width: "100%", height: "100%" }}
          />
          {!hasFrame && (
            <div
              className="mp-muted"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 16,
                pointerEvents: "none",
              }}
            >
              {liveEnabled ? "Connecting live device mirror..." : "Mirror paused"}
            </div>
          )}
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
