from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from services.api.auth.tokens import create_access_token
from services.api.storage.media_local import LocalDiskMediaStorage
from services.api.storage.sqlite.store import SqliteStorageBackend


def _register_second_resident(
    api_client: TestClient,
    storage: SqliteStorageBackend,
    incident_id: str,
    email: str = "resident2@dear.local",
) -> dict[str, object]:
    reg = api_client.post(
        "/api/v1/auth/register",
        json={
            "email": email,
            "password": "Resident2Password!1",
            "fullName": "Second Resident",
        },
    )
    assert reg.status_code == 201
    data = reg.json()
    user_id = data["user"]["id"]
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'resident')",
            (incident_id, user_id),
        )
    return {
        "id": user_id,
        "headers": {"Authorization": f"Bearer {data['accessToken']}"},
    }


def test_media_presign_upload_complete_submission_and_review(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    img = b"\x89PNG\r\n\x1a\n" + b"field-photo-1"
    sha = hashlib.sha256(img).hexdigest()

    # 1. Presign -> PUT -> Complete -> Get signed URL
    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img),
            "sha256": sha,
        },
    )
    assert pre.status_code == 201
    mid, up_url = pre.json()["mediaId"], pre.json()["uploadUrl"]

    # Unverified media cannot be attached or downloaded
    bad_attach = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={
            "idempotencyKey": "sub-unv",
            "deviceId": "d1",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:00:00Z",
            "note": "SOS",
            "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
            "mediaIds": [mid],
        },
    )
    assert bad_attach.status_code == 409
    assert api_client.get(f"/api/v1/media/{mid}/url", headers=res_h).status_code == 409

    assert api_client.put(up_url, content=img, headers={"Content-Type": "image/png"}).status_code == 200
    comp = api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h)
    assert comp.status_code == 200 and comp.json()["verificationStatus"] == "verified"

    # Owner and coordinator can obtain signed download URL and stream bytes
    url_res = api_client.get(f"/api/v1/media/{mid}/url", headers=res_h)
    assert url_res.status_code == 200
    dl_url = url_res.json()["url"]
    dl_resp = api_client.get(dl_url)
    assert dl_resp.status_code == 200
    assert dl_resp.content == img
    assert dl_resp.headers["content-type"].startswith("image/png")
    assert dl_resp.headers["cache-control"] == "private, no-store"

    # Other incident user cannot get download URL
    other_h = seeded_accounts["other_incident_user"]["headers"]
    assert api_client.get(f"/api/v1/media/{mid}/url", headers=other_h).status_code == 403

    # Foreign user cannot attach resident's media
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=coord_h,
            json={
                "idempotencyKey": "sub-steal",
                "deviceId": "d2",
                "kind": "survey",
                "locationSource": "map",
                "observedAt": "2026-09-12T10:00:00Z",
                "note": "x",
                "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
                "mediaIds": [mid],
            },
        ).status_code
        == 403
    )

    # 2. Submit with idempotency (replay returns same ID; mutated payload returns 409)
    body = {
        "idempotencyKey": "sub-1",
        "deviceId": "d1",
        "kind": "suspected-landslide",
        "locationSource": "device",
        "observedAt": "2026-09-12T10:00:00Z",
        "note": "Crack",
        "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
        "mediaIds": [mid],
    }
    s1 = api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json=body)
    s2 = api_client.post(f"/api/v1/incidents/{inc_id}/submissions", headers=res_h, json=body)
    assert s1.status_code == 201 and s2.json()["id"] == s1.json()["id"]
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={**body, "note": "Mutated"},
        ).status_code
        == 409
    )

    # Verify outbox event has routeImpactAlert=True and hazard_revision stayed 1
    with storage.read() as tx:
        inc_row = tx.fetchone("SELECT hazard_revision FROM incidents WHERE id = ?", (inc_id,))
        assert int(inc_row["hazard_revision"]) == 1
        evt = tx.fetchone(
            "SELECT event_type, payload, cursor FROM outbox_events WHERE incident_id = ? AND event_type = 'submission.created'",
            (inc_id,),
        )
        assert evt is not None and evt["cursor"] == 1
        assert '"routeImpactAlert":true' in evt["payload"]

    # Detail endpoint includes signed download URLs for attached verified media
    sid = s1.json()["id"]
    detail = api_client.get(f"/api/v1/submissions/{sid}", headers=coord_h)
    assert detail.status_code == 200
    assert len(detail.json()["media"]) == 1
    assert detail.json()["media"][0]["mediaId"] == mid
    assert detail.json()["media"][0]["url"].startswith("/api/v1/media/download/")

    # 3. Coordinator reviews with optimistic lock; unreviewed submission did NOT bump hazard_revision
    assert (
        api_client.patch(
            f"/api/v1/submissions/{sid}/review",
            headers=coord_h,
            json={"status": "checked", "note": "Confirmed photo", "ifVersion": 99},
        ).status_code
        == 409
    )
    rev = api_client.patch(
        f"/api/v1/submissions/{sid}/review",
        headers=coord_h,
        json={"status": "checked", "note": "Confirmed photo", "ifVersion": 1},
    )
    assert rev.status_code == 200 and rev.json()["version"] == 2
    assert rev.json()["reviewStatus"] == "checked"

    with storage.read() as tx:
        inc_row = tx.fetchone("SELECT hazard_revision FROM incidents WHERE id = ?", (inc_id,))
        assert int(inc_row["hazard_revision"]) == 1
        rev_evt = tx.fetchone(
            "SELECT event_type, cursor FROM outbox_events WHERE incident_id = ? AND event_type = 'submission.reviewed'",
            (inc_id,),
        )
        assert rev_evt is not None and rev_evt["cursor"] == 2
        audit = tx.fetchone(
            "SELECT action FROM audit_logs WHERE incident_id = ? AND action = 'submission.reviewed'",
            (inc_id,),
        )
        assert audit is not None


