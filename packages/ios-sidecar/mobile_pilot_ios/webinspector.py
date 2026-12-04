"""Physical iOS WKWebView inspection via pymobiledevice3 WebInspector."""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from typing import Any

from .tunnel import DEFAULT_TUNNELD_URL, close_provider, open_service_provider


async def _list_targets_async(udid: str, tunneld_url: str) -> dict[str, Any]:
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        from pymobiledevice3.services.webinspector import WebinspectorService  # type: ignore

        inspector = WebinspectorService(lockdown=provider)
        await inspector.connect()
        try:
            await inspector.get_open_pages()
            targets: list[dict[str, Any]] = []
            connected_apps = getattr(inspector, "connected_application", {}) or {}
            app_pages = getattr(inspector, "application_pages", {}) or {}

            for app_id, pages in app_pages.items():
                app = connected_apps.get(app_id)
                app_name = getattr(app, "name", None) or str(app_id)
                bundle_id = getattr(app, "bundle", None)
                pid = getattr(app, "pid", None)
                page_iter = pages.values() if isinstance(pages, dict) else pages
                for page in page_iter:
                    page_id = getattr(page, "id_", None) or getattr(page, "id", 0)
                    title = getattr(page, "title", None) or "(untitled)"
                    url = getattr(page, "url", None) or ""
                    page_type = str(getattr(page, "type_", None) or "webview").lower()
                    targets.append(
                        {
                            "id": f"ios:{udid}:{app_id}:{page_id}",
                            "platform": "ios",
                            "deviceId": udid,
                            "appId": str(app_id),
                            "appName": str(app_name),
                            "bundleId": str(bundle_id) if bundle_id else None,
                            "pid": int(pid) if pid is not None else None,
                            "pageId": int(page_id) if page_id is not None else 0,
                            "title": str(title),
                            "url": str(url),
                            "type": "webview" if "web" in page_type else "page",
                            "backend": f"pymobiledevice3-webinspector-{mode}",
                        }
                    )
            return {
                "udid": udid,
                "backend": f"pymobiledevice3-webinspector-{mode}",
                "targets": targets,
            }
        finally:
            await inspector.close()
    finally:
        close_provider(provider)


async def _eval_in_page_async(
    udid: str,
    app_id: str,
    page_id: int,
    expression: str,
    tunneld_url: str,
) -> dict[str, Any]:
    provider, mode = open_service_provider(udid, tunneld_url)
    try:
        from pymobiledevice3.services.webinspector import WebinspectorService  # type: ignore

        inspector = WebinspectorService(lockdown=provider)
        await inspector.connect()
        try:
            await inspector.get_open_pages()
            connected_apps = getattr(inspector, "connected_application", {}) or {}
            app_pages = getattr(inspector, "application_pages", {}) or {}
            app = connected_apps.get(app_id)
            pages = app_pages.get(app_id) or {}
            page = pages.get(page_id) if isinstance(pages, dict) else None
            if app is None or page is None:
                raise ValueError(f"WKWebView target app={app_id} page={page_id} is no longer open")

            session = await inspector.inspector_session(app, page)
            await session.runtime_enable()
            raw = await session.runtime_evaluate(expression, return_by_value=True)
            result_obj = raw.get("result", {}) if isinstance(raw, dict) else {"value": raw}
            was_thrown = bool(raw.get("wasThrown")) if isinstance(raw, dict) else False

            if was_thrown:
                return {
                    "success": False,
                    "backend": f"pymobiledevice3-webinspector-{mode}",
                    "exception": str(result_obj.get("description") or result_obj.get("value") or raw),
                }

            return {
                "success": True,
                "backend": f"pymobiledevice3-webinspector-{mode}",
                "resultType": result_obj.get("type"),
                "value": result_obj.get("value", result_obj.get("description")),
            }
        finally:
            await inspector.close()
    finally:
        close_provider(provider)


def webinspector_list(udid: str, tunneld_url: str = DEFAULT_TUNNELD_URL) -> dict[str, Any]:
    return asyncio.run(_list_targets_async(udid, tunneld_url))


def webinspector_eval(
    udid: str,
    app_id: str,
    page_id: int,
    expression: str,
    tunneld_url: str = DEFAULT_TUNNELD_URL,
) -> dict[str, Any]:
    return asyncio.run(_eval_in_page_async(udid, app_id, page_id, expression, tunneld_url))


def webinspector_dom_query(
    udid: str,
    app_id: str,
    page_id: int,
    selector: str,
    limit: int = 20,
    tunneld_url: str = DEFAULT_TUNNELD_URL,
) -> dict[str, Any]:
    safe_sel = json.dumps(selector)
    script = (
        f"(() => {{"
        f"  const els = Array.from(document.querySelectorAll({safe_sel})).slice(0, {int(limit)});"
        f"  return els.map(el => ({{"
        f"    tag: el.tagName.toLowerCase(),"
        f"    id: el.id || undefined,"
        f"    classes: typeof el.className === 'string' && el.className ? el.className : undefined,"
        f"    text: (el.innerText || el.textContent || '').trim().slice(0, 200) || undefined,"
        f"    outerHtml: (el.outerHTML || '').slice(0, 600)"
        f"  }}));"
        f"}})()"
    )
    res = webinspector_eval(udid, app_id, page_id, script, tunneld_url)
    return {
        "success": bool(res.get("success")),
        "backend": res.get("backend", "pymobiledevice3-webinspector"),
        "timestamp": dt.datetime.now(dt.timezone.utc).isoformat(),
        "domMatches": res.get("value") if isinstance(res.get("value"), list) else [],
        "exception": res.get("exception"),
    }
