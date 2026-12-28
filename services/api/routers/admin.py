from __future__ import annotations

from fastapi import APIRouter, Depends, status
from pydantic import BaseModel

from services.api.auth.dependencies import get_storage, require_admin
from services.api.auth.rbac import Actor
from services.api.services import auth_service
from services.api.storage.base import StorageBackend

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


class AdminCreateUserRequest(BaseModel):
    email: str
    password: str
    fullName: str
    isAdmin: bool = False


class AdminAssignMembershipRequest(BaseModel):
    userId: str
    role: str


class AdminAssignTeamMemberRequest(BaseModel):
    userId: str


@router.post("/users", status_code=status.HTTP_201_CREATED)
def create_user(
    body: AdminCreateUserRequest,
    _: Actor = Depends(require_admin),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.admin_create_user(
        storage,
        email=body.email,
        password=body.password,
        full_name=body.fullName,
        is_admin=body.isAdmin,
    )


@router.post("/incidents/{incident_id}/memberships", status_code=status.HTTP_201_CREATED)
def assign_membership(
    incident_id: str,
    body: AdminAssignMembershipRequest,
    admin: Actor = Depends(require_admin),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.admin_assign_membership(
        storage,
        admin=admin,
        incident_id=incident_id,
        user_id=body.userId,
        role=body.role,
    )


@router.post("/teams/{team_id}/members", status_code=status.HTTP_201_CREATED)
def assign_team_member(
    team_id: str,
    body: AdminAssignTeamMemberRequest,
    _: Actor = Depends(require_admin),
    storage: StorageBackend = Depends(get_storage),
) -> dict:
    return auth_service.admin_assign_team_member(
        storage,
        team_id=team_id,
        user_id=body.userId,
    )
