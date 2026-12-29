from __future__ import annotations

import json
import math
import re
from collections.abc import Callable, Sequence
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import Actor, IncidentActor, check_incident_permission
from services.api.auth.tokens import format_utc, utc_now
from services.api.geo.safety import validate_geojson_polygon_topology
from services.api.services.hazards import apply_confirmed_hazard_change
from services.api.services.outbox import OutboxBroker, OutboxEvent, append_event
from services.api.storage.base import (
    ConflictError,
    DatabaseTransaction,
    ForbiddenError,
    NotFoundError,
    StorageBackend,
    ValidationError,
)

VALID_LANDSLIDE_STATES = frozenset({"potential", "occurred"})
VALID_LANDSLIDE_PARTS = frozenset({"source", "runout", "deposit", "undifferentiated"})
VALID_LANDSLIDE_REVIEW_STATUSES = frozenset({"unreviewed", "reviewed", "field-checked"})
CONFIRMED_LANDSLIDE_REVIEW_STATUSES = frozenset({"reviewed", "field-checked"})
HAZARD_RELEVANT_LANDSLIDE_FIELDS = frozenset({"geom", "state", "part", "roadLinks"})
VALID_ROAD_LINK_RELATIONS = frozenset({"threatens", "affected"})
VALID_GIS_LAYER_KINDS = frozenset({"kml", "geojson", "aoi", "drawing"})
VALID_GIS_GEOM_TYPES = frozenset(
    {
        "Point",
        "MultiPoint",
        "LineString",
        "MultiLineString",
        "Polygon",
        "MultiPolygon",
        "GeometryCollection",
    }
)

MAX_NAME_CHARS = 256
MAX_SHORT_TEXT_CHARS = 1000
MAX_BASIS_CHARS = 4000
MAX_SOURCES_COUNT = 50
MAX_JSON_FIELD_BYTES = 32_768
_DATA_BASE64_RE = re.compile(r"data:[^,\s]*;base64,", re.IGNORECASE)

LandslideHazardHook = Callable[..., Any]
on_confirmed_landslide_change: LandslideHazardHook | None = apply_confirmed_hazard_change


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


def _validate_non_empty_text(value: Any, field: str, *, max_chars: int = MAX_NAME_CHARS) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    cleaned = value.strip()
    if len(cleaned) > max_chars:
        raise ValidationError(f"{field} must not exceed {max_chars} characters")
    _check_no_base64_data_uri(cleaned, field)
    return cleaned


def _validate_optional_text(value: Any, field: str, *, max_chars: int) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValidationError(f"{field} must be a string")
    if len(value) > max_chars:
        raise ValidationError(f"{field} must not exceed {max_chars} characters")
    _check_no_base64_data_uri(value, field)
    return value


def _validate_sources(sources: Any) -> list[str]:
    if sources is None:
        return []
    if not isinstance(sources, list):
        raise ValidationError("sources must be a list of strings")
    if len(sources) > MAX_SOURCES_COUNT:
        raise ValidationError(f"sources must not exceed {MAX_SOURCES_COUNT} items")
    return [
        _validate_non_empty_text(item, "sources item", max_chars=MAX_NAME_CHARS)
        for item in sources
    ]


def _serialize_bounded_json_dict(value: Any, field: str) -> tuple[dict[str, Any], str]:
    if value is None:
        obj: dict[str, Any] = {}
    elif isinstance(value, dict):
        obj = value
    else:
        raise ValidationError(f"{field} must be a JSON object")
    _check_no_base64_data_uri(obj, field)
    try:
        encoded = json.dumps(
            obj,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"{field} contains non-JSON-serializable values") from exc
    if len(encoded.encode("utf-8")) > MAX_JSON_FIELD_BYTES:
        raise ValidationError(f"{field} must not exceed {MAX_JSON_FIELD_BYTES} bytes")
    return obj, encoded


def _safe_json_loads(raw: str | None, default: Any = None) -> Any:
    if raw is None or raw == "":
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _validate_positive_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValidationError(f"{field} must be a positive integer")
    return value


def _validate_position(pos: Any, positions_acc: list[list[float]]) -> list[float]:
    if not isinstance(pos, list) or len(pos) not in (2, 3):
        raise ValidationError("GeoJSON position must be [lon, lat] or [lon, lat, elev]")
    for item in pos:
        if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
            raise ValidationError("GeoJSON coordinates must be finite numbers")
    lon = float(pos[0])
    lat = float(pos[1])
    if lon < -180.0 or lon > 180.0 or lat < -90.0 or lat > 90.0:
        raise ValidationError("GeoJSON coordinates must be valid WGS84 [lon, lat]")
    norm = [lon, lat] if len(pos) == 2 else [lon, lat, float(pos[2])]
    positions_acc.append(norm)
    return norm


def _validate_ring(ring: Any, positions_acc: list[list[float]]) -> list[list[float]]:
    if not isinstance(ring, list) or len(ring) < 4:
        raise ValidationError("GeoJSON LinearRing must contain at least 4 positions")
    norm_ring = [_validate_position(pos, positions_acc) for pos in ring]
    if norm_ring[0] != norm_ring[-1]:
        raise ValidationError("GeoJSON LinearRing must be closed (first position == last position)")
    return norm_ring


def _validate_polygon_coords(coords: Any, positions_acc: list[list[float]]) -> list[list[list[float]]]:
    if not isinstance(coords, list) or not coords:
        raise ValidationError("GeoJSON Polygon coordinates must be a non-empty list of linear rings")
    return [_validate_ring(ring, positions_acc) for ring in coords]


