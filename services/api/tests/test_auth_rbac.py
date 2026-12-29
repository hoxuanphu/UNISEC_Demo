from __future__ import annotations

from datetime import datetime, timedelta, timezone

import jwt
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services.api.auth.passwords import hash_password, verify_password
from services.api.auth.rbac import Actor, DEFAULT_ROLE_PERMISSIONS, resolve_incident_actor
from services.api.config import ApiSettings
from services.api.storage.base import ConflictError, ForbiddenError, NotFoundError, ValidationError
from services.api.storage.sqlite.store import SqliteStorageBackend


def test_resident_register_join_by_invite_and_revoke(api_client: TestClient, seeded_accounts):
    # Resident registers self — cannot escalate role via body
    reg = api_client.post(
        "/api/v1/auth/register",
        json={
            "email": "dan1@example.vn",
            "password": "StrongPassword!1",
            "fullName": "Nguyen Van A",
            "role": "admin",
        },
    )
    assert reg.status_code == 201
    token = reg.json()["accessToken"]
    me = api_client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200 and me.json()["memberships"] == []
    assert me.json()["isAdmin"] is False

    # Coordinator creates invite code; resident joins and gets resident role only
    coord_h = seeded_accounts["coordinator"]["headers"]
    inv = api_client.post(
        f"/api/v1/incidents/{seeded_accounts['incident_id']}/invites",
        headers=coord_h,
        json={"ttlHours": 24},
    )
    assert inv.status_code == 201
    code = inv.json()["code"]

    joined = api_client.post(
        "/api/v1/incidents/join",
        headers={"Authorization": f"Bearer {token}"},
        json={"code": code},
    )
    assert joined.status_code == 200 and joined.json()["role"] == "resident"

    # Re-joining with the same active invite is idempotent
    rejoined = api_client.post(
        "/api/v1/incidents/join",
        headers={"Authorization": f"Bearer {token}"},
        json={"code": code},
    )
    assert rejoined.status_code == 200 and rejoined.json()["role"] == "resident"

    # Revoking invite blocks subsequent join
    rev = api_client.delete(
        f"/api/v1/incidents/{seeded_accounts['incident_id']}/invites/{code}",
        headers=coord_h,
    )
    assert rev.status_code == 200
    reg2 = api_client.post(
        "/api/v1/auth/register",
        json={"email": "dan2@example.vn", "password": "StrongPassword!2", "fullName": "Tran B"},
    )
    assert reg2.status_code == 201
    blocked = api_client.post(
        "/api/v1/incidents/join",
        headers={"Authorization": f"Bearer {reg2.json()['accessToken']}"},
        json={"code": code},
    )
    assert blocked.status_code == 404


def test_admin_provisioning_and_cross_incident_and_refresh_rotation(
    api_client: TestClient, seeded_accounts
):
    # Non-admin cannot provision staff accounts
    res_h = seeded_accounts["resident"]["headers"]
    assert (
        api_client.post(
            "/api/v1/admin/users",
            headers=res_h,
            json={"email": "x@x.vn", "password": "StrongPassword!1", "fullName": "X"},
        ).status_code
        == 403
    )

    # Admin creates rescue_team account & assigns to incident and team
    adm_h = seeded_accounts["admin"]["headers"]
    created = api_client.post(
        "/api/v1/admin/users",
        headers=adm_h,
        json={
            "email": "team2@dear.local",
            "password": "StrongPassword!9",
            "fullName": "Team 2",
        },
    )
    assert created.status_code == 201
    uid = created.json()["id"]
    m = api_client.post(
        f"/api/v1/admin/incidents/{seeded_accounts['incident_id']}/memberships",
        headers=adm_h,
        json={"userId": uid, "role": "rescue_team"},
    )
    assert m.status_code == 201
    tm = api_client.post(
        f"/api/v1/admin/teams/{seeded_accounts['team_id']}/members",
        headers=adm_h,
        json={"userId": uid},
    )
    assert tm.status_code == 201

    # Login + refresh rotation invalidates previous refresh token
    login = api_client.post(
        "/api/v1/auth/login",
        json={"email": "team2@dear.local", "password": "StrongPassword!9"},
    )
    assert login.status_code == 200
    me = api_client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {login.json()['accessToken']}"},
    )
    assert me.status_code == 200
    assert seeded_accounts["team_id"] in me.json()["teamIds"]

    rt1 = login.json()["refreshToken"]
    ref = api_client.post("/api/v1/auth/refresh", json={"refreshToken": rt1})
    assert ref.status_code == 200 and ref.json()["refreshToken"] != rt1
    assert api_client.post("/api/v1/auth/refresh", json={"refreshToken": rt1}).status_code == 401

    # Cross-incident isolation: coordinator of another incident cannot manage invites here
    other_h = seeded_accounts["other_incident_user"]["headers"]
    cross = api_client.post(
        f"/api/v1/incidents/{seeded_accounts['incident_id']}/invites",
        headers=other_h,
        json={"ttlHours": 24},
    )
    assert cross.status_code == 403