def test_wrong_checksum_on_complete_rejects_with_422(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    img = b"\x89PNG\r\n\x1a\n" + b"real-bytes"
    wrong_sha = "a" * 64

    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img),
            "sha256": wrong_sha,
        },
    )
    assert pre.status_code == 201
    mid, up_url = pre.json()["mediaId"], pre.json()["uploadUrl"]

    assert api_client.put(up_url, content=img, headers={"Content-Type": "image/png"}).status_code == 200
    comp = api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h)
    assert comp.status_code == 422

    with storage.read() as tx:
        row = tx.fetchone("SELECT verification_status FROM media_objects WHERE id = ?", (mid,))
        assert row["verification_status"] == "rejected"

    assert api_client.get(f"/api/v1/media/{mid}/url", headers=res_h).status_code == 409


def test_expired_upload_and_download_tokens_are_rejected(
    api_client: TestClient,
    seeded_accounts,
    media: LocalDiskMediaStorage,
    monkeypatch,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    voice = b"OggS" + b"\x00" * 32
    sha = hashlib.sha256(voice).hexdigest()

    # Upload token created with expired timestamp
    base_time = 1_700_000_000.0
    monkeypatch.setattr("services.api.storage.media_local.time.time", lambda: base_time)

    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "voice",
            "mime": "audio/ogg",
            "byteLength": len(voice),
            "sha256": sha,
        },
    )
    assert pre.status_code == 201
    mid, up_url = pre.json()["mediaId"], pre.json()["uploadUrl"]

    # Advance clock past TTL (default 600s) -> PUT rejected with 403
    monkeypatch.setattr("services.api.storage.media_local.time.time", lambda: base_time + 700.0)
    assert api_client.put(up_url, content=voice).status_code == 403

    # Upload with fresh token within TTL, then expire download token
    pre2 = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "voice",
            "mime": "audio/ogg",
            "byteLength": len(voice),
            "sha256": sha,
        },
    )
    assert pre2.status_code == 201
    mid2, up_url2 = pre2.json()["mediaId"], pre2.json()["uploadUrl"]
    assert api_client.put(up_url2, content=voice).status_code == 200
    assert api_client.post(f"/api/v1/media/{mid2}/complete", headers=res_h).status_code == 200

    dl_info = api_client.get(f"/api/v1/media/{mid2}/url", headers=res_h)
    assert dl_info.status_code == 200
    dl_url = dl_info.json()["url"]

    monkeypatch.setattr("services.api.storage.media_local.time.time", lambda: base_time + 2_000.0)
    assert api_client.get(dl_url).status_code == 403
    assert mid != mid2


