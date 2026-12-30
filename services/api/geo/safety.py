from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from services.api.geo.projection import normalize_projected_crs, project_to_crs
from services.api.geo.terrain_grid import ElevationGrid
from services.api.storage.base import ValidationError

Point2D = tuple[float, float]
Ring2D = list[Point2D]
ProjectedPolygon = tuple[Ring2D, list[Ring2D], tuple[float, float, float, float]]

DEFAULT_LANDSLIDE_BUFFER_M = 55.0
DEFAULT_MAX_SAFE_DEM_SLOPE_DEG = 30.0
DEFAULT_MAX_ROAD_DEVIATION_M = 35.0
DEFAULT_MAX_ENDPOINT_ANCHOR_M = 300.0
_ROAD_CORRIDOR_TOLERANCE_M = 0.05
_MAX_CORRIDOR_BISECTIONS = 10_000
_VALID_MODES = frozenset({"foot", "vehicle"})
_VALID_DIRECTIONS = frozenset({"outbound", "return"})
_VALID_LEG_KINDS = frozenset({"road", "terrain"})
# R2-04: Only roads verified 'open' may be dispatched (neither vehicle nor foot may use 'uncertain' roads).
_VALID_OPEN_ROAD_STATUSES = frozenset({"open"})
_VEHICLE_PASSABLE_VALUES = frozenset({"4x4", "motorbike"})
_GEOM_EPS = 1e-9
_MIN_POLYGON_AREA_M2 = 1e-4


@dataclass(frozen=True)
class SafetyValidationResult:
    ok: bool
    reason: str
    metrics: dict[str, Any] = field(default_factory=dict)
    legMetrics: dict[int, dict[str, float]] = field(default_factory=dict)


def _is_strict_int(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, int)


def _is_finite_num(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(float(value))


def _point_to_segment_distance(p: Point2D, a: Point2D, b: Point2D) -> float:
    px, py = p
    ax, ay = a
    bx, by = b
    abx = bx - ax
    aby = by - ay
    denom = abx * abx + aby * aby
    if denom <= _GEOM_EPS * _GEOM_EPS:
        return math.hypot(px - ax, py - ay)
    t = ((px - ax) * abx + (py - ay) * aby) / denom
    t = max(0.0, min(1.0, t))
    return math.hypot(px - (ax + t * abx), py - (ay + t * aby))


def _cross(o: Point2D, a: Point2D, b: Point2D) -> float:
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])


def _on_segment(a: Point2D, p: Point2D, b: Point2D) -> bool:
    return (
        min(a[0], b[0]) - _GEOM_EPS <= p[0] <= max(a[0], b[0]) + _GEOM_EPS
        and min(a[1], b[1]) - _GEOM_EPS <= p[1] <= max(a[1], b[1]) + _GEOM_EPS
    )


def _segments_intersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D) -> bool:
    c1 = _cross(a, b, c)
    c2 = _cross(a, b, d)
    c3 = _cross(c, d, a)
    c4 = _cross(c, d, b)
    if ((c1 > _GEOM_EPS and c2 < -_GEOM_EPS) or (c1 < -_GEOM_EPS and c2 > _GEOM_EPS)) and (
        (c3 > _GEOM_EPS and c4 < -_GEOM_EPS) or (c3 < -_GEOM_EPS and c4 > _GEOM_EPS)
    ):
        return True
    if abs(c1) <= _GEOM_EPS and _on_segment(a, c, b):
        return True
    if abs(c2) <= _GEOM_EPS and _on_segment(a, d, b):
        return True
    if abs(c3) <= _GEOM_EPS and _on_segment(c, a, d):
        return True
    if abs(c4) <= _GEOM_EPS and _on_segment(c, b, d):
        return True
    return False


def _segment_to_segment_distance(a: Point2D, b: Point2D, c: Point2D, d: Point2D) -> float:
    if _segments_intersect(a, b, c, d):
        return 0.0
    return min(
        _point_to_segment_distance(a, c, d),
        _point_to_segment_distance(b, c, d),
        _point_to_segment_distance(c, a, b),
        _point_to_segment_distance(d, a, b),
    )


def _ring_edges(ring: Ring2D) -> list[tuple[Point2D, Point2D]]:
    if not ring:
        return []
    edges: list[tuple[Point2D, Point2D]] = []
    count = len(ring)
    for i in range(count):
        p0 = ring[i]
        p1 = ring[(i + 1) % count]
        if math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > _GEOM_EPS:
            edges.append((p0, p1))
    return edges


def _ring_open_vertices(ring: Ring2D) -> list[Point2D]:
    """Strip closing duplicate and collapse consecutive identical vertices."""
    if not ring:
        return []
    raw = list(ring[:-1]) if len(ring) >= 2 and math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) <= 1e-6 else list(ring)
    dedup: list[Point2D] = []
    for pt in raw:
        if not dedup or math.hypot(pt[0] - dedup[-1][0], pt[1] - dedup[-1][1]) > _GEOM_EPS:
            dedup.append(pt)
    if len(dedup) >= 2 and math.hypot(dedup[0][0] - dedup[-1][0], dedup[0][1] - dedup[-1][1]) <= _GEOM_EPS:
        dedup.pop()
    return dedup


def _ring_signed_area(vertices: Sequence[Point2D]) -> float:
    n = len(vertices)
    if n < 3:
        return 0.0
    total = 0.0
    for i in range(n):
        x1, y1 = vertices[i]
        x2, y2 = vertices[(i + 1) % n]
        total += x1 * y2 - x2 * y1
    return 0.5 * total


