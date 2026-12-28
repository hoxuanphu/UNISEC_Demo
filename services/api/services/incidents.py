from __future__ import annotations

import json
import math
import mimetypes
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import Actor, IncidentActor
from services.api.auth.tokens import format_utc, utc_now
from services.api.storage.base import (
    ConflictError,
    DatabaseTransaction,
    ForbiddenError,
    MediaStorage,
    NotFoundError,
    StorageBackend,
    ValidationError,
)

_REV_SUFFIX_RE = re.compile(r"-rev\d+$")
_MEDIA_TYPE_OVERRIDES = {
    ".bin": "application/octet-stream",
    ".geojson": "application/geo+json",
    ".glb": "model/gltf-binary",
    ".json": "application/json",
    ".kml": "application/vnd.google-earth.kml+xml",
    ".png": "image/png",
    ".terrain": "application/octet-stream",
    ".webp": "image/webp",
}
_PUBLIC_WARNING_KINDS = ("suspected-landslide", "road-damage", "water")


def _validate_rel_path(rel_path: str) -> str:
    if not isinstance(rel_path, str) or not rel_path:
        raise ValidationError("Asset path must be a non-empty string")
    if "\x00" in rel_path or "\\" in rel_path:
        raise ValidationError("Asset path contains forbidden characters")
    if (
        rel_path.startswith("/")
        or PurePosixPath(rel_path).is_absolute()
        or PureWindowsPath(rel_path).is_absolute()
        or PureWindowsPath(rel_path).drive
    ):
        raise ValidationError("Asset path must be relative")
    parts = rel_path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValidationError("Asset path contains invalid segments")
    return "/".join(parts)


def _incident_asset_prefix(tx: DatabaseTransaction, incident_id: str) -> str:
    row = tx.fetchone(
        """
        SELECT manifest_object_key
        FROM incident_revisions
        WHERE incident_id = ?
        ORDER BY version_no ASC
        LIMIT 1
        """,
        (incident_id,),
    )
    if row is not None and isinstance(row["manifest_object_key"], str) and "/" in row["manifest_object_key"]:
        prefix = row["manifest_object_key"].split("/", 1)[0]
        return _validate_rel_path(prefix)
    return _validate_rel_path(incident_id)


def _read_json_object(media: MediaStorage, object_key: str) -> dict[str, Any]:
    path = media.read_path("geo", object_key)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise NotFoundError(f"Stored asset {object_key!r} could not be read") from exc
    if not isinstance(parsed, dict):
        raise ValidationError(f"Stored asset {object_key!r} is not a JSON object")
    return parsed


def _fetch_revision_row(
    tx: DatabaseTransaction,
    incident_id: str,
    revision: int | None = None,
) -> Any:
    if revision is not None:
        if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
            raise ValidationError("revision must be a positive integer")
        row = tx.fetchone(
            """
            SELECT id, incident_id, version_no, dataset_version, review_status,
                   snapshot_at, manifest_hash, manifest_object_key, hazard_revision,
                   published_by, published_at
            FROM incident_revisions
            WHERE incident_id = ? AND version_no = ?
            """,
            (incident_id, revision),
        )
    else:
        row = tx.fetchone(
            """
            SELECT id, incident_id, version_no, dataset_version, review_status,
                   snapshot_at, manifest_hash, manifest_object_key, hazard_revision,
                   published_by, published_at
            FROM incident_revisions
            WHERE incident_id = ?
            ORDER BY version_no DESC
            LIMIT 1
            """,
            (incident_id,),
        )
    if row is None:
        raise NotFoundError(f"Revision not found for incident {incident_id!r}")
    return row


def _serialize_revision(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "versionNo": int(row["version_no"]),
        "datasetVersion": row["dataset_version"],
        "reviewStatus": row["review_status"],
        "snapshotAt": row["snapshot_at"],
        "manifestHash": row["manifest_hash"],
        "manifestObjectKey": row["manifest_object_key"],
        "hazardRevision": int(row["hazard_revision"]),
        "publishedBy": row["published_by"],
        "publishedAt": row["published_at"],
    }


def _resolve_workspace_object_key(
    incident_id: str,
    prefix: str,
    manifest: dict[str, Any],
) -> str:
    workspace = manifest.get("workspace")
    if not isinstance(workspace, dict) or not isinstance(workspace.get("url"), str):
        raise NotFoundError(f"Manifest for incident {incident_id!r} has no workspace reference")
    url = workspace["url"]
    if "://" in url:
        raise ValidationError("External workspace URLs are not supported")
    api_prefix = f"/api/v1/incidents/{incident_id}/assets/"
    if url.startswith(api_prefix):
        rel = _validate_rel_path(url[len(api_prefix) :])
    elif url.startswith("/"):
        rel = _validate_rel_path(url.lstrip("/"))
    else:
        rel = _validate_rel_path(url)
    return f"{prefix}/{rel}"


