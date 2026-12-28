from __future__ import annotations

import inspect
import sqlite3
from pathlib import Path

import pytest

from services.api.config import load_settings
from services.api.storage import base as storage_base
from services.api.storage.sqlite.store import SqliteStorageBackend


def _seed_incident_baseline(tx, incident_id: str = "inc-1", code: str = "INC-1") -> None:
    tx.execute(
        "INSERT INTO incidents(id, code, title_i18n, data_kind, default_crs, hazard_revision, "
        "aoi_geojson, safety_policy_json, triggered_at, created_at) "
        "VALUES (?, ?, '[\"a\",\"b\"]', 'operational', 'EPSG:32648', 1, '{}', '{}', "
        "'2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')",
        (incident_id, code),
    )
    tx.execute(
        "INSERT INTO incident_revisions(id, incident_id, version_no, dataset_version, "
        "review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision) "
        "VALUES (?, ?, 1, ?, 'published', '2026-09-12T00:00:00Z', 'h', 'k', 1)",
        (f"rev-{incident_id}", incident_id, f"v-{incident_id}"),
    )
    tx.execute(
        "INSERT INTO response_sites(id, incident_id, kind, name_i18n, assessment, "
        "geom_geojson, observed_at) "
        "VALUES (?, ?, 'staging', '[\"B\",\"B\"]', 'assessed', "
        "'{\"type\":\"Point\",\"coordinates\":[104,21]}', '2026-09-12T00:00:00Z')",
        (f"base-{incident_id}", incident_id),
    )


def test_production_env_rejects_missing_or_weak_jwt_secret():
    with pytest.raises(ValueError, match="DEAR_JWT_SECRET"):
        load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": ""})
    with pytest.raises(ValueError, match="DEAR_JWT_SECRET"):
        load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": "dev-insecure-secret"})


def test_load_settings_defaults_and_production_validation():
    defaults = load_settings({})
    assert defaults.env == "development"
    assert defaults.storage_backend == "sqlite"
    assert defaults.media_backend == "local"
    assert defaults.access_ttl_s == 900
    assert defaults.refresh_ttl_s == 604800
    assert defaults.media_url_ttl_s == 600
    assert defaults.max_upload_bytes == 8_388_608
    assert defaults.serve_static is False
    assert defaults.tls_certfile is None
    assert defaults.tls_keyfile is None

    prod_secret = "x" * 32
    prod = load_settings(
        {
            "DEAR_ENV": "production",
            "DEAR_JWT_SECRET": prod_secret,
            "DEAR_CORS_ORIGINS": "https://a.example, https://b.example ",
            "DEAR_SERVE_STATIC": "true",
        }
    )
    assert prod.env == "production"
    assert prod.jwt_secret == prod_secret
    assert prod.cors_origins == ("https://a.example", "https://b.example")
    assert prod.serve_static is True

    with pytest.raises(ValueError, match="DEAR_JWT_SECRET"):
        load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": "a" * 31})
    with pytest.raises(ValueError, match="DEAR_STORAGE_BACKEND"):
        load_settings({"DEAR_STORAGE_BACKEND": "oracle"})
    with pytest.raises(ValueError, match="DEAR_MEDIA_BACKEND"):
        load_settings({"DEAR_MEDIA_BACKEND": "ftp"})


def test_storage_base_is_sqlite_agnostic_and_defines_domain_errors():
    source = inspect.getsource(storage_base)
    assert "sqlite3" not in source

    conflict = storage_base.ConflictError(
        code="stale_route",
        detail="Hazard revision changed",
        current_version=3,
        current_hazard_revision=7,
    )
    assert isinstance(conflict, storage_base.StorageError)
    assert conflict.code == "stale_route"
    assert conflict.detail == "Hazard revision changed"
    assert conflict.current_version == 3
    assert conflict.current_hazard_revision == 7

    mismatch = storage_base.IdempotencyMismatchError(detail="Payload hash mismatch")
    assert isinstance(mismatch, storage_base.ConflictError)
    assert mismatch.code == "idempotency_mismatch"


