from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import IncidentActor
from services.api.auth.tokens import format_utc, utc_now
from services.api.geo.projection import normalize_projected_crs, project_to_crs
from services.api.services.outbox import OutboxBroker, OutboxEvent, append_event
from services.api.storage.base import (
    ConflictError,
    DatabaseTransaction,
    ForbiddenError,
    NotFoundError,
    StorageBackend,
    ValidationError,
)

VALID_ROAD_ASSESSMENT_STATUSES = frozenset({"open", "blocked", "uncertain"})
VALID_VEHICLE_PASSABLE = frozenset({"4x4", "motorbike", "foot", "none"})
DEFAULT_BUFFER_M = 55.0
MAX_SOURCE_KIND_CHARS = 128
MAX_NOTE_CHARS = 2000


@dataclass(frozen=True)
class HazardChangeResult:
    incident_id: str
    hazard_revision: int
    suspended_order_ids: tuple[str, ...]
    emitted_events: tuple[OutboxEvent, ...] = ()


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


def _extract_positions(value: Any, out: list[tuple[float, float]]) -> bool:
    if isinstance(value, list):
        if (
            len(value) >= 2
            and not isinstance(value[0], (list, dict, bool))
            and not isinstance(value[1], (list, dict, bool))
            and isinstance(value[0], (int, float))
            and isinstance(value[1], (int, float))
        ):
            lon = float(value[0])
            lat = float(value[1])
            if (
                not (math.isfinite(lon) and math.isfinite(lat))
                or abs(lon) > 180.0
                or abs(lat) > 90.0
            ):
                return False
            out.append((lon, lat))
            return True
        for item in value:
            if not _extract_positions(item, out):
                return False
        return True
    return False


def _projected_route_bbox_from_json(
    raw_geojson: str | None,
    crs: str,
) -> tuple[float, float, float, float] | None:
    if not raw_geojson:
        return None
    try:
        geom = json.loads(raw_geojson)
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(geom, dict):
        return None
    positions: list[tuple[float, float]] = []
    gtype = geom.get("type")
    if gtype == "GeometryCollection":
        members = geom.get("geometries")
        if not isinstance(members, list) or not members:
            return None
        for member in members:
            if not isinstance(member, dict):
                return None
            if not _extract_positions(member.get("coordinates"), positions):
                return None
    else:
        if not _extract_positions(geom.get("coordinates"), positions):
            return None
    if not positions:
        return None
    try:
        projected = [project_to_crs(lon, lat, crs) for lon, lat in positions]
    except ValidationError:
        return None
    xs = [p[0] for p in projected]
    ys = [p[1] for p in projected]
    return (min(xs), min(ys), max(xs), max(ys))


def _project_bbox_with_buffer_m(
    bbox: tuple[float, float, float, float],
    crs: str,
    buffer_m: float,
) -> tuple[float, float, float, float] | None:
    if len(bbox) != 4:
        return None
    min_lon, min_lat, max_lon, max_lat = bbox
    vals = (min_lon, min_lat, max_lon, max_lat)
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in vals):
        return None
    min_lon_f, min_lat_f, max_lon_f, max_lat_f = (float(v) for v in vals)
    if abs(min_lon_f) > 180.0 or abs(max_lon_f) > 180.0 or abs(min_lat_f) > 90.0 or abs(max_lat_f) > 90.0:
        return None
    if min_lon_f > max_lon_f or min_lat_f > max_lat_f:
        return None
    try:
        norm_crs = normalize_projected_crs(crs)
        corners = [
            project_to_crs(min_lon_f, min_lat_f, norm_crs),
            project_to_crs(max_lon_f, min_lat_f, norm_crs),
            project_to_crs(max_lon_f, max_lat_f, norm_crs),
            project_to_crs(min_lon_f, max_lat_f, norm_crs),
        ]
    except ValidationError:
        return None
    xs = [pt[0] for pt in corners]
    ys = [pt[1] for pt in corners]
    return (
        min(xs) - buffer_m,
        min(ys) - buffer_m,
        max(xs) + buffer_m,
        max(ys) + buffer_m,
    )