def _next_dataset_version(
    tx: DatabaseTransaction,
    current_dataset_version: str,
    next_version: int,
) -> str:
    base = _REV_SUFFIX_RE.sub("", current_dataset_version)
    candidate = f"{base}-rev{next_version}"
    if tx.fetchone("SELECT 1 FROM incident_revisions WHERE dataset_version = ?", (candidate,)) is None:
        return candidate
    return f"{candidate}-{uuid4().hex[:6]}"


def _parse_bbox(raw_bbox: str) -> tuple[float, float, float, float]:
    parts = [segment.strip() for segment in raw_bbox.split(",")]
    if len(parts) != 4:
        raise ValidationError("bbox must be 'minLon,minLat,maxLon,maxLat'")
    try:
        min_lon, min_lat, max_lon, max_lat = (float(p) for p in parts)
    except ValueError as exc:
        raise ValidationError("bbox coordinates must be valid numbers") from exc
    if not all(math.isfinite(v) for v in (min_lon, min_lat, max_lon, max_lat)):
        raise ValidationError("bbox coordinates must be finite")
    if min_lon > max_lon or min_lat > max_lat:
        raise ValidationError("bbox min values must not exceed max values")
    return min_lon, min_lat, max_lon, max_lat


def _extract_lon_lat(geom_geojson: str, row: Any) -> tuple[float, float] | None:
    try:
        geom = json.loads(geom_geojson)
    except (TypeError, json.JSONDecodeError):
        geom = None
    if isinstance(geom, dict) and geom.get("type") == "Point":
        coords = geom.get("coordinates")
        if (
            isinstance(coords, list)
            and len(coords) >= 2
            and isinstance(coords[0], (int, float))
            and isinstance(coords[1], (int, float))
            and not isinstance(coords[0], bool)
            and not isinstance(coords[1], bool)
        ):
            return float(coords[0]), float(coords[1])
    if (
        row["min_lon"] is not None
        and row["max_lon"] is not None
        and row["min_lat"] is not None
        and row["max_lat"] is not None
    ):
        return (
            (float(row["min_lon"]) + float(row["max_lon"])) / 2.0,
            (float(row["min_lat"]) + float(row["max_lat"])) / 2.0,
        )
    return None


def guess_asset_media_type(path: Path) -> str:
    override = _MEDIA_TYPE_OVERRIDES.get(path.suffix.lower())
    if override is not None:
        return override
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or "application/octet-stream"


def list_incidents(storage: StorageBackend, actor: Actor) -> list[dict[str, Any]]:
    with storage.read() as tx:
        if actor.is_admin:
            inc_rows = tx.fetchall(
                """
                SELECT id, code, title_i18n, default_crs, hazard_revision
                FROM incidents
                ORDER BY triggered_at DESC, id ASC
                """
            )
            member_rows = tx.fetchall(
                "SELECT incident_id, role FROM incident_memberships WHERE user_id = ?",
                (actor.user_id,),
            )
            roles_by_inc: dict[str, set[str]] = {}
            for m in member_rows:
                roles_by_inc.setdefault(m["incident_id"], set()).add(m["role"])
            for inc in inc_rows:
                roles_by_inc.setdefault(inc["id"], set()).add("admin")
        else:
            inc_rows = tx.fetchall(
                """
                SELECT DISTINCT i.id, i.code, i.title_i18n, i.default_crs, i.hazard_revision
                FROM incidents i
                JOIN incident_memberships im ON im.incident_id = i.id
                WHERE im.user_id = ?
                ORDER BY i.triggered_at DESC, i.id ASC
                """,
                (actor.user_id,),
            )
            member_rows = tx.fetchall(
                "SELECT incident_id, role FROM incident_memberships WHERE user_id = ?",
                (actor.user_id,),
            )
            roles_by_inc = {}
            for m in member_rows:
                roles_by_inc.setdefault(m["incident_id"], set()).add(m["role"])

        rev_rows = tx.fetchall(
            """
            SELECT r.incident_id, r.dataset_version
            FROM incident_revisions r
            JOIN (
                SELECT incident_id, MAX(version_no) AS max_ver
                FROM incident_revisions
                GROUP BY incident_id
            ) latest ON latest.incident_id = r.incident_id AND latest.max_ver = r.version_no
            """
        )
        latest_dataset_by_inc = {r["incident_id"]: r["dataset_version"] for r in rev_rows}

    result: list[dict[str, Any]] = []
    for inc in inc_rows:
        try:
            title = json.loads(inc["title_i18n"])
        except json.JSONDecodeError:
            title = inc["title_i18n"]
        result.append(
            {
                "id": inc["id"],
                "code": inc["code"],
                "title": title,
                "defaultCrs": inc["default_crs"],
                "hazardRevision": int(inc["hazard_revision"]),
                "roles": sorted(roles_by_inc.get(inc["id"], set())),
                "latestDatasetVersion": latest_dataset_by_inc.get(inc["id"]),
            }
        )
    return result


