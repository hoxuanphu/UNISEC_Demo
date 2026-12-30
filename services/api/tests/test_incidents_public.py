from __future__ import annotations

import hashlib
import ipaddress
import re
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives.serialization import load_pem_private_key
from fastapi.testclient import TestClient

from services.api.app import create_app
from services.api.cli import main as cli_main
from services.api.cli import seed_local_workspace
from services.api.config import ApiSettings, load_settings
from services.api.storage.sqlite.store import SqliteStorageBackend
from services.api.tls import generate_local_tls_cert

_MANIFEST_TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")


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
    assert _MANIFEST_TS_RE.match(pub.json()["snapshotAt"])

    # Published manifest snapshotAt and packet incident.asOf match and satisfy viewer regex
    rev2_manifest = api_client.get(f"/api/v1/incidents/{inc_id}/manifest?revision=2", headers=coord_h).json()
    rev2_packet = api_client.get(f"/api/v1/incidents/{inc_id}/workspace?revision=2", headers=coord_h).json()
    assert _MANIFEST_TS_RE.match(rev2_manifest["snapshotAt"])
    assert rev2_manifest["snapshotAt"] == pub.json()["snapshotAt"]
    assert rev2_packet["incident"]["asOf"] == rev2_manifest["snapshotAt"]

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

            inc_list = client.get("/api/v1/incidents", headers=headers)
            assert inc_list.status_code == 200
            che_tao = next(item for item in inc_list.json() if item["id"] == "inc-che-tao")
            assert che_tao["latestRevisionId"] == summary["revisionId"]

            ws = client.get("/api/v1/incidents/inc-che-tao/workspace", headers=headers)
            assert ws.status_code == 200
            assert ws.json()["crs"] == "EPSG:32648"
            assert ws.json()["incident"]["id"] == "INC-2026-0412"

            eo = client.get("/api/v1/incidents/inc-che-tao/eo-assets", headers=headers)
            assert eo.status_code == 200
            eo_items = eo.json()
            assert len(eo_items) > 0
            assert any(a["assetKind"] == "dem" for a in eo_items)
            sar_items = [a for a in eo_items if a["assetKind"] == "sar"]
            assert len(sar_items) == 7
            assert all(a["objectUri"].startswith("/api/v1/incidents/inc-che-tao/assets/") for a in sar_items)
            assert all(a["bbox"] is not None and len(a["bbox"]) == 4 for a in sar_items)

            # Verify seeded local-network.json roads exist under local-network-v1.
            check_store = SqliteStorageBackend(dev_settings.sqlite_path)
            try:
                with check_store.read() as tx:
                    local_road_cnt = tx.fetchone(
                        "SELECT COUNT(*) AS c FROM road_segments WHERE incident_id = 'inc-che-tao' AND id LIKE 'local-%'"
                    )["c"]
                    assert local_road_cnt == 42
            finally:
                check_store.close()
    finally:
        app.state.storage.close()