def test_cross_incident_media_attach_returns_403_and_late_attachment_is_idempotent(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    other_inc_id = seeded_accounts["other_incident_id"]
    res_id = seeded_accounts["resident"]["id"]
    res_h = seeded_accounts["resident"]["headers"]

    # Grant the same resident user membership in other_inc_id as well
    with storage.write() as tx:
        tx.execute(
            "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, 'resident')",
            (other_inc_id, res_id),
        )

    img_other = b"\x89PNG\r\n\x1a\n" + b"other-incident-photo"
    pre_other = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": other_inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img_other),
            "sha256": hashlib.sha256(img_other).hexdigest(),
        },
    )
    assert pre_other.status_code == 201
    mid_other = pre_other.json()["mediaId"]
    assert api_client.put(pre_other.json()["uploadUrl"], content=img_other).status_code == 200
    assert api_client.post(f"/api/v1/media/{mid_other}/complete", headers=res_h).status_code == 200

    # Attaching own verified media from another incident is forbidden (403)
    cross = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={
            "idempotencyKey": "sub-cross",
            "deviceId": "d1",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:00:00Z",
            "note": "SOS",
            "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
            "mediaIds": [mid_other],
        },
    )
    assert cross.status_code == 403

    # Create SOS without media first, then late-attach verified media idempotently
    sos = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={
            "idempotencyKey": "sub-sos-no-media",
            "deviceId": "d1",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:01:00Z",
            "note": "Need rescue",
            "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
        },
    )
    assert sos.status_code == 201
    sid = sos.json()["id"]

    # Cross-incident media on late attach also returns 403
    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=res_h,
            json={"idempotencyKey": "late-cross", "mediaId": mid_other},
        ).status_code
        == 403
    )

    # Upload verified media in the target incident
    img_same = b"\x89PNG\r\n\x1a\n" + b"same-incident-photo"
    pre_same = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img_same),
            "sha256": hashlib.sha256(img_same).hexdigest(),
        },
    )
    mid_same = pre_same.json()["mediaId"]
    # Unverified late attach -> 409
    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=res_h,
            json={"idempotencyKey": "late-unv", "mediaId": mid_same},
        ).status_code
        == 409
    )

    assert api_client.put(pre_same.json()["uploadUrl"], content=img_same).status_code == 200
    assert api_client.post(f"/api/v1/media/{mid_same}/complete", headers=res_h).status_code == 200

    # Foreign user cannot late-attach to resident's submission
    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=seeded_accounts["coordinator"]["headers"],
            json={"idempotencyKey": "late-coord", "mediaId": mid_same},
        ).status_code
        == 403
    )

    late_payload = {
        "idempotencyKey": "late-1",
        "mediaId": mid_same,
        "exif": {"make": "TestCam"},
        "appCapture": {"source": "camera"},
    }
    a1 = api_client.post(f"/api/v1/submissions/{sid}/media", headers=res_h, json=late_payload)
    a2 = api_client.post(f"/api/v1/submissions/{sid}/media", headers=res_h, json=late_payload)
    assert a1.status_code in (200, 201)
    assert a2.status_code == 200
    assert a2.json() == a1.json()
    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=res_h,
            json={"idempotencyKey": "late-1", "mediaId": mid_other},
        ).status_code
        == 409
    )

    detail = api_client.get(f"/api/v1/submissions/{sid}", headers=res_h)
    assert detail.status_code == 200
    assert len(detail.json()["media"]) == 1
    assert detail.json()["media"][0]["mediaId"] == mid_same
    assert detail.json()["media"][0]["exif"] == {"make": "TestCam"}


