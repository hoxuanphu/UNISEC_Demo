from __future__ import annotations

import json
import struct
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from services.api.geo.projection import project_to_crs, project_to_wgs84
from services.api.geo.safety import validate_dispatch_option
from services.api.geo.terrain_grid import (
    ElevationGrid,
    clear_elevation_grid_cache,
    load_elevation_grid_cached,
)
from services.api.services import gis as gis_service
from services.api.services import hazards as hazards_service
from services.api.storage.base import ValidationError
from services.api.storage.sqlite.store import SqliteStorageBackend

_REPO_ROOT = Path(__file__).resolve().parents[3]
_CHE_TAO_META = _REPO_ROOT / "DEM_to_3D" / "viewer" / "public" / "terrain" / "che_tao_v2_tex.terrain.json"
_CHE_TAO_GRID = _REPO_ROOT / "DEM_to_3D" / "viewer" / "public" / "terrain" / "che_tao_v2_tex.grid.bin"


def test_projection_supports_utm48_and_utm49():
    x49, y49 = project_to_crs(111.0, 18.5, "EPSG:32649")
    assert abs(x49 - 500_000.0) < 1.0
    lon, lat = project_to_wgs84(x49, y49, "EPSG:32649")
    assert abs(lon - 111.0) < 1e-6 and abs(lat - 18.5) < 1e-6

    x48, y48 = project_to_crs(105.0, 21.74, "EPSG:32648")
    assert abs(x48 - 500_000.0) < 1.0
    lon48, lat48 = project_to_wgs84(x48, y48, "EPSG:32648")
    assert abs(lon48 - 105.0) < 1e-6 and abs(lat48 - 21.74) < 1e-6


def test_projection_rejects_web_mercator_and_invalid_inputs():
    with pytest.raises(ValidationError):
        project_to_crs(104.04, 21.74, "EPSG:3857")
    with pytest.raises(ValidationError):
        project_to_wgs84(11580000.0, 2480000.0, "EPSG:3857")
    with pytest.raises(ValidationError):
        project_to_crs(104.04, 21.74, "EPSG:4326")
    with pytest.raises(ValidationError):
        project_to_crs(float("nan"), 21.74, "EPSG:32648")
    with pytest.raises(ValidationError):
        project_to_crs(104.04, 95.0, "EPSG:32648")
    with pytest.raises(ValidationError):
        project_to_wgs84(float("inf"), 2400000.0, "EPSG:32648")


def test_dem_grid_rejects_nodata_steep_slope_vehicle_on_terrain_and_blocked_road(tmp_path: Path):
    # 3x3 float32 grid at 10m spacing: cell (2,2) is NoData (-9999), row 1 rises steeply (+20m per 10m -> >60 deg)
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 3,
        "height": 3,
        "bounds": {"minX": 400000.0, "maxX": 400020.0, "minY": 2400000.0, "maxY": 2400020.0},
        "noData": -9999.0,
    }
    vals = [100.0, 100.0, 100.0, 100.0, 120.0, 120.0, 100.0, 120.0, -9999.0]
    (tmp_path / "t.terrain.json").write_text(json.dumps(meta))
    (tmp_path / "t.grid.bin").write_bytes(struct.pack("<9f", *vals))
    grid = ElevationGrid.from_files(tmp_path / "t.terrain.json", tmp_path / "t.grid.bin")
    policy = {"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0}

    # Vehicle on terrain leg -> rejected
    res_veh = validate_dispatch_option(
        mode="vehicle",
        coords_wgs84=[project_to_wgs84(400002, 2400002, "EPSG:32648"), project_to_wgs84(400008, 2400002, "EPSG:32648")],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_veh.ok and "vehicle" in res_veh.reason

    # Foot across steep slope / NoData -> rejected
    res_steep = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[project_to_wgs84(400005, 2400005, "EPSG:32648"), project_to_wgs84(400018, 2400018, "EPSG:32648")],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_steep.ok

    # Explicit NoData corner returns (None, None), out-of-bounds returns (None, None)
    assert grid.sample_elevation_and_slope_deg(400020.0, 2400000.0) == (None, None)
    assert grid.sample_elevation_and_slope_deg(399999.0, 2400005.0) == (None, None)

    # Blocked road leg -> rejected
    res_road = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[project_to_wgs84(400002, 2400002, "EPSG:32648"), project_to_wgs84(400008, 2400002, "EPSG:32648")],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R-blocked", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R-blocked": "blocked"},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_road.ok and "blocked" in res_road.reason


def test_real_che_tao_terrain_grid_loading_and_caching(tmp_path: Path):
    clear_elevation_grid_cache()
    grid_a = load_elevation_grid_cached(_CHE_TAO_META, _CHE_TAO_GRID)
    grid_b = load_elevation_grid_cached(_CHE_TAO_META, _CHE_TAO_GRID)
    assert grid_a is grid_b
    assert grid_a.crs == "EPSG:32648"
    assert (grid_a.rows, grid_a.cols) == (502, 840)

    meta = json.loads(_CHE_TAO_META.read_text(encoding="utf-8"))
    origin_x = meta["world_origin"]["x"]
    origin_y = meta["world_origin"]["y"]
    elev, slope = grid_a.sample_elevation_and_slope_deg(origin_x, origin_y)
    assert elev is not None and 88.0 <= elev <= 2501.0
    assert slope is not None and 0.0 <= slope < 90.0

    # Out-of-bounds fails closed
    assert grid_a.sample_elevation_and_slope_deg(origin_x - 100_000.0, origin_y) == (None, None)

    # Truncated grid rejected
    bad_bin = tmp_path / "bad.grid.bin"
    bad_bin.write_bytes(b"\x00" * 16)
    with pytest.raises(ValidationError):
        ElevationGrid.from_files(_CHE_TAO_META, bad_bin)

    # Web Mercator terrain metadata rejected
    bad_meta = dict(meta)
    bad_meta["crs"] = {"authority": "EPSG", "code": 3857, "linear_unit": "metre"}
    bad_meta_path = tmp_path / "bad.terrain.json"
    bad_meta_path.write_text(json.dumps(bad_meta), encoding="utf-8")
    with pytest.raises(ValidationError):
        ElevationGrid.from_files(bad_meta_path, _CHE_TAO_GRID)


def test_safety_validator_legs_crs_passability_and_projected_landslide_buffer(tmp_path: Path):
    # Flat 4x4 grid at 100m spacing (safe 0 deg slope everywhere)
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 4,
        "height": 4,
        "bounds": {"minX": 400000.0, "maxX": 400300.0, "minY": 2400000.0, "maxY": 2400300.0},
        "noData": -9999.0,
    }
    vals = [100.0] * 16
    (tmp_path / "flat.terrain.json").write_text(json.dumps(meta))
    (tmp_path / "flat.grid.bin").write_bytes(struct.pack("<16f", *vals))
    grid = ElevationGrid.from_files(tmp_path / "flat.terrain.json", tmp_path / "flat.grid.bin")
    policy = {"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0}

    p0 = project_to_wgs84(400020.0, 2400050.0, "EPSG:32648")
    p1 = project_to_wgs84(400120.0, 2400050.0, "EPSG:32648")
    p2 = project_to_wgs84(400220.0, 2400050.0, "EPSG:32648")

    # Web Mercator CRS rejected
    res_3857 = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:3857",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_3857.ok and "3857" in res_3857.reason

    # Discontinuous legs (gap) and overlapping legs rejected
    res_gap = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1, p2],
        legs=[
            {"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1},
            {"sequenceNo": 1, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 2},
        ],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_gap.ok

    res_missing_tail = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1, p2],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_missing_tail.ok

    # Missing road ID fails closed
    res_missing_road = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R-unknown", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_missing_road.ok

    # Vehicle mode rejects road whose passability is 'foot'
    res_pass = validate_dispatch_option(
        mode="vehicle",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": {"status": "open", "vehiclePassable": "foot"}},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_pass.ok and "vehicle" in res_pass.reason

    # Missing terrain grid on terrain leg fails closed
    res_no_grid = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[],
        grid=None,
    )
    assert not res_no_grid.ok and "grid" in res_no_grid.reason.lower()

    # Landslide polygon 30m north of route (inside 55m buffer in projected UTM meters) -> rejected
    def _rect_poly(x0: float, y0: float, x1: float, y1: float) -> dict:
        corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]
        return {
            "type": "Polygon",
            "coordinates": [[list(project_to_wgs84(x, y, "EPSG:32648")) for x, y in corners]],
        }

    near_poly = _rect_poly(400100.0, 2400080.0, 400140.0, 2400120.0)
    res_buffer = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1, p2],
        legs=[
            {"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1},
            {"sequenceNo": 1, "kind": "terrain", "roadId": None, "fromIndex": 1, "toIndex": 2},
        ],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[near_poly],
        grid=grid,
    )
    assert not res_buffer.ok and "landslide" in res_buffer.reason.lower()

    # Thin polygon crossing strictly between endpoints p0 and p2 -> rejected
    crossing_poly = _rect_poly(400110.0, 2400000.0, 400130.0, 2400100.0)
    res_cross = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p2],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy={"reportedLandslideBufferM": 0.0, "maxSafeDemSlopeDeg": 30.0},
        road_statuses={},
        landslide_polygons=[crossing_poly],
        grid=grid,
    )
    assert not res_cross.ok and "landslide" in res_cross.reason.lower()

    # Polygon 120m north of route (outside 55m buffer) -> safe!
    far_poly = _rect_poly(400100.0, 2400170.0, 400140.0, 2400210.0)
    res_ok = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1, p2],
        legs=[
            {"sequenceNo": 0, "kind": "road", "roadId": "R1", "fromIndex": 0, "toIndex": 1},
            {"sequenceNo": 1, "kind": "terrain", "roadId": None, "fromIndex": 1, "toIndex": 2},
        ],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={"R1": "open"},
        landslide_polygons=[far_poly],
        grid=grid,
    )
    assert res_ok.ok, res_ok.reason
    assert res_ok.metrics["maxSlopeDeg"] == pytest.approx(0.0, abs=1e-6)
    assert res_ok.metrics["minLandslideClearanceM"] > 100.0
    assert res_ok.metrics["samplesChecked"] > 0


