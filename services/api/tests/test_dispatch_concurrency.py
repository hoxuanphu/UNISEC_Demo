from __future__ import annotations

import asyncio
import json
import struct
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from services.api.auth.passwords import hash_password
from services.api.auth.tokens import create_access_token
from services.api.geo.projection import project_to_wgs84
from services.api.storage.base import ConflictError
from services.api.storage.media_local import LocalDiskMediaStorage
from services.api.storage.sqlite.store import SqliteStorageBackend


def _capture(fn, *args, **kwargs) -> dict[str, Any]:
    try:
        value = fn(*args, **kwargs)
        return {"ok": True, "value": value}
    except ConflictError as exc:
        return {"ok": False, "status": 409, "code": exc.code, "detail": exc.detail}
    except Exception as exc:  # pragma: no cover - surfaces unexpected errors in assertion
        return {"ok": False, "status": 500, "error": repr(exc)}


def _parse_sse_events(body: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for block in body.strip().split("\n\n"):
        if not block.strip() or block.startswith(":"):
            continue
        item: dict[str, Any] = {}
        for line in block.splitlines():
            if line.startswith("id:"):
                item["id"] = int(line[3:].strip())
            elif line.startswith("event:"):
                item["event"] = line[6:].strip()
            elif line.startswith("data:"):
                item["data"] = json.loads(line[5:].strip())
        if item:
            events.append(item)
    return events


def test_two_independent_connections_dispatch_same_team_only_one_wins(
    tmp_path: Path,
    seeded_workspace_factory,
):
    # Two separate SqliteStorageBackend instances pointing at the same SQLite file
    ctx = seeded_workspace_factory(tmp_path)

    def issue(idx: int):
        return ctx.dispatch_service_for_conn(idx).issue_order(
            incident_id=ctx.incident_id,
            actor=ctx.coord_actor,
            payload=ctx.valid_dispatch_payload(idempotency_key=f"disp-{idx}"),
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda i: _capture(issue, i), [1, 2]))

    successes = [r for r in results if r["ok"]]
    conflicts = [r for r in results if not r["ok"] and r["status"] == 409]
    assert len(successes) == 1, results
    assert len(conflicts) == 1, results
    assert conflicts[0]["code"] == "team_busy"

    # Rollback left zero stray dispatch_events, team_assignments, idempotency_records or outbox_events for loser
    assert ctx.count_table("dispatch_orders") == 1
    assert ctx.count_table("dispatch_events") == 1
    assert ctx.count_table("team_assignments") == 1
    assert ctx.count_table("idempotency_records") == 1
    assert ctx.count_table("outbox_events", "event_type='dispatch.issued'") == 1


def test_uq_team_occupied_integrity_error_maps_to_409_and_rolls_back(
    tmp_path: Path,
    seeded_workspace_factory,
    monkeypatch,
):
    ctx = seeded_workspace_factory(tmp_path)
    svc = ctx.dispatch_service_for_conn(1)
    order, created = svc.issue_order(
        incident_id=ctx.incident_id,
        actor=ctx.coord_actor,
        payload=ctx.valid_dispatch_payload(idempotency_key="first-win"),
    )
    assert created is True and order["status"] == "active"

    # Simulate a race bypassing the application SELECT so SQLite uq_team_occupied fires directly.
    import services.api.services.dispatch as dispatch_mod

    monkeypatch.setattr(dispatch_mod, "_check_team_occupied", lambda tx, team_id: None)
    loser = _capture(
        svc.issue_order,
        incident_id=ctx.incident_id,
        actor=ctx.coord_actor,
        payload=ctx.valid_dispatch_payload(idempotency_key="second-race"),
    )
    assert not loser["ok"] and loser["status"] == 409 and loser["code"] == "team_busy"
    assert ctx.count_table("dispatch_orders") == 1
    assert ctx.count_table("dispatch_events") == 1
    assert ctx.count_table("team_assignments") == 1
    assert ctx.count_table("outbox_events", "event_type='dispatch.issued'") == 1


def test_full_lifecycle_return_block_suspend_and_sse_cursor_replay(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]

    # Issue -> replay same idempotencyKey -> mutated idempotencyKey 409
    payload = seeded_accounts["valid_dispatch_payload"]("ord-key-1")
    r1 = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert r1.status_code == 201, r1.text
    oid = r1.json()["id"]
    replay = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert replay.status_code == 200 and replay.json()["id"] == oid
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/dispatch-orders",
            headers=coord_h,
            json={**payload, "targetRef": "other"},
        ).status_code
        == 409
    )

    # Accept -> en_route -> contact -> handover
    opt_id = r1.json()["options"][0]["id"]
    for idx, (phase, extra) in enumerate(
        [("accepted", {"choiceId": opt_id}), ("en_route", {}), ("contact", {}), ("handover", {})],
        start=1,
    ):
        res = api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={"phase": phase, "ifVersion": idx, "expectedHazardRevision": 1, **extra},
        )
        assert res.status_code == 200 and res.json()["phase"] == phase, res.text

    # Confirmed road blockage bumps hazard_revision and suspends active order in same transaction
    block = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={
            "roadId": payload["options"][0]["legs"][0]["roadId"],
            "status": "blocked",
            "vehiclePassable": "none",
            "note": "Debris",
        },
    )
    assert block.status_code == 201 and block.json()["hazardRevision"] == 2
    orders = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team_h).json()["items"]
    assert orders[0]["status"] == "suspended"

    # Returning on blocked route fails 409; advancing while suspended fails 409
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={
                "phase": "returning",
                "ifVersion": orders[0]["version"],
                "expectedHazardRevision": 2,
                "returnOptions": payload["options"],
            },
        ).status_code
        == 409
    )

    # Resuming on blocked route fails 409; resuming on safe alternate succeeds
    assert (
        api_client.post(
            f"/api/v1/dispatch-orders/{oid}/resume",
            headers=coord_h,
            json={
                "ifVersion": orders[0]["version"],
                "expectedHazardRevision": 2,
                "options": payload["options"],
            },
        ).status_code
        == 409
    )
    resumed = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={
            "ifVersion": orders[0]["version"],
            "expectedHazardRevision": 2,
            "options": seeded_accounts["safe_alternate_options"],
        },
    )
    assert resumed.status_code == 200, resumed.text
    v = resumed.json()["version"]

    # Returning on blocked route still fails 409 after resume
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={
                "phase": "returning",
                "ifVersion": v,
                "expectedHazardRevision": 2,
                "returnOptions": payload["options"],
            },
        ).status_code
        == 409
    )

    ret = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": v,
            "expectedHazardRevision": 2,
            "returnOptions": seeded_accounts["safe_return_options"],
        },
    )
    assert ret.status_code == 200 and ret.json()["status"] == "returning", ret.text
    arr = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "arrived", "ifVersion": ret.json()["version"], "expectedHazardRevision": 2, "readyConfirmed": False},
    )
    assert arr.status_code == 200 and arr.json()["status"] == "returning"  # still occupies team
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/dispatch-orders",
            headers=coord_h,
            json=seeded_accounts["valid_dispatch_payload"]("ord-while-arrived", expected_hazard_revision=2),
        ).status_code
        == 409
    )
    done = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "arrived", "ifVersion": arr.json()["version"], "expectedHazardRevision": 2, "readyConfirmed": True},
    )
    assert done.status_code == 200 and done.json()["status"] == "completed"

    # Idempotent replay of the original order still returns 200 even after hazard_revision bumped
    stale_replay = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert stale_replay.status_code == 200 and stale_replay.json()["id"] == oid

    # SSE cursor replay filters dispatch events away from resident while delivering to coordinator & rescue team
    ev_coord = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=coord_h)
    ev_team = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=team_h)
    ev_res = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=res_h)
    assert ev_coord.status_code == 200 and ev_coord.headers["content-type"].startswith("text/event-stream")
    assert "dispatch.issued" in ev_coord.text and "dispatch.suspended" in ev_coord.text and "dispatch.completed" in ev_coord.text
    assert "dispatch.issued" in ev_team.text and "dispatch.suspended" in ev_team.text and "dispatch.completed" in ev_team.text
    assert "dispatch.issued" not in ev_res.text and "dispatch.suspended" not in ev_res.text
    assert "hazard.updated" in ev_res.text

    # Last-Event-ID header takes max with ?afterCursor=
    coord_events = _parse_sse_events(ev_coord.text)
    mid_cursor = coord_events[2]["id"]
    ev_after = api_client.get(
        f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1",
        headers={**coord_h, "Last-Event-ID": str(mid_cursor)},
    )
    after_events = _parse_sse_events(ev_after.text)
    assert all(e["id"] > mid_cursor for e in after_events)
    assert len(after_events) == len(coord_events) - 3