def test_seed_two_incidents_stay_isolated_and_preserve_hashes(tmp_path: Path):
    dev_settings = load_settings(
        {
            "DEAR_ENV": "development",
            "DEAR_JWT_SECRET": "d" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "multi.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "media"),
        }
    )
    s1 = seed_local_workspace(dev_settings, incident_id="inc-che-tao")
    manifest1_path = tmp_path / "media" / "geo" / "che-tao" / "manifest-v1.json"
    manifest1_before = manifest1_path.read_bytes()
    manifest1_hash_before = hashlib.sha256(manifest1_before).hexdigest()

    s2 = seed_local_workspace(dev_settings, incident_id="inc-2")
    assert s2["incidentId"] == "inc-2"
    assert s2["incidentCode"] != s1["incidentCode"]
    assert s2["datasetVersion"] != s1["datasetVersion"]

    manifest1_after = manifest1_path.read_bytes()
    assert manifest1_after == manifest1_before
    manifest2_path = tmp_path / "media" / "geo" / "che-tao-inc-2" / "manifest-v1.json"
    assert manifest2_path.is_file()

    storage = SqliteStorageBackend(dev_settings.sqlite_path)
    try:
        with storage.read() as tx:
            rev1 = tx.fetchone(
                "SELECT manifest_hash, manifest_object_key FROM incident_revisions WHERE incident_id = 'inc-che-tao'"
            )
            rev2 = tx.fetchone(
                "SELECT manifest_hash, manifest_object_key FROM incident_revisions WHERE incident_id = 'inc-2'"
            )
            assert rev1["manifest_hash"] == manifest1_hash_before
            assert rev1["manifest_object_key"] == "che-tao/manifest-v1.json"
            assert rev2["manifest_object_key"] == "che-tao-inc-2/manifest-v1.json"
            assert rev2["manifest_hash"] == hashlib.sha256(manifest2_path.read_bytes()).hexdigest()
            for table in ("communities", "response_sites", "road_segments", "landslide_areas"):
                c1 = tx.fetchone(f"SELECT COUNT(*) AS c FROM {table} WHERE incident_id = 'inc-che-tao'")["c"]
                c2 = tx.fetchone(f"SELECT COUNT(*) AS c FROM {table} WHERE incident_id = 'inc-2'")["c"]
                assert c1 > 0 and c1 == c2
    finally:
        storage.close()

    app = create_app(settings=dev_settings)
    try:
        with TestClient(app) as client:
            coord_pw = s1["users"]["coord@dear.local"]["password"]
            token = client.post(
                "/api/v1/auth/login",
                json={"email": "coord@dear.local", "password": coord_pw},
            ).json()["accessToken"]
            headers = {"Authorization": f"Bearer {token}"}
            m1 = client.get("/api/v1/incidents/inc-che-tao/manifest", headers=headers).json()
            m2 = client.get("/api/v1/incidents/inc-2/manifest", headers=headers).json()
            assert m1["incidentId"] == "INC-2026-0412"
            assert m2["incidentId"] == "INC-2026-0412-inc-2"
            assert m1["workspace"]["url"].startswith("/api/v1/incidents/inc-che-tao/assets/")
            assert m2["workspace"]["url"].startswith("/api/v1/incidents/inc-2/assets/")
    finally:
        app.state.storage.close()


def test_cli_create_user_validates_before_insert_and_preserves_audit_actor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    db_path = tmp_path / "cli.sqlite"
    monkeypatch.setenv("DEAR_ENV", "test")
    monkeypatch.setenv("DEAR_JWT_SECRET", "c" * 40)
    monkeypatch.setenv("DEAR_SQLITE_PATH", str(db_path))
    monkeypatch.setenv("DEAR_MEDIA_ROOT", str(tmp_path / "media"))

    storage = SqliteStorageBackend(db_path)
    storage.migrate()
    try:
        with storage.write() as tx:
            tx.execute(
                """
                INSERT INTO incidents (
                    id, code, title_i18n, data_kind, default_crs, hazard_revision,
                    aoi_geojson, triggered_at, created_at
                )
                VALUES ('inc-cli', 'INC-CLI-1', '["CLI","CLI"]', 'synthetic', 'EPSG:32648', 1,
                        '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}',
                        '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')
                """
            )
    finally:
        storage.close()

    # Invalid role fails before creating any user row
    with pytest.raises(SystemExit):
        cli_main(
            [
                "create-user",
                "--email",
                "orphan@dear.local",
                "--full-name",
                "Orphan User",
                "--password",
                "StrongPassword!1",
                "--incident-id",
                "inc-cli",
                "--role",
                "superadmin",
            ]
        )

    # Mismatched --incident-id / --role also fails without inserting a user
    with pytest.raises(SystemExit):
        cli_main(
            [
                "create-user",
                "--email",
                "half@dear.local",
                "--full-name",
                "Half User",
                "--password",
                "StrongPassword!1",
                "--incident-id",
                "inc-cli",
            ]
        )

    storage = SqliteStorageBackend(db_path)
    try:
        with storage.read() as tx:
            assert tx.fetchone("SELECT COUNT(*) AS c FROM users")["c"] == 0
    finally:
        storage.close()

    # Without an existing admin, membership grant audit records actor_id NULL (not self-granted)
    cli_main(
        [
            "create-user",
            "--email",
            "resident1@dear.local",
            "--full-name",
            "Resident One",
            "--password",
            "StrongPassword!1",
            "--incident-id",
            "inc-cli",
            "--role",
            "resident",
        ]
    )

    # Create a real admin, then assign a second user and verify audit attributes the real admin
    cli_main(
        [
            "create-user",
            "--email",
            "realadmin@dear.local",
            "--full-name",
            "Real Admin",
            "--password",
            "StrongPassword!1",
            "--admin",
        ]
    )
    cli_main(
        [
            "create-user",
            "--email",
            "coord1@dear.local",
            "--full-name",
            "Coord One",
            "--password",
            "StrongPassword!1",
            "--incident-id",
            "inc-cli",
            "--role",
            "coordinator",
        ]
    )

    storage = SqliteStorageBackend(db_path)
    try:
        with storage.read() as tx:
            res_id = tx.fetchone("SELECT id FROM users WHERE email = 'resident1@dear.local'")["id"]
            adm_id = tx.fetchone("SELECT id FROM users WHERE email = 'realadmin@dear.local'")["id"]
            coord_id = tx.fetchone("SELECT id FROM users WHERE email = 'coord1@dear.local'")["id"]
            res_audit = tx.fetchone(
                "SELECT actor_id FROM audit_logs WHERE resource_ref = ?",
                (f"user:{res_id}:role:resident",),
            )
            coord_audit = tx.fetchone(
                "SELECT actor_id FROM audit_logs WHERE resource_ref = ?",
                (f"user:{coord_id}:role:coordinator",),
            )
            assert res_audit["actor_id"] is None
            assert coord_audit["actor_id"] == adm_id
            assert coord_audit["actor_id"] != coord_id
    finally:
        storage.close()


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


