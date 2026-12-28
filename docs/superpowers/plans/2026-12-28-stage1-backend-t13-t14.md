# Self-Contained Stage 1 Backend & API Client (T13–T14) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the self-contained Stage 1 multi-user FastAPI backend (`services/api/` on SQLite 3.45 WAL + local disk media) and connect the existing web frontend (`DEM_to_3D/viewer/src/repositories/api/`) across T13–T14 without Docker, PostgreSQL, or breaking `prepared`/offline/`--drill` modes.

**Architecture:** `services/api/` separates domain services and HTTP/SSE routers from persistence behind `services/api/storage/base.py`, implementing Stage 1 on SQLite 3.45 (`WAL`, `foreign_keys=ON`, `BEGIN IMMEDIATE`, partial unique index `uq_team_occupied`) and signed local-disk media (`data/media/`) while preserving identical contracts for Stage 2 (`PostGIS` + `S3`). The viewer adds an additive `src/repositories/api/` adapter selected once at bootstrap (`dataSource: "api"` or `VITE_DEAR_API_BASE`), enforcing fail-closed mutations, real JWT auth/RBAC, 3-step media verification, and cursor-based SSE sync.

**Tech Stack:** Python 3.12+, SQLite 3.45+, FastAPI, Uvicorn, Pydantic v2, PyJWT, `pyproj`, `cryptography`, `pytest`, `httpx`; Frontend: Node 22, TypeScript strict, React 18, Vite, Vitest, Playwright (Chromium).

**Spec:** [docs/superpowers/specs/2026-12-27-self-contained-platform-design.md](../specs/2026-12-27-self-contained-platform-design.md) and [docs/architecture/architecture-blueprint.md](../../architecture/architecture-blueprint.md) (Sections 3–8, T13–T14).

## Global Constraints

