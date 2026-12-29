from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, StrictInt

from services.api.auth.dependencies import (
    get_current_actor,
    get_media,
    get_outbox_broker,
    get_storage,
)
from services.api.auth.rbac import Actor
from services.api.services.dispatch import DispatchService
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import MediaStorage, StorageBackend

router = APIRouter(prefix="/api/v1", tags=["dispatch"])


class DispatchLegInput(BaseModel):
    sequenceNo: StrictInt
    kind: str
    roadId: str | None = None
    fromIndex: StrictInt
    toIndex: StrictInt


class DispatchOptionInput(BaseModel):
    baseId: str | None = None
    mode: str
    isPrimary: bool = False
    direction: str = "outbound"
    routeGeom: dict[str, Any]
    legs: list[DispatchLegInput]


class IssueDispatchOrderRequest(BaseModel):
    idempotencyKey: str
    expectedHazardRevision: StrictInt
    teamId: str
    baseId: str
    targetRef: str
    revisionId: str
    networkVersion: str
    mode: str | None = None
    routeLabel: list[str] | str | None = None
    gapM: float = 0.0
    options: list[dict[str, Any]]


class UpdatePhaseRequest(BaseModel):
    phase: str
    ifVersion: StrictInt
    expectedHazardRevision: StrictInt
    choiceId: str | None = None
    returnOptions: list[dict[str, Any]] | None = None
    readyConfirmed: bool = False
    confirmResumed: bool = False
    reason: str | None = None


class RecallOrderRequest(BaseModel):
    ifVersion: StrictInt | None = None
    atBaseConfirmed: bool = False
    reason: str | None = None


class ResumeOrderRequest(BaseModel):
    ifVersion: StrictInt
    expectedHazardRevision: StrictInt
    options: list[dict[str, Any]]
    reason: str | None = None


class CreateWorkEventRequest(BaseModel):
    taskKey: str
    status: str
    note: str | None = None
    signature: str | None = None
    objectId: str | None = None
    title: list[str] | None = None
    ownerName: str | None = None


class CreateGuidanceRequest(BaseModel):
    deviceId: str
    routeGeom: dict[str, Any]
    startedAt: str | None = None
    pausedAt: str | None = None


class UpdateGuidanceRequest(BaseModel):
    id: str
    routeGeom: dict[str, Any] | None = None
    startedAt: str | None = None
    pausedAt: str | None = None


class PatchGuidanceByIdRequest(BaseModel):
    routeGeom: dict[str, Any] | None = None
    startedAt: str | None = None
    pausedAt: str | None = None


def _service(
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
    media: MediaStorage = Depends(get_media),
) -> DispatchService:
    return DispatchService(storage=storage, outbox_broker=outbox_broker, media=media)


@router.get("/incidents/{incident_id}/dispatch-orders")
def list_dispatch_orders(
    incident_id: str,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return {"items": service.list_orders(incident_id=incident_id, actor=actor)}


@router.post("/incidents/{incident_id}/dispatch-orders", status_code=status.HTTP_201_CREATED)
def issue_dispatch_order(
    incident_id: str,
    body: IssueDispatchOrderRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> JSONResponse:
    order, created = service.issue_order(
        incident_id=incident_id,
        actor=actor,
        payload=body.model_dump(exclude_unset=False),
    )
    return JSONResponse(
        content=order,
        status_code=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


@router.patch("/dispatch-orders/{order_id}/phase")
def update_dispatch_order_phase(
    order_id: str,
    body: UpdatePhaseRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.update_phase(
        order_id=order_id,
        actor=actor,
        phase=body.phase,
        if_version=body.ifVersion,
        expected_hazard_revision=body.expectedHazardRevision,
        choice_id=body.choiceId,
        return_options=body.returnOptions,
        ready_confirmed=body.readyConfirmed,
        confirm_resumed=body.confirmResumed,
        reason=body.reason,
    )


@router.post("/dispatch-orders/{order_id}/recall")
def recall_dispatch_order(
    order_id: str,
    body: RecallOrderRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.recall_order(
        order_id=order_id,
        actor=actor,
        if_version=body.ifVersion,
        at_base_confirmed=body.atBaseConfirmed,
        reason=body.reason,
    )


@router.post("/dispatch-orders/{order_id}/resume")
def resume_dispatch_order(
    order_id: str,
    body: ResumeOrderRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.resume_order(
        order_id=order_id,
        actor=actor,
        if_version=body.ifVersion,
        expected_hazard_revision=body.expectedHazardRevision,
        options=body.options,
        reason=body.reason,
    )


@router.get("/incidents/{incident_id}/work-events")
def list_work_events(
    incident_id: str,
    limit: int = Query(default=500, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    beforeCursor: int | None = Query(default=None, ge=1),
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.list_work_events_page(
        incident_id=incident_id,
        actor=actor,
        limit=limit,
        offset=offset,
        before_cursor=beforeCursor,
    )


@router.get("/incidents/{incident_id}/work-events/latest")
def list_latest_work_events(
    incident_id: str,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.list_latest_work_events(incident_id=incident_id, actor=actor)


@router.post("/incidents/{incident_id}/work-events", status_code=status.HTTP_201_CREATED)
def create_work_event(
    incident_id: str,
    body: CreateWorkEventRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.create_work_event(
        incident_id=incident_id,
        actor=actor,
        task_key=body.taskKey,
        status=body.status,
        note=body.note,
        signature=body.signature,
        object_id=body.objectId,
        title=body.title,
        owner_name=body.ownerName,
    )


@router.get("/incidents/{incident_id}/guidance")
def list_guidance(
    incident_id: str,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return {"items": service.list_guidance(incident_id=incident_id, actor=actor)}


@router.post("/incidents/{incident_id}/guidance", status_code=status.HTTP_201_CREATED)
def create_guidance(
    incident_id: str,
    body: CreateGuidanceRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.create_guidance(
        incident_id=incident_id,
        actor=actor,
        device_id=body.deviceId,
        route_geom=body.routeGeom,
        started_at=body.startedAt,
        paused_at=body.pausedAt,
    )


@router.patch("/incidents/{incident_id}/guidance")
def update_guidance(
    incident_id: str,
    body: UpdateGuidanceRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.update_guidance(
        incident_id=incident_id,
        guidance_id=body.id,
        actor=actor,
        updates=body.model_dump(exclude={"id"}, exclude_unset=True),
        provided_fields=set(body.model_fields_set) - {"id"},
    )


@router.patch("/incidents/{incident_id}/guidance/{guidance_id}")
def update_guidance_by_id(
    incident_id: str,
    guidance_id: str,
    body: PatchGuidanceByIdRequest,
    actor: Actor = Depends(get_current_actor),
    service: DispatchService = Depends(_service),
) -> dict[str, Any]:
    return service.update_guidance(
        incident_id=incident_id,
        guidance_id=guidance_id,
        actor=actor,
        updates=body.model_dump(exclude_unset=True),
        provided_fields=set(body.model_fields_set),
    )