def test_sqlite_migrations_idempotent_wal_and_uq_team_occupied(tmp_path):
    db_path = tmp_path / "dear.sqlite"
    store = SqliteStorageBackend(db_path)
    store.migrate()
    store.migrate()  # idempotent second run
    with store.read() as tx:
        assert tx.fetchone("PRAGMA journal_mode")[0].lower() == "wal"
        assert tx.fetchone("PRAGMA foreign_keys")[0] == 1
        tables = {row[0] for row in tx.fetchall("SELECT name FROM sqlite_master WHERE type='table'")}
        for required in {
            "users", "incident_memberships", "role_permissions", "rescue_teams", "team_members",
            "team_assignments", "incidents", "incident_revisions", "revision_assets", "revision_networks",
            "communities", "response_sites", "road_segments", "road_assessments", "landslide_areas",
            "landslide_road_links", "landslide_evidence_links", "assessment_evidence", "field_submissions",
            "submission_reviews", "media_objects", "submission_media", "user_gis_layers", "saved_routes",
            "scenario_edits", "presence_clusters", "response_work_events", "dispatch_orders",
            "dispatch_options", "dispatch_route_legs", "dispatch_events", "resident_guidance",
            "idempotency_records", "outbox_events", "audit_logs", "device_positions", "eo_assets",
            "refresh_tokens", "incident_invites", "schema_migrations",
        }:
            assert required in tables, f"missing table {required}"

    # Verify partial unique index uq_team_occupied enforces one occupying order per team across connections
    with store.write() as tx:
        tx.execute(
            "INSERT INTO incidents(id, code, title_i18n, data_kind, default_crs, hazard_revision, "
            "aoi_geojson, safety_policy_json, triggered_at, created_at) "
            "VALUES ('inc-1','INC-1','[\"a\",\"b\"]','operational','EPSG:32648',1,'{}','{}',"
            "'2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')"
        )
        tx.execute(
            "INSERT INTO incident_revisions(id, incident_id, version_no, dataset_version, "
            "review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision) "
            "VALUES ('rev-1','inc-1',1,'v1','published','2026-09-12T00:00:00Z','h','k',1)"
        )
        tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('team-1','CH-05','ready')")
        tx.execute(
            "INSERT INTO response_sites(id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at) "
            "VALUES ('base-1','inc-1','staging','[\"B\",\"B\"]','assessed',"
            "'{\"type\":\"Point\",\"coordinates\":[104,21]}','2026-09-12T00:00:00Z')"
        )
        tx.execute(
            "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
            "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
            "route_label_i18n, gap_m, dispatched_at) "
            "VALUES ('ord-1','inc-1','team-1','rev-1','net-1',1,'base-1','t1','foot','pending',"
            "'2026-09-12T00:00:00Z','active',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
        )

    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
                "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
                "route_label_i18n, gap_m, dispatched_at) "
                "VALUES ('ord-2','inc-1','team-1','rev-1','net-1',1,'base-1','t2','foot','pending',"
                "'2026-09-12T00:00:00Z','returning',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
            )

    # Completed order does not block a new active order
    with store.write() as tx:
        tx.execute("UPDATE dispatch_orders SET status='completed', phase='arrived' WHERE id='ord-1'")
        tx.execute(
            "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
            "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
            "route_label_i18n, gap_m, dispatched_at) "
            "VALUES ('ord-3','inc-1','team-1','rev-1','net-1',1,'base-1','t3','foot','pending',"
            "'2026-09-12T00:00:00Z','active',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
        )

    backup_path = tmp_path / "backup.sqlite"
    store.backup_to(backup_path)
    restored = SqliteStorageBackend(backup_path)
    with restored.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) FROM dispatch_orders")[0] == 2
    restored.close()
    store.close()