def test_be_07_01_reseed_refuses_divergent_manifest_without_overwriting_disk_hash(tmp_path: Path):
    """BE-07-01: re-seeding an existing revision with changed scenario content fails without overwriting disk files."""
    import json
    import shutil

    repo_root = Path(__file__).resolve().parents[3]
    src_public = repo_root / "DEM_to_3D" / "viewer" / "public"
    scenario_copy = tmp_path / "public_copy"
    shutil.copytree(src_public / "scenarios" / "che-tao", scenario_copy / "scenarios" / "che-tao")
    shutil.copytree(src_public / "terrain", scenario_copy / "terrain")

    dev_settings = load_settings(
        {
            "DEAR_ENV": "development",
            "DEAR_JWT_SECRET": "e" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "seed_hash.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "media"),
        }
    )

    # First seed succeeds and DB manifest_hash matches disk file
    seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy)
    manifest_disk = tmp_path / "media" / "geo" / "che-tao" / "manifest-v1.json"
    hash_before = hashlib.sha256(manifest_disk.read_bytes()).hexdigest()

    # Re-seed with identical content remains idempotent
    seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy)
    assert hashlib.sha256(manifest_disk.read_bytes()).hexdigest() == hash_before

    # Mutate snapshotAt in source manifest and attempt re-seed -> MUST refuse and leave disk matching DB!
    src_manifest_path = scenario_copy / "scenarios" / "che-tao" / "v0.3" / "manifest.json"
    src_manifest = json.loads(src_manifest_path.read_text(encoding="utf-8"))
    src_manifest["snapshotAt"] = "2026-09-15T12:00:00Z"
    src_manifest_path.write_text(json.dumps(src_manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    with pytest.raises(RuntimeError, match="hash mismatch|already exists|revision"):
        seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy)

    # Disk manifest hash MUST still equal DB manifest_hash
    hash_after = hashlib.sha256(manifest_disk.read_bytes()).hexdigest()
    assert hash_after == hash_before
    storage = SqliteStorageBackend(dev_settings.sqlite_path)
    try:
        with storage.read() as tx:
            db_hash = tx.fetchone(
                "SELECT manifest_hash FROM incident_revisions WHERE id = 'rev-inc-che-tao-1'"
            )["manifest_hash"]
            assert db_hash == hash_after
    finally:
        storage.close()


def test_r2_11_and_r2_12_seed_is_atomic_on_interruption_and_resists_source_mutation_during_seed(
    tmp_path: Path,
    monkeypatch,
):
    """R2-11 & R2-12: interrupted seed leaves no partial unscoped incident.json and source mutation mid-seed cannot leave mismatched manifest vs disk file."""
    import json
    import shutil
    import services.api.cli as cli_mod

    repo_root = Path(__file__).resolve().parents[3]
    src_public = repo_root / "DEM_to_3D" / "viewer" / "public"
    scenario_copy = tmp_path / "public_copy"
    shutil.copytree(src_public / "scenarios" / "che-tao", scenario_copy / "scenarios" / "che-tao")
    shutil.copytree(src_public / "terrain", scenario_copy / "terrain")

    dev_settings = load_settings(
        {
            "DEAR_ENV": "development",
            "DEAR_JWT_SECRET": "f" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "atomic_seed.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "media"),
        }
    )

    # R2-11: simulate interruption when writing manifest-v1.json for a second incident -> target dir MUST NOT contain unscoped incident.json
    orig_write_json = cli_mod._write_json_atomic

    def _boom_on_manifest(dest: Path, payload: dict):
        if dest.name == "manifest-v1.json":
            raise OSError("Simulated crash mid-seed")
        return orig_write_json(dest, payload)

    monkeypatch.setattr(cli_mod, "_write_json_atomic", _boom_on_manifest)
    with pytest.raises(OSError, match="Simulated crash"):
        seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy, incident_id="inc-interrupted")

    geo_target = tmp_path / "media" / "geo" / "che-tao-inc-interrupted"
    assert not (geo_target / "scenarios" / "che-tao" / "v0.3" / "incident.json").exists()
    monkeypatch.setattr(cli_mod, "_write_json_atomic", orig_write_json)

    # R2-12: simulate source grid file mutating to 7 bytes AFTER initial hashing, BEFORE copy -> manifest must NEVER disagree with disk bytes
    grid_src = scenario_copy / "terrain" / "che_tao_v2_tex.grid.bin"
    orig_copy = cli_mod._copy_file_atomic
    mutated_once = {"done": False}

    def _mutate_during_copy(src: Path, dest: Path):
        if src == grid_src and not mutated_once["done"]:
            mutated_once["done"] = True
            grid_src.write_bytes(b"1234567")
        return orig_copy(src, dest)

    monkeypatch.setattr(cli_mod, "_copy_file_atomic", _mutate_during_copy)
    try:
        seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy, incident_id="inc-race")
    except RuntimeError:
        # Clean fail-closed rejection on TOCTOU mutation is ideal
        assert not (tmp_path / "media" / "geo" / "che-tao-inc-race" / "manifest-v1.json").exists()
    else:
        # If seed succeeded from staged snapshot, disk grid size MUST strictly match manifest byteLength & sha256
        geo_race = tmp_path / "media" / "geo" / "che-tao-inc-race"
        manifest = json.loads((geo_race / "manifest-v1.json").read_text(encoding="utf-8"))
        grid_disk = (geo_race / "terrain" / "che_tao_v2_tex.grid.bin").read_bytes()
        assert len(grid_disk) == manifest["terrain"]["grid"]["byteLength"]
        assert hashlib.sha256(grid_disk).hexdigest() == manifest["terrain"]["grid"]["sha256"]