def _seed_dispatch_orders(storage: SqliteStorageBackend, seeded_accounts) -> None:
    inc_id = seeded_accounts["incident_id"]
    other_inc_id = seeded_accounts["other_incident_id"]
    now = "2026-09-12T01:00:00Z"

    with storage.write() as tx:
        # Roads in inc_id and other_inc_id
        for road_id, target_inc in (("R-hit", inc_id), ("R-safe", inc_id), ("R-other", other_inc_id)):
            tx.execute(
                """
                INSERT INTO road_segments (
                    id, incident_id, network_version, code, name_i18n, road_class,
                    length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
                )
                VALUES (?, ?, 'v1', ?, '["R","R"]', 'secondary', 200.0,
                        '{"type":"LineString","coordinates":[[104.04,21.74],[104.042,21.74]]}',
                        104.04, 21.74, 104.042, 21.74)
                """,
                (road_id, target_inc, road_id),
            )

        # Extra teams so uq_team_occupied allows multiple active/returning orders
        for tid in ("team-a", "team-b", "team-c", "team-d", "team-e"):
            tx.execute("INSERT INTO rescue_teams (id, code, readiness) VALUES (?, ?, 'ready')", (tid, tid.upper()))

        def _insert_order(
            order_id: str,
            team_id: str,
            status: str,
            phase: str,
            option_id: str | None,
            road_id: str | None,
            geom: dict | str | None,
        ) -> None:
            tx.execute(
                """
                INSERT INTO dispatch_orders (
                    id, incident_id, team_id, revision_id, network_version, version,
                    base_id, target_ref, mode, phase, phase_at, status, hazard_revision,
                    route_label_i18n, chosen_option_id, gap_m, dispatched_at
                )
                VALUES (?, ?, ?, 'rev-che-tao-1', 'v1', 1, 'base-1', 'target-1', 'foot', ?, ?, ?, 1,
                        '["Route","Route"]', NULL, 0.0, ?)
                """,
                (order_id, inc_id, team_id, phase, now, status, now),
            )
            if option_id is not None:
                geom_text = geom if isinstance(geom, str) else json.dumps(geom)
                tx.execute(
                    """
                    INSERT INTO dispatch_options (
                        id, order_id, base_id, mode, is_primary, direction,
                        route_geom_geojson, checked_hazard_revision
                    )
                    VALUES (?, ?, 'base-1', 'foot', 1, 'outbound', ?, 1)
                    """,
                    (option_id, order_id, geom_text),
                )
                if road_id is not None:
                    tx.execute(
                        """
                        INSERT INTO dispatch_route_legs (
                            option_id, sequence_no, kind, road_id, from_index, to_index, terrain_metrics
                        )
                        VALUES (?, 0, 'road', ?, 0, 1, '{}')
                        """,
                        (option_id, road_id),
                    )
                if status != "active" or phase != "pending":
                    tx.execute(
                        "UPDATE dispatch_orders SET chosen_option_id = ? WHERE id = ?",
                        (option_id, order_id),
                    )

        # Active order using R-hit
        _insert_order(
            "ord-hit-active",
            "team-a",
            "active",
            "en_route",
            "opt-hit-active",
            "R-hit",
            {"type": "LineString", "coordinates": [[104.04, 21.74], [104.042, 21.74]]},
        )
        # Returning order with pending (chosen_option_id=NULL) option intersecting landslide bbox
        _insert_order(
            "ord-bbox-ret",
            "team-b",
            "returning",
            "returning",
            "opt-bbox-ret",
            "R-safe",
            {"type": "LineString", "coordinates": [[104.05, 21.75], [104.052, 21.752]]},
        )
        # Active order completely outside R-hit and landslide bbox
        _insert_order(
            "ord-safe-active",
            "team-c",
            "active",
            "en_route",
            "opt-safe-active",
            "R-safe",
            {"type": "LineString", "coordinates": [[104.10, 21.80], [104.105, 21.805]]},
        )
        # Completed order on R-hit must never be suspended
        _insert_order(
            "ord-done",
            "team-d",
            "completed",
            "arrived",
            "opt-done",
            "R-hit",
            {"type": "LineString", "coordinates": [[104.04, 21.74], [104.042, 21.74]]},
        )
        # Active order with unresolvable route (no options at all) -> fail closed
        _insert_order("ord-corrupt", "team-e", "active", "pending", None, None, None)


