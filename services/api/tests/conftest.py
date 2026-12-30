from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

# Ensure the repository root is importable when pytest discovers services/api/pyproject.toml.
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from dataclasses import dataclass
from services.api.app import create_app
from services.api.auth.passwords import hash_password
from services.api.auth.rbac import Actor, IncidentActor
from services.api.auth.tokens import create_access_token
from services.api.config import ApiSettings
from services.api.storage.media_local import LocalDiskMediaStorage
from services.api.storage.sqlite.store import SqliteStorageBackend

_TEST_JWT_SECRET = "test-secret-key-for-dear-api-0123456789"
_SEEDED_PASSWORD = "SeededPassword!1"


@pytest.fixture
def settings(tmp_path: Path) -> ApiSettings:
    return ApiSettings(
        env="test",
        storage_backend="sqlite",
        media_backend="local",
        sqlite_path=tmp_path / "dear.sqlite",
        media_root=tmp_path / "media",
        jwt_secret=_TEST_JWT_SECRET,
        cors_origins=("http://localhost:5173",),
    )


@pytest.fixture
def storage(settings: ApiSettings):
    backend = SqliteStorageBackend(settings.sqlite_path)
    backend.migrate()
    try:
        yield backend
    finally:
        backend.close()


@pytest.fixture
def media(settings: ApiSettings) -> LocalDiskMediaStorage:
    return LocalDiskMediaStorage(
        root=settings.media_root,
        signing_secret=settings.jwt_secret,
        max_upload_bytes=settings.max_upload_bytes,
    )


@pytest.fixture
def app(
    settings: ApiSettings,
    storage: SqliteStorageBackend,
    media: LocalDiskMediaStorage,
) -> FastAPI:
    return create_app(settings=settings, storage=storage, media=media)


@pytest.fixture
def api_client(app: FastAPI):
    with TestClient(app) as client:
        yield client


