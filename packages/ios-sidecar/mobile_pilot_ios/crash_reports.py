"""Physical iOS crash report listing and extraction via pymobiledevice3."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .tunnel import DEFAULT_TUNNELD_URL, close_provider, open_service_provider


def list_crashes(
    udid: str,
    process_filter: str | None = None,
    limit: int = 10,
    tunneld_url: str = DEFAULT_TUNNELD_URL,
) -> dict[str, Any]:
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        from pymobiledevice3.services.crash_reports import CrashReportsManager  # type: ignore

        mgr = CrashReportsManager(lockdown=provider)
        files = mgr.ls(path="/", depth=2)
        filtered = [
            f
            for f in files
            if (f.endswith(".ips") or f.endswith(".crash") or f.endswith(".ips.synced"))
            and (not process_filter or process_filter.lower() in f.lower())
        ]
        # Reverse lexicographical puts newest ISO timestamps first
        filtered.sort(reverse=True)
        return {
            "udid": udid,
            "backend": f"pymobiledevice3-crash-reports-{mode}",
            "files": filtered[: max(1, min(limit, 50))],
        }
    finally:
        close_provider(provider)


def pull_crash(
    udid: str,
    remote_path: str,
    output_dir: str,
    tunneld_url: str = DEFAULT_TUNNELD_URL,
) -> dict[str, Any]:
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        from pymobiledevice3.services.crash_reports import CrashReportsManager  # type: ignore

        os.makedirs(output_dir, exist_ok=True)
        mgr = CrashReportsManager(lockdown=provider)
        mgr.pull(out=output_dir, entry=remote_path, erase=False)
        dest_file = Path(output_dir) / Path(remote_path).name
        if not dest_file.exists():
            # Search recursively in output_dir if CrashReportsManager preserved subdirs
            matches = list(Path(output_dir).rglob(Path(remote_path).name))
            if matches:
                dest_file = matches[0]
        return {
            "udid": udid,
            "backend": f"pymobiledevice3-crash-reports-{mode}",
            "remotePath": remote_path,
            "localPath": str(dest_file),
            "exists": dest_file.exists(),
        }
    finally:
        close_provider(provider)
