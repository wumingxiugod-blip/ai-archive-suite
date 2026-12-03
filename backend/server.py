"""FastAPI local daemon server for AI Archive Suite."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field

from backend import __version__
from backend.config import DEFAULT_CONFIG_PATH, load_config, save_config
from backend.importers.manager import import_archive_bytes
from backend.storage import ArchiveStorage
from backend.watchers.manager import DesktopWatcherManager


class AttachmentPayload(BaseModel):
    data_url: Optional[str] = None
    filename: str = ""
    alt: str = ""
    original_url: str = ""


class MessagePayload(BaseModel):
    role: str = "assistant"
    speaker: str = ""
    content: str = ""
    created_at: str = ""
    attachments: List[AttachmentPayload] = Field(default_factory=list)


class IngestRequest(BaseModel):
    platform: str
    account_id: str = "default"
    external_id: str = ""
    title: str = "Untitled Conversation"
    url: str = ""
    source_type: str = "web"
    created_at: str = ""
    updated_at: str = ""
    messages: List[MessagePayload] = Field(default_factory=list)


class SettingsUpdateRequest(BaseModel):
    convert_images_to_webp: Optional[bool] = None
    webp_quality: Optional[int] = None
    save_raw_json: Optional[bool] = None
    desktop_watch_enabled: Optional[bool] = None
    desktop_poll_interval_sec: Optional[int] = None


def create_app(config_path: Path | None = None, start_watchers: bool = True) -> FastAPI:
    cfg_path = config_path or DEFAULT_CONFIG_PATH
    cfg = load_config(cfg_path)

    storage = ArchiveStorage(
        archive_dir=cfg["archive_dir"],
        convert_images_to_webp=bool(cfg.get("convert_images_to_webp", True)),
        webp_quality=int(cfg.get("webp_quality", 88)),
        save_raw_json=bool(cfg.get("save_raw_json", True)),
    )
    watcher_mgr = DesktopWatcherManager(cfg, storage)

    app = FastAPI(title="AI Archive Suite", version=__version__)
    app.state.config = cfg
    app.state.config_path = cfg_path
    app.state.storage = storage
    app.state.watcher_mgr = watcher_mgr

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    if start_watchers:
        @app.on_event("startup")
        def _on_startup() -> None:
            watcher_mgr.start_background()

        @app.on_event("shutdown")
        def _on_shutdown() -> None:
            watcher_mgr.stop()

    web_index = Path(__file__).resolve().parent / "web" / "index.html"

    @app.get("/", response_class=HTMLResponse)
    def index_page() -> HTMLResponse:
        if not web_index.exists():
            return HTMLResponse("<h1>AI Archive Suite Daemon Running</h1>")
        return HTMLResponse(web_index.read_text(encoding="utf-8"))

    @app.get("/api/health")
    def health() -> Dict[str, Any]:
        return {
            "status": "ok",
            "version": __version__,
            "archive_dir": str(storage.archive_dir),
            "webp_enabled": storage.convert_images_to_webp,
        }

    @app.post("/api/ingest")
    def ingest_conversation(payload: IngestRequest) -> Dict[str, Any]:
        msgs = [
            {
                "role": m.role,
                "speaker": m.speaker,
                "content": m.content,
                "created_at": m.created_at,
                "attachments": [(a.model_dump() if hasattr(a, "model_dump") else a.dict()) for a in m.attachments],
            }
            for m in payload.messages
        ]
        result = storage.upsert_conversation(
            platform=payload.platform,
            account_id=payload.account_id,
            external_id=payload.external_id,
            title=payload.title,
            messages=msgs,
            url=payload.url,
            source_type=payload.source_type,
            created_at=payload.created_at,
            updated_at=payload.updated_at,
        )
        return result

    @app.get("/api/conversations")
    def list_conversations(
        platform: str = Query(default=""),
        account_id: str = Query(default=""),
        q: str = Query(default=""),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
    ) -> Dict[str, Any]:
        items, total = storage.list_conversations(
            platform=platform,
            query=q,
            account_id=account_id,
            limit=limit,
            offset=offset,
        )
        return {"items": items, "total": total, "limit": limit, "offset": offset}

    @app.get("/api/conversations/{conv_id}")
    def get_conversation(conv_id: int) -> Dict[str, Any]:
        conv = storage.get_conversation(conv_id)
        if not conv:
            raise HTTPException(status_code=404, detail="Conversation not found")
        return conv

    @app.get("/api/assets/{asset_path:path}")
    def serve_asset(asset_path: str) -> FileResponse:
        clean = asset_path.lstrip("/")
        if clean.startswith("_assets/"):
            clean = clean[len("_assets/") :]
        target = (storage.assets_dir / clean).resolve()
        if not str(target).startswith(str(storage.assets_dir.resolve())) or not target.exists():
            raise HTTPException(status_code=404, detail="Asset not found")
        return FileResponse(str(target))

    @app.get("/api/stats")
    def get_stats() -> Dict[str, Any]:
        stats = storage.get_stats()
        stats["desktop_last_scan"] = watcher_mgr.last_scan_summary
        stats["settings"] = {
            "convert_images_to_webp": storage.convert_images_to_webp,
            "webp_quality": storage.webp_quality,
            "save_raw_json": storage.save_raw_json,
            "desktop_watch_enabled": cfg.get("desktop_watch_enabled", True),
            "desktop_poll_interval_sec": cfg.get("desktop_poll_interval_sec", 30),
        }
        return stats

    @app.post("/api/settings")
    def update_settings(req: SettingsUpdateRequest) -> Dict[str, Any]:
        if req.convert_images_to_webp is not None:
            cfg["convert_images_to_webp"] = req.convert_images_to_webp
            storage.convert_images_to_webp = req.convert_images_to_webp
        if req.webp_quality is not None:
            q = max(50, min(100, req.webp_quality))
            cfg["webp_quality"] = q
            storage.webp_quality = q
        if req.save_raw_json is not None:
            cfg["save_raw_json"] = req.save_raw_json
            storage.save_raw_json = req.save_raw_json
        if req.desktop_watch_enabled is not None:
            cfg["desktop_watch_enabled"] = req.desktop_watch_enabled
        if req.desktop_poll_interval_sec is not None:
            cfg["desktop_poll_interval_sec"] = max(10, req.desktop_poll_interval_sec)
        save_config(cfg, cfg_path)
        return {"status": "saved", "settings": cfg}

    @app.post("/api/desktop/scan")
    def trigger_desktop_scan() -> Dict[str, Any]:
        summary = watcher_mgr.scan_all()
        return {"status": "ok", "summary": summary}

    @app.post("/api/import")
    async def import_official_export(
        file: UploadFile = File(...),
        platform: str = Form(default="auto"),
        account_id: str = Form(default="default"),
        self_names: str = Form(default=""),
    ) -> Dict[str, Any]:
        raw = await file.read()
        if not raw:
            raise HTTPException(status_code=400, detail="上傳的檔案為空。")
        try:
            summary = import_archive_bytes(
                storage,
                file.filename or "export.json",
                raw,
                platform_hint=platform,
                account_id=account_id,
                self_names_raw=self_names,
            )
            return {"status": "ok", "summary": summary}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    return app
