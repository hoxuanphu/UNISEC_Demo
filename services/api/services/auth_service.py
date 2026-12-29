from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import uuid4

from services.api.auth.passwords import hash_password, verify_password
from services.api.auth.rbac import VALID_ROLES, Actor, IncidentActor, normalize_email
from services.api.auth.tokens import (
    AuthenticationError,
    create_access_token,
    format_utc,
    generate_invite_code,
    generate_refresh_token,
    hash_refresh_token,
    parse_utc,
    utc_now,
)
from services.api.config import ApiSettings
from services.api.storage.base import (
    ConflictError,
    DatabaseTransaction,
    NotFoundError,
    StorageBackend,
    ValidationError,
)

_MIN_PASSWORD_LEN = 8
_MAX_PASSWORD_LEN = 1024
_MAX_FULL_NAME_LEN = 200
_MIN_INVITE_TTL_HOURS = 1
_MAX_INVITE_TTL_HOURS = 720
_DUMMY_PASSWORD_HASH: str | None = None


def _get_dummy_password_hash() -> str:
    global _DUMMY_PASSWORD_HASH
    if _DUMMY_PASSWORD_HASH is None:
        _DUMMY_PASSWORD_HASH = hash_password("dummy-timing-equalization-password")
    return _DUMMY_PASSWORD_HASH


def _validate_password(password: str) -> None:
    if not isinstance(password, str) or len(password) < _MIN_PASSWORD_LEN:
        raise ValidationError(f"Password must be at least {_MIN_PASSWORD_LEN} characters")
    if len(password) > _MAX_PASSWORD_LEN:
        raise ValidationError(f"Password must not exceed {_MAX_PASSWORD_LEN} characters")


def _validate_full_name(full_name: str) -> str:
    if not isinstance(full_name, str):
        raise ValidationError("Full name must be a string")
    cleaned = full_name.strip()
    if not cleaned:
        raise ValidationError("Full name is required")
    if len(cleaned) > _MAX_FULL_NAME_LEN:
        raise ValidationError(f"Full name must not exceed {_MAX_FULL_NAME_LEN} characters")
    return cleaned


def _fetch_memberships(tx: DatabaseTransaction, user_id: str) -> list[dict[str, str]]:
    rows = tx.fetchall(
        """
        SELECT im.incident_id, i.code AS incident_code, im.role
        FROM incident_memberships im
        JOIN incidents i ON i.id = im.incident_id
        WHERE im.user_id = ?
        ORDER BY im.incident_id, im.role
        """,
        (user_id,),
    )
    return [
        {
            "incidentId": row["incident_id"],
            "incidentCode": row["incident_code"],
            "role": row["role"],
        }
        for row in rows
    ]


def _fetch_team_ids(tx: DatabaseTransaction, user_id: str) -> list[str]:
    rows = tx.fetchall(
        "SELECT team_id FROM team_members WHERE user_id = ? ORDER BY team_id",
        (user_id,),
    )
    return [row["team_id"] for row in rows]


def _issue_session_tokens(
    tx: DatabaseTransaction,
    settings: ApiSettings,
    user_id: str,
    email: str,
    full_name: str,
    is_admin: bool,
) -> dict[str, Any]:
    now = utc_now()
    access_token, expires_at = create_access_token(user_id, settings, now=now)
    raw_refresh = generate_refresh_token()
    refresh_hash = hash_refresh_token(raw_refresh)
    refresh_expires_at = format_utc(now + timedelta(seconds=settings.refresh_ttl_s))
    now_iso = format_utc(now)

    tx.execute(
        """
        INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at)
        VALUES (?, ?, ?, ?, NULL, ?)
        """,
        (uuid4().hex, user_id, refresh_hash, refresh_expires_at, now_iso),
    )

    return {
        "accessToken": access_token,
        "refreshToken": raw_refresh,
        "tokenType": "bearer",
        "expiresAt": expires_at,
        "user": {
            "id": user_id,
            "email": email,
            "fullName": full_name,
            "isAdmin": is_admin,
            "memberships": _fetch_memberships(tx, user_id),
            "teamIds": _fetch_team_ids(tx, user_id),
        },
    }


