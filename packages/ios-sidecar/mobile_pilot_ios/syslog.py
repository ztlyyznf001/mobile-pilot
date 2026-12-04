"""Real-device iOS syslog collector threads managed by the sidecar."""

from __future__ import annotations

import datetime as dt
import threading
import time
from typing import Any, Callable

from .tunnel import DEFAULT_TUNNELD_URL, close_provider, open_service_provider

EmitFn = Callable[[str, dict[str, Any]], None]

_LEVEL_MAP = {
    "debug": "debug",
    "info": "info",
    "notice": "info",
    "default": "info",
    "warning": "warn",
    "warn": "warn",
    "error": "error",
    "fault": "fatal",
    "critical": "fatal",
}


def _normalize_level(raw: Any) -> str:
    if raw is None:
        return "info"
    name = getattr(raw, "name", None)
    text = str(name if name is not None else raw).lower()
    for key, mapped in _LEVEL_MAP.items():
        if key in text:
            return mapped
    return "info"


class SyslogSession:
    def __init__(
        self,
        udid: str,
        emit: EmitFn,
        process_filter: str | None = None,
        tunneld_url: str = DEFAULT_TUNNELD_URL,
    ) -> None:
        self.udid = udid
        self.emit = emit
        self.process_filter = process_filter.lower() if process_filter else None
        self.tunneld_url = tunneld_url
        self._stop_event = threading.Event()
        self._provider: Any = None
        self._thread = threading.Thread(target=self._run, name=f"syslog-{udid[:8]}", daemon=True)
        self.backend = "pending"

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        close_provider(self._provider)
        if self._thread.is_alive():
            self._thread.join(timeout=2.0)

    def _run(self) -> None:
        try:
            provider, mode = open_service_provider(self.udid, self.tunneld_url)
            self._provider = provider
            self.backend = f"pymobiledevice3-ostraceservice-{mode}"

            from pymobiledevice3.services.os_trace import OsTraceService  # type: ignore

            service = OsTraceService(lockdown=provider)
            for entry in service.syslog():
                if self._stop_event.is_set():
                    break
                process_name = (
                    getattr(entry, "filename", None)
                    or getattr(entry, "image_name", None)
                    or ""
                )
                if "/" in process_name:
                    process_name = process_name.rsplit("/", 1)[-1]
                if self.process_filter and self.process_filter not in process_name.lower():
                    continue

                ts_obj = getattr(entry, "timestamp", None)
                if isinstance(ts_obj, dt.datetime):
                    iso_ts = ts_obj.isoformat()
                    epoch_ms = int(ts_obj.timestamp() * 1000)
                else:
                    now = time.time()
                    iso_ts = dt.datetime.fromtimestamp(now, tz=dt.timezone.utc).isoformat()
                    epoch_ms = int(now * 1000)

                label = getattr(entry, "label", None)
                tag = None
                if label is not None:
                    subsystem = getattr(label, "subsystem", None) or ""
                    category = getattr(label, "category", None) or ""
                    tag = ":".join(part for part in (subsystem, category) if part) or None

                self.emit(
                    "syslog.entry",
                    {
                        "udid": self.udid,
                        "timestamp": iso_ts,
                        "epochMs": epoch_ms,
                        "level": _normalize_level(getattr(entry, "level", None)),
                        "source": "native",
                        "tag": tag,
                        "process": process_name or None,
                        "pid": getattr(entry, "pid", None),
                        "message": str(getattr(entry, "message", "")),
                    },
                )
        except Exception as exc:
            if not self._stop_event.is_set():
                self.emit(
                    "syslog.error",
                    {
                        "udid": self.udid,
                        "error": str(exc),
                        "backend": self.backend,
                    },
                )
        finally:
            close_provider(self._provider)
            self._provider = None


class SyslogManager:
    def __init__(self, emit: EmitFn, tunneld_url: str = DEFAULT_TUNNELD_URL) -> None:
        self._emit = emit
        self._tunneld_url = tunneld_url
        self._lock = threading.Lock()
        self._sessions: dict[str, SyslogSession] = {}

    def start(self, udid: str, process_filter: str | None = None) -> dict[str, Any]:
        with self._lock:
            existing = self._sessions.get(udid)
            if existing is not None:
                existing.stop()
            session = SyslogSession(
                udid=udid,
                emit=self._emit,
                process_filter=process_filter,
                tunneld_url=self._tunneld_url,
            )
            self._sessions[udid] = session
            session.start()
            return {"started": True, "udid": udid, "processFilter": process_filter}

    def stop(self, udid: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.pop(udid, None)
        if session is not None:
            session.stop()
            return {"stopped": True, "udid": udid}
        return {"stopped": False, "udid": udid}

    def stop_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for session in sessions:
            session.stop()