def test_road_assessment_bumps_hazard_revision_and_suspends_affected_orders(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    _seed_dispatch_orders(storage, seeded_accounts)

    # RBAC & validation
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=res_h,
            json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "none"},
        ).status_code
        == 403
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=team_h,
            json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "none"},
        ).status_code
        == 403
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=other_h,
            json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "none"},
        ).status_code
        == 403
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=coord_h,
            json={"roadId": "R-other", "status": "blocked", "vehiclePassable": "none"},
        ).status_code
        == 403
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=coord_h,
            json={"roadId": "R-nonexistent", "status": "blocked", "vehiclePassable": "none"},
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=coord_h,
            json={"roadId": "R-hit", "status": "destroyed", "vehiclePassable": "none"},
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/road-assessments",
            headers=coord_h,
            json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "tank"},
        ).status_code
        == 422
    )

    resp = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "none", "note": "Fresh rockfall"},
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["roadId"] == "R-hit"
    assert body["status"] == "blocked"
    assert body["vehiclePassable"] == "none"
    assert body["hazardRevision"] == 2
    assert set(body["suspendedOrderIds"]) == {"ord-hit-active", "ord-corrupt"}

    with storage.read() as tx:
        assert tx.fetchone("SELECT hazard_revision FROM incidents WHERE id = ?", (inc_id,))["hazard_revision"] == 2
        statuses = {
            r["id"]: (r["status"], r["phase"], int(r["version"]))
            for r in tx.fetchall("SELECT id, status, phase, version FROM dispatch_orders WHERE incident_id = ?", (inc_id,))
        }
        assert statuses["ord-hit-active"] == ("suspended", "en_route", 2)
        assert statuses["ord-corrupt"] == ("suspended", "pending", 2)
        assert statuses["ord-bbox-ret"] == ("returning", "returning", 1)
        assert statuses["ord-safe-active"] == ("active", "en_route", 1)
        assert statuses["ord-done"] == ("completed", "arrived", 1)

        ev = tx.fetchone(
            "SELECT event_type, order_version, from_phase, to_phase FROM dispatch_events WHERE order_id = 'ord-hit-active'"
        )
        assert ev is not None
        assert ev["event_type"] == "suspended"
        assert int(ev["order_version"]) == 2
        assert ev["from_phase"] == "en_route" and ev["to_phase"] == "en_route"

        outbox = tx.fetchall(
            "SELECT cursor, event_type FROM outbox_events WHERE incident_id = ? ORDER BY cursor ASC",
            (inc_id,),
        )
        cursors = [int(r["cursor"]) for r in outbox]
        assert cursors == list(range(1, len(cursors) + 1))
        types = [r["event_type"] for r in outbox]
        assert types.count("dispatch.suspended") == 2
        assert types[-1] == "hazard.updated"


def test_confirmed_landslide_and_indeterminate_scope_suspend_orders(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    assert gis_service.on_confirmed_landslide_change is hazards_service.apply_confirmed_hazard_change
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    _seed_dispatch_orders(storage, seeded_accounts)

    # Unreviewed landslide does NOT bump hazard_revision or suspend any order
    unrev_poly = {
        "type": "Polygon",
        "coordinates": [[[104.0505, 21.7505], [104.0515, 21.7505], [104.0515, 21.7515], [104.0505, 21.7505]]],
    }
    unrev = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "DraftLS", "state": "potential", "part": "source", "geom": unrev_poly},
    )
    assert unrev.status_code == 201
    with storage.read() as tx:
        assert tx.fetchone("SELECT hazard_revision FROM incidents WHERE id = ?", (inc_id,))["hazard_revision"] == 1

    # Promote to reviewed -> fires apply_confirmed_hazard_change in same transaction, suspends ord-bbox-ret & ord-corrupt
    promoted = api_client.patch(
        f"/api/v1/landslides/{unrev.json()['id']}",
        headers=coord_h,
        json={"reviewStatus": "reviewed", "ifVersion": 1},
    )
    assert promoted.status_code == 200
    with storage.read() as tx:
        assert tx.fetchone("SELECT hazard_revision FROM incidents WHERE id = ?", (inc_id,))["hazard_revision"] == 2
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-bbox-ret'")["status"] == "suspended"
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-corrupt'")["status"] == "suspended"
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-safe-active'")["status"] == "active"

    # Indeterminate-scope call suspends ALL remaining active/returning orders
    with storage.write() as tx:
        res = hazards_service.apply_confirmed_hazard_change(
            tx,
            inc_id,
            affected_road_ids=None,
            affected_landslide_bbox=None,
            reason="global_network_rebaseline",
            actor_id=seeded_accounts["coordinator"]["id"],
        )
    assert res.hazard_revision == 3
    assert set(res.suspended_order_ids) == {"ord-hit-active", "ord-safe-active"}
    with storage.read() as tx:
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-safe-active'")["status"] == "suspended"
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-done'")["status"] == "completed"