def test_resident_list_redacts_peer_pii_and_hides_peer_sos(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    inc_id = seeded_accounts["incident_id"]
    res1_id = seeded_accounts["resident"]["id"]
    res1_h = seeded_accounts["resident"]["headers"]
    coord_h = seeded_accounts["coordinator"]["headers"]
    res2 = _register_second_resident(api_client, storage, inc_id)
    res2_h = res2["headers"]

    # Resident 1 creates a help SOS and a suspected-landslide hazard report
    sos = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res1_h,
        json={
            "idempotencyKey": "r1-sos",
            "deviceId": "dev-r1-secret",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:00:00Z",
            "note": "Trapped",
            "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
        },
    )
    assert sos.status_code == 201
    sos_id = sos.json()["id"]

    # Upload verified media for Resident 1's hazard report
    haz_img = b"\x89PNG\r\n\x1a\n" + b"peer-secret-photo"
    pre_haz = api_client.post(
        "/api/v1/media/presign",
        headers=res1_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(haz_img),
            "sha256": hashlib.sha256(haz_img).hexdigest(),
        },
    )
    assert pre_haz.status_code == 201
    haz_mid = pre_haz.json()["mediaId"]
    assert api_client.put(pre_haz.json()["uploadUrl"], content=haz_img).status_code == 200
    assert api_client.post(f"/api/v1/media/{haz_mid}/complete", headers=res1_h).status_code == 200

    haz = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res1_h,
        json={
            "idempotencyKey": "r1-haz",
            "deviceId": "dev-r1-secret",
            "kind": "suspected-landslide",
            "locationSource": "map",
            "observedAt": "2026-09-12T10:01:00Z",
            "note": "Road crack",
            "geom": {"type": "Point", "coordinates": [104.05, 21.75]},
            "mediaIds": [haz_mid],
            "extra": {"reporterPhone": "0912345678"},
        },
    )
    assert haz.status_code == 201
    haz_id = haz.json()["id"]

    # Rejected hazard report from Resident 1
    rej_sub = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res1_h,
        json={
            "idempotencyKey": "r1-rej",
            "deviceId": "dev-r1-secret",
            "kind": "road-damage",
            "locationSource": "map",
            "observedAt": "2026-09-12T10:02:00Z",
            "note": "Duplicate",
            "geom": {"type": "Point", "coordinates": [104.05, 21.75]},
        },
    )
    assert rej_sub.status_code == 201
    rej_id = rej_sub.json()["id"]
    assert (
        api_client.patch(
            f"/api/v1/submissions/{rej_id}/review",
            headers=coord_h,
            json={"status": "rejected", "note": "Not valid", "ifVersion": 1},
        ).status_code
        == 200
    )

    # Resident 2 creates own SOS
    r2_sos = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res2_h,
        json={
            "idempotencyKey": "r2-sos",
            "deviceId": "dev-r2",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:03:00Z",
            "note": "Need water",
            "geom": {"type": "Point", "coordinates": [104.06, 21.76]},
        },
    )
    assert r2_sos.status_code == 201
    r2_sos_id = r2_sos.json()["id"]

    # Resident 2 lists incident submissions: sees own SOS + Resident 1's non-rejected hazard (redacted)
    r2_list = api_client.get(f"/api/v1/incidents/{inc_id}/submissions", headers=res2_h)
    assert r2_list.status_code == 200
    items = {item["id"]: item for item in r2_list.json()}
    assert set(items.keys()) == {r2_sos_id, haz_id}
    assert sos_id not in items and rej_id not in items

    # Own item keeps authorId/deviceId
    assert items[r2_sos_id]["authorId"] == res2["id"]
    assert items[r2_sos_id]["deviceId"] == "dev-r2"

    # Peer hazard item has authorId, deviceId, extra, and mediaIds stripped/redacted
    peer_haz = items[haz_id]
    assert "authorId" not in peer_haz and peer_haz.get("authorId") is None
    assert "deviceId" not in peer_haz and peer_haz.get("deviceId") is None
    assert "extra" not in peer_haz and peer_haz.get("extra") is None
    assert peer_haz["mediaIds"] == []
    assert res1_id not in str(peer_haz)
    assert "dev-r1-secret" not in str(peer_haz)
    assert "0912345678" not in str(peer_haz)
    assert haz_mid not in str(peer_haz)

    # Resident 2 cannot fetch Resident 1's submission detail directly
    assert api_client.get(f"/api/v1/submissions/{sos_id}", headers=res2_h).status_code == 403

    # Coordinator sees all 4 submissions with unredacted authorId/deviceId/extra/mediaIds
    coord_list = api_client.get(f"/api/v1/incidents/{inc_id}/submissions", headers=coord_h)
    assert coord_list.status_code == 200
    coord_items = {item["id"]: item for item in coord_list.json()}
    assert set(coord_items.keys()) == {sos_id, haz_id, rej_id, r2_sos_id}
    assert coord_items[haz_id]["authorId"] == res1_id
    assert coord_items[haz_id]["deviceId"] == "dev-r1-secret"
    assert coord_items[haz_id]["extra"] == {"reporterPhone": "0912345678"}
    assert coord_items[haz_id]["mediaIds"] == [haz_mid]

    # Non-coordinator resident cannot review submissions
    assert (
        api_client.patch(
            f"/api/v1/submissions/{haz_id}/review",
            headers=res1_h,
            json={"status": "checked", "note": "Self approve", "ifVersion": 1},
        ).status_code
        == 403
    )
    # Non-member cannot list submissions
    assert (
        api_client.get(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=seeded_accounts["other_incident_user"]["headers"],
        ).status_code
        == 403
    )


