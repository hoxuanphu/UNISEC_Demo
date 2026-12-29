from __future__ import annotations

import re
from pathlib import Path
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import Actor, check_incident_permission, resolve_incident_actor
from services.api.auth.tokens import format_utc, utc_now
from services.api.config import ApiSettings
from services.api.storage.base import (
    ConflictError,
    ForbiddenError,
    MediaStorage,
    NotFoundError,
    StorageBackend,
    ValidationError,
    VerifiedObject,
)

ALLOWED_MEDIA_TYPES = frozenset({"photo", "voice"})
ALLOWED_MIME_BY_TYPE: dict[str, dict[str, str]] = {
    "photo": {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
    },
    "voice": {
        "audio/webm": ".webm",
        "audio/ogg": ".ogg",
        "audio/mp4": ".m4a",
        "audio/mpeg": ".mp3",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
    },
}
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _validate_presign_inputs(
    *,
    media_type: str,
    mime: str,
    byte_length: int,
    sha256: str,
    max_upload_bytes: int,
) -> tuple[str, str, str, str]:
    if not isinstance(media_type, str) or media_type not in ALLOWED_MEDIA_TYPES:
        raise ValidationError(f"Unsupported mediaType: {media_type!r}")
    if not isinstance(mime, str):
        raise ValidationError("mime must be a string")
    normalized_mime = mime.strip().lower()
    ext = ALLOWED_MIME_BY_TYPE[media_type].get(normalized_mime)
    if ext is None:
        raise ValidationError(
            f"Unsupported MIME {mime!r} for mediaType {media_type!r}"
        )
    if (
        isinstance(byte_length, bool)
        or not isinstance(byte_length, int)
        or byte_length <= 0
        or byte_length > max_upload_bytes
    ):
        raise ValidationError(
            f"byteLength must be between 1 and {max_upload_bytes} bytes"
        )
    if not isinstance(sha256, str):
        raise ValidationError("sha256 must be a hex string")
    normalized_sha = sha256.strip().lower()
    if not _SHA256_RE.fullmatch(normalized_sha):
        raise ValidationError("sha256 must be a 64-character lowercase hex digest")
    return media_type, normalized_mime, ext, normalized_sha


def presign_upload(
    storage: StorageBackend,
    media: MediaStorage,
    settings: ApiSettings,
    *,
    actor: Actor,
    incident_id: str,
    media_type: str,
    mime: str,
    byte_length: int,
    sha256: str,
) -> dict[str, Any]:
    """Authorize and register a pending media object, returning a short-lived upload URL."""
    valid_type, norm_mime, ext, norm_sha = _validate_presign_inputs(
        media_type=media_type,
        mime=mime,
        byte_length=byte_length,
        sha256=sha256,
        max_upload_bytes=settings.max_upload_bytes,
    )
    media_id = f"med-{uuid4().hex}"
    object_key = f"{incident_id}/{media_id}{ext}"
    now_iso = format_utc(utc_now())

    with storage.write() as tx:
        check_incident_permission(tx, actor, incident_id, "media:upload")
        signed = media.create_upload_url(
            "private",
            object_key,
            media_id=media_id,
            incident_id=incident_id,
            owner_id=actor.user_id,
            mime=norm_mime,
            expected_bytes=byte_length,
            ttl_s=settings.media_url_ttl_s,
        )
        tx.execute(
            """
            INSERT INTO media_objects (
                id, incident_id, owner_id, media_type, object_key,
                thumb_key, mime, byte_length, sha256, verification_status, created_at
            )
            VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?)
            """,
            (
                media_id,
                incident_id,
                actor.user_id,
                valid_type,
                object_key,
                norm_mime,
                byte_length,
                norm_sha,
                now_iso,
            ),
        )

    return {
        "mediaId": media_id,
        "uploadUrl": signed.url,
        "expiresAt": signed.expires_at,
    }


