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
            "returnOptions": seeded_accounts["safe_alternate_options"],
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
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO eo_assets (id, incident_id, asset_kind, sensor, acquired_at, object_uri, sha256, geom_geojson)
            VALUES
                ('eo-dem-1', ?, 'dem', 'test', ?, 'che-tao/dem/test.terrain.json', ?, '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}'),
                ('eo-grid-1', ?, 'grid', 'test', ?, 'che-tao/dem/test.grid.bin', ?, '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}')
            """,
            (inc_id, now, meta_obj.sha256, inc_id, now, grid_obj.sha256),
        )
    safe_p0 = list(project_to_wgs84(400020.0, 2400180.0, "EPSG:32648"))
    safe_p1 = list(project_to_wgs84(400080.0, 2400180.0, "EPSG:32648"))
    nd_p1 = list(project_to_wgs84(400180.0, 2400020.0, "EPSG:32648"))

    # Foot leg touching NoData rejects 409
    nodata_payload = {
        **payload,
        "idempotencyKey": "terrain-nd-1",
        "mode": "foot",
        "options": [
            {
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

    # Valid terrain foot order for team2 succeeds
    terrain_ok = {
        **payload,
        "teamId": team2_id,
        "idempotencyKey": "terrain-ok-1",
        "mode": "foot",
        "options": [
            {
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

    # Live OutboxBroker check: rollback emits ZERO events; commit emits dispatch.issued
    broker = app.state.outbox_broker
    received: list[str] = []

    async def _exercise_live() -> None:
        gen = broker.subscribe(inc_id)
        task = asyncio.create_task(anext(gen))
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

        # Commit: valid dispatch -> must deliver dispatch.issued
        ok = await asyncio.to_thread(
            api_client.post,
            f"/api/v1/incidents/{inc_id}/dispatch-orders",
            headers=coord_h,
            json=seeded_accounts["valid_dispatch_payload"]("live-ok-ev"),
        )
        assert ok.status_code == 201
        evt = await asyncio.wait_for(task, timeout=2.0)
        received.append(evt.event_type)
        await gen.aclose()

    asyncio.run(_exercise_live())
    assert received == ["dispatch.issued"]
