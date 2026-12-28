from __future__ import annotations

from fastapi import APIRouter, Depends, Request, status
from fastapi.responses import FileResponse
from pydantic import BaseModel

from services.api.auth.dependencies import (
    get_current_actor,
    get_media,
    get_settings,
    get_storage,
)
from services.api.auth.rbac import Actor
from services.api.config import ApiSettings
from services.api.services import media as media_service
from services.api.storage.base import MediaStorage, StorageBackend, ValidationError

router = APIRouter(prefix="/api/v1/media", tags=["media"])


class PresignMediaRequest(BaseModel):
    incidentId: str
    mediaType: str
    mime: str
    byteLength: int
    sha256: str


@router.post("/presign", status_code=status.HTTP_201_CREATED)
def presign_media_upload(
    body: PresignMediaRequest,
    actor: Actor = Depends(get_current_actor),
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return media_service.presign_upload(
        storage,
        media,
        settings,
        actor=actor,
        incident_id=body.incidentId,
        media_type=body.mediaType,
        mime=body.mime,
        byte_length=body.byteLength,
        sha256=body.sha256,
    )


@router.put("/upload/{token}")
async def upload_media_by_token(
    token: str,
    request: Request,
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    # Verify token and size limits before streaming request body bytes into memory.
    claims = media.verify_token(token, "upload")
    expected_bytes = int(claims["expected_bytes"])
    max_allowed = min(expected_bytes, settings.max_upload_bytes)

    raw_content_length = request.headers.get("content-length")
    if raw_content_length is not None:
        try:
            content_length = int(raw_content_length)
        except ValueError as exc:
            raise ValidationError("Invalid Content-Length header") from exc
        if content_length < 0 or content_length > max_allowed or content_length != expected_bytes:
            raise ValidationError(
                f"Upload size mismatch: expected {expected_bytes} bytes, got {content_length}"
            )

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        if not chunk:
            continue
        total += len(chunk)
        if total > max_allowed:
            raise ValidationError(
                f"Upload size exceeds allowed limit ({max_allowed} bytes)"
            )
        chunks.append(chunk)

    return media_service.upload_by_token(
        storage,
        media,
        claims=claims,
        data=b"".join(chunks),
    )


@router.post("/{media_id}/complete")
def complete_media_upload(
    media_id: str,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return media_service.complete_upload(
        storage,
        media,
        actor=actor,
        media_id=media_id,
    )


@router.get("/{media_id}/url")
def get_media_download_url(
    media_id: str,
    actor: Actor = Depends(get_current_actor),
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return media_service.get_download_url(
        storage,
        media,
        settings,
        actor=actor,
        media_id=media_id,
    )


@router.get("/download/{token}")
def download_media_by_token(
    token: str,
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> FileResponse:
    target, media_type = media_service.resolve_download_target(
        storage,
        media,
        token=token,
    )
    return FileResponse(
        path=target,
        media_type=media_type,
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