def _validate_simple_ring(ring: Ring2D, label: str = "polygon ring") -> tuple[list[Point2D], float]:
    verts = _ring_open_vertices(ring)
    if len(verts) < 3:
        raise ValidationError(f"{label} must contain at least 3 distinct vertices")
    area = abs(_ring_signed_area(verts))
    if area < _MIN_POLYGON_AREA_M2:
        raise ValidationError(f"{label} has degenerate zero area ({area:.6f} m^2)")
    n = len(verts)
    # Check adjacent edges for 180-degree fold-back spikes and non-adjacent edges for self-intersections
    for i in range(n):
        a = verts[i]
        b = verts[(i + 1) % n]
        c = verts[(i + 2) % n]
        abx, aby = b[0] - a[0], b[1] - a[1]
        bcx, bcy = c[0] - b[0], c[1] - b[1]
        cross = abx * bcy - aby * bcx
        dot = abx * bcx + aby * bcy
        if abs(cross) <= _GEOM_EPS and dot < -_GEOM_EPS:
            raise ValidationError(f"{label} contains a zero-width fold-back spike")
    edges = [(verts[i], verts[(i + 1) % n]) for i in range(n)]
    for i in range(n):
        a, b = edges[i]
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            c, d = edges[j]
            if _segments_intersect(a, b, c, d):
                raise ValidationError(f"{label} is self-intersecting")
    return verts, area


def validate_polygon_topology(exterior: Ring2D, holes: Sequence[Ring2D]) -> float:
    """Validate projected exterior + hole rings for simple OGC polygon topology; returns net area (m^2)."""
    ext_verts, ext_area = _validate_simple_ring(exterior, "Landslide exterior ring")
    ext_closed = [*ext_verts, ext_verts[0]]
    ext_edges = [(ext_verts[i], ext_verts[(i + 1) % len(ext_verts)]) for i in range(len(ext_verts))]
    hole_infos: list[tuple[list[Point2D], list[Point2D], float]] = []
    total_hole_area = 0.0

    for h_idx, hole in enumerate(holes):
        h_verts, h_area = _validate_simple_ring(hole, f"Landslide hole ring {h_idx}")
        h_closed = [*h_verts, h_verts[0]]
        h_edges = [(h_verts[i], h_verts[(i + 1) % len(h_verts)]) for i in range(len(h_verts))]
        # Every hole vertex must lie inside the exterior ring and hole edges must not intersect exterior edges
        for hv in h_verts:
            in_ext, on_ext = _point_in_ring(hv, ext_closed)
            if not in_ext or on_ext:
                raise ValidationError(f"Landslide hole ring {h_idx} must lie strictly inside exterior ring")
        for ha, hb in h_edges:
            for ea, eb in ext_edges:
                if _segments_intersect(ha, hb, ea, eb):
                    raise ValidationError(f"Landslide hole ring {h_idx} intersects exterior ring")
        for prev_idx, (prev_verts, prev_closed, _) in enumerate(hole_infos):
            prev_edges = [(prev_verts[i], prev_verts[(i + 1) % len(prev_verts)]) for i in range(len(prev_verts))]
            for ha, hb in h_edges:
                for pa, pb in prev_edges:
                    if _segments_intersect(ha, hb, pa, pb):
                        raise ValidationError(f"Landslide hole rings {prev_idx} and {h_idx} intersect")
            in_prev, _ = _point_in_ring(h_verts[0], prev_closed)
            in_cur, _ = _point_in_ring(prev_verts[0], h_closed)
            if in_prev or in_cur:
                raise ValidationError(f"Landslide hole rings {prev_idx} and {h_idx} overlap")
        total_hole_area += h_area
        hole_infos.append((h_verts, h_closed, h_area))

    net_area = ext_area - total_hole_area
    if net_area < _MIN_POLYGON_AREA_M2:
        raise ValidationError("Landslide polygon net area after subtracting holes must be positive")
    return net_area


def validate_geojson_polygon_topology(geom: Mapping[str, Any], crs: str) -> None:
    """Validate WGS84 Polygon/MultiPolygon topology in projected metric CRS."""
    norm_crs = normalize_projected_crs(crs)
    _extract_projected_polygons({"geom": geom}, norm_crs)


def _point_in_ring(p: Point2D, ring: Ring2D) -> tuple[bool, bool]:
    """Return (inside, on_boundary) for point p relative to closed ring."""
    px, py = p
    inside = False
    for a, b in _ring_edges(ring):
        if _point_to_segment_distance(p, a, b) <= _GEOM_EPS:
            return (True, True)
        ax, ay = a
        bx, by = b
        if (ay > py) != (by > py):
            x_intersect = ax + (py - ay) * (bx - ax) / (by - ay)
            if px < x_intersect:
                inside = not inside
    return (inside, False)


def _point_in_polygon(p: Point2D, exterior: Ring2D, holes: list[Ring2D]) -> bool:
    in_ext, on_ext = _point_in_ring(p, exterior)
    if not in_ext:
        return False
    if on_ext:
        return True
    for hole in holes:
        in_hole, on_hole = _point_in_ring(p, hole)
        if in_hole and not on_hole:
            return False
    return True


def _segment_to_polygon_distance(
    a: Point2D,
    b: Point2D,
    exterior: Ring2D,
    holes: list[Ring2D],
) -> float:
    ext_edges = _ring_edges(exterior)
    if not ext_edges:
        raise ValidationError("Degenerate landslide polygon has no non-zero exterior edges")
    if _point_in_polygon(a, exterior, holes) or _point_in_polygon(b, exterior, holes):
        return 0.0
    min_dist = math.inf
    for ring in (exterior, *holes):
        for c, d in _ring_edges(ring):
            dist = _segment_to_segment_distance(a, b, c, d)
            if dist <= _GEOM_EPS:
                return 0.0
            if dist < min_dist:
                min_dist = dist
    return min_dist


def _project_ring(raw_ring: Any, crs: str) -> Ring2D:
    if not isinstance(raw_ring, Sequence) or isinstance(raw_ring, (str, bytes)) or len(raw_ring) < 4:
        raise ValidationError("Landslide polygon ring must have at least 4 coordinates")
    pts: Ring2D = []
    for pos in raw_ring:
        if not isinstance(pos, Sequence) or isinstance(pos, (str, bytes)) or len(pos) < 2:
            raise ValidationError("Landslide polygon coordinate must be [lon, lat]")
        pts.append(project_to_crs(pos[0], pos[1], crs))
    if math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 1e-6:
        raise ValidationError("Landslide polygon ring must be closed")
    return pts


