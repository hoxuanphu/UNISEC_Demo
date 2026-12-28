from __future__ import annotations

from fastapi import APIRouter, Depends, status
from pydantic import BaseModel, ConfigDict

from services.api.auth.dependencies import (
    get_current_actor,
    get_optional_actor,
    get_settings,
    get_storage,
    require_incident_permission,
)
from services.api.auth.rbac import Actor, IncidentActor
from services.api.config import ApiSettings
from services.api.services import auth_service
from services.api.storage.base import StorageBackend

router = APIRouter(prefix="/api/v1", tags=["auth"])


class RegisterRequest(BaseModel):
    # Ignore client-supplied role/isAdmin fields; self-signup always creates a resident account.
    model_config = ConfigDict(extra="ignore")

    email: str
    password: str
    fullName: str
    homeCommunityId: str | None = None


class LoginRequest(BaseModel):
    email: str
    password: str


class RefreshRequest(BaseModel):
    refreshToken: str


class LogoutRequest(BaseModel):
    refreshToken: str | None = None


class CreateInviteRequest(BaseModel):
    ttlHours: int = 24
    maxUses: int | None = None


class JoinInviteRequest(BaseModel):
    code: str


@router.post("/auth/register", status_code=status.HTTP_201_CREATED)
def register(
    body: RegisterRequest,
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.register_resident(
        storage,
        settings,
        email=body.email,
        password=body.password,
        full_name=body.fullName,
        home_community_id=body.homeCommunityId,
    )


@router.post("/auth/login")
def login(
    body: LoginRequest,
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.login(
        storage,
        settings,
        email=body.email,
        password=body.password,
    )


@router.post("/auth/refresh")
def refresh(
    body: RefreshRequest,
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.refresh_session(
        storage,
        settings,
        refresh_token=body.refreshToken,
    )


@router.post("/auth/logout")
def logout(
    body: LogoutRequest | None = None,
    actor: Actor | None = Depends(get_optional_actor),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.logout(
        storage,
        refresh_token=body.refreshToken if body is not None else None,
        actor=actor,
    )


@router.get("/auth/me")
def me(
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.get_me(storage, actor)


@router.post("/incidents/{incident_id}/invites", status_code=status.HTTP_201_CREATED)
def create_invite(
    body: CreateInviteRequest,
    incident_actor: IncidentActor = Depends(require_incident_permission("invite:manage")),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.create_invite(
        storage,
        incident_actor=incident_actor,
        ttl_hours=body.ttlHours,
        max_uses=body.maxUses,
    )


@router.delete("/incidents/{incident_id}/invites/{code}")
def revoke_invite(
    code: str,
    incident_actor: IncidentActor = Depends(require_incident_permission("invite:manage")),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.revoke_invite(
        storage,
        incident_actor=incident_actor,
        code=code,
    )


@router.post("/incidents/join")
def join_incident(
    body: JoinInviteRequest,
    actor: Actor = Depends(get_current_actor),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.join_incident_by_invite(
        storage,
        actor=actor,
        code=body.code,
    )