def test_recall_pending_cancels_decline_releases_and_emergency_recall_while_suspended(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    # 1. Pending order recalled with atBaseConfirmed=True -> cancelled & team released
    r1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("recall-base-1"),
    )
    assert r1.status_code == 201
    oid1 = r1.json()["id"]
    rec1 = api_client.post(
        f"/api/v1/dispatch-orders/{oid1}/recall",
        headers=coord_h,
        json={"ifVersion": 1, "atBaseConfirmed": True, "reason": "Stand down at base"},
    )
    assert rec1.status_code == 200 and rec1.json()["status"] == "cancelled"

    # 2. Team is free -> new order -> declined -> team released
    r2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("decline-1"),
    )
    assert r2.status_code == 201
    oid2 = r2.json()["id"]
    dec = api_client.patch(
        f"/api/v1/dispatch-orders/{oid2}/phase",
        headers=team_h,
        json={"phase": "declined", "ifVersion": 1, "expectedHazardRevision": 1},
    )
    assert dec.status_code == 200 and dec.json()["status"] == "declined"

    # 3. Team is free -> accept & depart -> road block suspends -> emergency recall allowed while suspended!
    r3 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("suspend-recall-1"),
    )
    assert r3.status_code == 201
    oid3 = r3.json()["id"]
    opt3 = r3.json()["options"][0]["id"]
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid3}/phase",
            headers=team_h,
            json={"phase": "accepted", "choiceId": opt3, "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid3}/phase",
            headers=team_h,
            json={"phase": "en_route", "ifVersion": 2, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    block = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "blocked", "vehiclePassable": "none"},
    )
    assert block.status_code == 201 and oid3 in block.json()["suspendedOrderIds"]

    rec3 = api_client.post(
        f"/api/v1/dispatch-orders/{oid3}/recall",
        headers=coord_h,
        json={"reason": "Emergency recall"},
    )
    assert rec3.status_code == 200 and rec3.json()["status"] == "recalling"
    # Team stays occupied until safe return + ready confirmation
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/dispatch-orders",
            headers=coord_h,
            json=seeded_accounts["valid_dispatch_payload"]("while-recalling", expected_hazard_revision=2),
        ).status_code
        == 409
    )


def test_rbac_isolation_unassessed_road_landslide_and_terrain_dem_validation(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
    media: LocalDiskMediaStorage,
    settings,
    tmp_path: Path,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    rev_h = seeded_accounts["rs_reviewer"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    # Seed a second rescue team user so we verify team-scoped visibility & SSE isolation
    team2_user_id = "usr-team-2"
    team2_id = "team-other"
    now = "2026-09-12T00:00:00Z"
    with storage.write() as tx:
        tx.execute("INSERT INTO rescue_teams (id, code, readiness) VALUES (?, 'CH-06', 'ready')", (team2_id,))
        tx.execute(
            """
            INSERT INTO users (id, email, full_name, password_hash, is_admin, account_status, created_at)
            VALUES (?, 'team2@dear.local', 'Team 2', ?, 0, 'active', ?)
            """,
            (team2_user_id, hash_password("Pass!1234"), now),
        )
        tx.execute(
            "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'rescue_team')",
            (inc_id, team2_user_id),
        )
        tx.execute("INSERT INTO team_members (team_id, user_id) VALUES (?, ?)", (team2_id, team2_user_id))
        tx.execute(
            """
            INSERT INTO road_segments (
                id, incident_id, network_version, code, name_i18n, road_class,
                length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES ('road-unassessed', ?, 'v1', 'RD-UN', '["Unassessed","Unassessed"]', 'track', 100.0,
                    '{"type":"LineString","coordinates":[[104.040,21.740],[104.041,21.740]]}',
                    104.040, 21.740, 104.041, 21.740)
            """,
            (inc_id,),
        )
    t2_token, _ = create_access_token(team2_user_id, settings)
    team2_h = {"Authorization": f"Bearer {t2_token}"}

    payload = seeded_accounts["valid_dispatch_payload"]("rbac-1")
    for denied_h in (res_h, rev_h, other_h, team_h):
        assert (
            api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=denied_h, json=payload).status_code
            == 403
        )

    # Unassessed road fails closed 409
    unassessed_payload = {
        **payload,
        "idempotencyKey": "unassessed-1",
        "options": [
            {
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": [[104.040, 21.740], [104.041, 21.740]]},
                "legs": [{"sequenceNo": 0, "kind": "road", "roadId": "road-unassessed", "fromIndex": 0, "toIndex": 1}],
            }
        ],
    }
    assert (
        api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=unassessed_payload).status_code
        == 409
    )

    # Vehicle on terrain leg fails 409
    veh_terrain = {
        **payload,
        "idempotencyKey": "veh-terrain-1",
        "options": [
            {
                "mode": "vehicle",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": [[104.040, 21.740], [104.041, 21.740]]},
                "legs": [{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
            }
        ],
    }
    assert (
        api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=veh_terrain).status_code
        == 409
    )

    # Terrain foot leg validated against real DEM asset loaded outside write transaction
    p_base2 = list(project_to_wgs84(400020.0, 2400180.0, "EPSG:32648"))
    meta = {
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 3,
        "height": 3,
        "bounds": {"minX": 400000.0, "maxX": 400200.0, "minY": 2400000.0, "maxY": 2400200.0},
        "noData": -9999.0,
    }
    flat_vals = [100.0] * 9
    flat_vals[8] = -9999.0
    meta_bytes = json.dumps(meta).encode("utf-8")
    grid_bytes = struct.pack("<9f", *flat_vals)
    meta_obj = media.write_object("geo", "che-tao/dem/test.terrain.json", meta_bytes)
    grid_obj = media.write_object("geo", "che-tao/dem/test.grid.bin", grid_bytes)
    rev_id = seeded_accounts["revision_id"]
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO response_sites (id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at)
            VALUES ('base-dem', ?, 'staging', '["DEM Base","DEM Base"]', 'assessed', ?, ?)
            """,
            (inc_id, json.dumps({"type": "Point", "coordinates": p_base2}), now),
        )
        tx.execute(
            """
            INSERT INTO eo_assets (id, incident_id, asset_kind, sensor, acquired_at, object_uri, sha256, geom_geojson)
            VALUES
                ('eo-dem-1', ?, 'dem', 'test', ?, 'che-tao/dem/test.terrain.json', ?, '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}'),
                ('eo-grid-1', ?, 'grid', 'test', ?, 'che-tao/dem/test.grid.bin', ?, '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}')
            """,
            (inc_id, now, meta_obj.sha256, inc_id, now, grid_obj.sha256),
        )
        tx.execute(
            """
            INSERT INTO revision_assets (revision_id, asset_id, content_hash)
            VALUES (?, 'eo-dem-1', ?), (?, 'eo-grid-1', ?)
            """,
            (rev_id, meta_obj.sha256, rev_id, grid_obj.sha256),
        )
    safe_p0 = p_base2
    safe_p1 = list(project_to_wgs84(400080.0, 2400180.0, "EPSG:32648"))
    nd_p1 = list(project_to_wgs84(400180.0, 2400020.0, "EPSG:32648"))

    # Foot leg touching NoData rejects 409
    nodata_payload = {
        **payload,
        "baseId": "base-dem",
        "idempotencyKey": "terrain-nd-1",
        "mode": "foot",
        "options": [
            {
                "baseId": "base-dem",
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": [safe_p0, nd_p1]},
                "legs": [{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
            }
        ],
    }
    assert (
        api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=nodata_payload).status_code
        == 409
    )

    # Valid order for team-ch05 is invisible to team-other and team-other cannot mutate it
    created = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert created.status_code == 201
    oid = created.json()["id"]
    opt_id = created.json()["options"][0]["id"]
    assert api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team2_h).json()["items"] == []
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team2_h,
            json={"phase": "accepted", "choiceId": opt_id, "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 403
    )
    # SSE for team-other must NOT leak team-ch05's dispatch.issued event
    ev_t2 = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=team2_h)
    assert "dispatch.issued" not in ev_t2.text

    # Invalid transition pending -> en_route rejected 409
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={"phase": "en_route", "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 409
    )

    # Seed verified target coordinate at safe_p1 for DEM terrain order
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO communities (
                id, incident_id, code, name, commune, population, households, geom_geojson
            )
            VALUES ('target-dem', ?, 'target-dem', 'DEM Target', 'Che Tao', 12, 3, ?)
            """,
            (inc_id, json.dumps({"type": "Point", "coordinates": list(safe_p1)})),
        )

    # Valid terrain foot order for team2 succeeds
    terrain_ok = {
        **payload,
        "baseId": "base-dem",
        "targetRef": "target-dem",
        "teamId": team2_id,
        "idempotencyKey": "terrain-ok-1",
        "mode": "foot",
        "options": [
            {
                "baseId": "base-dem",
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": [safe_p0, safe_p1]},
                "legs": [{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
            }
        ],
    }
    assert (
        api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=terrain_ok).status_code
        == 201
    )

    # Confirmed landslide within 55m blocks road-main; unreviewed landslide does NOT block
    unrev_poly = {
        "type": "Polygon",
        "coordinates": [[[104.0405, 21.7401], [104.0415, 21.7401], [104.0415, 21.7403], [104.0405, 21.7403], [104.0405, 21.7401]]],
    }
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={"name": "Draft", "state": "potential", "part": "source", "geom": unrev_poly},
        ).status_code
        == 201
    )
    # Confirm landslide -> bumps hazard_revision and suspends team-ch05 order
    ls_conf = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "Confirmed", "state": "occurred", "part": "deposit", "reviewStatus": "reviewed", "geom": unrev_poly},
    )
    assert ls_conf.status_code == 201
    team1_ev = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=team_h)
    team2_ev = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=team2_h)
    assert "dispatch.suspended" in team1_ev.text
    assert "dispatch.suspended" not in team2_ev.text


