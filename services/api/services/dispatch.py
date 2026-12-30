from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import (
    Actor,
    IncidentActor,
    check_incident_permission,
    resolve_incident_actor,
)
from services.api.auth.tokens import format_utc, parse_utc, utc_now
from services.api.geo.safety import validate_dispatch_option
from services.api.geo.terrain_grid import ElevationGrid, load_elevation_grid_cached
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

_OP_DISPATCH_ISSUE = "dispatch:issue"
_VALID_MODES = frozenset({"foot", "vehicle"})
_VALID_DIRECTIONS = frozenset({"outbound", "return"})
_VALID_PHASES = frozenset(
    {"pending", "accepted", "declined", "en_route", "contact", "handover", "returning", "arrived"}
)
_OCCUPYING_STATUSES = ("active", "suspended", "returning", "recalling")
_CLOSED_STATUSES = frozenset({"completed", "declined", "cancelled"})
_VALID_WORK_STATUSES = frozenset({"open", "in-progress", "done", "deferred"})
_WORK_STATUSES_REQUIRING_NOTE = frozenset({"done", "deferred"})
_MAX_WORK_NOTE_CHARS = 1000
_MAX_WORK_OWNER_NAME_CHARS = 100
_MAX_WORK_SIGNATURE_CHARS = 4096
_DATA_BASE64_RE = re.compile(r"data:[^,\s]*;base64,", re.IGNORECASE)
_MAX_TEXT_CHARS = 2000


def _unwrap_actor(actor: Actor | IncidentActor) -> Actor:
    return actor.actor if isinstance(actor, IncidentActor) else actor


def _check_no_base64(value: Any, field: str) -> None:
    if isinstance(value, str):
        if _DATA_BASE64_RE.search(value):
            raise ValidationError(f"{field} must not contain inline base64 data URIs")
        return
    if isinstance(value, dict):
        for k, v in value.items():
            _check_no_base64(k, field)
            _check_no_base64(v, field)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _check_no_base64(item, field)


def _require_non_empty_str(value: Any, field: str, *, max_chars: int = _MAX_TEXT_CHARS) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    cleaned = value.strip()
    if len(cleaned) > max_chars:
        raise ValidationError(f"{field} must not exceed {max_chars} characters")
    _check_no_base64(cleaned, field)
    return cleaned


def _optional_str(value: Any, field: str, *, max_chars: int = _MAX_TEXT_CHARS) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValidationError(f"{field} must be a string")
    if len(value) > max_chars:
        raise ValidationError(f"{field} must not exceed {max_chars} characters")
    _check_no_base64(value, field)
    return value


def _require_strict_pos_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValidationError(f"{field} must be a positive integer")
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


def _safe_json_loads(raw: str | None, default: Any = None) -> Any:
    if raw is None or raw == "":
        return default
    try:
        return json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return default


def _validate_linestring(geom: Any, field: str = "routeGeom") -> dict[str, Any]:
    if not isinstance(geom, dict) or geom.get("type") != "LineString":
        raise ValidationError(f"{field} must be a GeoJSON LineString")
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or len(coords) < 2:
        raise ValidationError(f"{field} LineString must contain at least 2 positions")
    norm_coords: list[list[float]] = []
    for pos in coords:
        if not isinstance(pos, list) or len(pos) not in (2, 3):
            raise ValidationError(f"{field} coordinates must be [lon, lat] or [lon, lat, elev]")
        for item in pos:
            if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
                raise ValidationError(f"{field} coordinates must be finite numbers")
        lon = float(pos[0])
        lat = float(pos[1])
        if abs(lon) > 180.0 or abs(lat) > 90.0:
            raise ValidationError(f"{field} coordinates must be valid WGS84 [lon, lat]")
        norm_coords.append([lon, lat] if len(pos) == 2 else [lon, lat, float(pos[2])])
    return {"type": "LineString", "coordinates": norm_coords}


def _normalize_route_label(value: Any) -> list[str]:
    if value is None:
        return ["Route", "Route"]
    if isinstance(value, str):
        cleaned = _require_non_empty_str(value, "routeLabel", max_chars=256)
        return [cleaned, cleaned]
    if isinstance(value, list) and len(value) == 2:
        return [
            _require_non_empty_str(value[0], "routeLabel[0]", max_chars=256),
            _require_non_empty_str(value[1], "routeLabel[1]", max_chars=256),
        ]
    raise ValidationError("routeLabel must be a string or [vi, en] list of two strings")


def _normalize_options(
    raw_options: Any,
    *,
    default_base_id: str,
    forced_direction: str | None = None,
) -> list[dict[str, Any]]:
    if not isinstance(raw_options, list) or not raw_options:
        raise ValidationError("options must be a non-empty list")

    normalized: list[dict[str, Any]] = []
    for idx, opt in enumerate(raw_options):
        if not isinstance(opt, dict):
            raise ValidationError(f"options[{idx}] must be an object")
        mode = opt.get("mode")
        if mode not in _VALID_MODES:
            raise ValidationError(f"options[{idx}].mode must be 'foot' or 'vehicle'")
        direction = forced_direction if forced_direction is not None else opt.get("direction", "outbound")
        if direction not in _VALID_DIRECTIONS:
            raise ValidationError(f"options[{idx}].direction must be 'outbound' or 'return'")
        base_id_raw = opt.get("baseId")
        base_id = (
            _require_non_empty_str(base_id_raw, f"options[{idx}].baseId", max_chars=128)
            if base_id_raw is not None
            else default_base_id
        )
        route_geom = _validate_linestring(opt.get("routeGeom"), f"options[{idx}].routeGeom")
        legs_raw = opt.get("legs")
        if not isinstance(legs_raw, list) or not legs_raw:
            raise ValidationError(f"options[{idx}].legs must be a non-empty list")
        legs: list[dict[str, Any]] = []
        for l_idx, leg in enumerate(legs_raw):
            if not isinstance(leg, dict):
                raise ValidationError(f"options[{idx}].legs[{l_idx}] must be an object")
            legs.append(
                {
                    "sequenceNo": leg.get("sequenceNo"),
                    "kind": leg.get("kind"),
                    "roadId": leg.get("roadId"),
                    "fromIndex": leg.get("fromIndex"),
                    "toIndex": leg.get("toIndex"),
                }
            )
        is_primary = opt.get("isPrimary", idx == 0)
        if not isinstance(is_primary, bool):
            raise ValidationError(f"options[{idx}].isPrimary must be a boolean")
        normalized.append(
            {
                "baseId": base_id,
                "mode": mode,
                "isPrimary": is_primary,
                "direction": direction,
                "routeGeom": route_geom,
                "legs": legs,
            }
        )

    if not any(opt["isPrimary"] for opt in normalized):
        normalized[0]["isPrimary"] = True
    return normalized


def _options_have_terrain(options: Sequence[dict[str, Any]]) -> bool:
    return any(
        isinstance(leg, dict) and leg.get("kind") == "terrain"
        for opt in options
        for leg in (opt.get("legs") or [])
    )


def _check_team_occupied(tx: DatabaseTransaction, team_id: str) -> Any | None:
    """Hooked by tests to verify SQLite uq_team_occupied enforces uniqueness on race."""
    placeholders = ", ".join("?" for _ in _OCCUPYING_STATUSES)
    return tx.fetchone(
        f"""
        SELECT id, status, phase
        FROM dispatch_orders
        WHERE team_id = ? AND status IN ({placeholders})
        ORDER BY id ASC
        LIMIT 1
        """,
        (team_id, *_OCCUPYING_STATUSES),
    )


def _is_team_occupied_integrity_error(exc: sqlite3.IntegrityError) -> bool:
    msg = str(exc).lower()
    return "uq_team_occupied" in msg or "dispatch_orders.team_id" in msg


def _resolve_asset_path(
    object_uri: str,
    media: MediaStorage | None,
    *,
    incident_id: str | None = None,
    asset_prefix: str | None = None,
) -> Path | None:
    if not object_uri or "://" in object_uri:
        return None
    resolved_key = object_uri
    if incident_id and asset_prefix:
        api_prefix = f"/api/v1/incidents/{incident_id}/assets/"
        if object_uri.startswith(api_prefix):
            rel = object_uri[len(api_prefix) :]
            if not rel or rel.startswith("/") or "\\" in rel or ".." in rel.split("/"):
                return None
            resolved_key = f"{asset_prefix}/{rel}"
    if media is not None:
        try:
            return media.read_path("geo", resolved_key)
        except Exception:
            return None
    if ".." in Path(resolved_key).parts:
        return None
    candidate = Path(resolved_key)
    if candidate.is_file() and (
        candidate.name.endswith(".terrain.json") or candidate.name.endswith(".grid.bin")
    ):
        return candidate
    return None


