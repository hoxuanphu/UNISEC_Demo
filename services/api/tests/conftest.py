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

from services.api.app import create_app
from services.api.auth.passwords import hash_password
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

        result: dict[str, Any] = {
            "incident_id": incident_id,
            "incident_code": "INC-2026-0412",
            "other_incident_id": other_incident_id,
            "team_id": team_id,
            "team_code": "CH-05",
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
