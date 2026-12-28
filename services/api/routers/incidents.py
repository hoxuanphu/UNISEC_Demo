from __future__ import annotations

from fastapi import APIRouter, Depends, Query, status
from fastapi.responses import FileResponse
from pydantic import BaseModel

from services.api.auth.dependencies import (
    get_current_actor,
    get_media,
    get_outbox_broker,
    get_storage,
    require_incident_permission,
)
from services.api.auth.rbac import Actor, IncidentActor
from services.api.services import hazards as hazards_service
from services.api.services import incidents as incidents_service
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import MediaStorage, StorageBackend

router = APIRouter(prefix="/api/v1", tags=["incidents"])


class PublishRevisionRequest(BaseModel):
    expectedHazardRevision: int
    note: str | None = None


class CreateRoadAssessmentRequest(BaseModel):
    roadId: str
    status: str
    vehiclePassable: str
    sourceKind: str = "field-assessment"
    observedAt: str | None = None
    note: str | None = None
    revisionId: str | None = None


@router.get("/incidents")
def list_incidents(
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
) -> list[dict]:
    return incidents_service.list_incidents(storage, actor)


@router.get("/incidents/{incident_id}/manifest")
def get_manifest(
    revision: int | None = Query(default=None, ge=1),
    incident_actor: IncidentActor = Depends(require_incident_permission("incident:read")),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return incidents_service.get_manifest(
        storage,
        media,
        incident_actor.incident_id,
        revision=revision,
    )


@router.get("/incidents/{incident_id}/workspace")
def get_workspace(
    revision: int | None = Query(default=None, ge=1),
    incident_actor: IncidentActor = Depends(require_incident_permission("incident:read")),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> dict:
    return incidents_service.get_workspace(
        storage,
        media,
        incident_actor.incident_id,
        revision=revision,
    )


@router.get("/incidents/{incident_id}/revisions")
def list_revisions(
    incident_actor: IncidentActor = Depends(require_incident_permission("incident:read")),
    storage: StorageBackend = Depends(get_storage),
) -> list[dict]:
    return incidents_service.list_revisions(storage, incident_actor.incident_id)


@router.post("/incidents/{incident_id}/revisions/publish", status_code=status.HTTP_201_CREATED)
def publish_revision(
    body: PublishRevisionRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("revision:publish")),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict:
    return incidents_service.publish_revision(
        storage,
        media,
        incident_actor=incident_actor,
        expected_hazard_revision=body.expectedHazardRevision,
        note=body.note,
        outbox_broker=outbox_broker,
    )


@router.get("/incidents/{incident_id}/assets/{asset_path:path}")
def get_incident_asset(
    asset_path: str,
    incident_actor: IncidentActor = Depends(require_incident_permission("incident:read")),
    storage: StorageBackend = Depends(get_storage),
    media: MediaStorage = Depends(get_media),
) -> FileResponse:
    target, media_type = incidents_service.resolve_incident_asset(
        storage,
        media,
        incident_actor.incident_id,
        asset_path,
    )
    return FileResponse(
        path=target,
        media_type=media_type,
        headers={
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/incidents/{incident_id}/eo-assets")
def list_eo_assets(
    bbox: str | None = Query(default=None),
    incident_actor: IncidentActor = Depends(require_incident_permission("eo:read")),
    storage: StorageBackend = Depends(get_storage),
) -> list[dict]:
    return incidents_service.list_eo_assets(
        storage,
        incident_actor.incident_id,
        bbox=bbox,
    )


@router.get("/incidents/{incident_id}/public-summary")
def get_public_summary(
    incident_id: str,
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return incidents_service.get_public_summary(storage, incident_id)


@router.post("/incidents/{incident_id}/road-assessments", status_code=status.HTTP_201_CREATED)
def create_road_assessment(
    body: CreateRoadAssessmentRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("road:assess")),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict:
    return hazards_service.create_road_assessment(
        storage,
        incident_actor=incident_actor,
        road_id=body.roadId,
        status=body.status,
        vehicle_passable=body.vehiclePassable,
        source_kind=body.sourceKind,
        observed_at=body.observedAt,
        note=body.note,
        revision_id=body.revisionId,
        outbox_broker=outbox_broker,
    )