def _bboxes_overlap(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> bool:
    return a[2] >= b[0] and a[0] <= b[2] and a[3] >= b[1] and a[1] <= b[3]


def _order_affected_by_hazard(
    tx: DatabaseTransaction,
    *,
    order_id: str,
    chosen_option_id: str | None,
    crs: str,
    road_ids: set[str],
    expanded_projected_bbox: tuple[float, float, float, float] | None,
) -> bool:
    if chosen_option_id is not None:
        chosen = tx.fetchone(
            """
            SELECT id
            FROM dispatch_options
            WHERE id = ? AND order_id = ?
            """,
            (chosen_option_id, order_id),
        )
        if chosen is None:
            # Fail closed: cannot resolve chosen option.
            return True
        options = tx.fetchall(
            """
            SELECT id, route_geom_geojson
            FROM dispatch_options
            WHERE order_id = ? AND (id = ? OR direction = 'return')
            ORDER BY id ASC
            """,
            (order_id, chosen_option_id),
        )
    else:
        options = tx.fetchall(
            """
            SELECT id, route_geom_geojson
            FROM dispatch_options
            WHERE order_id = ?
            ORDER BY id ASC
            """,
            (order_id,),
        )
        if not options:
            # Fail closed: active/returning order has no resolvable route options.
            return True

    for opt in options:
        if road_ids:
            leg_rows = tx.fetchall(
                """
                SELECT DISTINCT road_id
                FROM dispatch_route_legs
                WHERE option_id = ? AND road_id IS NOT NULL
                """,
                (opt["id"],),
            )
            opt_road_ids = {str(r["road_id"]) for r in leg_rows}
            if opt_road_ids & road_ids:
                return True

        if expanded_projected_bbox is not None:
            route_bbox = _projected_route_bbox_from_json(opt["route_geom_geojson"], crs)
            if route_bbox is None:
                # Fail closed: unparseable, out-of-range, or unprojectable route geometry.
                return True
            if _bboxes_overlap(route_bbox, expanded_projected_bbox):
                return True

    return False


def apply_confirmed_hazard_change(
    tx: DatabaseTransaction,
    incident_id: str,
    *,
    affected_road_ids: set[str] | None,
    affected_landslide_bbox: tuple[float, float, float, float] | None,
    reason: str,
    actor_id: str,
) -> HazardChangeResult:
    """Increment incident hazard_revision and suspend affected active/returning orders in tx.

    When both affected_road_ids and affected_landslide_bbox are None (or bbox is malformed),
    scope is treated as indeterminate and all active/returning orders for the incident are
    suspended (fail closed).
    """
    cursor = tx.execute(
        "UPDATE incidents SET hazard_revision = hazard_revision + 1 WHERE id = ?",
        (incident_id,),
    )
    if cursor.rowcount != 1:
        raise NotFoundError(f"Incident {incident_id!r} not found")

    inc_row = tx.fetchone(
        "SELECT hazard_revision, default_crs, safety_policy_json FROM incidents WHERE id = ?",
        (incident_id,),
    )
    if inc_row is None:
        raise NotFoundError(f"Incident {incident_id!r} not found")

    new_hazard_revision = int(inc_row["hazard_revision"])
    incident_crs = str(inc_row["default_crs"])
    buffer_m = DEFAULT_BUFFER_M
    try:
        policy = json.loads(inc_row["safety_policy_json"] or "{}")
        if isinstance(policy, dict) and "reportedLandslideBufferM" in policy:
            raw_buf = policy["reportedLandslideBufferM"]
            if (
                not isinstance(raw_buf, bool)
                and isinstance(raw_buf, (int, float))
                and math.isfinite(float(raw_buf))
                and float(raw_buf) >= 0.0
            ):
                buffer_m = float(raw_buf)
    except (TypeError, json.JSONDecodeError):
        buffer_m = DEFAULT_BUFFER_M

    indeterminate = affected_road_ids is None and affected_landslide_bbox is None
    road_ids: set[str] = set(affected_road_ids) if affected_road_ids else set()
    expanded_projected_bbox: tuple[float, float, float, float] | None = None
    if affected_landslide_bbox is not None:
        expanded_projected_bbox = _project_bbox_with_buffer_m(
            affected_landslide_bbox,
            incident_crs,
            buffer_m,
        )
        if expanded_projected_bbox is None:
            indeterminate = True

    orders = tx.fetchall(
        """
        SELECT id, team_id, version, phase, status, chosen_option_id
        FROM dispatch_orders
        WHERE incident_id = ? AND status IN ('active', 'returning')
        ORDER BY id ASC
        """,
        (incident_id,),
    )

    now_iso = format_utc(utc_now())
    suspended_ids: list[str] = []
    emitted_events: list[OutboxEvent] = []

    for order in orders:
        order_id = order["id"]
        if indeterminate:
            should_suspend = True
        else:
            should_suspend = _order_affected_by_hazard(
                tx,
                order_id=order_id,
                chosen_option_id=order["chosen_option_id"],
                crs=incident_crs,
                road_ids=road_ids,
                expanded_projected_bbox=expanded_projected_bbox,
            )
        if not should_suspend:
            continue

        cur_version = int(order["version"])
        new_version = cur_version + 1
        phase = order["phase"]
        upd = tx.execute(
            """
            UPDATE dispatch_orders
            SET status = 'suspended', version = ?
            WHERE id = ? AND version = ?
            """,
            (new_version, order_id, cur_version),
        )
        if upd.rowcount != 1:
            raise ConflictError(
                code="order_version_conflict",
                detail=f"Dispatch order {order_id!r} modified concurrently during hazard update",
                current_version=cur_version,
            )

        tx.execute(
            """
            INSERT INTO dispatch_events (
                id, order_id, actor_id, event_type, order_version,
                from_phase, to_phase, choice_id, reason, created_at
            )
            VALUES (?, ?, ?, 'suspended', ?, ?, ?, ?, ?, ?)
            """,
            (
                f"dev-{uuid4().hex}",
                order_id,
                actor_id,
                new_version,
                phase,
                phase,
                order["chosen_option_id"],
                reason,
                now_iso,
            ),
        )
        emitted_events.append(
            _append_outbox_event(
                tx,
                incident_id=incident_id,
                event_type="dispatch.suspended",
                payload={
                    "orderId": order_id,
                    "incidentId": incident_id,
                    "teamId": order["team_id"],
                    "orderVersion": new_version,
                    "phase": phase,
                    "status": "suspended",
                    "hazardRevision": new_hazard_revision,
                    "reason": reason,
                    "actorId": actor_id,
                    "suspendedAt": now_iso,
                },
                published_at=now_iso,
            )
        )
        suspended_ids.append(order_id)

    emitted_events.append(
        _append_outbox_event(
            tx,
            incident_id=incident_id,
            event_type="hazard.updated",
            payload={
                "incidentId": incident_id,
                "hazardRevision": new_hazard_revision,
                "reason": reason,
                "actorId": actor_id,
                "affectedRoadIds": sorted(road_ids) if affected_road_ids is not None else None,
                "affectedLandslideBbox": (
                    list(affected_landslide_bbox) if affected_landslide_bbox is not None else None
                ),
                "suspendedOrderIds": suspended_ids,
                "updatedAt": now_iso,
            },
            published_at=now_iso,
        )
    )

    return HazardChangeResult(
        incident_id=incident_id,
        hazard_revision=new_hazard_revision,
        suspended_order_ids=tuple(suspended_ids),
        emitted_events=tuple(emitted_events),
    )


def create_road_assessment(
    storage: StorageBackend,
    *,
    incident_actor: IncidentActor,
    road_id: str,
    status: str,
    vehicle_passable: str,
    source_kind: str = "field-assessment",
    observed_at: str | None = None,
    note: str | None = None,
    revision_id: str | None = None,
    outbox_broker: OutboxBroker | None = None,
) -> dict[str, Any]:
    if not isinstance(road_id, str) or not road_id.strip():
        raise ValidationError("roadId must be a non-empty string")
    clean_road_id = road_id.strip()

    if status not in VALID_ROAD_ASSESSMENT_STATUSES:
        raise ValidationError(f"Invalid road assessment status: {status!r}")
    if vehicle_passable not in VALID_VEHICLE_PASSABLE:
        raise ValidationError(f"Invalid vehiclePassable: {vehicle_passable!r}")

    if not isinstance(source_kind, str) or not source_kind.strip():
        raise ValidationError("sourceKind must be a non-empty string")
    clean_source_kind = source_kind.strip()
    if len(clean_source_kind) > MAX_SOURCE_KIND_CHARS:
        raise ValidationError(f"sourceKind must not exceed {MAX_SOURCE_KIND_CHARS} characters")

    clean_note: str | None = None
    if note is not None:
        if not isinstance(note, str):
            raise ValidationError("note must be a string")
        if len(note) > MAX_NOTE_CHARS:
            raise ValidationError(f"note must not exceed {MAX_NOTE_CHARS} characters")
        clean_note = note

    now_iso = format_utc(utc_now())
    if observed_at is None:
        clean_observed_at = now_iso
    elif isinstance(observed_at, str) and observed_at.strip() and len(observed_at.strip()) <= 64:
        clean_observed_at = observed_at.strip()
    else:
        raise ValidationError("observedAt must be a non-empty string up to 64 characters")

    incident_id = incident_actor.incident_id
    actor_id = incident_actor.actor.user_id
    assessment_id = f"ra-{uuid4().hex}"

    with storage.write() as tx:
        road_row = tx.fetchone(
            "SELECT id, incident_id FROM road_segments WHERE id = ?",
            (clean_road_id,),
        )
        if road_row is None:
            raise ValidationError(f"Road segment {clean_road_id!r} not found")
        if road_row["incident_id"] != incident_id:
            raise ForbiddenError("Road segment belongs to a different incident")

        if revision_id is not None:
            if not isinstance(revision_id, str) or not revision_id.strip():
                raise ValidationError("revisionId must be a non-empty string")
            clean_rev_id = revision_id.strip()
            rev_row = tx.fetchone(
                "SELECT id, incident_id FROM incident_revisions WHERE id = ?",
                (clean_rev_id,),
            )
            if rev_row is None:
                raise ValidationError(f"Revision {clean_rev_id!r} not found")
            if rev_row["incident_id"] != incident_id:
                raise ForbiddenError("Revision belongs to a different incident")
            resolved_revision_id = clean_rev_id
        else:
            rev_row = tx.fetchone(
                """
                SELECT id
                FROM incident_revisions
                WHERE incident_id = ?
                ORDER BY version_no DESC
                LIMIT 1
                """,
                (incident_id,),
            )
            if rev_row is None:
                raise ValidationError(f"Incident {incident_id!r} has no revision for road assessment")
            resolved_revision_id = rev_row["id"]

        tx.execute(
            """
            INSERT INTO road_assessments (
                id, road_id, revision_id, status, vehicle_passable,
                source_kind, observed_at, reviewer_id, note
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                assessment_id,
                clean_road_id,
                resolved_revision_id,
                status,
                vehicle_passable,
                clean_source_kind,
                clean_observed_at,
                actor_id,
                clean_note,
            ),
        )
        tx.execute(
            """
            INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
            VALUES (?, ?, ?, 'road_assessment.created', ?, ?)
            """,
            (uuid4().hex, incident_id, actor_id, f"road_assessment:{assessment_id}", now_iso),
        )
        hazard_result = apply_confirmed_hazard_change(
            tx,
            incident_id,
            affected_road_ids={clean_road_id},
            affected_landslide_bbox=None,
            reason=f"road_assessment:{status}",
            actor_id=actor_id,
        )

    if outbox_broker is not None:
        outbox_broker.notify_after_commit(hazard_result.emitted_events)

    return {
        "id": assessment_id,
        "roadId": clean_road_id,
        "revisionId": resolved_revision_id,
        "status": status,
        "vehiclePassable": vehicle_passable,
        "sourceKind": clean_source_kind,
        "observedAt": clean_observed_at,
        "note": clean_note,
        "hazardRevision": hazard_result.hazard_revision,
        "suspendedOrderIds": list(hazard_result.suspended_order_ids),
    }