def _load_incident_dem_grid(
    storage: StorageBackend,
    incident_id: str,
    media: MediaStorage | None,
    *,
    revision_id: str,
) -> ElevationGrid | None:
    """Resolve and verify a revision-bound, dataset-paired DEM ElevationGrid strictly outside write transactions."""
    if not isinstance(revision_id, str) or not revision_id.strip():
        return None
    asset_prefix: str | None = None
    with storage.read() as tx:
        rev_row = tx.fetchone(
            """
            SELECT manifest_object_key
            FROM incident_revisions
            WHERE id = ? AND incident_id = ?
            """,
            (revision_id, incident_id),
        )
        if rev_row is None:
            return None
        if isinstance(rev_row["manifest_object_key"], str) and "/" in rev_row["manifest_object_key"]:
            asset_prefix = rev_row["manifest_object_key"].split("/", 1)[0]
        rows = tx.fetchall(
            """
            SELECT ea.id, ea.asset_kind, ea.object_uri, ea.sha256, ra.content_hash
            FROM revision_assets ra
            JOIN eo_assets ea ON ea.id = ra.asset_id
            WHERE ra.revision_id = ? AND ea.incident_id = ? AND ea.asset_kind IN ('dem', 'grid')
            ORDER BY ea.acquired_at DESC, ea.id ASC
            """,
            (revision_id, incident_id),
        )
    if not rows:
        return None

    dem_rows = [r for r in rows if r["asset_kind"] == "dem"]
    grid_by_uri: dict[str, Any] = {}
    for r in rows:
        if r["asset_kind"] == "grid":
            grid_by_uri[str(r["object_uri"])] = r
    if not dem_rows or not grid_by_uri:
        return None

    # Require exact dataset pairing (<stem>.terrain.json <-> <stem>.grid.bin) and checksum agreement;
    # NEVER fall back to an arbitrary unpaired grid asset.
    matched_pair: tuple[Any, Any] | None = None
    for dem_row in dem_rows:
        meta_uri = str(dem_row["object_uri"])
        if not meta_uri.endswith(".terrain.json"):
            continue
        paired_grid_uri = meta_uri[: -len(".terrain.json")] + ".grid.bin"
        grid_row = grid_by_uri.get(paired_grid_uri)
        if grid_row is not None:
            matched_pair = (dem_row, grid_row)
            break
    if matched_pair is None:
        return None

    dem_row, grid_row = matched_pair
    meta_sha = str(dem_row["sha256"] or "").strip().lower()
    meta_rev_sha = str(dem_row["content_hash"] or "").strip().lower()
    grid_sha = str(grid_row["sha256"] or "").strip().lower()
    grid_rev_sha = str(grid_row["content_hash"] or "").strip().lower()
    if not meta_sha or meta_sha != meta_rev_sha or not grid_sha or grid_sha != grid_rev_sha:
        return None

    meta_path = _resolve_asset_path(
        str(dem_row["object_uri"]), media, incident_id=incident_id, asset_prefix=asset_prefix
    )
    grid_path = _resolve_asset_path(
        str(grid_row["object_uri"]), media, incident_id=incident_id, asset_prefix=asset_prefix
    )
    if meta_path is None or grid_path is None:
        return None
    try:
        return load_elevation_grid_cached(
            meta_path,
            grid_path,
            expected_meta_sha256=meta_sha,
            expected_grid_sha256=grid_sha,
        )
    except ValidationError:
        return None


def _parse_point_wgs84(
    raw_json: Any,
    label: str,
    *,
    current_version: int | None = None,
    current_hazard_revision: int | None = None,
) -> list[float]:
    geom = _safe_json_loads(raw_json, None) if isinstance(raw_json, str) else raw_json
    if not isinstance(geom, dict) or geom.get("type") != "Point":
        raise ConflictError(
            code="unsafe_route",
            detail=f"{label} geometry must be a valid GeoJSON Point",
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )
    coords = geom.get("coordinates")
    if (
        not isinstance(coords, list)
        or len(coords) < 2
        or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in coords[:2])
    ):
        raise ConflictError(
            code="unsafe_route",
            detail=f"{label} coordinates are invalid",
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )
    return [float(coords[0]), float(coords[1])]