def test_r2_review_seed_presence_clusters_and_orphaned_dir_and_manifest_tamper(tmp_path: Path):
    """Self-review fixes: seed populates presence_clusters, refuses tampered manifest-v1.json on re-seed, and atomically replaces orphaned geo dirs."""
    import shutil

    repo_root = Path(__file__).resolve().parents[3]
    src_public = repo_root / "DEM_to_3D" / "viewer" / "public"
    scenario_copy = tmp_path / "public_copy"
    shutil.copytree(src_public / "scenarios" / "che-tao", scenario_copy / "scenarios" / "che-tao")
    shutil.copytree(src_public / "terrain", scenario_copy / "terrain")

    dev_settings = load_settings(
        {
            "DEAR_ENV": "development",
            "DEAR_JWT_SECRET": "g" * 40,
            "DEAR_SQLITE_PATH": str(tmp_path / "seed_rev.sqlite"),
            "DEAR_MEDIA_ROOT": str(tmp_path / "media"),
        }
    )

    # Pre-create an orphaned geo dir with a stale junk file before DB exists
    orphan_dir = tmp_path / "media" / "geo" / "che-tao"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    stale_junk = orphan_dir / "stale-orphan.txt"
    stale_junk.write_text("stale", encoding="utf-8")

    seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy)

    # Orphan junk file must be gone (directory replaced atomically)
    assert not stale_junk.exists()

    # presence_clusters seeded from resident-presence.json (HH-01 present)
    storage = SqliteStorageBackend(dev_settings.sqlite_path)
    try:
        with storage.read() as tx:
            hh = tx.fetchone("SELECT id FROM presence_clusters WHERE incident_id = 'inc-che-tao' AND id = 'HH-01'")
            assert hh is not None
    finally:
        storage.close()

    # Tampering manifest-v1.json on disk must be caught and refused on re-seed
    manifest_disk = orphan_dir / "manifest-v1.json"
    manifest_disk.write_text('{"tampered": true}', encoding="utf-8")
    with pytest.raises(RuntimeError, match="manifest|hash mismatch"):
        seed_local_workspace(dev_settings, scenario_public_dir=scenario_copy)
