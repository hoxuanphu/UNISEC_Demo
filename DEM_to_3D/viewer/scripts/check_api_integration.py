"""Cross-subsystem Chromium E2E acceptance test for Stage 1 (T13-T14).

Starts a real FastAPI (`services.api`) server backed by a temporary SQLite DB,
local disk media directory, and a temporary copy of `DEM_to_3D/viewer/dist/`
with `workspace-config.json` switched to `api` mode (`DEAR_SERVE_STATIC=true`).

Verifies with independent Playwright Chromium browser contexts:
1. Demo role selector is NOT rendered in `api` mode (`ApiSignIn` is shown).
2. Resident self-registers, joins via coordinator's invite code, uploads a real
   PNG photo (3-step presign -> PUT -> complete), and submits both a hazard
   warning and an SOS.
3. Public Alerts page shows the hazard warning (rounded coordinates) and SOS
   request count (1) with ZERO PII, ZERO exact SOS coordinates, and ZERO
   private media URLs.
4. Coordinator logs in via UI, views the verified photo via signed URL, reviews
   the submission (`checked`), publishes a GIS layer atomically, and issues a
   rescue dispatch order to CH-05.
5. Rescue Team logs in via UI, receives the order over live SSE, accepts, moves
   `en_route`, coordinator confirms a road blockage (bumping `hazard_revision`),
   team receives `dispatch.suspended` via SSE, coordinator resumes on a safe
   alternate, team confirms resumed route and completes `returning -> arrived`
   (still occupied) -> ready (`completed`).
6. Two simultaneous coordinator contexts racing to dispatch CH-05 result in
   exactly 1 success and 1 `409 Conflict` with UI reload and zero `localStorage`
   dispatch fallback.
7. Zero uncaught `pageerror` exceptions across all browser contexts.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

VIEWER_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = VIEWER_DIR.parents[1]
DIST_DIR = VIEWER_DIR / "dist"
INCIDENT_ID = "inc-che-tao"
SEED_PASSWORD = "DearStage1TestPassword!2026"

# Valid 1x1 red PNG bytes (decoded by Chromium createImageBitmap and server-verified).
TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_for_health(base_url: str, proc: subprocess.Popen[bytes], timeout_s: float = 30.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_error: str | None = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stdout, stderr = proc.communicate(timeout=5)
            raise RuntimeError(
                f"API server exited prematurely (code {proc.returncode}).\n"
                f"STDOUT:\n{stdout.decode('utf-8', 'replace')}\n"
                f"STDERR:\n{stderr.decode('utf-8', 'replace')}"
            )
        try:
            with urllib.request.urlopen(f"{base_url}/health", timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:
            last_error = str(exc)
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for /health at {base_url}: {last_error}")


def _http_json(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    token: str | None = None,
) -> tuple[int, Any]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(body)
        except json.JSONDecodeError:
            parsed = body
        return exc.code, parsed


def _make_context(
    browser: Browser,
    base_url: str,
    errors: list[str],
    label: str,
) -> tuple[BrowserContext, Page]:
    ctx = browser.new_context(viewport={"width": 1440, "height": 960})

    def _route(route: Any) -> None:
        url = route.request.url
        if url.startswith((base_url + "/", "blob:", "data:")):
            route.continue_()
        else:
            route.abort()

    ctx.route("**/*", _route)
    page = ctx.new_page()
    page.on("pageerror", lambda err: errors.append(f"[{label}] {err}"))
    return ctx, page


def _sign_in_ui(page: Page, base_url: str, email: str, password: str, *, query: str = "") -> None:
    page.goto(f"{base_url}/?map=2d&lang=en{query}")
    # Item 1: demo role selector must NEVER be rendered in api mode.
    expect(page.get_by_role("heading", name="Road information and disaster response")).to_be_visible(timeout=20000)
    expect(page.locator(".demo-role-options")).to_have_count(0)
    expect(page.get_by_role("button", name="Enter app")).to_have_count(0)
    page.get_by_label("Email").fill(email)
    page.get_by_label("Password").fill(password)
    page.get_by_role("button", name="Sign in", exact=True).click()


def _select_incident_if_prompted(page: Page) -> None:
    # Auto-selects the single incident, but handle picker gracefully if shown.
    picker = page.get_by_role("heading", name="Select incident")
    try:
        if picker.is_visible(timeout=1500):
            page.locator(".api-incident-option").first.click()
    except Exception:
        pass


def _get_session_token(page: Page) -> str:
    raw = page.evaluate("() => sessionStorage.getItem('dear.api-auth-session.v1')")
    assert raw, "Missing API auth session in sessionStorage"
    return json.loads(raw)["accessToken"]


def _dispatch_payload_for_roads(
    *,
    idempotency_key: str,
    hazard_revision: int,
    revision_id: str,
    base_id: str,
    target_ref: str,
    coords: list[list[float]],
    legs: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "idempotencyKey": idempotency_key,
        "expectedHazardRevision": hazard_revision,
        "teamId": "CH-05",
        "baseId": base_id,
        "targetRef": target_ref,
        "revisionId": revision_id,
        "networkVersion": "local-network-v1",
        "mode": "foot",
        "routeLabel": ["Tuyến tiếp cận an toàn", "Safe approach route"],
        "gapM": 0,
        "options": [
            {
                "baseId": base_id,
                "mode": "foot",
                "isPrimary": True,
                "direction": "outbound",
                "routeGeom": {"type": "LineString", "coordinates": coords},
                "legs": legs,
            }
        ],
    }


def _build_multileg_road_route(
    base_id: str,
    target_comm_id: str,
    road_ids: list[str],
) -> dict[str, Any]:
    """Build a contiguous multi-leg open-road route from base_id to target_comm_id along road_ids."""
    import math
    from pyproj import Transformer

    data_dir = REPO_ROOT / "DEM_to_3D" / "viewer" / "public" / "scenarios" / "che-tao"
    inc = json.loads((data_dir / "v0.3" / "incident.json").read_text(encoding="utf-8"))
    net = json.loads((data_dir / "local-network.json").read_text(encoding="utf-8"))
    site = next(s for s in inc["responseSites"] if s["id"] == base_id)
    comm = next(c for c in inc["communities"] if c["id"] == target_comm_id)
    roads_by_id = {r["id"]: r for r in net["roads"]}
    sx, sy = float(site["projected"]["x"]), float(site["projected"]["y"])
    tx, ty = float(comm["projected"]["x"]), float(comm["projected"]["y"])

    def _dist(a: dict[str, Any], b: dict[str, Any]) -> float:
        return math.hypot(float(a["x"]) - float(b["x"]), float(a["y"]) - float(b["y"]))

    def _same_pt(a: dict[str, Any], b: dict[str, Any]) -> bool:
        return _dist(a, b) < 1.0

    # Determine orientation of each road along the chain
    ordered_segments: list[tuple[str, list[dict[str, Any]]]] = []
    for idx, rid in enumerate(road_ids):
        pts = list(roads_by_id[rid]["points"])
        if idx == 0:
            # Find snapped projection of base onto first road and orient toward road_ids[1]
            best_seg: tuple[float, int, float, float] | None = None
            for i in range(1, len(pts)):
                ax, ay = float(pts[i - 1]["x"]), float(pts[i - 1]["y"])
                bx, by = float(pts[i]["x"]), float(pts[i]["y"])
                dx, dy = bx - ax, by - ay
                len2 = dx * dx + dy * dy
                t = max(0.0, min(1.0, ((sx - ax) * dx + (sy - ay) * dy) / len2)) if len2 else 0.0
                px, py = ax + t * dx, ay + t * dy
                d = math.hypot(sx - px, sy - py)
                if best_seg is None or d < best_seg[0]:
                    best_seg = (d, i, px, py)
            assert best_seg is not None and best_seg[0] <= 1.0, f"Base {base_id} too far from {rid}: {best_seg}"
            _, seg_i, px, py = best_seg
            # rescueBases() snaps base.projected to the exact nearest road projection (px, py).
            start_pt = {"x": px, "y": py}
            if len(road_ids) > 1:
                nxt_pts = roads_by_id[road_ids[1]]["points"]
                end_matches_nxt = _same_pt(pts[-1], nxt_pts[0]) or _same_pt(pts[-1], nxt_pts[-1])
                start_matches_nxt = _same_pt(pts[0], nxt_pts[0]) or _same_pt(pts[0], nxt_pts[-1])
                assert end_matches_nxt or start_matches_nxt, f"{rid} disconnected from {road_ids[1]}"
                if end_matches_nxt:
                    seg_pts = [start_pt, *pts[seg_i:]]
                else:
                    seg_pts = [start_pt, *reversed(pts[:seg_i])]
            else:
                seg_pts = [start_pt, *pts[seg_i:]]
        else:
            prev_end = ordered_segments[-1][1][-1]
            if _same_pt(prev_end, pts[0]):
                seg_pts = pts
            elif _same_pt(prev_end, pts[-1]):
                seg_pts = list(reversed(pts))
            else:
                raise AssertionError(f"Road {rid} does not connect to previous road end {prev_end}")
            if idx == len(road_ids) - 1:
                ti, td = min(
                    ((i, math.hypot(float(p["x"]) - tx, float(p["y"]) - ty)) for i, p in enumerate(seg_pts)),
                    key=lambda item: item[1],
                )
                assert td <= 300.0 and ti >= 1, f"Target {target_comm_id} too far from {rid} ({td}m, idx={ti})"
                seg_pts = seg_pts[: ti + 1]
        ordered_segments.append((rid, seg_pts))

    all_pts: list[dict[str, Any]] = []
    legs: list[dict[str, Any]] = []
    for seq_no, (rid, seg_pts) in enumerate(ordered_segments):
        cleaned: list[dict[str, Any]] = []
        for p in seg_pts:
            if not cleaned or _dist(cleaned[-1], p) >= 1e-4:
                cleaned.append(p)
        if seq_no == 0:
            from_idx = 0
            all_pts.extend(cleaned)
        else:
            from_idx = len(all_pts) - 1
            for p in cleaned:
                if _dist(all_pts[-1], p) >= 1e-4:
                    all_pts.append(p)
        to_idx = len(all_pts) - 1
        assert to_idx > from_idx, f"Zero-length leg for {rid}"
        legs.append(
            {
                "sequenceNo": seq_no,
                "kind": "road",
                "roadId": rid,
                "fromIndex": from_idx,
                "toIndex": to_idx,
            }
        )

    tr = Transformer.from_crs(net["crs"], "EPSG:4326", always_xy=True)
    coords = [[float(lon), float(lat)] for pt in all_pts for lon, lat in [tr.transform(pt["x"], pt["y"])]]
    return {
        "baseId": base_id,
        "targetRef": f"community:{target_comm_id}",
        "blockRoadId": road_ids[-1],
        "coords": coords,
        "legs": legs,
    }


def _find_two_open_roads(base_url: str, token: str) -> tuple[dict[str, Any], dict[str, Any], str]:
    status, revisions = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/revisions", token=token)
    assert status == 200 and revisions, (status, revisions)
    revision_id = revisions[0]["id"]
    primary = _build_multileg_road_route(
        "AP-VILLAGE-B", "CT", ["local-1-0", "local-0-0", "local-4-0", "local-4-1", "local-4-2"]
    )
    alternate = _build_multileg_road_route(
        "AP-VILLAGE-B", "CT", ["local-1-0", "local-0-0", "local-4-0", "local-4-1", "local-6-1", "local-7-0"]
    )
    assert primary["blockRoadId"] not in {leg["roadId"] for leg in alternate["legs"]}
    return primary, alternate, revision_id


def _dispatch_storage_keys(page: Page) -> list[str]:
    return page.evaluate(
        "() => Object.keys(localStorage).filter(k => k.includes('rescue-order') || k.includes('dispatch'))"
    )


def run(chrome: str | None) -> None:
    if not (DIST_DIR / "index.html").is_file():
        raise FileNotFoundError(f"Built viewer dist not found at {DIST_DIR}. Run npm run build first.")

    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))

    tmp_root = Path(tempfile.mkdtemp(prefix="dear-stage1-e2e-"))
    server_proc: subprocess.Popen[bytes] | None = None
    errors: list[str] = []

    try:
        sqlite_path = tmp_root / "data" / "dear.sqlite"
        media_root = tmp_root / "data" / "media"
        static_dist = tmp_root / "dist"
        photo_path = tmp_root / "field-slide.png"
        photo_path.write_bytes(TINY_PNG_BYTES)

        shutil.copytree(DIST_DIR, static_dist)
        (static_dist / "workspace-config.json").write_text(
            json.dumps(
                {
                    "dataSource": "api",
                    "offline": False,
                    "manifestUrl": f"/api/v1/incidents/{INCIDENT_ID}/manifest",
                }
            ),
            encoding="utf-8",
        )

        # Seed using services.api.cli seed subprocess so CLI wiring is exercised end-to-end.
        seed_env = os.environ.copy()
        seed_env.update(
            {
                "DEAR_ENV": "development",
                "DEAR_JWT_SECRET": "stage1-e2e-secret-key-0123456789abcdef",
                "DEAR_SQLITE_PATH": str(sqlite_path),
                "DEAR_MEDIA_ROOT": str(media_root),
                "DEAR_SEED_PASSWORD": SEED_PASSWORD,
                "DEAR_SERVE_STATIC": "true",
                "DEAR_STATIC_DIR": str(static_dist),
            }
        )
        seed_res = subprocess.run(
            [sys.executable, "-m", "services.api.cli", "seed", "--incident-id", INCIDENT_ID],
            cwd=str(REPO_ROOT),
            env=seed_env,
            capture_output=True,
            text=True,
            check=True,
        )
        seed_summary = json.loads(seed_res.stdout)
        assert seed_summary["incidentId"] == INCIDENT_ID
        print(f"[seed] Seeded {INCIDENT_ID} with {seed_summary['eoAssets']} EO assets")

        port = _find_free_port()
        base_url = f"http://127.0.0.1:{port}"
        server_proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "uvicorn",
                "services.api.app:create_app",
                "--factory",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--log-level",
                "warning",
            ],
            cwd=str(REPO_ROOT),
            env=seed_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        _wait_for_health(base_url, server_proc)
        print(f"[server] Listening at {base_url} (DEAR_SERVE_STATIC=true)")

        # Verify workspace-config.json served cleanly by FastAPI static mount.
        st, cfg = _http_json(f"{base_url}/workspace-config.json")
        assert st == 200 and cfg["dataSource"] == "api" and cfg["offline"] is False

        with sync_playwright() as playwright:
            launch_kwargs: dict[str, Any] = {"headless": True}
            if chrome:
                launch_kwargs["executable_path"] = chrome
            browser = playwright.chromium.launch(**launch_kwargs)
            try:
                coord_ctx, coord_page = _make_context(browser, base_url, errors, "coordinator")
                team_ctx, team_page = _make_context(browser, base_url, errors, "rescue_team")
                res_ctx, res_page = _make_context(browser, base_url, errors, "resident")
                pub_ctx, pub_page = _make_context(browser, base_url, errors, "public")

                # 1. Public Alerts initially shows 0 requests / 0 warnings with no demo/auth error.
                pub_page.goto(f"{base_url}/?map=2d&lang=en&workspace=public")
                expect(pub_page.locator(".drill-public")).to_contain_text("Public · Connected", timeout=15000)
                expect(pub_page.locator(".drill-public")).to_contain_text("0 rescue request(s) recorded", timeout=10000)
                expect(pub_page.locator(".demo-role-options")).to_have_count(0)
                expect(pub_page.get_by_role("button", name="Enter app")).to_have_count(0)
                print("[1/7] Public Alerts booted cleanly in API mode without auth/401")

                # 2. Coordinator logs in via UI (verifying NO demo role selector).
                _sign_in_ui(coord_page, base_url, "coord@dear.local", SEED_PASSWORD)
                _select_incident_if_prompted(coord_page)
                expect(coord_page.locator(".drill-status")).to_contain_text("Live dispatch · Connected", timeout=30000)
                coord_token = _get_session_token(coord_page)
                print("[2/7] Coordinator signed in via ApiSignIn UI (no demo selector)")

                # Coordinator issues a fresh invite code for the new resident.
                st, invite = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/invites",
                    method="POST",
                    payload={"ttlHours": 24, "maxUses": 5},
                    token=coord_token,
                )
                assert st == 201 and invite.get("code"), (st, invite)
                invite_code = invite["code"]

                # Track media 3-step upload & submission requests from resident context.
                media_steps: list[tuple[str, str, int]] = []
                sub_steps: list[tuple[str, str, int]] = []
                res_page.on(
                    "response",
                    lambda r: (
                        media_steps.append((r.request.method, r.url, r.status))
                        if "/api/v1/media/" in r.url
                        else sub_steps.append((r.request.method, r.url, r.status))
                        if "/submissions" in r.url
                        else None
                    ),
                )

                # 3. Resident self-registers via ApiSignIn UI and joins using invite code.
                resident_email = "new.resident@dear.local"
                resident_name = "Lo Thi E2E"
                res_page.goto(f"{base_url}/?map=2d&lang=en")
                expect(res_page.locator(".demo-role-options")).to_have_count(0)
                res_page.get_by_role("tab", name="Register").click()
                res_page.get_by_label("Full name").fill(resident_name)
                res_page.get_by_label("Email").fill(resident_email)
                res_page.get_by_label("Password (at least 8 characters)").fill("ResidentPass!2026")
                res_page.get_by_role("button", name="Create resident account").click()
                expect(res_page.get_by_role("heading", name="Select incident")).to_be_visible(timeout=15000)
                res_page.get_by_label("Invite code").fill(invite_code)
                res_page.get_by_role("button", name="Join incident").click()
                expect(res_page.locator(".citizen-workspace")).to_be_visible(timeout=30000)
                # Resident submits an SOS via UI while on the default Directions view.
                expect(res_page.locator(".drill-status")).to_contain_text("Live dispatch", timeout=20000)
                res_token = _get_session_token(res_page)
                print("[3/7] Resident self-registered via UI and joined via invite code")

                # Print ARIA if Ask for rescue isn't visible right away so any API-mode UI regression surfaces cleanly.
                sos_btn = res_page.get_by_role("button", name="Ask for rescue", exact=True)
                try:
                    expect(sos_btn).to_be_visible(timeout=15000)
                except AssertionError:
                    print("[diag] citizen body text:", res_page.locator("body").inner_text()[:800])
                    raise
                sos_btn.click()
                try:
                    expect(res_page.locator(".citizen-help-sent")).to_be_visible(timeout=20000)
                except AssertionError:
                    st, srv_subs = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/submissions", token=coord_token)
                    print("[diag] sub_steps:", sub_steps)
                    print("[diag] server submissions:", st, srv_subs)
                    raise

                # Resident uploads a real PNG photo & submits a suspected-landslide hazard warning via UI.
                res_page.get_by_role("button", name="Report", exact=True).click()
                res_page.locator("input[type='file'][multiple]").set_input_files(str(photo_path))
                expect(res_page.locator(".citizen-photo-strip img")).to_be_visible(timeout=10000)
                res_page.get_by_label("Report type").select_option("suspected-landslide")
                res_page.locator(".citizen-report-form textarea").fill("Fresh mudslide blocking culvert near Village A")
                res_page.get_by_role("button", name="My location").click()
                res_page.wait_for_timeout(1200)
                if res_page.locator(".citizen-position-value").count() == 0:
                    res_page.locator(".citizen-position details summary").click()
                    res_page.get_by_label("Report latitude").fill("21.724679")
                    res_page.get_by_label("Report longitude").fill("104.033291")
                res_page.get_by_role("button", name="Send report").click()

                # Verify 3-step media upload pipeline (presign -> PUT -> complete) succeeded on server!
                deadline = time.monotonic() + 20.0
                while time.monotonic() < deadline:
                    methods = {m for m, u, s in media_steps if 200 <= s < 300}
                    if {"POST", "PUT"}.issubset(methods) and any(
                        u.endswith("/complete") and s == 200 for _, u, s in media_steps
                    ):
                        break
                    res_page.wait_for_timeout(250)
                assert any(u.endswith("/presign") and s == 201 for _, u, s in media_steps), media_steps
                assert any(m == "PUT" and "/upload/" in u and s == 200 for m, u, s in media_steps), media_steps
                assert any(u.endswith("/complete") and s == 200 for _, u, s in media_steps), media_steps
                print("[3b/7] Verified 3-step presign -> PUT -> complete photo upload in Chromium")

                # Confirm server received both submissions (1 hazard with verified photo, 1 SOS).
                deadline = time.monotonic() + 15.0
                subs: list[dict[str, Any]] = []
                while time.monotonic() < deadline:
                    st, subs = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/submissions", token=coord_token)
                    if st == 200 and len(subs) >= 2:
                        break
                    time.sleep(0.25)
                assert len(subs) == 2, (
                    f"Expected 2 submissions (hazard + SOS), got {subs}; sub_steps={sub_steps}; media_steps={media_steps}"
                )
                hazard_sub = next(s for s in subs if s["kind"] == "suspected-landslide")
                sos_sub = next(s for s in subs if s["kind"] == "help")
                assert len(hazard_sub["mediaIds"]) == 1, hazard_sub
                sos_lon, sos_lat = sos_sub["geom"]["coordinates"][:2]
                haz_lon, haz_lat = hazard_sub["geom"]["coordinates"][:2]

                # Double-check server marked the uploaded photo verified.
                st, dl_meta = _http_json(
                    f"{base_url}/api/v1/media/{hazard_sub['mediaIds'][0]}/url",
                    token=coord_token,
                )
                assert st == 200 and dl_meta["url"].startswith("/api/v1/media/download/"), (st, dl_meta)

                # 4. Public Alerts page shows hazard warning (rounded coords) & SOS count (1), ZERO PII/SOS coords/media URLs.
                expect(pub_page.locator(".drill-public")).to_contain_text("1 rescue request(s) recorded", timeout=15000)
                expect(pub_page.locator(".drill-public")).to_contain_text("1 hazard reports", timeout=15000)
                st, pub_json = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/public-summary")
                assert st == 200 and pub_json["requests"] == 1 and len(pub_json["warnings"]) == 1, pub_json
                warning = pub_json["warnings"][0]
                assert warning["latitude"] == round(haz_lat, 3) and warning["longitude"] == round(haz_lon, 3), warning
                pub_text = pub_page.locator("body").inner_text()
                pub_raw = json.dumps(pub_json)
                for forbidden in (
                    resident_email,
                    resident_name,
                    "GPS-AP01",
                    "/api/v1/media/",
                    hazard_sub["mediaIds"][0],
                    f"{sos_lat:.5f}",
                    f"{sos_lon:.5f}",
                ):
                    assert forbidden not in pub_text, f"PII/secret leaked in Public UI: {forbidden}"
                    assert forbidden not in pub_raw, f"PII/secret leaked in public-summary JSON: {forbidden}"
                print("[4/7] Public Alerts verified: rounded hazard coords, SOS count=1, ZERO PII/SOS coords/media URLs")

                # 5. Coordinator views verified photo via signed URL & reviews submission (`checked`), publishes GIS atomically.
                coord_page.bring_to_front()
                coord_page.get_by_role("button", name="Incoming reports").click()
                expect(coord_page.locator(".report-inbox")).to_be_visible(timeout=15000)
                # Select the suspected-landslide report (with photo).
                coord_page.locator(".report-inbox nav button", has_text="Fresh mudslide").click()
                verified_img = coord_page.locator(f"img[data-verified-photo='{hazard_sub['mediaIds'][0]}']")
                expect(verified_img).to_be_visible(timeout=15000)
                img_src = verified_img.get_attribute("src") or ""
                assert "/api/v1/media/download/" in img_src, img_src
                nat_w = verified_img.evaluate("el => el.naturalWidth")
                assert nat_w > 0, f"Verified photo did not decode (naturalWidth={nat_w})"
                coord_page.get_by_label("Result").select_option("checked")
                coord_page.get_by_role("button", name="Save review").click()
                expect(coord_page.locator(".inbox-review [role='status']")).to_contain_text("saved", timeout=10000)
                st, reviewed = _http_json(f"{base_url}/api/v1/submissions/{hazard_sub['id']}", token=coord_token)
                assert st == 200 and reviewed["reviewStatus"] == "checked", reviewed
                coord_page.get_by_role("button", name="Close inbox").click()

                # Atomic GIS publication check using coordinator session (verify server persistence).
                gis_layer_id = "gis-e2e-stage1"
                st, pub_res = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/gis-publications",
                    method="POST",
                    payload={
                        "datasetVersion": seed_summary["datasetVersion"],
                        "layers": [
                            {
                                "id": gis_layer_id,
                                "layerKind": "geojson",
                                "name": "E2E Safe Staging Corridor",
                                "visible": True,
                                "geom": {
                                    "type": "LineString",
                                    "coordinates": [[104.032, 21.724], [104.034, 21.725]],
                                },
                                "properties": {"source": "e2e"},
                            }
                        ],
                        "savedRoutes": [],
                        "scenarioEdits": [],
                    },
                    token=coord_token,
                )
                assert st == 201, (st, pub_res)
                st, layers_res = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/gis-layers",
                    token=coord_token,
                )
                assert st == 200 and any(item["id"] == gis_layer_id for item in layers_res["items"]), layers_res
                print("[5/7] Coordinator viewed signed photo, reviewed submission (checked), and published GIS layer")

                # 6. Rescue Team logs in via UI, receives order via SSE, accepts -> en_route -> suspended -> resumed -> completed.
                _sign_in_ui(team_page, base_url, "team@dear.local", SEED_PASSWORD)
                _select_incident_if_prompted(team_page)
                expect(team_page.locator(".drill-team")).to_contain_text("Live dispatch · Connected", timeout=25000)

                primary_road, alt_road, revision_id = _find_two_open_roads(base_url, coord_token)
                st, issued = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders",
                    method="POST",
                    payload=_dispatch_payload_for_roads(
                        idempotency_key="e2e-dispatch-1",
                        hazard_revision=1,
                        revision_id=revision_id,
                        base_id=primary_road["baseId"],
                        target_ref=primary_road["targetRef"],
                        coords=primary_road["coords"],
                        legs=primary_road["legs"],
                    ),
                    token=coord_token,
                )
                assert st == 201 and issued["status"] == "active" and issued["phase"] == "pending", (st, issued)
                order_id = issued["id"]

                # Team receives order via live SSE (no reload).
                expect(team_page.locator(".drill-team")).to_contain_text("Awaiting team confirmation", timeout=15000)
                team_page.get_by_role("button", name="Accept mission", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("Team accepted", timeout=10000)
                team_page.get_by_role("button", name="Depart (en route)", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("En route to target", timeout=10000)

                # Coordinator confirms a road blockage on primary_road -> bumps hazard_revision & suspends order via SSE.
                st, blocked_res = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/road-assessments",
                    method="POST",
                    payload={
                        "roadId": primary_road["blockRoadId"],
                        "status": "blocked",
                        "vehiclePassable": "none",
                        "sourceKind": "field-assessment",
                        "note": "E2E confirmed blockage",
                    },
                    token=coord_token,
                )
                assert st == 201 and blocked_res["hazardRevision"] >= 2, (st, blocked_res)
                new_hr = blocked_res["hazardRevision"]

                # Team receives dispatch.suspended via SSE -> mutation buttons disabled!
                expect(team_page.locator(".drill-team")).to_contain_text("Suspended due to hazard update", timeout=15000)
                expect(team_page.get_by_role("button", name="Confirm contact", exact=True)).to_be_disabled()

                # Coordinator resumes order on safe alternate road at the bumped hazardRevision.
                st, orders_now = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders", token=coord_token)
                cur_order = next(o for o in orders_now["items"] if o["id"] == order_id)
                st, resumed = _http_json(
                    f"{base_url}/api/v1/dispatch-orders/{order_id}/resume",
                    method="POST",
                    payload={
                        "ifVersion": cur_order["version"],
                        "expectedHazardRevision": new_hr,
                        "options": [
                            {
                                "baseId": alt_road["baseId"],
                                "mode": "foot",
                                "isPrimary": True,
                                "direction": "outbound",
                                "routeGeom": {"type": "LineString", "coordinates": alt_road["coords"]},
                                "legs": alt_road["legs"],
                            }
                        ],
                        "reason": "Safe alternate road verified",
                    },
                    token=coord_token,
                )
                assert st == 200 and resumed["status"] == "active", (st, resumed)

                # Team receives active order via SSE, hits Confirm contact -> backend requires explicit resumed confirmation.
                expect(team_page.locator(".drill-team")).to_contain_text("En route to target", timeout=15000)
                team_page.get_by_role("button", name="Confirm contact", exact=True).click()
                expect(team_page.get_by_role("button", name="Confirm resumed route", exact=True)).to_be_visible(timeout=10000)
                team_page.get_by_role("button", name="Confirm resumed route", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("Contact confirmed", timeout=10000)
                team_page.get_by_role("button", name="Confirm handover", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("Handover confirmed", timeout=10000)
                team_page.get_by_role("button", name="Start return", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("Returning to base", timeout=10000)
                team_page.get_by_role("button", name="Mark arrived", exact=True).click()
                expect(team_page.locator(".drill-team")).to_contain_text("Arrived at base", timeout=10000)

                # Verify team is STILL occupied while arrived (before Confirm ready).
                st, busy_check = _http_json(
                    f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders",
                    method="POST",
                    payload=_dispatch_payload_for_roads(
                        idempotency_key="e2e-dispatch-while-arrived",
                        hazard_revision=new_hr,
                        revision_id=revision_id,
                        base_id=alt_road["baseId"],
                        target_ref=alt_road["targetRef"],
                        coords=alt_road["coords"],
                        legs=alt_road["legs"],
                    ),
                    token=coord_token,
                )
                assert st == 409 and busy_check.get("code") == "team_busy", (st, busy_check)

                # Team clicks Confirm ready -> completed & released!
                team_page.get_by_role("button", name="Confirm ready", exact=True).click()
                deadline = time.monotonic() + 10.0
                done_order: dict[str, Any] = {}
                while time.monotonic() < deadline:
                    st, done_orders = _http_json(
                        f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders", token=coord_token
                    )
                    assert st == 200
                    done_order = next(o for o in done_orders["items"] if o["id"] == order_id)
                    if done_order["status"] == "completed":
                        break
                    team_page.wait_for_timeout(150)
                assert done_order.get("status") == "completed", done_order
                print("[6/7] Live SSE dispatch lifecycle verified: pending -> accepted -> en_route -> suspended -> resumed -> returning -> arrived (busy) -> completed")

                # 7. Two simultaneous coordinator contexts racing to dispatch CH-05 -> 1x 201, 1x 409, zero localStorage fallback.
                coord2_ctx, coord2_page = _make_context(browser, base_url, errors, "coordinator-2")
                _sign_in_ui(coord2_page, base_url, "coord@dear.local", SEED_PASSWORD)
                _select_incident_if_prompted(coord2_page)
                expect(coord2_page.locator(".drill-status")).to_contain_text("Live dispatch", timeout=20000)
                coord2_token = _get_session_token(coord2_page)

                barrier = threading.Barrier(2)

                def _race_dispatch(tag: str, tok: str) -> tuple[int, Any]:
                    barrier.wait(timeout=10)
                    return _http_json(
                        f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders",
                        method="POST",
                        payload=_dispatch_payload_for_roads(
                            idempotency_key=f"e2e-race-{tag}",
                            hazard_revision=new_hr,
                            revision_id=revision_id,
                            base_id=alt_road["baseId"],
                            target_ref=alt_road["targetRef"],
                            coords=alt_road["coords"],
                            legs=alt_road["legs"],
                        ),
                        token=tok,
                    )

                with ThreadPoolExecutor(max_workers=2) as pool:
                    f1 = pool.submit(_race_dispatch, "coord1", coord_token)
                    f2 = pool.submit(_race_dispatch, "coord2", coord2_token)
                    results = [f1.result(), f2.result()]

                statuses = sorted(r[0] for r in results)
                assert statuses == [201, 409], f"Expected exactly [201, 409] on CH-05 race, got {results}"
                conflict_body = next(r[1] for r in results if r[0] == 409)
                assert conflict_body.get("code") == "team_busy", conflict_body

                # Reload both coordinator pages and confirm zero localStorage dispatch keys!
                coord_msgs: list[str] = []
                coord_page.on("response", lambda r: coord_msgs.append(f"{r.status} {r.url}") if r.status >= 400 or "dispatch-orders" in r.url or "local-network" in r.url else None)
                coord_page.reload()
                coord2_page.reload()
                try:
                    expect(coord_page.locator(".drill-status")).to_contain_text("Awaiting team confirmation", timeout=20000)
                    expect(coord2_page.locator(".drill-status")).to_contain_text("Awaiting team confirmation", timeout=20000)
                except AssertionError:
                    print("[diag] coord_msgs:", coord_msgs)
                    st, cur_orders = _http_json(f"{base_url}/api/v1/incidents/{INCIDENT_ID}/dispatch-orders", token=coord_token)
                    print("[diag] active orders summary:", [(o["id"], o["status"], o["phase"], o["baseId"], [op["legs"][0]["roadId"] for op in o["options"]]) for o in cur_orders.get("items", [])])
                    print("[diag] coord2 text:", coord2_page.locator(".drill-status").inner_text())
                    raise
                assert not _dispatch_storage_keys(coord_page), _dispatch_storage_keys(coord_page)
                assert not _dispatch_storage_keys(coord2_page), _dispatch_storage_keys(coord2_page)
                assert not _dispatch_storage_keys(team_page), _dispatch_storage_keys(team_page)
                assert not _dispatch_storage_keys(res_page), _dispatch_storage_keys(res_page)
                coord2_ctx.close()
                print("[7/7] Simultaneous dual-coordinator race -> [201, 409 team_busy], reloaded cleanly, zero localStorage fallback")

                assert not errors, f"Uncaught pageerror exceptions: {errors}"
                print("Stage 1 API integration E2E passed with ZERO pageerror exceptions.")

                for ctx in (coord_ctx, team_ctx, res_ctx, pub_ctx):
                    ctx.close()
            finally:
                browser.close()
    finally:
        if server_proc is not None:
            server_proc.terminate()
            try:
                server_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server_proc.kill()
                server_proc.wait(timeout=5)
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", default=None)
    run(parser.parse_args().chrome)