def _append_audit_log(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    actor_id: str,
    action: str,
    resource_ref: str,
    created_at: str,
) -> None:
    tx.execute(
        """
        INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (uuid4().hex, incident_id, actor_id, action, resource_ref, created_at),
    )


def register_resident(
    storage: StorageBackend,
    settings: ApiSettings,
    *,
    email: str,
    password: str,
    full_name: str,
    home_community_id: str | None = None,
) -> dict[str, Any]:
    """Create a non-admin resident user account with zero initial memberships."""
    normalized_email = normalize_email(email)
    _validate_password(password)
    cleaned_name = _validate_full_name(full_name)
    pw_hash = hash_password(password)
    user_id = f"usr-{uuid4().hex}"
    created_at = format_utc(utc_now())

    with storage.write() as tx:
        if tx.fetchone("SELECT 1 FROM users WHERE email = ?", (normalized_email,)) is not None:
            raise ConflictError(
                code="email_exists",
                detail="An account with this email already exists",
            )
        tx.execute(
            """
            INSERT INTO users (
                id, email, full_name, password_hash, is_admin, account_status, home_community_id, created_at
            )
            VALUES (?, ?, ?, ?, 0, 'active', ?, ?)
            """,
            (user_id, normalized_email, cleaned_name, pw_hash, home_community_id, created_at),
        )
        return _issue_session_tokens(
            tx,
            settings,
            user_id=user_id,
            email=normalized_email,
            full_name=cleaned_name,
            is_admin=False,
        )


def login(
    storage: StorageBackend,
    settings: ApiSettings,
    *,
    email: str,
    password: str,
) -> dict[str, Any]:
    """Authenticate an active user and issue an access JWT + rotating refresh token."""
    if not isinstance(password, str) or len(password) > _MAX_PASSWORD_LEN:
        raise AuthenticationError("Invalid email or password")

    try:
        normalized_email = normalize_email(email)
    except ValidationError as exc:
        raise AuthenticationError("Invalid email or password") from exc

    with storage.read() as tx:
        row = tx.fetchone(
            """
            SELECT id, email, full_name, password_hash, is_admin, account_status
            FROM users
            WHERE email = ?
            """,
            (normalized_email,),
        )

    if row is None:
        verify_password(password if isinstance(password, str) else "", _get_dummy_password_hash())
        raise AuthenticationError("Invalid email or password")

    if not verify_password(password, row["password_hash"]) or row["account_status"] != "active":
        raise AuthenticationError("Invalid email or password")

    with storage.write() as tx:
        return _issue_session_tokens(
            tx,
            settings,
            user_id=row["id"],
            email=row["email"],
            full_name=row["full_name"],
            is_admin=bool(row["is_admin"]),
        )


def refresh_session(
    storage: StorageBackend,
    settings: ApiSettings,
    *,
    refresh_token: str,
) -> dict[str, Any]:
    """Rotate an active refresh token atomically and issue a new access/refresh pair."""
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        raise AuthenticationError("Invalid refresh token")
    token_hash = hash_refresh_token(refresh_token)
    now = utc_now()
    now_iso = format_utc(now)

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT rt.id AS token_id, rt.user_id, rt.expires_at, rt.revoked_at,
                   u.email, u.full_name, u.is_admin, u.account_status
            FROM refresh_tokens rt
            JOIN users u ON u.id = rt.user_id
            WHERE rt.token_hash = ?
            """,
            (token_hash,),
        )
        if row is None:
            raise AuthenticationError("Invalid refresh token")
        if row["revoked_at"] is not None:
            raise AuthenticationError("Refresh token has been revoked")
        if parse_utc(row["expires_at"]) <= now:
            raise AuthenticationError("Refresh token has expired")
        if row["account_status"] != "active":
            raise AuthenticationError("Account is not active")

        cursor = tx.execute(
            "UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            (now_iso, row["token_id"]),
        )
        if cursor.rowcount != 1:
            raise AuthenticationError("Refresh token has been revoked")

        return _issue_session_tokens(
            tx,
            settings,
            user_id=row["user_id"],
            email=row["email"],
            full_name=row["full_name"],
            is_admin=bool(row["is_admin"]),
        )


def logout(
    storage: StorageBackend,
    *,
    refresh_token: str | None = None,
    actor: Actor | None = None,
) -> dict[str, Any]:
    """Revoke the provided refresh token, or all active refresh tokens for the authenticated actor."""
    now_iso = format_utc(utc_now())
    if refresh_token is not None and refresh_token.strip():
        token_hash = hash_refresh_token(refresh_token)
        with storage.write() as tx:
            if actor is not None:
                cursor = tx.execute(
                    """
                    UPDATE refresh_tokens
                    SET revoked_at = ?
                    WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL
                    """,
                    (now_iso, token_hash, actor.user_id),
                )
            else:
                cursor = tx.execute(
                    """
                    UPDATE refresh_tokens
                    SET revoked_at = ?
                    WHERE token_hash = ? AND revoked_at IS NULL
                    """,
                    (now_iso, token_hash),
                )
        return {"revoked": cursor.rowcount > 0}

    if actor is not None:
        with storage.write() as tx:
            cursor = tx.execute(
                """
                UPDATE refresh_tokens
                SET revoked_at = ?
                WHERE user_id = ? AND revoked_at IS NULL
                """,
                (now_iso, actor.user_id),
            )
        return {"revoked": cursor.rowcount > 0}

    raise AuthenticationError("Provide a refreshToken or bearer access token to logout")