def test_terrain_leg_nodata_only_flat_grid_rejected(tmp_path: Path):
    # Completely flat 3x3 grid (0 deg slope on all valid cells) with only cell (2,2) as NoData (-9999)
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 3,
        "height": 3,
        "bounds": {"minX": 400000.0, "maxX": 400020.0, "minY": 2400000.0, "maxY": 2400020.0},
        "noData": -9999.0,
    }
    vals = [100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, -9999.0]
    (tmp_path / "flat_nd.terrain.json").write_text(json.dumps(meta))
    (tmp_path / "flat_nd.grid.bin").write_bytes(struct.pack("<9f", *vals))
    grid = ElevationGrid.from_files(tmp_path / "flat_nd.terrain.json", tmp_path / "flat_nd.grid.bin")
    policy = {"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0}

    # Valid flat region passes with 0 deg slope
    res_flat = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[
            project_to_wgs84(400002.0, 2400018.0, "EPSG:32648"),
            project_to_wgs84(400008.0, 2400018.0, "EPSG:32648"),
        ],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[],
        grid=grid,
    )
    assert res_flat.ok, res_flat.reason
    assert res_flat.metrics["maxSlopeDeg"] == pytest.approx(0.0, abs=1e-6)

    # Terrain leg touching the NoData stencil (flat terrain, zero slope) is rejected for NoData
    res_nd = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[
            project_to_wgs84(400005.0, 2400015.0, "EPSG:32648"),
            project_to_wgs84(400015.0, 2400005.0, "EPSG:32648"),
        ],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[],
        grid=grid,
    )
    assert not res_nd.ok and "nodata" in res_nd.reason.lower()


def test_per_polygon_buffer_cannot_shrink_policy_buffer(tmp_path: Path):
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 4,
        "height": 4,
        "bounds": {"minX": 400000.0, "maxX": 400300.0, "minY": 2400000.0, "maxY": 2400300.0},
        "noData": -9999.0,
    }
    (tmp_path / "buf.terrain.json").write_text(json.dumps(meta))
    (tmp_path / "buf.grid.bin").write_bytes(struct.pack("<16f", *([100.0] * 16)))
    grid = ElevationGrid.from_files(tmp_path / "buf.terrain.json", tmp_path / "buf.grid.bin")
    policy = {"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0}

    p0 = project_to_wgs84(400020.0, 2400050.0, "EPSG:32648")
    p1 = project_to_wgs84(400220.0, 2400050.0, "EPSG:32648")

    def _rect(x0: float, y0: float, x1: float, y1: float, buffer_m: float | None = None) -> dict:
        corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]
        entry: dict = {
            "geom": {
                "type": "Polygon",
                "coordinates": [[list(project_to_wgs84(x, y, "EPSG:32648")) for x, y in corners]],
            }
        }
        if buffer_m is not None:
            entry["bufferM"] = buffer_m
        return entry

    # Polygon 30 m from route with bufferM=0 MUST still enforce the 55 m policy floor
    near_zero_buf = _rect(400100.0, 2400080.0, 400140.0, 2400120.0, buffer_m=0.0)
    res_shrunk = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[near_zero_buf],
        grid=grid,
    )
    assert not res_shrunk.ok and "buffer" in res_shrunk.reason.lower()

    # Polygon 120 m from route passes with bufferM=0, but fails when widened to bufferM=150
    far_zero = _rect(400100.0, 2400170.0, 400140.0, 2400210.0, buffer_m=0.0)
    assert validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[far_zero],
        grid=grid,
    ).ok

    far_wide = _rect(400100.0, 2400170.0, 400140.0, 2400210.0, buffer_m=150.0)
    res_wide = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p0, p1],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy=policy,
        road_statuses={},
        landslide_polygons=[far_wide],
        grid=grid,
    )
    assert not res_wide.ok and "buffer" in res_wide.reason.lower()


