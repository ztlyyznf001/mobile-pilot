"""Line-delimited JSON-RPC 2.0 stdio server for iOS physical device operations."""

from __future__ import annotations

import json
import sys
import threading
from typing import Any, Callable, TextIO

from . import __version__
from .crash_reports import list_crashes, pull_crash
from .location import simulate_location
from .screenshot import list_usbmux_devices, take_screenshot
from .syslog import SyslogManager
from .tunnel import DEFAULT_TUNNELD_URL, get_capabilities, get_pymobiledevice3_version, probe_tunneld
from .webinspector import webinspector_dom_query, webinspector_eval, webinspector_list

ERR_PARSE = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL = -32603
ERR_DEPENDENCY_MISSING = -32001


class SidecarServer:
    def __init__(
        self,
        out_stream: TextIO | None = None,
        tunneld_url: str = DEFAULT_TUNNELD_URL,
    ) -> None:
        self._out = out_stream or sys.stdout
        self._write_lock = threading.Lock()
        self._tunneld_url = tunneld_url
        self._syslog = SyslogManager(self.emit_notification, tunneld_url=tunneld_url)
        self._handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
            "ping": self._handle_ping,
            "capabilities": self._handle_capabilities,
            "check_tunnel": self._handle_check_tunnel,
            "list_devices": self._handle_list_devices,
            "syslog_start": self._handle_syslog_start,
            "syslog_stop": self._handle_syslog_stop,
            "screenshot": self._handle_screenshot,
            "list_crashes": self._handle_list_crashes,
            "pull_crash": self._handle_pull_crash,
            "webinspector_list": self._handle_webinspector_list,
            "webinspector_eval": self._handle_webinspector_eval,
            "webinspector_dom": self._handle_webinspector_dom,
            "simulate_location": self._handle_simulate_location,
        }

    def _write_json(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False)
        with self._write_lock:
            self._out.write(line + "\n")
            self._out.flush()

    def emit_notification(self, method: str, params: dict[str, Any]) -> None:
        self._write_json({"jsonrpc": "2.0", "method": method, "params": params})

    def _require_pmd3(self) -> None:
        if get_pymobiledevice3_version() is None:
            raise LookupError(
                "pymobiledevice3 is not installed in the sidecar Python environment. "
                "Install it with: uv sync --directory packages/ios-sidecar"
            )

    def _handle_ping(self, _params: dict[str, Any]) -> dict[str, Any]:
        return {"ok": True, "version": __version__}

    def _handle_capabilities(self, _params: dict[str, Any]) -> dict[str, Any]:
        return get_capabilities(self._tunneld_url)

    def _handle_check_tunnel(self, params: dict[str, Any]) -> dict[str, Any]:
        url = str(params.get("tunneldUrl") or self._tunneld_url)
        reachable, devices = probe_tunneld(url)
        return {"reachable": reachable, "tunneldUrl": url, "devices": devices}

    def _handle_list_devices(self, _params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        return {"devices": list_usbmux_devices()}

    def _handle_syslog_start(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        process_filter = params.get("processFilter")
        if process_filter is not None and not isinstance(process_filter, str):
            raise ValueError("processFilter must be a string")
        return self._syslog.start(udid=udid, process_filter=process_filter)

    def _handle_syslog_stop(self, params: dict[str, Any]) -> dict[str, Any]:
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        return self._syslog.stop(udid=udid)

    def _handle_screenshot(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        return take_screenshot(udid=udid, tunneld_url=self._tunneld_url)

    def _handle_list_crashes(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        process_filter = params.get("processFilter")
        limit = int(params.get("limit") or 10)
        return list_crashes(
            udid=udid,
            process_filter=str(process_filter) if process_filter else None,
            limit=limit,
            tunneld_url=self._tunneld_url,
        )

    def _handle_pull_crash(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        remote_path = params.get("remotePath")
        output_dir = params.get("outputDir")
        if not udid or not remote_path or not output_dir:
            raise ValueError("Missing required parameters: udid, remotePath, outputDir")
        return pull_crash(
            udid=str(udid),
            remote_path=str(remote_path),
            output_dir=str(output_dir),
            tunneld_url=self._tunneld_url,
        )

    def _handle_webinspector_list(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        return webinspector_list(udid=udid, tunneld_url=self._tunneld_url)

    def _handle_webinspector_eval(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        app_id = params.get("appId")
        page_id = params.get("pageId")
        expression = params.get("expression")
        if not udid or not app_id or page_id is None or not expression:
            raise ValueError("Missing required parameters: udid, appId, pageId, expression")
        return webinspector_eval(
            udid=str(udid),
            app_id=str(app_id),
            page_id=int(page_id),
            expression=str(expression),
            tunneld_url=self._tunneld_url,
        )

    def _handle_webinspector_dom(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        app_id = params.get("appId")
        page_id = params.get("pageId")
        selector = params.get("selector")
        limit = int(params.get("limit") or 20)
        if not udid or not app_id or page_id is None or not selector:
            raise ValueError("Missing required parameters: udid, appId, pageId, selector")
        return webinspector_dom_query(
            udid=str(udid),
            app_id=str(app_id),
            page_id=int(page_id),
            selector=str(selector),
            limit=limit,
            tunneld_url=self._tunneld_url,
        )

    def _handle_simulate_location(self, params: dict[str, Any]) -> dict[str, Any]:
        self._require_pmd3()
        udid = params.get("udid")
        if not udid or not isinstance(udid, str):
            raise ValueError("Missing required parameter: udid")
        clear = bool(params.get("clear", False))
        lat = params.get("latitude")
        lon = params.get("longitude")
        return simulate_location(
            udid=udid,
            latitude=float(lat) if lat is not None else None,
            longitude=float(lon) if lon is not None else None,
            clear=clear,
            tunneld_url=self._tunneld_url,
        )

    def handle_line(self, raw_line: str) -> dict[str, Any] | None:
        line = raw_line.strip()
        if not line:
            return None

        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": ERR_PARSE, "message": f"Invalid JSON: {exc}"},
            }

        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or "method" not in msg:
            return {
                "jsonrpc": "2.0",
                "id": msg.get("id") if isinstance(msg, dict) else None,
                "error": {"code": ERR_INVALID_REQUEST, "message": "Invalid JSON-RPC 2.0 request"},
            }

        req_id = msg.get("id")
        method = str(msg["method"])
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": ERR_INVALID_PARAMS, "message": "params must be an object"},
            }

        handler = self._handlers.get(method)
        if handler is None:
            if req_id is None:
                return None
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": ERR_METHOD_NOT_FOUND, "message": f"Unknown method: {method}"},
            }

        try:
            result = handler(params)
            if req_id is None:
                return None
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except LookupError as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": ERR_DEPENDENCY_MISSING, "message": str(exc)},
            }
        except ValueError as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": ERR_INVALID_PARAMS, "message": str(exc)},
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": ERR_INTERNAL, "message": str(exc)},
            }

    def serve_forever(self, in_stream: TextIO | None = None) -> None:
        stream = in_stream or sys.stdin
        try:
            for line in stream:
                resp = self.handle_line(line)
                if resp is not None:
                    self._write_json(resp)
        finally:
            self._syslog.stop_all()


def main() -> None:
    server = SidecarServer()
    server.serve_forever()


if __name__ == "__main__":
    main()
