from __future__ import annotations

from collections.abc import Callable

from fastapi import Depends, Request, Security
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from services.api.auth.rbac import Actor, IncidentActor, check_incident_permission
from services.api.auth.tokens import AuthenticationError, decode_access_token
from services.api.config import ApiSettings
from services.api.storage.base import ForbiddenError, MediaStorage, StorageBackend

_bearer_scheme = HTTPBearer(auto_error=False)


def get_settings(request: Request) -> ApiSettings:
    return request.app.state.settings


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def get_media(request: Request) -> MediaStorage:
    return request.app.state.media


def get_outbox_broker(request: Request):
    return request.app.state.outbox_broker


def _load_actor_from_token(
    token: str,
    settings: ApiSettings,
    storage: StorageBackend,
) -> Actor:
    claims = decode_access_token(token, settings)
    user_id = claims["sub"]
    with storage.read() as tx:
        row = tx.fetchone(
            "SELECT id, email, full_name, is_admin, account_status FROM users WHERE id = ?",
            (user_id,),
        )
    if row is None or row["account_status"] != "active":
        raise AuthenticationError("Account is invalid or inactive")
    return Actor(
        user_id=row["id"],
        email=row["email"],
        full_name=row["full_name"],
        is_admin=bool(row["is_admin"]),
    )


def get_current_actor(
    credentials: HTTPAuthorizationCredentials | None = Security(_bearer_scheme),
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
) -> Actor:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise AuthenticationError("Bearer authentication required")
    return _load_actor_from_token(credentials.credentials, settings, storage)


def get_optional_actor(
    request: Request,
    settings: ApiSettings = Depends(get_settings),
    storage: StorageBackend = Depends(get_storage),
) -> Actor | None:
    auth_header = request.headers.get("authorization")
    if auth_header is None:
        return None
    parts = auth_header.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise AuthenticationError("Bearer authentication required")
    token = parts[1].strip()
    if not token or any(ch.isspace() for ch in token):
        raise AuthenticationError("Bearer authentication required")
    return _load_actor_from_token(token, settings, storage)


def require_admin(actor: Actor = Depends(get_current_actor)) -> Actor:
    if not actor.is_admin:
        raise ForbiddenError("Admin access required")
    return actor


def require_incident_permission(permission: str) -> Callable[..., IncidentActor]:
    def _dependency(
        incident_id: str,
        actor: Actor = Depends(get_current_actor),
        storage: StorageBackend = Depends(get_storage),
    ) -> IncidentActor:
        with storage.read() as tx:
            return check_incident_permission(tx, actor, incident_id, permission)

    return _dependency