def test_hazard_projected_bbox_check_and_out_of_range_bbox_fails_closed(
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    actor_id = seeded_accounts["coordinator"]["id"]
    now = "2026-09-12T01:00:00Z"

    # Seed two active orders positioned cleanly in EPSG:32648 metres:
    # - ord-near: line at y=2400050 (35m south of bbox at y=2400085..2400120 -> INSIDE 55m buffer)
    # - ord-far:  line at y=2400250 (130m north of bbox -> OUTSIDE 55m buffer)
    near_line = {
        "type": "LineString",
        "coordinates": [
            list(project_to_wgs84(400100.0, 2400050.0, "EPSG:32648")),
            list(project_to_wgs84(400200.0, 2400050.0, "EPSG:32648")),
        ],
    }
    far_line = {
        "type": "LineString",
        "coordinates": [
            list(project_to_wgs84(400100.0, 2400250.0, "EPSG:32648")),
            list(project_to_wgs84(400200.0, 2400250.0, "EPSG:32648")),
        ],
    }
    with storage.write() as tx:
        for order_id, team_id, line in (
            ("ord-near", "team-near", near_line),
            ("ord-far", "team-far", far_line),
        ):
            tx.execute("INSERT INTO rescue_teams (id, code, readiness) VALUES (?, ?, 'ready')", (team_id, team_id.upper()))
            tx.execute(
                """
                INSERT INTO dispatch_orders (
                    id, incident_id, team_id, revision_id, network_version, version,
                    base_id, target_ref, mode, phase, phase_at, status, hazard_revision,
                    route_label_i18n, chosen_option_id, gap_m, dispatched_at
                )
                VALUES (?, ?, ?, 'rev-che-tao-1', 'v1', 1, 'base-1', 'target-1', 'foot', 'en_route', ?, 'active', 1,
                        '["Route","Route"]', NULL, 0.0, ?)
                """,
                (order_id, inc_id, team_id, now, now),
            )
            opt_id = f"opt-{order_id}"
            tx.execute(
                """
                INSERT INTO dispatch_options (
                    id, order_id, base_id, mode, is_primary, direction,
                    route_geom_geojson, checked_hazard_revision
                )
                VALUES (?, ?, 'base-1', 'foot', 1, 'outbound', ?, 1)
                """,
                (opt_id, order_id, json.dumps(line)),
            )
            tx.execute(
                "UPDATE dispatch_orders SET chosen_option_id = ? WHERE id = ?",
                (opt_id, order_id),
            )

    sw = project_to_wgs84(400120.0, 2400085.0, "EPSG:32648")
    ne = project_to_wgs84(400180.0, 2400120.0, "EPSG:32648")
    with storage.write() as tx:
        res_scoped = hazards_service.apply_confirmed_hazard_change(
            tx,
            inc_id,
            affected_road_ids=set(),
            affected_landslide_bbox=(sw[0], sw[1], ne[0], ne[1]),
            reason="landslide_projected_bbox",
            actor_id=actor_id,
        )
    assert set(res_scoped.suspended_order_ids) == {"ord-near"}
    with storage.read() as tx:
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-near'")["status"] == "suspended"
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-far'")["status"] == "active"

    # Out-of-range projected-metre bbox passed where WGS84 is expected -> fail closed, suspend remaining
    with storage.write() as tx:
        res_oob = hazards_service.apply_confirmed_hazard_change(
            tx,
            inc_id,
            affected_road_ids=set(),
            affected_landslide_bbox=(400000.0, 2400000.0, 400100.0, 2400100.0),
            reason="malformed_projected_bbox",
            actor_id=actor_id,
        )
    assert set(res_oob.suspended_order_ids) == {"ord-far"}
    with storage.read() as tx:
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-far'")["status"] == "suspended"


def test_return_option_intersecting_blocked_road_suspends_order(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    now = "2026-09-12T01:00:00Z"

    _seed_dispatch_orders(storage, seeded_accounts)
    with storage.write() as tx:
        tx.execute("INSERT INTO rescue_teams (id, code, readiness) VALUES ('team-ret-opt', 'RET', 'ready')")
        tx.execute(
            """
            INSERT INTO dispatch_orders (
                id, incident_id, team_id, revision_id, network_version, version,
                base_id, target_ref, mode, phase, phase_at, status, hazard_revision,
                route_label_i18n, chosen_option_id, gap_m, dispatched_at
            )
            VALUES ('ord-ret-opt', ?, 'team-ret-opt', 'rev-che-tao-1', 'v1', 1, 'base-1', 'target-1', 'foot', 'en_route', ?, 'active', 1,
                    '["Route","Route"]', NULL, 0.0, ?)
            """,
            (inc_id, now, now),
        )
        # Chosen outbound option uses R-safe
        tx.execute(
            """
            INSERT INTO dispatch_options (
                id, order_id, base_id, mode, is_primary, direction,
                route_geom_geojson, checked_hazard_revision
            )
            VALUES ('opt-out-safe', 'ord-ret-opt', 'base-1', 'foot', 1, 'outbound',
                    '{"type":"LineString","coordinates":[[104.10,21.80],[104.105,21.805]]}', 1)
            """
        )
        tx.execute(
            """
            INSERT INTO dispatch_route_legs (
                option_id, sequence_no, kind, road_id, from_index, to_index, terrain_metrics
            )
            VALUES ('opt-out-safe', 0, 'road', 'R-safe', 0, 1, '{}')
            """
        )
        # Unchosen return option uses R-hit
        tx.execute(
            """
            INSERT INTO dispatch_options (
                id, order_id, base_id, mode, is_primary, direction,
                route_geom_geojson, checked_hazard_revision
            )
            VALUES ('opt-ret-hit', 'ord-ret-opt', 'base-1', 'foot', 0, 'return',
                    '{"type":"LineString","coordinates":[[104.04,21.74],[104.042,21.74]]}', 1)
            """
        )
        tx.execute(
            """
            INSERT INTO dispatch_route_legs (
                option_id, sequence_no, kind, road_id, from_index, to_index, terrain_metrics
            )
            VALUES ('opt-ret-hit', 0, 'road', 'R-hit', 0, 1, '{}')
            """
        )
        tx.execute("UPDATE dispatch_orders SET chosen_option_id = 'opt-out-safe' WHERE id = 'ord-ret-opt'")

    resp = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "R-hit", "status": "blocked", "vehiclePassable": "none"},
    )
    assert resp.status_code == 201
    suspended = set(resp.json()["suspendedOrderIds"])
    assert "ord-ret-opt" in suspended
    assert "ord-hit-active" in suspended
    assert "ord-corrupt" in suspended
    assert "ord-safe-active" not in suspended
    with storage.read() as tx:
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-ret-opt'")["status"] == "suspended"
        assert tx.fetchone("SELECT status FROM dispatch_orders WHERE id = 'ord-safe-active'")["status"] == "active"