def _segments_cross_or_overlap_1d(a: Point2D, b: Point2D, c: Point2D, d: Point2D) -> bool:
    """Return True if segments ab and cd properly cross OR overlap along a 1D collinear span."""
    c1 = _cross(a, b, c)
    c2 = _cross(a, b, d)
    c3 = _cross(c, d, a)
    c4 = _cross(c, d, b)
    if ((c1 > _GEOM_EPS and c2 < -_GEOM_EPS) or (c1 < -_GEOM_EPS and c2 > _GEOM_EPS)) and (
        (c3 > _GEOM_EPS and c4 < -_GEOM_EPS) or (c3 < -_GEOM_EPS and c4 > _GEOM_EPS)
    ):
        return True
    # Collinear 1D overlap (positive length intersection, excluding isolated shared corner vertices)
    if (
        abs(c1) <= _GEOM_EPS
        and abs(c2) <= _GEOM_EPS
        and abs(c3) <= _GEOM_EPS
        and abs(c4) <= _GEOM_EPS
    ):
        axis = 0 if abs(b[0] - a[0]) >= abs(b[1] - a[1]) else 1
        lo1, hi1 = (a[axis], b[axis]) if a[axis] <= b[axis] else (b[axis], a[axis])
        lo2, hi2 = (c[axis], d[axis]) if c[axis] <= d[axis] else (d[axis], c[axis])
        return min(hi1, hi2) - max(lo1, lo2) > _GEOM_EPS
    return False


def _point_strictly_inside_polygon(p: Point2D, exterior: Ring2D, holes: Sequence[Ring2D]) -> bool:
    in_ext, on_ext = _point_in_ring(p, exterior)
    if not in_ext or on_ext:
        return False
    for hole in holes:
        in_hole, _ = _point_in_ring(p, hole)
        if in_hole:
            return False
    return True


def _polygon_interior_point(exterior: Ring2D, holes: Sequence[Ring2D]) -> Point2D | None:
    """Return a guaranteed strictly interior point for any valid simple polygon (with optional holes)."""
    all_rings = [exterior, *holes]
    ys = sorted({pt[1] for ring in all_rings for pt in _ring_open_vertices(ring)})
    if len(ys) < 2:
        return None
    all_edges = [edge for ring in all_rings for edge in _ring_edges(ring)]
    for idx in range(len(ys) - 1):
        y_mid = 0.5 * (ys[idx] + ys[idx + 1])
        if ys[idx + 1] - ys[idx] <= _GEOM_EPS:
            continue
        xs: list[float] = []
        for (ax, ay), (bx, by) in all_edges:
            if (ay > y_mid) != (by > y_mid):
                xs.append(ax + (y_mid - ay) * (bx - ax) / (by - ay))
        xs.sort()
        for k in range(0, len(xs) - 1, 2):
            if xs[k + 1] - xs[k] > _GEOM_EPS:
                candidate = (0.5 * (xs[k] + xs[k + 1]), y_mid)
                if _point_strictly_inside_polygon(candidate, exterior, holes):
                    return candidate
    return None


