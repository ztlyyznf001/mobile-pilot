"""Real-device iOS screenshot and device discovery helpers."""

from __future__ import annotations

import base64
from typing import Any

from .tunnel import DEFAULT_TUNNELD_URL, close_provider, open_service_provider


def list_usbmux_devices() -> list[dict[str, Any]]:
    from pymobiledevice3.usbmux import list_devices  # type: ignore

    results: list[dict[str, Any]] = []
    for dev in list_devices():
        results.append(
            {
                "udid": getattr(dev, "serial", ""),
                "connectionType": str(getattr(dev, "connection_type", "unknown")).lower(),
            }
        )
    return results


def take_screenshot(udid: str, tunneld_url: str = DEFAULT_TUNNELD_URL) -> dict[str, Any]:
    """Capture a PNG screenshot from a physical iOS device via DVT (iOS 17+) or Screenshotr."""
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        if mode == "rsd":
            from pymobiledevice3.services.dvt.dvt_secure_socket_proxy import (  # type: ignore
                DvtSecureSocketProxyService,
            )
            from pymobiledevice3.services.dvt.instruments.screenshot import (  # type: ignore
                Screenshot,
            )

            with DvtSecureSocketProxyService(lockdown=provider) as dvt:
                png_bytes = Screenshot(dvt).get_screenshot()
            backend = "pymobiledevice3-dvt-rsd"
        else:
            from pymobiledevice3.services.screenshot import ScreenshotService  # type: ignore

            png_bytes = ScreenshotService(lockdown=provider).take_screenshot()
            backend = "pymobiledevice3-screenshot-lockdown"

        return {
            "udid": udid,
            "mimeType": "image/png",
            "backend": backend,
            "byteSize": len(png_bytes),
            "base64": base64.b64encode(png_bytes).decode("ascii"),
        }
    finally:
        close_provider(provider)