def _bbox_from_positions(positions: Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    lons = [p[0] for p in positions]
    lats = [p[1] for p in positions]
    return (min(lons), min(lats), max(lons), max(lats))


def _union_bbox(
    a: tuple[float, float, float, float] | None,
    b: tuple[float, float, float, float] | None,
) -> tuple[float, float, float, float] | None:
    if a is None:
        return b
    if b is None:
        return a
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def _row_bbox(row: Any) -> tuple[float, float, float, float] | None:
    if (
        row["min_lon"] is None
        or row["min_lat"] is None
        or row["max_lon"] is None
        or row["max_lat"] is None
    ):
        return None
    return (
        float(row["min_lon"]),
        float(row["min_lat"]),
        float(row["max_lon"]),
        float(row["max_lat"]),
    )


def _fallback_utm_crs(bbox: tuple[float, float, float, float]) -> str:
    center_lon = 0.5 * (bbox[0] + bbox[2])
    center_lat = 0.5 * (bbox[1] + bbox[3])
    zone = max(1, min(60, int(math.floor((center_lon + 180.0) / 6.0)) + 1))
    epsg = (32600 if center_lat >= 0.0 else 32700) + zone
    return f"EPSG:{epsg}"


def _incident_crs(tx: DatabaseTransaction, incident_id: str) -> str:
    row = tx.fetchone("SELECT default_crs FROM incidents WHERE id = ?", (incident_id,))
    if row is None or not isinstance(row["default_crs"], str):
        raise ValidationError(f"Incident {incident_id!r} has no valid default_crs")
    return row["default_crs"]


def validate_landslide_geom(
    geom: Any,
    *,
    crs: str | None = None,
) -> tuple[dict[str, Any], tuple[float, float, float, float]]:
    """Validate WGS84 Polygon/MultiPolygon topology in projected CRS and normalize to MultiPolygon."""
    if not isinstance(geom, dict):
        raise ValidationError("geom must be a GeoJSON object")
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    positions: list[list[float]] = []

    if gtype == "Polygon":
        norm_polys = [_validate_polygon_coords(coords, positions)]
    elif gtype == "MultiPolygon":
        if not isinstance(coords, list) or not coords:
            raise ValidationError("MultiPolygon coordinates must be a non-empty list of polygons")
        norm_polys = [_validate_polygon_coords(poly, positions) for poly in coords]
    else:
        raise ValidationError("Landslide geom must be a GeoJSON Polygon or MultiPolygon")

    bbox = _bbox_from_positions(positions)
    normalized = {"type": "MultiPolygon", "coordinates": norm_polys}
    validate_geojson_polygon_topology(normalized, crs if crs is not None else _fallback_utm_crs(bbox))
    return normalized, bbox


def validate_saved_route_geom(geom: Any) -> tuple[dict[str, Any], tuple[float, float, float, float]]:
    """Validate WGS84 LineString with at least 2 positions."""
    if not isinstance(geom, dict) or geom.get("type") != "LineString":
        raise ValidationError("Saved route geom must be a GeoJSON LineString")
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or len(coords) < 2:
        raise ValidationError("Saved route LineString must contain at least 2 positions")
    positions: list[list[float]] = []
    norm_coords = [_validate_position(pos, positions) for pos in coords]
    return {"type": "LineString", "coordinates": norm_coords}, _bbox_from_positions(positions)


def validate_gis_layer_geom(
    geom: Any,
    *,
    _depth: int = 0,
) -> tuple[dict[str, Any], tuple[float, float, float, float]]:
    """Validate any standard WGS84 GeoJSON geometry and compute its bounding box."""
    if not isinstance(geom, dict):
        raise ValidationError("geom must be a GeoJSON object")
    gtype = geom.get("type")
    if gtype not in VALID_GIS_GEOM_TYPES:
        raise ValidationError(f"Unsupported GeoJSON geometry type: {gtype!r}")

    positions: list[list[float]] = []

    if gtype == "GeometryCollection":
        if _depth > 0:
            raise ValidationError("Nested GeometryCollection is not allowed")
        geometries = geom.get("geometries")
        if not isinstance(geometries, list) or not geometries:
            raise ValidationError("GeometryCollection must contain a non-empty geometries list")
        norm_geoms: list[dict[str, Any]] = []
        combined_bbox: tuple[float, float, float, float] | None = None
        for member in geometries:
            norm_member, member_bbox = validate_gis_layer_geom(member, _depth=_depth + 1)
            norm_geoms.append(norm_member)
            combined_bbox = _union_bbox(combined_bbox, member_bbox)
        assert combined_bbox is not None
        return {"type": "GeometryCollection", "geometries": norm_geoms}, combined_bbox

    coords = geom.get("coordinates")
    if gtype == "Point":
        norm_coords: Any = _validate_position(coords, positions)
    elif gtype == "MultiPoint":
        if not isinstance(coords, list) or not coords:
            raise ValidationError("MultiPoint coordinates must be a non-empty list")
        norm_coords = [_validate_position(pos, positions) for pos in coords]
    elif gtype == "LineString":
        if not isinstance(coords, list) or len(coords) < 2:
            raise ValidationError("LineString must contain at least 2 positions")
        norm_coords = [_validate_position(pos, positions) for pos in coords]
    elif gtype == "MultiLineString":
        if not isinstance(coords, list) or not coords:
            raise ValidationError("MultiLineString coordinates must be a non-empty list")
        norm_lines: list[list[list[float]]] = []
        for line in coords:
            if not isinstance(line, list) or len(line) < 2:
                raise ValidationError("Each LineString in MultiLineString must have at least 2 positions")
            norm_lines.append([_validate_position(pos, positions) for pos in line])
        norm_coords = norm_lines
    elif gtype == "Polygon":
        norm_coords = _validate_polygon_coords(coords, positions)
    else:  # MultiPolygon
        if not isinstance(coords, list) or not coords:
            raise ValidationError("MultiPolygon coordinates must be a non-empty list")
        norm_coords = [_validate_polygon_coords(poly, positions) for poly in coords]

    return {"type": gtype, "coordinates": norm_coords}, _bbox_from_positions(positions)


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


def _verify_submission_ids(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    submission_ids: Sequence[str] | None,
) -> list[str]:
    if not submission_ids:
        return []
    cleaned = [_validate_non_empty_text(sid, "submissionIds item", max_chars=128) for sid in submission_ids]
    unique_ids = list(dict.fromkeys(cleaned))
    for sub_id in unique_ids:
        row = tx.fetchone(
            "SELECT incident_id FROM field_submissions WHERE id = ?",
            (sub_id,),
        )
        if row is None:
            raise ValidationError(f"Submission {sub_id!r} not found")
        if row["incident_id"] != incident_id:
            raise ForbiddenError("Submission belongs to a different incident")
    return unique_ids


def _verify_and_normalize_road_links(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    landslide_id: str | None,
    road_links: Sequence[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    if not road_links:
        return []
    normalized: list[dict[str, Any]] = []
    seen_link_ids: set[str] = set()
    for item in road_links:
        if not isinstance(item, dict):
            raise ValidationError("Each roadLink must be an object")
        raw_id = item.get("id")
        link_id = (
            _validate_non_empty_text(raw_id, "roadLinks.id", max_chars=128)
            if raw_id is not None
            else f"lrl-{uuid4().hex}"
        )
        if link_id in seen_link_ids:
            raise ValidationError(f"Duplicate roadLinks.id {link_id!r} in request")
        seen_link_ids.add(link_id)
        if raw_id is not None:
            existing_link = tx.fetchone(
                """
                SELECT lrl.landslide_id, la.incident_id
                FROM landslide_road_links lrl
                JOIN landslide_areas la ON la.id = lrl.landslide_id
                WHERE lrl.id = ?
                """,
                (link_id,),
            )
            if existing_link is not None:
                if existing_link["incident_id"] != incident_id:
                    raise ForbiddenError("Road link belongs to a different incident")
                if existing_link["landslide_id"] != landslide_id:
                    raise ConflictError(
                        code="duplicate_road_link",
                        detail=f"Road link {link_id!r} already belongs to another landslide",
                    )
        road_id = _validate_non_empty_text(item.get("roadId"), "roadLinks.roadId", max_chars=128)
        relation = item.get("relation")
        if relation not in VALID_ROAD_LINK_RELATIONS:
            raise ValidationError(f"Invalid road link relation: {relation!r}")

        from_m = item.get("fromM")
        to_m = item.get("toM")
        if (
            isinstance(from_m, bool)
            or not isinstance(from_m, (int, float))
            or not math.isfinite(from_m)
            or from_m < 0
        ):
            raise ValidationError("roadLinks.fromM must be a non-negative finite number")
        if (
            isinstance(to_m, bool)
            or not isinstance(to_m, (int, float))
            or not math.isfinite(to_m)
            or to_m < from_m
        ):
            raise ValidationError("roadLinks.toM must be a finite number >= fromM")

        road_row = tx.fetchone(
            "SELECT incident_id, network_version FROM road_segments WHERE id = ?",
            (road_id,),
        )
        if road_row is None:
            raise ValidationError(f"Road segment {road_id!r} not found")
        if road_row["incident_id"] != incident_id:
            raise ForbiddenError("Road segment belongs to a different incident")

        raw_net_ver = item.get("networkVersion")
        network_version = (
            _validate_non_empty_text(raw_net_ver, "roadLinks.networkVersion", max_chars=MAX_SHORT_TEXT_CHARS)
            if raw_net_ver is not None
            else str(road_row["network_version"])
        )

        normalized.append(
            {
                "id": link_id,
                "roadId": road_id,
                "networkVersion": network_version,
                "relation": relation,
                "fromM": float(from_m),
                "toM": float(to_m),
            }
        )
    return normalized


def _replace_landslide_links(
    tx: DatabaseTransaction,
    *,
    landslide_id: str,
    submission_ids: Sequence[str],
    road_links: Sequence[dict[str, Any]],
    replace_submissions: bool,
    replace_roads: bool,
) -> None:
    if replace_submissions:
        tx.execute("DELETE FROM landslide_evidence_links WHERE landslide_id = ?", (landslide_id,))
        for sub_id in submission_ids:
            tx.execute(
                """
                INSERT INTO landslide_evidence_links (landslide_id, submission_id)
                VALUES (?, ?)
                """,
                (landslide_id, sub_id),
            )
    if replace_roads:
        tx.execute("DELETE FROM landslide_road_links WHERE landslide_id = ?", (landslide_id,))
        for link in road_links:
            tx.execute(
                """
                INSERT INTO landslide_road_links (
                    id, landslide_id, road_id, network_version, relation, from_m, to_m
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    link["id"],
                    landslide_id,
                    link["roadId"],
                    link["networkVersion"],
                    link["relation"],
                    link["fromM"],
                    link["toM"],
                ),
            )


def _fetch_landslide_links(
    tx: DatabaseTransaction,
    landslide_ids: Sequence[str],
) -> tuple[dict[str, list[str]], dict[str, list[dict[str, Any]]]]:
    if not landslide_ids:
        return {}, {}
    placeholders = ", ".join("?" for _ in landslide_ids)
    sub_rows = tx.fetchall(
        f"""
        SELECT landslide_id, submission_id
        FROM landslide_evidence_links
        WHERE landslide_id IN ({placeholders})
        ORDER BY landslide_id, submission_id
        """,
        tuple(landslide_ids),
    )
    subs_by_ls: dict[str, list[str]] = {}
    for row in sub_rows:
        subs_by_ls.setdefault(row["landslide_id"], []).append(row["submission_id"])

    road_rows = tx.fetchall(
        f"""
        SELECT id, landslide_id, road_id, network_version, relation, from_m, to_m
        FROM landslide_road_links
        WHERE landslide_id IN ({placeholders})
        ORDER BY landslide_id, id
        """,
        tuple(landslide_ids),
    )
    roads_by_ls: dict[str, list[dict[str, Any]]] = {}
    for row in road_rows:
        roads_by_ls.setdefault(row["landslide_id"], []).append(
            {
                "id": row["id"],
                "roadId": row["road_id"],
                "networkVersion": row["network_version"],
                "relation": row["relation"],
                "fromM": float(row["from_m"]),
                "toM": float(row["to_m"]),
            }
        )
    return subs_by_ls, roads_by_ls


def _serialize_landslide_row(
    row: Any,
    submission_ids: list[str],
    road_links: list[dict[str, Any]],
) -> dict[str, Any]:
    bbox = _row_bbox(row)
    return {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "version": int(row["version"]),
        "name": row["name"],
        "state": row["state"],
        "part": row["part"],
        "reviewStatus": row["review_status"],
        "reviewerId": row["reviewer_id"],
        "reviewedAt": row["reviewed_at"],
        "sources": _safe_json_loads(row["sources_json"], []),
        "basis": row["basis"],
        "imageReference": row["image_reference"],
        "geom": _safe_json_loads(row["geom_geojson"], {}),
        "bbox": list(bbox) if bbox is not None else None,
        "submissionIds": submission_ids,
        "roadLinks": road_links,
        "updatedAt": row["updated_at"],
    }


def _notify_confirmed_landslide_change(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    affected_road_ids: set[str],
    affected_landslide_bbox: tuple[float, float, float, float] | None,
    reason: str,
    actor_id: str,
    hazard_hook: LandslideHazardHook | None = None,
) -> tuple[OutboxEvent, ...]:
    hook = hazard_hook if hazard_hook is not None else on_confirmed_landslide_change
    if hook is None:
        return ()
    result = hook(
        tx,
        incident_id,
        affected_road_ids=affected_road_ids,
        affected_landslide_bbox=affected_landslide_bbox,
        reason=reason,
        actor_id=actor_id,
    )
    return tuple(getattr(result, "emitted_events", ()))


def list_landslides(storage: StorageBackend, incident_id: str) -> list[dict[str, Any]]:
    with storage.read() as tx:
        rows = tx.fetchall(
            """
            SELECT id, incident_id, version, name, state, part, review_status,
                   reviewer_id, reviewed_at, sources_json, basis, image_reference,
                   geom_geojson, min_lon, min_lat, max_lon, max_lat, updated_at
            FROM landslide_areas
            WHERE incident_id = ?
            ORDER BY updated_at DESC, id ASC
            """,
            (incident_id,),
        )
        subs_by_ls, roads_by_ls = _fetch_landslide_links(tx, [r["id"] for r in rows])
    return [
        _serialize_landslide_row(row, subs_by_ls.get(row["id"], []), roads_by_ls.get(row["id"], []))
        for row in rows
    ]


def create_landslide(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    name: str,
    state: str,
    part: str,
    review_status: str = "unreviewed",
    sources: list[str] | None = None,
    basis: str | None = None,
    image_reference: str | None = None,
    geom: dict[str, Any],
    submission_ids: list[str] | None = None,
    road_links: list[dict[str, Any]] | None = None,
    hazard_hook: LandslideHazardHook | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    clean_name = _validate_non_empty_text(name, "name", max_chars=MAX_NAME_CHARS)
    if state not in VALID_LANDSLIDE_STATES:
        raise ValidationError(f"Invalid landslide state: {state!r}")
    if part not in VALID_LANDSLIDE_PARTS:
        raise ValidationError(f"Invalid landslide part: {part!r}")
    if review_status not in VALID_LANDSLIDE_REVIEW_STATUSES:
        raise ValidationError(f"Invalid reviewStatus: {review_status!r}")
    clean_sources = _validate_sources(sources)
    clean_basis = _validate_optional_text(basis, "basis", max_chars=MAX_BASIS_CHARS)
    clean_image_ref = _validate_optional_text(
        image_reference, "imageReference", max_chars=MAX_SHORT_TEXT_CHARS
    )
    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id
    now_iso = format_utc(utc_now())
    reviewer_id = actor_id if review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES else None
    reviewed_at = now_iso if review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES else None
    landslide_id = f"ls-{uuid4().hex}"

    with storage.write() as tx:
        norm_geom, bbox = validate_landslide_geom(geom, crs=_incident_crs(tx, incident_id))
        valid_sub_ids = _verify_submission_ids(
            tx, incident_id=incident_id, submission_ids=submission_ids
        )
        valid_road_links = _verify_and_normalize_road_links(
            tx, incident_id=incident_id, landslide_id=landslide_id, road_links=road_links
        )

        tx.execute(
            """
            INSERT INTO landslide_areas (
                id, incident_id, version, name, state, part, review_status,
                reviewer_id, reviewed_at, sources_json, basis, image_reference,
                geom_geojson, min_lon, min_lat, max_lon, max_lat, updated_at
            )
            VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                landslide_id,
                incident_id,
                clean_name,
                state,
                part,
                review_status,
                reviewer_id,
                reviewed_at,
                json.dumps(clean_sources, ensure_ascii=False, separators=(",", ":")),
                clean_basis,
                clean_image_ref,
                json.dumps(norm_geom, separators=(",", ":")),
                bbox[0],
                bbox[1],
                bbox[2],
                bbox[3],
                now_iso,
            ),
        )
        _replace_landslide_links(
            tx,
            landslide_id=landslide_id,
            submission_ids=valid_sub_ids,
            road_links=valid_road_links,
            replace_submissions=bool(valid_sub_ids),
            replace_roads=bool(valid_road_links),
        )
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            action="landslide.created",
            resource_ref=f"landslide:{landslide_id}",
            created_at=now_iso,
        )
        emitted_events: list[OutboxEvent] = [
            _append_outbox_event(
                tx,
                incident_id=incident_id,
                event_type="landslide.created",
                payload={
                    "landslideId": landslide_id,
                    "incidentId": incident_id,
                    "version": 1,
                    "reviewStatus": review_status,
                    "updatedAt": now_iso,
                },
                published_at=now_iso,
            )
        ]
        if review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES:
            emitted_events.extend(
                _notify_confirmed_landslide_change(
                    tx,
                    incident_id=incident_id,
                    affected_road_ids={link["roadId"] for link in valid_road_links},
                    affected_landslide_bbox=bbox,
                    reason="landslide_confirmed",
                    actor_id=actor_id,
                    hazard_hook=hazard_hook,
                )
            )

    if outbox_broker is not None:
        outbox_broker.notify_after_commit(emitted_events)

    return {
        "id": landslide_id,
        "incidentId": incident_id,
        "version": 1,
        "name": clean_name,
        "state": state,
        "part": part,
        "reviewStatus": review_status,
        "reviewerId": reviewer_id,
        "reviewedAt": reviewed_at,
        "sources": clean_sources,
        "basis": clean_basis,
        "imageReference": clean_image_ref,
        "geom": norm_geom,
        "bbox": list(bbox),
        "submissionIds": valid_sub_ids,
        "roadLinks": valid_road_links,
        "updatedAt": now_iso,
    }


def update_landslide(
    storage: StorageBackend,
    *,
    actor: Actor,
    landslide_id: str,
    if_version: int,
    updates: dict[str, Any],
    provided_fields: set[str],
    hazard_hook: LandslideHazardHook | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    expected_version = _validate_positive_int(if_version, "ifVersion")

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, version, name, state, part, review_status,
                   reviewer_id, reviewed_at, sources_json, basis, image_reference,
                   geom_geojson, min_lon, min_lat, max_lon, max_lat, updated_at
            FROM landslide_areas
            WHERE id = ?
            """,
            (landslide_id,),
        )
        if row is None:
            raise NotFoundError(f"Landslide {landslide_id!r} not found")

        incident_id = row["incident_id"]
        check_incident_permission(tx, actor, incident_id, "landslide:write")

        current_version = int(row["version"])
        if current_version != expected_version:
            raise ConflictError(
                code="version_conflict",
                detail=f"Expected landslide version {expected_version}, current is {current_version}",
                current_version=current_version,
            )

        subs_by_ls, roads_by_ls = _fetch_landslide_links(tx, [landslide_id])
        old_road_ids = {link["roadId"] for link in roads_by_ls.get(landslide_id, [])}
        old_bbox = _row_bbox(row)
        old_review_status = row["review_status"]

        name = (
            _validate_non_empty_text(updates.get("name"), "name", max_chars=MAX_NAME_CHARS)
            if "name" in provided_fields
            else row["name"]
        )
        if "state" in provided_fields:
            state = updates.get("state")
            if state not in VALID_LANDSLIDE_STATES:
                raise ValidationError(f"Invalid landslide state: {state!r}")
        else:
            state = row["state"]

        if "part" in provided_fields:
            part = updates.get("part")
            if part not in VALID_LANDSLIDE_PARTS:
                raise ValidationError(f"Invalid landslide part: {part!r}")
        else:
            part = row["part"]

        now_iso = format_utc(utc_now())
        if "reviewStatus" in provided_fields:
            review_status = updates.get("reviewStatus")
            if review_status not in VALID_LANDSLIDE_REVIEW_STATUSES:
                raise ValidationError(f"Invalid reviewStatus: {review_status!r}")
            if review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES:
                reviewer_id = actor.user_id
                reviewed_at = now_iso
            else:
                reviewer_id = None
                reviewed_at = None
        else:
            review_status = old_review_status
            reviewer_id = row["reviewer_id"]
            reviewed_at = row["reviewed_at"]

        sources = (
            _validate_sources(updates.get("sources"))
            if "sources" in provided_fields
            else _safe_json_loads(row["sources_json"], [])
        )
        basis = (
            _validate_optional_text(updates.get("basis"), "basis", max_chars=MAX_BASIS_CHARS)
            if "basis" in provided_fields
            else row["basis"]
        )
        image_ref = (
            _validate_optional_text(
                updates.get("imageReference"), "imageReference", max_chars=MAX_SHORT_TEXT_CHARS
            )
            if "imageReference" in provided_fields
            else row["image_reference"]
        )

        incident_crs = _incident_crs(tx, incident_id)
        if "geom" in provided_fields:
            norm_geom, new_bbox = validate_landslide_geom(updates.get("geom"), crs=incident_crs)
            geom_json = json.dumps(norm_geom, separators=(",", ":"))
        else:
            norm_geom = _safe_json_loads(row["geom_geojson"], {})
            new_bbox = old_bbox
            geom_json = row["geom_geojson"]
            if review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES:
                validate_landslide_geom(norm_geom, crs=incident_crs)

        replace_subs = "submissionIds" in provided_fields
        if replace_subs:
            submission_ids = _verify_submission_ids(
                tx, incident_id=incident_id, submission_ids=updates.get("submissionIds")
            )
        else:
            submission_ids = subs_by_ls.get(landslide_id, [])

        replace_roads = "roadLinks" in provided_fields
        if replace_roads:
            road_links = _verify_and_normalize_road_links(
                tx, incident_id=incident_id, landslide_id=landslide_id, road_links=updates.get("roadLinks")
            )
        else:
            road_links = roads_by_ls.get(landslide_id, [])

        new_version = current_version + 1
        cursor = tx.execute(
            """
            UPDATE landslide_areas
            SET version = ?, name = ?, state = ?, part = ?, review_status = ?,
                reviewer_id = ?, reviewed_at = ?, sources_json = ?, basis = ?,
                image_reference = ?, geom_geojson = ?, min_lon = ?, min_lat = ?,
                max_lon = ?, max_lat = ?, updated_at = ?
            WHERE id = ? AND version = ?
            """,
            (
                new_version,
                name,
                state,
                part,
                review_status,
                reviewer_id,
                reviewed_at,
                json.dumps(sources, ensure_ascii=False, separators=(",", ":")),
                basis,
                image_ref,
                geom_json,
                new_bbox[0] if new_bbox else None,
                new_bbox[1] if new_bbox else None,
                new_bbox[2] if new_bbox else None,
                new_bbox[3] if new_bbox else None,
                now_iso,
                landslide_id,
                current_version,
            ),
        )
        if cursor.rowcount != 1:
            raise ConflictError(
                code="version_conflict",
                detail="Landslide modified concurrently",
                current_version=current_version,
            )

        _replace_landslide_links(
            tx,
            landslide_id=landslide_id,
            submission_ids=submission_ids,
            road_links=road_links,
            replace_submissions=replace_subs,
            replace_roads=replace_roads,
        )
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            action="landslide.updated",
            resource_ref=f"landslide:{landslide_id}",
            created_at=now_iso,
        )
        emitted_events: list[OutboxEvent] = [
            _append_outbox_event(
                tx,
                incident_id=incident_id,
                event_type="landslide.updated",
                payload={
                    "landslideId": landslide_id,
                    "incidentId": incident_id,
                    "version": new_version,
                    "reviewStatus": review_status,
                    "updatedAt": now_iso,
                },
                published_at=now_iso,
            )
        ]

        was_confirmed = old_review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES
        is_confirmed = review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES
        transitioned_confirmation = was_confirmed != is_confirmed
        hazard_fields_changed = bool(provided_fields & HAZARD_RELEVANT_LANDSLIDE_FIELDS)
        if transitioned_confirmation or (is_confirmed and hazard_fields_changed):
            new_road_ids = {link["roadId"] for link in road_links}
            emitted_events.extend(
                _notify_confirmed_landslide_change(
                    tx,
                    incident_id=incident_id,
                    affected_road_ids=old_road_ids | new_road_ids,
                    affected_landslide_bbox=_union_bbox(old_bbox, new_bbox),
                    reason="landslide_updated",
                    actor_id=actor.user_id,
                    hazard_hook=hazard_hook,
                )
            )

    if outbox_broker is not None:
        outbox_broker.notify_after_commit(emitted_events)

    return {
        "id": landslide_id,
        "incidentId": incident_id,
        "version": new_version,
        "name": name,
        "state": state,
        "part": part,
        "reviewStatus": review_status,
        "reviewerId": reviewer_id,
        "reviewedAt": reviewed_at,
        "sources": sources,
        "basis": basis,
        "imageReference": image_ref,
        "geom": norm_geom,
        "bbox": list(new_bbox) if new_bbox is not None else None,
        "submissionIds": submission_ids,
        "roadLinks": road_links,
        "updatedAt": now_iso,
    }


def delete_landslide(
    storage: StorageBackend,
    *,
    actor: Actor,
    landslide_id: str,
    if_version: int,
    hazard_hook: LandslideHazardHook | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    expected_version = _validate_positive_int(if_version, "ifVersion")

    with storage.write() as tx:
        row = tx.fetchone(
            """
            SELECT id, incident_id, version, review_status,
                   min_lon, min_lat, max_lon, max_lat
            FROM landslide_areas
            WHERE id = ?
            """,
            (landslide_id,),
        )
        if row is None:
            raise NotFoundError(f"Landslide {landslide_id!r} not found")

        incident_id = row["incident_id"]
        check_incident_permission(tx, actor, incident_id, "landslide:write")

        current_version = int(row["version"])
        if current_version != expected_version:
            raise ConflictError(
                code="version_conflict",
                detail=f"Expected landslide version {expected_version}, current is {current_version}",
                current_version=current_version,
            )

        _, roads_by_ls = _fetch_landslide_links(tx, [landslide_id])
        old_road_ids = {link["roadId"] for link in roads_by_ls.get(landslide_id, [])}
        old_bbox = _row_bbox(row)
        old_review_status = row["review_status"]

        cursor = tx.execute(
            "DELETE FROM landslide_areas WHERE id = ? AND version = ?",
            (landslide_id, current_version),
        )
        if cursor.rowcount != 1:
            raise ConflictError(
                code="version_conflict",
                detail="Landslide modified concurrently",
                current_version=current_version,
            )

        now_iso = format_utc(utc_now())
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor.user_id,
            action="landslide.deleted",
            resource_ref=f"landslide:{landslide_id}",
            created_at=now_iso,
        )
        emitted_events: list[OutboxEvent] = [
            _append_outbox_event(
                tx,
                incident_id=incident_id,
                event_type="landslide.deleted",
                payload={
                    "landslideId": landslide_id,
                    "incidentId": incident_id,
                    "version": current_version,
                    "deletedAt": now_iso,
                },
                published_at=now_iso,
            )
        ]
        if old_review_status in CONFIRMED_LANDSLIDE_REVIEW_STATUSES:
            emitted_events.extend(
                _notify_confirmed_landslide_change(
                    tx,
                    incident_id=incident_id,
                    affected_road_ids=old_road_ids,
                    affected_landslide_bbox=old_bbox,
                    reason="landslide_deleted",
                    actor_id=actor.user_id,
                    hazard_hook=hazard_hook,
                )
            )

    if outbox_broker is not None:
        outbox_broker.notify_after_commit(emitted_events)

    return {
        "deleted": True,
        "id": landslide_id,
        "incidentId": incident_id,
        "version": current_version,
    }


def _serialize_gis_layer_row(row: Any) -> dict[str, Any]:
    bbox = _row_bbox(row)
    return {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "ownerId": row["owner_id"],
        "layerKind": row["layer_kind"],
        "name": row["name"],
        "visible": bool(row["visible"]),
        "geom": _safe_json_loads(row["geom_geojson"], {}),
        "bbox": list(bbox) if bbox is not None else None,
        "properties": _safe_json_loads(row["properties_jsonb"], {}),
        "version": int(row["version"]),
        "updatedAt": row["updated_at"],
    }


def _upsert_gis_layer_tx(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    actor_id: str,
    layer_id: str | None,
    layer_kind: str,
    name: str,
    visible: bool,
    geom: dict[str, Any],
    properties: dict[str, Any] | None,
    if_version: int | None,
    now_iso: str,
) -> tuple[dict[str, Any], bool]:
    if layer_kind not in VALID_GIS_LAYER_KINDS:
        raise ValidationError(f"Invalid layerKind: {layer_kind!r}")
    if not isinstance(visible, bool):
        raise ValidationError("visible must be a boolean")
    clean_name = _validate_non_empty_text(name, "name", max_chars=MAX_NAME_CHARS)
    norm_geom, bbox = validate_gis_layer_geom(geom)
    props_dict, props_json = _serialize_bounded_json_dict(properties, "properties")
    expected_version = (
        _validate_positive_int(if_version, "ifVersion") if if_version is not None else None
    )
    clean_id = (
        _validate_non_empty_text(layer_id, "layer.id", max_chars=128)
        if layer_id is not None
        else f"lyr-{uuid4().hex}"
    )

    existing = tx.fetchone(
        "SELECT id, incident_id, owner_id, version FROM user_gis_layers WHERE id = ?",
        (clean_id,),
    )
    geom_json = json.dumps(norm_geom, separators=(",", ":"))

    if existing is None:
        if expected_version is not None:
            raise ConflictError(
                code="version_conflict",
                detail=f"GIS layer {clean_id!r} does not exist for expected version {expected_version}",
            )
        version = 1
        tx.execute(
            """
            INSERT INTO user_gis_layers (
                id, incident_id, owner_id, layer_kind, name, visible,
                geom_geojson, min_lon, min_lat, max_lon, max_lat,
                properties_jsonb, version, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (
                clean_id,
                incident_id,
                actor_id,
                layer_kind,
                clean_name,
                1 if visible else 0,
                geom_json,
                bbox[0],
                bbox[1],
                bbox[2],
                bbox[3],
                props_json,
                now_iso,
            ),
        )
        created = True
        owner_id = actor_id
    else:
        if existing["incident_id"] != incident_id:
            raise ForbiddenError("GIS layer belongs to a different incident")
        current_version = int(existing["version"])
        if expected_version is not None and current_version != expected_version:
            raise ConflictError(
                code="version_conflict",
                detail=f"Expected GIS layer version {expected_version}, current is {current_version}",
                current_version=current_version,
            )
        version = current_version + 1
        cursor = tx.execute(
            """
            UPDATE user_gis_layers
            SET layer_kind = ?, name = ?, visible = ?, geom_geojson = ?,
                min_lon = ?, min_lat = ?, max_lon = ?, max_lat = ?,
                properties_jsonb = ?, version = ?, updated_at = ?
            WHERE id = ? AND version = ?
            """,
            (
                layer_kind,
                clean_name,
                1 if visible else 0,
                geom_json,
                bbox[0],
                bbox[1],
                bbox[2],
                bbox[3],
                props_json,
                version,
                now_iso,
                clean_id,
                current_version,
            ),
        )
        if cursor.rowcount != 1:
            raise ConflictError(
                code="version_conflict",
                detail="GIS layer modified concurrently",
                current_version=current_version,
            )
        created = False
        owner_id = existing["owner_id"]

    return (
        {
            "id": clean_id,
            "incidentId": incident_id,
            "ownerId": owner_id,
            "layerKind": layer_kind,
            "name": clean_name,
            "visible": visible,
            "geom": norm_geom,
            "bbox": list(bbox),
            "properties": props_dict,
            "version": version,
            "updatedAt": now_iso,
        },
        created,
    )


def list_gis_layers(storage: StorageBackend, incident_id: str) -> list[dict[str, Any]]:
    with storage.read() as tx:
        rows = tx.fetchall(
            """
            SELECT id, incident_id, owner_id, layer_kind, name, visible,
                   geom_geojson, min_lon, min_lat, max_lon, max_lat,
                   properties_jsonb, version, updated_at
            FROM user_gis_layers
            WHERE incident_id = ?
            ORDER BY updated_at DESC, id ASC
            """,
            (incident_id,),
        )
    return [_serialize_gis_layer_row(row) for row in rows]


def save_gis_layer(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    layer_id: str | None,
    layer_kind: str,
    name: str,
    visible: bool,
    geom: dict[str, Any],
    properties: dict[str, Any] | None = None,
    if_version: int | None = None,
) -> tuple[dict[str, Any], bool]:
    now_iso = format_utc(utc_now())
    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id

    with storage.write() as tx:
        result, created = _upsert_gis_layer_tx(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            layer_id=layer_id,
            layer_kind=layer_kind,
            name=name,
            visible=visible,
            geom=geom,
            properties=properties,
            if_version=if_version,
            now_iso=now_iso,
        )
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            action="gis_layer.saved",
            resource_ref=f"gis_layer:{result['id']}",
            created_at=now_iso,
        )
    return result, created


def _serialize_saved_route_row(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "incidentId": row["incident_id"],
        "ownerId": row["owner_id"],
        "networkVersion": row["network_version"],
        "geom": _safe_json_loads(row["geom_geojson"], {}),
        "routeMetadata": _safe_json_loads(row["route_metadata"], {}),
        "version": int(row["version"]),
    }


def _upsert_saved_route_tx(
    tx: DatabaseTransaction,
    *,
    incident_id: str,
    actor_id: str,
    route_id: str | None,
    network_version: str,
    geom: dict[str, Any],
    route_metadata: dict[str, Any] | None,
    if_version: int | None,
) -> tuple[dict[str, Any], bool]:
    clean_net_ver = _validate_non_empty_text(
        network_version, "networkVersion", max_chars=MAX_SHORT_TEXT_CHARS
    )
    norm_geom, _ = validate_saved_route_geom(geom)
    meta_dict, meta_json = _serialize_bounded_json_dict(route_metadata, "routeMetadata")
    expected_version = (
        _validate_positive_int(if_version, "ifVersion") if if_version is not None else None
    )
    clean_id = (
        _validate_non_empty_text(route_id, "savedRoute.id", max_chars=128)
        if route_id is not None
        else f"rt-{uuid4().hex}"
    )

    existing = tx.fetchone(
        "SELECT id, incident_id, owner_id, version FROM saved_routes WHERE id = ?",
        (clean_id,),
    )
    geom_json = json.dumps(norm_geom, separators=(",", ":"))

    if existing is None:
        if expected_version is not None:
            raise ConflictError(
                code="version_conflict",
                detail=f"Saved route {clean_id!r} does not exist for expected version {expected_version}",
            )
        version = 1
        tx.execute(
            """
            INSERT INTO saved_routes (
                id, owner_id, incident_id, network_version, geom_geojson, route_metadata, version
            )
            VALUES (?, ?, ?, ?, ?, ?, 1)
            """,
            (clean_id, actor_id, incident_id, clean_net_ver, geom_json, meta_json),
        )
        created = True
        owner_id = actor_id
    else:
        if existing["incident_id"] != incident_id:
            raise ForbiddenError("Saved route belongs to a different incident")
        current_version = int(existing["version"])
        if expected_version is not None and current_version != expected_version:
            raise ConflictError(
                code="version_conflict",
                detail=f"Expected saved route version {expected_version}, current is {current_version}",
                current_version=current_version,
            )
        version = current_version + 1
        cursor = tx.execute(
            """
            UPDATE saved_routes
            SET network_version = ?, geom_geojson = ?, route_metadata = ?, version = ?
            WHERE id = ? AND version = ?
            """,
            (clean_net_ver, geom_json, meta_json, version, clean_id, current_version),
        )
        if cursor.rowcount != 1:
            raise ConflictError(
                code="version_conflict",
                detail="Saved route modified concurrently",
                current_version=current_version,
            )
        created = False
        owner_id = existing["owner_id"]

    return (
        {
            "id": clean_id,
            "incidentId": incident_id,
            "ownerId": owner_id,
            "networkVersion": clean_net_ver,
            "geom": norm_geom,
            "routeMetadata": meta_dict,
            "version": version,
        },
        created,
    )


def list_saved_routes(storage: StorageBackend, incident_id: str) -> list[dict[str, Any]]:
    with storage.read() as tx:
        rows = tx.fetchall(
            """
            SELECT id, owner_id, incident_id, network_version, geom_geojson, route_metadata, version
            FROM saved_routes
            WHERE incident_id = ?
            ORDER BY id ASC
            """,
            (incident_id,),
        )
    return [_serialize_saved_route_row(row) for row in rows]


def save_saved_route(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    route_id: str | None,
    network_version: str,
    geom: dict[str, Any],
    route_metadata: dict[str, Any] | None = None,
    if_version: int | None = None,
) -> tuple[dict[str, Any], bool]:
    now_iso = format_utc(utc_now())
    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id

    with storage.write() as tx:
        result, created = _upsert_saved_route_tx(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            route_id=route_id,
            network_version=network_version,
            geom=geom,
            route_metadata=route_metadata,
            if_version=if_version,
        )
        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            action="saved_route.saved",
            resource_ref=f"saved_route:{result['id']}",
            created_at=now_iso,
        )
    return result, created