def upload_by_token(
    storage: StorageBackend,
    media: MediaStorage,
    *,
    token: str | None = None,
    claims: dict[str, Any] | None = None,
    data: bytes,
) -> dict[str, Any]:
    """Verify an upload token and expected byte count, then atomically persist raw bytes if still pending."""
    resolved_claims = media.verify_token(token or "", "upload") if claims is None else claims
    expected_bytes = int(resolved_claims["expected_bytes"])
    if len(data) != expected_bytes:
        raise ValidationError(
            f"Upload size mismatch: expected {expected_bytes} bytes, got {len(data)}"
        )

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, owner_id, object_key, byte_length, verification_status
            FROM media_objects
            WHERE id = ? AND incident_id = ?
            """,
            (resolved_claims["media_id"], resolved_claims["incident_id"]),
        )
        if row is None:
            raise NotFoundError(f"Media {resolved_claims['media_id']!r} not found")
        if (
            row["owner_id"] != resolved_claims["owner_id"]
            or row["object_key"] != resolved_claims["object_key"]
            or int(row["byte_length"]) != expected_bytes
        ):
            raise ForbiddenError("Upload token claims do not match media record")
        if row["verification_status"] != "pending":
            raise ConflictError(
                code="media_already_finalized",
                detail=f"Media {resolved_claims['media_id']!r} is already {row['verification_status']}",
            )
        written = media.write_object("private", resolved_claims["object_key"], data)

    return {
        "mediaId": resolved_claims["media_id"],
        "byteLength": written.byte_length,
        "sha256": written.sha256,
    }


def complete_upload(
    storage: StorageBackend,
    media: MediaStorage,
    *,
    actor: Actor,
    media_id: str,
) -> dict[str, Any]:
    """Verify uploaded object bytes and SHA-256 on disk and mark media verified."""
    rejection_exc: ValidationError | None = None
    missing_exc: NotFoundError | None = None
    verified: VerifiedObject | None = None

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, owner_id, object_key, byte_length, sha256, verification_status
            FROM media_objects
            WHERE id = ?
            """,
            (media_id,),
        )
        if row is None:
            raise NotFoundError(f"Media {media_id!r} not found")
        if row["owner_id"] != actor.user_id:
            raise ForbiddenError("Only the media owner can complete upload")
        check_incident_permission(tx, actor, row["incident_id"], "media:upload")
        if row["verification_status"] == "rejected":
            raise ConflictError(
                code="media_rejected",
                detail=f"Media {media_id!r} was rejected",
            )
        object_key = row["object_key"]
        expected_sha256 = row["sha256"]
        expected_bytes = int(row["byte_length"])

        try:
            verified = media.verify_object(
                "private",
                object_key,
                expected_sha256,
                expected_bytes,
            )
        except NotFoundError as exc:
            missing_exc = exc
        except ValidationError as exc:
            cursor = tx.execute(
                """
                UPDATE media_objects
                SET verification_status = 'rejected'
                WHERE id = ? AND verification_status = 'pending'
                """,
                (media_id,),
            )
            if cursor.rowcount == 1:
                media.delete_object("private", object_key)
            rejection_exc = exc
        else:
            if row["verification_status"] == "pending":
                tx.execute(
                    """
                    UPDATE media_objects
                    SET verification_status = 'verified'
                    WHERE id = ? AND verification_status = 'pending'
                    """,
                    (media_id,),
                )

    if missing_exc is not None:
        raise ConflictError(
            code="media_not_uploaded",
            detail="Media bytes have not been uploaded yet",
        ) from missing_exc
    if rejection_exc is not None:
        raise ValidationError(str(rejection_exc)) from rejection_exc

    assert verified is not None
    return {
        "mediaId": media_id,
        "verificationStatus": "verified",
        "byteLength": verified.byte_length,
        "sha256": verified.sha256,
    }


def get_download_url(
    storage: StorageBackend,
    media: MediaStorage,
    settings: ApiSettings,
    *,
    actor: Actor,
    media_id: str,
) -> dict[str, Any]:
    """Issue a short-lived signed download URL for verified media to authorized incident members."""
    with storage.read() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, owner_id, object_key, mime, byte_length, verification_status
            FROM media_objects
            WHERE id = ?
            """,
            (media_id,),
        )
        if row is None:
            raise NotFoundError(f"Media {media_id!r} not found")
        incident_actor = resolve_incident_actor(tx, actor, row["incident_id"])
        can_read_all = incident_actor.has_permission("media:read") or incident_actor.has_permission(
            "media:read_all"
        )
        can_read_own = row["owner_id"] == actor.user_id and incident_actor.has_permission(
            "media:read_own"
        )
        if not (can_read_all or can_read_own):
            raise ForbiddenError("Not authorized to access this media object")
        if row["verification_status"] != "verified":
            raise ConflictError(
                code="media_not_verified",
                detail=f"Media {media_id!r} is {row['verification_status']}, not verified",
            )
        signed = media.create_download_url(
            "private",
            row["object_key"],
            media_id=row["id"],
            incident_id=row["incident_id"],
            ttl_s=settings.media_url_ttl_s,
        )

    return {
        "mediaId": row["id"],
        "url": signed.url,
        "expiresAt": signed.expires_at,
        "mime": row["mime"],
        "byteLength": int(row["byte_length"]),
    }


def resolve_download_target(
    storage: StorageBackend,
    media: MediaStorage,
    *,
    token: str,
) -> tuple[Path, str]:
    """Verify a download token and return the local disk path and MIME type."""
    claims = media.verify_token(token, "download")
    with storage.read() as tx:
        row = tx.fetchone(
            """
            SELECT object_key, mime, verification_status
            FROM media_objects
            WHERE id = ? AND incident_id = ?
            """,
            (claims["media_id"], claims["incident_id"]),
        )
        if row is None:
            raise NotFoundError("Media object not found")
        if row["verification_status"] != "verified":
            raise ConflictError(
                code="media_not_verified",
                detail="Media object is not verified",
            )
        if row["object_key"] != claims["object_key"]:
            raise ForbiddenError("Download token object mismatch")
        mime = row["mime"]

    target = media.read_path("private", claims["object_key"])
    return target, mime