@pytest.fixture
def seeded_accounts(
    storage: SqliteStorageBackend,
    media: LocalDiskMediaStorage,
    settings: ApiSettings,
) -> dict[str, Any]:
    incident_id = "inc-che-tao"
    other_incident_id = "inc-other"
    team_id = "team-ch05"
    created_at = "2026-09-12T00:00:00Z"
    pw_hash = hash_password(_SEEDED_PASSWORD)

    packet_src = (
        _REPO_ROOT / "DEM_to_3D" / "viewer" / "public" / "scenarios" / "che-tao" / "v0.3" / "incident.json"
    )
    packet_bytes = packet_src.read_bytes()
    packet_data = json.loads(packet_bytes.decode("utf-8"))
    packet_obj = media.write_object("geo", "che-tao/revisions/v1/incident.json", packet_bytes)
    manifest_data = {
        "schemaVersion": 1,
        "datasetVersion": packet_data["datasetVersion"],
        "dataKind": packet_data["dataKind"],
        "reviewStatus": packet_data["reviewStatus"],
        "incidentId": packet_data["incident"]["id"],
        "snapshotAt": packet_data["incident"]["asOf"],
        "crs": packet_data["crs"],
        "workspace": {
            "url": f"/api/v1/incidents/{incident_id}/assets/revisions/v1/incident.json",
            "byteLength": packet_obj.byte_length,
            "sha256": packet_obj.sha256,
        },
    }
    manifest_bytes = json.dumps(manifest_data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    manifest_obj = media.write_object("geo", "che-tao/manifest-v1.json", manifest_bytes)

    accounts_spec = [
        ("admin", "usr-admin", "admin@dear.local", "System Admin", True, incident_id, "admin"),
        ("coordinator", "usr-coord", "coord@dear.local", "Incident Coordinator", False, incident_id, "coordinator"),
        ("rescue_team", "usr-team", "team@dear.local", "Rescue Team CH-05", False, incident_id, "rescue_team"),
        ("resident", "usr-resident", "resident@dear.local", "Local Resident", False, incident_id, "resident"),
        ("rs_reviewer", "usr-reviewer", "reviewer@dear.local", "RS Reviewer", False, incident_id, "rs_reviewer"),
        (
            "other_incident_user",
            "usr-other",
            "other@dear.local",
            "Other Incident Coordinator",
            False,
            other_incident_id,
            "coordinator",
        ),
    ]

    with storage.write() as tx:
        tx.execute(
            """
            INSERT INTO incidents (
                id, code, title_i18n, data_kind, default_crs, hazard_revision,
                aoi_geojson, triggered_at, created_at
            )
            VALUES (?, 'INC-2026-0412', '["Che Tao","Che Tao"]', 'synthetic', 'EPSG:32648', 1,
                    '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}',
                    ?, ?)
            """,
            (incident_id, created_at, created_at),
        )
        tx.execute(
            """
            INSERT INTO incidents (
                id, code, title_i18n, data_kind, default_crs, hazard_revision,
                aoi_geojson, triggered_at, created_at
            )
            VALUES (?, 'INC-2026-9999', '["Other","Other"]', 'synthetic', 'EPSG:32648', 1,
                    '{"type":"Polygon","coordinates":[[[105.0,21.0],[105.1,21.0],[105.1,21.1],[105.0,21.1],[105.0,21.0]]]}',
                    ?, ?)
            """,
            (other_incident_id, created_at, created_at),
        )
        tx.execute(
            """
            INSERT INTO incident_revisions (
                id, incident_id, version_no, dataset_version, review_status,
                snapshot_at, manifest_hash, manifest_object_key, hazard_revision
            )
            VALUES ('rev-che-tao-1', ?, 1, ?, 'draft',
                    ?, ?, 'che-tao/manifest-v1.json', 1)
            """,
            (incident_id, packet_data["datasetVersion"], created_at, manifest_obj.sha256),
        )
        tx.execute(
            """
            INSERT INTO revision_networks (revision_id, network_version, network_object_key, content_hash)
            VALUES ('rev-che-tao-1', 'v1', 'che-tao/local-network.json', 'seed-net-hash-v1')
            """
        )
        tx.execute(
            """
            INSERT INTO communities (
                id, incident_id, code, name, commune, population, households, geom_geojson
            )
            VALUES ('cluster-1', ?, 'cluster-1', 'Cluster 1', 'Che Tao', 120, 30,
                    '{"type":"Point","coordinates":[104.043,21.740]}')
            """,
            (incident_id,),
        )
        tx.execute(
            """
            INSERT INTO response_sites (
                id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at
            )
            VALUES ('base-1', ?, 'staging', '["Base 1","Base 1"]', 'assessed',
                    '{"type":"Point","coordinates":[104.04,21.74]}', ?)
            """,
            (incident_id, created_at),
        )
        tx.execute(
            "INSERT INTO rescue_teams (id, code, readiness) VALUES (?, 'CH-05', 'ready')",
            (team_id,),
        )
        tx.execute(
            """
            INSERT INTO road_segments (
                id, incident_id, network_version, code, name_i18n, road_class,
                length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES
                ('road-main', ?, 'v1', 'RD-MAIN', '["Main Road","Main Road"]', 'primary', 350.0,
                 '{"type":"LineString","coordinates":[[104.040,21.740],[104.043,21.740]]}',
                 104.040, 21.740, 104.043, 21.740),
                ('road-alt', ?, 'v1', 'RD-ALT', '["Alternate Road","Alternate Road"]', 'secondary', 860.0,
                 '{"type":"LineString","coordinates":[[104.040,21.740],[104.040,21.744],[104.043,21.744],[104.043,21.740]]}',
                 104.040, 21.740, 104.043, 21.744)
            """,
            (incident_id, incident_id),
        )
        tx.execute(
            """
            INSERT INTO road_assessments (
                id, road_id, revision_id, status, vehicle_passable, source_kind, observed_at, note
            )
            VALUES
                ('ra-main-open', 'road-main', 'rev-che-tao-1', 'open', '4x4', 'seed', ?, 'Initial open'),
                ('ra-alt-open', 'road-alt', 'rev-che-tao-1', 'open', '4x4', 'seed', ?, 'Initial open')
            """,
            (created_at, created_at),
        )

        safe_alternate_options = [
            {
                "mode": "vehicle",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {
                    "type": "LineString",
                    "coordinates": [[104.040, 21.740], [104.040, 21.744], [104.043, 21.744], [104.043, 21.740]],
                },
                "legs": [
                    {
                        "sequenceNo": 0,
                        "kind": "road",
                        "roadId": "road-alt",
                        "fromIndex": 0,
                        "toIndex": 3,
                    }
                ],
            }
        ]
        safe_return_options = [
            {
                "mode": "vehicle",
                "isPrimary": True,
                "direction": "return",
                "routeGeom": {
                    "type": "LineString",
                    "coordinates": [[104.043, 21.740], [104.043, 21.744], [104.040, 21.744], [104.040, 21.740]],
                },
                "legs": [
                    {
                        "sequenceNo": 0,
                        "kind": "road",
                        "roadId": "road-alt",
                        "fromIndex": 0,
                        "toIndex": 3,
                    }
                ],
            }
        ]

        def valid_dispatch_payload(
            idempotency_key: str,
            *,
            expected_hazard_revision: int = 1,
            team: str = team_id,
            target_ref: str = "cluster-1",
        ) -> dict[str, Any]:
            return {
                "idempotencyKey": idempotency_key,
                "expectedHazardRevision": expected_hazard_revision,
                "teamId": team,
                "baseId": "base-1",
                "targetRef": target_ref,
                "revisionId": "rev-che-tao-1",
                "networkVersion": "v1",
                "mode": "vehicle",
                "routeLabel": ["Main Route", "Main Route"],
                "options": [
                    {
                        "mode": "vehicle",
                        "isPrimary": True,
                        "direction": "outbound",
                        "routeGeom": {
                            "type": "LineString",
                            "coordinates": [[104.040, 21.740], [104.043, 21.740]],
                        },
                        "legs": [
                            {
                                "sequenceNo": 0,
                                "kind": "road",
                                "roadId": "road-main",
                                "fromIndex": 0,
                                "toIndex": 1,
                            }
                        ],
                    }
                ],
            }

        result: dict[str, Any] = {
            "incident_id": incident_id,
            "incident_code": "INC-2026-0412",
            "other_incident_id": other_incident_id,
            "team_id": team_id,
            "team_code": "CH-05",
            "revision_id": "rev-che-tao-1",
            "base_id": "base-1",
            "valid_dispatch_payload": valid_dispatch_payload,
            "safe_alternate_options": safe_alternate_options,
            "safe_return_options": safe_return_options,
        }
        for key, user_id, email, full_name, is_admin, inc_id, role in accounts_spec:
            tx.execute(
                """
                INSERT INTO users (id, email, full_name, password_hash, is_admin, account_status, created_at)
                VALUES (?, ?, ?, ?, ?, 'active', ?)
                """,
                (user_id, email, full_name, pw_hash, 1 if is_admin else 0, created_at),
            )
            tx.execute(
                "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, ?)",
                (inc_id, user_id, role),
            )
            if key == "rescue_team":
                tx.execute(
                    "INSERT INTO team_members (team_id, user_id) VALUES (?, ?)",
                    (team_id, user_id),
                )
            token, _ = create_access_token(user_id, settings)
            result[key] = {
                "id": user_id,
                "email": email,
                "password": _SEEDED_PASSWORD,
                "token": token,
                "headers": {"Authorization": f"Bearer {token}"},
            }

    return result


@dataclass
class _SeededWorkspaceContext:
    db_path: Path
    incident_id: str
    team_id: str
    coord_actor: IncidentActor
    backends: list[SqliteStorageBackend]

    def dispatch_service_for_conn(self, idx: int):
        from services.api.services.dispatch import DispatchService

        return DispatchService(self.backends[idx - 1])

    def valid_dispatch_payload(self, idempotency_key: str) -> dict[str, Any]:
        return {
            "idempotencyKey": idempotency_key,
            "expectedHazardRevision": 1,
            "teamId": self.team_id,
            "baseId": "base-1",
            "targetRef": "cluster-1",
            "revisionId": "rev-conc-1",
            "networkVersion": "v1",
            "mode": "vehicle",
            "routeLabel": ["Main Route", "Main Route"],
            "options": [
                {
                    "mode": "vehicle",
                    "isPrimary": True,
                    "direction": "outbound",
                    "routeGeom": {
                        "type": "LineString",
                        "coordinates": [[104.040, 21.740], [104.043, 21.740]],
                    },
                    "legs": [
                        {
                            "sequenceNo": 0,
                            "kind": "road",
                            "roadId": "road-main",
                            "fromIndex": 0,
                            "toIndex": 1,
                        }
                    ],
                }
            ],
        }

    def count_table(self, table: str, where: str = "") -> int:
        allowed = {
            "dispatch_orders",
            "dispatch_options",
            "dispatch_route_legs",
            "dispatch_events",
            "team_assignments",
            "outbox_events",
            "idempotency_records",
            "audit_logs",
        }
        if table not in allowed:
            raise ValueError(f"Unexpected table {table!r}")
        sql = f"SELECT COUNT(*) AS cnt FROM {table}"
        if where:
            sql += f" WHERE {where}"
        with self.backends[0].read() as tx:
            return int(tx.fetchone(sql)["cnt"])

    def close(self) -> None:
        for backend in self.backends:
            backend.close()


@pytest.fixture
def seeded_workspace_factory():
    contexts: list[_SeededWorkspaceContext] = []

    def _factory(base_dir: Path) -> _SeededWorkspaceContext:
        db_path = base_dir / "concurrency.sqlite"
        b1 = SqliteStorageBackend(db_path)
        b1.migrate()
        b2 = SqliteStorageBackend(db_path)
        created_at = "2026-09-12T00:00:00Z"
        pw_hash = hash_password(_SEEDED_PASSWORD)
        incident_id = "inc-conc"
        team_id = "team-conc"
        coord_id = "usr-conc-coord"

        with b1.write() as tx:
            tx.execute(
                """
                INSERT INTO incidents (
                    id, code, title_i18n, data_kind, default_crs, hazard_revision,
                    aoi_geojson, triggered_at, created_at
                )
                VALUES (?, 'INC-CONC', '["Conc","Conc"]', 'synthetic', 'EPSG:32648', 1,
                        '{"type":"Polygon","coordinates":[[[104.0,21.7],[104.1,21.7],[104.1,21.8],[104.0,21.8],[104.0,21.7]]]}',
                        ?, ?)
                """,
                (incident_id, created_at, created_at),
            )
            tx.execute(
                """
                INSERT INTO incident_revisions (
                    id, incident_id, version_no, dataset_version, review_status,
                    snapshot_at, manifest_hash, manifest_object_key, hazard_revision
                )
                VALUES ('rev-conc-1', ?, 1, 'conc-v1', 'published', ?, 'hash', 'conc/manifest.json', 1)
                """,
                (incident_id, created_at),
            )
            tx.execute(
                """
                INSERT INTO revision_networks (revision_id, network_version, network_object_key, content_hash)
                VALUES ('rev-conc-1', 'v1', 'conc/local-network.json', 'conc-net-hash-v1')
                """
            )
            tx.execute(
                """
                INSERT INTO communities (
                    id, incident_id, code, name, commune, population, households, geom_geojson
                )
                VALUES ('cluster-1', ?, 'cluster-1', 'Cluster 1', 'Conc', 80, 20,
                        '{"type":"Point","coordinates":[104.043,21.740]}')
                """,
                (incident_id,),
            )
            tx.execute(
                """
                INSERT INTO response_sites (
                    id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at
                )
                VALUES ('base-1', ?, 'staging', '["Base 1","Base 1"]', 'assessed',
                        '{"type":"Point","coordinates":[104.04,21.74]}', ?)
                """,
                (incident_id, created_at),
            )
            tx.execute(
                "INSERT INTO rescue_teams (id, code, readiness) VALUES (?, 'CH-09', 'ready')",
                (team_id,),
            )
            tx.execute(
                """
                INSERT INTO users (id, email, full_name, password_hash, is_admin, account_status, created_at)
                VALUES (?, 'conc@dear.local', 'Conc Coordinator', ?, 0, 'active', ?)
                """,
                (coord_id, pw_hash, created_at),
            )
            tx.execute(
                "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'coordinator')",
                (incident_id, coord_id),
            )
            tx.execute(
                """
                INSERT INTO road_segments (
                    id, incident_id, network_version, code, name_i18n, road_class,
                    length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
                )
                VALUES ('road-main', ?, 'v1', 'RD-MAIN', '["Main","Main"]', 'primary', 350.0,
                        '{"type":"LineString","coordinates":[[104.040,21.740],[104.043,21.740]]}',
                        104.040, 21.740, 104.043, 21.740)
                """,
                (incident_id,),
            )
            tx.execute(
                """
                INSERT INTO road_assessments (
                    id, road_id, revision_id, status, vehicle_passable, source_kind, observed_at, note
                )
                VALUES ('ra-conc-open', 'road-main', 'rev-conc-1', 'open', '4x4', 'seed', ?, 'open')
                """,
                (created_at,),
            )

        from services.api.auth.rbac import resolve_incident_actor

        with b1.read() as tx:
            coord_actor = resolve_incident_actor(
                tx,
                Actor(
                    user_id=coord_id,
                    email="conc@dear.local",
                    full_name="Conc Coordinator",
                    is_admin=False,
                ),
                incident_id,
            )

        ctx = _SeededWorkspaceContext(
            db_path=db_path,
            incident_id=incident_id,
            team_id=team_id,
            coord_actor=coord_actor,
            backends=[b1, b2],
        )
        contexts.append(ctx)
        return ctx

    try:
        yield _factory
    finally:
        for ctx in contexts:
            ctx.close()
