from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import (
    Actor,
    IncidentActor,
    check_incident_permission,
    resolve_incident_actor,
)
from services.api.auth.tokens import format_utc, utc_now
from services.api.config import ApiSettings
from services.api.services.outbox import OutboxBroker, OutboxEvent, append_event
from services.api.storage.base import (
    ConflictError,
    DatabaseTransaction,
    ForbiddenError,
    IdempotencyMismatchError,
    MediaStorage,
    NotFoundError,
    StorageBackend,
    ValidationError,
)

VALID_SUBMISSION_KINDS = frozenset(
    {"suspected-landslide", "road-damage", "water", "survey", "help", "other"}
)
HAZARD_SUBMISSION_KINDS = ("suspected-landslide", "road-damage", "water")
VALID_LOCATION_SOURCES = frozenset({"map", "device", "photo", "manual", "community"})
VALID_REVIEW_STATUSES = frozenset({"pending", "checked", "needs-info", "rejected"})
_OP_SUBMISSION_CREATE = "submission:create"
_OP_SUBMISSION_ATTACH_MEDIA = "submission:attach_media"
MAX_NOTE_CHARS = 4000
MAX_JSON_FIELD_BYTES = 32_768
_DATA_BASE64_RE = re.compile(r"data:[^,\s]*;base64,", re.IGNORECASE)


def _check_no_base64_data_uri(value: Any, field: str) -> None:
    if isinstance(value, str):
        if _DATA_BASE64_RE.search(value):
            raise ValidationError(f"{field} must not contain inline base64 data URIs")
        return
    if isinstance(value, dict):
        for k, v in value.items():
            _check_no_base64_data_uri(k, field)
            _check_no_base64_data_uri(v, field)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _check_no_base64_data_uri(item, field)


def _validate_note(note: Any) -> str | None:
    if note is None:
        return None
    if not isinstance(note, str):
        raise ValidationError("note must be a string")
    if len(note) > MAX_NOTE_CHARS:
        raise ValidationError(f"note must not exceed {MAX_NOTE_CHARS} characters")
    _check_no_base64_data_uri(note, "note")
    return note


def _validate_json_field(value: Any, field: str) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValidationError(f"{field} must be a JSON object")
    _check_no_base64_data_uri(value, field)
    try:
        encoded = json.dumps(
            value,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"{field} contains non-JSON-serializable values") from exc
    if len(encoded) > MAX_JSON_FIELD_BYTES:
        raise ValidationError(f"{field} must not exceed {MAX_JSON_FIELD_BYTES} bytes")
    return value