def test_work_events_guidance_and_rollback_emits_zero_live_sse(
    api_client: TestClient,
    seeded_accounts,
    app,
    storage: SqliteStorageBackend,
    settings,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    res_id = seeded_accounts["resident"]["id"]

    # Seed second resident to verify guidance & submission.reviewed SSE ownership filtering
    res2_id = "usr-resident-2"
    now = "2026-09-12T00:00:00Z"
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO users (id, email, full_name, password_hash, is_admin, account_status, created_at)
            VALUES (?, 'res2@dear.local', 'Resident 2', ?, 0, 'active', ?)
            """,
            (res2_id, hash_password("Pass!1234"), now),
        )
        tx.execute(
            "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'resident')",
            (inc_id, res2_id),
        )
    res2_token, _ = create_access_token(res2_id, settings)
    res2_h = {"Authorization": f"Bearer {res2_token}"}

    # Work events: resident denied, coordinator creates & lists, base64 rejected
    assert api_client.get(f"/api/v1/incidents/{inc_id}/work-events", headers=res_h).status_code == 403
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "clear-road", "status": "open", "note": "data:image/png;base64,AAAA"},
        ).status_code
        == 422
    )
    we = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "clear-road", "status": "in-progress", "note": "Crew en route"},
    )
    assert we.status_code == 201, we.text
    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/work-events", headers=coord_h).json()["items"]) == 1

    # Guidance: resident cannot create; coordinator targets res_id; res2 cannot see it
    route_geom = {"type": "LineString", "coordinates": [[104.040, 21.740], [104.042, 21.742]]}
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/guidance",
            headers=res_h,
            json={"deviceId": res_id, "routeGeom": route_geom},
        ).status_code
        == 403
    )
    g1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/guidance",
        headers=coord_h,
        json={"deviceId": res_id, "routeGeom": route_geom},
    )
    assert g1.status_code == 201, g1.text
    gid = g1.json()["id"]
    g_upd = api_client.patch(
        f"/api/v1/incidents/{inc_id}/guidance",
        headers=coord_h,
        json={"id": gid, "startedAt": "2026-09-12T01:00:00Z"},
    )
    assert g_upd.status_code == 200 and g_upd.json()["startedAt"] == "2026-09-12T01:00:00Z"

    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/guidance", headers=res_h).json()["items"]) == 1
    assert api_client.get(f"/api/v1/incidents/{inc_id}/guidance", headers=res2_h).json()["items"] == []

    # Resident submission reviewed -> ONLY author sees submission.reviewed in SSE
    sub = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={
            "idempotencyKey": "sub-ev-1",
            "deviceId": res_id,
            "kind": "help",
            "locationSource": "map",
            "note": "Need water",
            "geom": {"type": "Point", "coordinates": [104.041, 21.741]},
        },
    )
    assert sub.status_code == 201
    rev = api_client.patch(
        f"/api/v1/submissions/{sub.json()['id']}/review",
        headers=coord_h,
        json={"status": "checked", "note": "Team assigned", "ifVersion": 1},
    )
    assert rev.status_code == 200

    ev_res1 = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=res_h).text
    ev_res2 = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=res2_h).text
    assert "guidance.updated" in ev_res1 and "submission.reviewed" in ev_res1
    assert "guidance.updated" not in ev_res2 and "submission.reviewed" not in ev_res2
    assert "work.created" not in ev_res1 and "submission.created" not in ev_res1

    # Live OutboxBroker check: rollback emits ZERO wake signals; commit wakes subscriber and drains dispatch.issued
    broker = app.state.outbox_broker
    received: list[str] = []

    async def _exercise_live() -> None:
        with storage.read() as tx:
            start_cursor = int(
                tx.fetchone(
                    "SELECT COALESCE(MAX(cursor), 0) AS cur FROM outbox_events WHERE incident_id = ?",
                    (inc_id,),
                )["cur"]
            )
        with broker.open_subscription(inc_id) as sub:
            task = asyncio.create_task(sub.wait())
            await asyncio.sleep(0.02)

            # Rollback: stale expectedHazardRevision -> must emit NOTHING
            bad = await asyncio.to_thread(
                api_client.post,
                f"/api/v1/incidents/{inc_id}/dispatch-orders",
                headers=coord_h,
                json=seeded_accounts["valid_dispatch_payload"]("rollback-ev", expected_hazard_revision=999),
            )
            assert bad.status_code == 409
            await asyncio.sleep(0.05)
            assert not task.done()

            # Commit: valid dispatch -> wakes subscriber and drains dispatch.issued in DB order
            ok = await asyncio.to_thread(
                api_client.post,
                f"/api/v1/incidents/{inc_id}/dispatch-orders",
                headers=coord_h,
                json=seeded_accounts["valid_dispatch_payload"]("live-ok-ev"),
            )
            assert ok.status_code == 201
            await asyncio.wait_for(task, timeout=2.0)
            with storage.read() as tx:
                from services.api.auth.rbac import resolve_incident_actor, Actor

                coord_actor = resolve_incident_actor(
                    tx,
                    Actor(
                        user_id=seeded_accounts["coordinator"]["id"],
                        email=seeded_accounts["coordinator"]["email"],
                        full_name="Coordinator",
                        is_admin=False,
                    ),
                    inc_id,
                )
            drained = broker.replay_after_cursor(storage, inc_id, start_cursor, coord_actor)
            received.extend(evt.event_type for evt in drained)

    asyncio.run(_exercise_live())
    assert received == ["dispatch.issued"]


def test_live_sse_survives_heartbeat_and_delivers_out_of_order_commits_in_cursor_order(
    api_client: TestClient,
    seeded_accounts,
    app,
    storage: SqliteStorageBackend,
):
    from services.api.auth.rbac import Actor, resolve_incident_actor
    from services.api.routers.events import stream_incident_events
    from services.api.services.outbox import append_event

    inc_id = seeded_accounts["incident_id"]
    coord_id = seeded_accounts["coordinator"]["id"]
    app.state.sse_heartbeat_s = 0.05
    broker = app.state.outbox_broker

    with storage.read() as tx:
        coord_actor = resolve_incident_actor(
            tx,
            Actor(
                user_id=coord_id,
                email=seeded_accounts["coordinator"]["email"],
                full_name="Coordinator",
                is_admin=False,
            ),
            inc_id,
        )

    class _FakeRequest:
        def __init__(self, target_app) -> None:
            self.app = target_app
            self._disconnected = False

        async def is_disconnected(self) -> bool:
            return self._disconnected

    fake_req = _FakeRequest(app)
    chunks: list[str] = []

    async def _run_sse() -> None:
        resp = await stream_incident_events(
            request=fake_req,  # type: ignore[arg-type]
            after_cursor=0,
            once=False,
            last_event_id=None,
            incident_actor=coord_actor,
            storage=storage,
            outbox_broker=broker,
        )
        stream = resp.body_iterator

        # (a) First wait times out -> emits heartbeat comment without cancelling subscription
        hb = await asyncio.wait_for(anext(stream), timeout=1.0)
        assert hb == ": keep-alive\n\n"

        # (b) Emit an event after heartbeat -> stream stays alive and receives it
        res = await asyncio.to_thread(
            api_client.post,
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=seeded_accounts["coordinator"]["headers"],
            json={"taskKey": "post-hb", "status": "open", "note": "after heartbeat"},
        )
        assert res.status_code == 201
        ev1_chunk = await asyncio.wait_for(anext(stream), timeout=2.0)
        chunks.append(ev1_chunk)

        # (c) Commit two events, notify in REVERSE order (evt2 before evt1) -> delivered strictly in cursor order
        with storage.write() as tx:
            e_first = append_event(tx, inc_id, "work.created", {"taskKey": "order-1"})
        with storage.write() as tx:
            e_second = append_event(tx, inc_id, "work.created", {"taskKey": "order-2"})
        assert e_first.cursor < e_second.cursor
        broker.notify_after_commit([e_second])
        broker.notify_after_commit([e_first])

        seen_events: list[dict[str, Any]] = []
        while len(seen_events) < 2:
            raw = await asyncio.wait_for(anext(stream), timeout=2.0)
            if raw.startswith(":"):
                continue
            seen_events.extend(_parse_sse_events(raw))
        assert [e["id"] for e in seen_events] == [e_first.cursor, e_second.cursor]
        assert [e["data"]["taskKey"] for e in seen_events] == ["order-1", "order-2"]

        fake_req._disconnected = True
        await stream.aclose()

    asyncio.run(_run_sse())
    parsed_first = _parse_sse_events(chunks[0])
    assert len(parsed_first) == 1 and parsed_first[0]["data"]["taskKey"] == "post-hb"


def test_sse_pre_replay_commit_not_dropped(
    seeded_accounts,
    app,
    storage: SqliteStorageBackend,
):
    from services.api.auth.rbac import Actor, resolve_incident_actor
    from services.api.services.outbox import append_event

    inc_id = seeded_accounts["incident_id"]
    broker = app.state.outbox_broker
    with storage.read() as tx:
        coord_actor = resolve_incident_actor(
            tx,
            Actor(
                user_id=seeded_accounts["coordinator"]["id"],
                email=seeded_accounts["coordinator"]["email"],
                full_name="Coordinator",
                is_admin=False,
            ),
            inc_id,
        )

    async def _run() -> None:
        # Eagerly registers before initial drain; commit occurring immediately afterwards MUST be drained.
        with broker.open_subscription(inc_id) as sub:
            with storage.write() as tx:
                committed = append_event(tx, inc_id, "hazard.updated", {"hazardRevision": 99})
            broker.notify_after_commit([committed])
            batch, next_cursor = await asyncio.to_thread(
                broker.drain_after_cursor, storage, inc_id, 0, coord_actor.actor
            )
            assert [e.cursor for e in batch] == [committed.cursor]
            assert next_cursor == committed.cursor
            await asyncio.wait_for(sub.wait(), timeout=1.0)

    asyncio.run(_run())


def test_resume_returning_and_arrived_no_deadlock_and_hazard_redaction(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    rev_h = seeded_accounts["rs_reviewer"]["headers"]

    # 1. Advance order to phase='returning', then block road-alt -> suspended during returning
    payload = seeded_accounts["valid_dispatch_payload"]("ret-susp-1")
    r1 = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert r1.status_code == 201
    oid = r1.json()["id"]
    opt_id = r1.json()["options"][0]["id"]
    for ver, (phase, extra) in enumerate(
        [
            ("accepted", {"choiceId": opt_id}),
            ("en_route", {}),
            ("returning", {"returnOptions": seeded_accounts["safe_return_options"]}),
        ],
        start=1,
    ):
        upd = api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={"phase": phase, "ifVersion": ver, "expectedHazardRevision": 1, **extra},
        )
        assert upd.status_code == 200, upd.text

    blk1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-alt", "status": "blocked", "vehiclePassable": "none", "note": "Slide"},
    )
    assert blk1.status_code == 201 and oid in blk1.json()["suspendedOrderIds"]
    cur = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team_h).json()["items"][0]
    assert cur["phase"] == "returning" and cur["status"] == "suspended"

    # Resume during phase='returning' MUST restore status='returning' (NOT 'active'!)
    main_return_opts = [
        {
            **payload["options"][0],
            "direction": "return",
            "routeGeom": {
                "type": "LineString",
                "coordinates": list(reversed(payload["options"][0]["routeGeom"]["coordinates"])),
            },
        }
    ]
    resumed_ret = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={"ifVersion": cur["version"], "expectedHazardRevision": 2, "options": main_return_opts},
    )
    assert resumed_ret.status_code == 200, resumed_ret.text
    assert resumed_ret.json()["phase"] == "returning" and resumed_ret.json()["status"] == "returning"

    # returning -> returning allows swapping/re-validating returnOptions
    swapped = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": resumed_ret.json()["version"],
            "expectedHazardRevision": 2,
            "returnOptions": main_return_opts,
        },
    )
    assert swapped.status_code == 200 and swapped.json()["status"] == "returning", swapped.text

    # Move to phase='arrived' (readyConfirmed=False -> stays returning), then suspend again!
    arr = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "arrived", "ifVersion": swapped.json()["version"], "expectedHazardRevision": 2, "readyConfirmed": False},
    )
    assert arr.status_code == 200 and arr.json()["phase"] == "arrived" and arr.json()["status"] == "returning"

    blk2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "uncertain", "vehiclePassable": "foot", "note": "Check"},
    )
    assert blk2.status_code == 201 and oid in blk2.json()["suspendedOrderIds"]
    cur2 = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team_h).json()["items"][0]
    assert cur2["phase"] == "arrived" and cur2["status"] == "suspended"

    foot_opts = [{**main_return_opts[0], "mode": "foot"}]
    # R2-04: even foot mode cannot resume on an 'uncertain' road until verified 'open'
    blocked_uncertain = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={"ifVersion": cur2["version"], "expectedHazardRevision": 3, "options": foot_opts},
    )
    assert blocked_uncertain.status_code == 409 and blocked_uncertain.json()["code"] == "unsafe_route"

    # Once road-main is field-verified open for foot traffic, foot resume succeeds
    open_foot = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "open", "vehiclePassable": "foot", "note": "Foot path verified"},
    )
    assert open_foot.status_code == 201
    resumed_arr = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={"ifVersion": cur2["version"], "expectedHazardRevision": 4, "options": foot_opts},
    )
    assert resumed_arr.status_code == 200 and resumed_arr.json()["status"] == "returning"

    # Completes cleanly via readyConfirmed=True (no deadlock!)
    done = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "arrived", "ifVersion": resumed_arr.json()["version"], "expectedHazardRevision": 4, "readyConfirmed": True},
    )
    assert done.status_code == 200 and done.json()["status"] == "completed"

    # hazard.updated SSE strips suspendedOrderIds & actorId for non-coordinators, keeps for coordinator
    coord_haz = [
        e for e in _parse_sse_events(api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=coord_h).text)
        if e["event"] == "hazard.updated"
    ]
    assert coord_haz and "suspendedOrderIds" in coord_haz[0]["data"] and "actorId" in coord_haz[0]["data"]

    for non_coord_h in (res_h, team_h, rev_h):
        haz_evs = [
            e for e in _parse_sse_events(api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=non_coord_h).text)
            if e["event"] == "hazard.updated"
        ]
        assert haz_evs
        for ev in haz_evs:
            assert "suspendedOrderIds" not in ev["data"]
            assert "actorId" not in ev["data"]


def test_resumed_en_route_order_requires_team_confirmation_before_contact(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    payload = seeded_accounts["valid_dispatch_payload"]("conf-res-1")
    r1 = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    oid = r1.json()["id"]
    opt_id = r1.json()["options"][0]["id"]
    assert api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "accepted", "choiceId": opt_id, "ifVersion": 1, "expectedHazardRevision": 1},
    ).status_code == 200
    assert api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "en_route", "ifVersion": 2, "expectedHazardRevision": 1},
    ).status_code == 200

    # Block road-main -> suspend en_route order
    blk = api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "blocked", "vehiclePassable": "none"},
    )
    assert blk.status_code == 201 and oid in blk.json()["suspendedOrderIds"]
    cur = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team_h).json()["items"][0]

    resumed = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={
            "ifVersion": cur["version"],
            "expectedHazardRevision": 2,
            "options": seeded_accounts["safe_alternate_options"],
        },
    )
    assert resumed.status_code == 200
    rv = resumed.json()["version"]

    # Advancing without choiceId or confirmResumed=True fails 409 resume_confirmation_required
    unconfirmed = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "contact", "ifVersion": rv, "expectedHazardRevision": 2},
    )
    assert unconfirmed.status_code == 409 and unconfirmed.json()["code"] == "resume_confirmation_required"

    # Advancing with confirmResumed=True succeeds
    confirmed = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "contact", "ifVersion": rv, "expectedHazardRevision": 2, "confirmResumed": True},
    )
    assert confirmed.status_code == 200 and confirmed.json()["phase"] == "contact"


def test_unauthorized_malformed_options_return_403_before_validation_or_dem_load(
    api_client: TestClient,
    seeded_accounts,
    monkeypatch,
):
    import services.api.services.dispatch as dispatch_mod

    def _fail_if_dem_called(*_args, **_kwargs):  # pragma: no cover
        raise AssertionError("DEM loader must not run for unauthorized caller")

    monkeypatch.setattr(dispatch_mod, "_load_incident_dem_grid", _fail_if_dem_called)

    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    # Seed one valid order so update_phase/resume_order hit an existing order_id
    created = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("preauth-ord-1"),
    )
    assert created.status_code == 201
    oid = created.json()["id"]

    malformed_opts = [{"mode": "hovercraft", "routeGeom": "not-geojson", "legs": []}]

    # Unauthorized issue_order with malformed options -> 403 (not 422)
    r_issue = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=res_h,
        json={**seeded_accounts["valid_dispatch_payload"]("preauth-bad"), "options": malformed_opts},
    )
    assert r_issue.status_code == 403

    # Unauthorized update_phase with malformed returnOptions -> 403 (not 422)
    r_phase = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=res_h,
        json={"phase": "returning", "ifVersion": 1, "expectedHazardRevision": 1, "returnOptions": malformed_opts},
    )
    assert r_phase.status_code == 403

    # Unauthorized resume_order (rescue_team cannot resume) with malformed options -> 403 (not 422)
    r_resume = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=team_h,
        json={"ifVersion": 1, "expectedHazardRevision": 1, "options": malformed_opts},
    )
    assert r_resume.status_code == 403


def test_work_events_persist_signature_chronological_order_and_pagination(
    api_client: TestClient,
    seeded_accounts,
    storage,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    coord_id = seeded_accounts["coordinator"]["id"]

    # FE-01 & FE-03: persist signature/metadata and return transitions in ascending chronological order
    sig = "hazard:H1:blocked:evidence-v1"
    for status_val, note_val in [
        ("open", "Initial triage"),
        ("in-progress", "Team dispatched"),
        ("done", "Cleared and verified"),
    ]:
        resp = api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={
                "taskKey": "hazard:H1",
                "status": status_val,
                "note": note_val,
                "signature": sig,
                "objectId": "hazard:H1",
                "title": ["Kiểm tra điểm sạt H1", "Verify hazard H1"],
                "ownerName": "Điều phối A",
            },
        )
        assert resp.status_code == 201, resp.text
        created = resp.json()
        assert created["signature"] == sig
        assert created["objectId"] == "hazard:H1"
        assert created["title"] == ["Kiểm tra điểm sạt H1", "Verify hazard H1"]
        assert created["ownerName"] == "Điều phối A"

    listed = api_client.get(f"/api/v1/incidents/{inc_id}/work-events", headers=coord_h)
    assert listed.status_code == 200
    body = listed.json()
    items = body["items"]
    assert [row["status"] for row in items] == ["open", "in-progress", "done"]
    assert items[-1]["signature"] == sig
    assert items[-1]["ownerName"] == "Điều phối A"
    assert body["total"] == 3

    # Reject inline Base64 blobs in new metadata fields
    bad_b64 = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "hazard:H1", "status": "open", "signature": "data:image/png;base64,AAAA"},
    )
    assert bad_b64.status_code == 422

    # FE-02: >500 work events — default window returns latest 500 in chronological ascending order + total count
    with storage.write() as tx:
        for idx in range(502):
            tx.execute(
                """
                INSERT INTO response_work_events (
                    id, incident_id, task_key, status, note, owner_id, created_at, signature, object_id, title_i18n, owner_name
                )
                VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    f"we-bulk-{idx:04d}",
                    inc_id,
                    f"bulk:{idx:04d}",
                    f"note-{idx}",
                    coord_id,
                    f"2026-09-12T12:{idx // 60:02d}:{idx % 60:02d}.000000Z",
                    f"sig-{idx:04d}",
                    f"bulk:{idx:04d}",
                    '["T","T"]',
                    "Coord",
                ),
            )

    # 506th write via API still succeeds and lands at the end of the latest-500 window
    r_506 = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "bulk:final", "status": "done", "note": "506th event", "signature": "sig-final"},
    )
    assert r_506.status_code == 201

    page = api_client.get(f"/api/v1/incidents/{inc_id}/work-events", headers=coord_h)
    assert page.status_code == 200
    page_body = page.json()
    assert page_body["total"] == 506
    assert len(page_body["items"]) == 500
    assert page_body["items"][-1]["taskKey"] == "bulk:final"
    assert page_body["items"][-1]["signature"] == "sig-final"

    # Explicit limit & offset pagination works
    sub = api_client.get(f"/api/v1/incidents/{inc_id}/work-events?limit=10&offset=5", headers=coord_h)
    assert sub.status_code == 200
    assert len(sub.json()["items"]) == 10
    assert sub.json()["total"] == 506
    assert sub.json()["limit"] == 10 and sub.json()["offset"] == 5

    # BE-02: keyset cursor pagination walks backwards without duplicates and /latest keeps task #1 ('hazard:H1')
    p1 = api_client.get(f"/api/v1/incidents/{inc_id}/work-events?limit=20", headers=coord_h).json()
    assert len(p1["items"]) == 20 and p1["nextCursor"] is not None
    p2 = api_client.get(
        f"/api/v1/incidents/{inc_id}/work-events?limit=20&beforeCursor={p1['nextCursor']}",
        headers=coord_h,
    ).json()
    assert len(p2["items"]) == 20
    assert {r["id"] for r in p1["items"]}.isdisjoint({r["id"] for r in p2["items"]})

    latest_resp = api_client.get(f"/api/v1/incidents/{inc_id}/work-events/latest", headers=coord_h)
    assert latest_resp.status_code == 200
    latest_by_task = {r["taskKey"]: r for r in latest_resp.json()["items"]}
    assert latest_by_task["hazard:H1"]["status"] == "done"
    assert latest_by_task["hazard:H1"]["signature"] == sig
    assert latest_by_task["bulk:final"]["status"] == "done"
    assert api_client.get(f"/api/v1/incidents/{inc_id}/work-events/latest", headers=seeded_accounts["resident"]["headers"]).status_code == 403