def test_terrain_leg_metrics_persisted_per_leg_in_dispatch_orders(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
    media,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    # 5x5 grid in EPSG:32648 at 10 m spacing centered around road-main's end ([104.043, 21.740]).
    # Profile along X rises 100 -> 102 -> 104 -> 102 -> 100 (grade 0.2, slope ~11.31 deg < 30 deg).
    cx, cy = project_to_crs(104.043, 21.740, "EPSG:32648")
    min_x = cx - 40.0
    max_x = cx
    min_y = cy - 20.0
    max_y = cy + 20.0
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 5,
        "height": 5,
        "bounds": {"minX": min_x, "maxX": max_x, "minY": min_y, "maxY": max_y},
        "noData": -9999.0,
    }
    row_profile = [100.0, 102.0, 104.0, 102.0, 100.0]
    vals = row_profile * 5
    meta_bytes = json.dumps(meta).encode("utf-8")
    grid_bytes = struct.pack("<25f", *vals)
    meta_obj = media.write_object("geo", "che-tao/test/ridge.terrain.json", meta_bytes)
    grid_obj = media.write_object("geo", "che-tao/test/ridge.grid.bin", grid_bytes)
    sw = project_to_wgs84(min_x, min_y, "EPSG:32648")
    ne = project_to_wgs84(max_x, max_y, "EPSG:32648")
    footprint = json.dumps(
        {
            "type": "Polygon",
            "coordinates": [[[sw[0], sw[1]], [ne[0], sw[1]], [ne[0], ne[1]], [sw[0], ne[1]], [sw[0], sw[1]]]],
        }
    )
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO eo_assets (
                id, incident_id, asset_kind, sensor, acquired_at, object_uri, sha256,
                geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES
                ('eo-dem-ridge', ?, 'dem', 'test', '2026-09-12T00:00:00Z', 'che-tao/test/ridge.terrain.json', ?, ?, ?, ?, ?, ?),
                ('eo-grid-ridge', ?, 'grid', 'test', '2026-09-12T00:00:00Z', 'che-tao/test/ridge.grid.bin', ?, ?, ?, ?, ?, ?)
            """,
            (
                inc_id,
                meta_obj.sha256,
                footprint,
                sw[0],
                sw[1],
                ne[0],
                ne[1],
                inc_id,
                grid_obj.sha256,
                footprint,
                sw[0],
                sw[1],
                ne[0],
                ne[1],
            ),
        )
        tx.execute(
            """
            INSERT INTO revision_assets (revision_id, asset_id, content_hash)
            VALUES (?, 'eo-dem-ridge', ?), (?, 'eo-grid-ridge', ?)
            """,
            (seeded_accounts["revision_id"], meta_obj.sha256, seeded_accounts["revision_id"], grid_obj.sha256),
        )

    p_start = list(project_to_wgs84(min_x + 2.0, cy, "EPSG:32648"))
    p_peak = list(project_to_wgs84(min_x + 20.0, cy, "EPSG:32648"))
    p_end = list(project_to_wgs84(max_x - 2.0, cy, "EPSG:32648"))

    # Unit check: validate_dispatch_option emits distinct per-leg metrics for two terrain legs
    grid = ElevationGrid.from_files(
        media.read_path("geo", "che-tao/test/ridge.terrain.json"),
        media.read_path("geo", "che-tao/test/ridge.grid.bin"),
    )
    val = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[p_start, p_peak, p_end],
        legs=[
            {"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1},
            {"sequenceNo": 1, "kind": "terrain", "roadId": None, "fromIndex": 1, "toIndex": 2},
        ],
        crs="EPSG:32648",
        policy={"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0},
        road_statuses={},
        landslide_polygons=[],
        grid=grid,
    )
    assert val.ok, val.reason
    assert val.legMetrics[0]["ascentM"] > 3.0 and val.legMetrics[0]["descentM"] == pytest.approx(0.0, abs=1e-6)
    assert val.legMetrics[1]["descentM"] > 3.0 and val.legMetrics[1]["ascentM"] == pytest.approx(0.0, abs=1e-6)
    assert val.legMetrics[0]["maxGrade"] == pytest.approx(0.2, rel=0.05)
    assert val.legMetrics[0]["maxSlopeDeg"] == pytest.approx(11.31, abs=0.2)

    # Seed verified target coordinate for ridge-target at p_end
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO communities (
                id, incident_id, code, name, commune, population, households, geom_geojson
            )
            VALUES ('ridge-target', ?, 'ridge-target', 'Ridge Target', 'Che Tao', 10, 3, ?)
            """,
            (inc_id, json.dumps({"type": "Point", "coordinates": list(p_end)})),
        )

    # End-to-end API dispatch persistence: road leg stays {}, terrain leg stores exact 6 keys
    payload = {
        "idempotencyKey": "idem-terrain-metrics-1",
        "expectedHazardRevision": 1,
        "teamId": seeded_accounts["team_id"],
        "baseId": "base-1",
        "targetRef": "ridge-target",
        "revisionId": "rev-che-tao-1",
        "networkVersion": "v1",
        "mode": "foot",
        "routeLabel": ["Ridge", "Ridge"],
        "options": [
            {
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {
                    "type": "LineString",
                    "coordinates": [[104.040, 21.740], [104.043, 21.740], p_start, p_end],
                },
                "legs": [
                    {"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 1},
                    {"sequenceNo": 1, "kind": "terrain", "roadId": None, "fromIndex": 1, "toIndex": 3},
                ],
            }
        ],
    }
    created = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert created.status_code == 201, created.text
    order_id = created.json()["id"]

    listed = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h)
    assert listed.status_code == 200
    order = next(item for item in listed.json()["items"] if item["id"] == order_id)
    legs = order["options"][0]["legs"]
    assert legs[0]["kind"] == "road" and legs[0]["terrainMetrics"] == {}
    tm = legs[1]["terrainMetrics"]
    assert set(tm.keys()) == {"lengthM", "ascentM", "descentM", "maxGrade", "hazardLengthM", "maxSlopeDeg"}
    assert tm["lengthM"] > 30.0
    assert tm["ascentM"] > 3.0
    assert tm["descentM"] > 3.0
    assert tm["maxGrade"] == pytest.approx(0.2, rel=0.05)
    assert tm["maxSlopeDeg"] == pytest.approx(11.31, abs=0.2)
    assert tm["hazardLengthM"] == 0.0


def test_be_05_01_road_assessment_normalizes_timezone_to_utc(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-05-01: road assessments with +07:00 vs Z timestamps select the chronologically newest UTC state."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    # 10:00+07:00 == 03:00Z (older), 04:00Z == 04:00Z (newer, blocked!)
    r_open = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={
            "roadId": "road-main",
            "status": "open",
            "vehiclePassable": "4x4",
            "observedAt": "2026-09-13T10:00:00+07:00",
            "note": "Earlier open reported in +07:00",
        },
    )
    assert r_open.status_code == 201, r_open.text
    assert r_open.json()["observedAt"].endswith("Z")
    assert r_open.json()["observedAt"].startswith("2026-09-13T03:00:00")

    r_blocked = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={
            "roadId": "road-main",
            "status": "blocked",
            "vehiclePassable": "none",
            "observedAt": "2026-09-13T04:00:00Z",
            "note": "Later blockage reported in UTC",
        },
    )
    assert r_blocked.status_code == 201, r_blocked.text
    hr = r_blocked.json()["hazardRevision"]

    # Dispatch over road-main MUST be rejected (blocked at 04:00Z is newer than open at 03:00Z!)
    disp = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-05-01-blocked-tz", expected_hazard_revision=hr),
    )
    assert disp.status_code == 409, disp.text
    assert disp.json()["code"] == "unsafe_route"