def publish_gis_bundle(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    dataset_version: str,
    layers: Sequence[dict[str, Any]],
    saved_routes: Sequence[dict[str, Any]],
    scenario_edits: Sequence[dict[str, Any]],
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    """Atomically publish GIS layers, saved routes, scenario edits, audit log and outbox event."""
    clean_dataset_version = _validate_non_empty_text(
        dataset_version, "datasetVersion", max_chars=MAX_SHORT_TEXT_CHARS
    )
    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id
    now_iso = format_utc(utc_now())

    with storage.write() as tx:
        seen_layer_ids: set[str] = set()
        saved_layers: list[dict[str, Any]] = []
        for layer in layers:
            raw_layer_id = layer.get("id")
            if raw_layer_id is not None:
                norm_layer_id = _validate_non_empty_text(raw_layer_id, "layer.id", max_chars=128)
                if norm_layer_id in seen_layer_ids:
                    raise ValidationError(f"Duplicate layer id {norm_layer_id!r} in publication")
                seen_layer_ids.add(norm_layer_id)
            saved_layer, _ = _upsert_gis_layer_tx(
                tx,
                incident_id=incident_id,
                actor_id=actor_id,
                layer_id=raw_layer_id,
                layer_kind=layer.get("layerKind", ""),
                name=layer.get("name", ""),
                visible=layer.get("visible", True),
                geom=layer.get("geom"),
                properties=layer.get("properties"),
                if_version=layer.get("ifVersion"),
                now_iso=now_iso,
            )
            saved_layers.append(saved_layer)

        seen_route_ids: set[str] = set()
        persisted_routes: list[dict[str, Any]] = []
        for route in saved_routes:
            raw_route_id = route.get("id")
            if raw_route_id is not None:
                norm_route_id = _validate_non_empty_text(raw_route_id, "savedRoute.id", max_chars=128)
                if norm_route_id in seen_route_ids:
                    raise ValidationError(f"Duplicate savedRoute id {norm_route_id!r} in publication")
                seen_route_ids.add(norm_route_id)
            saved_route, _ = _upsert_saved_route_tx(
                tx,
                incident_id=incident_id,
                actor_id=actor_id,
                route_id=raw_route_id,
                network_version=route.get("networkVersion", ""),
                geom=route.get("geom"),
                route_metadata=route.get("routeMetadata"),
                if_version=route.get("ifVersion"),
            )
            persisted_routes.append(saved_route)

        persisted_edits: list[dict[str, Any]] = []
        for edit in scenario_edits:
            if not isinstance(edit, dict):
                raise ValidationError("Each scenarioEdit must be a JSON object")
            _check_no_base64_data_uri(edit, "scenarioEdits")
            raw_id = edit.get("id")
            edit_id = (
                _validate_non_empty_text(raw_id, "scenarioEdits.id", max_chars=128)
                if raw_id is not None
                else f"sce-{uuid4().hex}"
            )
            if raw_id is not None:
                existing_edit = tx.fetchone(
                    "SELECT incident_id FROM scenario_edits WHERE id = ?",
                    (edit_id,),
                )
                if existing_edit is not None:
                    if existing_edit["incident_id"] != incident_id:
                        raise ForbiddenError("Scenario edit belongs to a different incident")
                    raise ConflictError(
                        code="duplicate_scenario_edit",
                        detail=f"Scenario edit {edit_id!r} already exists",
                    )
            raw_dv = edit.get("datasetVersion")
            edit_dv = (
                _validate_non_empty_text(
                    raw_dv, "scenarioEdits.datasetVersion", max_chars=MAX_SHORT_TEXT_CHARS
                )
                if raw_dv is not None
                else clean_dataset_version
            )
            changes_source = edit["changes"] if "changes" in edit else edit
            changes_dict, changes_json = _serialize_bounded_json_dict(
                changes_source, "scenarioEdits.changes"
            )
            tx.execute(
                """
                INSERT INTO scenario_edits (
                    id, incident_id, actor_id, dataset_version, changes, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (edit_id, incident_id, actor_id, edit_dv, changes_json, now_iso),
            )
            persisted_edits.append(
                {
                    "id": edit_id,
                    "incidentId": incident_id,
                    "actorId": actor_id,
                    "datasetVersion": edit_dv,
                    "changes": changes_dict,
                    "createdAt": now_iso,
                }
            )

        _append_audit_log(
            tx,
            incident_id=incident_id,
            actor_id=actor_id,
            action="gis.published",
            resource_ref=f"dataset:{clean_dataset_version}",
            created_at=now_iso,
        )
        published_event = _append_outbox_event(
            tx,
            incident_id=incident_id,
            event_type="gis.published",
            payload={
                "incidentId": incident_id,
                "datasetVersion": clean_dataset_version,
                "layerIds": [item["id"] for item in saved_layers],
                "savedRouteIds": [item["id"] for item in persisted_routes],
                "scenarioEditIds": [item["id"] for item in persisted_edits],
                "publishedAt": now_iso,
            },
            published_at=now_iso,
        )
        event_cursor = published_event.cursor

    if outbox_broker is not None:
        outbox_broker.notify_after_commit([published_event])

    return {
        "incidentId": incident_id,
        "datasetVersion": clean_dataset_version,
        "eventCursor": event_cursor,
        "publishedAt": now_iso,
        "layers": saved_layers,
        "savedRoutes": persisted_routes,
        "scenarioEdits": persisted_edits,
    }
