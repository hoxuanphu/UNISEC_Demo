from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, StrictInt

from services.api.auth.dependencies import (
    get_current_actor,
    get_outbox_broker,
    get_storage,
    require_incident_permission,
)
from services.api.auth.rbac import Actor, IncidentActor
from services.api.services import gis as gis_service
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import StorageBackend, ValidationError

router = APIRouter(prefix="/api/v1", tags=["gis"])


class RoadLinkInput(BaseModel):
    id: str | None = None
    roadId: str
    networkVersion: str | None = None
    relation: str
    fromM: float
    toM: float


class CreateLandslideRequest(BaseModel):
    name: str
    state: str
    part: str
    reviewStatus: str = "unreviewed"
    sources: list[str] | None = None
    basis: str | None = None
    imageReference: str | None = None
    geom: dict[str, Any]
    submissionIds: list[str] | None = None
    roadLinks: list[RoadLinkInput] | None = None


class UpdateLandslideRequest(BaseModel):
    ifVersion: StrictInt
    name: str | None = None
    state: str | None = None
    part: str | None = None
    reviewStatus: str | None = None
    sources: list[str] | None = None
    basis: str | None = None
    imageReference: str | None = None
    geom: dict[str, Any] | None = None
    submissionIds: list[str] | None = None
    roadLinks: list[RoadLinkInput] | None = None


class DeleteLandslideRequest(BaseModel):
    ifVersion: StrictInt | None = None


class UpsertGisLayerRequest(BaseModel):
    id: str | None = None
    layerKind: str
    name: str
    visible: bool = True
    geom: dict[str, Any]
    properties: dict[str, Any] | None = None
    ifVersion: StrictInt | None = None


class UpsertSavedRouteRequest(BaseModel):
    id: str | None = None
    networkVersion: str
    geom: dict[str, Any]
    routeMetadata: dict[str, Any] | None = None
    ifVersion: StrictInt | None = None


class GisPublicationRequest(BaseModel):
    datasetVersion: str
    layers: list[UpsertGisLayerRequest] = []
    savedRoutes: list[UpsertSavedRouteRequest] = []
    scenarioEdits: list[dict[str, Any]] = []


@router.get("/incidents/{incident_id}/landslides")
def list_landslides(
    incident_actor: IncidentActor = Depends(require_incident_permission("landslide:read")),
    storage: StorageBackend = Depends(get_storage),
) -> dict[str, Any]:
    return {"items": gis_service.list_landslides(storage, incident_actor.incident_id)}


@router.post("/incidents/{incident_id}/landslides", status_code=status.HTTP_201_CREATED)
def create_landslide(
    body: CreateLandslideRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("landslide:write")),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict[str, Any]:
    return gis_service.create_landslide(
        storage,
        incident_actor=incident_actor,
        name=body.name,
        state=body.state,
        part=body.part,
        review_status=body.reviewStatus,
        sources=body.sources,
        basis=body.basis,
        image_reference=body.imageReference,
        geom=body.geom,
        submission_ids=body.submissionIds,
        road_links=[link.model_dump() for link in body.roadLinks] if body.roadLinks is not None else None,
        outbox_broker=outbox_broker,
    )


@router.patch("/landslides/{landslide_id}")
def update_landslide(
    landslide_id: str,
    body: UpdateLandslideRequest,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict[str, Any]:
    updates = body.model_dump(exclude={"ifVersion"}, exclude_unset=True)
    return gis_service.update_landslide(
        storage,
        actor=actor,
        landslide_id=landslide_id,
        if_version=body.ifVersion,
        updates=updates,
        provided_fields=set(body.model_fields_set) - {"ifVersion"},
        outbox_broker=outbox_broker,
    )


@router.delete("/landslides/{landslide_id}")
def delete_landslide(
    landslide_id: str,
    if_version_query: int | None = Query(default=None, ge=1, alias="ifVersion"),
    body: DeleteLandslideRequest | None = Body(default=None),
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict[str, Any]:
    body_version = body.ifVersion if body is not None else None
    if if_version_query is not None and body_version is not None and if_version_query != body_version:
        raise ValidationError("Conflicting ifVersion values in query and body")
    resolved_version = if_version_query if if_version_query is not None else body_version
    if resolved_version is None:
        raise ValidationError("ifVersion is required to delete a landslide")
    return gis_service.delete_landslide(
        storage,
        actor=actor,
        landslide_id=landslide_id,
        if_version=resolved_version,
        outbox_broker=outbox_broker,
    )


@router.get("/incidents/{incident_id}/gis-layers")
def list_gis_layers(
    incident_actor: IncidentActor = Depends(require_incident_permission("gis:read")),
    storage: StorageBackend = Depends(get_storage),
) -> dict[str, Any]:
    return {"items": gis_service.list_gis_layers(storage, incident_actor.incident_id)}


@router.post("/incidents/{incident_id}/gis-layers", status_code=status.HTTP_201_CREATED)
def save_gis_layer(
    body: UpsertGisLayerRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("gis:write")),
    storage: StorageBackend = Depends(get_storage),
) -> JSONResponse:
    result, created = gis_service.save_gis_layer(
        storage,
        incident_actor=incident_actor,
        layer_id=body.id,
        layer_kind=body.layerKind,
        name=body.name,
        visible=body.visible,
        geom=body.geom,
        properties=body.properties,
        if_version=body.ifVersion,
    )
    return JSONResponse(
        content=result,
        status_code=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


@router.get("/incidents/{incident_id}/saved-routes")
def list_saved_routes(
    incident_actor: IncidentActor = Depends(require_incident_permission("gis:read")),
    storage: StorageBackend = Depends(get_storage),
) -> dict[str, Any]:
    return {"items": gis_service.list_saved_routes(storage, incident_actor.incident_id)}


@router.post("/incidents/{incident_id}/saved-routes", status_code=status.HTTP_201_CREATED)
def save_saved_route(
    body: UpsertSavedRouteRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("gis:write")),
    storage: StorageBackend = Depends(get_storage),
) -> JSONResponse:
    result, created = gis_service.save_saved_route(
        storage,
        incident_actor=incident_actor,
        route_id=body.id,
        network_version=body.networkVersion,
        geom=body.geom,
        route_metadata=body.routeMetadata,
        if_version=body.ifVersion,
    )
    return JSONResponse(
        content=result,
        status_code=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
    )


@router.post("/incidents/{incident_id}/gis-publications", status_code=status.HTTP_201_CREATED)
def publish_gis_bundle(
    body: GisPublicationRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("gis:publish")),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> dict[str, Any]:
    return gis_service.publish_gis_bundle(
        storage,
        incident_actor=incident_actor,
        dataset_version=body.datasetVersion,
        layers=[layer.model_dump() for layer in body.layers],
        saved_routes=[route.model_dump() for route in body.savedRoutes],
        scenario_edits=body.scenarioEdits,
        outbox_broker=outbox_broker,
    )