def test_work_events_enforce_note_length_owner_length_and_required_note_for_done_or_deferred(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    # BE-03: note > 1000 chars rejected (422); exactly 1000 chars accepted (201)
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "task-len", "status": "open", "note": "x" * 1001},
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "task-len", "status": "open", "note": "x" * 1000, "ownerName": "o" * 100},
        ).status_code
        == 201
    )
    # ownerName > 100 chars rejected (422)
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "task-len", "status": "open", "note": "ok", "ownerName": "o" * 101},
        ).status_code
        == 422
    )

    # BE-04: done and deferred require non-empty note (missing or whitespace -> 422)
    for bad_status in ("done", "deferred"):
        assert (
            api_client.post(
                f"/api/v1/incidents/{inc_id}/work-events",
                headers=coord_h,
                json={"taskKey": "task-req", "status": bad_status},
            ).status_code
            == 422
        )
        assert (
            api_client.post(
                f"/api/v1/incidents/{inc_id}/work-events",
                headers=coord_h,
                json={"taskKey": "task-req", "status": bad_status, "note": "   "},
            ).status_code
            == 422
        )
    # open and in-progress still allow omitted note
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "task-open", "status": "open"},
        ).status_code
        == 201
    )

    # R-01: accept both fixed 71-char sha256 signatures and moderate legacy raw signatures (>512 chars),
    # while still capping abusive signatures (>4096 chars) at 422
    sig_535 = "s" * 535
    r_sig535 = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "task-sig535", "status": "done", "note": "Verified", "signature": sig_535},
    )
    assert r_sig535.status_code == 201 and r_sig535.json()["signature"] == sig_535

    sig_sha = "sha256:" + ("a" * 64)
    r_sha = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "task-sha", "status": "done", "note": "Verified", "signature": sig_sha},
    )
    assert r_sha.status_code == 201 and r_sha.json()["signature"] == sig_sha

    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/work-events",
            headers=coord_h,
            json={"taskKey": "task-sig-huge", "status": "open", "signature": "s" * 4097},
        ).status_code
        == 422
    )