def test_media_and_submission_input_validation(api_client: TestClient, seeded_accounts):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]

    # Oversized media presign (> 8 MiB) and invalid MIME / mediaType mismatch
    assert (
        api_client.post(
            "/api/v1/media/presign",
            headers=res_h,
            json={
                "incidentId": inc_id,
                "mediaType": "photo",
                "mime": "image/png",
                "byteLength": 8_388_609,
                "sha256": "0" * 64,
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            "/api/v1/media/presign",
            headers=res_h,
            json={
                "incidentId": inc_id,
                "mediaType": "photo",
                "mime": "audio/ogg",
                "byteLength": 100,
                "sha256": "0" * 64,
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            "/api/v1/media/presign",
            headers=res_h,
            json={
                "incidentId": inc_id,
                "mediaType": "photo",
                "mime": "image/png",
                "byteLength": 100,
                "sha256": "not-a-sha",
            },
        ).status_code
        == 422
    )

    # PUT with mismatched byte length returns 422
    payload = b"hello"
    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
        },
    )
    assert pre.status_code == 201
    assert api_client.put(pre.json()["uploadUrl"], content=b"wrong-len").status_code == 422

    # Invalid WGS84 coordinates rejected with 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={
                "idempotencyKey": "bad-geom",
                "deviceId": "d1",
                "kind": "help",
                "locationSource": "device",
                "observedAt": "2026-09-12T10:00:00Z",
                "note": "Bad coords",
                "geom": {"type": "Point", "coordinates": [200.0, 21.74]},
            },
        ).status_code
        == 422
    )