def _canonical_hash(payload: dict[str, Any]) -> str:
    try:
        encoded = json.dumps(
            payload,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValidationError("Payload contains non-JSON-serializable values") from exc
    return hashlib.sha256(encoded).hexdigest()


def _require_non_empty_str(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    return value.strip()


def _validate_point_geom(geom: Any) -> tuple[dict[str, Any], float, float]:
    if not isinstance(geom, dict) or geom.get("type") != "Point":
        raise ValidationError("geom must be a GeoJSON Point")
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or len(coords) not in (2, 3):
        raise ValidationError("Point coordinates must be [lon, lat] or [lon, lat, elev]")
    for item in coords:
        if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
            raise ValidationError("Point coordinates must be finite numbers")
    lon = float(coords[0])
    lat = float(coords[1])
    if lon < -180.0 or lon > 180.0 or lat < -90.0 or lat > 90.0:
        raise ValidationError("Point coordinates must be valid WGS84 [lon, lat]")
    normalized_coords: list[float] = [lon, lat] if len(coords) == 2 else [lon, lat, float(coords[2])]
    return {"type": "Point", "coordinates": normalized_coords}, lon, lat


def _safe_json_loads(raw: str | None, default: Any = None) -> Any:
    if raw is None or raw == "":
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _append_outbox_event(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    event_type: str,
    payload: dict[str, Any],
    published_at: str,
) -> OutboxEvent:
    return append_event(
        tx,
        incident_id,
        event_type,
        payload,
        published_at=published_at,
    )


def _verify_attachable_media(
    tx: DatabaseTransaction,
    *,
    media_id: str,
    incident_id: str,
    owner_id: str,
) -> None:
    row = tx.fetchone(
        """
        SELECT id, incident_id, owner_id, verification_status
        FROM media_objects
        WHERE id = ?
        """,
        (media_id,),
    )
    if row is None:
        raise NotFoundError(f"Media {media_id!r} not found")
    if row["incident_id"] != incident_id:
        raise ForbiddenError("Media object belongs to a different incident")
    if row["owner_id"] != owner_id:
        raise ForbiddenError("Cannot attach media owned by another user")
    if row["verification_status"] != "verified":
        raise ConflictError(
            code="media_not_verified",
            detail=f"Media {media_id!r} is {row['verification_status']}, not verified",
        )


def _submission_role_for_actor(incident_actor: IncidentActor) -> str:
    # field_submissions.role CHECK allows only 'resident' or 'coordinator'.
    if any(
        incident_actor.has_role(role)
        for role in ("coordinator", "admin", "rs_reviewer", "rescue_team")
    ):
        return "coordinator"
    return "resident"


def _serialize_submission_row(
    row: Any,
    media_ids: list[str],
    *,
    redact_author: bool = False,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "role": row["role"],
        "kind": row["kind"],
        "locationSource": row["location_source"],
        "accuracyM": row["accuracy_m"],
        "observedAt": row["observed_at"],
        "observedLocalTime": row["observed_local_time"],
        "submittedAt": row["submitted_at"],
        "note": row["note"],
        "geom": _safe_json_loads(row["geom_geojson"], {}),
        "reviewStatus": row["review_status"],
        "version": int(row["version"]),
    }
    if redact_author:
        # Strip reporter identity, metadata, and private media references for peer hazard items.
        data["mediaIds"] = []
    else:
        data["extra"] = _safe_json_loads(row["extra_jsonb"], {})
        data["mediaIds"] = media_ids
        data["authorId"] = row["author_id"]
        data["deviceId"] = row["device_id"]
    return data


def _fetch_media_ids_by_submission(
    tx: DatabaseTransaction,
    submission_ids: list[str],
) -> dict[str, list[str]]:
    if not submission_ids:
        return {}
    placeholders = ", ".join("?" for _ in submission_ids)
    rows = tx.fetchall(
        f"""
        SELECT submission_id, media_object_id
        FROM submission_media
        WHERE submission_id IN ({placeholders})
        ORDER BY submission_id, media_object_id
        """,
        tuple(submission_ids),
    )
    mapping: dict[str, list[str]] = {}
    for row in rows:
        mapping.setdefault(row["submission_id"], []).append(row["media_object_id"])
    return mapping


def _check_idempotency(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    actor_id: str,
    operation: str,
    request_key: str,
    payload_hash: str,
) -> dict[str, Any] | None:
    existing = tx.fetchone(
        """
        SELECT payload_hash, response
        FROM idempotency_records
        WHERE incident_id = ? AND actor_id = ? AND operation = ? AND request_key = ?
        """,
        (incident_id, actor_id, operation, request_key),
    )
    if existing is None:
        return None
    if existing["payload_hash"] != payload_hash:
        raise IdempotencyMismatchError(
            f"Idempotency key {request_key!r} already used with a different payload"
        )
    return json.loads(existing["response"])


def _store_idempotency(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    actor_id: str,
    operation: str,
    request_key: str,
    payload_hash: str,
    response: dict[str, Any],
) -> None:
    tx.execute(
        """
        INSERT INTO idempotency_records (
            incident_id, actor_id, operation, request_key, payload_hash, response
        )
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            incident_id,
            actor_id,
            operation,
            request_key,
            payload_hash,
            json.dumps(response, ensure_ascii=False, separators=(",", ":")),
        ),
    )


def create_submission(
    storage: StorageBackend,
    *,
    actor: Actor,
    incident_id: str,
    idempotency_key: str,
    device_id: str | None,
    kind: str,
    location_source: str,
    accuracy_m: float | None,
    observed_at: str | None,
    observed_local_time: str | None,
    note: str | None,
    geom: dict[str, Any],
    media_ids: list[str] | None = None,
    extra: dict[str, Any] | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> tuple[dict[str, Any], bool]:
    """Idempotently persist a field submission and emit submission.created without altering hazard_revision."""
    clean_key = _require_non_empty_str(idempotency_key, "idempotencyKey")
    if kind not in VALID_SUBMISSION_KINDS:
        raise ValidationError(f"Invalid submission kind: {kind!r}")
    if location_source not in VALID_LOCATION_SOURCES:
        raise ValidationError(f"Invalid locationSource: {location_source!r}")
    if accuracy_m is not None:
        if (
            isinstance(accuracy_m, bool)
            or not isinstance(accuracy_m, (int, float))
            or not math.isfinite(accuracy_m)
            or accuracy_m < 0
        ):
            raise ValidationError("accuracyM must be a non-negative finite number")
        accuracy_m = float(accuracy_m)

    note = _validate_note(note)
    norm_geom, lon, lat = _validate_point_geom(geom)
    raw_media_ids = list(media_ids or [])
    for mid in raw_media_ids:
        _require_non_empty_str(mid, "mediaIds item")
    unique_media_ids = list(dict.fromkeys(raw_media_ids))
    validated_extra = _validate_json_field(extra, "extra")
    extra_dict = dict(validated_extra) if validated_extra is not None else {}

    payload_hash = _canonical_hash(
        {
            "deviceId": device_id,
            "kind": kind,
            "locationSource": location_source,
            "accuracyM": accuracy_m,
            "observedAt": observed_at,
            "observedLocalTime": observed_local_time,
            "note": note,
            "geom": norm_geom,
            "mediaIds": unique_media_ids,
            "extra": extra_dict,
        }
    )

    with storage.write() as tx:
        incident_actor = check_incident_permission(tx, actor, incident_id, "submission:create")

        cached = _check_idempotency(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            operation=_OP_SUBMISSION_CREATE,
            request_key=clean_key,
            payload_hash=payload_hash,
        )
        if cached is not None:
            return cached, False

        for mid in unique_media_ids:
            _verify_attachable_media(
                tx,
                media_id=mid,
                incident_id=incident_id,
                owner_id=actor.user_id,
            )

        submission_id = f"sub-{uuid4().hex}"
        submitted_at = format_utc(utc_now())
        submission_role = _submission_role_for_actor(incident_actor)
        geom_json = json.dumps(norm_geom, separators=(",", ":"))
        extra_json = json.dumps(extra_dict, ensure_ascii=False, separators=(",", ":"))

        tx.execute(
            """
            INSERT INTO field_submissions (
                id, incident_id, author_id, device_id, role, kind, location_source,
                accuracy_m, observed_at, observed_local_time, submitted_at, note,
                geom_geojson, min_lon, min_lat, max_lon, max_lat,
                review_status, version, idempotency_key, extra_jsonb
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)
            """,
            (
                submission_id,
                incident_id,
                actor.user_id,
                device_id,
                submission_role,
                kind,
                location_source,
                accuracy_m,
                observed_at,
                observed_local_time,
                submitted_at,
                note,
                geom_json,
                lon,
                lat,
                lon,
                lat,
                clean_key,
                extra_json,
            ),
        )

        for mid in unique_media_ids:
            tx.execute(
                """
                INSERT INTO submission_media (
                    submission_id, media_object_id, author_id,
                    exif_jsonb, app_capture_jsonb, duration_s
                )
                VALUES (?, ?, ?, NULL, NULL, NULL)
                """,
                (submission_id, mid, actor.user_id),
            )

        # Product rule §5.4.2: unreviewed submissions NEVER bump incidents.hazard_revision
        # or suspend active dispatch orders.
        created_event = _append_outbox_event(
            tx,
            incident_id=incident_id,
            event_type="submission.created",
            payload={
                "submissionId": submission_id,
                "incidentId": incident_id,
                "kind": kind,
                "role": submission_role,
                "reviewStatus": "pending",
                "version": 1,
                "routeImpactAlert": kind in HAZARD_SUBMISSION_KINDS,
                "submittedAt": submitted_at,
            },
            published_at=submitted_at,
        )

        response: dict[str, Any] = {
            "id": submission_id,
            "incidentId": incident_id,
            "authorId": actor.user_id,
            "deviceId": device_id,
            "role": submission_role,
            "kind": kind,
            "locationSource": location_source,
            "accuracyM": accuracy_m,
            "observedAt": observed_at,
            "observedLocalTime": observed_local_time,
            "submittedAt": submitted_at,
            "note": note,
            "geom": norm_geom,
            "reviewStatus": "pending",
            "version": 1,
            "extra": extra_dict,
            "mediaIds": unique_media_ids,
        }
        _store_idempotency(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            operation=_OP_SUBMISSION_CREATE,
            request_key=clean_key,
            payload_hash=payload_hash,
            response=response,
        )

    if outbox_broker is not None:
        outbox_broker.notify_after_commit([created_event])

    return response, True


def list_submissions(
    storage: StorageBackend,
    *,
    actor: Actor,
    incident_id: str,
) -> list[dict[str, Any]]:
    """List incident submissions according to caller scope, redacting peer PII for residents."""
    with storage.read() as tx:
        incident_actor = resolve_incident_actor(tx, actor, incident_id)
        has_read_all = incident_actor.has_permission("submission:read")
        has_read_own = incident_actor.has_permission("submission:read_own")
        if not (has_read_all or has_read_own):
            raise ForbiddenError("Missing required permission: submission:read")

        if has_read_all:
            rows = tx.fetchall(
                """
                SELECT id, incident_id, author_id, device_id, role, kind, location_source,
                       accuracy_m, observed_at, observed_local_time, submitted_at, note,
                       geom_geojson, review_status, version, extra_jsonb
                FROM field_submissions
                WHERE incident_id = ?
                ORDER BY submitted_at DESC, id ASC
                """,
                (incident_id,),
            )
        else:
            placeholders = ", ".join("?" for _ in HAZARD_SUBMISSION_KINDS)
            rows = tx.fetchall(
                f"""
                SELECT id, incident_id, author_id, device_id, role, kind, location_source,
                       accuracy_m, observed_at, observed_local_time, submitted_at, note,
                       geom_geojson, review_status, version, extra_jsonb
                FROM field_submissions
                WHERE incident_id = ?
                  AND (
                      author_id = ?
                      OR (kind IN ({placeholders}) AND review_status != 'rejected')
                  )
                ORDER BY submitted_at DESC, id ASC
                """,
                (incident_id, actor.user_id, *HAZARD_SUBMISSION_KINDS),
            )

        media_map = _fetch_media_ids_by_submission(tx, [r["id"] for r in rows])

    return [
        _serialize_submission_row(
            row,
            media_map.get(row["id"], []),
            redact_author=(not has_read_all and row["author_id"] != actor.user_id),
        )
        for row in rows
    ]


def get_submission(
    storage: StorageBackend,
    media: MediaStorage,
    settings: ApiSettings,
    *,
    actor: Actor,
    submission_id: str,
) -> dict[str, Any]:
    """Fetch submission detail with signed download URLs for attached verified media."""
    with storage.read() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, author_id, device_id, role, kind, location_source,
                   accuracy_m, observed_at, observed_local_time, submitted_at, note,
                   geom_geojson, review_status, version, extra_jsonb
            FROM field_submissions
            WHERE id = ?
            """,
            (submission_id,),
        )
        if row is None:
            raise NotFoundError(f"Submission {submission_id!r} not found")

        incident_actor = resolve_incident_actor(tx, actor, row["incident_id"])
        can_read_all = incident_actor.has_permission("submission:read")
        can_read_own = (
            incident_actor.has_permission("submission:read_own")
            and row["author_id"] == actor.user_id
        )
        if not (can_read_all or can_read_own):
            raise ForbiddenError("Not authorized to view this submission")

        media_rows = tx.fetchall(
            """
            SELECT m.id, m.incident_id, m.media_type, m.object_key, m.mime,
                   m.byte_length, m.sha256, m.verification_status,
                   sm.exif_jsonb, sm.app_capture_jsonb, sm.duration_s
            FROM submission_media sm
            JOIN media_objects m ON m.id = sm.media_object_id
            WHERE sm.submission_id = ?
            ORDER BY m.id ASC
            """,
            (submission_id,),
        )

        media_items: list[dict[str, Any]] = []
        media_ids: list[str] = []
        for m in media_rows:
            media_ids.append(m["id"])
            if m["verification_status"] != "verified":
                continue
            signed = media.create_download_url(
                "private",
                m["object_key"],
                media_id=m["id"],
                incident_id=m["incident_id"],
                ttl_s=settings.media_url_ttl_s,
            )
            media_items.append(
                {
                    "mediaId": m["id"],
                    "mediaType": m["media_type"],
                    "mime": m["mime"],
                    "byteLength": int(m["byte_length"]),
                    "sha256": m["sha256"],
                    "verificationStatus": m["verification_status"],
                    "url": signed.url,
                    "expiresAt": signed.expires_at,
                    "exif": _safe_json_loads(m["exif_jsonb"]),
                    "appCapture": _safe_json_loads(m["app_capture_jsonb"]),
                    "durationS": m["duration_s"],
                }
            )

    result = _serialize_submission_row(row, media_ids, redact_author=False)
    result["media"] = media_items
    return result


def attach_submission_media(
    storage: StorageBackend,
    *,
    actor: Actor,
    submission_id: str,
    idempotency_key: str,
    media_id: str,
    exif: dict[str, Any] | None = None,
    app_capture: dict[str, Any] | None = None,
    duration_s: float | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> tuple[dict[str, Any], bool]:
    """Idempotently attach an already-verified media object owned by the submission author."""
    clean_key = _require_non_empty_str(idempotency_key, "idempotencyKey")
    clean_media_id = _require_non_empty_str(media_id, "mediaId")
    exif = _validate_json_field(exif, "exif")
    app_capture = _validate_json_field(app_capture, "appCapture")
    if duration_s is not None:
        if (
            isinstance(duration_s, bool)
            or not isinstance(duration_s, (int, float))
            or not math.isfinite(duration_s)
            or duration_s < 0
        ):
            raise ValidationError("durationS must be a non-negative finite number")
        duration_s = float(duration_s)

    payload_hash = _canonical_hash(
        {
            "submissionId": submission_id,
            "mediaId": clean_media_id,
            "exif": exif,
            "appCapture": app_capture,
            "durationS": duration_s,
        }
    )

    emitted: list[OutboxEvent] = []
    with storage.write() as tx:
        sub = tx.fetchone(
            """
            SELECT id, incident_id, author_id, kind, review_status, version
            FROM field_submissions
            WHERE id = ?
            """,
            (submission_id,),
        )
        if sub is None:
            raise NotFoundError(f"Submission {submission_id!r} not found")
        incident_id = sub["incident_id"]
        check_incident_permission(tx, actor, incident_id, "submission:create")
        if sub["author_id"] != actor.user_id:
            raise ForbiddenError("Only the submission owner can attach media")

        cached = _check_idempotency(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            operation=_OP_SUBMISSION_ATTACH_MEDIA,
            request_key=clean_key,
            payload_hash=payload_hash,
        )
        if cached is not None:
            return cached, False

        _verify_attachable_media(
            tx,
            media_id=clean_media_id,
            incident_id=incident_id,
            owner_id=actor.user_id,
        )

        exists = tx.fetchone(
            """
            SELECT 1 FROM submission_media
            WHERE submission_id = ? AND media_object_id = ?
            """,
            (submission_id, clean_media_id),
        )
        current_version = int(sub["version"])
        new_version = current_version
        if exists is None:
            now_iso = format_utc(utc_now())
            tx.execute(
                """
                INSERT INTO submission_media (
                    submission_id, media_object_id, author_id,
                    exif_jsonb, app_capture_jsonb, duration_s
                )
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    submission_id,
                    clean_media_id,
                    actor.user_id,
                    json.dumps(exif, ensure_ascii=False, separators=(",", ":"))
                    if exif is not None
                    else None,
                    json.dumps(app_capture, ensure_ascii=False, separators=(",", ":"))
                    if app_capture is not None
                    else None,
                    duration_s,
                ),
            )
            new_version = current_version + 1
            tx.execute(
                """
                UPDATE field_submissions
                SET version = ?
                WHERE id = ?
                """,
                (new_version, submission_id),
            )
            media_rows = tx.fetchall(
                "SELECT media_object_id FROM submission_media WHERE submission_id = ? ORDER BY media_object_id ASC",
                (submission_id,),
            )
            all_media_ids = [str(r["media_object_id"]) for r in media_rows]
            tx.execute(
                """
                INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
                VALUES (?, ?, ?, 'submission.media_attached', ?, ?)
                """,
                (uuid4().hex, incident_id, actor.user_id, f"submission:{submission_id}", now_iso),
            )
            emitted.append(
                append_event(
                    tx,
                    incident_id,
                    "submission.updated",
                    {
                        "submissionId": submission_id,
                        "incidentId": incident_id,
                        "authorId": sub["author_id"],
                        "kind": sub["kind"],
                        "reviewStatus": sub["review_status"],
                        "version": new_version,
                        "mediaId": clean_media_id,
                        "mediaIds": all_media_ids,
                        "reason": "media_attached",
                        "updatedAt": now_iso,
                    },
                    published_at=now_iso,
                )
            )

        response = {
            "submissionId": submission_id,
            "mediaId": clean_media_id,
            "attached": True,
            "version": new_version,
        }
        _store_idempotency(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            operation=_OP_SUBMISSION_ATTACH_MEDIA,
            request_key=clean_key,
            payload_hash=payload_hash,
            response=response,
        )

    if outbox_broker is not None and emitted:
        outbox_broker.notify_after_commit(emitted)

    return response, True


def review_submission(
    storage: StorageBackend,
    *,
    actor: Actor,
    submission_id: str,
    status: str,
    note: str | None,
    if_version: int,
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    """Review a submission with optimistic version locking and atomic review/outbox/audit logging."""
    if status not in VALID_REVIEW_STATUSES:
        raise ValidationError(f"Invalid review status: {status!r}")
    if isinstance(if_version, bool) or not isinstance(if_version, int) or if_version < 1:
        raise ValidationError("ifVersion must be a positive integer")
    note = _validate_note(note)

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, author_id, device_id, role, kind, location_source,
                   accuracy_m, observed_at, observed_local_time, submitted_at, note,
                   geom_geojson, review_status, version, extra_jsonb
            FROM field_submissions
            WHERE id = ?
            """,
            (submission_id,),
        )
        if row is None:
            raise NotFoundError(f"Submission {submission_id!r} not found")

        incident_id = row["incident_id"]
        check_incident_permission(tx, actor, incident_id, "submission:review")

        current_version = int(row["version"])
        if current_version != if_version:
            raise ConflictError(
                code="version_conflict",
                detail=(
                    f"Expected submission version {if_version}, "
                    f"current is {current_version}"
                ),
                current_version=current_version,
            )

        new_version = current_version + 1
        from_status = row["review_status"]
        now_iso = format_utc(utc_now())

        tx.execute(
            """
            UPDATE field_submissions
            SET review_status = ?, version = ?
            WHERE id = ? AND version = ?
            """,
            (status, new_version, submission_id, current_version),
        )
        tx.execute(
            """
            INSERT INTO submission_reviews (
                id, submission_id, reviewer_id, from_status, to_status, note, reviewed_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"rev-{uuid4().hex}",
                submission_id,
                actor.user_id,
                from_status,
                status,
                note,
                now_iso,
            ),
        )
        reviewed_event = _append_outbox_event(
            tx,
            incident_id=incident_id,
            event_type="submission.reviewed",
            payload={
                "submissionId": submission_id,
                "incidentId": incident_id,
                "authorId": row["author_id"],
                "fromStatus": from_status,
                "toStatus": status,
                "version": new_version,
                "reviewerId": actor.user_id,
                "note": note,
                "reviewedAt": now_iso,
            },
            published_at=now_iso,
        )
        tx.execute(
            """
            INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
            VALUES (?, ?, ?, 'submission.reviewed', ?, ?)
            """,
            (uuid4().hex, incident_id, actor.user_id, f"submission:{submission_id}", now_iso),
        )

        media_map = _fetch_media_ids_by_submission(tx, [submission_id])
        updated = _serialize_submission_row(row, media_map.get(submission_id, []), redact_author=False)
        updated["reviewStatus"] = status
        updated["version"] = new_version

    if outbox_broker is not None:
        outbox_broker.notify_after_commit([reviewed_event])

    return updated