def test_work_events_expose_monotonic_seq_and_preserve_same_millisecond_order(
    api_client: TestClient,
    seeded_accounts,
):
    """R-05: work-events and /latest expose monotonic integer seq so same-millisecond events stay ordered."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    r1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "task-micro", "status": "in-progress", "note": "Step 1", "signature": "sha256:" + ("1" * 64)},
    )
    assert r1.status_code == 201
    r2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/work-events",
        headers=coord_h,
        json={"taskKey": "task-micro", "status": "done", "note": "Step 2", "signature": "sha256:" + ("1" * 64)},
    )
    assert r2.status_code == 201
    b1, b2 = r1.json(), r2.json()
    assert isinstance(b1.get("seq"), int) and isinstance(b2.get("seq"), int)
    assert b2["seq"] > b1["seq"]

    page = api_client.get(f"/api/v1/incidents/{inc_id}/work-events?limit=500", headers=coord_h)
    assert page.status_code == 200
    items = [item for item in page.json()["items"] if item["taskKey"] == "task-micro"]
    assert [item["id"] for item in items] == [b1["id"], b2["id"]]
    assert [item["seq"] for item in items] == [b1["seq"], b2["seq"]]

    latest = api_client.get(f"/api/v1/incidents/{inc_id}/work-events/latest", headers=coord_h)
    assert latest.status_code == 200
    latest_micro = [item for item in latest.json()["items"] if item["taskKey"] == "task-micro"]
    assert len(latest_micro) == 1
    assert latest_micro[0]["id"] == b2["id"]
    assert latest_micro[0]["seq"] == b2["seq"]


def test_be_02_01_rejects_shifted_road_route_wrong_base_and_bad_return_direction(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-02-01: server verifies route geometry against authoritative road network, base anchor, and direction."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    # 1. Shift coordinates ~10 km east while keeping roadId='road-main' and baseId='base-1'
    base_payload = seeded_accounts["valid_dispatch_payload"]("be-02-01-shift-10km")
    shifted_coords = [[lon + 0.1, lat] for lon, lat in base_payload["options"][0]["routeGeom"]["coordinates"]]
    shifted_payload = {
        **base_payload,
        "options": [
            {
                **base_payload["options"][0],
                "routeGeom": {"type": "LineString", "coordinates": shifted_coords},
            }
        ],
    }
    res_shift = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=shifted_payload)
    assert res_shift.status_code == 409, res_shift.text
    assert res_shift.json()["code"] == "unsafe_route"

    # 2. Keep start on base-1 and roadId='road-main', but detour intermediate vertex 200 m north off road-main
    detour_payload = {
        **seeded_accounts["valid_dispatch_payload"]("be-02-01-detour-200m"),
        "options": [
            {
                **base_payload["options"][0],
                "routeGeom": {
                    "type": "LineString",
                    "coordinates": [[104.040, 21.740], [104.0415, 21.742], [104.043, 21.740]],
                },
                "legs": [
                    {"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 2},
                ],
            }
        ],
    }
    res_detour = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=detour_payload)
    assert res_detour.status_code == 409, res_detour.text
    assert res_detour.json()["code"] == "unsafe_route"

    # 3. Return option that ends away from base (base -> target instead of target -> base) must be rejected
    valid_order = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-02-01-valid-for-ret"),
    )
    assert valid_order.status_code == 201, valid_order.text
    oid = valid_order.json()["id"]
    opt_id = valid_order.json()["options"][0]["id"]
    for idx, (ph, extra) in enumerate([("accepted", {"choiceId": opt_id}), ("en_route", {})], start=1):
        assert (
            api_client.patch(
                f"/api/v1/dispatch-orders/{oid}/phase",
                headers=team_h,
                json={"phase": ph, "ifVersion": idx, "expectedHazardRevision": 1, **extra},
            ).status_code
            == 200
        )
    bad_return = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": 3,
            "expectedHazardRevision": 1,
            # road-alt ends at [104.043, 21.744] (~540m from base-1 [104.040, 21.740])
            "returnOptions": seeded_accounts["safe_alternate_options"],
        },
    )
    assert bad_return.status_code == 409, bad_return.text
    assert bad_return.json()["code"] == "unsafe_route"


def test_be_02_02_recall_accepted_at_base_cancels_and_frees_team_but_en_route_stays_recalling(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-02-02: recalling an accepted (not yet departed) order with atBaseConfirmed=True cancels & releases team."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    # 1. Issue -> Accept (still at base, not en_route) -> Recall with atBaseConfirmed=True -> cancelled & team free
    r1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-02-02-accept-cancel"),
    )
    assert r1.status_code == 201
    oid1 = r1.json()["id"]
    opt1 = r1.json()["options"][0]["id"]
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid1}/phase",
            headers=team_h,
            json={"phase": "accepted", "choiceId": opt1, "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    rec1 = api_client.post(
        f"/api/v1/dispatch-orders/{oid1}/recall",
        headers=coord_h,
        json={"ifVersion": 2, "atBaseConfirmed": True, "reason": "Cancel before departure"},
    )
    assert rec1.status_code == 200, rec1.text
    assert rec1.json()["status"] == "cancelled"

    # Team MUST be free immediately for a new dispatch
    r2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-02-02-next-after-cancel"),
    )
    assert r2.status_code == 201, r2.text

    # 2. Once en_route, recall with atBaseConfirmed=True MUST NOT cancel; status stays recalling & team busy
    oid2 = r2.json()["id"]
    opt2 = r2.json()["options"][0]["id"]
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid2}/phase",
            headers=team_h,
            json={"phase": "accepted", "choiceId": opt2, "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid2}/phase",
            headers=team_h,
            json={"phase": "en_route", "ifVersion": 2, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    rec2 = api_client.post(
        f"/api/v1/dispatch-orders/{oid2}/recall",
        headers=coord_h,
        json={"ifVersion": 3, "atBaseConfirmed": True, "reason": "Already departed"},
    )
    assert rec2.status_code == 200 and rec2.json()["status"] == "recalling"
    r3 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-02-02-blocked-while-recalling"),
    )
    assert r3.status_code == 409 and r3.json()["code"] == "team_busy"


def test_be_02_03_rejects_return_only_dispatch_order(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-02-03: issuing a dispatch order with only direction='return' options is rejected 422 without occupying team."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    payload = seeded_accounts["valid_dispatch_payload"]("be-02-03-return-only")
    payload["options"][0]["direction"] = "return"
    payload["options"][0]["routeGeom"]["coordinates"] = list(
        reversed(payload["options"][0]["routeGeom"]["coordinates"])
    )

    res = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert res.status_code == 422, res.text

    # Team remains completely free for a valid outbound order
    ok = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("be-02-03-outbound-ok"),
    )
    assert ok.status_code == 201, ok.text


def test_be_08_01_rejects_unpaired_or_unbound_revision_dem_grid(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
    media: LocalDiskMediaStorage,
):
    """BE-08-01: DEM metadata and elevation grid must be strictly paired by dataset and bound to revision_assets."""
    from services.api.geo.projection import project_to_crs
    from services.api.services.dispatch import _load_incident_dem_grid

    inc_id = seeded_accounts["incident_id"]
    rev_id = seeded_accounts["revision_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    bx, by = project_to_crs(104.040, 21.740, "EPSG:32648")
    meta = {
        "asset_id": "siteA",
        "crs": {"authority": "EPSG", "code": 32648},
        "width": 3,
        "height": 3,
        "bounds": {"minX": bx - 50.0, "maxX": bx + 150.0, "minY": by - 50.0, "maxY": by + 150.0},
        "noData": -9999.0,
    }
    meta_obj = media.write_object("geo", "che-tao/dem/siteA.terrain.json", json.dumps(meta).encode("utf-8"))
    grid_obj = media.write_object("geo", "che-tao/dem/siteB.grid.bin", struct.pack("<9f", *([100.0] * 9)))
    now = "2026-09-12T00:00:00Z"
    footprint = '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}'

    # Case 1: siteA.terrain.json + siteB.grid.bin (even when bound to revision_assets) MUST NOT pair!
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO eo_assets (id, incident_id, asset_kind, sensor, acquired_at, object_uri, sha256, geom_geojson)
            VALUES
                ('eo-dem-a', ?, 'dem', 'test', ?, 'che-tao/dem/siteA.terrain.json', ?, ?),
                ('eo-grid-b', ?, 'grid', 'test', ?, 'che-tao/dem/siteB.grid.bin', ?, ?)
            """,
            (inc_id, now, meta_obj.sha256, footprint, inc_id, now, grid_obj.sha256, footprint),
        )
        tx.execute(
            """
            INSERT INTO revision_assets (revision_id, asset_id, content_hash)
            VALUES (?, 'eo-dem-a', ?), (?, 'eo-grid-b', ?)
            """,
            (rev_id, meta_obj.sha256, rev_id, grid_obj.sha256),
        )

    assert _load_incident_dem_grid(storage, inc_id, media, revision_id=rev_id) is None

    # Terrain dispatch must fail closed (409 unsafe_route)
    p0 = list(project_to_wgs84(bx, by, "EPSG:32648"))
    p1 = list(project_to_wgs84(bx + 60.0, by, "EPSG:32648"))
    terrain_payload = {
        **seeded_accounts["valid_dispatch_payload"]("be-08-01-unpaired"),
        "mode": "foot",
        "options": [
            {
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": [p0, p1]},
                "legs": [{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
            }
        ],
    }
    res_unpaired = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=terrain_payload)
    assert res_unpaired.status_code == 409, res_unpaired.text

    # Case 2: Matched siteA.grid.bin NOT linked in revision_assets MUST STILL be rejected for rev_id
    grid_a_obj = media.write_object("geo", "che-tao/dem/siteA.grid.bin", struct.pack("<9f", *([100.0] * 9)))
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO eo_assets (id, incident_id, asset_kind, sensor, acquired_at, object_uri, sha256, geom_geojson)
            VALUES ('eo-grid-a', ?, 'grid', 'test', ?, 'che-tao/dem/siteA.grid.bin', ?, ?)
            """,
            (inc_id, now, grid_a_obj.sha256, footprint),
        )
    assert _load_incident_dem_grid(storage, inc_id, media, revision_id=rev_id) is None

    # Case 3: Once linked in revision_assets with matching checksum, DEM loads cleanly; tampering disk bytes rejects!
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO revision_assets (revision_id, asset_id, content_hash) VALUES (?, 'eo-grid-a', ?)",
            (rev_id, grid_a_obj.sha256),
        )
    loaded = _load_incident_dem_grid(storage, inc_id, media, revision_id=rev_id)
    assert loaded is not None and loaded.crs == "EPSG:32648"

    # Tamper grid bytes on disk without updating DB checksum -> rejected!
    media.write_object("geo", "che-tao/dem/siteA.grid.bin", struct.pack("<9f", *([200.0] * 9)))
    assert _load_incident_dem_grid(storage, inc_id, media, revision_id=rev_id) is None


def test_r2_01_rejects_unresolvable_target_ref_and_enforces_target_anchor(
    api_client: TestClient,
    seeded_accounts,
):
    """R2-01: unresolvable targetRef (e.g. community:does-not-exist) must fail closed, never bypass destination check."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    for bad_target in ("community:does-not-exist", "submission:missing-sub", "site:no-such-site", "unknown-xyz"):
        payload = seeded_accounts["valid_dispatch_payload"](f"r2-01-{bad_target}", target_ref=bad_target)
        res = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
        assert res.status_code == 409, f"{bad_target}: {res.status_code} {res.text}"
        assert res.json()["code"] == "unsafe_route"


def test_r2_02_rejects_dispatch_when_revision_has_no_network_binding(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    """R2-02: a revision without a matching revision_networks binding must fail closed on dispatch."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO incident_revisions (
                id, incident_id, version_no, dataset_version, review_status,
                snapshot_at, manifest_hash, manifest_object_key, hazard_revision
            )
            VALUES ('rev-no-net', ?, 99, 'ds-no-net', 'draft', '2026-09-12T00:00:00Z', 'h', 'che-tao/m99.json', 1)
            """,
            (inc_id,),
        )

    payload = {
        **seeded_accounts["valid_dispatch_payload"]("r2-02-no-net"),
        "revisionId": "rev-no-net",
    }
    res = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert res.status_code == 409, res.text
    assert res.json()["code"] == "unsafe_route"


def test_r2_03_return_from_handover_requires_start_at_target_and_midroute_anchors_to_active_route(
    api_client: TestClient,
    seeded_accounts,
):
    """R2-03: returning from handover must start at the verified target (rejecting 545m mismatch), while mid-route recall anchors to active route."""
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]

    # Route along road-main ends at [104.043, 21.740] (target comm-main)
    payload = seeded_accounts["valid_dispatch_payload"]("r2-03-handover")
    r1 = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert r1.status_code == 201, r1.text
    oid = r1.json()["id"]
    opt_id = r1.json()["options"][0]["id"]
    for ver, (ph, extra) in enumerate(
        [("accepted", {"choiceId": opt_id}), ("en_route", {}), ("contact", {}), ("handover", {})],
        start=1,
    ):
        assert (
            api_client.patch(
                f"/api/v1/dispatch-orders/{oid}/phase",
                headers=team_h,
                json={"phase": ph, "ifVersion": ver, "expectedHazardRevision": 1, **extra},
            ).status_code
            == 200
        )

    # Return route starting at [104.043, 21.744] (~445m north of target [104.043, 21.740], along road-alt) -> MUST reject 409!
    off_target_return = [
        {
            "mode": "vehicle",
            "isPrimary": True,
            "direction": "return",
            "routeGeom": {
                "type": "LineString",
                "coordinates": [[104.043, 21.744], [104.040, 21.744], [104.040, 21.740]],
            },
            "legs": [{"sequenceNo": 0, "kind": "road", "roadId": "road-alt", "fromIndex": 0, "toIndex": 2}],
        }
    ]
    bad_ret = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": 5,
            "expectedHazardRevision": 1,
            "returnOptions": off_target_return,
        },
    )
    assert bad_ret.status_code == 409, bad_ret.text
    assert bad_ret.json()["code"] == "unsafe_route"

    # True return starting at target [104.043, 21.740] -> base [104.040, 21.740] succeeds 200
    good_ret = api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": 5,
            "expectedHazardRevision": 1,
            "returnOptions": [
                {
                    "mode": "vehicle",
                    "isPrimary": True,
                    "direction": "return",
                    "routeGeom": {
                        "type": "LineString",
                        "coordinates": [[104.043, 21.740], [104.040, 21.740]],
                    },
                    "legs": [{"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 1}],
                }
            ],
        },
    )
    assert good_ret.status_code == 200 and good_ret.json()["status"] == "returning", good_ret.text
    # Complete first order so we can also test mid-route return anchor
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid}/phase",
            headers=team_h,
            json={"phase": "arrived", "ifVersion": 6, "expectedHazardRevision": 1, "readyConfirmed": True},
        ).status_code
        == 200
    )

    # Mid-route return from en_route on road-main: off-corridor start (445m north) MUST be rejected 409,
    # while mid-corridor start ([104.0415, 21.740] -> base) MUST succeed 200!
    r2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("r2-03-midroute"),
    )
    assert r2.status_code == 201, r2.text
    oid2 = r2.json()["id"]
    opt2 = r2.json()["options"][0]["id"]
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid2}/phase",
            headers=team_h,
            json={"phase": "accepted", "choiceId": opt2, "ifVersion": 1, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    assert (
        api_client.patch(
            f"/api/v1/dispatch-orders/{oid2}/phase",
            headers=team_h,
            json={"phase": "en_route", "ifVersion": 2, "expectedHazardRevision": 1},
        ).status_code
        == 200
    )
    bad_mid_ret = api_client.patch(
        f"/api/v1/dispatch-orders/{oid2}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": 3,
            "expectedHazardRevision": 1,
            "returnOptions": off_target_return,
        },
    )
    assert bad_mid_ret.status_code == 409 and bad_mid_ret.json()["code"] == "unsafe_route", bad_mid_ret.text
    good_mid_ret = api_client.patch(
        f"/api/v1/dispatch-orders/{oid2}/phase",
        headers=team_h,
        json={
            "phase": "returning",
            "ifVersion": 3,
            "expectedHazardRevision": 1,
            "returnOptions": [
                {
                    "mode": "vehicle",
                    "isPrimary": True,
                    "direction": "return",
                    "routeGeom": {
                        "type": "LineString",
                        "coordinates": [[104.0415, 21.740], [104.040, 21.740]],
                    },
                    "legs": [{"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 1}],
                }
            ],
        },
    )
    assert good_mid_ret.status_code == 200 and good_mid_ret.json()["status"] == "returning", good_mid_ret.text


def test_r2_review_frontend_target_refs_and_resume_direction_guards(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    """Self-review fixes: resolve household:/report:/device_id targetRefs from Coordinator UI and block resume_order direction/anchor bypasses."""
    from services.api.geo.safety import validate_dispatch_option

    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    coord_id = seeded_accounts["coordinator"]["id"]
    now = "2026-09-12T01:00:00Z"

    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO presence_clusters (id, incident_id, name_i18n, households, people, devices, geom_geojson, last_seen_at)
            VALUES ('HH-01', ?, '["HH-01","HH-01"]', 3, 9, 2, '{"type":"Point","coordinates":[104.043,21.740]}', ?)
            """,
            (inc_id, now),
        )
        tx.execute(
            """
            INSERT INTO field_submissions (
                id, incident_id, author_id, device_id, role, kind, location_source,
                submitted_at, geom_geojson, review_status, version
            )
            VALUES (
                'sub-ui-1', ?, ?, 'GPS-UI-01', 'resident', 'help', 'device',
                ?, '{"type":"Point","coordinates":[104.043,21.740]}', 'pending', 1
            )
            """,
            (inc_id, coord_id, now),
        )
        tx.execute(
            """
            INSERT INTO device_positions (device_id, recorded_at, incident_id, role, geom_geojson)
            VALUES ('DEV-TRACK-01', ?, ?, 'resident', '{"type":"Point","coordinates":[104.043,21.740]}')
            """,
            (now, inc_id),
        )

    # All real Coordinator UI targetRef formats must resolve cleanly when anchored at [104.043, 21.740]
    for idx, tref in enumerate(("household:HH-01", "report:sub-ui-1", "GPS-UI-01", "DEV-TRACK-01")):
        p = seeded_accounts["valid_dispatch_payload"](f"ui-tref-{idx}", target_ref=tref)
        r = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=p)
        assert r.status_code == 201, f"{tref}: {r.status_code} {r.text}"
        oid = r.json()["id"]
        # Release team via at-base recall before testing next targetRef
        rec = api_client.post(
            f"/api/v1/dispatch-orders/{oid}/recall",
            headers=coord_h,
            json={"ifVersion": 1, "atBaseConfirmed": True, "reason": "Next test"},
        )
        assert rec.status_code == 200 and rec.json()["status"] == "cancelled", rec.text

    # Unknown household/report/device refs still fail closed 409
    for idx, bad_ref in enumerate(("household:missing", "report:missing", "device:missing")):
        p = seeded_accounts["valid_dispatch_payload"](f"ui-bad-{idx}", target_ref=bad_ref)
        r = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=p)
        assert r.status_code == 409 and r.json()["code"] == "unsafe_route", f"{bad_ref}: {r.status_code} {r.text}"

    # Safety unit check: return option with check_start_anchor=False and active_route_coords_wgs84=None MUST fail closed
    unanchored = validate_dispatch_option(
        mode="vehicle",
        coords_wgs84=[[104.043, 21.740], [104.040, 21.740]],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "road-main", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648",
        policy={"reportedLandslideBufferM": 55.0, "maxSafeDemSlopeDeg": 30.0},
        road_statuses={"road-main": {"status": "open", "vehiclePassable": "4x4"}},
        road_geometries={"road-main": {"type": "LineString", "coordinates": [[104.040, 21.740], [104.043, 21.740]]}},
        require_road_geometry=True,
        base_point_wgs84=[104.040, 21.740],
        target_point_wgs84=[104.043, 21.740],
        direction="return",
        check_start_anchor=False,
        active_route_coords_wgs84=None,
        landslide_polygons=[],
        grid=None,
    )
    assert not unanchored.ok

    # resume_order() on a suspended outbound order MUST reject a bogus direction="return" stub
    r_ord = api_client.post(
        f"/api/v1/incidents/{inc_id}/dispatch-orders",
        headers=coord_h,
        json=seeded_accounts["valid_dispatch_payload"]("r2-rev-resume-dir"),
    )
    assert r_ord.status_code == 201
    oid = r_ord.json()["id"]
    opt_id = r_ord.json()["options"][0]["id"]
    assert api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "accepted", "choiceId": opt_id, "ifVersion": 1, "expectedHazardRevision": 1},
    ).status_code == 200
    assert api_client.patch(
        f"/api/v1/dispatch-orders/{oid}/phase",
        headers=team_h,
        json={"phase": "en_route", "ifVersion": 2, "expectedHazardRevision": 1},
    ).status_code == 200
    assert api_client.post(
        f"/api/v1/incidents/{inc_id}/road-assessments",
        headers=coord_h,
        json={"roadId": "road-main", "status": "blocked", "vehiclePassable": "none"},
    ).status_code == 201
    cur = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h).json()["items"][0]
    assert cur["status"] == "suspended"

    bogus_return_resume = api_client.post(
        f"/api/v1/dispatch-orders/{oid}/resume",
        headers=coord_h,
        json={
            "ifVersion": cur["version"],
            "expectedHazardRevision": 2,
            "options": [
                {
                    "mode": "vehicle",
                    "isPrimary": True,
                    "direction": "return",
                    "routeGeom": {
                        "type": "LineString",
                        "coordinates": [[104.040, 21.744], [104.040, 21.740]],
                    },
                    "legs": [{"sequenceNo": 0, "kind": "road", "roadId": "road-alt", "fromIndex": 0, "toIndex": 1}],
                }
            ],
        },
    )
    assert bogus_return_resume.status_code in (409, 422), bogus_return_resume.text