def _validate_multipolygon_pairwise(polygons: Sequence[ProjectedPolygon]) -> None:
    """Reject MultiPolygons whose component polygons overlap, duplicate, or share 1D boundary spans (R2-09)."""
    count = len(polygons)
    if count < 2:
        return
    for i in range(count):
        ext_i, holes_i, bbox_i = polygons[i]
        edges_i = _ring_edges(ext_i)
        all_edges_i = [*edges_i, *(e for h in holes_i for e in _ring_edges(h))]
        verts_i = _ring_open_vertices(ext_i)
        mids_i = [((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5) for a, b in edges_i]
        interior_i = _polygon_interior_point(ext_i, holes_i)
        samples_i = [*verts_i, *mids_i, *([interior_i] if interior_i is not None else [])]
        for j in range(i + 1, count):
            ext_j, holes_j, bbox_j = polygons[j]
            if (
                bbox_i[2] < bbox_j[0] - _GEOM_EPS
                or bbox_j[2] < bbox_i[0] - _GEOM_EPS
                or bbox_i[3] < bbox_j[1] - _GEOM_EPS
                or bbox_j[3] < bbox_i[1] - _GEOM_EPS
            ):
                continue
            edges_j = _ring_edges(ext_j)
            all_edges_j = [*edges_j, *(e for h in holes_j for e in _ring_edges(h))]
            for a, b in all_edges_i:
                for c, d in all_edges_j:
                    if _segments_cross_or_overlap_1d(a, b, c, d):
                        raise ValidationError(
                            f"MultiPolygon components {i} and {j} intersect or share a boundary segment"
                        )
            verts_j = _ring_open_vertices(ext_j)
            mids_j = [((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5) for a, b in edges_j]
            interior_j = _polygon_interior_point(ext_j, holes_j)
            samples_j = [*verts_j, *mids_j, *([interior_j] if interior_j is not None else [])]
            for pt in samples_i:
                if _point_strictly_inside_polygon(pt, ext_j, holes_j):
                    raise ValidationError(f"MultiPolygon components {i} and {j} overlap")
            for pt in samples_j:
                if _point_strictly_inside_polygon(pt, ext_i, holes_i):
                    raise ValidationError(f"MultiPolygon components {i} and {j} overlap")


def _extract_projected_polygons(entry: Any, crs: str) -> tuple[list[ProjectedPolygon], float | None]:
    if not isinstance(entry, Mapping):
        raise ValidationError("Landslide polygon entry must be a mapping")
    custom_buffer: float | None = None
    if "bufferM" in entry and entry["bufferM"] is not None:
        if not _is_finite_num(entry["bufferM"]) or float(entry["bufferM"]) < 0:
            raise ValidationError("Landslide bufferM must be a non-negative finite number")
        custom_buffer = float(entry["bufferM"])

    geom: Any
    if entry.get("type") == "Feature":
        geom = entry.get("geometry")
    elif "geom" in entry and isinstance(entry["geom"], Mapping):
        geom = entry["geom"]
    elif "geometry" in entry and isinstance(entry["geometry"], Mapping):
        geom = entry["geometry"]
    else:
        geom = entry

    if not isinstance(geom, Mapping):
        raise ValidationError("Landslide entry missing valid GeoJSON geometry")
    gtype = geom.get("type")
    coords = geom.get("coordinates")

    raw_polys: list[Any]
    if gtype == "Polygon":
        raw_polys = [coords]
    elif gtype == "MultiPolygon":
        if not isinstance(coords, Sequence) or isinstance(coords, (str, bytes)) or not coords:
            raise ValidationError("MultiPolygon coordinates must be non-empty")
        raw_polys = list(coords)
    else:
        raise ValidationError(f"Unsupported landslide geometry type: {gtype!r}")

    projected: list[ProjectedPolygon] = []
    for raw_poly in raw_polys:
        if not isinstance(raw_poly, Sequence) or isinstance(raw_poly, (str, bytes)) or not raw_poly:
            raise ValidationError("Polygon must contain at least an exterior ring")
        exterior = _project_ring(raw_poly[0], crs)
        holes = [_project_ring(ring, crs) for ring in raw_poly[1:]]
        validate_polygon_topology(exterior, holes)
        xs = [pt[0] for pt in exterior]
        ys = [pt[1] for pt in exterior]
        bbox = (min(xs), min(ys), max(xs), max(ys))
        projected.append((exterior, holes, bbox))
    if len(projected) > 1:
        _validate_multipolygon_pairwise(projected)
    return projected, custom_buffer


def _normalize_legs(
    legs: Sequence[Mapping[str, Any]],
    coord_count: int,
) -> tuple[list[dict[str, Any]] | None, str | None]:
    if not legs:
        return None, "route must contain at least one leg"

    parsed: list[dict[str, Any]] = []
    for leg in legs:
        if not isinstance(leg, Mapping):
            return None, "each leg must be a mapping"
        seq = leg.get("sequenceNo")
        kind = leg.get("kind")
        road_id = leg.get("roadId")
        from_idx = leg.get("fromIndex")
        to_idx = leg.get("toIndex")

        if not _is_strict_int(seq) or seq < 0:
            return None, f"invalid leg sequenceNo: {seq!r}"
        if kind not in _VALID_LEG_KINDS:
            return None, f"invalid leg kind: {kind!r}"
        if not _is_strict_int(from_idx) or not _is_strict_int(to_idx):
            return None, "leg fromIndex and toIndex must be integers"
        if from_idx < 0 or to_idx >= coord_count or to_idx <= from_idx:
            return None, f"invalid leg index span [{from_idx}, {to_idx}] for {coord_count} coordinates"
        if road_id is not None and (not isinstance(road_id, str) or not road_id.strip()):
            return None, f"invalid leg roadId: {road_id!r}"

        parsed.append(
            {
                "sequenceNo": seq,
                "kind": kind,
                "roadId": road_id.strip() if isinstance(road_id, str) else None,
                "fromIndex": from_idx,
                "toIndex": to_idx,
            }
        )

    parsed.sort(key=lambda item: item["sequenceNo"])
    expected_seqs = list(range(len(parsed)))
    actual_seqs = [item["sequenceNo"] for item in parsed]
    if actual_seqs != expected_seqs:
        return None, f"leg sequenceNo values must be contiguous 0..{len(parsed) - 1}"

    if parsed[0]["fromIndex"] != 0:
        return None, "first leg must start at coordinate index 0"
    if parsed[-1]["toIndex"] != coord_count - 1:
        return None, f"last leg must end at coordinate index {coord_count - 1}"
    for i in range(1, len(parsed)):
        if parsed[i]["fromIndex"] != parsed[i - 1]["toIndex"]:
            return None, f"legs are discontinuous or overlapping between leg {i - 1} and leg {i}"

    return parsed, None


def _parse_road_status(entry: Any) -> tuple[str | None, str | None]:
    if isinstance(entry, str):
        return entry.strip().lower(), None
    if isinstance(entry, Mapping):
        raw_status = entry.get("status")
        raw_pass = entry.get("vehiclePassable", entry.get("vehicle_passable"))
        status = raw_status.strip().lower() if isinstance(raw_status, str) else None
        passability = raw_pass.strip().lower() if isinstance(raw_pass, str) else None
        return status, passability
    return None, None


def _project_linestring(raw_geom: Any, crs: str) -> list[Point2D]:
    geom: Any = raw_geom.get("geom") if isinstance(raw_geom, Mapping) and "geom" in raw_geom else raw_geom
    if not isinstance(geom, Mapping) or geom.get("type") != "LineString":
        raise ValidationError("Road segment geometry must be a GeoJSON LineString")
    coords = geom.get("coordinates")
    if not isinstance(coords, Sequence) or isinstance(coords, (str, bytes)) or len(coords) < 2:
        raise ValidationError("Road segment LineString must contain at least 2 coordinates")
    pts: list[Point2D] = []
    for pos in coords:
        if not isinstance(pos, Sequence) or isinstance(pos, (str, bytes)) or len(pos) < 2:
            raise ValidationError("Road segment coordinate must be [lon, lat]")
        pts.append(project_to_crs(pos[0], pos[1], crs))
    return pts


def _point_to_polyline_distance(p: Point2D, poly: Sequence[Point2D]) -> float:
    min_dist = math.inf
    for i in range(len(poly) - 1):
        d = _point_to_segment_distance(p, poly[i], poly[i + 1])
        if d < min_dist:
            min_dist = d
            if min_dist <= _GEOM_EPS:
                return 0.0
    return min_dist


def _segment_covered_by_single_road_edge(
    p0: Point2D,
    p1: Point2D,
    road_poly: Sequence[Point2D],
    limit_m: float,
) -> bool:
    """Convexity test: d(x, segment(c, d)) is convex in x, so if both p0 and p1 are within limit_m of the same road edge, every point on [p0, p1] is guaranteed within limit_m."""
    thresh = limit_m + _GEOM_EPS
    for i in range(len(road_poly) - 1):
        c = road_poly[i]
        d = road_poly[i + 1]
        if (
            _point_to_segment_distance(p0, c, d) <= thresh
            and _point_to_segment_distance(p1, c, d) <= thresh
        ):
            return True
    return False


def _max_leg_deviation_from_road(
    leg_coords: Sequence[Point2D],
    road_poly: Sequence[Point2D],
    max_allowed_m: float | None = None,
) -> float:
    """Compute worst-case continuous deviation of leg_coords from road_poly (R2-05).

    Combines O(1) single-edge convexity pruning (eliminating worst-case parallel-segment blowup)
    with 1-Lipschitz branch-and-bound bisection (catching U-shaped detours that fixed sampling
    misses) and a bounded fail-closed bisection budget.
    """
    worst = 0.0
    bisections = 0
    for idx in range(len(leg_coords) - 1):
        a = leg_coords[idx]
        b = leg_coords[idx + 1]
        da = _point_to_polyline_distance(a, road_poly)
        db = _point_to_polyline_distance(b, road_poly)
        if da > worst:
            worst = da
        if db > worst:
            worst = db
        if max_allowed_m is not None and worst > max_allowed_m + _GEOM_EPS:
            return worst
        if max_allowed_m is not None and _segment_covered_by_single_road_edge(a, b, road_poly, max_allowed_m):
            continue

        stack: list[tuple[Point2D, float, Point2D, float]] = [(a, da, b, db)]
        while stack:
            p0, d0, p1, d1 = stack.pop()
            seg_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            upper_bound = 0.5 * (d0 + d1 + seg_len)
            if max_allowed_m is not None:
                if upper_bound <= max_allowed_m + _GEOM_EPS:
                    continue
                if _segment_covered_by_single_road_edge(p0, p1, road_poly, max_allowed_m):
                    continue
            elif upper_bound <= worst + _ROAD_CORRIDOR_TOLERANCE_M * 0.5:
                continue
            if seg_len <= _ROAD_CORRIDOR_TOLERANCE_M:
                continue
            bisections += 1
            if bisections > _MAX_CORRIDOR_BISECTIONS:
                return (max_allowed_m + 1.0) if max_allowed_m is not None else math.inf
            mid = (0.5 * (p0[0] + p1[0]), 0.5 * (p0[1] + p1[1]))
            dm = _point_to_polyline_distance(mid, road_poly)
            if dm > worst:
                worst = dm
                if max_allowed_m is not None and worst > max_allowed_m + _GEOM_EPS:
                    return worst
            stack.append((p0, d0, mid, dm))
            stack.append((mid, dm, p1, d1))
    return worst


def validate_dispatch_option(
    *,
    mode: str,
    coords_wgs84: Sequence[Sequence[float]],
    legs: Sequence[Mapping[str, Any]],
    crs: str,
    policy: Mapping[str, Any],
    road_statuses: Mapping[str, Any],
    landslide_polygons: Sequence[Mapping[str, Any]],
    grid: ElevationGrid | None,
    road_geometries: Mapping[str, Any] | None = None,
    require_road_geometry: bool = False,
    base_point_wgs84: Sequence[float] | None = None,
    target_point_wgs84: Sequence[float] | None = None,
    active_route_coords_wgs84: Sequence[Sequence[float]] | None = None,
    direction: str = "outbound",
    check_start_anchor: bool = True,
) -> SafetyValidationResult:
    """Validate a candidate dispatch route in projected metric CRS coordinates.

    Fail-closed checks cover CRS, polyline coordinates, leg continuity, road status,
    road-network geometry alignment, base/target endpoint direction anchors,
    vehicle passability, landslide polygon/buffer clearance in metres, and DEM
    NoData / slope angle limits on terrain legs.
    """
    try:
        norm_crs = normalize_projected_crs(crs)
    except ValidationError as exc:
        return SafetyValidationResult(ok=False, reason=str(exc))

    if mode not in _VALID_MODES:
        return SafetyValidationResult(ok=False, reason=f"unsupported dispatch mode: {mode!r}")

    if direction not in _VALID_DIRECTIONS:
        return SafetyValidationResult(ok=False, reason=f"unsupported dispatch direction: {direction!r}")

    if not isinstance(policy, Mapping):
        return SafetyValidationResult(ok=False, reason="safety policy must be a mapping")

    raw_buffer = policy["reportedLandslideBufferM"] if "reportedLandslideBufferM" in policy else DEFAULT_LANDSLIDE_BUFFER_M
    if not _is_finite_num(raw_buffer) or float(raw_buffer) < 0.0:
        return SafetyValidationResult(ok=False, reason="invalid policy reportedLandslideBufferM")
    default_buffer_m = float(raw_buffer)

    raw_max_slope = (
        policy["maxSafeDemSlopeDeg"] if "maxSafeDemSlopeDeg" in policy else DEFAULT_MAX_SAFE_DEM_SLOPE_DEG
    )
    if not _is_finite_num(raw_max_slope) or not (0.0 < float(raw_max_slope) < 90.0):
        return SafetyValidationResult(ok=False, reason="invalid policy maxSafeDemSlopeDeg")
    max_safe_slope_deg = float(raw_max_slope)

    raw_max_road_dev = policy["maxRoadDeviationM"] if "maxRoadDeviationM" in policy else DEFAULT_MAX_ROAD_DEVIATION_M
    if not _is_finite_num(raw_max_road_dev) or float(raw_max_road_dev) <= 0.0:
        return SafetyValidationResult(ok=False, reason="invalid policy maxRoadDeviationM")
    max_road_deviation_m = float(raw_max_road_dev)

    raw_max_anchor = policy["maxEndpointAnchorM"] if "maxEndpointAnchorM" in policy else DEFAULT_MAX_ENDPOINT_ANCHOR_M
    if not _is_finite_num(raw_max_anchor) or float(raw_max_anchor) <= 0.0:
        return SafetyValidationResult(ok=False, reason="invalid policy maxEndpointAnchorM")
    max_endpoint_anchor_m = float(raw_max_anchor)

    if len(coords_wgs84) < 2:
        return SafetyValidationResult(ok=False, reason="route polyline must have at least 2 coordinates")

    projected_coords: list[Point2D] = []
    for pos in coords_wgs84:
        if not isinstance(pos, Sequence) or isinstance(pos, (str, bytes)) or len(pos) < 2:
            return SafetyValidationResult(ok=False, reason="route coordinates must be [lon, lat] pairs")
        try:
            projected_coords.append(project_to_crs(pos[0], pos[1], norm_crs))
        except ValidationError as exc:
            return SafetyValidationResult(ok=False, reason=str(exc))

    sorted_legs, leg_error = _normalize_legs(legs, len(projected_coords))
    if leg_error is not None or sorted_legs is None:
        return SafetyValidationResult(ok=False, reason=leg_error or "invalid route legs")

    # Base & target endpoint anchor verification according to travel direction
    if base_point_wgs84 is not None:
        if (
            not isinstance(base_point_wgs84, Sequence)
            or isinstance(base_point_wgs84, (str, bytes))
            or len(base_point_wgs84) < 2
        ):
            return SafetyValidationResult(ok=False, reason="response base geometry is invalid")
        try:
            base_pt = project_to_crs(base_point_wgs84[0], base_point_wgs84[1], norm_crs)
        except ValidationError as exc:
            return SafetyValidationResult(ok=False, reason=f"invalid base coordinates: {exc}")
        if direction == "outbound" and check_start_anchor:
            start_dist = math.hypot(projected_coords[0][0] - base_pt[0], projected_coords[0][1] - base_pt[1])
            if start_dist > max_endpoint_anchor_m + _GEOM_EPS:
                return SafetyValidationResult(
                    ok=False,
                    reason=(
                        f"outbound route start is {start_dist:.1f} m from response base "
                        f"(limit {max_endpoint_anchor_m:.1f} m)"
                    ),
                    metrics={"crs": norm_crs, "baseAnchorDistanceM": round(start_dist, 3)},
                )
        elif direction == "return":
            end_dist = math.hypot(projected_coords[-1][0] - base_pt[0], projected_coords[-1][1] - base_pt[1])
            if end_dist > max_endpoint_anchor_m + _GEOM_EPS:
                return SafetyValidationResult(
                    ok=False,
                    reason=(
                        f"return route end is {end_dist:.1f} m from response base "
                        f"(limit {max_endpoint_anchor_m:.1f} m)"
                    ),
                    metrics={"crs": norm_crs, "baseAnchorDistanceM": round(end_dist, 3)},
                )

    if target_point_wgs84 is not None:
        if (
            not isinstance(target_point_wgs84, Sequence)
            or isinstance(target_point_wgs84, (str, bytes))
            or len(target_point_wgs84) < 2
        ):
            return SafetyValidationResult(ok=False, reason="target geometry is invalid")
        try:
            target_pt = project_to_crs(target_point_wgs84[0], target_point_wgs84[1], norm_crs)
        except ValidationError as exc:
            return SafetyValidationResult(ok=False, reason=f"invalid target coordinates: {exc}")
        if direction == "outbound":
            end_target_dist = math.hypot(
                projected_coords[-1][0] - target_pt[0], projected_coords[-1][1] - target_pt[1]
            )
            if end_target_dist > max_endpoint_anchor_m + _GEOM_EPS:
                return SafetyValidationResult(
                    ok=False,
                    reason=(
                        f"outbound route end is {end_target_dist:.1f} m from target "
                        f"(limit {max_endpoint_anchor_m:.1f} m)"
                    ),
                    metrics={"crs": norm_crs, "targetAnchorDistanceM": round(end_target_dist, 3)},
                )
        elif direction == "return" and check_start_anchor:
            start_target_dist = math.hypot(
                projected_coords[0][0] - target_pt[0], projected_coords[0][1] - target_pt[1]
            )
            if start_target_dist > max_endpoint_anchor_m + _GEOM_EPS:
                return SafetyValidationResult(
                    ok=False,
                    reason=(
                        f"return route start is {start_target_dist:.1f} m from target "
                        f"(limit {max_endpoint_anchor_m:.1f} m)"
                    ),
                    metrics={"crs": norm_crs, "targetAnchorDistanceM": round(start_target_dist, 3)},
                )

    if direction == "return" and not check_start_anchor:
        if active_route_coords_wgs84 is None:
            return SafetyValidationResult(
                ok=False,
                reason="return route start verification requires either target anchor or active assigned route corridor",
            )
        if len(active_route_coords_wgs84) < 2:
            return SafetyValidationResult(
                ok=False,
                reason="active route geometry is invalid for return start verification",
            )
        active_poly: list[Point2D] = []
        for pos in active_route_coords_wgs84:
            if not isinstance(pos, Sequence) or isinstance(pos, (str, bytes)) or len(pos) < 2:
                return SafetyValidationResult(
                    ok=False,
                    reason="active route coordinates must be [lon, lat] pairs",
                )
            try:
                active_poly.append(project_to_crs(pos[0], pos[1], norm_crs))
            except ValidationError as exc:
                return SafetyValidationResult(ok=False, reason=f"invalid active route coordinates: {exc}")
        corridor_dist = _point_to_polyline_distance(projected_coords[0], active_poly)
        if corridor_dist > max_endpoint_anchor_m + _GEOM_EPS:
            return SafetyValidationResult(
                ok=False,
                reason=(
                    f"return route start is {corridor_dist:.1f} m from active assigned route "
                    f"(limit {max_endpoint_anchor_m:.1f} m)"
                ),
                metrics={"crs": norm_crs, "activeRouteAnchorDistanceM": round(corridor_dist, 3)},
            )

    # Leg mode & road checks
    has_terrain_leg = False
    total_distance_m = 0.0
    terrain_distance_m = 0.0
    road_distance_m = 0.0

    for leg in sorted_legs:
        leg_dist = sum(
            math.hypot(
                projected_coords[i + 1][0] - projected_coords[i][0],
                projected_coords[i + 1][1] - projected_coords[i][1],
            )
            for i in range(leg["fromIndex"], leg["toIndex"])
        )
        total_distance_m += leg_dist
        if leg["kind"] == "terrain":
            has_terrain_leg = True
            terrain_distance_m += leg_dist
            if mode == "vehicle":
                return SafetyValidationResult(
                    ok=False,
                    reason="vehicle mode is forbidden on terrain legs",
                    metrics={"crs": norm_crs, "legSequenceNo": leg["sequenceNo"]},
                )
        else:
            road_distance_m += leg_dist
            road_id = leg["roadId"]
            if not road_id or road_id not in road_statuses:
                return SafetyValidationResult(
                    ok=False,
                    reason=f"road segment {road_id!r} is missing from road statuses",
                    metrics={"crs": norm_crs, "roadId": road_id},
                )
            road_status, passability = _parse_road_status(road_statuses[road_id])
            if road_status == "blocked":
                return SafetyValidationResult(
                    ok=False,
                    reason=f"road segment {road_id!r} is blocked",
                    metrics={"crs": norm_crs, "roadId": road_id, "roadStatus": road_status},
                )
            if road_status == "uncertain":
                return SafetyValidationResult(
                    ok=False,
                    reason=f"road segment {road_id!r} status is 'uncertain' and must be verified 'open' before dispatch",
                    metrics={"crs": norm_crs, "roadId": road_id, "roadStatus": road_status},
                )
            if road_status not in _VALID_OPEN_ROAD_STATUSES:
                return SafetyValidationResult(
                    ok=False,
                    reason=f"road segment {road_id!r} has invalid status {road_status!r}",
                    metrics={"crs": norm_crs, "roadId": road_id, "roadStatus": road_status},
                )
            if mode == "vehicle" and passability is not None and passability not in _VEHICLE_PASSABLE_VALUES:
                return SafetyValidationResult(
                    ok=False,
                    reason=(
                        f"road segment {road_id!r} is not passable for vehicle mode "
                        f"(vehiclePassable={passability!r})"
                    ),
                    metrics={"crs": norm_crs, "roadId": road_id, "vehiclePassable": passability},
                )
            if require_road_geometry or road_geometries is not None:
                raw_road_geom = road_geometries.get(road_id) if road_geometries is not None else None
                if raw_road_geom is None:
                    return SafetyValidationResult(
                        ok=False,
                        reason=f"road segment {road_id!r} geometry is missing for verification",
                        metrics={"crs": norm_crs, "roadId": road_id},
                    )
                try:
                    road_poly = _project_linestring(raw_road_geom, norm_crs)
                except ValidationError as exc:
                    return SafetyValidationResult(
                        ok=False,
                        reason=f"road segment {road_id!r} geometry is invalid: {exc}",
                        metrics={"crs": norm_crs, "roadId": road_id},
                    )
                leg_pts = projected_coords[leg["fromIndex"] : leg["toIndex"] + 1]
                deviation_m = _max_leg_deviation_from_road(
                    leg_pts, road_poly, max_allowed_m=max_road_deviation_m
                )
                if deviation_m > max_road_deviation_m + _GEOM_EPS:
                    return SafetyValidationResult(
                        ok=False,
                        reason=(
                            f"road leg {leg['sequenceNo']} deviates {deviation_m:.1f} m from road segment "
                            f"{road_id!r} (limit {max_road_deviation_m:.1f} m)"
                        ),
                        metrics={
                            "crs": norm_crs,
                            "roadId": road_id,
                            "legSequenceNo": leg["sequenceNo"],
                            "roadDeviationM": round(deviation_m, 3),
                            "maxRoadDeviationM": max_road_deviation_m,
                        },
                    )

    if total_distance_m <= 1e-3:
        return SafetyValidationResult(
            ok=False,
            reason="route polyline must have non-zero length",
            metrics={"crs": norm_crs},
        )

    # Project landslide polygons & check segment/endpoint clearance in metres
    projected_hazards: list[tuple[ProjectedPolygon, float]] = []
    for entry in landslide_polygons:
        try:
            polys, custom_buf = _extract_projected_polygons(entry, norm_crs)
        except ValidationError as exc:
            return SafetyValidationResult(ok=False, reason=f"invalid landslide polygon: {exc}")
        buf_m = default_buffer_m if custom_buf is None else max(default_buffer_m, custom_buf)
        for poly in polys:
            projected_hazards.append((poly, buf_m))

    min_clearance_m: float | None = None
    if projected_hazards:
        min_clearance_m = math.inf
        for i in range(len(projected_coords) - 1):
            a = projected_coords[i]
            b = projected_coords[i + 1]
            seg_min_x = min(a[0], b[0])
            seg_max_x = max(a[0], b[0])
            seg_min_y = min(a[1], b[1])
            seg_max_y = max(a[1], b[1])

            for (exterior, holes, bbox), buf_m in projected_hazards:
                p_min_x, p_min_y, p_max_x, p_max_y = bbox
                if (
                    seg_max_x + buf_m < p_min_x
                    or seg_min_x - buf_m > p_max_x
                    or seg_max_y + buf_m < p_min_y
                    or seg_min_y - buf_m > p_max_y
                ):
                    if min_clearance_m > buf_m:
                        dx_gap = max(0.0, p_min_x - seg_max_x, seg_min_x - p_max_x)
                        dy_gap = max(0.0, p_min_y - seg_max_y, seg_min_y - p_max_y)
                        bbox_dist = math.hypot(dx_gap, dy_gap)
                        if bbox_dist < min_clearance_m:
                            min_clearance_m = bbox_dist
                    continue

                dist_m = _segment_to_polygon_distance(a, b, exterior, holes)
                if dist_m < min_clearance_m:
                    min_clearance_m = dist_m
                if dist_m <= buf_m + _GEOM_EPS:
                    return SafetyValidationResult(
                        ok=False,
                        reason=(
                            f"route violates landslide polygon buffer "
                            f"(clearance {dist_m:.1f} m <= {buf_m:.1f} m)"
                        ),
                        metrics={
                            "crs": norm_crs,
                            "minLandslideClearanceM": round(dist_m, 3),
                            "reportedLandslideBufferM": buf_m,
                        },
                    )

    # Terrain DEM checks
    samples_checked = 0
    max_slope_seen: float | None = None
    min_elev_seen: float | None = None
    max_elev_seen: float | None = None
    leg_metrics: dict[int, dict[str, float]] = {}

    if has_terrain_leg:
        if grid is None:
            return SafetyValidationResult(
                ok=False,
                reason="terrain grid is required to validate terrain legs",
                metrics={"crs": norm_crs},
            )
        if grid.crs != norm_crs:
            return SafetyValidationResult(
                ok=False,
                reason=f"terrain grid CRS {grid.crs} does not match route CRS {norm_crs}",
                metrics={"crs": norm_crs, "gridCrs": grid.crs},
            )

        sample_step_m = max(0.5, grid.cell_spacing_m * 0.5)
        max_slope_seen = 0.0
        min_elev_seen = math.inf
        max_elev_seen = -math.inf

        for leg in sorted_legs:
            if leg["kind"] != "terrain":
                continue
            leg_length_m = 0.0
            leg_ascent_m = 0.0
            leg_descent_m = 0.0
            leg_max_grade = 0.0
            leg_hazard_length_m = 0.0
            leg_max_slope_deg = 0.0
            for idx in range(leg["fromIndex"], leg["toIndex"]):
                p0 = projected_coords[idx]
                p1 = projected_coords[idx + 1]
                seg_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
                leg_length_m += seg_len
                steps = max(1, math.ceil(seg_len / sample_step_m))
                step_len = seg_len / steps
                prev_elev: float | None = None
                prev_slope_deg: float | None = None
                for step in range(steps + 1):
                    t = step / steps
                    sx = p0[0] + t * (p1[0] - p0[0])
                    sy = p0[1] + t * (p1[1] - p0[1])
                    elev, slope_deg = grid.sample_elevation_and_slope_deg(sx, sy)
                    samples_checked += 1
                    if elev is None or slope_deg is None:
                        return SafetyValidationResult(
                            ok=False,
                            reason="terrain leg hits DEM NoData or out-of-bounds cell",
                            metrics={
                                "crs": norm_crs,
                                "samplesChecked": samples_checked,
                                "legSequenceNo": leg["sequenceNo"],
                            },
                        )
                    if elev < min_elev_seen:
                        min_elev_seen = elev
                    if elev > max_elev_seen:
                        max_elev_seen = elev
                    if slope_deg > max_slope_seen:
                        max_slope_seen = slope_deg
                    if slope_deg > leg_max_slope_deg:
                        leg_max_slope_deg = slope_deg
                    if prev_elev is not None and step_len > 0.0:
                        dz = elev - prev_elev
                        if dz > 0.0:
                            leg_ascent_m += dz
                        elif dz < 0.0:
                            leg_descent_m += -dz
                        grade = abs(dz) / step_len
                        if grade > leg_max_grade:
                            leg_max_grade = grade
                        if prev_slope_deg is not None and (
                            slope_deg > max_safe_slope_deg or prev_slope_deg > max_safe_slope_deg
                        ):
                            leg_hazard_length_m += step_len
                    prev_elev = elev
                    prev_slope_deg = slope_deg
                    if slope_deg > max_safe_slope_deg:
                        return SafetyValidationResult(
                            ok=False,
                            reason=(
                                f"terrain slope {slope_deg:.1f} deg exceeds policy limit "
                                f"{max_safe_slope_deg:.1f} deg"
                            ),
                            metrics={
                                "crs": norm_crs,
                                "samplesChecked": samples_checked,
                                "maxSlopeDeg": round(slope_deg, 3),
                                "maxSafeDemSlopeDeg": max_safe_slope_deg,
                                "legSequenceNo": leg["sequenceNo"],
                            },
                        )
            leg_metrics[int(leg["sequenceNo"])] = {
                "lengthM": round(leg_length_m, 3),
                "ascentM": round(leg_ascent_m, 3),
                "descentM": round(leg_descent_m, 3),
                "maxGrade": round(leg_max_grade, 6),
                "hazardLengthM": round(leg_hazard_length_m, 3),
                "maxSlopeDeg": round(leg_max_slope_deg, 3),
            }

    metrics: dict[str, Any] = {
        "crs": norm_crs,
        "totalDistanceM": round(total_distance_m, 3),
        "terrainDistanceM": round(terrain_distance_m, 3),
        "roadDistanceM": round(road_distance_m, 3),
        "legCount": len(sorted_legs),
        "samplesChecked": samples_checked,
        "maxSlopeDeg": round(max_slope_seen, 3) if max_slope_seen is not None else None,
        "minElevationM": round(min_elev_seen, 3) if min_elev_seen is not None else None,
        "maxElevationM": round(max_elev_seen, 3) if max_elev_seen is not None else None,
        "minLandslideClearanceM": (
            round(min_clearance_m, 3)
            if min_clearance_m is not None and math.isfinite(min_clearance_m)
            else None
        ),
        "reportedLandslideBufferM": default_buffer_m,
        "maxSafeDemSlopeDeg": max_safe_slope_deg,
    }
    return SafetyValidationResult(ok=True, reason="ok", metrics=metrics, legMetrics=leg_metrics)