def test_replay_put_after_complete_returns_409_and_preserves_verified_bytes(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
    media: LocalDiskMediaStorage,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    img = b"\x89PNG\r\n\x1a\n" + b"verified-bytes"
    sha = hashlib.sha256(img).hexdigest()

    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img),
            "sha256": sha,
        },
    )
    assert pre.status_code == 201
    mid, up_url = pre.json()["mediaId"], pre.json()["uploadUrl"]
    assert api_client.put(up_url, content=img).status_code == 200
    assert api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h).status_code == 200

    # Replay PUT with corrupted bytes of the exact same length must fail 409 and preserve disk file
    bad_img = b"X" * len(img)
    assert len(bad_img) == len(img)
    replay = api_client.put(up_url, content=bad_img)
    assert replay.status_code == 409

    with storage.read() as tx:
        row = tx.fetchone("SELECT object_key, verification_status FROM media_objects WHERE id = ?", (mid,))
        assert row["verification_status"] == "verified"
        disk_bytes = media.read_path("private", row["object_key"]).read_bytes()
        assert disk_bytes == img
        assert hashlib.sha256(disk_bytes).hexdigest() == sha


def test_upload_rejects_invalid_token_before_streaming_and_caps_oversized_stream(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]

    # Invalid token rejects with 403 before reading body stream
    stream_consumed = False

    def invalid_token_stream():
        nonlocal stream_consumed
        stream_consumed = True
        yield b"should-not-be-read"

    bad_tok = api_client.put("/api/v1/media/upload/not-a-valid-token", content=invalid_token_stream())
    assert bad_tok.status_code == 403
    assert stream_consumed is False

    # Oversized chunked stream (no Content-Length) aborts at limit with 422
    expected = b"12345"
    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(expected),
            "sha256": hashlib.sha256(expected).hexdigest(),
        },
    )
    assert pre.status_code == 201
    up_url = pre.json()["uploadUrl"]

    def oversized_stream():
        yield b"123"
        yield b"456789"
        yield b"extra"

    over = api_client.put(up_url, content=oversized_stream())
    assert over.status_code == 422

    # Direct ASGI stream check: verify upload handler aborts stream iteration at max_allowed
    from starlette.requests import Request as StarletteRequest
    from services.api.routers.media import upload_media_by_token
    from services.api.storage.base import ValidationError

    token = up_url.rsplit("/", 1)[-1]
    messages_pulled = 0

    async def fake_receive():
        nonlocal messages_pulled
        messages_pulled += 1
        if messages_pulled == 1:
            return {"type": "http.request", "body": b"123", "more_body": True}
        if messages_pulled == 2:
            return {"type": "http.request", "body": b"456789", "more_body": True}
        return {"type": "http.request", "body": b"never-pulled", "more_body": False}

    fake_req = StarletteRequest(
        {
            "type": "http",
            "method": "PUT",
            "path": f"/api/v1/media/upload/{token}",
            "headers": [],
            "app": api_client.app,
        },
        receive=fake_receive,
    )
    with pytest.raises(ValidationError):
        asyncio.run(
            upload_media_by_token(
                token=token,
                request=fake_req,
                settings=api_client.app.state.settings,
                storage=api_client.app.state.storage,
                media=api_client.app.state.media,
            )
        )
    assert messages_pulled == 2