def _resolve_target_point(
    tx: DatabaseTransaction,
    incident_id: str,
    target_ref: str | None,
    *,
    current_version: int | None = None,
    current_hazard_revision: int | None = None,
) -> list[float]:
    """Fail-closed resolution of target_ref to a verified WGS84 [lon, lat] point inside incident_id (R2-01)."""
    if not isinstance(target_ref, str) or not target_ref.strip():
        raise ConflictError(
            code="unsafe_route",
            detail="Dispatch targetRef is missing or empty and cannot be verified",
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )
    ref = target_ref.strip()
    err_ctx = {
        "current_version": current_version,
        "current_hazard_revision": current_hazard_revision,
    }
    if ref.startswith("community:"):
        key = ref[len("community:") :]
        row = tx.fetchone(
            "SELECT geom_geojson FROM communities WHERE incident_id = ? AND (id = ? OR code = ?) LIMIT 1",
            (incident_id, key, key),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target community {key!r}", **err_ctx)
        raise ConflictError(
            code="unsafe_route",
            detail=f"Target community {ref!r} not found in incident {incident_id!r}",
            **err_ctx,
        )
    if ref.startswith("household:"):
        key = ref[len("household:") :]
        row = tx.fetchone(
            "SELECT geom_geojson FROM presence_clusters WHERE incident_id = ? AND (id = ? OR id = ?) LIMIT 1",
            (incident_id, key, f"{incident_id}-{key}"),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target household {key!r}", **err_ctx)
        raise ConflictError(
            code="unsafe_route",
            detail=f"Target household {ref!r} not found in incident {incident_id!r}",
            **err_ctx,
        )
    if ref.startswith(("submission:", "report:")):
        key = ref.split(":", 1)[1]
        row = tx.fetchone(
            "SELECT geom_geojson FROM field_submissions WHERE incident_id = ? AND id = ? LIMIT 1",
            (incident_id, key),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target submission {key!r}", **err_ctx)
        raise ConflictError(
            code="unsafe_route",
            detail=f"Target submission {ref!r} not found in incident {incident_id!r}",
            **err_ctx,
        )
    if ref.startswith(("site:", "poi:")):
        key = ref.split(":", 1)[1]
        row = tx.fetchone(
            "SELECT geom_geojson FROM response_sites WHERE incident_id = ? AND id = ? LIMIT 1",
            (incident_id, key),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target site {key!r}", **err_ctx)
        raise ConflictError(
            code="unsafe_route",
            detail=f"Target site {ref!r} not found in incident {incident_id!r}",
            **err_ctx,
        )
    if ref.startswith("device:"):
        key = ref[len("device:") :]
        row = tx.fetchone(
            """
            SELECT geom_geojson FROM device_positions
            WHERE incident_id = ? AND device_id = ?
            ORDER BY recorded_at DESC
            LIMIT 1
            """,
            (incident_id, key),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target device {key!r}", **err_ctx)
        row = tx.fetchone(
            """
            SELECT geom_geojson FROM field_submissions
            WHERE incident_id = ? AND device_id = ?
            ORDER BY submitted_at DESC, rowid DESC
            LIMIT 1
            """,
            (incident_id, key),
        )
        if row is not None:
            return _parse_point_wgs84(row["geom_geojson"], f"Target device submission {key!r}", **err_ctx)
        raise ConflictError(
            code="unsafe_route",
            detail=f"Target device {ref!r} not found in incident {incident_id!r}",
            **err_ctx,
        )
    # Direct ID/code match in communities, field_submissions, presence_clusters, device_positions, or response_sites
    row = tx.fetchone(
        "SELECT geom_geojson FROM communities WHERE incident_id = ? AND (id = ? OR code = ?) LIMIT 1",
        (incident_id, ref, ref),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target community {ref!r}", **err_ctx)
    row = tx.fetchone(
        "SELECT geom_geojson FROM field_submissions WHERE incident_id = ? AND id = ? LIMIT 1",
        (incident_id, ref),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target submission {ref!r}", **err_ctx)
    row = tx.fetchone(
        "SELECT geom_geojson FROM presence_clusters WHERE incident_id = ? AND (id = ? OR id = ?) LIMIT 1",
        (incident_id, ref, f"{incident_id}-{ref}"),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target household {ref!r}", **err_ctx)
    row = tx.fetchone(
        """
        SELECT geom_geojson FROM device_positions
        WHERE incident_id = ? AND device_id = ?
        ORDER BY recorded_at DESC
        LIMIT 1
        """,
        (incident_id, ref),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target device {ref!r}", **err_ctx)
    row = tx.fetchone(
        """
        SELECT geom_geojson FROM field_submissions
        WHERE incident_id = ? AND device_id = ?
        ORDER BY submitted_at DESC, rowid DESC
        LIMIT 1
        """,
        (incident_id, ref),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target device submission {ref!r}", **err_ctx)
    row = tx.fetchone(
        "SELECT geom_geojson FROM response_sites WHERE incident_id = ? AND id = ? LIMIT 1",
        (incident_id, ref),
    )
    if row is not None:
        return _parse_point_wgs84(row["geom_geojson"], f"Target site {ref!r}", **err_ctx)
    raise ConflictError(
        code="unsafe_route",
        detail=f"Target {ref!r} could not be resolved to a verified coordinate in incident {incident_id!r}",
        **err_ctx,
    )


def _load_safety_context(
    tx: DatabaseTransaction,
    incident_id: str,
    network_version: str,
) -> tuple[str, dict[str, Any], dict[str, dict[str, str]], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    inc_row = tx.fetchone(
        "SELECT default_crs, safety_policy_json FROM incidents WHERE id = ?",
        (incident_id,),
    )
    if inc_row is None:
        raise NotFoundError(f"Incident {incident_id!r} not found")
    crs = str(inc_row["default_crs"])
    raw_policy = inc_row["safety_policy_json"]
    try:
        parsed_policy = json.loads(raw_policy) if raw_policy else {}
    except (TypeError, json.JSONDecodeError) as exc:
        raise ConflictError(
            code="unsafe_route",
            detail="Incident safety policy JSON is invalid",
        ) from exc
    if not isinstance(parsed_policy, dict):
        raise ConflictError(code="unsafe_route", detail="Incident safety policy must be an object")

    seg_rows = tx.fetchall(
        """
        SELECT id, geom_geojson
        FROM road_segments
        WHERE incident_id = ? AND network_version = ?
        """,
        (incident_id, network_version),
    )
    road_geometries: dict[str, dict[str, Any]] = {}
    for row in seg_rows:
        geom = _safe_json_loads(row["geom_geojson"], None)
        if isinstance(geom, dict):
            road_geometries[str(row["id"])] = geom

    # Resolve latest road assessment per road using parsed UTC datetime + rowid tie-breaker
    # so mixed timezone offsets (+07:00 vs Z) can never invert assessment precedence (BE-05-01).
    assess_rows = tx.fetchall(
        """
        SELECT ra.road_id, ra.status, ra.vehicle_passable, ra.observed_at, ra.rowid AS _ord
        FROM road_assessments ra
        JOIN road_segments r ON r.id = ra.road_id
        WHERE r.incident_id = ? AND r.network_version = ?
        """,
        (incident_id, network_version),
    )
    latest_assess_key: dict[str, tuple[float, int]] = {}
    road_statuses: dict[str, dict[str, str]] = {}
    for row in assess_rows:
        rid = str(row["road_id"])
        raw_obs = row["observed_at"]
        try:
            obs_ts = parse_utc(str(raw_obs)).timestamp()
        except Exception:
            obs_ts = float("-inf")
        sort_key = (obs_ts, int(row["_ord"]))
        prev_key = latest_assess_key.get(rid)
        if prev_key is None or sort_key > prev_key:
            latest_assess_key[rid] = sort_key
            road_statuses[rid] = {
                "status": str(row["status"]),
                "vehiclePassable": str(row["vehicle_passable"]),
            }

    ls_rows = tx.fetchall(
        """
        SELECT geom_geojson
        FROM landslide_areas
        WHERE incident_id = ? AND review_status IN ('reviewed', 'field-checked')
        ORDER BY id ASC
        """,
        (incident_id,),
    )
    landslide_polygons: list[dict[str, Any]] = []
    for row in ls_rows:
        geom = _safe_json_loads(row["geom_geojson"], None)
        if not isinstance(geom, dict):
            raise ConflictError(
                code="unsafe_route",
                detail="Confirmed landslide polygon geometry is unreadable",
            )
        landslide_polygons.append({"geom": geom})

    return crs, parsed_policy, road_statuses, road_geometries, landslide_polygons


def _verify_site(tx: DatabaseTransaction, incident_id: str, site_id: str) -> list[float]:
    row = tx.fetchone(
        "SELECT id, assessment, geom_geojson FROM response_sites WHERE id = ? AND incident_id = ?",
        (site_id, incident_id),
    )
    if row is None:
        raise ValidationError(f"Response site {site_id!r} not found in incident {incident_id!r}")
    if row["assessment"] == "unavailable":
        raise ConflictError(
            code="base_unavailable",
            detail=f"Response site {site_id!r} is marked unavailable",
        )
    return _parse_point_wgs84(row["geom_geojson"], f"Response site {site_id!r}")


def _validate_options_against_db(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    network_version: str,
    options: Sequence[dict[str, Any]],
    grid: ElevationGrid | None,
    current_hazard_revision: int,
    current_version: int | None = None,
    revision_id: str | None = None,
    target_ref: str | None = None,
    check_start_anchor: bool = True,
    active_route_coords_wgs84: Sequence[Sequence[float]] | None = None,
) -> list[dict[int, dict[str, float]]]:
    if revision_id is None or not str(revision_id).strip():
        raise ConflictError(
            code="unsafe_route",
            detail="Revision ID is required to verify dispatch road network",
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )
    rev_row = tx.fetchone(
        "SELECT id FROM incident_revisions WHERE id = ? AND incident_id = ?",
        (revision_id, incident_id),
    )
    if rev_row is None:
        raise ConflictError(
            code="unsafe_route",
            detail=f"Revision {revision_id!r} not found in incident {incident_id!r}",
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )
    rev_nets = tx.fetchall(
        "SELECT network_version FROM revision_networks WHERE revision_id = ?",
        (revision_id,),
    )
    if not rev_nets or network_version not in {str(r["network_version"]) for r in rev_nets}:
        raise ConflictError(
            code="unsafe_route",
            detail=(
                f"Network version {network_version!r} is not registered for revision {revision_id!r}"
                if rev_nets
                else f"Revision {revision_id!r} has no registered road network for verification"
            ),
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )

    crs, policy, road_statuses, road_geometries, landslides = _load_safety_context(
        tx, incident_id, network_version
    )
    target_pt = _resolve_target_point(
        tx,
        incident_id,
        target_ref,
        current_version=current_version,
        current_hazard_revision=current_hazard_revision,
    )
    validated_leg_metrics: list[dict[int, dict[str, float]]] = []
    for opt in options:
        base_pt = _verify_site(tx, incident_id, opt["baseId"])
        result = validate_dispatch_option(
            mode=opt["mode"],
            coords_wgs84=opt["routeGeom"]["coordinates"],
            legs=opt["legs"],
            crs=crs,
            policy=policy,
            road_statuses=road_statuses,
            road_geometries=road_geometries,
            require_road_geometry=True,
            base_point_wgs84=base_pt,
            target_point_wgs84=target_pt,
            active_route_coords_wgs84=active_route_coords_wgs84,
            direction=str(opt.get("direction", "outbound")),
            check_start_anchor=check_start_anchor,
            landslide_polygons=landslides,
            grid=grid,
        )
        if not result.ok:
            raise ConflictError(
                code="unsafe_route",
                detail=result.reason,
                current_version=current_version,
                current_hazard_revision=current_hazard_revision,
            )
        validated_leg_metrics.append(result.legMetrics)
    return validated_leg_metrics


def _insert_options(
    tx: DatabaseTransaction,
    *,
    order_id: str,
    options: Sequence[dict[str, Any]],
    metrics_list: Sequence[dict[int, dict[str, float]]],
    checked_hazard_revision: int,
) -> tuple[list[str], str]:
    option_ids: list[str] = []
    primary_id: str | None = None
    for opt, leg_metrics_by_seq in zip(options, metrics_list, strict=True):
        opt_id = f"opt-{uuid4().hex}"
        tx.execute(
            """
            INSERT INTO dispatch_options (
                id, order_id, base_id, mode, is_primary, direction,
                route_geom_geojson, checked_hazard_revision
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                opt_id,
                order_id,
                opt["baseId"],
                opt["mode"],
                1 if opt["isPrimary"] else 0,
                opt["direction"],
                json.dumps(opt["routeGeom"], separators=(",", ":")),
                checked_hazard_revision,
            ),
        )
        sorted_legs = sorted(opt["legs"], key=lambda item: int(item["sequenceNo"]))
        for leg in sorted_legs:
            seq_no = int(leg["sequenceNo"])
            terrain_metrics_json = (
                json.dumps(leg_metrics_by_seq[seq_no], ensure_ascii=False, separators=(",", ":"))
                if leg["kind"] == "terrain"
                else "{}"
            )
            tx.execute(
                """
                INSERT INTO dispatch_route_legs (
                    option_id, sequence_no, kind, road_id, from_index, to_index, terrain_metrics
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    opt_id,
                    seq_no,
                    leg["kind"],
                    leg["roadId"],
                    int(leg["fromIndex"]),
                    int(leg["toIndex"]),
                    terrain_metrics_json,
                ),
            )
        option_ids.append(opt_id)
        if primary_id is None and opt["isPrimary"]:
            primary_id = opt_id
    return option_ids, (primary_id if primary_id is not None else option_ids[0])


def _fetch_options_with_legs(tx: DatabaseTransaction, order_ids: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
    if not order_ids:
        return {}
    placeholders = ", ".join("?" for _ in order_ids)
    opt_rows = tx.fetchall(
        f"""
        SELECT id, order_id, base_id, mode, is_primary, direction,
               route_geom_geojson, checked_hazard_revision
        FROM dispatch_options
        WHERE order_id IN ({placeholders})
        ORDER BY order_id ASC, rowid ASC
        """,
        tuple(order_ids),
    )
    opt_ids = [r["id"] for r in opt_rows]
    legs_by_opt: dict[str, list[dict[str, Any]]] = {}
    if opt_ids:
        leg_ph = ", ".join("?" for _ in opt_ids)
        leg_rows = tx.fetchall(
            f"""
            SELECT option_id, sequence_no, kind, road_id, from_index, to_index, terrain_metrics
            FROM dispatch_route_legs
            WHERE option_id IN ({leg_ph})
            ORDER BY option_id ASC, sequence_no ASC
            """,
            tuple(opt_ids),
        )
        for lr in leg_rows:
            legs_by_opt.setdefault(lr["option_id"], []).append(
                {
                    "sequenceNo": int(lr["sequence_no"]),
                    "kind": lr["kind"],
                    "roadId": lr["road_id"],
                    "fromIndex": int(lr["from_index"]),
                    "toIndex": int(lr["to_index"]),
                    "terrainMetrics": _safe_json_loads(lr["terrain_metrics"], {}),
                }
            )

    options_by_order: dict[str, list[dict[str, Any]]] = {}
    for row in opt_rows:
        options_by_order.setdefault(row["order_id"], []).append(
            {
                "id": row["id"],
                "baseId": row["base_id"],
                "mode": row["mode"],
                "isPrimary": bool(row["is_primary"]),
                "direction": row["direction"],
                "routeGeom": _safe_json_loads(row["route_geom_geojson"], {}),
                "checkedHazardRevision": int(row["checked_hazard_revision"]),
                "legs": legs_by_opt.get(row["id"], []),
            }
        )
    return options_by_order


def _serialize_order(row: Any, options: list[dict[str, Any]], team_code: str | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "teamId": row["team_id"],
        "revisionId": row["revision_id"],
        "networkVersion": row["network_version"],
        "version": int(row["version"]),
        "baseId": row["base_id"],
        "targetRef": row["target_ref"],
        "mode": row["mode"],
        "phase": row["phase"],
        "phaseAt": row["phase_at"],
        "status": row["status"],
        "hazardRevision": int(row["hazard_revision"]),
        "routeLabel": _safe_json_loads(row["route_label_i18n"], []),
        "chosenOptionId": row["chosen_option_id"],
        "gapM": float(row["gap_m"]),
        "dispatchedAt": row["dispatched_at"],
        "recalledAt": row["recalled_at"],
        "options": options,
    }
    if team_code is not None:
        data["teamCode"] = team_code
    return data


def _load_order_dict(tx: DatabaseTransaction, order_id: str) -> dict[str, Any]:
    row = tx.fetchone(
        """
        SELECT o.id, o.incident_id, o.team_id, t.code AS team_code,
               o.revision_id, o.network_version, o.version,
               o.base_id, o.target_ref, o.mode, o.phase, o.phase_at, o.status, o.hazard_revision,
               o.route_label_i18n, o.chosen_option_id, o.gap_m, o.dispatched_at, o.recalled_at
        FROM dispatch_orders o
        LEFT JOIN rescue_teams t ON t.id = o.team_id
        WHERE o.id = ?
        """,
        (order_id,),
    )
    if row is None:
        raise NotFoundError(f"Dispatch order {order_id!r} not found")
    opts = _fetch_options_with_legs(tx, [order_id]).get(order_id, [])
    return _serialize_order(row, opts, team_code=row["team_code"])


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


def _release_team_assignment(tx: DatabaseTransaction, order_id: str, released_at: str) -> None:
    tx.execute(
        """
        UPDATE team_assignments
        SET released_at = ?
        WHERE order_id = ? AND released_at IS NULL
        """,
        (released_at, order_id),
    )


def _dispatch_event_payload(order: dict[str, Any]) -> dict[str, Any]:
    return {
        "orderId": order["id"],
        "incidentId": order["incidentId"],
        "teamId": order["teamId"],
        "orderVersion": order["version"],
        "phase": order["phase"],
        "status": order["status"],
        "hazardRevision": order["hazardRevision"],
        "chosenOptionId": order["chosenOptionId"],
    }


def _stored_option_to_candidate(opt: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": opt["id"],
        "baseId": opt["baseId"],
        "mode": opt["mode"],
        "isPrimary": opt["isPrimary"],
        "direction": opt["direction"],
        "routeGeom": opt["routeGeom"],
        "legs": [
            {
                "sequenceNo": leg["sequenceNo"],
                "kind": leg["kind"],
                "roadId": leg["roadId"],
                "fromIndex": leg["fromIndex"],
                "toIndex": leg["toIndex"],
            }
            for leg in opt["legs"]
        ],
    }


class DispatchService:
    """Transactional dispatch lifecycle, ops work-events, and resident guidance service."""

    def __init__(
        self,
        storage: StorageBackend,
        outbox_broker: OutboxBroker | None = None,
        media: MediaStorage | None = None,
    ) -> None:
        self._storage = storage
        self._outbox_broker = outbox_broker
        self._media = media

    def _notify(self, events: Sequence[OutboxEvent]) -> None:
        if self._outbox_broker is not None and events:
            self._outbox_broker.notify_after_commit(events)

    def _existing_order_has_terrain(
        self,
        order_id: str,
        *,
        option_id: str | None = None,
    ) -> bool:
        with self._storage.read() as tx:
            if option_id is not None:
                row = tx.fetchone(
                    """
                    SELECT 1
                    FROM dispatch_route_legs l
                    JOIN dispatch_options o ON o.id = l.option_id
                    WHERE o.order_id = ? AND o.id = ? AND l.kind = 'terrain'
                    LIMIT 1
                    """,
                    (order_id, option_id),
                )
            else:
                row = tx.fetchone(
                    """
                    SELECT 1
                    FROM dispatch_route_legs l
                    JOIN dispatch_options o ON o.id = l.option_id
                    WHERE o.order_id = ? AND l.kind = 'terrain'
                    LIMIT 1
                    """,
                    (order_id,),
                )
        return row is not None

    def list_orders(self, *, incident_id: str, actor: Actor | IncidentActor) -> list[dict[str, Any]]:
        user = _unwrap_actor(actor)
        with self._storage.read() as tx:
            inc_actor = resolve_incident_actor(tx, user, incident_id)
            can_read_all = inc_actor.has_permission("dispatch:read")
            can_read_assigned = inc_actor.has_permission("dispatch:read_assigned")
            if not (can_read_all or can_read_assigned):
                raise ForbiddenError("Missing required permission: dispatch:read")

            if can_read_all:
                rows = tx.fetchall(
                    """
                    SELECT o.id, o.incident_id, o.team_id, t.code AS team_code,
                           o.revision_id, o.network_version, o.version,
                           o.base_id, o.target_ref, o.mode, o.phase, o.phase_at, o.status, o.hazard_revision,
                           o.route_label_i18n, o.chosen_option_id, o.gap_m, o.dispatched_at, o.recalled_at
                    FROM dispatch_orders o
                    LEFT JOIN rescue_teams t ON t.id = o.team_id
                    WHERE o.incident_id = ?
                    ORDER BY o.dispatched_at DESC, o.id ASC
                    """,
                    (incident_id,),
                )
            else:
                if not inc_actor.team_ids:
                    return []
                team_ids = sorted(inc_actor.team_ids)
                ph = ", ".join("?" for _ in team_ids)
                rows = tx.fetchall(
                    f"""
                    SELECT o.id, o.incident_id, o.team_id, t.code AS team_code,
                           o.revision_id, o.network_version, o.version,
                           o.base_id, o.target_ref, o.mode, o.phase, o.phase_at, o.status, o.hazard_revision,
                           o.route_label_i18n, o.chosen_option_id, o.gap_m, o.dispatched_at, o.recalled_at
                    FROM dispatch_orders o
                    LEFT JOIN rescue_teams t ON t.id = o.team_id
                    WHERE o.incident_id = ? AND o.team_id IN ({ph})
                    ORDER BY o.dispatched_at DESC, o.id ASC
                    """,
                    (incident_id, *team_ids),
                )
            options_by_order = _fetch_options_with_legs(tx, [r["id"] for r in rows])
        return [_serialize_order(row, options_by_order.get(row["id"], []), team_code=row["team_code"]) for row in rows]

    def issue_order(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
        payload: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        user = _unwrap_actor(actor)
        # Pre-check authorization before parsing options or loading DEM files from disk.
        with self._storage.read() as tx:
            check_incident_permission(tx, user, incident_id, "dispatch:issue")

        if not isinstance(payload, dict):
            raise ValidationError("payload must be a JSON object")

        idempotency_key = _require_non_empty_str(payload.get("idempotencyKey"), "idempotencyKey", max_chars=256)
        expected_hr = _require_strict_pos_int(payload.get("expectedHazardRevision"), "expectedHazardRevision")
        team_id = _require_non_empty_str(payload.get("teamId"), "teamId", max_chars=128)
        base_id = _require_non_empty_str(payload.get("baseId"), "baseId", max_chars=128)
        target_ref = _require_non_empty_str(payload.get("targetRef"), "targetRef", max_chars=256)
        revision_id = _require_non_empty_str(payload.get("revisionId"), "revisionId", max_chars=128)
        network_version = _require_non_empty_str(payload.get("networkVersion"), "networkVersion", max_chars=128)
        route_label = _normalize_route_label(payload.get("routeLabel"))
        options = _normalize_options(payload.get("options"), default_base_id=base_id)
        outbound_options = [opt for opt in options if opt["direction"] == "outbound"]
        if not outbound_options:
            raise ValidationError("At least one outbound option is required to issue a dispatch order")
        if not any(opt["isPrimary"] for opt in outbound_options):
            for opt in options:
                opt["isPrimary"] = False
            outbound_options[0]["isPrimary"] = True

        raw_mode = payload.get("mode")
        if raw_mode is None:
            primary_opt = next((opt for opt in outbound_options if opt["isPrimary"]), outbound_options[0])
            mode = primary_opt["mode"]
        elif raw_mode in _VALID_MODES:
            mode = raw_mode
        else:
            raise ValidationError(f"mode must be 'foot' or 'vehicle', got {raw_mode!r}")

        raw_gap = payload.get("gapM", 0.0)
        if isinstance(raw_gap, bool) or not isinstance(raw_gap, (int, float)) or not math.isfinite(raw_gap) or raw_gap < 0:
            raise ValidationError("gapM must be a non-negative finite number")
        gap_m = float(raw_gap)

        payload_hash = _canonical_hash(
            {
                "expectedHazardRevision": expected_hr,
                "teamId": team_id,
                "baseId": base_id,
                "targetRef": target_ref,
                "revisionId": revision_id,
                "networkVersion": network_version,
                "mode": mode,
                "routeLabel": route_label,
                "gapM": gap_m,
                "options": options,
            }
        )

        # Load DEM strictly outside the BEGIN IMMEDIATE write transaction.
        grid: ElevationGrid | None = None
        if _options_have_terrain(options):
            grid = _load_incident_dem_grid(
                self._storage, incident_id, self._media, revision_id=revision_id
            )

        emitted: list[OutboxEvent] = []
        with self._storage.write() as tx:
            check_incident_permission(tx, user, incident_id, "dispatch:issue")

            # Check idempotency BEFORE hazard revision / team occupancy so retries succeed after timeout.
            existing_idem = tx.fetchone(
                """
                SELECT payload_hash, response
                FROM idempotency_records
                WHERE incident_id = ? AND actor_id = ? AND operation = ? AND request_key = ?
                """,
                (incident_id, user.user_id, _OP_DISPATCH_ISSUE, idempotency_key),
            )
            if existing_idem is not None:
                if existing_idem["payload_hash"] != payload_hash:
                    raise IdempotencyMismatchError(
                        f"Idempotency key {idempotency_key!r} already used with a different payload"
                    )
                return json.loads(existing_idem["response"]), False

            # Lock order: incident -> team -> order
            inc_row = tx.fetchone(
                "SELECT id, hazard_revision FROM incidents WHERE id = ?",
                (incident_id,),
            )
            if inc_row is None:
                raise NotFoundError(f"Incident {incident_id!r} not found")
            current_hr = int(inc_row["hazard_revision"])
            if expected_hr != current_hr:
                raise ConflictError(
                    code="stale_hazard_revision",
                    detail=f"Expected hazard revision {expected_hr}, current is {current_hr}",
                    current_hazard_revision=current_hr,
                )

            team_row = tx.fetchone(
                "SELECT id FROM rescue_teams WHERE id = ? OR code = ?",
                (team_id, team_id),
            )
            if team_row is None:
                raise ValidationError(f"Rescue team {team_id!r} not found")
            team_id = str(team_row["id"])

            rev_row = tx.fetchone(
                "SELECT id FROM incident_revisions WHERE id = ? AND incident_id = ?",
                (revision_id, incident_id),
            )
            if rev_row is None:
                raise ValidationError(f"Revision {revision_id!r} not found in incident {incident_id!r}")

            _verify_site(tx, incident_id, base_id)
            metrics_list = _validate_options_against_db(
                tx,
                incident_id=incident_id,
                network_version=network_version,
                options=options,
                grid=grid,
                current_hazard_revision=current_hr,
                revision_id=revision_id,
                target_ref=target_ref,
                check_start_anchor=True,
            )

            occupied = _check_team_occupied(tx, team_id)
            if occupied is not None:
                raise ConflictError(
                    code="team_busy",
                    detail=f"Team {team_id!r} already has occupying order {occupied['id']!r} ({occupied['status']})",
                    current_hazard_revision=current_hr,
                )

            order_id = f"ord-{uuid4().hex}"
            now_iso = format_utc(utc_now())
            try:
                tx.execute(
                    """
                    INSERT INTO dispatch_orders (
                        id, incident_id, team_id, revision_id, network_version, version,
                        base_id, target_ref, mode, phase, phase_at, status, hazard_revision,
                        route_label_i18n, chosen_option_id, gap_m, dispatched_at, recalled_at
                    )
                    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'pending', ?, 'active', ?, ?, NULL, ?, ?, NULL)
                    """,
                    (
                        order_id,
                        incident_id,
                        team_id,
                        revision_id,
                        network_version,
                        base_id,
                        target_ref,
                        mode,
                        now_iso,
                        current_hr,
                        json.dumps(route_label, ensure_ascii=False, separators=(",", ":")),
                        gap_m,
                        now_iso,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                if _is_team_occupied_integrity_error(exc):
                    raise ConflictError(
                        code="team_busy",
                        detail=f"Team {team_id!r} already has an active dispatch order",
                        current_hazard_revision=current_hr,
                    ) from exc
                raise

            _insert_options(
                tx,
                order_id=order_id,
                options=options,
                metrics_list=metrics_list,
                checked_hazard_revision=current_hr,
            )
            tx.execute(
                """
                INSERT INTO team_assignments (
                    id, team_id, incident_id, order_id, assigned_at, released_at
                )
                VALUES (?, ?, ?, ?, ?, NULL)
                """,
                (f"ta-{uuid4().hex}", team_id, incident_id, order_id, now_iso),
            )
            tx.execute(
                """
                INSERT INTO dispatch_events (
                    id, order_id, actor_id, event_type, order_version,
                    from_phase, to_phase, choice_id, reason, created_at
                )
                VALUES (?, ?, ?, 'issued', 1, NULL, 'pending', NULL, NULL, ?)
                """,
                (f"dev-{uuid4().hex}", order_id, user.user_id, now_iso),
            )
            order = _load_order_dict(tx, order_id)
            emitted.append(
                append_event(
                    tx,
                    incident_id,
                    "dispatch.issued",
                    _dispatch_event_payload(order),
                    published_at=now_iso,
                )
            )
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="dispatch.issued",
                resource_ref=f"dispatch_order:{order_id}",
                created_at=now_iso,
            )
            tx.execute(
                """
                INSERT INTO idempotency_records (
                    incident_id, actor_id, operation, request_key, payload_hash, response
                )
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    incident_id,
                    user.user_id,
                    _OP_DISPATCH_ISSUE,
                    idempotency_key,
                    payload_hash,
                    json.dumps(order, ensure_ascii=False, separators=(",", ":")),
                ),
            )

        self._notify(emitted)
        return order, True

    def update_phase(
        self,
        *,
        order_id: str,
        actor: Actor | IncidentActor,
        phase: str,
        if_version: int,
        expected_hazard_revision: int,
        choice_id: str | None = None,
        return_options: list[dict[str, Any]] | None = None,
        ready_confirmed: bool = False,
        confirm_resumed: bool = False,
        reason: str | None = None,
    ) -> dict[str, Any]:
        user = _unwrap_actor(actor)
        # Pre-check authorization before parsing options or loading DEM files from disk.
        with self._storage.read() as tx:
            pre_row = tx.fetchone(
                "SELECT incident_id, team_id, base_id, revision_id, chosen_option_id FROM dispatch_orders WHERE id = ?",
                (order_id,),
            )
            if pre_row is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")
            pre_incident_id = str(pre_row["incident_id"])
            pre_team_id = str(pre_row["team_id"])
            pre_actor = resolve_incident_actor(tx, user, pre_incident_id)
            can_pre_assigned = (
                pre_actor.has_permission("dispatch:update_assigned")
                and pre_team_id in pre_actor.team_ids
            )
            if not (can_pre_assigned or pre_actor.has_permission("dispatch:update")):
                raise ForbiddenError("Not authorized to update this dispatch order")

        if phase not in _VALID_PHASES:
            raise ValidationError(f"Invalid dispatch phase: {phase!r}")
        expected_ver = _require_strict_pos_int(if_version, "ifVersion")
        expected_hr = _require_strict_pos_int(expected_hazard_revision, "expectedHazardRevision")
        if not isinstance(ready_confirmed, bool):
            raise ValidationError("readyConfirmed must be a boolean")
        if not isinstance(confirm_resumed, bool):
            raise ValidationError("confirmResumed must be a boolean")
        clean_choice_id = _optional_str(choice_id, "choiceId", max_chars=128)
        clean_reason = _optional_str(reason, "reason")

        pre_base_id = str(pre_row["base_id"])
        normalized_return_opts: list[dict[str, Any]] | None = None
        if return_options is not None:
            normalized_return_opts = _normalize_options(
                return_options,
                default_base_id=pre_base_id,
                forced_direction="return",
            )

        pre_revision_id = str(pre_row["revision_id"])
        grid: ElevationGrid | None = None
        if phase == "returning" and normalized_return_opts is not None:
            if _options_have_terrain(normalized_return_opts):
                grid = _load_incident_dem_grid(
                    self._storage, pre_incident_id, self._media, revision_id=pre_revision_id
                )
        elif phase in ("accepted", "en_route", "returning"):
            opt_hint = clean_choice_id if phase == "accepted" else pre_row["chosen_option_id"]
            if self._existing_order_has_terrain(order_id, option_id=opt_hint):
                grid = _load_incident_dem_grid(
                    self._storage, pre_incident_id, self._media, revision_id=pre_revision_id
                )
            elif phase == "returning" and self._existing_order_has_terrain(order_id):
                grid = _load_incident_dem_grid(
                    self._storage, pre_incident_id, self._media, revision_id=pre_revision_id
                )

        emitted: list[OutboxEvent] = []
        with self._storage.write() as tx:
            order_ref = tx.fetchone(
                "SELECT incident_id, team_id FROM dispatch_orders WHERE id = ?",
                (order_id,),
            )
            if order_ref is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")
            incident_id = str(order_ref["incident_id"])
            team_id = str(order_ref["team_id"])

            inc_actor = resolve_incident_actor(tx, user, incident_id)
            can_update_assigned = inc_actor.has_permission("dispatch:update_assigned") and team_id in inc_actor.team_ids
            can_update_any = inc_actor.has_permission("dispatch:update")
            if not (can_update_assigned or can_update_any):
                raise ForbiddenError("Not authorized to update this dispatch order")

            # Lock order: incident -> team -> order
            inc_row = tx.fetchone(
                "SELECT hazard_revision FROM incidents WHERE id = ?",
                (incident_id,),
            )
            if inc_row is None:
                raise NotFoundError(f"Incident {incident_id!r} not found")
            current_hr = int(inc_row["hazard_revision"])
            tx.fetchone("SELECT id FROM rescue_teams WHERE id = ?", (team_id,))

            row = tx.fetchone(
                """
                SELECT id, incident_id, team_id, revision_id, network_version, version,
                       base_id, target_ref, mode, phase, phase_at, status, hazard_revision,
                       route_label_i18n, chosen_option_id, gap_m, dispatched_at, recalled_at
                FROM dispatch_orders
                WHERE id = ?
                """,
                (order_id,),
            )
            if row is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")

            current_version = int(row["version"])
            if current_version != expected_ver:
                raise ConflictError(
                    code="version_conflict",
                    detail=f"Expected order version {expected_ver}, current is {current_version}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            if current_hr != expected_hr:
                raise ConflictError(
                    code="stale_hazard_revision",
                    detail=f"Expected hazard revision {expected_hr}, current is {current_hr}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            cur_status = str(row["status"])
            cur_phase = str(row["phase"])
            network_version = str(row["network_version"])
            cur_chosen_id = row["chosen_option_id"]
            cur_mode = str(row["mode"])

            if cur_status in _CLOSED_STATUSES:
                raise ConflictError(
                    code="order_closed",
                    detail=f"Order {order_id!r} is already {cur_status}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            if cur_status == "suspended":
                raise ConflictError(
                    code="order_suspended",
                    detail="Order is suspended due to a confirmed hazard change; resume or recall first",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            now_iso = format_utc(utc_now())
            new_status = cur_status
            new_chosen_id = cur_chosen_id
            new_mode = cur_mode
            event_type = "phase_changed"
            outbox_type = "dispatch.updated"
            release_team = False

            existing_opts = _fetch_options_with_legs(tx, [order_id]).get(order_id, [])
            opts_by_id = {opt["id"]: opt for opt in existing_opts}

            # Blueprint §4: after coordinator resumes a suspended order, the team must
            # confirm the resumed option before advancing forward on the outbound path.
            latest_ev = tx.fetchone(
                """
                SELECT event_type
                FROM dispatch_events
                WHERE order_id = ?
                ORDER BY order_version DESC
                LIMIT 1
                """,
                (order_id,),
            )
            needs_resume_confirm = latest_ev is not None and latest_ev["event_type"] == "resumed"
            if needs_resume_confirm and (cur_phase, phase) in (
                ("accepted", "en_route"),
                ("en_route", "contact"),
                ("contact", "handover"),
            ):
                confirmed = confirm_resumed or (
                    clean_choice_id is not None and clean_choice_id == cur_chosen_id
                )
                if not confirmed:
                    raise ConflictError(
                        code="resume_confirmation_required",
                        detail=(
                            "Order was resumed after hazard suspension; confirm the resumed "
                            "option via choiceId or confirmResumed=true before advancing"
                        ),
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )

            if cur_phase == "pending" and phase == "accepted":
                if cur_status != "active":
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot accept order in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                if not clean_choice_id or clean_choice_id not in opts_by_id:
                    raise ConflictError(
                        code="invalid_choice",
                        detail="A valid choiceId belonging to this order is required to accept",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                chosen = opts_by_id[clean_choice_id]
                if chosen["direction"] != "outbound":
                    raise ConflictError(
                        code="invalid_choice",
                        detail="choiceId must refer to an outbound option",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                _validate_options_against_db(
                    tx,
                    incident_id=incident_id,
                    network_version=network_version,
                    options=[_stored_option_to_candidate(chosen)],
                    grid=grid,
                    current_hazard_revision=current_hr,
                    current_version=current_version,
                    revision_id=str(row["revision_id"]),
                    target_ref=str(row["target_ref"]),
                    check_start_anchor=True,
                )
                new_chosen_id = clean_choice_id
                new_mode = str(chosen["mode"])

            elif cur_phase == "pending" and phase == "declined":
                if cur_status != "active":
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot decline order in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                new_status = "declined"
                event_type = "released"
                release_team = True

            elif cur_phase == "accepted" and phase == "en_route":
                if cur_status != "active":
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot depart in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                if not cur_chosen_id or cur_chosen_id not in opts_by_id:
                    raise ConflictError(
                        code="unsafe_route",
                        detail="Order has no accepted route option to re-validate",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                _validate_options_against_db(
                    tx,
                    incident_id=incident_id,
                    network_version=network_version,
                    options=[_stored_option_to_candidate(opts_by_id[cur_chosen_id])],
                    grid=grid,
                    current_hazard_revision=current_hr,
                    current_version=current_version,
                    revision_id=str(row["revision_id"]),
                    target_ref=str(row["target_ref"]),
                    check_start_anchor=True,
                )

            elif cur_phase == "en_route" and phase == "contact":
                if cur_status != "active":
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot transition to contact in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )

            elif cur_phase == "contact" and phase == "handover":
                if cur_status != "active":
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot transition to handover in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )

            elif (
                cur_phase in ("handover", "contact", "en_route", "accepted", "returning")
                and phase == "returning"
            ):
                allowed_statuses = (
                    ("returning", "recalling") if cur_phase == "returning" else ("active", "recalling")
                )
                if cur_status not in allowed_statuses:
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot transition to returning in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                # R2-03: Once the team has reached the target (contact/handover), return start MUST anchor
                # to the verified target. Mid-route returns (en_route/accepted/returning) MUST start within
                # maxEndpointAnchorM of the currently active assigned route corridor.
                at_target = cur_phase in ("contact", "handover")
                active_opt = opts_by_id.get(cur_chosen_id) if cur_chosen_id else None
                active_route_coords = (
                    active_opt["routeGeom"]["coordinates"]
                    if (not at_target and active_opt is not None and isinstance(active_opt.get("routeGeom"), dict))
                    else None
                )
                if not at_target and active_route_coords is None:
                    raise ConflictError(
                        code="unsafe_route",
                        detail="Cannot verify mid-route return start without an active assigned route",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                if normalized_return_opts is not None:
                    metrics_list = _validate_options_against_db(
                        tx,
                        incident_id=incident_id,
                        network_version=network_version,
                        options=normalized_return_opts,
                        grid=grid,
                        current_hazard_revision=current_hr,
                        current_version=current_version,
                        revision_id=str(row["revision_id"]),
                        target_ref=str(row["target_ref"]),
                        check_start_anchor=at_target,
                        active_route_coords_wgs84=active_route_coords,
                    )
                    _, primary_ret_id = _insert_options(
                        tx,
                        order_id=order_id,
                        options=normalized_return_opts,
                        metrics_list=metrics_list,
                        checked_hazard_revision=current_hr,
                    )
                    new_chosen_id = primary_ret_id
                    primary_ret = next(
                        (opt for opt in normalized_return_opts if opt["isPrimary"]),
                        normalized_return_opts[0],
                    )
                    new_mode = primary_ret["mode"]
                else:
                    return_candidates = [o for o in existing_opts if o["direction"] == "return"]
                    selected = (
                        next((o for o in reversed(return_candidates) if o["isPrimary"]), return_candidates[-1])
                        if return_candidates
                        else (opts_by_id.get(cur_chosen_id) if cur_chosen_id else None)
                    )
                    if selected is None:
                        raise ConflictError(
                            code="unsafe_route",
                            detail="No return route option available to validate",
                            current_version=current_version,
                            current_hazard_revision=current_hr,
                        )
                    _validate_options_against_db(
                        tx,
                        incident_id=incident_id,
                        network_version=network_version,
                        options=[_stored_option_to_candidate(selected)],
                        grid=grid,
                        current_hazard_revision=current_hr,
                        current_version=current_version,
                        revision_id=str(row["revision_id"]),
                        target_ref=str(row["target_ref"]),
                        check_start_anchor=selected["direction"] == "outbound" or at_target,
                        active_route_coords_wgs84=None if selected["direction"] == "outbound" else active_route_coords,
                    )
                    new_chosen_id = selected["id"]
                    new_mode = str(selected["mode"])
                new_status = "returning"

            elif cur_phase == "returning" and phase == "arrived":
                if cur_status not in ("returning", "recalling"):
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot mark arrived in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                if ready_confirmed:
                    new_status = "completed"
                    event_type = "released"
                    outbox_type = "dispatch.completed"
                    release_team = True
                else:
                    new_status = "returning"

            elif cur_phase == "arrived" and phase == "arrived" and ready_confirmed:
                if cur_status not in ("returning", "recalling"):
                    raise ConflictError(
                        code="invalid_phase_transition",
                        detail=f"Cannot confirm readiness in status {cur_status!r}",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
                new_status = "completed"
                event_type = "released"
                outbox_type = "dispatch.completed"
                release_team = True

            else:
                raise ConflictError(
                    code="invalid_phase_transition",
                    detail=f"Transition {cur_phase!r} -> {phase!r} is not permitted",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            new_version = current_version + 1
            upd = tx.execute(
                """
                UPDATE dispatch_orders
                SET phase = ?, phase_at = ?, status = ?, version = ?,
                    chosen_option_id = ?, mode = ?, hazard_revision = ?
                WHERE id = ? AND version = ?
                """,
                (
                    phase,
                    now_iso,
                    new_status,
                    new_version,
                    new_chosen_id,
                    new_mode,
                    current_hr,
                    order_id,
                    current_version,
                ),
            )
            if upd.rowcount != 1:
                raise ConflictError(
                    code="version_conflict",
                    detail="Dispatch order modified concurrently",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            if release_team:
                _release_team_assignment(tx, order_id, now_iso)

            tx.execute(
                """
                INSERT INTO dispatch_events (
                    id, order_id, actor_id, event_type, order_version,
                    from_phase, to_phase, choice_id, reason, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    f"dev-{uuid4().hex}",
                    order_id,
                    user.user_id,
                    event_type,
                    new_version,
                    cur_phase,
                    phase,
                    new_chosen_id,
                    clean_reason,
                    now_iso,
                ),
            )
            updated = _load_order_dict(tx, order_id)
            emitted.append(
                append_event(
                    tx,
                    incident_id,
                    outbox_type,
                    _dispatch_event_payload(updated),
                    published_at=now_iso,
                )
            )
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action=f"dispatch.{phase}",
                resource_ref=f"dispatch_order:{order_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return updated

    def recall_order(
        self,
        *,
        order_id: str,
        actor: Actor | IncidentActor,
        if_version: int | None = None,
        at_base_confirmed: bool = False,
        reason: str | None = None,
    ) -> dict[str, Any]:
        expected_ver = _require_strict_pos_int(if_version, "ifVersion") if if_version is not None else None
        if not isinstance(at_base_confirmed, bool):
            raise ValidationError("atBaseConfirmed must be a boolean")
        clean_reason = _optional_str(reason, "reason")

        user = _unwrap_actor(actor)
        emitted: list[OutboxEvent] = []
        with self._storage.write() as tx:
            ref = tx.fetchone(
                "SELECT incident_id, team_id FROM dispatch_orders WHERE id = ?",
                (order_id,),
            )
            if ref is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")
            incident_id = str(ref["incident_id"])
            team_id = str(ref["team_id"])
            check_incident_permission(tx, user, incident_id, "dispatch:recall")

            # Lock order: incident -> team -> order
            inc_row = tx.fetchone(
                "SELECT hazard_revision FROM incidents WHERE id = ?",
                (incident_id,),
            )
            current_hr = int(inc_row["hazard_revision"])
            tx.fetchone("SELECT id FROM rescue_teams WHERE id = ?", (team_id,))

            row = tx.fetchone(
                """
                SELECT version, phase, status, chosen_option_id
                FROM dispatch_orders
                WHERE id = ?
                """,
                (order_id,),
            )
            current_version = int(row["version"])
            if expected_ver is not None and current_version != expected_ver:
                raise ConflictError(
                    code="version_conflict",
                    detail=f"Expected order version {expected_ver}, current is {current_version}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            cur_status = str(row["status"])
            cur_phase = str(row["phase"])
            if cur_status in _CLOSED_STATUSES:
                raise ConflictError(
                    code="order_closed",
                    detail=f"Order {order_id!r} is already {cur_status}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            now_iso = format_utc(utc_now())
            new_version = current_version + 1
            has_departed = (
                tx.fetchone(
                    "SELECT 1 FROM dispatch_events WHERE order_id = ? AND to_phase = 'en_route' LIMIT 1",
                    (order_id,),
                )
                is not None
            )
            cancel_at_base = cur_phase in ("pending", "accepted") and at_base_confirmed and not has_departed
            new_status = "cancelled" if cancel_at_base else "recalling"
            event_type = "released" if cancel_at_base else "recalled"

            upd = tx.execute(
                """
                UPDATE dispatch_orders
                SET status = ?, version = ?, recalled_at = ?
                WHERE id = ? AND version = ?
                """,
                (new_status, new_version, now_iso, order_id, current_version),
            )
            if upd.rowcount != 1:
                raise ConflictError(
                    code="version_conflict",
                    detail="Dispatch order modified concurrently",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            if cancel_at_base:
                _release_team_assignment(tx, order_id, now_iso)

            tx.execute(
                """
                INSERT INTO dispatch_events (
                    id, order_id, actor_id, event_type, order_version,
                    from_phase, to_phase, choice_id, reason, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    f"dev-{uuid4().hex}",
                    order_id,
                    user.user_id,
                    event_type,
                    new_version,
                    cur_phase,
                    cur_phase,
                    row["chosen_option_id"],
                    clean_reason,
                    now_iso,
                ),
            )
            updated = _load_order_dict(tx, order_id)
            ev_payload = _dispatch_event_payload(updated)
            ev_payload["reason"] = clean_reason
            emitted.append(
                append_event(tx, incident_id, "dispatch.recalled", ev_payload, published_at=now_iso)
            )
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="dispatch.recalled",
                resource_ref=f"dispatch_order:{order_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return updated

    def resume_order(
        self,
        *,
        order_id: str,
        actor: Actor | IncidentActor,
        if_version: int,
        expected_hazard_revision: int,
        options: list[dict[str, Any]],
        reason: str | None = None,
    ) -> dict[str, Any]:
        user = _unwrap_actor(actor)
        # Pre-check authorization before parsing options or loading DEM files from disk.
        with self._storage.read() as tx:
            pre_row = tx.fetchone(
                "SELECT incident_id, base_id, revision_id, phase FROM dispatch_orders WHERE id = ?",
                (order_id,),
            )
            if pre_row is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")
            pre_incident_id = str(pre_row["incident_id"])
            check_incident_permission(tx, user, pre_incident_id, "dispatch:issue")

        expected_ver = _require_strict_pos_int(if_version, "ifVersion")
        expected_hr = _require_strict_pos_int(expected_hazard_revision, "expectedHazardRevision")
        clean_reason = _optional_str(reason, "reason")
        forced_dir = "return" if str(pre_row["phase"]) in ("returning", "arrived") else None
        norm_options = _normalize_options(
            options,
            default_base_id=str(pre_row["base_id"]),
            forced_direction=forced_dir,
        )

        grid: ElevationGrid | None = None
        if _options_have_terrain(norm_options):
            grid = _load_incident_dem_grid(
                self._storage, pre_incident_id, self._media, revision_id=str(pre_row["revision_id"])
            )

        emitted: list[OutboxEvent] = []
        with self._storage.write() as tx:
            ref = tx.fetchone(
                "SELECT incident_id, team_id FROM dispatch_orders WHERE id = ?",
                (order_id,),
            )
            if ref is None:
                raise NotFoundError(f"Dispatch order {order_id!r} not found")
            incident_id = str(ref["incident_id"])
            team_id = str(ref["team_id"])
            check_incident_permission(tx, user, incident_id, "dispatch:issue")

            # Lock order: incident -> team -> order
            inc_row = tx.fetchone(
                "SELECT hazard_revision FROM incidents WHERE id = ?",
                (incident_id,),
            )
            current_hr = int(inc_row["hazard_revision"])
            tx.fetchone("SELECT id FROM rescue_teams WHERE id = ?", (team_id,))

            row = tx.fetchone(
                """
                SELECT version, phase, status, revision_id, network_version, target_ref, chosen_option_id
                FROM dispatch_orders
                WHERE id = ?
                """,
                (order_id,),
            )
            current_version = int(row["version"])
            if current_version != expected_ver:
                raise ConflictError(
                    code="version_conflict",
                    detail=f"Expected order version {expected_ver}, current is {current_version}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            if current_hr != expected_hr:
                raise ConflictError(
                    code="stale_hazard_revision",
                    detail=f"Expected hazard revision {expected_hr}, current is {current_hr}",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            if row["status"] != "suspended":
                raise ConflictError(
                    code="order_not_suspended",
                    detail=f"Order {order_id!r} is in status {row['status']!r}, expected 'suspended'",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )

            cur_phase_for_resume = str(row["phase"])
            expected_resume_dir = "return" if cur_phase_for_resume in ("returning", "arrived") else "outbound"
            if any(opt["direction"] != expected_resume_dir for opt in norm_options):
                raise ConflictError(
                    code="unsafe_route",
                    detail=(
                        f"Resumed options in phase {cur_phase_for_resume!r} must all have "
                        f"direction {expected_resume_dir!r}"
                    ),
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            resume_active_coords: Sequence[Sequence[float]] | None = None
            if cur_phase_for_resume in ("returning", "arrived"):
                existing_resume_opts = _fetch_options_with_legs(tx, [order_id]).get(order_id, [])
                chosen_resume_opt = next(
                    (o for o in existing_resume_opts if o["id"] == row["chosen_option_id"]),
                    None,
                )
                if chosen_resume_opt is not None and isinstance(chosen_resume_opt.get("routeGeom"), dict):
                    resume_active_coords = chosen_resume_opt["routeGeom"]["coordinates"]
                if resume_active_coords is None:
                    raise ConflictError(
                        code="unsafe_route",
                        detail="Cannot verify resumed return route start without an active assigned route",
                        current_version=current_version,
                        current_hazard_revision=current_hr,
                    )
            metrics_list = _validate_options_against_db(
                tx,
                incident_id=incident_id,
                network_version=str(row["network_version"]),
                options=norm_options,
                grid=grid,
                current_hazard_revision=current_hr,
                current_version=current_version,
                revision_id=str(row["revision_id"]),
                target_ref=str(row["target_ref"]),
                check_start_anchor=cur_phase_for_resume in ("pending", "accepted"),
                active_route_coords_wgs84=resume_active_coords,
            )
            _, primary_opt_id = _insert_options(
                tx,
                order_id=order_id,
                options=norm_options,
                metrics_list=metrics_list,
                checked_hazard_revision=current_hr,
            )
            primary_opt = next((opt for opt in norm_options if opt["isPrimary"]), norm_options[0])
            now_iso = format_utc(utc_now())
            new_version = current_version + 1
            cur_phase = str(row["phase"])
            # Preserve return occupancy when resuming an order suspended during return/arrival.
            restored_status = "returning" if cur_phase in ("returning", "arrived") else "active"

            upd = tx.execute(
                """
                UPDATE dispatch_orders
                SET status = ?, hazard_revision = ?, version = ?,
                    chosen_option_id = ?, mode = ?
                WHERE id = ? AND version = ?
                """,
                (
                    restored_status,
                    current_hr,
                    new_version,
                    primary_opt_id,
                    primary_opt["mode"],
                    order_id,
                    current_version,
                ),
            )
            if upd.rowcount != 1:
                raise ConflictError(
                    code="version_conflict",
                    detail="Dispatch order modified concurrently",
                    current_version=current_version,
                    current_hazard_revision=current_hr,
                )
            tx.execute(
                """
                INSERT INTO dispatch_events (
                    id, order_id, actor_id, event_type, order_version,
                    from_phase, to_phase, choice_id, reason, created_at
                )
                VALUES (?, ?, ?, 'resumed', ?, ?, ?, ?, ?, ?)
                """,
                (
                    f"dev-{uuid4().hex}",
                    order_id,
                    user.user_id,
                    new_version,
                    cur_phase,
                    cur_phase,
                    primary_opt_id,
                    clean_reason,
                    now_iso,
                ),
            )
            updated = _load_order_dict(tx, order_id)
            ev_payload = _dispatch_event_payload(updated)
            ev_payload["reason"] = clean_reason
            emitted.append(
                append_event(tx, incident_id, "dispatch.updated", ev_payload, published_at=now_iso)
            )
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="dispatch.resumed",
                resource_ref=f"dispatch_order:{order_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return updated

    @staticmethod
    def _serialize_work_row(r: Any) -> dict[str, Any]:
        parsed_title = _safe_json_loads(r["title_i18n"], None) if r["title_i18n"] else None
        if not (
            isinstance(parsed_title, list)
            and len(parsed_title) == 2
            and all(isinstance(part, str) for part in parsed_title)
        ):
            parsed_title = None
        seq = int(r["_ord"]) if "_ord" in r.keys() and r["_ord"] is not None else None
        return {
            "id": r["id"],
            "incidentId": r["incident_id"],
            "taskKey": r["task_key"],
            "status": r["status"],
            "note": r["note"],
            "ownerId": r["owner_id"],
            "createdAt": r["created_at"],
            "seq": seq,
            "signature": r["signature"],
            "objectId": r["object_id"],
            "title": parsed_title,
            "ownerName": r["owner_name"],
        }

    def list_work_events_page(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
        limit: int = 500,
        offset: int = 0,
        before_cursor: int | None = None,
    ) -> dict[str, Any]:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
            raise ValidationError("limit must be an integer between 1 and 500")
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise ValidationError("offset must be a non-negative integer")
        if before_cursor is not None and (
            isinstance(before_cursor, bool) or not isinstance(before_cursor, int) or before_cursor < 1
        ):
            raise ValidationError("beforeCursor must be a positive integer")
        user = _unwrap_actor(actor)
        with self._storage.read() as tx:
            inc_actor = resolve_incident_actor(tx, user, incident_id)
            if not (
                inc_actor.has_permission("work_event:read")
                or inc_actor.has_permission("work_event:write")
                or inc_actor.has_permission("dispatch:read")
            ):
                raise ForbiddenError("Missing required permission: work_event:read")
            total_row = tx.fetchone(
                "SELECT COUNT(*) AS cnt FROM response_work_events WHERE incident_id = ?",
                (incident_id,),
            )
            total = int(total_row["cnt"]) if total_row is not None else 0
            # Fetch limit + 1 rows newest-first using composite (created_at, rowid) keyset
            # matching ORDER BY created_at DESC, rowid DESC so out-of-order timestamps never overlap across pages.
            if before_cursor is not None:
                cursor_row = tx.fetchone(
                    "SELECT created_at, rowid AS _ord FROM response_work_events WHERE incident_id = ? AND rowid = ?",
                    (incident_id, before_cursor),
                )
                if cursor_row is not None:
                    c_at = cursor_row["created_at"]
                    c_ord = int(cursor_row["_ord"])
                    desc_rows = tx.fetchall(
                        """
                        SELECT id, incident_id, task_key, status, note, owner_id, created_at,
                               signature, object_id, title_i18n, owner_name, rowid AS _ord
                        FROM response_work_events
                        WHERE incident_id = ?
                          AND (created_at < ? OR (created_at = ? AND rowid < ?))
                        ORDER BY created_at DESC, rowid DESC
                        LIMIT ? OFFSET ?
                        """,
                        (incident_id, c_at, c_at, c_ord, limit + 1, offset),
                    )
                else:
                    desc_rows = tx.fetchall(
                        """
                        SELECT id, incident_id, task_key, status, note, owner_id, created_at,
                               signature, object_id, title_i18n, owner_name, rowid AS _ord
                        FROM response_work_events
                        WHERE incident_id = ? AND rowid < ?
                        ORDER BY created_at DESC, rowid DESC
                        LIMIT ? OFFSET ?
                        """,
                        (incident_id, before_cursor, limit + 1, offset),
                    )
            else:
                desc_rows = tx.fetchall(
                    """
                    SELECT id, incident_id, task_key, status, note, owner_id, created_at,
                           signature, object_id, title_i18n, owner_name, rowid AS _ord
                    FROM response_work_events
                    WHERE incident_id = ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ? OFFSET ?
                    """,
                    (incident_id, limit + 1, offset),
                )
        has_more = len(desc_rows) > limit
        page_desc = desc_rows[:limit]
        next_cursor = int(page_desc[-1]["_ord"]) if (has_more and page_desc) else None
        rows = list(reversed(page_desc))
        items = [self._serialize_work_row(r) for r in rows]
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "nextCursor": next_cursor,
        }

    def list_latest_work_events(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
    ) -> dict[str, Any]:
        user = _unwrap_actor(actor)
        with self._storage.read() as tx:
            inc_actor = resolve_incident_actor(tx, user, incident_id)
            if not (
                inc_actor.has_permission("work_event:read")
                or inc_actor.has_permission("work_event:write")
                or inc_actor.has_permission("dispatch:read")
            ):
                raise ForbiddenError("Missing required permission: work_event:read")
            rows = tx.fetchall(
                """
                SELECT id, incident_id, task_key, status, note, owner_id, created_at,
                       signature, object_id, title_i18n, owner_name, _ord
                FROM (
                    SELECT id, incident_id, task_key, status, note, owner_id, created_at,
                           signature, object_id, title_i18n, owner_name, rowid AS _ord,
                           ROW_NUMBER() OVER (
                               PARTITION BY task_key
                               ORDER BY created_at DESC, rowid DESC
                           ) AS _rn
                    FROM response_work_events
                    WHERE incident_id = ?
                )
                WHERE _rn = 1
                ORDER BY created_at ASC, _ord ASC
                """,
                (incident_id,),
            )
        items = [self._serialize_work_row(r) for r in rows]
        return {"items": items, "totalTasks": len(items)}

    def list_work_events(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
        limit: int = 500,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        return self.list_work_events_page(
            incident_id=incident_id,
            actor=actor,
            limit=limit,
            offset=offset,
        )["items"]

    def create_work_event(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
        task_key: str,
        status: str,
        note: str | None = None,
        signature: str | None = None,
        object_id: str | None = None,
        title: list[str] | None = None,
        owner_name: str | None = None,
    ) -> dict[str, Any]:
        clean_task_key = _require_non_empty_str(task_key, "taskKey", max_chars=256)
        if status not in _VALID_WORK_STATUSES:
            raise ValidationError(f"Invalid work event status: {status!r}")
        clean_note = _optional_str(note, "note", max_chars=_MAX_WORK_NOTE_CHARS)
        if status in _WORK_STATUSES_REQUIRING_NOTE and (clean_note is None or not clean_note.strip()):
            raise ValidationError(f"note is required when work event status is {status!r}")
        clean_signature = _optional_str(signature, "signature", max_chars=_MAX_WORK_SIGNATURE_CHARS)
        clean_object_id = _optional_str(object_id, "objectId", max_chars=256)
        clean_owner_name = _optional_str(owner_name, "ownerName", max_chars=_MAX_WORK_OWNER_NAME_CHARS)
        clean_title: list[str] | None = None
        if title is not None:
            if not isinstance(title, list) or len(title) != 2:
                raise ValidationError("title must be a 2-element [vi, en] array")
            clean_title = [
                _require_non_empty_str(title[0], "title[0]", max_chars=256),
                _require_non_empty_str(title[1], "title[1]", max_chars=256),
            ]
        title_json = json.dumps(clean_title, ensure_ascii=False) if clean_title is not None else None
        user = _unwrap_actor(actor)
        now_iso = format_utc(utc_now())
        event_id = f"we-{uuid4().hex}"
        emitted: list[OutboxEvent] = []

        with self._storage.write() as tx:
            check_incident_permission(tx, user, incident_id, "work_event:write")
            cursor = tx.execute(
                """
                INSERT INTO response_work_events (
                    id, incident_id, task_key, status, note, owner_id, created_at,
                    signature, object_id, title_i18n, owner_name
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event_id,
                    incident_id,
                    clean_task_key,
                    status,
                    clean_note,
                    user.user_id,
                    now_iso,
                    clean_signature,
                    clean_object_id,
                    title_json,
                    clean_owner_name,
                ),
            )
            seq = int(cursor.lastrowid) if getattr(cursor, "lastrowid", None) is not None else None
            if seq is None:
                ord_row = tx.fetchone("SELECT rowid AS _ord FROM response_work_events WHERE id = ?", (event_id,))
                seq = int(ord_row["_ord"]) if ord_row is not None else None
            item = {
                "id": event_id,
                "incidentId": incident_id,
                "taskKey": clean_task_key,
                "status": status,
                "note": clean_note,
                "ownerId": user.user_id,
                "createdAt": now_iso,
                "seq": seq,
                "signature": clean_signature,
                "objectId": clean_object_id,
                "title": clean_title,
                "ownerName": clean_owner_name,
            }
            emitted.append(append_event(tx, incident_id, "work.created", item, published_at=now_iso))
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="work_event.created",
                resource_ref=f"work_event:{event_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return item

    def list_guidance(self, *, incident_id: str, actor: Actor | IncidentActor) -> list[dict[str, Any]]:
        user = _unwrap_actor(actor)
        with self._storage.read() as tx:
            inc_actor = resolve_incident_actor(tx, user, incident_id)
            can_read_all = inc_actor.has_permission("guidance:manage") or inc_actor.has_permission("guidance:read")
            can_read_own = inc_actor.has_permission("guidance:read_own")
            if not (can_read_all or can_read_own):
                raise ForbiddenError("Missing required permission: guidance:read")
            if can_read_all:
                rows = tx.fetchall(
                    """
                    SELECT id, incident_id, device_id, route_geom_geojson, started_at, paused_at, created_at
                    FROM resident_guidance
                    WHERE incident_id = ?
                    ORDER BY created_at DESC, id ASC
                    """,
                    (incident_id,),
                )
            else:
                rows = tx.fetchall(
                    """
                    SELECT id, incident_id, device_id, route_geom_geojson, started_at, paused_at, created_at
                    FROM resident_guidance
                    WHERE incident_id = ? AND device_id = ?
                    ORDER BY created_at DESC, id ASC
                    """,
                    (incident_id, user.user_id),
                )
        return [
            {
                "id": r["id"],
                "incidentId": r["incident_id"],
                "deviceId": r["device_id"],
                "routeGeom": _safe_json_loads(r["route_geom_geojson"], {}),
                "startedAt": r["started_at"],
                "pausedAt": r["paused_at"],
                "createdAt": r["created_at"],
            }
            for r in rows
        ]

    def create_guidance(
        self,
        *,
        incident_id: str,
        actor: Actor | IncidentActor,
        device_id: str,
        route_geom: dict[str, Any],
        started_at: str | None = None,
        paused_at: str | None = None,
    ) -> dict[str, Any]:
        clean_device_id = _require_non_empty_str(device_id, "deviceId", max_chars=256)
        norm_geom = _validate_linestring(route_geom, "routeGeom")
        clean_started = _optional_str(started_at, "startedAt", max_chars=64)
        clean_paused = _optional_str(paused_at, "pausedAt", max_chars=64)
        user = _unwrap_actor(actor)
        now_iso = format_utc(utc_now())
        guidance_id = f"gd-{uuid4().hex}"
        emitted: list[OutboxEvent] = []

        with self._storage.write() as tx:
            check_incident_permission(tx, user, incident_id, "guidance:manage")
            tx.execute(
                """
                INSERT INTO resident_guidance (
                    id, incident_id, device_id, route_geom_geojson, started_at, paused_at, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    guidance_id,
                    incident_id,
                    clean_device_id,
                    json.dumps(norm_geom, separators=(",", ":")),
                    clean_started,
                    clean_paused,
                    now_iso,
                ),
            )
            item = {
                "id": guidance_id,
                "incidentId": incident_id,
                "deviceId": clean_device_id,
                "routeGeom": norm_geom,
                "startedAt": clean_started,
                "pausedAt": clean_paused,
                "createdAt": now_iso,
            }
            emitted.append(append_event(tx, incident_id, "guidance.updated", item, published_at=now_iso))
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="guidance.created",
                resource_ref=f"guidance:{guidance_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return item

    def update_guidance(
        self,
        *,
        incident_id: str,
        guidance_id: str,
        actor: Actor | IncidentActor,
        updates: dict[str, Any],
        provided_fields: set[str],
    ) -> dict[str, Any]:
        clean_id = _require_non_empty_str(guidance_id, "id", max_chars=128)
        user = _unwrap_actor(actor)
        now_iso = format_utc(utc_now())
        emitted: list[OutboxEvent] = []

        with self._storage.write() as tx:
            check_incident_permission(tx, user, incident_id, "guidance:manage")
            row = tx.fetchone(
                """
                SELECT id, incident_id, device_id, route_geom_geojson, started_at, paused_at, created_at
                FROM resident_guidance
                WHERE id = ? AND incident_id = ?
                """,
                (clean_id, incident_id),
            )
            if row is None:
                raise NotFoundError(f"Guidance {clean_id!r} not found in incident {incident_id!r}")

            norm_geom = (
                _validate_linestring(updates.get("routeGeom"), "routeGeom")
                if "routeGeom" in provided_fields and updates.get("routeGeom") is not None
                else _safe_json_loads(row["route_geom_geojson"], {})
            )
            started_at = (
                _optional_str(updates.get("startedAt"), "startedAt", max_chars=64)
                if "startedAt" in provided_fields
                else row["started_at"]
            )
            paused_at = (
                _optional_str(updates.get("pausedAt"), "pausedAt", max_chars=64)
                if "pausedAt" in provided_fields
                else row["paused_at"]
            )
            tx.execute(
                """
                UPDATE resident_guidance
                SET route_geom_geojson = ?, started_at = ?, paused_at = ?
                WHERE id = ? AND incident_id = ?
                """,
                (
                    json.dumps(norm_geom, separators=(",", ":")),
                    started_at,
                    paused_at,
                    clean_id,
                    incident_id,
                ),
            )
            item = {
                "id": clean_id,
                "incidentId": incident_id,
                "deviceId": row["device_id"],
                "routeGeom": norm_geom,
                "startedAt": started_at,
                "pausedAt": paused_at,
                "createdAt": row["created_at"],
            }
            emitted.append(append_event(tx, incident_id, "guidance.updated", item, published_at=now_iso))
            _append_audit_log(
                tx,
                incident_id=incident_id,
                actor_id=user.user_id,
                action="guidance.updated",
                resource_ref=f"guidance:{clean_id}",
                created_at=now_iso,
            )

        self._notify(emitted)
        return item