def test_password_hashing_uses_scrypt_and_per_user_salt():
    h1 = hash_password("CorrectHorseBatteryStaple!")
    h2 = hash_password("CorrectHorseBatteryStaple!")
    assert h1.startswith("scrypt$")
    assert h1 != h2
    assert verify_password("CorrectHorseBatteryStaple!", h1) is True
    assert verify_password("WrongPassword!", h1) is False
    assert verify_password("CorrectHorseBatteryStaple!", "not-a-valid-hash") is False
    assert verify_password("CorrectHorseBatteryStaple!", "") is False


def test_email_normalization_and_token_storage_and_logout(
    api_client: TestClient, storage: SqliteStorageBackend
):
    reg = api_client.post(
        "/api/v1/auth/register",
        json={
            "email": "  Mixed.Case@Example.VN ",
            "password": "StrongPassword!1",
            "fullName": "Case User",
            "isAdmin": True,
        },
    )
    assert reg.status_code == 201
    assert reg.json()["user"]["email"] == "mixed.case@example.vn"
    assert reg.json()["user"]["isAdmin"] is False

    dup = api_client.post(
        "/api/v1/auth/register",
        json={
            "email": "mixed.case@example.vn",
            "password": "StrongPassword!2",
            "fullName": "Duplicate User",
        },
    )
    assert dup.status_code == 409
    assert dup.json()["code"] == "email_exists"

    login = api_client.post(
        "/api/v1/auth/login",
        json={"email": "MIXED.CASE@EXAMPLE.VN", "password": "StrongPassword!1"},
    )
    assert login.status_code == 200
    raw_rt = login.json()["refreshToken"]
    access = login.json()["accessToken"]

    # Database stores only SHA-256 hash of the refresh token, never the raw value
    with storage.read() as tx:
        rows = tx.fetchall("SELECT token_hash FROM refresh_tokens")
    assert len(rows) >= 1
    assert all(row["token_hash"] != raw_rt and len(row["token_hash"]) == 64 for row in rows)

    # Logout revokes refresh token so subsequent refresh returns 401
    out = api_client.post(
        "/api/v1/auth/logout",
        headers={"Authorization": f"Bearer {access}"},
        json={"refreshToken": raw_rt},
    )
    assert out.status_code == 200
    assert api_client.post("/api/v1/auth/refresh", json={"refreshToken": raw_rt}).status_code == 401

    # Malformed/non-Bearer Authorization header on optional-auth logout returns 401
    login2 = api_client.post(
        "/api/v1/auth/login",
        json={"email": "mixed.case@example.vn", "password": "StrongPassword!1"},
    )
    assert login2.status_code == 200
    rt2 = login2.json()["refreshToken"]
    for bad_header in ("Basic foo", "Bearer ", "Bearer a b", ""):
        res = api_client.post(
            "/api/v1/auth/logout",
            headers={"Authorization": bad_header},
            json={"refreshToken": rt2},
        )
        assert res.status_code == 401, f"expected 401 for {bad_header!r}, got {res.status_code}"
    # Absent Authorization header with refreshToken still revokes cleanly
    assert api_client.post("/api/v1/auth/logout", json={"refreshToken": rt2}).status_code == 200
    assert api_client.post("/api/v1/auth/refresh", json={"refreshToken": rt2}).status_code == 401

    # Wrong password returns 401
    bad_login = api_client.post(
        "/api/v1/auth/login",
        json={"email": "mixed.case@example.vn", "password": "WrongPassword!9"},
    )
    assert bad_login.status_code == 401