def test_submission_rejects_base64_blobs_and_oversized_text_json_fields(
    api_client: TestClient,
    seeded_accounts,
):
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]

    base_sub = {
        "idempotencyKey": "guard-note-b64",
        "deviceId": "d1",
        "kind": "help",
        "locationSource": "device",
        "observedAt": "2026-09-12T10:00:00Z",
        "note": "Help",
        "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
    }

    # Base64 data URI in note -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={**base_sub, "note": "See data:image/png;base64,iVBORw0KGgo="},
        ).status_code
        == 422
    )

    # Base64 data URI nested in extra -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={
                **base_sub,
                "idempotencyKey": "guard-extra-b64",
                "extra": {"nested": ["ok", "DATA:audio/ogg;base64,T2dnUw=="]},
            },
        ).status_code
        == 422
    )

    # Oversized note (> 4000 chars) -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={**base_sub, "idempotencyKey": "guard-note-len", "note": "a" * 4001},
        ).status_code
        == 422
    )

    # Oversized extra (> 32_768 bytes) -> 422
    assert (
        api_client.post(
            f"/api/v1/incidents/{inc_id}/submissions",
            headers=res_h,
            json={
                **base_sub,
                "idempotencyKey": "guard-extra-len",
                "extra": {"blob": "x" * 33_000},
            },
        ).status_code
        == 422
    )

    # Create valid submission and verified media, then reject base64 in exif/appCapture on late attach
    img = b"\x89PNG\r\n\x1a\n" + b"attach-guard"
    pre = api_client.post(
        "/api/v1/media/presign",
        headers=res_h,
        json={
            "incidentId": inc_id,
            "mediaType": "photo",
            "mime": "image/png",
            "byteLength": len(img),
            "sha256": hashlib.sha256(img).hexdigest(),
        },
    )
    mid = pre.json()["mediaId"]
    assert api_client.put(pre.json()["uploadUrl"], content=img).status_code == 200
    assert api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h).status_code == 200

    sub = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={**base_sub, "idempotencyKey": "guard-valid-sub"},
    )
    assert sub.status_code == 201
    sid = sub.json()["id"]

    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=res_h,
            json={
                "idempotencyKey": "guard-exif-b64",
                "mediaId": mid,
                "exif": {"thumbnail": "data:image/jpeg;base64,/9j/4AAQ"},
            },
        ).status_code
        == 422
    )
    assert (
        api_client.post(
            f"/api/v1/submissions/{sid}/media",
            headers=res_h,
            json={
                "idempotencyKey": "guard-appcap-b64",
                "mediaId": mid,
                "appCapture": {"preview": "data:image/webp;base64,UklGRg=="},
            },
        ).status_code
        == 422
    )