def get_me(storage: StorageBackend, actor: Actor) -> dict[str, Any]:
    with storage.read() as tx:
        memberships = _fetch_memberships(tx, actor.user_id)
        team_ids = _fetch_team_ids(tx, actor.user_id)
    return {
        "id": actor.user_id,
        "email": actor.email,
        "fullName": actor.full_name,
        "isAdmin": actor.is_admin,
        "memberships": memberships,
        "teamIds": team_ids,
    }


def create_invite(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    ttl_hours: int = 24,
    max_uses: int | None = None,
) -> dict[str, Any]:
    if isinstance(ttl_hours, bool) or ttl_hours < _MIN_INVITE_TTL_HOURS or ttl_hours > _MAX_INVITE_TTL_HOURS:
        raise ValidationError(
            f"ttlHours must be between {_MIN_INVITE_TTL_HOURS} and {_MAX_INVITE_TTL_HOURS}"
        )
    if max_uses is not None and (isinstance(max_uses, bool) or max_uses < 1):
        raise ValidationError("maxUses must be a positive integer")

    now = utc_now()
    created_at = format_utc(now)
    expires_at = format_utc(now + timedelta(hours=ttl_hours))
    invite_id = f"inv-{uuid4().hex}"
    code = generate_invite_code()

    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO incident_invites (
                id, incident_id, code, role, created_by, expires_at, revoked_at, max_uses, used_count, created_at
            )
            VALUES (?, ?, ?, 'resident', ?, ?, NULL, ?, 0, ?)
            """,
            (
                invite_id,
                incident_actor.incident_id,
                code,
                incident_actor.actor.user_id,
                expires_at,
                max_uses,
                created_at,
            ),
        )
        _append_audit_log(
            tx,
            incident_id=incident_actor.incident_id,
            actor_id=incident_actor.actor.user_id,
            action="invite.created",
            resource_ref=f"invite:{invite_id}",
            created_at=created_at,
        )

    return {
        "id": invite_id,
        "incidentId": incident_actor.incident_id,
        "code": code,
        "role": "resident",
        "expiresAt": expires_at,
        "maxUses": max_uses,
        "usedCount": 0,
        "createdAt": created_at,
    }


def revoke_invite(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    code: str,
) -> dict[str, Any]:
    cleaned_code = code.strip()
    now_iso = format_utc(utc_now())

    with storage.write() as tx:
        row = tx.fetchone(
            "SELECT id, revoked_at FROM incident_invites WHERE incident_id = ? AND code = ?",
            (incident_actor.incident_id, cleaned_code),
        )
        if row is None:
            raise NotFoundError("Invite code not found")
        revoked_at = row["revoked_at"] or now_iso
        if row["revoked_at"] is None:
            tx.execute(
                "UPDATE incident_invites SET revoked_at = ? WHERE id = ?",
                (revoked_at, row["id"]),
            )
            _append_audit_log(
                tx,
                incident_id=incident_actor.incident_id,
                actor_id=incident_actor.actor.user_id,
                action="invite.revoked",
                resource_ref=f"invite:{row['id']}",
                created_at=revoked_at,
            )

    return {
        "id": row["id"],
        "incidentId": incident_actor.incident_id,
        "code": cleaned_code,
        "revokedAt": revoked_at,
    }


def join_incident_by_invite(
    storage: StorageBackend,
    *,
    actor: Actor,
    code: str,
) -> dict[str, Any]:
    cleaned_code = code.strip() if isinstance(code, str) else ""
    if not cleaned_code:
        raise NotFoundError("Invite code is invalid or expired")

    now = utc_now()
    now_iso = format_utc(now)

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, role, expires_at, revoked_at, max_uses, used_count
            FROM incident_invites
            WHERE code = ?
            """,
            (cleaned_code,),
        )
        if row is None or row["revoked_at"] is not None:
            raise NotFoundError("Invite code is invalid or expired")
        if row["expires_at"] is not None and parse_utc(row["expires_at"]) <= now:
            raise NotFoundError("Invite code is invalid or expired")

        incident_id = row["incident_id"]
        existing = tx.fetchone(
            """
            SELECT 1 FROM incident_memberships
            WHERE incident_id = ? AND user_id = ? AND role = 'resident'
            """,
            (incident_id, actor.user_id),
        )
        if existing is not None:
            return {
                "incidentId": incident_id,
                "role": "resident",
                "alreadyMember": True,
            }

        cursor = tx.execute(
            """
            UPDATE incident_invites
            SET used_count = used_count + 1
            WHERE id = ?
              AND revoked_at IS NULL
              AND (max_uses IS NULL OR used_count < max_uses)
            """,
            (row["id"],),
        )
        if cursor.rowcount != 1:
            raise NotFoundError("Invite code is invalid or expired")

        tx.execute(
            "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'resident')",
            (incident_id, actor.user_id),
        )
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            action="invite.joined",
            resource_ref=f"invite:{row['id']}",
            created_at=now_iso,
        )

    return {
        "incidentId": incident_id,
        "role": "resident",
        "alreadyMember": False,
    }


