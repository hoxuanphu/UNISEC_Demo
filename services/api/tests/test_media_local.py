from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

from services.api.storage.base import (
    ForbiddenError,
    MediaStorage,
    NotFoundError,
    SignedUrl,
    ValidationError,
    VerifiedObject,
)
from services.api.storage.media_local import LocalDiskMediaStorage


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _sign_raw_payload(payload: object, secret: str) -> str:
    payload_b64 = _b64url(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    sig = hmac.new(secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256).digest()
    return f"{payload_b64}.{_b64url(sig)}"


def test_signed_upload_and_download_verify_sha256_and_expiry(tmp_path: Path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32, max_upload_bytes=8_388_608)
    payload = b"\x89PNG\r\n\x1a\n" + b"dear-photo-bytes"
    digest = hashlib.sha256(payload).hexdigest()

    up = media.create_upload_url(
        "private",
        "inc-1/m-1.png",
        media_id="m-1",
        incident_id="inc-1",
        owner_id="u-1",
        mime="image/png",
        expected_bytes=len(payload),
        ttl_s=60,
        base_url="https://dear.local/",
    )
    assert isinstance(up, SignedUrl)
    assert up.url == f"https://dear.local/api/v1/media/upload/{up.token}"
    assert up.expires_at.endswith("Z")
    expires_dt = datetime.fromisoformat(up.expires_at.replace("Z", "+00:00"))
    assert expires_dt > datetime.now(timezone.utc)

    claims = media.verify_token(up.token, "upload")
    assert claims["action"] == "upload"
    assert claims["bucket"] == "private"
    assert claims["object_key"] == "inc-1/m-1.png"
    assert claims["media_id"] == "m-1"
    assert claims["incident_id"] == "inc-1"
    assert claims["owner_id"] == "u-1"
    assert claims["mime"] == "image/png"
    assert claims["expected_bytes"] == len(payload)

    written = media.write_object("private", "inc-1/m-1.png", payload)
    assert isinstance(written, VerifiedObject)
    assert written.sha256 == digest and written.byte_length == len(payload)

    verified = media.verify_object("private", "inc-1/m-1.png", digest, len(payload))
    assert verified.sha256 == digest
    assert verified.byte_length == len(payload)

    # Case-insensitive normalized hex digest
    verified_upper = media.verify_object("private", "inc-1/m-1.png", digest.upper(), len(payload))
    assert verified_upper.sha256 == digest

    down = media.create_download_url(
        "private",
        "inc-1/m-1.png",
        media_id="m-1",
        incident_id="inc-1",
        ttl_s=60,
    )
    assert down.url == f"/api/v1/media/download/{down.token}"
    down_claims = media.verify_token(down.token, "download")
    assert down_claims["action"] == "download"
    assert down_claims["media_id"] == "m-1"
    assert down_claims["incident_id"] == "inc-1"
    assert "owner_id" not in down_claims

    with pytest.raises(ValidationError, match="checksum"):
        media.verify_object("private", "inc-1/m-1.png", "0" * 64, len(payload))

    # Action mismatch and expiration rejected
    with pytest.raises(ForbiddenError):
        media.verify_token(up.token, "download")
    with pytest.raises(ForbiddenError):
        media.verify_token(down.token, "upload")
    with pytest.raises(ForbiddenError, match="expired"):
        media.verify_token(up.token, "upload", now_s=time.time() + 120)


def test_rejects_oversize_and_path_traversal(tmp_path: Path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32, max_upload_bytes=1024)

    with pytest.raises(ValidationError, match="size"):
        media.write_object("private", "inc-1/big.bin", b"x" * 2048)

    for bad_size in (0, -1, 1025):
        with pytest.raises(ValidationError, match="size"):
            media.create_upload_url(
                "private",
                "inc-1/a.bin",
                media_id="m-1",
                incident_id="inc-1",
                owner_id="u-1",
                mime="application/octet-stream",
                expected_bytes=bad_size,
                ttl_s=60,
            )

    bad_keys = [
        "",
        ".",
        "..",
        "../escape.bin",
        "inc-1/../../escape.bin",
        "inc-1/./a.bin",
        "inc-1//a.bin",
        "inc-1/a.bin/",
        "/etc/passwd",
        "/inc-1/a.bin",
        "\\escape.bin",
        "..\\escape.bin",
        "inc-1\\..\\escape.bin",
        "inc-1\\nested.bin",
        "C:/escape.bin",
        "C:\\escape.bin",
        "C:escape.bin",
        "inc-1/bad\x00.png",
    ]
    for bad_key in bad_keys:
        with pytest.raises(ValidationError, match="path"):
            media.write_object("private", bad_key, b"abc")
        with pytest.raises(ValidationError, match="path"):
            media.create_download_url(
                "private",
                bad_key,
                media_id="m-1",
                incident_id="inc-1",
                ttl_s=60,
            )
        with pytest.raises(ValidationError, match="path"):
            media.read_path("private", bad_key)
        with pytest.raises(ValidationError, match="path"):
            media.delete_object("private", bad_key)

    with pytest.raises(ValidationError, match="bucket"):
        media.write_object("public", "inc-1/a.bin", b"abc")  # type: ignore[arg-type]
    with pytest.raises(ValidationError, match="bucket"):
        media.create_upload_url(
            "public",  # type: ignore[arg-type]
            "inc-1/a.bin",
            media_id="m-1",
            incident_id="inc-1",
            owner_id="u-1",
            mime="image/png",
            expected_bytes=3,
            ttl_s=60,
        )


def test_symlink_escape_rejected(tmp_path: Path):
    media_root = tmp_path / "media"
    outside = tmp_path / "outside"
    outside.mkdir(parents=True)
    bucket_dir = media_root / "private"
    bucket_dir.mkdir(parents=True)
    link_path = bucket_dir / "escape"
    try:
        link_path.symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("Symlink creation requires elevated privileges on this host")

    media = LocalDiskMediaStorage(media_root, signing_secret="s" * 32)
    with pytest.raises(ValidationError, match="path"):
        media.write_object("private", "escape/pwned.txt", b"nope")
    with pytest.raises(ValidationError, match="path"):
        media.read_path("private", "escape/pwned.txt")


def test_verify_object_missing_file_size_mismatch_and_non_ascii_digest(tmp_path: Path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32)

    with pytest.raises(NotFoundError):
        media.verify_object("private", "inc-1/missing.bin", "0" * 64, 10)

    payload = b"hello-dear"
    digest = hashlib.sha256(payload).hexdigest()
    media.write_object("private", "inc-1/file.bin", payload)

    with pytest.raises(ValidationError, match="size"):
        media.verify_object("private", "inc-1/file.bin", digest, len(payload) + 1)

    with pytest.raises(ValidationError, match="checksum"):
        media.verify_object("private", "inc-1/file.bin", "đ" * 64, len(payload))


def test_verify_token_rejects_tampered_malformed_and_wrong_secret(tmp_path: Path):
    secret = "a" * 32
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret=secret)
    other = LocalDiskMediaStorage(tmp_path / "media", signing_secret="b" * 32)

    signed = media.create_download_url(
        "geo",
        "dem/scene.tif",
        media_id="g-1",
        incident_id="inc-1",
        ttl_s=60,
    )
    payload_b64, sig_b64 = signed.token.split(".")

    # Tampered payload with original signature
    tampered_payload = _b64url(
        json.dumps(
            {
                "action": "download",
                "bucket": "geo",
                "object_key": "dem/other.tif",
                "media_id": "g-1",
                "incident_id": "inc-1",
                "exp": int(time.time()) + 60,
            },
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    )
    with pytest.raises(ForbiddenError):
        media.verify_token(f"{tampered_payload}.{sig_b64}", "download")

    # Tampered signature
    flipped = ("A" if sig_b64[0] != "A" else "B") + sig_b64[1:]
    with pytest.raises(ForbiddenError):
        media.verify_token(f"{payload_b64}.{flipped}", "download")

    # Wrong signing secret
    with pytest.raises(ForbiddenError):
        other.verify_token(signed.token, "download")

    # Structural malformations
    for bad_token in ("", "nodot", "a.b.c", ".sig", "payload.", "not valid.sig", "€." + sig_b64):
        with pytest.raises(ForbiddenError):
            media.verify_token(bad_token, "download")

    # Signed tokens with invalid payload contents
    future_exp = int(time.time()) + 60
    bad_payloads = [
        ["not", "a", "dict"],
        {"action": "download", "bucket": "public", "object_key": "a", "media_id": "m", "incident_id": "i", "exp": future_exp},
        {"action": "download", "bucket": "private", "object_key": "../x", "media_id": "m", "incident_id": "i", "exp": future_exp},
        {"action": "download", "bucket": "private", "object_key": "a", "media_id": "m", "incident_id": "i", "exp": True},
        {"action": "download", "bucket": "private", "object_key": "a", "media_id": "m", "incident_id": "i", "exp": "soon"},
        {"action": "download", "bucket": "private", "object_key": "a", "media_id": "m", "incident_id": "i"},
        {"action": "upload", "bucket": "private", "object_key": "a", "media_id": "m", "incident_id": "i", "exp": future_exp},
    ]
    for bad_payload in bad_payloads:
        token = _sign_raw_payload(bad_payload, secret)
        with pytest.raises(ForbiddenError):
            media.verify_token(token, bad_payload.get("action", "download") if isinstance(bad_payload, dict) else "download")


def test_atomic_write_read_path_delete_and_cleanup_on_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32)

    first = media.write_object("geo", "layers/a.geojson", b'{"type":"FeatureCollection","features":[]}')
    target = media.read_path("geo", "layers/a.geojson")
    assert target.is_file()
    assert target.resolve().is_relative_to((tmp_path / "media" / "geo").resolve())
    assert target.read_bytes() == b'{"type":"FeatureCollection","features":[]}'
    assert first.byte_length == target.stat().st_size

    # Overwrite cleanly with no leftover temp files
    updated = b'{"type":"Point","coordinates":[104.0,21.0]}'
    second = media.write_object("geo", "layers/a.geojson", updated)
    assert second.sha256 == hashlib.sha256(updated).hexdigest()
    assert list(target.parent.iterdir()) == [target]

    # Simulate failure during os.replace and verify temp file is cleaned up
    def failing_replace(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", failing_replace)
    with pytest.raises(OSError, match="disk full"):
        media.write_object("geo", "layers/a.geojson", b"partial")
    monkeypatch.undo()
    assert target.read_bytes() == updated
    assert list(target.parent.iterdir()) == [target]

    # Delete and idempotent second delete
    media.delete_object("geo", "layers/a.geojson")
    assert not target.exists()
    media.delete_object("geo", "layers/a.geojson")

    with pytest.raises(NotFoundError):
        media.read_path("geo", "layers/a.geojson")


def test_protocol_conformance_and_argument_validation(tmp_path: Path):
    media = LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32)
    assert isinstance(media, MediaStorage)

    with pytest.raises(ValueError, match="signing_secret"):
        LocalDiskMediaStorage(tmp_path / "media", signing_secret="")
    with pytest.raises(ValueError, match="max_upload_bytes"):
        LocalDiskMediaStorage(tmp_path / "media", signing_secret="s" * 32, max_upload_bytes=0)

    with pytest.raises(ValidationError, match="ttl_s"):
        media.create_download_url("private", "inc-1/a.bin", media_id="m-1", incident_id="inc-1", ttl_s=0)
    with pytest.raises(ValidationError, match="ttl_s"):
        media.create_upload_url(
            "private",
            "inc-1/a.bin",
            media_id="m-1",
            incident_id="inc-1",
            owner_id="u-1",
            mime="image/png",
            expected_bytes=10,
            ttl_s=-5,
        )