def test_be_05_02_rejects_degenerate_and_self_intersecting_landslide_polygons_fail_closed(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-05-02: zero-area, duplicate-vertex, or self-intersecting landslide polygons are rejected on write and fail closed in safety validation."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    # 1. Degenerate polygon with 4 identical vertices -> HTTP 422 on API create
    degenerate = {
        "type": "Polygon",
        "coordinates": [[[104.041, 21.740], [104.041, 21.740], [104.041, 21.740], [104.041, 21.740]]],
    }
    res_deg = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={
            "name": "Degenerate slide",
            "state": "occurred",
            "part": "source",
            "reviewStatus": "reviewed",
            "geom": degenerate,
        },
    )
    assert res_deg.status_code == 422, res_deg.text

    # 2. Self-intersecting bow-tie polygon -> HTTP 422 on API create
    bowtie = {
        "type": "Polygon",
        "coordinates": [
            [[104.041, 21.740], [104.042, 21.741], [104.042, 21.740], [104.041, 21.741], [104.041, 21.740]]
        ],
    }
    res_bow = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={
            "name": "Bowtie slide",
            "state": "occurred",
            "part": "source",
            "reviewStatus": "reviewed",
            "geom": bowtie,
        },
    )
    assert res_bow.status_code == 422, res_bow.text

    # 3. Even if a degenerate polygon already exists in stored data, validate_dispatch_option MUST fail closed!
    val = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[[104.040, 21.740], [104.043, 21.740]],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy={"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0},
        road_statuses={"road-main": {"status": "open", "vehiclePassable": "4x4"}},
        landslide_polygons=[{"geom": degenerate}],
        grid=None,
    )
    assert val.ok is False, val


def test_r2_04_blocks_uncertain_roads_for_both_vehicle_and_foot_dispatch(
    api_client: TestClient,
    seeded_accounts,
):
    """R2-04: uncertain road assessments must block dispatch for both vehicle and foot (matching frontend & Blueprint)."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    upd = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "uncertain", "vehiclePassable": "4x4", "note": "Unverified"},
    )
    assert upd.status_code == 201
    hr = upd.json()["hazardRevision"]

    for mode in ("vehicle", "foot"):
        p = seeded_accounts["valid_dispatch_payload"](f"r2-04-{mode}", expected_hazard_revision=hr)
        p["mode"] = mode
        p["options"][0]["mode"] = mode
        res = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=p)
        assert res.status_code == 409, f"{mode}: {res.status_code} {res.text}"
        assert res.json()["code"] == "unsafe_route"


def test_r2_05_adaptive_corridor_check_catches_u_shaped_road_midpoint_deviation():
    """R2-05: continuous 1-Lipschitz corridor check catches 36m midpoint deviation on a 72m U-shaped road (limit 35m)."""
    base_x, base_y = 400000.0, 2400000.0
    # U-shaped road: width 72m, height 100m -> straight chord A->B has midpoint deviation 36m > 35m
    u_wide = [
        list(project_to_wgs84(base_x, base_y, "EPSG:32648")),
        list(project_to_wgs84(base_x, base_y + 100.0, "EPSG:32648")),
        list(project_to_wgs84(base_x + 72.0, base_y + 100.0, "EPSG:32648")),
        list(project_to_wgs84(base_x + 72.0, base_y, "EPSG:32648")),
    ]
    res_fail = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[u_wide[0], u_wide[-1]],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "u-road", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy={"maxRoadDeviationM": 35.0},
        road_statuses={"u-road": {"status": "open", "vehiclePassable": "4x4"}},
        road_geometries={"u-road": {"type": "LineString", "coordinates": u_wide}},
        require_road_geometry=True,
        landslide_polygons=[],
        grid=None,
    )
    assert res_fail.ok is False, res_fail

    # Slightly narrower U-shape: width 68m -> max midpoint deviation 34m <= 35m -> allowed
    u_ok = [
        list(project_to_wgs84(base_x, base_y, "EPSG:32648")),
        list(project_to_wgs84(base_x, base_y + 100.0, "EPSG:32648")),
        list(project_to_wgs84(base_x + 68.0, base_y + 100.0, "EPSG:32648")),
        list(project_to_wgs84(base_x + 68.0, base_y, "EPSG:32648")),
    ]
    res_ok = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[u_ok[0], u_ok[-1]],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "u-road", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy={"maxRoadDeviationM": 35.0},
        road_statuses={"u-road": {"status": "open", "vehiclePassable": "4x4"}},
        road_geometries={"u-road": {"type": "LineString", "coordinates": u_ok}},
        require_road_geometry=True,
        landslide_polygons=[],
        grid=None,
    )
    assert res_ok.ok is True, res_ok


def test_r2_09_rejects_multipolygon_with_duplicate_or_overlapping_components(
    api_client: TestClient,
    seeded_accounts,
):
    """R2-09: MultiPolygon components must be pairwise disjoint (reject duplicate or overlapping polygons)."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    sq1 = [[[104.045, 21.745], [104.046, 21.745], [104.046, 21.746], [104.045, 21.746], [104.045, 21.745]]]
    sq_overlap = [[[104.0455, 21.7455], [104.0465, 21.7455], [104.0465, 21.7465], [104.0455, 21.7465], [104.0455, 21.7455]]]
    sq_disjoint = [[[104.048, 21.748], [104.049, 21.748], [104.049, 21.749], [104.048, 21.749], [104.048, 21.748]]]

    # Identical duplicate polygons -> 422
    r_dup = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "Dup", "state": "occurred", "part": "source", "geom": {"type": "MultiPolygon", "coordinates": [sq1, sq1]}},
    )
    assert r_dup.status_code == 422, r_dup.text

    # Overlapping polygons -> 422
    r_ov = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "Ov", "state": "occurred", "part": "source", "geom": {"type": "MultiPolygon", "coordinates": [sq1, sq_overlap]}},
    )
    assert r_ov.status_code == 422, r_ov.text

    # Disjoint polygons -> 201
    r_ok = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "Ok", "state": "occurred", "part": "source", "geom": {"type": "MultiPolygon", "coordinates": [sq1, sq_disjoint]}},
    )
    assert r_ok.status_code == 201, r_ok.text


