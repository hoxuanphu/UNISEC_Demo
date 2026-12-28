from __future__ import annotations

from fastapi.testclient import TestClient

from services.api.services import gis as gis_service
from services.api.storage.sqlite.store import SqliteStorageBackend


def _seed_submission_and_road(
    storage: SqliteStorageBackend,
    *,
    incident_id: str,
    author_id: str,
    submission_id: str,
    road_id: str,
    network_version: str = "v1",
) -> None:
    now = "2026-09-12T01:00:00Z"
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO field_submissions (
                id, incident_id, author_id, role, kind, location_source,
                submitted_at, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES (?, ?, ?, 'coordinator', 'suspected-landslide', 'map', ?,
                    '{"type":"Point","coordinates":[104.04,21.74]}', 104.04, 21.74, 104.04, 21.74)
            """,
            (submission_id, incident_id, author_id, now),
        )
        tx.execute(
            """
            INSERT INTO road_segments (
                id, incident_id, network_version, code, name_i18n, road_class,
                length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES (?, ?, ?, ?, '["Road","Road"]', 'secondary', 250.0,
                    '{"type":"LineString","coordinates":[[104.04,21.74],[104.045,21.745]]}',
                    104.04, 21.74, 104.045, 21.745)
            """,
            (road_id, incident_id, network_version, road_id.upper()),
        )


def test_landslide_optimistic_lock_and_atomic_gis_publication(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    poly = {
        "type": "MultiPolygon",
        "coordinates": [[[[104.04, 21.74], [104.042, 21.74], [104.042, 21.742], [104.04, 21.742], [104.04, 21.74]]]],
    }

    # Resident cannot create landslide
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=res_h,
            json={"name": "LS-1", "state": "occurred", "part": "source", "sources": ["field"], "geom": poly},
        ).status_code
        == 403
    )

    created = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "LS-1", "state": "occurred", "part": "source", "sources": ["field"], "geom": poly},
    )
    assert created.status_code == 201 and created.json()["version"] == 1
    ls_id = created.json()["id"]

    # Optimistic lock conflict
    assert (
        api_client.patch(
            f"/api/v1/landslides/{ls_id}",
            headers=coord_h,
            json={"name": "LS-1b", "ifVersion": 9},
        ).status_code
        == 409
    )
    updated = api_client.patch(
        f"/api/v1/landslides/{ls_id}",
        headers=coord_h,
        json={"name": "LS-1b", "reviewStatus": "reviewed", "ifVersion": 1},
    )
    assert updated.status_code == 200 and updated.json()["version"] == 2
    assert updated.json()["reviewStatus"] == "reviewed"

    # Atomic GIS publication rolls back completely if one item is invalid
    bad_pub = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={
            "datasetVersion": "che-tao-2026-09-12-v0.3",
            "layers": [
                {
                    "id": "lyr-1",
                    "layerKind": "geojson",
                    "name": "Valid",
                    "visible": True,
                    "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                }
            ],
            "savedRoutes": [{"id": "rt-bad", "networkVersion": "v1", "geom": {"type": "InvalidGeom", "coordinates": []}}],
            "scenarioEdits": [],
        },
    )
    assert bad_pub.status_code == 422
    assert api_client.get(f"/api/v1/incidents/{inc_id}/gis-layers", headers=coord_h).json()["items"] == []
    assert api_client.get(f"/api/v1/incidents/{inc_id}/saved-routes", headers=coord_h).json()["items"] == []

    with storage.read() as tx:
        assert (
            tx.fetchone(
                "SELECT COUNT(*) AS cnt FROM outbox_events WHERE incident_id = ? AND event_type = 'gis.published'",
                (inc_id,),
            )["cnt"]
            == 0
        )

    good_pub = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={
            "datasetVersion": "che-tao-2026-09-12-v0.3",
            "layers": [
                {
                    "id": "lyr-1",
                    "layerKind": "geojson",
                    "name": "Valid",
                    "visible": True,
                    "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                }
            ],
            "savedRoutes": [
                {
                    "id": "rt-1",
                    "networkVersion": "v1",
                    "geom": {"type": "LineString", "coordinates": [[104.04, 21.74], [104.045, 21.745]]},
                }
            ],
            "scenarioEdits": [{"target": {"type": "road", "id": "R1"}, "change": {"kind": "status"}}],
        },
    )
    assert good_pub.status_code == 201
    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/gis-layers", headers=coord_h).json()["items"]) == 1
    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/saved-routes", headers=coord_h).json()["items"]) == 1

    with storage.read() as tx:
        ev = tx.fetchone(
            "SELECT cursor, event_type FROM outbox_events WHERE incident_id = ? AND event_type = 'gis.published'",
            (inc_id,),
        )
        assert ev is not None and int(ev["cursor"]) >= 1
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM scenario_edits WHERE incident_id = ?", (inc_id,))["cnt"] == 1


def test_landslide_rbac_cross_incident_and_delete_optimistic_lock(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    rev_h = seeded_accounts["rs_reviewer"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    team_h = seeded_accounts["rescue_team"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    poly = {
        "type": "Polygon",
        "coordinates": [[[104.04, 21.74], [104.042, 21.74], [104.042, 21.742], [104.04, 21.742], [104.04, 21.74]]],
    }

    # RS reviewer can create and read landslides; resident / rescue_team / other_incident_user cannot
    created = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=rev_h,
        json={"name": "RS-LS-1", "state": "potential", "part": "runout", "sources": ["sar"], "geom": poly},
    )
    assert created.status_code == 201
    ls_id = created.json()["id"]
    assert created.json()["geom"]["type"] == "MultiPolygon"

    assert api_client.get(f"/api/v1/incidents/{inc_id}/landslides", headers=res_h).status_code == 403
    assert api_client.get(f"/api/v1/incidents/{inc_id}/landslides", headers=team_h).status_code == 403
    assert api_client.get(f"/api/v1/incidents/{inc_id}/landslides", headers=other_h).status_code == 403
    assert api_client.post(f"/api/v1/incidents/{inc_id}/landslides", headers=other_h, json={"name": "X", "state": "occurred", "part": "source", "geom": poly}).status_code == 403
    assert api_client.patch(f"/api/v1/landslides/{ls_id}", headers=other_h, json={"name": "Hijack", "ifVersion": 1}).status_code == 403
    assert api_client.delete(f"/api/v1/landslides/{ls_id}?ifVersion=1", headers=other_h).status_code == 403

    # Cross-incident forbidden on GIS endpoints
    assert api_client.get(f"/api/v1/incidents/{inc_id}/gis-layers", headers=other_h).status_code == 403
    assert api_client.get(f"/api/v1/incidents/{inc_id}/saved-routes", headers=other_h).status_code == 403
    assert api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=other_h,
        json={"datasetVersion": "v1", "layers": [], "savedRoutes": [], "scenarioEdits": []},
    ).status_code == 403

    # DELETE optimistic lock mismatch (query & body)
    del_q_bad = api_client.delete(f"/api/v1/landslides/{ls_id}?ifVersion=99", headers=coord_h)
    assert del_q_bad.status_code == 409
    assert del_q_bad.json()["currentVersion"] == 1

    del_b_bad = api_client.request(
        "DELETE",
        f"/api/v1/landslides/{ls_id}",
        headers=coord_h,
        json={"ifVersion": 2},
    )
    assert del_b_bad.status_code == 409

    # Non-strict int ifVersion rejected
    assert (
        api_client.patch(
            f"/api/v1/landslides/{ls_id}",
            headers=coord_h,
            json={"name": "BadType", "ifVersion": "1"},
        ).status_code
        == 422
    )

    # Valid DELETE with matching ifVersion
    del_ok = api_client.delete(f"/api/v1/landslides/{ls_id}?ifVersion=1", headers=coord_h)
    assert del_ok.status_code == 200
    assert api_client.get(f"/api/v1/incidents/{inc_id}/landslides", headers=coord_h).json()["items"] == []
    assert api_client.delete(f"/api/v1/landslides/{ls_id}?ifVersion=1", headers=coord_h).status_code == 404


def test_landslide_evidence_links_and_road_links_same_incident_only(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    other_inc_id = seeded_accounts["other_incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    _seed_submission_and_road(
        storage,
        incident_id=inc_id,
        author_id=seeded_accounts["coordinator"]["id"],
        submission_id="sub-same",
        road_id="road-same",
    )
    _seed_submission_and_road(
        storage,
        incident_id=other_inc_id,
        author_id=seeded_accounts["other_incident_user"]["id"],
        submission_id="sub-other",
        road_id="road-other",
    )

    poly = {
        "type": "MultiPolygon",
        "coordinates": [[[[104.04, 21.74], [104.042, 21.74], [104.042, 21.742], [104.04, 21.742], [104.04, 21.74]]]],
    }

    # Cross-incident submissionId -> 403
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "LS-bad-sub",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "submissionIds": ["sub-other"],
            },
        ).status_code
        == 403
    )

    # Missing submissionId -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "LS-missing-sub",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "submissionIds": ["sub-does-not-exist"],
            },
        ).status_code
        == 422
    )

    # Cross-incident roadLink -> 403
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "LS-bad-road",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "roadLinks": [
                    {"roadId": "road-other", "networkVersion": "v1", "relation": "affected", "fromM": 10.0, "toM": 50.0}
                ],
            },
        ).status_code
        == 403
    )

    # Invalid roadLink span (toM < fromM) -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "LS-bad-span",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "roadLinks": [
                    {"roadId": "road-same", "networkVersion": "v1", "relation": "affected", "fromM": 50.0, "toM": 10.0}
                ],
            },
        ).status_code
        == 422
    )

    # Valid same-incident evidence link and road link
    created = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={
            "name": "LS-linked",
            "state": "occurred",
            "part": "deposit",
            "sources": ["field", "optical"],
            "basis": "Confirmed on road",
            "geom": poly,
            "submissionIds": ["sub-same"],
            "roadLinks": [
                {"roadId": "road-same", "networkVersion": "v1", "relation": "affected", "fromM": 0.0, "toM": 120.0}
            ],
        },
    )
    assert created.status_code == 201
    body = created.json()
    assert body["submissionIds"] == ["sub-same"]
    assert len(body["roadLinks"]) == 1
    assert body["roadLinks"][0]["roadId"] == "road-same"
    assert body["bbox"] == [104.04, 21.74, 104.042, 21.742]

    # Patch cannot link cross-incident submission either
    assert (
        api_client.patch(
            f"/api/v1/landslides/{body['id']}",
            headers=coord_h,
            json={"submissionIds": ["sub-other"], "ifVersion": 1},
        ).status_code
        == 403
    )


def test_gis_validation_base64_rejection_and_atomic_rollback_on_late_error(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    poly = {
        "type": "MultiPolygon",
        "coordinates": [[[[104.04, 21.74], [104.042, 21.74], [104.042, 21.742], [104.04, 21.742], [104.04, 21.74]]]],
    }

    # Invalid WGS84 coordinates & unclosed polygon ring
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "OutOfBounds",
                "state": "occurred",
                "part": "source",
                "geom": {
                    "type": "Polygon",
                    "coordinates": [[[181.0, 21.74], [181.1, 21.74], [181.1, 21.75], [181.0, 21.74]]],
                },
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "Unclosed",
                "state": "occurred",
                "part": "source",
                "geom": {
                    "type": "Polygon",
                    "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.75]]],
                },
            },
        ).status_code
        == 422
    )

    # Reject Base64 data URI in GIS layer properties, saved route metadata, landslide basis, and publication scenarioEdits
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-layers",
            headers=coord_h,
            json={
                "layerKind": "geojson",
                "name": "InlineBlob",
                "visible": True,
                "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                "properties": {"icon": "data:image/png;base64,iVBORw0KGgo="},
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/saved-routes",
            headers=coord_h,
            json={
                "networkVersion": "v1",
                "geom": {"type": "LineString", "coordinates": [[104.04, 21.74], [104.05, 21.75]]},
                "routeMetadata": {"attachment": "data:application/octet-stream;base64,AAAA"},
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "LS-b64",
                "state": "occurred",
                "part": "source",
                "basis": "see data:image/jpeg;base64,/9j/4AAQ",
                "geom": poly,
            },
        ).status_code
        == 422
    )

    # Saved route rejects non-LineString or single-point LineString
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/saved-routes",
            headers=coord_h,
            json={"networkVersion": "v1", "geom": {"type": "Point", "coordinates": [104.04, 21.74]}},
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/saved-routes",
            headers=coord_h,
            json={"networkVersion": "v1", "geom": {"type": "LineString", "coordinates": [[104.04, 21.74]]}},
        ).status_code
        == 422
    )

    # Atomic rollback when layer & savedRoute succeed first, then scenarioEdits fails due to Base64
    late_fail = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={
            "datasetVersion": "che-tao-2026-09-12-v0.3",
            "layers": [
                {
                    "id": "lyr-rollback-check",
                    "layerKind": "aoi",
                    "name": "ShouldRollback",
                    "visible": True,
                    "geom": {"type": "Polygon", "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.75], [104.04, 21.74]]]},
                }
            ],
            "savedRoutes": [
                {
                    "id": "rt-rollback-check",
                    "networkVersion": "v1",
                    "geom": {"type": "LineString", "coordinates": [[104.04, 21.74], [104.05, 21.75]]},
                }
            ],
            "scenarioEdits": [
                {"target": {"type": "road", "id": "R1"}, "change": {"preview": "data:image/png;base64,AAAA"}}
            ],
        },
    )
    assert late_fail.status_code == 422

    with storage.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM user_gis_layers WHERE incident_id = ?", (inc_id,))["cnt"] == 0
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM saved_routes WHERE incident_id = ?", (inc_id,))["cnt"] == 0
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM scenario_edits WHERE incident_id = ?", (inc_id,))["cnt"] == 0
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM outbox_events WHERE incident_id = ?", (inc_id,))["cnt"] == 0
        assert tx.fetchone("SELECT COUNT(*) AS cnt FROM audit_logs WHERE incident_id = ?", (inc_id,))["cnt"] == 0


def test_gis_layer_geometries_size_caps_version_conflict_rollback_and_hazard_hook(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    # GeometryCollection & MultiLineString supported with accurate bbox
    gc_resp = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-layers",
        headers=coord_h,
        json={
            "id": "lyr-gc",
            "layerKind": "drawing",
            "name": "Composite",
            "visible": True,
            "geom": {
                "type": "GeometryCollection",
                "geometries": [
                    {"type": "MultiPoint", "coordinates": [[104.0, 21.7], [104.02, 21.72]]},
                    {
                        "type": "MultiLineString",
                        "coordinates": [[[104.01, 21.71], [104.05, 21.76]]],
                    },
                ],
            },
        },
    )
    assert gc_resp.status_code == 201
    assert gc_resp.json()["bbox"] == [104.0, 21.7, 104.05, 21.76]

    # Nested GeometryCollection rejected
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-layers",
            headers=coord_h,
            json={
                "layerKind": "geojson",
                "name": "NestedGC",
                "visible": True,
                "geom": {
                    "type": "GeometryCollection",
                    "geometries": [
                        {
                            "type": "GeometryCollection",
                            "geometries": [{"type": "Point", "coordinates": [104.04, 21.74]}],
                        }
                    ],
                },
            },
        ).status_code
        == 422
    )

    # Oversized properties / basis / name rejected
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-layers",
            headers=coord_h,
            json={
                "layerKind": "geojson",
                "name": "TooBigProps",
                "visible": True,
                "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                "properties": {"blob": "x" * 33_000},
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "N" * 260,
                "state": "occurred",
                "part": "source",
                "geom": {"type": "Polygon", "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.74]]]},
            },
        ).status_code
        == 422
    )

    # Publication version conflict on existing layer rolls back savedRoutes/scenarioEdits/outbox
    conflict_pub = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={
            "datasetVersion": "che-tao-v0.4",
            "layers": [
                {
                    "id": "lyr-gc",
                    "layerKind": "drawing",
                    "name": "StaleUpdate",
                    "visible": False,
                    "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                    "ifVersion": 99,
                }
            ],
            "savedRoutes": [
                {
                    "id": "rt-should-rollback",
                    "networkVersion": "v1",
                    "geom": {"type": "LineString", "coordinates": [[104.04, 21.74], [104.05, 21.75]]},
                }
            ],
            "scenarioEdits": [{"target": {"type": "road", "id": "R1"}, "change": {"kind": "status"}}],
        },
    )
    assert conflict_pub.status_code == 409
    assert api_client.get(f"/api/v1/incidents/{inc_id}/saved-routes", headers=coord_h).json()["items"] == []

    # Matching ifVersion updates lyr-gc to version 2 and increments monotonic outbox cursor
    pub1 = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={
            "datasetVersion": "che-tao-v0.4",
            "layers": [
                {
                    "id": "lyr-gc",
                    "layerKind": "drawing",
                    "name": "CompositeUpdated",
                    "visible": False,
                    "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                    "ifVersion": 1,
                }
            ],
            "savedRoutes": [],
            "scenarioEdits": [],
        },
    )
    assert pub1.status_code == 201
    assert pub1.json()["layers"][0]["version"] == 2
    pub2 = api_client.post(
        f"/api/v1/incidents/{inc_id}/gis-publications",
        headers=coord_h,
        json={"datasetVersion": "che-tao-v0.5", "layers": [], "savedRoutes": [], "scenarioEdits": []},
    )
    assert pub2.status_code == 201
    assert pub2.json()["eventCursor"] > pub1.json()["eventCursor"]

    # Task 7 hazard hook fires on confirmed landslide create/patch/delete, not unreviewed
    calls: list[dict] = []
    prev_hook = gis_service.on_confirmed_landslide_change

    def _spy_hook(tx, incident_id, *, affected_road_ids, affected_landslide_bbox, reason, actor_id):
        calls.append(
            {
                "incident_id": incident_id,
                "affected_road_ids": set(affected_road_ids),
                "bbox": affected_landslide_bbox,
                "reason": reason,
                "actor_id": actor_id,
            }
        )

    gis_service.on_confirmed_landslide_change = _spy_hook
    try:
        poly = {"type": "Polygon", "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.74]]]}
        unrev = api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={"name": "Unrev", "state": "potential", "part": "source", "geom": poly},
        )
        assert unrev.status_code == 201
        assert calls == []

        # Promote to reviewed -> hook fires
        rev = api_client.patch(
            f"/api/v1/landslides/{unrev.json()['id']}",
            headers=coord_h,
            json={"reviewStatus": "reviewed", "ifVersion": 1},
        )
        assert rev.status_code == 200
        assert len(calls) == 1 and calls[0]["reason"] == "landslide_updated"

        # Delete confirmed -> hook fires
        deleted = api_client.delete(
            f"/api/v1/landslides/{unrev.json()['id']}?ifVersion=2",
            headers=coord_h,
        )
        assert deleted.status_code == 200
        assert len(calls) == 2 and calls[1]["reason"] == "landslide_deleted"
    finally:
        gis_service.on_confirmed_landslide_change = prev_hook


def test_gis_publish_requires_gis_publish_and_delete_requires_if_version(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    rev_h = seeded_accounts["rs_reviewer"]["headers"]

    # rs_reviewer has gis:write (can save draft layers) but NOT gis:publish -> 403 on gis-publications
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-layers",
            headers=rev_h,
            json={
                "layerKind": "geojson",
                "name": "ReviewerDraft",
                "visible": True,
                "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
            },
        ).status_code
        == 201
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-publications",
            headers=rev_h,
            json={"datasetVersion": "v-rev", "layers": [], "savedRoutes": [], "scenarioEdits": []},
        ).status_code
        == 403
    )
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/gis-publications",
            headers=coord_h,
            json={"datasetVersion": "v-coord", "layers": [], "savedRoutes": [], "scenarioEdits": []},
        ).status_code
        == 201
    )

    # DELETE without ifVersion (no query, no body, or empty JSON body) -> 422 and keeps record
    poly = {
        "type": "Polygon",
        "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.74]]],
    }
    created = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={"name": "MustLock", "state": "occurred", "part": "source", "geom": poly},
    )
    assert created.status_code == 201
    ls_id = created.json()["id"]

    assert api_client.delete(f"/api/v1/landslides/{ls_id}", headers=coord_h).status_code == 422
    assert (
        api_client.request("DELETE", f"/api/v1/landslides/{ls_id}", headers=coord_h, json={}).status_code
        == 422
    )
    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/landslides", headers=coord_h).json()["items"]) == 1

    # Valid DELETE with body ifVersion succeeds
    assert (
        api_client.request(
            "DELETE",
            f"/api/v1/landslides/{ls_id}",
            headers=coord_h,
            json={"ifVersion": 1},
        ).status_code
        == 200
    )


def test_cross_incident_road_link_id_forbidden_and_metadata_patch_skips_hazard_hook(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    other_inc_id = seeded_accounts["other_incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    _seed_submission_and_road(
        storage,
        incident_id=inc_id,
        author_id=seeded_accounts["coordinator"]["id"],
        submission_id="sub-r4-1",
        road_id="road-r4-1",
    )
    _seed_submission_and_road(
        storage,
        incident_id=other_inc_id,
        author_id=seeded_accounts["other_incident_user"]["id"],
        submission_id="sub-r4-other",
        road_id="road-r4-other",
    )

    poly = {
        "type": "Polygon",
        "coordinates": [[[104.04, 21.74], [104.05, 21.74], [104.05, 21.75], [104.04, 21.74]]],
    }

    # Create landslide in other_inc_id with explicit roadLink id 'lrl-shared-id'
    other_ls = api_client.post(
        f"/api/v1/incidents/{other_inc_id}/landslides",
        headers=other_h,
        json={
            "name": "OtherLS",
            "state": "occurred",
            "part": "source",
            "geom": poly,
            "roadLinks": [
                {
                    "id": "lrl-shared-id",
                    "roadId": "road-r4-other",
                    "networkVersion": "v1",
                    "relation": "affected",
                    "fromM": 0.0,
                    "toM": 20.0,
                }
            ],
        },
    )
    assert other_ls.status_code == 201

    # Reusing 'lrl-shared-id' from inc_id -> 403 ForbiddenError (not 409 leak)
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "ProbeCrossId",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "roadLinks": [
                    {
                        "id": "lrl-shared-id",
                        "roadId": "road-r4-1",
                        "networkVersion": "v1",
                        "relation": "affected",
                        "fromM": 0.0,
                        "toM": 10.0,
                    }
                ],
            },
        ).status_code
        == 403
    )

    # Same-incident collision with another landslide's link id -> 409
    first_same = api_client.post(
        f"/api/v1/incidents/{inc_id}/landslides",
        headers=coord_h,
        json={
            "name": "Same1",
            "state": "occurred",
            "part": "source",
            "geom": poly,
            "roadLinks": [
                {
                    "id": "lrl-inc1-only",
                    "roadId": "road-r4-1",
                    "networkVersion": "v1",
                    "relation": "affected",
                    "fromM": 0.0,
                    "toM": 10.0,
                }
            ],
        },
    )
    assert first_same.status_code == 201
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "Same2",
                "state": "occurred",
                "part": "source",
                "geom": poly,
                "roadLinks": [
                    {
                        "id": "lrl-inc1-only",
                        "roadId": "road-r4-1",
                        "networkVersion": "v1",
                        "relation": "affected",
                        "fromM": 0.0,
                        "toM": 10.0,
                    }
                ],
            },
        ).status_code
        == 409
    )

    # Metadata-only PATCH on confirmed landslide must NOT fire hazard hook;
    # geom/state/part/roadLinks edits DO fire hazard hook
    calls: list[dict] = []
    prev_hook = gis_service.on_confirmed_landslide_change

    def _spy_hook(tx, incident_id, *, affected_road_ids, affected_landslide_bbox, reason, actor_id):
        calls.append({"reason": reason, "road_ids": set(affected_road_ids)})

    gis_service.on_confirmed_landslide_change = _spy_hook
    try:
        confirmed = api_client.post(
            f"/api/v1/incidents/{inc_id}/landslides",
            headers=coord_h,
            json={
                "name": "ConfirmedLS",
                "state": "potential",
                "part": "source",
                "reviewStatus": "reviewed",
                "geom": poly,
            },
        )
        assert confirmed.status_code == 201
        ls_id = confirmed.json()["id"]
        assert len(calls) == 1

        # Metadata-only edits: name, basis, imageReference, sources, submissionIds
        meta_patch = api_client.patch(
            f"/api/v1/landslides/{ls_id}",
            headers=coord_h,
            json={
                "name": "ConfirmedLS-Renamed",
                "basis": "Updated note",
                "imageReference": "img-1",
                "sources": ["optical"],
                "submissionIds": ["sub-r4-1"],
                "ifVersion": 1,
            },
        )
        assert meta_patch.status_code == 200
        assert len(calls) == 1

        # Hazard-relevant edits: state, part, geom, roadLinks each trigger the hook
        assert (
            api_client.patch(
                f"/api/v1/landslides/{ls_id}",
                headers=coord_h,
                json={"state": "occurred", "ifVersion": 2},
            ).status_code
            == 200
        )
        assert len(calls) == 2

        assert (
            api_client.patch(
                f"/api/v1/landslides/{ls_id}",
                headers=coord_h,
                json={"part": "runout", "ifVersion": 3},
            ).status_code
            == 200
        )
        assert len(calls) == 3

        assert (
            api_client.patch(
                f"/api/v1/landslides/{ls_id}",
                headers=coord_h,
                json={
                    "geom": {
                        "type": "Polygon",
                        "coordinates": [[[104.041, 21.741], [104.051, 21.741], [104.051, 21.751], [104.041, 21.741]]],
                    },
                    "ifVersion": 4,
                },
            ).status_code
            == 200
        )
        assert len(calls) == 4

        assert (
            api_client.patch(
                f"/api/v1/landslides/{ls_id}",
                headers=coord_h,
                json={
                    "roadLinks": [
                        {
                            "roadId": "road-r4-1",
                            "networkVersion": "v1",
                            "relation": "threatens",
                            "fromM": 5.0,
                            "toM": 25.0,
                        }
                    ],
                    "ifVersion": 5,
                },
            ).status_code
            == 200
        )
        assert len(calls) == 5
        assert "road-r4-1" in calls[4]["road_ids"]
    finally:
        gis_service.on_confirmed_landslide_change = prev_hook
