from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

import jwt

from services.api.config import ApiSettings

_JWT_ALGORITHM = "HS256"
_REQUIRED_ACCESS_CLAIMS = ["sub", "exp", "iat", "jti", "type"]


class AuthenticationError(Exception):
    """Raised when credentials or tokens are missing, invalid, expired, or revoked (HTTP 401)."""


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def format_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_utc(raw: str) -> datetime:
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def create_access_token(
    user_id: str,
    settings: ApiSettings,
    now: datetime | None = None,
) -> tuple[str, str]:
    """Mint an HS256 access JWT and return (token, expires_at_iso)."""
    issued_at = utc_now() if now is None else now.astimezone(timezone.utc)
    expires_at = issued_at + timedelta(seconds=settings.access_ttl_s)
    payload = {
        "sub": user_id,
        "iat": int(issued_at.timestamp()),
        "exp": int(expires_at.timestamp()),
        "jti": uuid4().hex,
        "type": "access",
    }
    token = jwt.encode(payload, settings.jwt_secret, algorithm=_JWT_ALGORITHM)
    return token, format_utc(expires_at)


def decode_access_token(token: str, settings: ApiSettings) -> dict[str, Any]:
    """Decode and validate an HS256 access JWT; raises AuthenticationError on any failure."""
    if not isinstance(token, str) or not token.strip():
        raise AuthenticationError("Missing access token")
    try:
        claims = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=[_JWT_ALGORITHM],
            options={"require": _REQUIRED_ACCESS_CLAIMS},
        )
    except jwt.PyJWTError as exc:
        raise AuthenticationError("Invalid or expired access token") from exc

    if claims.get("type") != "access":
        raise AuthenticationError("Invalid access token type")
    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub:
        raise AuthenticationError("Invalid access token subject")
    return claims


def generate_refresh_token() -> str:
    """Generate a high-entropy opaque refresh token."""
    return secrets.token_urlsafe(32)


def hash_refresh_token(raw_token: str) -> str:
    """Return lowercase hex SHA-256 hash of an opaque refresh token."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def generate_invite_code() -> str:
    """Generate an unpredictable URL-safe incident invite code."""
    return secrets.token_urlsafe(12)