def get_manifest(
    storage: StorageBackend,
    media: MediaStorage,
    incident_id: str,
    *,
    revision: int | None = None,
) -> dict[str, Any]:
    with storage.read() as tx:
        rev = _fetch_revision_row(tx, incident_id, revision=revision)
        manifest_key = rev["manifest_object_key"]
    return _read_json_object(media, manifest_key)


def get_workspace(
    storage: StorageBackend,
    media: MediaStorage,
    incident_id: str,
    *,
    revision: int | None = None,
) -> dict[str, Any]:
    with storage.read() as tx:
        rev = _fetch_revision_row(tx, incident_id, revision=revision)
        manifest_key = rev["manifest_object_key"]
        prefix = _incident_asset_prefix(tx, incident_id)
    manifest = _read_json_object(media, manifest_key)
    packet_key = _resolve_workspace_object_key(incident_id, prefix, manifest)
    return _read_json_object(media, packet_key)


def list_revisions(storage: StorageBackend, incident_id: str) -> list[dict[str, Any]]:
    with storage.read() as tx:
        rows = tx.fetchall(
            """
            SELECT id, incident_id, version_no, dataset_version, review_status,
                   snapshot_at, manifest_hash, manifest_object_key, hazard_revision,
                   published_by, published_at
            FROM incident_revisions
            WHERE incident_id = ?
            ORDER BY version_no ASC
            """,
            (incident_id,),
        )
    return [_serialize_revision(row) for row in rows]


