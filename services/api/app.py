from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from services.api.auth.tokens import AuthenticationError
from services.api.config import ApiSettings, load_settings
from services.api.routers.admin import router as admin_router
from services.api.routers.auth import router as auth_router
from services.api.routers.dispatch import router as dispatch_router
from services.api.routers.events import router as events_router
from services.api.routers.gis import router as gis_router
from services.api.routers.incidents import router as incidents_router
from services.api.routers.media import router as media_router
from services.api.routers.reports import router as reports_router
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import (
    ConflictError,
    ForbiddenError,
    MediaStorage,
    NotFoundError,
    StorageBackend,
    ValidationError,
)
from services.api.storage.media_local import LocalDiskMediaStorage
from services.api.storage.sqlite.store import SqliteStorageBackend


def _build_storage(settings: ApiSettings) -> StorageBackend:
    if settings.storage_backend == "sqlite":
        return SqliteStorageBackend(settings.sqlite_path)
    raise ValueError(f"Unsupported storage backend for Stage 1: {settings.storage_backend!r}")


def _build_media(settings: ApiSettings) -> MediaStorage:
    if settings.media_backend == "local":
        return LocalDiskMediaStorage(
            root=settings.media_root,
            signing_secret=settings.jwt_secret,
            max_upload_bytes=settings.max_upload_bytes,
        )
    raise ValueError(f"Unsupported media backend for Stage 1: {settings.media_backend!r}")


def create_app(
    settings: ApiSettings | None = None,
    storage: StorageBackend | None = None,
    media: MediaStorage | None = None,
) -> FastAPI:
    resolved_settings = load_settings() if settings is None else settings
    owns_storage = storage is None
    resolved_storage = _build_storage(resolved_settings) if storage is None else storage
    resolved_storage.migrate()
    resolved_media = _build_media(resolved_settings) if media is None else media

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        try:
            yield
        finally:
            if owns_storage:
                resolved_storage.close()

    app = FastAPI(title="DEAR API", version="0.1.0", lifespan=lifespan)
    app.state.settings = resolved_settings
    app.state.storage = resolved_storage
    app.state.media = resolved_media
    app.state.outbox_broker = OutboxBroker()

    if resolved_settings.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(resolved_settings.cors_origins),
            allow_credentials="*" not in resolved_settings.cors_origins,
            allow_methods=["*"],
            allow_headers=["*"],
        )

    @app.exception_handler(AuthenticationError)
    async def _handle_auth_error(_: Request, exc: AuthenticationError) -> JSONResponse:
        return JSONResponse(
            status_code=401,
            content={"detail": str(exc)},
            headers={"WWW-Authenticate": "Bearer"},
        )

    @app.exception_handler(NotFoundError)
    async def _handle_not_found(_: Request, exc: NotFoundError) -> JSONResponse:
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    @app.exception_handler(ForbiddenError)
    async def _handle_forbidden(_: Request, exc: ForbiddenError) -> JSONResponse:
        return JSONResponse(status_code=403, content={"detail": str(exc)})

    @app.exception_handler(ConflictError)
    async def _handle_conflict(_: Request, exc: ConflictError) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content={
                "code": exc.code,
                "detail": exc.detail,
                "currentVersion": exc.current_version,
                "currentHazardRevision": exc.current_hazard_revision,
            },
        )

    @app.exception_handler(ValidationError)
    async def _handle_validation(_: Request, exc: ValidationError) -> JSONResponse:
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    @app.get("/health", tags=["system"])
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "env": resolved_settings.env,
            "storageBackend": resolved_settings.storage_backend,
            "mediaBackend": resolved_settings.media_backend,
        }

    app.include_router(auth_router)
    app.include_router(admin_router)
    app.include_router(incidents_router)
    app.include_router(media_router)
    app.include_router(reports_router)
    app.include_router(gis_router)
    app.include_router(dispatch_router)
    app.include_router(events_router)

    if resolved_settings.serve_static and resolved_settings.static_dir.is_dir():
        static_root = resolved_settings.static_dir.resolve()
        index_html = static_root / "index.html"

        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa(full_path: str) -> FileResponse:
            if full_path == "health" or full_path == "api" or full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not Found")
            if full_path:
                candidate = (static_root / full_path).resolve()
                if candidate.is_relative_to(static_root) and candidate.is_file():
                    return FileResponse(candidate)
            if index_html.is_file():
                return FileResponse(index_html)
            raise HTTPException(status_code=404, detail="Not Found")

    return app