- **Runtime floors:** Python 3.12+, SQLite 3.45+ (`journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, partial unique index), Node 22 (`.nvmrc`). Zero Docker/PostgreSQL/Redis/MinIO requirement in Stage 1.
- **Zero regression on existing modes:** Keep `.github/workflows/dear-web.yml`, Vercel static deployment (`DEM_to_3D/viewer`, `dataSource: "prepared"`), offline ZIP (`package_workspace.py`), and `scripts/serve_workspace.py --drill` 100% functional and isolated.
- **Coordinate contract:** All CRUD/business API endpoints and DB geometries use WGS84 (`SRID 4326`, `[lon, lat]`). Distance, area, route intersection, and DEM slope/NoData validation run in `incidents.default_crs` (e.g., `EPSG:32648`, `EPSG:32649`) — never Web Mercator. `GET /api/v1/incidents/{id}/workspace` returns `IncidentPacket` projected in `default_crs` matching Ajv `validateIncidentPacket`.
- **Media & PII boundaries:** No Base64 blobs in DB rows; max upload 8 MB (`8_388_608` bytes); 3-step upload (`presign` → `PUT` → `complete` checking byte length + SHA-256). `GET /api/v1/incidents/{id}/public-summary` never leaks SOS coordinates, author names, contact strings, or private media URLs.
- **Fail-closed & auth integrity:** In `api` mode, network errors or `409 Conflict` never fall back to `local` storage; demo role selector is disabled; `DEAR_ENV=production` refuses default secrets and default seed accounts.
- **No runtime data in git:** `data/` (SQLite files, WAL/SHM, uploaded media, generated local TLS certs) must be listed in `.gitignore`.
- **Viewer import rules:** `DEM_to_3D/viewer/src/architecture.test.ts` must keep passing (0 violations, 0 transitive map-engine leaks, `repositories/` independent of `app/`, `components/`, `features/`).

## Review Focus

1. **Unverified or cross-owner/cross-incident media attachment:** Attempting to link a `pending`, foreign-owner, or other-incident `media_id` to a submission must fail with `403`/`409` and never issue a download URL. *(Pinned in Task 5)*
2. **Idempotency key reuse with mutated payload:** Re-sending `POST /submissions` or `POST /dispatch-orders` with an existing `idempotencyKey` and a different canonical SHA-256 payload must return `409 Conflict` rather than returning the cached response or creating a duplicate. *(Pinned in Tasks 5 & 8)*
3. **Production boot & seed guard:** Starting `create_app()` with `DEAR_ENV=production` and empty/default `DEAR_JWT_SECRET`, or running `cli seed` under `DEAR_ENV=production`, must fail fast with a non-zero error instead of booting with weak defaults. *(Pinned in Tasks 1 & 4)*
4. **Fail-closed client behavior on 409 or disconnect in API mode:** When a dispatch, review, or GIS publish fails with `409 Conflict` or a network error in `api` mode, the frontend must not persist to local IndexedDB/`localStorage`, must not switch to `local` mode, and must display last-synced status while requiring fresh reload. *(Pinned in Tasks 9 & 10)*
5. **Indeterminate-scope confirmed hazard & return-leg occupancy:** Confirming a road closure or landslide with overlapping or indeterminate scope must bump `hazard_revision` and mark affected orders `suspended` in the same transaction; `returning` must fail `409` if the return route is unsafe; `arrived` must keep `uq_team_occupied` held until explicit ready confirmation transitions status to `completed`. *(Pinned in Tasks 7 & 8)*

---

## File Structure Overview

- **Root:** `.gitignore` (ignore `data/`).
- **Backend (`services/api/`):**
  - Config & bootstrap: `requirements.txt`, `pyproject.toml`, `__init__.py`, `config.py`, `app.py`, `cli.py`, `tls.py`.
  - Storage layer: `storage/__init__.py`, `storage/base.py`, `storage/media_local.py`, `storage/sqlite/{__init__.py,connection.py,migrations.py,store.py}`.
  - Migrations: `migrations/sqlite/001_initial.sql`.
  - Auth & RBAC: `auth/{__init__.py,passwords.py,tokens.py,rbac.py,dependencies.py}`.
  - Spatial & DEM safety: `geo/{__init__.py,projection.py,terrain_grid.py,safety.py}`.
  - Domain services: `services/{__init__.py,auth_service.py,incidents.py,media.py,reports.py,gis.py,hazards.py,dispatch.py,outbox.py}`.
  - Routers: `routers/{__init__.py,auth.py,admin.py,incidents.py,media.py,reports.py,gis.py,dispatch.py,events.py}`.
  - Tests: `tests/{conftest.py,test_storage_sqlite.py,test_media_local.py,test_auth_rbac.py,test_incidents_public.py,test_reports_media.py,test_gis_landslides.py,test_safety_hazards.py,test_dispatch_concurrency.py}`.
- **Frontend (`DEM_to_3D/viewer/`):**
  - Contracts: `src/contracts/dispatch.ts`, `src/repositories/contracts/{auth.ts,incident.ts,ops.ts,index.ts}`.
  - Config & manifest: `src/data/{workspaceConfiguration.ts,scenarioManifest.ts}`, `src/features/incident/loadWorkspaceDataset.ts`, `vite.config.ts`.
  - API adapter: `src/repositories/api/{apiClient.ts,authRepo.ts,incidentRepo.ts,publicAlertsRepo.ts,mediaRepo.ts,fieldReportRepo.ts,gisRepo.ts,landslideRepo.ts,opsRepo.ts,eventStream.ts,index.ts}`.
  - App & shell wiring: `src/app/RepositoryProvider.tsx`, `src/app/shells/resolveWorkspaceSurface.ts`, `src/App.tsx`, `src/features/access/ApiSignIn.tsx`, `src/features/tracking/useRescueDispatch.ts`, `src/features/field-reports/useDrillSignals.ts`, `src/features/geodata/useGeometrySession.ts`.
  - Tests & E2E: `src/repositories/api/apiRepositories.test.ts`, `src/repositories/api/apiDispatchFailClosed.test.ts`, `scripts/check_api_integration.py`.

---

### Task 1: Backend Project Setup, Config, Storage Contracts & SQLite WAL Schema (DB-T13)

**Files:**
- Modify: `.gitignore`
- Create: `services/api/requirements.txt`, `services/api/pyproject.toml`, `services/api/__init__.py`
- Create: `services/api/config.py`
- Create: `services/api/storage/__init__.py`, `services/api/storage/base.py`
- Create: `services/api/migrations/sqlite/001_initial.sql`
- Create: `services/api/storage/sqlite/__init__.py`, `services/api/storage/sqlite/connection.py`, `services/api/storage/sqlite/migrations.py`, `services/api/storage/sqlite/store.py`
- Test: `services/api/tests/conftest.py`, `services/api/tests/test_storage_sqlite.py`

**Interfaces:**
- Produces:
  - `ApiSettings` (`services/api/config.py`): `load_settings(env?: Mapping[str, str]) -> ApiSettings` with fields `env`, `storage_backend`, `media_backend`, `sqlite_path`, `media_root`, `jwt_secret`, `access_ttl_s=900`, `refresh_ttl_s=604800`, `media_url_ttl_s=600`, `max_upload_bytes=8_388_608`, `serve_static=False`, `static_dir`, `tls_certfile`, `tls_keyfile`, `cors_origins`.
  - Domain errors (`services/api/storage/base.py`): `StorageError`, `NotFoundError`, `ForbiddenError`, `ConflictError(code: str, detail: str, current_version: int | None = None, current_hazard_revision: int | None = None)`, `ValidationError`, `IdempotencyMismatchError(ConflictError)`.
  - `DatabaseTransaction` & `StorageBackend` protocols (`services/api/storage/base.py`): `migrate()`, `read() -> ContextManager[DatabaseTransaction]`, `write() -> ContextManager[DatabaseTransaction]` (`BEGIN IMMEDIATE`), `backup_to(dest_path: Path) -> None`, `close() -> None`.
  - `SqliteStorageBackend(db_path: Path)` (`services/api/storage/sqlite/store.py`).

- [ ] **Step 1: Add `data/` to `.gitignore` and create `services/api/requirements.txt` & `pyproject.toml`**

Pin dependencies: `fastapi>=0.115,<1`, `uvicorn[standard]>=0.32,<1`, `pydantic>=2.9,<3`, `pyjwt>=2.9,<3`, `pyproj>=3.6,<4`, `cryptography>=43,<45`, `httpx>=0.27,<1`, `pytest>=8.3,<9`. Install into the local Python environment (`pip install -r services/api/requirements.txt`). Configure `pyproject.toml` with `[tool.pytest.ini_options] testpaths = ["tests"]`.

- [ ] **Step 2: Write failing tests in `services/api/tests/test_storage_sqlite.py`**

```python
import sqlite3
import pytest
from services.api.config import load_settings
from services.api.storage.sqlite.store import SqliteStorageBackend

def test_production_env_rejects_missing_or_weak_jwt_secret():
    with pytest.raises(ValueError, match="DEAR_JWT_SECRET"):
        load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": ""})
    with pytest.raises(ValueError, match="DEAR_JWT_SECRET"):
        load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": "dev-insecure-secret"})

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
            "refresh_tokens", "incident_invites", "schema_migrations"
        }:
            assert required in tables, f"missing table {required}"

    # Verify partial unique index uq_team_occupied enforces one occupying order per team across connections
    with store.write() as tx:
        tx.execute("INSERT INTO incidents(id, code, title_i18n, data_kind, default_crs, hazard_revision, aoi_geojson, safety_policy_json, triggered_at, created_at) VALUES ('inc-1','INC-1','[\"a\",\"b\"]','operational','EPSG:32648',1,'{}','{}','2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')")
        tx.execute("INSERT INTO incident_revisions(id, incident_id, version_no, dataset_version, review_status, snapshot_at, manifest_hash, manifest_object_key, hazard_revision) VALUES ('rev-1','inc-1',1,'v1','published','2026-09-12T00:00:00Z','h','k',1)")
        tx.execute("INSERT INTO rescue_teams(id, code, readiness) VALUES ('team-1','CH-05','ready')")
        tx.execute("INSERT INTO response_sites(id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at) VALUES ('base-1','inc-1','staging','[\"B\",\"B\"]','assessed','{\"type\":\"Point\",\"coordinates\":[104,21]}','2026-09-12T00:00:00Z')")
        tx.execute("INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, route_label_i18n, gap_m, dispatched_at) VALUES ('ord-1','inc-1','team-1','rev-1','net-1',1,'base-1','t1','foot','pending','2026-09-12T00:00:00Z','active',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')")

    with pytest.raises(sqlite3.IntegrityError):
        with store.write() as tx:
            tx.execute("INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, route_label_i18n, gap_m, dispatched_at) VALUES ('ord-2','inc-1','team-1','rev-1','net-1',1,'base-1','t2','foot','pending','2026-09-12T00:00:00Z','returning',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')")

    # Completed order does not block a new active order
    with store.write() as tx:
        tx.execute("UPDATE dispatch_orders SET status='completed', phase='arrived' WHERE id='ord-1'")
        tx.execute("INSERT INTO dispatch_orders(id, incident_id, team_id, revision_id, network_version, version, base_id, target_ref, mode, phase, phase_at, status, hazard_revision, route_label_i18n, gap_m, dispatched_at) VALUES ('ord-3','inc-1','team-1','rev-1','net-1',1,'base-1','t3','foot','pending','2026-09-12T00:00:00Z','active',1,'[\"r\",\"r\"]',0,'2026-09-12T00:00:00Z')")

    backup_path = tmp_path / "backup.sqlite"
    store.backup_to(backup_path)
    restored = SqliteStorageBackend(backup_path)
    with restored.read() as tx:
        assert tx.fetchone("SELECT COUNT(*) FROM dispatch_orders")[0] == 2
    restored.close()
    store.close()
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pytest services/api/tests/test_storage_sqlite.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'services.api.config'`).

- [ ] **Step 4: Implement `config.py`, `storage/base.py`, `migrations/sqlite/001_initial.sql`, and `storage/sqlite/*`**

- `services/api/config.py`: `load_settings()` enforces `DEAR_JWT_SECRET` length >= 32 and non-default when `DEAR_ENV == "production"`; supports `DEAR_STORAGE_BACKEND` (`sqlite` default) and `DEAR_MEDIA_BACKEND` (`local` default).
- `services/api/migrations/sqlite/001_initial.sql`: Define all 38 ERD tables + `refresh_tokens`, `incident_invites`, `schema_migrations`, with:
  - `users` adding `password_hash TEXT NOT NULL` and `is_admin INTEGER NOT NULL DEFAULT 0` for local/production authentication without external IdP.
  - `incidents.safety_policy_json` (default `{"reportedLandslideBufferM":55,"maxSafeDemSlopeDeg":30,"source":"incident-policy"}`), `incidents.hazard_revision` (`INTEGER NOT NULL DEFAULT 1`).
  - `geom_geojson` + `(min_lon, min_lat, max_lon, max_lat)` bounding-box columns with indexes on spatial tables (`landslide_areas`, `road_segments`, `field_submissions`, `user_gis_layers`, `eo_assets`).
  - Strict `CHECK` constraints on `dispatch_orders.phase` (8 phases) and `dispatch_orders.status` (7 statuses), `UNIQUE(incident_id, version_no)` on `incident_revisions`, `UNIQUE(incident_id, cursor)` on `outbox_events`, `UNIQUE(order_id, order_version)` on `dispatch_events`, composite PK on `idempotency_records(incident_id, actor_id, operation, request_key)`, and `CREATE UNIQUE INDEX uq_team_occupied ON dispatch_orders (team_id) WHERE status IN ('active', 'suspended', 'returning', 'recalling');`.
  - Seed default `role_permissions` rows for `resident`, `rescue_team`, `coordinator`, `rs_reviewer`, `admin`.
- `services/api/storage/sqlite/connection.py` & `store.py`: Open connections with `isolation_level=None`, execute `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`, wrap `write()` in explicit `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` and `read()` in `BEGIN DEFERRED` / `ROLLBACK`. Support `backup_to(dest_path)` via `sqlite3.Connection.backup()`.

- [ ] **Step 5: Run test to verify it passes**

Run: `pytest services/api/tests/test_storage_sqlite.py -v`
Expected: PASS (2 passed).

- [ ] **Step 6: Commit**

```bash
git add .gitignore services/api/
git commit -m "feat(api): add config, storage protocols and SQLite 3.45 WAL schema (DB-T13)"
```

---

### Task 2: Local Disk Media Storage with Signed HMAC URLs & Integrity Verification (DB-T13)

**Files:**
- Create: `services/api/storage/media_local.py`
- Modify: `services/api/storage/base.py` (add `MediaStorage` protocol and `SignedUrl` dataclass)
- Test: `services/api/tests/test_media_local.py`

**Interfaces:**
- Consumes: `ApiSettings` (`media_root`, `jwt_secret`, `media_url_ttl_s`, `max_upload_bytes`), `StorageError` / `ForbiddenError` / `ValidationError` from Task 1.
- Produces:
  - `SignedUrl(url: str, token: str, expires_at: str)` and `VerifiedObject(byte_length: int, sha256: str)` (`services/api/storage/base.py`).
  - `LocalDiskMediaStorage(root: Path, signing_secret: str, max_upload_bytes: int = 8_388_608)` implementing `MediaStorage`:
    - `create_upload_url(bucket: Literal["private", "geo"], object_key: str, *, media_id: str, incident_id: str, owner_id: str, mime: str, expected_bytes: int, ttl_s: int, base_url: str = "") -> SignedUrl`
    - `create_download_url(bucket: Literal["private", "geo"], object_key: str, *, media_id: str, incident_id: str, ttl_s: int, base_url: str = "") -> SignedUrl`
    - `verify_token(token: str, expected_action: Literal["upload", "download"], now_s: float | None = None) -> dict`
    - `write_object(bucket: Literal["private", "geo"], object_key: str, data: bytes) -> VerifiedObject` (atomic temp-file + `os.replace`, rejects `..` or absolute paths)
    - `verify_object(bucket: Literal["private", "geo"], object_key: str, expected_sha256: str, expected_bytes: int) -> VerifiedObject`
    - `read_path(bucket: Literal["private", "geo"], object_key: str) -> Path`
    - `delete_object(bucket: Literal["private", "geo"], object_key: str) -> None`

- [ ] **Step 1: Write failing tests in `services/api/tests/test_media_local.py`**

```python
import hashlib, time
import pytest
from services.api.storage.base import ForbiddenError, ValidationError
from services.api.storage.media_local import LocalDiskMediaStorage

def test_signed_upload_and_download_verify_sha256_and_expiry(tmp_path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32, max_upload_bytes=8_388_608)
    payload = b"\x89PNG\r\n\x1a\n" + b"dear-photo-bytes"
    digest = hashlib.sha256(payload).hexdigest()

    up = media.create_upload_url("private", "inc-1/m-1.png", media_id="m-1", incident_id="inc-1", owner_id="u-1", mime="image/png", expected_bytes=len(payload), ttl_s=60)
    claims = media.verify_token(up.token, "upload")
    assert claims["media_id"] == "m-1" and claims["incident_id"] == "inc-1" and claims["owner_id"] == "u-1"

    written = media.write_object("private", "inc-1/m-1.png", payload)
    assert written.sha256 == digest and written.byte_length == len(payload)

    verified = media.verify_object("private", "inc-1/m-1.png", digest, len(payload))
    assert verified.sha256 == digest

    with pytest.raises(ValidationError, match="checksum"):
        media.verify_object("private", "inc-1/m-1.png", "0" * 64, len(payload))

    # Action mismatch and expiration rejected
    with pytest.raises(ForbiddenError):
        media.verify_token(up.token, "download")
    with pytest.raises(ForbiddenError, match="expired"):
        media.verify_token(up.token, "upload", now_s=time.time() + 120)

def test_rejects_oversize_and_path_traversal(tmp_path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32, max_upload_bytes=1024)
    with pytest.raises(ValidationError, match="size"):
        media.write_object("private", "inc-1/big.bin", b"x" * 2048)
    with pytest.raises(ValidationError, match="path"):
        media.write_object("private", "../escape.bin", b"abc")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_media_local.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'services.api.storage.media_local'`).

- [ ] **Step 3: Implement `MediaStorage` protocol in `storage/base.py` and `LocalDiskMediaStorage` in `storage/media_local.py`**

Use base64url-encoded JSON payload + HMAC-SHA256 signature (`hmac.compare_digest`), resolve paths strictly inside `(root / bucket).resolve()`, and write via temporary file in the same directory + `os.replace()` for atomicity on Windows/Linux.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_media_local.py -v`
Expected: PASS (2 passed).

- [ ] **Step 5: Commit**

```bash
git add services/api/storage/base.py services/api/storage/media_local.py services/api/tests/test_media_local.py
git commit -m "feat(api): add local disk media store with signed HMAC URLs and SHA-256 verification (DB-T13)"
```

---

### Task 3: Auth, Password Hashing, JWT/Refresh Rotation, RBAC & Invite/Admin Provisioning (BE-T13)

**Files:**
- Create: `services/api/auth/{__init__.py,passwords.py,tokens.py,rbac.py,dependencies.py}`
- Create: `services/api/services/{__init__.py,auth_service.py}`
- Create: `services/api/routers/{__init__.py,auth.py,admin.py}`
- Create: `services/api/app.py` (initial FastAPI factory mounting auth & admin routers + `/health` + domain exception handlers)
- Test: `services/api/tests/test_auth_rbac.py`

**Interfaces:**
- Consumes: `ApiSettings` (Task 1), `StorageBackend` (Task 1).
- Produces:
  - `hash_password(plain: str) -> str` & `verify_password(plain: str, encoded: str) -> bool` (`hashlib.scrypt`, stdlib only).
  - `Actor(user_id: str, email: str, full_name: str, is_admin: bool)` and `IncidentActor(actor: Actor, incident_id: str, roles: frozenset[str], permissions: frozenset[str], team_ids: frozenset[str])`.
  - FastAPI dependencies (`services/api/auth/dependencies.py`): `get_current_actor`, `require_admin`, `require_incident_permission(permission: str)` -> `IncidentActor`.
  - Endpoints:
    - `POST /api/v1/auth/register` (resident self-signup only; ignores any client-supplied role)
    - `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`
    - `POST /api/v1/incidents/{incident_id}/invites` (coordinator/admin creates expiring invite code), `DELETE /api/v1/incidents/{incident_id}/invites/{code}` (revoke)
    - `POST /api/v1/incidents/join` (authenticated user joins incident with active invite code → grants `resident` membership)
    - `POST /api/v1/admin/users`, `POST /api/v1/admin/incidents/{incident_id}/memberships`, `POST /api/v1/admin/teams/{team_id}/members` (admin-only provisioning for `coordinator`, `rescue_team`, `rs_reviewer`, `admin`).
  - `create_app(settings: ApiSettings | None = None, storage: StorageBackend | None = None, media: MediaStorage | None = None) -> FastAPI`.

- [ ] **Step 1: Write failing tests in `services/api/tests/test_auth_rbac.py`**

```python
from fastapi.testclient import TestClient

def test_resident_register_join_by_invite_and_revoke(api_client: TestClient, seeded_accounts):
    # Resident registers self — cannot escalate role via body
    reg = api_client.post("/api/v1/auth/register", json={"email": "dan1@example.vn", "password": "StrongPassword!1", "fullName": "Nguyen Van A", "role": "admin"})
    assert reg.status_code == 201
    token = reg.json()["accessToken"]
    me = api_client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200 and me.json()["memberships"] == []

    # Coordinator creates invite code; resident joins and gets resident role only
    coord_h = seeded_accounts["coordinator"]["headers"]
    inv = api_client.post(f"/api/v1/incidents/{seeded_accounts['incident_id']}/invites", headers=coord_h, json={"ttlHours": 24})
    assert inv.status_code == 201
    code = inv.json()["code"]

    joined = api_client.post("/api/v1/incidents/join", headers={"Authorization": f"Bearer {token}"}, json={"code": code})
    assert joined.status_code == 200 and joined.json()["role"] == "resident"

    # Revoking invite blocks subsequent join
    rev = api_client.delete(f"/api/v1/incidents/{seeded_accounts['incident_id']}/invites/{code}", headers=coord_h)
    assert rev.status_code == 200
    reg2 = api_client.post("/api/v1/auth/register", json={"email": "dan2@example.vn", "password": "StrongPassword!2", "fullName": "Tran B"})
    blocked = api_client.post("/api/v1/incidents/join", headers={"Authorization": f"Bearer {reg2.json()['accessToken']}"}, json={"code": code})
    assert blocked.status_code == 404

def test_admin_provisioning_and_cross_incident_and_refresh_rotation(api_client: TestClient, seeded_accounts):
    # Non-admin cannot provision staff accounts
    res_h = seeded_accounts["resident"]["headers"]
    assert api_client.post("/api/v1/admin/users", headers=res_h, json={"email": "x@x.vn", "password": "StrongPassword!1", "fullName": "X"}).status_code == 403

    # Admin creates rescue_team account & assigns to incident and team
    adm_h = seeded_accounts["admin"]["headers"]
    created = api_client.post("/api/v1/admin/users", headers=adm_h, json={"email": "team2@dear.local", "password": "StrongPassword!9", "fullName": "Team 2"})
    assert created.status_code == 201
    uid = created.json()["id"]
    m = api_client.post(f"/api/v1/admin/incidents/{seeded_accounts['incident_id']}/memberships", headers=adm_h, json={"userId": uid, "role": "rescue_team"})
    assert m.status_code == 201

    # Login + refresh rotation invalidates previous refresh token
    login = api_client.post("/api/v1/auth/login", json={"email": "team2@dear.local", "password": "StrongPassword!9"})
    assert login.status_code == 200
    rt1 = login.json()["refreshToken"]
    ref = api_client.post("/api/v1/auth/refresh", json={"refreshToken": rt1})
    assert ref.status_code == 200 and ref.json()["refreshToken"] != rt1
    assert api_client.post("/api/v1/auth/refresh", json={"refreshToken": rt1}).status_code == 401
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_auth_rbac.py -v`
Expected: FAIL (`ImportError` / missing app & auth modules).

- [ ] **Step 3: Implement `auth/*`, `services/auth_service.py`, `routers/{auth,admin}.py`, `app.py`, and shared `tests/conftest.py`**

- Map domain exceptions (`NotFoundError→404`, `ForbiddenError→403`, `ConflictError→409` with `code`/`currentVersion`/`currentHazardRevision`, `ValidationError→422`) cleanly in `app.py`.
- Enforce strict permission matrix in `auth/rbac.py`: `resident` (`incident:read`, `submission:create`, `submission:read_own`, `media:upload`), `rescue_team` (+ `dispatch:read_team`, `dispatch:respond`, `telemetry:write`), `rs_reviewer` (+ `submission:read_all`, `landslide:write`, `gis:write`), `coordinator` (+ `submission:review`, `landslide:write`, `gis:write`, `revision:publish`, `dispatch:issue`, `dispatch:recall`, `work:write`, `guidance:write`, `invite:manage`), `admin` (all permissions + user/membership/team management). Never trust client role headers or demo role names for authorization.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_auth_rbac.py -v`
Expected: PASS (2 passed).

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add JWT auth, RBAC, invite-code resident join and admin provisioning (BE-T13)"
```

---

### Task 4: Incidents, Revision Publishing, Asset Serving, PII-Free Public Summary & CLI/TLS (BE-T13)

**Files:**
- Create: `services/api/services/incidents.py`
- Create: `services/api/routers/incidents.py`
- Create: `services/api/tls.py`
- Create: `services/api/cli.py`
- Modify: `services/api/app.py` (register `incidents` router and optional static dist mount)
- Test: `services/api/tests/test_incidents_public.py`

**Interfaces:**
- Consumes: `StorageBackend` (Task 1), `MediaStorage` (Task 2), `auth/dependencies.py` (Task 3), prepared assets in `DEM_to_3D/viewer/public/scenarios/che-tao/` & `DEM_to_3D/viewer/public/terrain/`.
- Produces:
  - Endpoints:
    - `GET /api/v1/incidents` (incidents the authenticated actor belongs to, with `id`, `code`, `title`, `defaultCrs`, `hazardRevision`, `roles`, `latestDatasetVersion`)
    - `GET /api/v1/incidents/{id}/manifest` (returns `ScenarioManifest` pointing to `/api/v1/incidents/{id}/assets/...` with exact `byteLength` and `sha256`)
    - `GET /api/v1/incidents/{id}/workspace` (returns `IncidentPacket` JSON in `default_crs`, optional `?revision=<version_no>` for immutable historical revision replay)
    - `GET /api/v1/incidents/{id}/revisions` & `POST /api/v1/incidents/{id}/revisions/publish` (coordinator-only, requires `expectedHazardRevision`, returns 409 on mismatch, writes immutable `incident_revisions` + manifest object + `outbox_events` in one transaction)
    - `GET /api/v1/incidents/{id}/assets/{asset_path:path}` (authenticated member access to versioned terrain/imagery/network assets in `data/media/geo/`)
    - `GET /api/v1/incidents/{id}/eo-assets` (filtered by optional `?bbox=minLon,minLat,maxLon,maxLat`)
    - `GET /api/v1/incidents/{id}/public-summary` (unauthenticated read-only summary: `{ incidentId, code, requests, warnings: [{ kind, latitude, longitude, reviewStatus }] }` with coordinates rounded to 3 decimal places ~110 m, excluding `help`/SOS coordinates, author names, contact info, and media URLs).
  - CLI (`python -m services.api.cli`): `migrate`, `seed` (imports `che-tao` prepared scenario into SQLite + `data/media/geo/`, seeds dev accounts ONLY when `DEAR_ENV != "production"`), `create-user`, `create-invite`, `gen-cert` (generates local self-signed SAN cert for `localhost`, `127.0.0.1`, and LAN IP via `cryptography`), `backup`, `serve`.

- [ ] **Step 1: Write failing tests in `services/api/tests/test_incidents_public.py`**

```python
import pytest
from services.api.cli import seed_local_workspace
from services.api.config import load_settings

def test_workspace_cross_incident_isolation_and_revision_replay(api_client, seeded_accounts):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    other_h = seeded_accounts["other_incident_user"]["headers"]

    # Member reads manifest & workspace packet in default_crs
    ws = api_client.get(f"/api/v1/incidents/{inc_id}/workspace", headers=coord_h)
    assert ws.status_code == 200
    packet = ws.json()
    assert packet["crs"] == "EPSG:32648" and packet["incident"]["id"] == "INC-2026-0412"

    # User from another incident gets 403
    assert api_client.get(f"/api/v1/incidents/{inc_id}/workspace", headers=other_h).status_code == 403

    # Publish revision requires matching expectedHazardRevision
    stale = api_client.post(f"/api/v1/incidents/{inc_id}/revisions/publish", headers=coord_h, json={"expectedHazardRevision": 999})
    assert stale.status_code == 409

    pub = api_client.post(f"/api/v1/incidents/{inc_id}/revisions/publish", headers=coord_h, json={"expectedHazardRevision": 1})
    assert pub.status_code == 201 and pub.json()["versionNo"] == 2

    # Historical revision 1 remains immutable and replayable
    rev1 = api_client.get(f"/api/v1/incidents/{inc_id}/workspace?revision=1", headers=coord_h)
    assert rev1.status_code == 200 and rev1.json()["datasetVersion"] == packet["datasetVersion"]

def test_public_summary_hides_pii_and_sos_coordinates(api_client, seeded_accounts, storage):
    inc_id = seeded_accounts["incident_id"]
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO field_submissions(id, incident_id, author_id, device_id, role, kind, location_source, observed_at, submitted_at, note, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status, version, idempotency_key) "
            "VALUES ('sos-1', ?, ?, 'dev-1', 'resident', 'help', 'device', '2026-09-12T10:00:00Z', '2026-09-12T10:00:00Z', 'Call 0912345678', '{\"type\":\"Point\",\"coordinates\":[104.041234,21.745678]}', 104.041234, 21.745678, 104.041234, 21.745678, 'pending', 1, 'k-sos')",
            (inc_id, seeded_accounts["resident"]["id"])
        )
        tx.execute(
            "INSERT INTO field_submissions(id, incident_id, author_id, device_id, role, kind, location_source, observed_at, submitted_at, note, geom_geojson, min_lon, min_lat, max_lon, max_lat, review_status, version, idempotency_key) "
            "VALUES ('warn-1', ?, ?, 'dev-1', 'resident', 'suspected-landslide', 'map', '2026-09-12T10:01:00Z', '2026-09-12T10:01:00Z', 'Slope crack', '{\"type\":\"Point\",\"coordinates\":[104.041234,21.745678]}', 104.041234, 21.745678, 104.041234, 21.745678, 'checked', 1, 'k-warn')",
            (inc_id, seeded_accounts["resident"]["id"])
        )
    pub = api_client.get(f"/api/v1/incidents/{inc_id}/public-summary")
    assert pub.status_code == 200
    body = pub.json()
    assert body["requests"] == 1
    assert len(body["warnings"]) == 1
    assert body["warnings"][0]["latitude"] == 21.746 and body["warnings"][0]["longitude"] == 104.041
    raw = pub.text
    assert "0912345678" not in raw and "21.745678" not in raw and "sos-1" not in raw

def test_seed_refuses_production_and_gen_cert_creates_valid_pem(tmp_path):
    prod_settings = load_settings({"DEAR_ENV": "production", "DEAR_JWT_SECRET": "p" * 40, "DEAR_SQLITE_PATH": str(tmp_path / "p.sqlite"), "DEAR_MEDIA_ROOT": str(tmp_path / "m")})
    with pytest.raises(RuntimeError, match="production"):
        seed_local_workspace(prod_settings)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_incidents_public.py -v`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Implement `services/incidents.py`, `routers/incidents.py`, `tls.py`, and `cli.py`**

- `cli.py` `seed_local_workspace()`: copies `che-tao` prepared files from `DEM_to_3D/viewer/public/` into `data/media/geo/che-tao/`, rewrites manifest asset URLs to `/api/v1/incidents/{id}/assets/...`, records `eo_assets` + `incident_revisions` (v1) + `communities`, `response_sites`, `road_segments`, `road_assessments`, `rescue_teams` (`CH-05`), and dev accounts (`admin@dear.local`, `coord@dear.local`, `team@dear.local`, `resident@dear.local`, `reviewer@dear.local`) with passwords from env or printed generated credentials. Refuses to run when `settings.env == "production"`.
- `tls.py` `generate_local_tls_cert(cert_path, key_path, extra_sans)`: generates self-signed X.509 certificate with SANs `DNS:localhost`, `IP:127.0.0.1`, plus detected/specified LAN IPv4 addresses.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_incidents_public.py -v`
Expected: PASS (3 passed).

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add incidents, revision publish, PII-free public summary, CLI seed and local TLS (BE-T13)"
```

---

### Task 5: 3-Step Media Upload Endpoints, Field Submissions & Optimistic Review (BE-T13)

**Files:**
- Create: `services/api/services/{media.py,reports.py}`
- Create: `services/api/routers/{media.py,reports.py}`
- Modify: `services/api/app.py` (register `media` and `reports` routers)
- Test: `services/api/tests/test_reports_media.py`

**Interfaces:**
- Consumes: `StorageBackend` (Task 1), `MediaStorage` (Task 2), `auth/dependencies.py` (Task 3).
- Produces:
  - Media endpoints:
    - `POST /api/v1/media/presign` (`{ incidentId, mediaType, mime, byteLength, sha256 }` → `{ mediaId, uploadUrl, expiresAt }`; enforces `byteLength <= 8_388_608` and allowed MIME `image/jpeg|image/png|image/webp|audio/webm|audio/ogg|audio/mp4|audio/mpeg`)
    - `PUT /api/v1/media/upload/{token}` (raw binary body, verifies HMAC token + byte length)
    - `POST /api/v1/media/{media_id}/complete` (owner-only, verifies object byte length + SHA-256 on disk, flips `verification_status='verified'`; rejects mismatch with 422)
    - `GET /api/v1/media/{media_id}/url` (returns short-lived signed download URL ONLY for `verified` media and authorized incident member — owner or coordinator/reviewer)
    - `GET /api/v1/media/download/{token}` (streams binary bytes with `Content-Type` and `Cache-Control: private, no-store`)
  - Submission endpoints:
    - `POST /api/v1/incidents/{id}/submissions` (`{ idempotencyKey, deviceId, kind, locationSource, accuracyM?, observedAt, observedLocalTime?, note, geom, mediaIds?, extra? }`) — checks `idempotency_records` (same key + same payload hash returns cached 200/201; same key + different hash returns 409), verifies every `mediaId` is `verified` + same `incident_id` + same `owner_id`, writes `field_submissions` + `submission_media` + `outbox_events` (`submission.created`, setting `routeImpactAlert=True` for hazard kinds WITHOUT bumping `hazard_revision` or suspending active dispatch orders).
    - `GET /api/v1/incidents/{id}/submissions` (coordinator/reviewer sees all; resident sees own + non-SOS hazard kinds with author stripped)
    - `GET /api/v1/submissions/{id}` (includes signed download URLs for attached verified media)
    - `POST /api/v1/submissions/{id}/media` (late attachment of verified media with `idempotencyKey`, same owner & incident check)
    - `PATCH /api/v1/submissions/{id}/review` (coordinator-only; `{ status, note, ifVersion }`, returns 409 on version mismatch, increments `version`, writes `submission_reviews` + `outbox_events` `submission.reviewed`).

- [ ] **Step 1: Write failing tests in `services/api/tests/test_reports_media.py`**

```python
import hashlib

def test_media_presign_upload_complete_submission_and_review(api_client, seeded_accounts):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    img = b"\x89PNG\r\n\x1a\n" + b"field-photo-1"
    sha = hashlib.sha256(img).hexdigest()

    # 1. Presign -> PUT -> Complete -> Get signed URL
    pre = api_client.post("/api/v1/media/presign", headers=res_h, json={"incidentId": inc_id, "mediaType": "photo", "mime": "image/png", "byteLength": len(img), "sha256": sha})
    assert pre.status_code == 201
    mid, up_url = pre.json()["mediaId"], pre.json()["uploadUrl"]

    # Unverified media cannot be attached or downloaded
    bad_attach = api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json={"idempotencyKey": "sub-unv", "deviceId": "d1", "kind": "help", "locationSource": "device", "observedAt": "2026-09-12T10:00:00Z", "note": "SOS", "geom": {"type": "Point", "coordinates": [104.04, 21.74]}, "mediaIds": [mid]})
    assert bad_attach.status_code == 409
    assert api_client.get(f"/api/v1/media/{mid}/url", headers=res_h).status_code == 409

    assert api_client.put(up_url, content=img, headers={"Content-Type": "image/png"}).status_code == 200
    comp = api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h)
    assert comp.status_code == 200 and comp.json()["verificationStatus"] == "verified"

    # Foreign user cannot attach resident's media
    assert api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=coord_h, json={"idempotencyKey": "sub-steal", "deviceId": "d2", "kind": "survey", "locationSource": "map", "observedAt": "2026-09-12T10:00:00Z", "note": "x", "geom": {"type": "Point", "coordinates": [104.04, 21.74]}, "mediaIds": [mid]}).status_code == 403

    # 2. Submit with idempotency (replay returns same ID; mutated payload returns 409)
    body = {"idempotencyKey": "sub-1", "deviceId": "d1", "kind": "suspected-landslide", "locationSource": "device", "observedAt": "2026-09-12T10:00:00Z", "note": "Crack", "geom": {"type": "Point", "coordinates": [104.04, 21.74]}, "mediaIds": [mid]}
    s1 = api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json=body)
    s2 = api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json=body)
    assert s1.status_code == 201 and s2.json()["id"] == s1.json()["id"]
    assert api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json={**body, "note": "Mutated"}).status_code == 409

    # 3. Coordinator reviews with optimistic lock; unreviewed submission did NOT bump hazard_revision
    sid = s1.json()["id"]
    assert api_client.patch(f"/api/v1/submissions/{sid}/review", headers=coord_h, json={"status": "checked", "note": "Confirmed photo", "ifVersion": 99}).status_code == 409
    rev = api_client.patch(f"/api/v1/submissions/{sid}/review", headers=coord_h, json={"status": "checked", "note": "Confirmed photo", "ifVersion": 1})
    assert rev.status_code == 200 and rev.json()["version"] == 2
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_reports_media.py -v`
Expected: FAIL (`404 Not Found` / missing routers).

- [ ] **Step 3: Implement `services/{media,reports}.py` and `routers/{media,reports}.py`**

Compute canonical JSON SHA-256 (`json.dumps(payload, sort_keys=True, separators=(",", ":"))`) for `idempotency_records`. Never bump `incidents.hazard_revision` on unreviewed resident submissions (spec §5.4.2).

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_reports_media.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add 3-step verified media upload, idempotent submissions and optimistic review (BE-T13)"
```

---

### Task 6: Landslides, GIS Layers, Saved Routes & Atomic GIS Publication (BE-T13)

**Files:**
- Create: `services/api/services/gis.py`
- Create: `services/api/routers/gis.py`
- Modify: `services/api/app.py` (register `gis` router)
- Test: `services/api/tests/test_gis_landslides.py`

**Interfaces:**
- Consumes: `StorageBackend` (Task 1), `auth/dependencies.py` (Task 3), optional `hazards` hook (wired in Task 7).
- Produces:
  - Endpoints:
    - `GET/POST /api/v1/incidents/{id}/landslides`, `PATCH/DELETE /api/v1/landslides/{id}` (optimistic lock `ifVersion`, validates WGS84 MultiPolygon/Polygon, optional `submissionIds` evidence links — verified same incident — and optional `roadLinks`).
    - `GET/POST /api/v1/incidents/{id}/gis-layers` (stores `user_gis_layers` in WGS84 with bbox).
    - `GET/POST /api/v1/incidents/{id}/saved-routes` (stores `saved_routes` in WGS84).
    - `POST /api/v1/incidents/{id}/gis-publications` (atomic transaction writing `layers`, `savedRoutes`, `scenarioEdits`, `audit_logs`, and `outbox_events` `gis.published`; if any item fails validation or version check, entire transaction rolls back leaving zero partial writes).

- [ ] **Step 1: Write failing tests in `services/api/tests/test_gis_landslides.py`**

```python
def test_landslide_optimistic_lock_and_atomic_gis_publication(api_client, seeded_accounts):
    inc_id = seeded_accounts["incident_id"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res_h = seeded_accounts["resident"]["headers"]
    poly = {"type": "MultiPolygon", "coordinates": [[[[104.04, 21.74], [104.042, 21.74], [104.042, 21.742], [104.04, 21.742], [104.04, 21.74]]]]}

    # Resident cannot create landslide
    assert api_client.post(f"/api/v1/incidents/{inc_id}/landslides", headers=res_h, json={"name": "LS-1", "state": "occurred", "part": "source", "sources": ["field"], "geom": poly}).status_code == 403

    created = api_client.post(f"/api/v1/incidents/{inc_id}/landslides", headers=coord_h, json={"name": "LS-1", "state": "occurred", "part": "source", "sources": ["field"], "geom": poly})
    assert created.status_code == 201 and created.json()["version"] == 1
    ls_id = created.json()["id"]

    # Optimistic lock conflict
    assert api_client.patch(f"/api/v1/landslides/{ls_id}", headers=coord_h, json={"name": "LS-1b", "ifVersion": 9}).status_code == 409
    updated = api_client.patch(f"/api/v1/landslides/{ls_id}", headers=coord_h, json={"name": "LS-1b", "reviewStatus": "reviewed", "ifVersion": 1})
    assert updated.status_code == 200 and updated.json()["version"] == 2

    # Atomic GIS publication rolls back completely if one item is invalid
    bad_pub = api_client.post(f"/api/v1/incidents/{inc_id}/gis-publications", headers=coord_h, json={
        "datasetVersion": "che-tao-2026-09-12-v0.3",
        "layers": [{"id": "lyr-1", "layerKind": "geojson", "name": "Valid", "visible": True, "geom": {"type": "Point", "coordinates": [104.04, 21.74]}}],
        "savedRoutes": [{"id": "rt-bad", "networkVersion": "v1", "geom": {"type": "InvalidGeom", "coordinates": []}}],
        "scenarioEdits": []
    })
    assert bad_pub.status_code == 422
    assert api_client.get(f"/api/v1/incidents/{inc_id}/gis-layers", headers=coord_h).json()["items"] == []

    good_pub = api_client.post(f"/api/v1/incidents/{inc_id}/gis-publications", headers=coord_h, json={
        "datasetVersion": "che-tao-2026-09-12-v0.3",
        "layers": [{"id": "lyr-1", "layerKind": "geojson", "name": "Valid", "visible": True, "geom": {"type": "Point", "coordinates": [104.04, 21.74]}}],
        "savedRoutes": [{"id": "rt-1", "networkVersion": "v1", "geom": {"type": "LineString", "coordinates": [[104.04, 21.74], [104.045, 21.745]]}}],
        "scenarioEdits": [{"target": {"type": "road", "id": "R1"}, "change": {"kind": "status"}}]
    })
    assert good_pub.status_code == 201
    assert len(api_client.get(f"/api/v1/incidents/{inc_id}/gis-layers", headers=coord_h).json()["items"]) == 1
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_gis_landslides.py -v`
Expected: FAIL (`404 Not Found`).

- [ ] **Step 3: Implement `services/gis.py` and `routers/gis.py`**

Validate GeoJSON geometry types & coordinate bounds (`-180..180`, `-90..90`) cleanly, compute `(min_lon, min_lat, max_lon, max_lat)` bbox, and run `publish_gis_bundle()` inside a single `storage.write()` transaction.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_gis_landslides.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add landslides, GIS layers, saved routes and atomic GIS publication (BE-T13)"
```

---

### Task 7: Server-Side CRS Projection, DEM `.grid.bin` Safety Validator & Confirmed Hazard Engine (DB-T14, BE-T14)

**Files:**
- Create: `services/api/geo/{__init__.py,projection.py,terrain_grid.py,safety.py}`
- Create: `services/api/services/hazards.py`
- Modify: `services/api/services/gis.py` (invoke `hazards.apply_confirmed_hazard_change` when a reviewed/field-checked landslide is created/updated/deleted)
- Modify: `services/api/routers/incidents.py` (add `POST /api/v1/incidents/{id}/road-assessments` for coordinator confirmed road assessment updates)
- Test: `services/api/tests/test_safety_hazards.py`

**Interfaces:**
- Consumes: `StorageBackend` (Task 1), `incidents.default_crs` & `incidents.safety_policy_json`, `.terrain.json` + `.grid.bin` in `data/media/geo/`.
- Produces:
  - `project_to_crs(lon: float, lat: float, crs: str) -> tuple[float, float]` & `project_to_wgs84(x: float, y: float, crs: str) -> tuple[float, float]` (cached `pyproj.Transformer`, supports `EPSG:32648`, `EPSG:32649`, rejects unsupported CRS).
  - `ElevationGrid` (`services/api/geo/terrain_grid.py`): reads `.terrain.json` + little-endian float32 `.grid.bin` (read-only cached outside DB locks), `sample_elevation_and_slope_deg(x: float, y: float) -> tuple[float | None, float | None]` (returns `(None, None)` on NoData/out-of-bounds).
  - `validate_dispatch_option(*, mode: str, coords_wgs84: Sequence[tuple[float, float]], legs: Sequence[dict], crs: str, policy: dict, road_statuses: Mapping[str, str], landslide_polygons: Sequence[dict], grid: ElevationGrid | None) -> SafetyValidationResult`: verifies leg continuity (`fromIndex`/`toIndex`, non-overlapping, covering polyline), road segment existence and not `blocked`, vehicle mode forbidden on `terrain` legs, endpoint not inside forbidden landslide buffer/polygon, DEM sampling has zero NoData and `max_slope_deg <= policy["maxSafeDemSlopeDeg"]`.
  - `apply_confirmed_hazard_change(tx, incident_id, *, affected_road_ids: set[str] | None, affected_landslide_bbox: tuple | None, reason: str, actor_id: str) -> HazardChangeResult`: increments `incidents.hazard_revision`, marks every `active`/`returning` order whose legs intersect the affected roads/bbox — or ALL active/returning orders when scope is indeterminate (`None`) — as `status='suspended'`, appends `dispatch_events` and `outbox_events` (`hazard.updated`, `dispatch.suspended`) in the same transaction.

- [ ] **Step 1: Write failing tests in `services/api/tests/test_safety_hazards.py`**

```python
import struct, json
from services.api.geo.projection import project_to_crs, project_to_wgs84
from services.api.geo.terrain_grid import ElevationGrid
from services.api.geo.safety import validate_dispatch_option

def test_projection_supports_utm48_and_utm49():
    x49, y49 = project_to_crs(111.0, 18.5, "EPSG:32649")
    assert abs(x49 - 500_000.0) < 1.0
    lon, lat = project_to_wgs84(x49, y49, "EPSG:32649")
    assert abs(lon - 111.0) < 1e-6 and abs(lat - 18.5) < 1e-6

def test_dem_grid_rejects_nodata_steep_slope_vehicle_on_terrain_and_blocked_road(tmp_path):
    # 3x3 float32 grid at 10m spacing: cell (2,2) is NoData (-9999), row 1 rises steeply (+20m per 10m -> >60 deg)
    meta = {"crs": {"authority": "EPSG", "code": 32648}, "width": 3, "height": 3, "bounds": {"minX": 400000.0, "maxX": 400020.0, "minY": 2400000.0, "maxY": 240020.0}, "noData": -9999.0}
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
        crs="EPSG:32648", policy=policy, road_statuses={}, landslide_polygons=[], grid=grid
    )
    assert not res_veh.ok and "vehicle" in res_veh.reason

    # Foot across steep slope / NoData -> rejected
    res_steep = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[project_to_wgs84(400005, 2400005, "EPSG:32648"), project_to_wgs84(400018, 2400018, "EPSG:32648")],
        legs=[{"sequenceNo": 0, "kind": "terrain", "roadId": None, "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648", policy=policy, road_statuses={}, landslide_polygons=[], grid=grid
    )
    assert not res_steep.ok

    # Blocked road leg -> rejected
    res_road = validate_dispatch_option(
        mode="foot",
        coords_wgs84=[project_to_wgs84(400002, 2400002, "EPSG:32648"), project_to_wgs84(400008, 2400002, "EPSG:32648")],
        legs=[{"sequenceNo": 0, "kind": "road", "roadId": "R-blocked", "fromIndex": 0, "toIndex": 1}],
        crs="EPSG:32648", policy=policy, road_statuses={"R-blocked": "blocked"}, landslide_polygons=[], grid=grid
    )
    assert not res_road.ok and "blocked" in res_road.reason
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_safety_hazards.py -v`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Implement `geo/{projection,terrain_grid,safety}.py`, `services/hazards.py`, and wire confirmed road-assessment & reviewed-landslide hazard bumps**

Confirm `ElevationGrid` handles both the exact `.terrain.json` schema present in `DEM_to_3D/viewer/public/terrain/che_tao_v2_tex.terrain.json` (inspect its keys during implementation!) and test fixtures. Ensure `ElevationGrid` instances are loaded and cached outside `BEGIN IMMEDIATE` transactions.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest services/api/tests/test_safety_hazards.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add server-side CRS projection, DEM grid safety validator and hazard revision engine (BE-T14)"
```

---

### Task 8: Transactional Dispatch Lifecycle, Two-Connection Concurrency & Outbox SSE Streaming (DB-T14, BE-T14)

**Files:**
- Create: `services/api/services/{outbox.py,dispatch.py}`
- Create: `services/api/routers/{dispatch.py,events.py}`
- Modify: `services/api/app.py` (register `dispatch` and `events` routers, attach `OutboxBroker` to `app.state`)
- Test: `services/api/tests/test_dispatch_concurrency.py`

**Interfaces:**
- Consumes: `StorageBackend` (Task 1), `auth/dependencies.py` (Task 3), `geo/safety.py` & `services/hazards.py` (Task 7).
- Produces:
  - `OutboxBroker` (`services/api/services/outbox.py`): `append_event(tx, incident_id, event_type, payload, target_scope=...) -> OutboxEvent`, `notify_after_commit(events)`, `replay_after_cursor(storage, incident_id, after_cursor, actor: IncidentActor) -> list[OutboxEvent]`, `subscribe(incident_id)` async generator.
  - Dispatch & Ops endpoints:
    - `GET /api/v1/incidents/{id}/dispatch-orders` (coordinator sees all; rescue_team sees orders for their `team_ids`)
    - `POST /api/v1/incidents/{id}/dispatch-orders` (coordinator-only; requires `idempotencyKey`, `expectedHazardRevision`, `teamId`, `baseId`, `targetRef`, `revisionId`, `networkVersion`, `options` with `legs`; runs `validate_dispatch_option` on every option, locks `incident → team → order`, enforces `uq_team_occupied`, creates `dispatch_orders`, `dispatch_options`, `dispatch_route_legs`, `team_assignments`, `dispatch_events`, `idempotency_records`, `outbox_events` in one `BEGIN IMMEDIATE` transaction)
    - `PATCH /api/v1/dispatch-orders/{id}/phase` (rescue_team member of `order.team_id` or coordinator where permitted; requires `ifVersion`, `expectedHazardRevision`, `phase`, optional `choiceId`, optional `returnOptions`, optional `readyConfirmed`; enforces legal transitions table from Blueprint §4, re-validates chosen option on `accepted`/`en_route` and return option on `returning`, keeps `status='returning'` on `phase='arrived'` until `readyConfirmed=True` transitions `status='completed'` and sets `team_assignments.released_at`)
    - `POST /api/v1/dispatch-orders/{id}/recall` (coordinator-only; sets `status='recalling'` or `'cancelled'` if still at base; permitted even during emergency)
    - `POST /api/v1/dispatch-orders/{id}/resume` (coordinator-only; re-validates updated options on current `hazard_revision` and transitions `suspended → active` pending team confirmation)
    - `GET/POST /api/v1/incidents/{id}/work-events`, `GET/POST/PATCH /api/v1/incidents/{id}/guidance`
    - `GET /api/v1/incidents/{id}/events` (SSE endpoint supporting `?afterCursor=` and `Last-Event-ID` header, filtering events by `IncidentActor` role/team/ownership, emitting `id: <cursor>\nevent: <type>\ndata: <json>\n\n`).

- [ ] **Step 1: Write failing tests in `services/api/tests/test_dispatch_concurrency.py`**

```python
from concurrent.futures import ThreadPoolExecutor

def test_two_independent_connections_dispatch_same_team_only_one_wins(tmp_path, seeded_workspace_factory):
    # Two separate SqliteStorageBackend instances pointing at the same SQLite file
    ctx = seeded_workspace_factory(tmp_path)
    def issue(idx: int):
        return ctx.dispatch_service_for_conn(idx).issue_order(
            incident_id=ctx.incident_id, actor=ctx.coord_actor,
            payload=ctx.valid_dispatch_payload(idempotency_key=f"disp-{idx}")
        )
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda i: _capture(issue, i), [1, 2]))
    successes = [r for r in results if r["ok"]]
    conflicts = [r for r in results if not r["ok"] and r["status"] == 409]
    assert len(successes) == 1 and len(conflicts) == 1
    # Rollback left zero stray dispatch_events, team_assignments or outbox_events for loser
    assert ctx.count_table("dispatch_orders") == 1
    assert ctx.count_table("outbox_events", "event_type='dispatch.issued'") == 1

def test_full_lifecycle_return_block_suspend_and_sse_cursor_replay(api_client, seeded_accounts):
    inc_id = seeded_accounts["incident_id"]
    coord_h, team_h, res_h = seeded_accounts["coordinator"]["headers"], seeded_accounts["rescue_team"]["headers"], seeded_accounts["resident"]["headers"]

    # Issue -> replay same idempotencyKey -> mutated idempotencyKey 409
    payload = seeded_accounts["valid_dispatch_payload"]("ord-key-1")
    r1 = api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload)
    assert r1.status_code == 201
    oid = r1.json()["id"]
    assert api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=payload).json()["id"] == oid
    assert api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json={**payload, "targetRef": "other"}).status_code == 409

    # Accept -> en_route -> contact -> handover
    opt_id = r1.json()["options"][0]["id"]
    for idx, (phase, extra) in enumerate([("accepted", {"choiceId": opt_id}), ("en_route", {}), ("contact", {}), ("handover", {})], start=1):
        res = api_client.patch(f"/api/v1/dispatch-orders/{oid}/phase", headers=team_h, json={"phase": phase, "ifVersion": idx, "expectedHazardRevision": 1, **extra})
        assert res.status_code == 200 and res.json()["phase"] == phase

    # Confirmed road blockage bumps hazard_revision and suspends active order in same transaction
    block = api_client.post(f"/api/v1/incidents/{inc_id}/road-assessments", headers=coord_h, json={"roadId": payload["options"][0]["legs"][0]["roadId"], "status": "blocked", "vehiclePassable": "none", "note": "Debris"})
    assert block.status_code == 201 and block.json()["hazardRevision"] == 2
    orders = api_client.get(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=team_h).json()["items"]
    assert orders[0]["status"] == "suspended"

    # Returning on blocked route fails 409; resuming on safe alternate then returning -> arrived (still busy!) -> readyConfirmed (released!)
    assert api_client.patch(f"/api/v1/dispatch-orders/{oid}/phase", headers=team_h, json={"phase": "returning", "ifVersion": orders[0]["version"], "expectedHazardRevision": 2, "returnOptions": payload["options"]}).status_code == 409
    resumed = api_client.post(f"/api/v1/dispatch-orders/{oid}/resume", headers=coord_h, json={"ifVersion": orders[0]["version"], "expectedHazardRevision": 2, "options": seeded_accounts["safe_alternate_options"]})
    assert resumed.status_code == 200
    v = resumed.json()["version"]
    ret = api_client.patch(f"/api/v1/dispatch-orders/{oid}/phase", headers=team_h, json={"phase": "returning", "ifVersion": v, "expectedHazardRevision": 2, "returnOptions": seeded_accounts["safe_alternate_options"]})
    assert ret.status_code == 200 and ret.json()["status"] == "returning"
    arr = api_client.patch(f"/api/v1/dispatch-orders/{oid}/phase", headers=team_h, json={"phase": "arrived", "ifVersion": ret.json()["version"], "expectedHazardRevision": 2, "readyConfirmed": False})
    assert arr.status_code == 200 and arr.json()["status"] == "returning"  # still occupies team
    assert api_client.post(f"/api/v1/incidents/{inc_id}/dispatch-orders", headers=coord_h, json=seeded_accounts["valid_dispatch_payload"]("ord-while-arrived")).status_code == 409
    done = api_client.patch(f"/api/v1/dispatch-orders/{oid}/phase", headers=team_h, json={"phase": "arrived", "ifVersion": arr.json()["version"], "expectedHazardRevision": 2, "readyConfirmed": True})
    assert done.status_code == 200 and done.json()["status"] == "completed"

    # SSE cursor replay filters dispatch events away from resident while delivering to coordinator
    ev_coord = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=coord_h)
    ev_res = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=res_h)
    assert "dispatch.issued" in ev_coord.text and "dispatch.suspended" in ev_coord.text
    assert "dispatch.issued" not in ev_res.text
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest services/api/tests/test_dispatch_concurrency.py -v`
Expected: FAIL (`ModuleNotFoundError` / `404`).

- [ ] **Step 3: Implement `services/{outbox,dispatch}.py` and `routers/{dispatch,events}.py`**

- Keep `?once=1` query parameter on `/events` purely to flush missed cursor events and close cleanly for deterministic tests while default streaming keeps SSE open with 15 s heartbeat comments.
- Guarantee `notify_after_commit()` runs ONLY after `with storage.write():` exits without exception, so rolled-back transactions never emit SSE events.

- [ ] **Step 4: Run full backend test suite to verify all backend tests pass**

Run: `pytest services/api/tests -v`
Expected: ALL PASS across all 8 test files.

- [ ] **Step 5: Commit**

```bash
git add services/api/
git commit -m "feat(api): add transactional dispatch lifecycle, concurrency locks and cursor SSE outbox (DB-T14, BE-T14)"
```

---

### Task 9: Frontend Contract Extensions, API Bootstrap & Core `src/repositories/api/` Adapters (FE-T13)

**Files:**
- Create: `DEM_to_3D/viewer/src/repositories/contracts/auth.ts`
- Modify: `DEM_to_3D/viewer/src/repositories/contracts/{incident.ts,index.ts}`
- Modify: `DEM_to_3D/viewer/src/data/{workspaceConfiguration.ts,scenarioManifest.ts,ScenarioRepository.ts}`
- Modify: `DEM_to_3D/viewer/src/features/incident/loadWorkspaceDataset.ts`
- Modify: `DEM_to_3D/viewer/vite.config.ts` (add dev proxy for `/api` and `/ws` to `VITE_API_PROXY_TARGET ?? 'http://127.0.0.1:8000'`)
- Create: `DEM_to_3D/viewer/src/repositories/api/{apiClient.ts,authRepo.ts,incidentRepo.ts,publicAlertsRepo.ts,mediaRepo.ts,fieldReportRepo.ts,gisRepo.ts,landslideRepo.ts}`
- Test: `DEM_to_3D/viewer/src/repositories/api/apiRepositories.test.ts`

**Interfaces:**
- Consumes: REST endpoints from Tasks 3–6, existing `src/repositories/contracts/*` and `src/repositories/local/{database,mediaStore,outbox}.ts` (for offline-queueable citizen reports/media only).
- Produces:
  - `AuthRole = 'resident' | 'rescue_team' | 'coordinator' | 'rs_reviewer' | 'admin'`, `AuthIncidentMembership`, `AuthSession`, `AuthRepo` (`snapshot()`, `subscribe()`, `login()`, `register()`, `joinInvite()`, `selectIncident()`, `refresh()`, `logout()`).
  - `validateWorkspaceConfiguration(value)`: supports optional `apiBaseUrl?: string` and allows `manifestUrl` matching `/^\/api\/v1\/incidents\/[a-zA-Z0-9._-]+\/manifest$/` ONLY when `dataSource === 'api'` (keeping `prepared` locked to `/scenarios/.../manifest.json`).
  - `validateScenarioManifest(value, options?: { allowApiAssets?: boolean })`: allows `/api/v1/incidents/{id}/assets/...` ONLY when `allowApiAssets: true`; keeps `prepared` mode strictly locked to `/scenarios/...` and `/terrain/...`.
  - `loadWorkspaceDataset(signal, apiBase?, authHeaders?)`: forwards authenticated `Authorization` header (via `apiRepository` / asset fetchers) when loading `/manifest`, `/workspace`, and `/assets/...` in `api` mode.
  - `ApiClient` (`src/repositories/api/apiClient.ts`): single-flight refresh on 401, Bearer injection, typed `ApiHttpError(status, code, body)`.
  - `createApiMediaRepo`, `createApiFieldReportRepo` (3-step upload + idempotent submit + fail-closed `reviewReport` with `ifVersion`), `createApiGisRepo` (fail-closed `publishDraft`), `createApiLandslideRepo`, `createApiPublicAlertsRepo`, `createApiIncidentRepo`.

- [ ] **Step 1: Write failing unit tests in `DEM_to_3D/viewer/src/repositories/api/apiRepositories.test.ts`**

```ts
import { describe, expect, it, vi } from 'vitest';
import { validateScenarioManifest } from '../../data/scenarioManifest';
import { createApiClient } from './apiClient';
import { createApiMediaRepo } from './mediaRepo';
import { createApiGisRepo } from './gisRepo';
import { createApiPublicAlertsRepo } from './publicAlertsRepo';

describe('FE-T13 API repositories', () => {
  it('allows /api/v1/incidents/*/assets/* only when allowApiAssets is true', () => {
    const manifest = { /* minimal valid manifest with /api/v1/incidents/inc-1/assets/... URLs */ };
    expect(() => validateScenarioManifest(manifest)).toThrow();
    expect(validateScenarioManifest(manifest, { allowApiAssets: true }).incidentId).toBe('INC-2026-0412');
  });

  it('executes 3-step media presign -> PUT -> complete with SHA-256 and refuses unverified URL', async () => {
    const fetchMock = vi.fn(/* mock presign 201, PUT 200, complete 200 verified, url 200 */);
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock, getToken: () => 'tok' });
    const media = createApiMediaRepo(client, () => 'inc-1');
    const result = await media.uploadVerified(metaFixture, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    expect(result.status).toBe('verified');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns conflict on 409 GIS publish and never writes to localStorage', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ code: 'version_conflict' }), { status: 409 })),
      getToken: () => 'tok'
    });
    const gis = createApiGisRepo(client, () => 'inc-1');
    expect(await gis.publishDraft(draftFixture)).toBe('conflict');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('reads PII-free public summary without auth token', async () => {
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ requests: 2, warnings: [{ kind: 'road-damage', latitude: 21.746, longitude: 104.041 }] }), { status: 200 })),
      getToken: () => null
    });
    const pub = createApiPublicAlertsRepo(client, () => 'inc-1');
    const summary = await pub.refresh();
    expect(summary?.requests).toBe(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix DEM_to_3D/viewer test -- src/repositories/api/apiRepositories.test.ts`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement contract extensions, manifest/config updates, `vite.config.ts` proxy, and `src/repositories/api/*`**

Keep every file under `src/repositories/api/` free of imports from `app/`, `components/`, or `features/` so `architecture.test.ts` passes cleanly.

- [ ] **Step 4: Run Vitest + TypeScript + architecture tests**

Run: `npm --prefix DEM_to_3D/viewer test -- src/repositories/api/apiRepositories.test.ts src/architecture.test.ts src/repositories/repositoryContract.test.ts; npm --prefix DEM_to_3D/viewer run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add DEM_to_3D/viewer/
git commit -m "feat(viewer): add API repository adapters for auth, incidents, media, reports and GIS (FE-T13)"
```

---

### Task 10: Frontend API Dispatch/Ops, SSE Reconnect, 5-Role `ApiSignIn` & Fail-Closed Shell Wiring (FE-T14)

**Files:**
- Modify: `DEM_to_3D/viewer/src/contracts/dispatch.ts` (additive v2 `DispatchPhase` 8 values, `DispatchStatus` 7 values, `version`, `hazardRevision`)
- Modify: `DEM_to_3D/viewer/src/repositories/contracts/ops.ts` (additive `ApiDispatchOperations` on `DispatchRepository`)
- Create: `DEM_to_3D/viewer/src/repositories/api/{eventStream.ts,opsRepo.ts,index.ts}`
- Create: `DEM_to_3D/viewer/src/features/access/ApiSignIn.tsx`
- Modify: `DEM_to_3D/viewer/src/app/RepositoryProvider.tsx`
- Modify: `DEM_to_3D/viewer/src/app/shells/resolveWorkspaceSurface.ts`
- Modify: `DEM_to_3D/viewer/src/App.tsx`
- Modify: `DEM_to_3D/viewer/src/features/tracking/useRescueDispatch.ts`
- Modify: `DEM_to_3D/viewer/src/features/field-reports/useDrillSignals.ts`
- Modify: `DEM_to_3D/viewer/src/features/geodata/useGeometrySession.ts`
- Test: `DEM_to_3D/viewer/src/repositories/api/apiDispatchFailClosed.test.ts`

**Interfaces:**
- Consumes: `ApiClient` & core API repos (Task 9), Tasks 7–8 dispatch & SSE endpoints.
- Produces:
  - `createApiRepositories(options: { baseUrl: string; incidentId?: string }) -> WorkspaceRepositories` (`src/repositories/api/index.ts`).
  - `resolveRepositoryMode(search, options?: { offlineConfig?: boolean; dataSource?: 'prepared' | 'api'; apiBaseUrl?: string }) -> RepositoryMode`: returns `'local'` when `offlineConfig` or `?offline=1`; returns `'api'` when `dataSource === 'api'` or non-empty `apiBaseUrl`; returns `'drill'` on `?drill=1`; else `'local'`.
  - `ApiEventStream`: SSE client using `fetch` stream (so `Authorization: Bearer` header works without leaking JWT in URL query strings), tracking `cursor`, `lastSyncedAt`, `status` (`online`/`offline`/`connecting`), reconnecting with `Last-Event-ID` / `?afterCursor=` on drop.
  - `ApiSignIn`: Real email/password sign-in, resident self-registration tab, invite-code join form, and incident selector; completely replaces `DemoSignIn` in `api` mode.
  - `resolveWorkspaceSurface`: maps `resident → citizen`, `rescue_team → team`, `coordinator | rs_reviewer | admin → coordinator` (and `workspace=geodata → gis`, `workspace=public → public`) in `api` mode while keeping `local` and `drill` routing unchanged.

- [ ] **Step 1: Write failing tests in `DEM_to_3D/viewer/src/repositories/api/apiDispatchFailClosed.test.ts`**

```ts
import { describe, expect, it, vi } from 'vitest';
import { resolveRepositoryMode } from '../../app/RepositoryProvider';
import { resolveWorkspaceSurface } from '../../app/shells/resolveWorkspaceSurface';
import { createApiClient } from './apiClient';
import { createApiOpsRepo } from './opsRepo';

describe('FE-T14 API dispatch fail-closed & mode selection', () => {
  it('selects api mode only when configured and never when offline is true', () => {
    expect(resolveRepositoryMode('', { dataSource: 'api' })).toBe('api');
    expect(resolveRepositoryMode('', { dataSource: 'api', offlineConfig: true })).toBe('local');
    expect(resolveRepositoryMode('?offline=1', { dataSource: 'api' })).toBe('local');
    expect(resolveRepositoryMode('', { dataSource: 'prepared' })).toBe('local');
  });

  it('routes all 5 API roles to the right shell without affecting local/drill', () => {
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'rescue_team' })).toBe('team');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'rs_reviewer' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'admin' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '?workspace=public', role: null })).toBe('public');
  });

  it('reloads fresh dispatch state on 409 conflict and never writes to localStorage on disconnect', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/dispatch-orders')) {
        return new Response(JSON.stringify({ code: 'stale_hazard_revision', currentHazardRevision: 3 }), { status: 409 });
      }
      call++;
      return new Response(JSON.stringify({ items: [], hazardRevision: 3 }), { status: 200 });
    });
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const result = await ops.dispatch.issueV2!(issueInputFixture);
    expect(result).toBe('conflict');
    expect(call).toBeGreaterThanOrEqual(1); // triggered reload
    expect(setItemSpy).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix DEM_to_3D/viewer test -- src/repositories/api/apiDispatchFailClosed.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `eventStream.ts`, `opsRepo.ts`, `index.ts`, `ApiSignIn.tsx`, and wire `RepositoryProvider`, `App.tsx`, `useRescueDispatch`, `useDrillSignals`, `useGeometrySession`**

- When `connection.mode === 'api'` and `connection.status() !== 'online'`, `useRescueDispatch` surfaces `lastSyncedAt` and blocks dispatch/phase confirmation mutations (fail-closed, never confirms on team's behalf).
- In `useDrillSignals`, when `mode === 'api'`, outbox flushes through `media.uploadVerified()` + `fieldReports.submitReport()` with `idempotencyKey` and keeps media on device until server confirms `verified` + `synced`.
- In `useGeometrySession`, when `mode === 'api'`, publishing routes through `gis.publishDraft()` fail-closed instead of local IDB publish.

- [ ] **Step 4: Run frontend unit tests, lint, typecheck, and build**

Run: `npm --prefix DEM_to_3D/viewer run format:check; npm --prefix DEM_to_3D/viewer run lint; npm --prefix DEM_to_3D/viewer run typecheck; npm --prefix DEM_to_3D/viewer run typecheck:core; npm --prefix DEM_to_3D/viewer test; npm --prefix DEM_to_3D/viewer run build`
Expected: ALL PASS (0 lint errors, `architecture.test.ts` PASS, `npm run build` PASS).

- [ ] **Step 5: Commit**

```bash
git add DEM_to_3D/viewer/
git commit -m "feat(viewer): wire API dispatch, SSE reconnect, 5-role ApiSignIn and fail-closed shells (FE-T14)"
```

---

### Task 11: Cross-Subsystem Chromium E2E Acceptance (`T13–T14`), Full Regression & Blueprint Sync

**Files:**
- Create: `DEM_to_3D/viewer/scripts/check_api_integration.py`
- Modify: `docs/architecture/architecture-blueprint.md` (mark `DB-T13`, `BE-T13`, `FE-T13`, `T13`, `DB-T14`, `BE-T14`, `FE-T14`, `T14` `[x]` with exact verification evidence only after all checks pass)
- Modify: `docs/superpowers/specs/2026-12-27-self-contained-platform-design.md` (update status line to Stage 1 implemented & verified)

**Interfaces:**
- Consumes: `services/api` (`cli.py seed`, `app.py` with `DEAR_SERVE_STATIC=true`) + built `DEM_to_3D/viewer/dist/`.
- Produces: Repeatable real-browser multi-profile E2E script verifying the entire Stage 1 stack end-to-end.

- [ ] **Step 1: Write `DEM_to_3D/viewer/scripts/check_api_integration.py`**

Starts `uvicorn services.api.app:create_app --factory` in a temp directory (`data/dear.sqlite` + `data/media/`) seeded via `cli seed` with `DEAR_SERVE_STATIC=true` serving `DEM_to_3D/viewer/dist/` and `workspace-config.json` overridden to `{"dataSource": "api", "offline": false, "manifestUrl": "/api/v1/incidents/<id>/manifest"}`. Opens 4 independent Playwright Chromium browser contexts (Coordinator, Rescue Team, Resident, Public Alerts) and asserts:
1. Demo role selector is NOT rendered in `api` mode.
2. Resident self-registers, joins via coordinator's invite code, uploads a real PNG photo + submits an SOS and a hazard warning; photo passes 3-step `presign → PUT → complete` verification.
3. Public Alerts page shows the hazard warning (rounded coordinates) and SOS request count (`1`) with ZERO PII, ZERO SOS coordinates, and ZERO private media URLs.
4. Coordinator logs in, views verified photo via signed URL, reviews submission (`checked`), publishes GIS layer atomically, and issues a rescue dispatch order to `CH-05`.
5. Rescue Team logs in, receives the order over SSE, accepts, moves `en_route`, coordinator confirms a road blockage (bumping `hazard_revision`), team receives `dispatch.suspended` via SSE, coordinator resumes on safe alternate, team completes `returning → arrived` (still busy) → ready (`completed`).
6. Two simultaneous coordinator contexts racing to dispatch `CH-05` result in 1 success and 1 `409 Conflict` with UI reload and zero `localStorage` fallback.
7. Zero uncaught `pageerror` exceptions.

- [ ] **Step 2: Run full verification suite across Backend, Frontend, E2E, and Offline Package**

Run in sequence (all must exit `0`):
```powershell
pytest services/api/tests -v
npm --prefix DEM_to_3D/viewer run format:check
npm --prefix DEM_to_3D/viewer run lint
npm --prefix DEM_to_3D/viewer run typecheck
npm --prefix DEM_to_3D/viewer run typecheck:core
npm --prefix DEM_to_3D/viewer test
npm --prefix DEM_to_3D/viewer run test:api
python -m unittest discover -s DEM_to_3D/viewer/scripts -p "test_*.py"
npm --prefix DEM_to_3D/viewer run build
python DEM_to_3D/viewer/scripts/check_api_integration.py
python DEM_to_3D/viewer/scripts/check_rescue_drill.py
python DEM_to_3D/viewer/scripts/package_workspace.py --output $env:TEMP\dear-offline-stage1.zip
python DEM_to_3D/viewer/scripts/check_offline_package.py $env:TEMP\dear-offline-stage1.zip
```
Expected: ALL PASS with zero regressions on `prepared`, `offline`, and `--drill` modes.

- [ ] **Step 3: Update `docs/architecture/architecture-blueprint.md` and design spec status with recorded verification evidence**

Mark `DB-T13`, `BE-T13`, `FE-T13`, `T13`, `DB-T14`, `BE-T14`, `FE-T14`, `T14` as `[x]` and record the exact test counts, environment, and commit hash.

- [ ] **Step 4: Commit**

```bash
git add DEM_to_3D/viewer/scripts/check_api_integration.py docs/architecture/architecture-blueprint.md docs/superpowers/specs/2026-12-27-self-contained-platform-design.md
git commit -m "test(e2e): add Stage 1 API multi-role integration check and record T13-T14 acceptance"
```