def publish_revision(
    storage: StorageBackend,
    media: MediaStorage,
    *,
    incident_actor: IncidentActor,
    expected_hazard_revision: int,
    note: str | None = None,
) -> dict[str, Any]:
    if (
        isinstance(expected_hazard_revision, bool)
        or not isinstance(expected_hazard_revision, int)
        or expected_hazard_revision < 1
    ):
        raise ValidationError("expectedHazardRevision must be a positive integer")

    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id

    with storage.read() as tx:
        inc = tx.fetchone(
            "SELECT id, code, default_crs, hazard_revision FROM incidents WHERE id = ?",
            (incident_id,),
        )
        if inc is None:
            raise NotFoundError(f"Incident {incident_id!r} not found")
        current_hazard_rev = int(inc["hazard_revision"])
        if expected_hazard_revision != current_hazard_rev:
            raise ConflictError(
                code="stale_hazard_revision",
                detail=(
                    f"Expected hazard revision {expected_hazard_revision}, "
                    f"current is {current_hazard_rev}"
                ),
                current_hazard_revision=current_hazard_rev,
            )
        latest = _fetch_revision_row(tx, incident_id, revision=None)
        expected_version_no = int(latest["version_no"])
        next_version = expected_version_no + 1
        next_dataset_version = _next_dataset_version(tx, latest["dataset_version"], next_version)
        prefix = _incident_asset_prefix(tx, incident_id)
        default_crs = inc["default_crs"]
        latest_id = latest["id"]
        latest_manifest_key = latest["manifest_object_key"]

    latest_manifest = _read_json_object(media, latest_manifest_key)
    latest_packet_key = _resolve_workspace_object_key(incident_id, prefix, latest_manifest)
    latest_packet = _read_json_object(media, latest_packet_key)

    now_dt = utc_now().replace(microsecond=0)
    snapshot_iso = now_dt.isoformat()
    now_iso = format_utc(now_dt)
    new_rev_id = f"rev-{uuid4().hex}"
    rev_slug = f"v{next_version}-{new_rev_id[4:12]}"
    packet_rel = f"revisions/{rev_slug}/incident.json"
    packet_key = f"{prefix}/{packet_rel}"
    manifest_key = f"{prefix}/revisions/{rev_slug}/manifest.json"

    new_packet = dict(latest_packet)
    new_packet["datasetVersion"] = next_dataset_version
    new_packet["reviewStatus"] = "published"
    new_packet["crs"] = default_crs
    if isinstance(new_packet.get("incident"), dict):
        new_incident = dict(new_packet["incident"])
        new_incident["asOf"] = snapshot_iso
        new_packet["incident"] = new_incident
    packet_bytes = json.dumps(new_packet, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    packet_obj = media.write_object("geo", packet_key, packet_bytes)

    new_manifest = dict(latest_manifest)
    new_manifest["datasetVersion"] = next_dataset_version
    new_manifest["reviewStatus"] = "published"
    new_manifest["snapshotAt"] = snapshot_iso
    new_manifest["crs"] = default_crs
    new_manifest["workspace"] = {
        "url": f"/api/v1/incidents/{incident_id}/assets/{packet_rel}",
        "byteLength": packet_obj.byte_length,
        "sha256": packet_obj.sha256,
    }
    manifest_bytes = json.dumps(new_manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        manifest_obj = media.write_object("geo", manifest_key, manifest_bytes)
    except Exception:
        media.delete_object("geo", packet_key)
        raise

    try:
        with storage.write() as tx:
            inc_row = tx.fetchone(
                "SELECT hazard_revision FROM incidents WHERE id = ?",
                (incident_id,),
            )
            if inc_row is None:
                raise NotFoundError(f"Incident {incident_id!r} not found")
            current_hr = int(inc_row["hazard_revision"])
            if expected_hazard_revision != current_hr:
                raise ConflictError(
                    code="stale_hazard_revision",
                    detail=f"Expected hazard revision {expected_hazard_revision}, current is {current_hr}",
                    current_hazard_revision=current_hr,
                )
            cur_latest = _fetch_revision_row(tx, incident_id, revision=None)
            cur_version_no = int(cur_latest["version_no"])
            if cur_version_no != expected_version_no:
                raise ConflictError(
                    code="revision_conflict",
                    detail="A newer revision was published concurrently",
                    current_version=cur_version_no,
                    current_hazard_revision=current_hr,
                )

            tx.execute(
                """
                INSERT INTO incident_revisions (
                    id, incident_id, version_no, dataset_version, review_status,
                    snapshot_at, manifest_hash, manifest_object_key, hazard_revision,
                    published_by, published_at
                )
                VALUES (?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_rev_id,
                    incident_id,
                    next_version,
                    next_dataset_version,
                    snapshot_iso,
                    manifest_obj.sha256,
                    manifest_key,
                    current_hr,
                    actor_id,
                    now_iso,
                ),
            )
            tx.execute(
                """
                INSERT INTO revision_assets (revision_id, asset_id, content_hash)
                SELECT ?, asset_id, content_hash
                FROM revision_assets
                WHERE revision_id = ?
                """,
                (new_rev_id, latest_id),
            )
            tx.execute(
                """
                INSERT INTO revision_networks (revision_id, network_version, network_object_key, content_hash)
                SELECT ?, network_version, network_object_key, content_hash
                FROM revision_networks
                WHERE revision_id = ?
                """,
                (new_rev_id, latest_id),
            )
            cursor_row = tx.fetchone(
                "SELECT COALESCE(MAX(cursor), 0) + 1 AS next_cursor FROM outbox_events WHERE incident_id = ?",
                (incident_id,),
            )
            event_cursor = int(cursor_row["next_cursor"])
            event_payload = {
                "revisionId": new_rev_id,
                "versionNo": next_version,
                "datasetVersion": next_dataset_version,
                "hazardRevision": current_hr,
                "manifestHash": manifest_obj.sha256,
                "note": note,
            }
            tx.execute(
                """
                INSERT INTO outbox_events (
                    event_id, incident_id, cursor, event_type, payload, published_at
                )
                VALUES (?, ?, ?, 'revision.published', ?, ?)
                """,
                (
                    f"evt-{uuid4().hex}",
                    incident_id,
                    event_cursor,
                    json.dumps(event_payload, ensure_ascii=False, separators=(",", ":")),
                    now_iso,
                ),
            )
            tx.execute(
                """
                INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
                VALUES (?, ?, ?, 'revision.published', ?, ?)
                """,
                (uuid4().hex, incident_id, actor_id, f"revision:{new_rev_id}", now_iso),
            )
    except Exception:
        media.delete_object("geo", manifest_key)
        media.delete_object("geo", packet_key)
        raise

    return {
        "id": new_rev_id,
        "incidentId": incident_id,
        "versionNo": next_version,
        "datasetVersion": next_dataset_version,
        "reviewStatus": "published",
        "snapshotAt": snapshot_iso,
        "manifestHash": manifest_obj.sha256,
        "manifestObjectKey": manifest_key,
        "hazardRevision": current_hazard_rev,
        "publishedBy": actor_id,
        "publishedAt": now_iso,
        "eventCursor": event_cursor,
    }


def resolve_incident_asset(
    storage: StorageBackend,
    media: MediaStorage,
    incident_id: str,
    asset_path: str,
) -> tuple[Path, str]:
    rel = _validate_rel_path(asset_path)
    with storage.read() as tx:
        prefix = _incident_asset_prefix(tx, incident_id)
    object_key = f"{prefix}/{rel}"
    target = media.read_path("geo", object_key)

    media_root = getattr(media, "root", None)
    if media_root is not None:
        prefix_root = (Path(media_root) / "geo" / prefix).resolve()
        if not target.resolve().is_relative_to(prefix_root):
            raise ForbiddenError("Asset path escapes incident prefix")

    return target, guess_asset_media_type(target)


def list_eo_assets(
    storage: StorageBackend,
    incident_id: str,
    *,
    bbox: str | None = None,
) -> list[dict[str, Any]]:
    params: list[Any] = [incident_id]
    bbox_clause = ""
    if bbox is not None and bbox.strip() != "":
        min_lon, min_lat, max_lon, max_lat = _parse_bbox(bbox)
        bbox_clause = (
            " AND min_lon IS NOT NULL AND min_lat IS NOT NULL"
            " AND max_lon IS NOT NULL AND max_lat IS NOT NULL"
            " AND max_lon >= ? AND min_lon <= ?"
            " AND max_lat >= ? AND min_lat <= ?"
        )
        params.extend([min_lon, max_lon, min_lat, max_lat])

    with storage.read() as tx:
        rows = tx.fetchall(
            f"""
            SELECT id, incident_id, asset_kind, sensor, acquired_at, gsd_m, cloud_pct,
                   object_uri, sha256, geom_geojson, min_lon, min_lat, max_lon, max_lat
            FROM eo_assets
            WHERE incident_id = ?{bbox_clause}
            ORDER BY acquired_at DESC, id ASC
            """,
            tuple(params),
        )

    assets: list[dict[str, Any]] = []
    for row in rows:
        try:
            geometry = json.loads(row["geom_geojson"])
        except json.JSONDecodeError:
            geometry = None
        has_bbox = all(
            row[col] is not None for col in ("min_lon", "min_lat", "max_lon", "max_lat")
        )
        assets.append(
            {
                "id": row["id"],
                "incidentId": row["incident_id"],
                "assetKind": row["asset_kind"],
                "sensor": row["sensor"],
                "acquiredAt": row["acquired_at"],
                "gsdM": row["gsd_m"],
                "cloudPct": row["cloud_pct"],
                "objectUri": row["object_uri"],
                "sha256": row["sha256"],
                "geometry": geometry,
                "bbox": (
                    [row["min_lon"], row["min_lat"], row["max_lon"], row["max_lat"]]
                    if has_bbox
                    else None
                ),
            }
        )
    return assets


def get_public_summary(storage: StorageBackend, incident_id: str) -> dict[str, Any]:
    with storage.read() as tx:
        inc = tx.fetchone("SELECT id, code FROM incidents WHERE id = ?", (incident_id,))
        if inc is None:
            raise NotFoundError(f"Incident {incident_id!r} not found")
        count_row = tx.fetchone(
            """
            SELECT COUNT(*) AS cnt
            FROM field_submissions
            WHERE incident_id = ? AND kind = 'help'
            """,
            (incident_id,),
        )
        placeholders = ", ".join("?" for _ in _PUBLIC_WARNING_KINDS)
        warning_rows = tx.fetchall(
            f"""
            SELECT kind, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status
            FROM field_submissions
            WHERE incident_id = ?
              AND kind IN ({placeholders})
              AND review_status != 'rejected'
            ORDER BY submitted_at DESC, id ASC
            """,
            (incident_id, *_PUBLIC_WARNING_KINDS),
        )

    warnings: list[dict[str, Any]] = []
    for row in warning_rows:
        coords = _extract_lon_lat(row["geom_geojson"], row)
        if coords is None:
            continue
        lon, lat = coords
        warnings.append(
            {
                "kind": row["kind"],
                "latitude": round(lat, 3),
                "longitude": round(lon, 3),
                "reviewStatus": row["review_status"],
            }
        )

    return {
        "incidentId": inc["id"],
        "code": inc["code"],
        "requests": int(count_row["cnt"]),
        "warnings": warnings,
    }
