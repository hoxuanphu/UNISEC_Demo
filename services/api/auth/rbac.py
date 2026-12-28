from __future__ import annotations

from dataclasses import dataclass

from services.api.storage.base import (
    DatabaseTransaction,
    ForbiddenError,
    NotFoundError,
    ValidationError,
)

VALID_ROLES = frozenset({"resident", "rescue_team", "coordinator", "rs_reviewer", "admin"})

# Mirrors the default role_permissions seed in migrations/sqlite/001_initial.sql.
DEFAULT_ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "resident": frozenset(
        {
            "incident:read",
            "public_summary:read",
            "submission:create",
            "submission:read_own",
            "media:upload",
            "media:read_own",
            "guidance:read_own",
            "telemetry:send_own",
        }
    ),
    "rescue_team": frozenset(
        {
            "incident:read",
            "public_summary:read",
            "submission:read",
            "submission:create",
            "submission:read_own",
            "media:upload",
            "media:read",
            "dispatch:read_assigned",
            "dispatch:update_assigned",
            "guidance:read",
            "telemetry:send_own",
            "eo:read",
        }
    ),
    "coordinator": frozenset(
        {
            "incident:read",
            "incident:manage",
            "invite:manage",
            "revision:publish",
            "public_summary:read",
            "submission:read",
            "submission:create",
            "submission:review",
            "media:upload",
            "media:read",
            "landslide:read",
            "landslide:write",
            "road:assess",
            "gis:read",
            "gis:write",
            "gis:publish",
            "dispatch:read",
            "dispatch:issue",
            "dispatch:update",
            "dispatch:recall",
            "work_event:write",
            "guidance:manage",
            "presence:read",
            "eo:read",
            "telemetry:read",
            "audit:read",
        }
    ),
    "rs_reviewer": frozenset(
        {
            "incident:read",
            "public_summary:read",
            "submission:read",
            "submission:review",
            "media:read",
            "landslide:read",
            "landslide:write",
            "road:assess",
            "gis:read",
            "gis:write",
            "eo:read",
            "eo:write",
        }
    ),
    "admin": frozenset(
        {
            "incident:read",
            "incident:manage",
            "invite:manage",
            "revision:publish",
            "public_summary:read",
            "submission:read",
            "submission:create",
            "submission:review",
            "media:upload",
            "media:read",
            "landslide:read",
            "landslide:write",
            "road:assess",
            "gis:read",
            "gis:write",
            "gis:publish",
            "dispatch:read",
            "dispatch:issue",
            "dispatch:update",
            "dispatch:recall",
            "work_event:write",
            "guidance:manage",
            "presence:read",
            "eo:read",
            "eo:write",
            "telemetry:read",
            "audit:read",
            "admin:users",
            "admin:memberships",
            "admin:teams",
            "export:create",
        }
    ),
}


@dataclass(frozen=True)
class Actor:
    user_id: str
    email: str
    full_name: str
    is_admin: bool


@dataclass(frozen=True)
class IncidentActor:
    actor: Actor
    incident_id: str
    roles: frozenset[str]
    permissions: frozenset[str]
    team_ids: frozenset[str]

    def has_permission(self, permission: str) -> bool:
        return permission in self.permissions

    def has_role(self, role: str) -> bool:
        return role in self.roles


def normalize_email(email: str) -> str:
    """Trim and lowercase email for case-insensitive uniqueness across storage backends."""
    if not isinstance(email, str):
        raise ValidationError("Email must be a string")
    normalized = email.strip().lower()
    if not normalized or any(ch.isspace() for ch in normalized):
        raise ValidationError("Email address is invalid")
    local, sep, domain = normalized.partition("@")
    if not sep or not local or not domain or "@" in domain:
        raise ValidationError("Email address is invalid")
    return normalized


def resolve_incident_actor(
    tx: DatabaseTransaction,
    actor: Actor,
    incident_id: str,
) -> IncidentActor:
    """Resolve an actor's incident-scoped roles, DB permissions, and team memberships."""
    if actor.is_admin:
        if tx.fetchone("SELECT 1 FROM incidents WHERE id = ?", (incident_id,)) is None:
            raise NotFoundError(f"Incident {incident_id!r} not found")

    membership_rows = tx.fetchall(
        "SELECT role FROM incident_memberships WHERE incident_id = ? AND user_id = ?",
        (incident_id, actor.user_id),
    )
    roles = {row["role"] for row in membership_rows}

    if not actor.is_admin and not roles:
        raise ForbiddenError("Not a member of this incident")

    if actor.is_admin:
        roles.add("admin")

    sorted_roles = sorted(roles)
    placeholders = ", ".join("?" for _ in sorted_roles)
    perm_rows = tx.fetchall(
        f"SELECT permission FROM role_permissions WHERE role IN ({placeholders})",
        tuple(sorted_roles),
    )
    permissions = frozenset(row["permission"] for row in perm_rows)

    team_rows = tx.fetchall(
        "SELECT team_id FROM team_members WHERE user_id = ?",
        (actor.user_id,),
    )
    team_ids = frozenset(row["team_id"] for row in team_rows)

    return IncidentActor(
        actor=actor,
        incident_id=incident_id,
        roles=frozenset(sorted_roles),
        permissions=permissions,
        team_ids=team_ids,
    )


def check_incident_permission(
    tx: DatabaseTransaction,
    actor: Actor,
    incident_id: str,
    permission: str,
) -> IncidentActor:
    """Verify the actor holds a specific permission within the target incident."""
    incident_actor = resolve_incident_actor(tx, actor, incident_id)
    if not incident_actor.has_permission(permission):
        raise ForbiddenError(f"Missing required permission: {permission}")
    return incident_actor
