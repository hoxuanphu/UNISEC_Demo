from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from services.api.auth.dependencies import (
    get_current_actor,
    get_media,
    get_outbox_broker,
    get_settings,
    get_storage,
)
from services.api.auth.rbac import Actor
from services.api.config import ApiSettings
from services.api.services import reports as reports_service
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import MediaStorage, StorageBackend

router = APIRouter(prefix="/api/v1", tags=["reports"])


class CreateSubmissionRequest(BaseModel):
    idempotencyKey: str
    deviceId: str | None = None
    kind: str
    locationSource: str
    accuracyM: float | None = None
    observedAt: str | None = None
    observedLocalTime: str | None = None
    note: str | None = None
    geom: dict[str, Any]
    mediaIds: list[str] | None = None
    extra: dict[str, Any] | None = None


class AttachSubmissionMediaRequest(BaseModel):
    idempotencyKey: str
    mediaId: str
    exif: dict[str, Any] | None = None
    appCapture: dict[str, Any] | None = None
    durationS: float | None = None


class ReviewSubmissionRequest(BaseModel):
    status: str
    note: str | None = None
    ifVersion: int


@router.post("/incidents/{incident_id}/submissions", status_code=status.HTTP_201_CREATED)
def create_submission(
    incident_id: str,
    body: CreateSubmissionRequest,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> JSONResponse:
    result, created = reports_service.create_submission(
        storage,
        actor=actor,
        incident_id=incident_id,
        idempotency_key=body.idempotencyKey,
        device_id=body.deviceId,
        kind=body.kind,
        location_source=body.locationSource,
        accuracy_m=body.accuracyM,
        observed_at=body.observedAt,
        observed_local_time=body.observedLocalTime,
        note=body.note,
        geom=body.geom,
        media_ids=body.mediaIds,
        extra=body.extra,
        outbox_broker=outbox_broker,
    )
    return JSONResponse(
        content=result,
        status_code=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


@router.get("/incidents/{incident_id}/submissions")
def list_submissions(
    incident_id: str,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
) -> list[dict]:
    return reports_service.list_submissions(
        storage,
        actor=actor,
        incident_id=incident_id,
    )


@router.get("/submissions/{submission_id}")
def get_submission(
    submission_id: str,
    actor: Actor = Depends(get_current_actor),
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return reports_service.get_submission(
        storage,
        media,
        settings,
        actor=actor,
        submission_id=submission_id,
    )


@router.post("/submissions/{submission_id}/media", status_code=status.HTTP_201_CREATED)
def attach_submission_media(
    submission_id: str,
    body: AttachSubmissionMediaRequest,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> JSONResponse:
    result, created = reports_service.attach_submission_media(
        storage,
        actor=actor,
        submission_id=submission_id,
        idempotency_key=body.idempotencyKey,
        media_id=body.mediaId,
        exif=body.exif,
        app_capture=body.appCapture,
        duration_s=body.durationS,
        outbox_broker=outbox_broker,
    )
    return JSONResponse(
        content=result,
        status_code=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


@router.patch("/submissions/{submission_id}/review")
def review_submission(
    submission_id: str,
    body: ReviewSubmissionRequest,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict:
    return reports_service.review_submission(
        storage,
        actor=actor,
        submission_id=submission_id,
        status=body.status,
        note=body.note,
        if_version=body.ifVersion,
        outbox_broker=outbox_broker,
    )