def test_r2_10_migration_003_preserves_full_6_digit_microseconds(tmp_path: Path):
    """R2-10: migration 003 preserves all 6 microsecond digits when converting +07:00 timestamps to UTC."""
    import sqlite3

    migrations_dir = Path(__file__).resolve().parents[1] / "migrations" / "sqlite"
    db_path = tmp_path / "mig003.sqlite"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript((migrations_dir / "001_initial.sql").read_text(encoding="utf-8"))
        conn.executescript((migrations_dir / "002_work_event_metadata.sql").read_text(encoding="utf-8"))
        conn.execute(
            """
            INSERT INTO incidents (id, code, title_i18n, data_kind, default_crs, hazard_revision, aoi_geojson, triggered_at, created_at)
            VALUES ('inc-1', 'C1', '["T","T"]', 'synthetic', 'EPSG:32648', 1, '{}', '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')
            """
        )
        conn.execute(
            """
            INSERT INTO incident_revisions (id, incident_id, version_no, dataset_version, review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision)
            VALUES ('rev-1', 'inc-1', 1, 'v1', 'draft', '2026-09-12T00:00:00Z', 'h', 'm.json', 1)
            """
        )
        conn.execute(
            """
            INSERT INTO road_segments (id, incident_id, network_version, code, name_i18n, road_class, length_m, geom_geojson)
            VALUES ('r1', 'inc-1', 'v1', 'R1', '["R1","R1"]', 'primary', 100.0, '{"type":"LineString","coordinates":[[104.04,21.74],[104.041,21.74]]}')
            """
        )
        conn.execute(
            """
            INSERT INTO road_assessments (id, road_id, revision_id, status, vehicle_passable, source_kind, observed_at)
            VALUES
                ('ra-blocked', 'r1', 'rev-1', 'blocked', 'none', 'field', '2026-09-12T10:00:00.000400+07:00'),
                ('ra-open', 'r1', 'rev-1', 'open', '4x4', 'field', '2026-09-12T10:00:00.000100+07:00')
            """
        )
        conn.commit()
        conn.executescript((migrations_dir / "003_normalize_road_assessment_utc.sql").read_text(encoding="utf-8"))
        rows = dict(conn.execute("SELECT id, observed_at FROM road_assessments").fetchall())
        assert rows["ra-blocked"] == "2026-09-12T03:00:00.000400Z"
        assert rows["ra-open"] == "2026-09-12T03:00:00.000100Z"
        assert rows["ra-blocked"] > rows["ra-open"]
    finally:
        conn.close()


def test_r2_review_migration_003_no_second_rounding_and_corridor_convexity_and_scalloped_multipolygon(
    tmp_path: Path,
):
    """Self-review fixes: migration 003 never rounds .999999 up by +1s, 50km parallel leg prunes in O(1), and scalloped MultiPolygon containment is rejected."""
    import sqlite3
    import time
    from services.api.geo.safety import (
        _max_leg_deviation_from_road,
        _validate_multipolygon_pairwise,
    )
    from services.api.storage.base import ValidationError

    # 1. Migration 003 must NEVER round .999500-.999999 up by +1.000000s on non-zero timezone offsets
    migrations_dir = Path(__file__).resolve().parents[1] / "migrations" / "sqlite"
    db_path = tmp_path / "mig003_round.sqlite"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript((migrations_dir / "001_initial.sql").read_text(encoding="utf-8"))
        conn.executescript((migrations_dir / "002_work_event_metadata.sql").read_text(encoding="utf-8"))
        conn.execute(
            """
            INSERT INTO incidents (id, code, title_i18n, data_kind, default_crs, hazard_revision, aoi_geojson, triggered_at, created_at)
            VALUES ('inc-1', 'C1', '["T","T"]', 'synthetic', 'EPSG:32648', 1, '{}', '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')
            """
        )
        conn.execute(
            """
            INSERT INTO incident_revisions (id, incident_id, version_no, dataset_version, review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision)
            VALUES ('rev-1', 'inc-1', 1, 'v1', 'draft', '2026-09-12T00:00:00Z', 'h', 'm.json', 1)
            """
        )
        conn.execute(
            """
            INSERT INTO road_segments (id, incident_id, network_version, code, name_i18n, road_class, length_m, geom_geojson)
            VALUES ('r1', 'inc-1', 'v1', 'R1', '["R1","R1"]', 'primary', 100.0, '{"type":"LineString","coordinates":[[104.04,21.74],[104.041,21.74]]}')
            """
        )
        conn.execute(
            """
            INSERT INTO road_assessments (id, road_id, revision_id, status, vehicle_passable, source_kind, observed_at)
            VALUES
                ('ra-pos-tz', 'r1', 'rev-1', 'open', '4x4', 'field', '2026-09-12T17:00:00.999999+07:00'),
                ('ra-neg-tz', 'r1', 'rev-1', 'blocked', 'none', 'field', '2026-09-12T10:00:00.999500-05:00')
            """
        )
        conn.commit()
        conn.executescript((migrations_dir / "003_normalize_road_assessment_utc.sql").read_text(encoding="utf-8"))
        rows = dict(conn.execute("SELECT id, observed_at FROM road_assessments").fetchall())
        assert rows["ra-pos-tz"] == "2026-09-12T10:00:00.999999Z"
        assert rows["ra-neg-tz"] == "2026-09-12T15:00:00.999500Z"
    finally:
        conn.close()

    # 2. Convexity pruning: 50 km straight leg parallel at 34.99 m from a 2-vertex road finishes in < 0.05 s
    t0 = time.perf_counter()
    dev = _max_leg_deviation_from_road(
        [(0.0, 34.99), (50_000.0, 34.99)],
        [(0.0, 0.0), (50_000.0, 0.0)],
        max_allowed_m=35.0,
    )
    elapsed = time.perf_counter() - t0
    assert dev <= 35.0
    assert elapsed < 0.05, f"Expected O(1) convexity pruning (<0.05s), took {elapsed:.3f}s"

    # 3. Scalloped MultiPolygon where all 4 corners + 4 midpoints of inner square lie on outer boundary MUST raise ValidationError
    inner = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0), (0.0, 0.0)]
    outer = [
        (0.0, 0.0),
        (2.5, -2.0),
        (5.0, 0.0),
        (7.5, -2.0),
        (10.0, 0.0),
        (12.0, 2.5),
        (10.0, 5.0),
        (12.0, 7.5),
        (10.0, 10.0),
        (7.5, 12.0),
        (5.0, 10.0),
        (2.5, 12.0),
        (0.0, 10.0),
        (-2.0, 7.5),
        (0.0, 5.0),
        (-2.0, 2.5),
        (0.0, 0.0),
    ]
    with pytest.raises(ValidationError, match="overlap|intersect"):
        _validate_multipolygon_pairwise(
            [
                (inner, [], (0.0, 0.0, 10.0, 10.0)),
                (outer, [], (-2.0, -2.0, 12.0, 12.0)),
            ]
        )