def test_be_04_01_attach_media_bumps_version_emits_sse_and_blocks_stale_review(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-04-01: attaching new media bumps submission version, emits submission.updated SSE, and blocks stale review."""
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    coord_h = seeded_accounts["coordinator"]["headers"]

    def _upload_png(tag: bytes) -> str:
        raw = b"\x89PNG\r\n\x1a\n" + tag
        pre = api_client.post(
            "/api/v1/media/presign",
            headers=res_h,
            json={
                "incidentId": inc_id,
                "mediaType": "photo",
                "mime": "image/png",
                "byteLength": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            },
        )
        assert pre.status_code == 201
        mid = pre.json()["mediaId"]
        assert api_client.put(pre.json()["uploadUrl"], content=raw).status_code == 200
        assert api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h).status_code == 200
        return mid

    mid1 = _upload_png(b"first-photo")
    mid2 = _upload_png(b"second-photo")

    sub = api_client.post(
        f"/api/v1/incidents/{inc_id}/submissions",
        headers=res_h,
        json={
            "idempotencyKey": "be-04-01-sub",
            "deviceId": "dev-1",
            "kind": "help",
            "locationSource": "device",
            "observedAt": "2026-09-12T10:00:00Z",
            "note": "Need rescue",
            "geom": {"type": "Point", "coordinates": [104.04, 21.74]},
            "mediaIds": [mid1],
        },
    )
    assert sub.status_code == 201 and sub.json()["version"] == 1
    sid = sub.json()["id"]

    sse_before = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=coord_h).text
    assert "event: submission.updated" not in sse_before

    # Attach second photo -> version bumps to 2 and emits submission.updated!
    att = api_client.post(
        f"/api/v1/submissions/{sid}/media",
        headers=res_h,
        json={"idempotencyKey": "be-04-01-att-2", "mediaId": mid2},
    )
    assert att.status_code == 201, att.text
    assert att.json().get("version") == 2

    # Idempotent retry with same idempotencyKey AND duplicate link with new key must NOT bump version again
    att_replay = api_client.post(
        f"/api/v1/submissions/{sid}/media",
        headers=res_h,
        json={"idempotencyKey": "be-04-01-att-2", "mediaId": mid2},
    )
    assert att_replay.status_code == 200 and att_replay.json().get("version") == 2
    att_dup = api_client.post(
        f"/api/v1/submissions/{sid}/media",
        headers=res_h,
        json={"idempotencyKey": "be-04-01-att-2-dup", "mediaId": mid2},
    )
    assert att_dup.status_code == 201 and att_dup.json().get("version") == 2

    sse_after = api_client.get(f"/api/v1/incidents/{inc_id}/events?afterCursor=0&once=1", headers=coord_h).text
    assert sse_after.count("event: submission.updated") == 1

    # Stale coordinator review with ifVersion=1 MUST fail 409; review with ifVersion=2 succeeds!
    stale_rev = api_client.patch(
        f"/api/v1/submissions/{sid}/review",
        headers=coord_h,
        json={"status": "checked", "note": "Reviewed v1", "ifVersion": 1},
    )
    assert stale_rev.status_code == 409, stale_rev.text

    fresh_rev = api_client.patch(
        f"/api/v1/submissions/{sid}/review",
        headers=coord_h,
        json={"status": "checked", "note": "Reviewed v2", "ifVersion": 2},
    )
    assert fresh_rev.status_code == 200 and fresh_rev.json()["version"] == 3


def test_be_04_03_accepts_wav_and_x_wav_voice_uploads(
    api_client: TestClient,
    seeded_accounts,
):
    """BE-04-03: backend voice MIME allowlist accepts audio/wav and audio/x-wav matching frontend voice.ts."""
    inc_id = seeded_accounts["incident_id"]
    res_h = seeded_accounts["resident"]["headers"]
    wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00" + (b"\x00" * 20)
    sha = hashlib.sha256(wav_bytes).hexdigest()

    for mime in ("audio/wav", "audio/x-wav"):
        pre = api_client.post(
            "/api/v1/media/presign",
            headers=res_h,
            json={
                "incidentId": inc_id,
                "mediaType": "voice",
                "mime": mime,
                "byteLength": len(wav_bytes),
                "sha256": sha,
            },
        )
        assert pre.status_code == 201, f"{mime}: {pre.text}"
        mid = pre.json()["mediaId"]
        assert api_client.put(pre.json()["uploadUrl"], content=wav_bytes).status_code == 200
        comp = api_client.post(f"/api/v1/media/{mid}/complete", headers=res_h)
        assert comp.status_code == 200 and comp.json()["verificationStatus"] == "verified"


def test_sse_outbox_drain_supports_batched_cursor_pagination(
    api_client: TestClient,
    seeded_accounts,
    storage: SqliteStorageBackend,
):
    """Section 06 follow-up: OutboxBroker.drain_after_cursor supports bounded batch_size without skipping events."""
    from services.api.auth.rbac import Actor
    from services.api.services.outbox import OutboxBroker, append_event

    inc_id = seeded_accounts["incident_id"]
    coord_user = Actor(
        user_id=seeded_accounts["coordinator"]["id"],
        email=seeded_accounts["coordinator"]["email"],
        full_name="Coordinator",
        is_admin=False,
    )
    with storage.write() as tx:
        for i in range(5):
            append_event(tx, inc_id, "work.created", {"seq": i})

    broker = OutboxBroker()
    b1, c1 = broker.drain_after_cursor(storage, inc_id, 0, coord_user, batch_size=2)
    b2, c2 = broker.drain_after_cursor(storage, inc_id, c1, coord_user, batch_size=2)
    b3, c3 = broker.drain_after_cursor(storage, inc_id, c2, coord_user, batch_size=2)
    assert [len(b1), len(b2), len(b3)] == [2, 2, 1]
    assert [e.payload["seq"] for e in (b1 + b2 + b3)] == [0, 1, 2, 3, 4]
    assert c3 > c2 > c1 > 0