def test_invalid_expired_wrong_type_jwt_and_disabled_user(
    api_client: TestClient, storage: SqliteStorageBackend, settings: ApiSettings, seeded_accounts
):
    # Missing / malformed auth header
    assert api_client.get("/api/v1/auth/me").status_code == 401
    assert (
        api_client.get("/api/v1/auth/me", headers={"Authorization": "Bearer not-a-jwt"}).status_code
        == 401
    )

    now = datetime.now(timezone.utc)
    # Expired token
    expired = jwt.encode(
        {
            "sub": seeded_accounts["resident"]["id"],
            "iat": int((now - timedelta(hours=2)).timestamp()),
            "exp": int((now - timedelta(hours=1)).timestamp()),
            "jti": "exp-1",
            "type": "access",
        },
        settings.jwt_secret,
        algorithm="HS256",
    )
    assert (
        api_client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {expired}"}).status_code
        == 401
    )

    # Wrong token type
    wrong_type = jwt.encode(
        {
            "sub": seeded_accounts["resident"]["id"],
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(hours=1)).timestamp()),
            "jti": "wt-1",
            "type": "refresh",
        },
        settings.jwt_secret,
        algorithm="HS256",
    )
    assert (
        api_client.get(
            "/api/v1/auth/me", headers={"Authorization": f"Bearer {wrong_type}"}
        ).status_code
        == 401
    )

    # Disabled account rejected even with valid token
    uid = seeded_accounts["resident"]["id"]
    with storage.write() as tx:
        tx.execute("UPDATE users SET account_status='disabled' WHERE id=?", (uid,))
    assert api_client.get("/api/v1/auth/me", headers=seeded_accounts["resident"]["headers"]).status_code == 401


def test_rbac_matrix_invite_limits_and_client_role_headers_ignored(
    api_client: TestClient, storage: SqliteStorageBackend, seeded_accounts
):
    # Python constant matches SQLite seed matrix exactly
    with storage.read() as tx:
        rows = tx.fetchall("SELECT role, permission FROM role_permissions")
    db_matrix: dict[str, set[str]] = {}
    for row in rows:
        db_matrix.setdefault(row["role"], set()).add(row["permission"])
    assert {r: frozenset(p) for r, p in db_matrix.items()} == DEFAULT_ROLE_PERMISSIONS

    inc_id = seeded_accounts["incident_id"]
    with storage.read() as tx:
        reviewer = resolve_incident_actor(
            tx,
            Actor(
                user_id=seeded_accounts["rs_reviewer"]["id"],
                email=seeded_accounts["rs_reviewer"]["email"],
                full_name="RS Reviewer",
                is_admin=False,
            ),
            inc_id,
        )
        team = resolve_incident_actor(
            tx,
            Actor(
                user_id=seeded_accounts["rescue_team"]["id"],
                email=seeded_accounts["rescue_team"]["email"],
                full_name="Rescue Team CH-05",
                is_admin=False,
            ),
            inc_id,
        )
    assert reviewer.has_permission("gis:write")
    assert team.has_permission("submission:create")
    assert team.has_permission("submission:read_own")
    res_h = {
        **seeded_accounts["resident"]["headers"],
        "X-Role": "admin",
        "X-DEAR-Role": "coordinator",
    }
    assert (
        api_client.post(f"/api/v1/incidents/{inc_id}/invites", headers=res_h, json={"ttlHours": 1}).status_code
        == 403
    )

    # maxUses=1 allows first new user and blocks second
    coord_h = seeded_accounts["coordinator"]["headers"]
    inv = api_client.post(
        f"/api/v1/incidents/{inc_id}/invites",
        headers=coord_h,
        json={"ttlHours": 1, "maxUses": 1},
    )
    assert inv.status_code == 201
    code = inv.json()["code"]

    u1 = api_client.post(
        "/api/v1/auth/register",
        json={"email": "max1@example.vn", "password": "StrongPassword!1", "fullName": "Max 1"},
    ).json()["accessToken"]
    u2 = api_client.post(
        "/api/v1/auth/register",
        json={"email": "max2@example.vn", "password": "StrongPassword!2", "fullName": "Max 2"},
    ).json()["accessToken"]

    assert (
        api_client.post(
            "/api/v1/incidents/join", headers={"Authorization": f"Bearer {u1}"}, json={"code": code}
        ).status_code
        == 200
    )
    assert (
        api_client.post(
            "/api/v1/incidents/join", headers={"Authorization": f"Bearer {u2}"}, json={"code": code}
        ).status_code
        == 404
    )

    # Expired invite code returns 404
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO incident_invites(id, incident_id, code, role, created_by, expires_at, created_at) "
            "VALUES ('inv-exp', ?, 'EXPIRED-CODE-1', 'resident', ?, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')",
            (inc_id, seeded_accounts["coordinator"]["id"]),
        )
    assert (
        api_client.post(
            "/api/v1/incidents/join",
            headers={"Authorization": f"Bearer {u2}"},
            json={"code": "EXPIRED-CODE-1"},
        ).status_code
        == 404
    )