def test_schema_constraints_defaults_spatial_bboxes_and_role_permissions(tmp_path: Path):
    store = SqliteStorageBackend(tmp_path / "constraints.sqlite")
    store.migrate()

    with store.read() as tx:
        roles = {row[0] for row in tx.fetchall("SELECT DISTINCT role FROM role_permissions")}
        assert roles == {"resident", "rescue_team", "coordinator", "rs_reviewer", "admin"}

        for spatial_table in (
            "landslide_areas",
            "road_segments",
            "field_submissions",
            "user_gis_layers",
            "eo_assets",
        ):
            cols = {row[1] for row in tx.fetchall(f"PRAGMA table_info({spatial_table})")}
            assert {"geom_geojson", "min_lon", "min_lat", "max_lon", "max_lat"} <= cols, spatial_table
            indexes = tx.fetchall(f"PRAGMA index_list({spatial_table})")
            assert any(idx[1].startswith("idx_") and "bbox" in idx[1] for idx in indexes), spatial_table

        user_cols = {row[1] for row in tx.fetchall("PRAGMA table_info(users)")}
        assert {"password_hash", "is_admin"} <= user_cols

    # Defaults on incidents + rollback on write error
    with store.write() as tx:
        tx.execute(
            "INSERT INTO incidents(id, code, title_i18n, data_kind, default_crs, aoi_geojson, "
            "triggered_at, created_at) "
            "VALUES ('inc-a','INC-A','[\"a\",\"a\"]','operational','EPSG:32648','{}',"
            "'2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')"
        )
    with store.read() as tx:
        row = tx.fetchone("SELECT hazard_revision, safety_policy_json FROM incidents WHERE id='inc-a'")
        assert row["hazard_revision"] == 1
        assert '"reportedLandslideBufferM":55' in row["safety_policy_json"]
        assert '"maxSafeDemSlopeDeg":30' in row["safety_policy_json"]

    with pytest.raises(RuntimeError, match="boom"):
        with store.write() as tx:
            tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('t-rb','RB-1','ready')")
            raise RuntimeError("boom")
    with store.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) FROM rescue_teams WHERE id='t-rb'")[0] == 0

    # Cross-incident FK rejection on dispatch_orders & dispatch_events choice ownership
    with store.write() as tx:
        _seed_incident_baseline(tx, "inc-1", "INC-1")
        _seed_incident_baseline(tx, "inc-2", "INC-2")
        tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('team-x','CH-99','ready')")
        tx.execute(
            "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
            "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
            "route_label_i18n, gap_m, dispatched_at) "
            "VALUES ('ord-a','inc-1','team-x','rev-inc-1','net-1',1,'base-inc-1','t1','foot',"
            "'pending','2026-09-12T00:00:00Z','declined',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
        )
        tx.execute(
            "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
            "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
            "route_label_i18n, gap_m, dispatched_at) "
            "VALUES ('ord-b','inc-2','team-x','rev-inc-2','net-1',1,'base-inc-2','t2','foot',"
            "'pending','2026-09-12T00:00:00Z','declined',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
        )
        tx.execute(
            "INSERT INTO dispatch_options(id, order_id, base_id, mode, is_primary, direction, "
            "route_geom_geojson, checked_hazard_revision) "
            "VALUES ('opt-b','ord-b','base-inc-2','foot',1,'outbound','{}',1)"
        )

    # Cannot reference inc-2's base from an inc-1 order
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
                "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
                "route_label_i18n, gap_m, dispatched_at) "
                "VALUES ('ord-bad-base','inc-1','team-x','rev-inc-1','net-1',1,'base-inc-2','t','foot',"
                "'pending','2026-09-12T00:00:00Z','active',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
            )

    # Cannot assign ord-b's option as ord-a's chosen_option_id
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute("UPDATE dispatch_orders SET chosen_option_id='opt-b' WHERE id='ord-a'")

    # Invalid phase / status CHECK constraints
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute("UPDATE dispatch_orders SET phase='teleporting' WHERE id='ord-a'")
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute("UPDATE dispatch_orders SET status='unknown_status' WHERE id='ord-a'")

    # UNIQUE(incident_id, version_no) on incident_revisions
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO incident_revisions(id, incident_id, version_no, dataset_version, "
                "review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision) "
                "VALUES ('rev-dup','inc-1',1,'v-dup','draft','2026-09-12T00:00:00Z','h','k',1)"
            )

    # UNIQUE(incident_id, cursor) on outbox_events
    with store.write() as tx:
        tx.execute(
            "INSERT INTO outbox_events(event_id, incident_id, cursor, event_type, payload, published_at) "
            "VALUES ('ev-1','inc-1',1,'dispatch.issued','{}','2026-09-12T00:00:00Z')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO outbox_events(event_id, incident_id, cursor, event_type, payload, published_at) "
                "VALUES ('ev-2','inc-1',1,'dispatch.issued','{}','2026-09-12T00:00:00Z')"
            )

    # UNIQUE(order_id, order_version) on dispatch_events
    with store.write() as tx:
        tx.execute(
            "INSERT INTO dispatch_events(id, order_id, event_type, order_version, created_at) "
            "VALUES ('de-1','ord-a','issued',1,'2026-09-12T00:00:00Z')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO dispatch_events(id, order_id, event_type, order_version, created_at) "
                "VALUES ('de-2','ord-a','phase_changed',1,'2026-09-12T00:00:00Z')"
            )

    # Composite PK on idempotency_records
    with store.write() as tx:
        tx.execute(
            "INSERT INTO users(id, email, full_name, password_hash, created_at) "
            "VALUES ('u-1','u1@example.com','User One','hash','2026-09-12T00:00:00Z')"
        )
        tx.execute(
            "INSERT INTO idempotency_records(incident_id, actor_id, operation, request_key, payload_hash, response) "
            "VALUES ('inc-1','u-1','dispatch.issue','k1','sha','{}')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute(
                "INSERT INTO idempotency_records(incident_id, actor_id, operation, request_key, payload_hash, response) "
                "VALUES ('inc-1','u-1','dispatch.issue','k1','sha','{}')"
            )

    # Separate backend instance observes uq_team_occupied across connections
    store_b = SqliteStorageBackend(tmp_path / "constraints.sqlite")
    with store.write() as tx:
        tx.execute(
            "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
            "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
            "route_label_i18n, gap_m, dispatched_at) "
            "VALUES ('ord-occ','inc-1','team-x','rev-inc-1','net-1',1,'base-inc-1','t1','foot',"
            "'pending','2026-09-12T00:00:00Z','recalling',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
        )
    with pytest.raises(sqlite3.IntegrityError):
        with store_b.write() as tx:
            tx.execute(
                "INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, "
                "version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, "
                "route_label_i18n, gap_m, dispatched_at) "
                "VALUES ('ord-occ-2','inc-2','team-x','rev-inc-2','net-1',1,'base-inc-2','t2','foot',"
                "'pending','2026-09-12T00:00:00Z','suspended',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')"
            )
    store_b.close()
    store.close()


