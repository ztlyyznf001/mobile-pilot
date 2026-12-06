"""Tunneld probing and iOS service provider helpers."""

from __future__ import annotations

import asyncio
import importlib.metadata
import inspect
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any

DEFAULT_TUNNELD_URL = os.environ.get("MOBILE_PILOT_TUNNELD_URL", "http://127.0.0.1:49151")


def get_pymobiledevice3_version() -> str | None:
    try:
        return importlib.metadata.version("pymobiledevice3")
    except importlib.metadata.PackageNotFoundError:
        try:
            import pymobiledevice3  # type: ignore

            return getattr(pymobiledevice3, "__version__", "installed")
        except Exception:
            return None


def probe_tunneld(tunneld_url: str = DEFAULT_TUNNELD_URL, timeout: float = 0.25) -> tuple[bool, list[dict[str, Any]]]:
    """Probe local pymobiledevice3 tunneld HTTP endpoint for active iOS 17+ RSD tunnels."""
    try:
        req = urllib.request.Request(f"{tunneld_url.rstrip('/')}/", method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip() else {}
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
        return False, []

    devices: list[dict[str, Any]] = []
    if isinstance(data, dict):
        for udid, entries in data.items():
            items = entries if isinstance(entries, list) else [entries]
            for item in items:
                if not isinstance(item, dict):
                    continue
                addr = item.get("tunnel-address") or item.get("address") or item.get("host")
                port = item.get("tunnel-port") or item.get("port")
                if addr and port is not None:
                    devices.append(
                        {
                            "udid": str(udid),
                            "address": str(addr),
                            "port": int(port),
                            "interface": item.get("interface"),
                        }
                    )
    return True, devices


def get_capabilities(tunneld_url: str = DEFAULT_TUNNELD_URL) -> dict[str, Any]:
    pmd3_ver = get_pymobiledevice3_version()
    reachable, tunnels = probe_tunneld(tunneld_url)
    return {
        "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "pymobiledevice3Installed": pmd3_ver is not None,
        "pymobiledevice3Version": pmd3_ver,
        "tunneldReachable": reachable,
        "tunneldUrl": tunneld_url,
        "tunnelDevices": tunnels,
    }


def _run_maybe_async(value: Any) -> Any:
    if inspect.isawaitable(value):
        return asyncio.run(value)
    return value


def connect_rsd(udid: str, tunneld_url: str = DEFAULT_TUNNELD_URL) -> Any | None:
    """Connect to an iOS 17+ RemoteServiceDiscoveryService via tunneld."""
    reachable, tunnels = probe_tunneld(tunneld_url)
    if not reachable:
        return None
    target = next((t for t in tunnels if t["udid"] == udid), None)
    if not target:
        return None

    from pymobiledevice3.remote.remote_service_discovery import (  # type: ignore
        RemoteServiceDiscoveryService,
    )

    rsd = RemoteServiceDiscoveryService((target["address"], int(target["port"])))
    _run_maybe_async(rsd.connect())
    return rsd


def connect_lockdown(udid: str) -> Any:
    """Connect to classic usbmux lockdown client (fallback for iOS <=16 or non-DVT services)."""
    from pymobiledevice3.lockdown import create_using_usbmux  # type: ignore

    return create_using_usbmux(serial=udid)


def open_service_provider(udid: str, tunneld_url: str = DEFAULT_TUNNELD_URL) -> tuple[Any, str]:
    """Open best available service provider for a physical iOS device (RSD first, lockdown fallback)."""
    rsd = connect_rsd(udid, tunneld_url)
    if rsd is not None:
        return rsd, "rsd"
    return connect_lockdown(udid), "lockdown"


def close_provider(provider: Any) -> None:
    if provider is None:
        return
    try:
        close_fn = getattr(provider, "close", None)
        if callable(close_fn):
            _run_maybe_async(close_fn())
    except Exception:
        pass