def test_health_cors_and_domain_exception_handlers(api_client: TestClient, app: FastAPI):
    health = api_client.get("/health", headers={"Origin": "http://localhost:5173"})
    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    assert health.headers.get("access-control-allow-origin") == "http://localhost:5173"

    @app.get("/_test/not-found")
    def _nf():
        raise NotFoundError("missing thing")

    @app.get("/_test/forbidden")
    def _fb():
        raise ForbiddenError("nope")

    @app.get("/_test/conflict")
    def _cf():
        raise ConflictError(
            code="stale_route",
            detail="Hazard changed",
            current_version=4,
            current_hazard_revision=9,
        )

    @app.get("/_test/validation")
    def _ve():
        raise ValidationError("bad input")

    assert api_client.get("/_test/not-found").status_code == 404
    assert api_client.get("/_test/forbidden").status_code == 403
    conflict = api_client.get("/_test/conflict")
    assert conflict.status_code == 409
    assert conflict.json() == {
        "code": "stale_route",
        "detail": "Hazard changed",
        "currentVersion": 4,
        "currentHazardRevision": 9,
    }
    assert api_client.get("/_test/validation").status_code == 422


def test_login_rejects_oversized_and_non_string_password_before_scrypt(
    api_client: TestClient,
    storage: SqliteStorageBackend,
    settings: ApiSettings,
    seeded_accounts,
    monkeypatch,
):
    import pytest

    from services.api.auth.tokens import AuthenticationError
    from services.api.services import auth_service

    called = False

    def _fail_if_called(password: str, stored_hash: str) -> bool:
        nonlocal called
        called = True
        raise AssertionError("verify_password must not be called for invalid/oversized passwords")

    monkeypatch.setattr(auth_service, "verify_password", _fail_if_called)

    resp = api_client.post(
        "/api/v1/auth/login",
        json={"email": seeded_accounts["resident"]["email"], "password": "a" * 1025},
    )
    assert resp.status_code == 401
    assert called is False

    with pytest.raises(AuthenticationError, match="Invalid email or password"):
        auth_service.login(
            storage,
            settings,
            email=seeded_accounts["resident"]["email"],
            password=12345,  # type: ignore[arg-type]
        )
    assert called is False


def test_cors_wildcard_disables_allow_credentials(
    tmp_path,
    storage: SqliteStorageBackend,
    media,
    monkeypatch,
):
    from services.api.app import create_app
    from services.api.config import load_settings

    monkeypatch.setenv("DEAR_ENV", "test")
    monkeypatch.setenv("DEAR_JWT_SECRET", "test-cors-secret-0123456789abcdef")
    monkeypatch.setenv("DEAR_CORS_ORIGINS", "*")
    monkeypatch.setenv("DEAR_SQLITE_PATH", str(tmp_path / "cors.sqlite"))
    monkeypatch.setenv("DEAR_MEDIA_ROOT", str(tmp_path / "cors-media"))
    wildcard_settings = load_settings()
    assert wildcard_settings.cors_origins == ("*",)

    wildcard_app = create_app(settings=wildcard_settings, storage=storage, media=media)
    with TestClient(wildcard_app) as client:
        res = client.get("/health", headers={"Origin": "http://other.example"})
        assert res.status_code == 200
        assert res.headers.get("access-control-allow-credentials") is None
        preflight = client.options(
            "/health",
            headers={
                "Origin": "http://other.example",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert preflight.headers.get("access-control-allow-credentials") is None

    explicit_settings = ApiSettings(
        env="test",
        storage_backend="sqlite",
        media_backend="local",
        sqlite_path=tmp_path / "cors-explicit.sqlite",
        media_root=tmp_path / "cors-explicit-media",
        jwt_secret="test-cors-secret-0123456789abcdef",
        cors_origins=("http://localhost:5173",),
    )
    explicit_app = create_app(settings=explicit_settings, storage=storage, media=media)
    with TestClient(explicit_app) as client:
        res = client.get("/health", headers={"Origin": "http://localhost:5173"})
        assert res.status_code == 200
        assert res.headers.get("access-control-allow-credentials") == "true"