def test_write_rolls_back_on_base_exception(tmp_path: Path):
    store = SqliteStorageBackend(tmp_path / "base_exc.sqlite")
    store.migrate()

    with pytest.raises(KeyboardInterrupt, match="cancelled"):
        with store.write() as tx:
            tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('t-ki','KI-1','ready')")
            raise KeyboardInterrupt("cancelled")

    # Lock must be released immediately so another connection can write without waiting/failing.
    other = SqliteStorageBackend(tmp_path / "base_exc.sqlite")
    with other.write() as tx:
        tx.execute("PRAGMA busy_timeout=100")
        assert tx.fetchone("SELECT COUNT(*) FROM rescue_teams WHERE id='t-ki'")[0] == 0
        tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('t-ok','OK-1','ready')")
    other.close()

    with store.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) FROM rescue_teams WHERE id='t-ok'")[0] == 1
    store.close()


def test_read_enforces_query_only_and_restores_write_mode(tmp_path: Path):
    store = SqliteStorageBackend(tmp_path / "readonly.sqlite")
    store.migrate()

    with pytest.raises(sqlite3.OperationalError, match="readonly"):
        with store.read() as tx:
            assert tx.fetchone("PRAGMA query_only")[0] == 1
            tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('t-ro','RO-1','ready')")

    # Subsequent writes on the same thread must work because query_only is restored to OFF.
    with store.write() as tx:
        assert tx.fetchone("PRAGMA query_only")[0] == 0
        tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('t-rw','RW-1','ready')")

    with store.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) FROM rescue_teams WHERE id='t-rw'")[0] == 1
        assert tx.fetchone("SELECT COUNT(*) FROM rescue_teams WHERE id='t-ro'")[0] == 0
    store.close()


def test_transaction_exposes_no_executescript(tmp_path: Path):
    assert not hasattr(storage_base.DatabaseTransaction, "executescript")
    store = SqliteStorageBackend(tmp_path / "no_execscript.sqlite")
    store.migrate()
    with store.read() as tx:
        assert not hasattr(tx, "executescript")
    with store.write() as tx:
        assert not hasattr(tx, "executescript")
    store.close()
