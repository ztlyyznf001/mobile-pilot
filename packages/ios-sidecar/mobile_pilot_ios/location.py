"""Physical iOS 17+ GPS location simulation via pymobiledevice3 DVT."""

from __future__ import annotations

from typing import Any

from .tunnel import DEFAULT_TUNNELD_URL, close_provider, open_service_provider


def simulate_location(
    udid: str,
    latitude: float | None = None,
    longitude: float | None = None,
    clear: bool = False,
    tunneld_url: str = DEFAULT_TUNNELD_URL,
) -> dict[str, Any]:
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        if mode == "rsd":
            from pymobiledevice3.services.dvt.dvt_secure_socket_proxy import (  # type: ignore
                DvtSecureSocketProxyService,
            )
            from pymobiledevice3.services.dvt.instruments.location_simulation import (  # type: ignore
                LocationSimulation,
            )

            with DvtSecureSocketProxyService(lockdown=provider) as dvt:
                sim = LocationSimulation(dvt)
                if clear:
                    sim.clear()
                else:
                    if latitude is None or longitude is None:
                        raise ValueError("latitude and longitude are required unless clear=True")
                    sim.set(float(latitude), float(longitude))
            backend = "pymobiledevice3-dvt-rsd"
        else:
            from pymobiledevice3.services.simulate_location import (  # type: ignore
                DtSimulateLocation,
            )

            svc = DtSimulateLocation(lockdown=provider)
            if clear:
                svc.clear()
            else:
                if latitude is None or longitude is None:
                    raise ValueError("latitude and longitude are required unless clear=True")
                svc.set(float(latitude), float(longitude))
            backend = "pymobiledevice3-simulate-location-lockdown"

        return {
            "success": True,
            "udid": udid,
            "backend": backend,
            "cleared": clear,
            "latitude": latitude,
            "longitude": longitude,
        }
    finally:
        close_provider(provider)