def admin_create_user(
    storage: StorageBackend,
    *,
    email: str,
    password: str,
    full_name: str,
    is_admin: bool = False,
) -> dict[str, Any]:
    normalized_email = normalize_email(email)
    _validate_password(password)
    cleaned_name = _validate_full_name(full_name)
    pw_hash = hash_password(password)
    user_id = f"usr-{uuid4().hex}"
    created_at = format_utc(utc_now())

    with storage.write() as tx:
        if tx.fetchone("SELECT 1 FROM users WHERE email = ?", (normalized_email,)) is not None:
            raise ConflictError(
                code="email_exists",
                detail="An account with this email already exists",
            )
        tx.execute(
            """
            INSERT INTO users (
                id, email, full_name, password_hash, is_admin, account_status, created_at
            )
            VALUES (?, ?, ?, ?, ?, 'active', ?)
            """,
            (user_id, normalized_email, cleaned_name, pw_hash, 1 if is_admin else 0, created_at),
        )

    return {
        "id": user_id,
        "email": normalized_email,
        "fullName": cleaned_name,
        "isAdmin": bool(is_admin),
        "accountStatus": "active",
        "createdAt": created_at,
    }


def admin_assign_membership(
    storage: StorageBackend,
    *,
    admin: Actor,
    incident_id: str,
    user_id: str,
    role: str,
) -> dict[str, Any]:
    if role not in VALID_ROLES:
        raise ValidationError(f"Role must be one of {sorted(VALID_ROLES)}")

    now_iso = format_utc(utc_now())
    with storage.write() as tx:
        if tx.fetchone("SELECT 1 FROM incidents WHERE id = ?", (incident_id,)) is None:
            raise NotFoundError(f"Incident {incident_id!r} not found")
        if tx.fetchone("SELECT 1 FROM users WHERE id = ?", (user_id,)) is None:
            raise NotFoundError(f"User {user_id!r} not found")

        existing = tx.fetchone(
            """
            SELECT 1 FROM incident_memberships
            WHERE incident_id = ? AND user_id = ? AND role = ?
            """,
            (incident_id, user_id, role),
        )
        if existing is None:
            tx.execute(
                "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, ?)",
                (incident_id, user_id, role),
            )
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=admin.user_id,
                action="membership.granted",
                resource_ref=f"user:{user_id}:role:{role}",
                created_at=now_iso,
            )

    return {
        "incidentId": incident_id,
        "userId": user_id,
        "role": role,
    }


def admin_assign_team_member(
    storage: StorageBackend,
    *,
    team_id: str,
    user_id: str,
) -> dict[str, Any]:
    with storage.write() as tx:
        if tx.fetchone("SELECT 1 FROM rescue_teams WHERE id = ?", (team_id,)) is None:
            raise NotFoundError(f"Rescue team {team_id!r} not found")
        if tx.fetchone("SELECT 1 FROM users WHERE id = ?", (user_id,)) is None:
            raise NotFoundError(f"User {user_id!r} not found")

        existing = tx.fetchone(
            "SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?",
            (team_id, user_id),
        )
        if existing is None:
            tx.execute(
                "INSERT INTO team_members (team_id, user_id) VALUES (?, ?)",
                (team_id, user_id),
            )

    return {
        "teamId": team_id,
        "userId": user_id,
    }
