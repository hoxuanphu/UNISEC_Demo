from __future__ import annotations

import hashlib
import ipaddress
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives.serialization import load_pem_private_key
from fastapi.testclient import TestClient

from services.api.app import create_app
from services.api.cli import seed_local_workspace
from services.api.config import ApiSettings, load_settings
from services.api.tls import generate_local_tls_cert


def test_workspace_cross_incident_isolation_and_revision_replay(
    api_client: TestClient, seeded_accounts, storage, media
):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    # Listing incidents only exposes incidents the actor belongs to
    coord_list = api_client.get("/api/v1/incidents", headers=coord_h)
    assert coord_list.status_code == 200
    items = coord_list.json()
    assert len(items) == 1
    assert items[0]["id"] == inc_id
    assert items[0]["code"] == "INC-2026-0412"
    assert items[0]["defaultCrs"] == "EPSG:32648"
    assert items[0]["hazardRevision"] == 1
    assert "coordinator" in items[0]["roles"]
    assert items[0]["latestDatasetVersion"] == "che-tao-2026-09-12-v0.3"

    # Member reads manifest & workspace packet in default_crs
    man_resp = api_client.get(f"/api/v1/incidents/{inc_id}/manifest", headers=coord_h)
    assert man_resp.status_code == 200
    manifest = man_resp.json()
    assert manifest["workspace"]["url"].startswith(f"/api/v1/incidents/{inc_id}/assets/")

    ws = api_client.get(f"/api/v1/incidents/{inc_id}/workspace", headers=coord_h)
    assert ws.status_code == 200
    packet = ws.json()
    assert packet["crs"] == "EPSG:32648" and packet["incident"]["id"] == "INC-2026-0412"

    # Member can fetch the workspace asset referenced by the manifest with matching SHA-256
    asset_resp = api_client.get(manifest["workspace"]["url"], headers=res_h)
    assert asset_resp.status_code == 200
    assert len(asset_resp.content) == manifest["workspace"]["byteLength"]
    assert hashlib.sha256(asset_resp.content).hexdigest() == manifest["workspace"]["sha256"]

    # User from another incident gets 403 on workspace, manifest, and assets
    assert api_client.get(f"/api/v1/incidents/{inc_id}/workspace", headers=other_h).status_code == 403
    assert api_client.get(f"/api/v1/incidents/{inc_id}/manifest", headers=other_h).status_code == 403
    assert api_client.get(manifest["workspace"]["url"], headers=other_h).status_code == 403

    # Path traversal and cross-incident asset reads are rejected
    other_inc_id = seeded_accounts["other_incident_id"]
    media.write_object("geo", f"{other_inc_id}/secret.json", b'{"secret": true}')
    traversal = api_client.get(
        f"/api/v1/incidents/{inc_id}/assets/%2e%2e/{other_inc_id}/secret.json",
        headers=coord_h,
    )
    assert traversal.status_code in (400, 403, 404, 422)
    cross_prefix = api_client.get(
        f"/api/v1/incidents/{inc_id}/assets/{other_inc_id}/secret.json",
        headers=coord_h,
    )
    assert cross_prefix.status_code in (403, 404)

    # Non-coordinator cannot publish a revision
    denied = api_client.post(
        f"/api/v1/incidents/{inc_id}/revisions/publish",
        headers=res_h,
        json={"expectedHazardRevision": 1},
    )
    assert denied.status_code == 403

    # Publish revision requires matching expectedHazardRevision
    stale = api_client.post(
        f"/api/v1/incidents/{inc_id}/revisions/publish",
        headers=coord_h,
        json={"expectedHazardRevision": 999},
    )
    assert stale.status_code == 409

    pub = api_client.post(
        f"/api/v1/incidents/{inc_id}/revisions/publish",
        headers=coord_h,
        json={"expectedHazardRevision": 1, "note": "Field check snapshot"},
    )
    assert pub.status_code == 201 and pub.json()["versionNo"] == 2
    assert pub.json()["reviewStatus"] == "published"
    assert pub.json()["datasetVersion"] != packet["datasetVersion"]

    # Outbox event and audit log were recorded atomically
    with storage.read() as tx:
        events = tx.fetchall(
            "SELECT cursor, event_type, payload FROM outbox_events WHERE incident_id = ? ORDER BY cursor",
            (inc_id,),
        )
        audits = tx.fetchall(
            "SELECT action FROM audit_logs WHERE incident_id = ? AND action = 'revision.published'",
            (inc_id,),
        )
    assert len(events) == 1
    assert events[0]["cursor"] == 1
    assert events[0]["event_type"] == "revision.published"
    assert len(audits) == 1

    # Revisions list includes v1 and v2
    revs = api_client.get(f"/api/v1/incidents/{inc_id}/revisions", headers=coord_h)
    assert revs.status_code == 200
    assert [r["versionNo"] for r in revs.json()] == [1, 2]

    # Historical revision 1 remains immutable and replayable
    rev1 = api_client.get(f"/api/v1/incidents/{inc_id}/workspace?revision=1", headers=coord_h)
    assert rev1.status_code == 200 and rev1.json()["datasetVersion"] == packet["datasetVersion"]

    # Latest workspace now returns revision 2
    rev2 = api_client.get(f"/api/v1/incidents/{inc_id}/workspace", headers=coord_h)
    assert rev2.status_code == 200 and rev2.json()["datasetVersion"] == pub.json()["datasetVersion"]

    # EO asset listing supports bbox filtering
    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO eo_assets (
                id, incident_id, asset_kind, sensor, acquired_at, gsd_m, cloud_pct,
                object_uri, sha256, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES
                ('eo-in', ?, 'optical', 'PlanetScope', '2026-09-12T03:43:00Z', 3.0, 12.0,
                 'che-tao/in.webp', 'aaa',
                 '{"type":"Polygon","coordinates":[[[104.04,21.74],[104.06,21.74],[104.06,21.76],[104.04,21.76],[104.04,21.74]]]}',
                 104.04, 21.74, 104.06, 21.76),
                ('eo-out', ?, 'sar', 'Sentinel-1', '2026-09-12T05:00:00Z', 10.0, NULL,
                 'che-tao/out.webp', 'bbb',
                 '{"type":"Polygon","coordinates":[[[106.0,22.0],[106.1,22.0],[106.1,22.1],[106.0,22.1],[106.0,22.0]]]}',
                 106.0, 22.0, 106.1, 22.1)
            """,
            (inc_id, inc_id),
        )
    filtered = api_client.get(
        f"/api/v1/incidents/{inc_id}/eo-assets?bbox=104.0,21.7,104.1,21.8",
        headers=coord_h,
    )
    assert filtered.status_code == 200
    assert [a["id"] for a in filtered.json()] == ["eo-in"]


def test_public_summary_hides_pii_and_sos_coordinates(api_client: TestClient, seeded_accounts, storage):
    inc_id = seeded_accounts["incident_id"]
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO field_submissions(id, incident_id, author_id, device_id, role, kind, location_source, observed_at, submitted_at, note, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status, version, idempotency_key) "
            "VALUES ('sos-1', ?, ?, 'dev-1', 'resident', 'help', 'device', '2026-09-12T10:00:00Z', '2026-09-12T10:00:00Z', 'Call 0912345678', '{\"type\":\"Point\",\"coordinates\":[104.041234,21.745678]}', 104.041234, 21.745678, 104.041234, 21.745678, 'pending', 1, 'k-sos')",
            (inc_id, seeded_accounts["resident"]["id"]),
        )
        tx.execute(
            "INSERT INTO field_submissions(id, incident_id, author_id, device_id, role, kind, location_source, observed_at, submitted_at, note, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status, version, idempotency_key) "
            "VALUES ('warn-1', ?, ?, 'dev-1', 'resident', 'suspected-landslide', 'map', '2026-09-12T10:01:00Z', '2026-09-12T10:01:00Z', 'Slope crack', '{\"type\":\"Point\",\"coordinates\":[104.041234,21.745678]}', 104.041234, 21.745678, 104.041234, 21.745678, 'checked', 1, 'k-warn')",
            (inc_id, seeded_accounts["resident"]["id"]),
        )
        tx.execute(
            "INSERT INTO field_submissions(id, incident_id, author_id, device_id, role, kind, location_source, observed_at, submitted_at, note, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status, version, idempotency_key) "
            "VALUES ('warn-rej', ?, ?, 'dev-1', 'resident', 'road-damage', 'map', '2026-09-12T10:02:00Z', '2026-09-12T10:02:00Z', 'False alarm', '{\"type\":\"Point\",\"coordinates\":[104.05,21.75]}', 104.05, 21.75, 104.05, 21.75, 'rejected', 1, 'k-rej')",
            (inc_id, seeded_accounts["resident"]["id"]),
        )
    pub = api_client.get(f"/api/v1/incidents/{inc_id}/public-summary")
    assert pub.status_code == 200
    body = pub.json()
    assert body["incidentId"] == inc_id
    assert body["code"] == "INC-2026-0412"
    assert body["requests"] == 1
    assert len(body["warnings"]) == 1
    assert body["warnings"][0]["kind"] == "suspected-landslide"
    assert body["warnings"][0]["reviewStatus"] == "checked"
    assert body["warnings"][0]["latitude"] == 21.746 and body["warnings"][0]["longitude"] == 104.041
    raw = pub.text
    assert "0912345678" not in raw and "21.745678" not in raw and "sos-1" not in raw
    assert "warn-1" not in raw and "Slope crack" not in raw and "resident@dear.local" not in raw

    # Nonexistent incident returns 404
    assert api_client.get("/api/v1/incidents/does-not-exist/public-summary").status_code == 404


def test_seed_refuses_production_and_gen_cert_creates_valid_pem(tmp_path: Path):
    prod_settings = load_settings(
        {
            "DEAR_ENV": "production",
            "DEAR_JWT_SECRET": "p" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "p.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "m"),
        }
    )
    with pytest.raises(RuntimeError, match="production"):
        seed_local_workspace(prod_settings)

    cert_path = tmp_path / "tls" / "cert.pem"
    key_path = tmp_path / "tls" / "key.pem"
    generate_local_tls_cert(cert_path, key_path, extra_sans=["192.168.10.25", "dear.local"])
    assert cert_path.is_file() and key_path.is_file()

    cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
    private_key = load_pem_private_key(key_path.read_bytes(), password=None)
    assert private_key.public_key().public_numbers() == cert.public_key().public_numbers()

    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    dns_names = set(san.get_values_for_type(x509.DNSName))
    ip_addrs = set(san.get_values_for_type(x509.IPAddress))
    assert "localhost" in dns_names
    assert "dear.local" in dns_names
    assert ipaddress.IPv4Address("127.0.0.1") in ip_addrs
    assert ipaddress.IPv4Address("192.168.10.25") in ip_addrs

    # Verify dev seed imports che-tao scenario cleanly and is idempotent
    dev_settings = load_settings(
        {
            "DEAR_ENV": "development",
            "DEAR_JWT_SECRET": "d" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "dev.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "media"),
        }
    )
    summary = seed_local_workspace(dev_settings)
    assert summary["incidentId"] == "inc-che-tao"
    assert summary["teamCode"] == "CH-05"
    assert summary["datasetVersion"] == "che-tao-2026-09-12-v0.3"
    assert (tmp_path / "media" / "geo" / "che-tao" / "terrain" / "che_tao_v2_tex.glb").is_file()

    # Running seed a second time is idempotent
    summary2 = seed_local_workspace(dev_settings)
    assert summary2["incidentId"] == "inc-che-tao"

    app = create_app(settings=dev_settings)
    try:
        with TestClient(app) as client:
            coord_pw = summary["users"]["coord@dear.local"]["password"]
            login = client.post(
                "/api/v1/auth/login",
                json={"email": "coord@dear.local", "password": coord_pw},
            )
            assert login.status_code == 200
            headers = {"Authorization": f"Bearer {login.json()['accessToken']}"}

            man = client.get("/api/v1/incidents/inc-che-tao/manifest", headers=headers)
            assert man.status_code == 200
            m = man.json()
            assert m["terrain"]["glb"]["url"] == "/api/v1/incidents/inc-che-tao/assets/terrain/che_tao_v2_tex.glb"

            ws = client.get("/api/v1/incidents/inc-che-tao/workspace", headers=headers)
            assert ws.status_code == 200
            assert ws.json()["crs"] == "EPSG:32648"
            assert ws.json()["incident"]["id"] == "INC-2026-0412"

            eo = client.get("/api/v1/incidents/inc-che-tao/eo-assets", headers=headers)
            assert eo.status_code == 200
            assert len(eo.json()) > 0
    finally:
        app.state.storage.close()


def test_static_dist_mount_does_not_shadow_api_or_health(tmp_path: Path):
    dist = tmp_path / "dist"
    assets_dir = dist / "assets"
    assets_dir.mkdir(parents=True)
    (dist / "index.html").write_text("<html><body>DEAR SPA</body></html>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('dear');", encoding="utf-8")

    settings = ApiSettings(
        env="test",
        sqlite_path=tmp_path / "s.sqlite",
        media_root=tmp_path / "m",
        jwt_secret="t" * 40,
        serve_static=True,
        static_dir=dist,
    )
    app = create_app(settings=settings)
    try:
        with TestClient(app) as client:
            assert client.get("/health").status_code == 200
            assert client.get("/api/v1/unknown-route").status_code == 404
            assert "DEAR SPA" in client.get("/").text
            assert "DEAR SPA" in client.get("/ops/dashboard").text
            js = client.get("/assets/app.js")
            assert js.status_code == 200 and "dear" in js.text
    finally:
        app.state.storage.close()
