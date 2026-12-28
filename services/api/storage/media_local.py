from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import math
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from .base import (
    ForbiddenError,
    MediaAction,
    MediaBucket,
    NotFoundError,
    SignedUrl,
    ValidationError,
    VerifiedObject,
)

_VALID_BUCKETS = frozenset({"private", "geo"})
_VALID_ACTIONS = frozenset({"upload", "download"})
_HASH_CHUNK_SIZE = 65_536


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    if not encoded or not encoded.isascii() or "=" in encoded or len(encoded) % 4 == 1:
        raise ValueError("Invalid base64url encoding")
    padded = encoded + ("=" * (-len(encoded) % 4))
    return base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)


def _reject_non_finite_json(value: str) -> Any:
    raise ValueError(f"Non-finite JSON constant rejected: {value}")


def _format_expires_at(exp_ts: int) -> str:
    return datetime.fromtimestamp(exp_ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class LocalDiskMediaStorage:
    """Local-disk media storage implementing signed HMAC URLs and SHA-256 verification."""

    def __init__(
        self,
        root: Path,
        signing_secret: str,
        max_upload_bytes: int = 8_388_608,
    ) -> None:
        if not isinstance(signing_secret, str) or not signing_secret.strip():
            raise ValueError("signing_secret must be a non-empty string")
        if isinstance(max_upload_bytes, bool) or max_upload_bytes <= 0:
            raise ValueError("max_upload_bytes must be a positive integer")

        self.root = Path(root).resolve()
        self._secret_bytes = signing_secret.encode("utf-8")
        self.max_upload_bytes = max_upload_bytes

    def _validate_bucket(self, bucket: str) -> None:
        if not isinstance(bucket, str) or bucket not in _VALID_BUCKETS:
            raise ValidationError(f"Invalid media bucket: {bucket!r}")

    def _validate_ttl(self, ttl_s: int) -> None:
        if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0:
            raise ValidationError(f"Signed URL ttl_s must be a positive integer, got {ttl_s!r}")

    def _resolve_object_path(self, bucket: str, object_key: str) -> Path:
        self._validate_bucket(bucket)
        if not isinstance(object_key, str) or not object_key:
            raise ValidationError("Invalid media object path: must be a non-empty string")
        if "\x00" in object_key or "\\" in object_key:
            raise ValidationError("Invalid media object path: forbidden character")
        if (
            object_key.startswith("/")
            or PurePosixPath(object_key).is_absolute()
            or PureWindowsPath(object_key).is_absolute()
            or PureWindowsPath(object_key).drive
        ):
            raise ValidationError("Invalid media object path: absolute paths are forbidden")

        parts = object_key.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ValidationError("Invalid media object path: invalid path segment")

        bucket_root = (self.root / bucket).resolve()
        target = (bucket_root / Path(*parts)).resolve()
        if target == bucket_root or not target.is_relative_to(bucket_root):
            raise ValidationError("Invalid media object path: escapes bucket root")
        return target

    def _sign_b64_payload(self, payload_b64: str) -> str:
        digest = hmac.new(
            self._secret_bytes,
            payload_b64.encode("ascii"),
            hashlib.sha256,
        ).digest()
        return _b64url_encode(digest)

    def _issue_signed_url(
        self,
        action: MediaAction,
        payload: dict[str, Any],
        ttl_s: int,
        base_url: str,
    ) -> SignedUrl:
        self._validate_ttl(ttl_s)
        exp_ts = int(math.ceil(time.time())) + ttl_s
        full_payload = {**payload, "action": action, "exp": exp_ts}
        encoded = json.dumps(
            full_payload,
            separators=(",", ":"),
            sort_keys=True,
            allow_nan=False,
        ).encode("utf-8")
        payload_b64 = _b64url_encode(encoded)
        token = f"{payload_b64}.{self._sign_b64_payload(payload_b64)}"
        prefix = base_url.rstrip("/")
        url = f"{prefix}/api/v1/media/{action}/{token}"
        return SignedUrl(url=url, token=token, expires_at=_format_expires_at(exp_ts))

    def create_upload_url(
        self,
        bucket: MediaBucket,
        object_key: str,
        *,
        media_id: str,
        incident_id: str,
        owner_id: str,
        mime: str,
        expected_bytes: int,
        ttl_s: int,
        base_url: str = "",
    ) -> SignedUrl:
        self._resolve_object_path(bucket, object_key)
        if (
            isinstance(expected_bytes, bool)
            or not isinstance(expected_bytes, int)
            or expected_bytes <= 0
            or expected_bytes > self.max_upload_bytes
        ):
            raise ValidationError(
                f"Invalid upload size {expected_bytes}; must be between 1 and {self.max_upload_bytes} bytes"
            )
        return self._issue_signed_url(
            "upload",
            {
                "bucket": bucket,
                "object_key": object_key,
                "media_id": media_id,
                "incident_id": incident_id,
                "owner_id": owner_id,
                "mime": mime,
                "expected_bytes": expected_bytes,
            },
            ttl_s=ttl_s,
            base_url=base_url,
        )

    def create_download_url(
        self,
        bucket: MediaBucket,
        object_key: str,
        *,
        media_id: str,
        incident_id: str,
        ttl_s: int,
        base_url: str = "",
    ) -> SignedUrl:
        self._resolve_object_path(bucket, object_key)
        return self._issue_signed_url(
            "download",
            {
                "bucket": bucket,
                "object_key": object_key,
                "media_id": media_id,
                "incident_id": incident_id,
            },
            ttl_s=ttl_s,
            base_url=base_url,
        )

    def verify_token(
        self,
        token: str,
        expected_action: MediaAction,
        now_s: float | None = None,
    ) -> dict[str, Any]:
        if expected_action not in _VALID_ACTIONS:
            raise ValidationError(f"Invalid media action: {expected_action!r}")
        if not isinstance(token, str) or not token or not token.isascii():
            raise ForbiddenError("Invalid signed URL token")

        parts = token.split(".")
        if len(parts) != 2 or not parts[0] or not parts[1]:
            raise ForbiddenError("Malformed signed URL token")
        payload_b64, sig_b64 = parts

        expected_sig_b64 = self._sign_b64_payload(payload_b64)
        if not hmac.compare_digest(expected_sig_b64, sig_b64):
            raise ForbiddenError("Invalid signed URL signature")

        try:
            raw_json = _b64url_decode(payload_b64)
            payload = json.loads(raw_json.decode("utf-8"), parse_constant=_reject_non_finite_json)
        except (binascii.Error, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ForbiddenError("Malformed signed URL payload") from exc

        if not isinstance(payload, dict):
            raise ForbiddenError("Invalid signed URL payload")
        if payload.get("action") != expected_action:
            raise ForbiddenError("Signed URL action mismatch")

        exp = payload.get("exp")
        if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp):
            raise ForbiddenError("Invalid signed URL expiry")
        current_time = time.time() if now_s is None else now_s
        if current_time >= exp:
            raise ForbiddenError("Signed URL expired")

        try:
            self._resolve_object_path(payload.get("bucket"), payload.get("object_key"))
        except ValidationError as exc:
            raise ForbiddenError("Invalid signed URL path") from exc

        required_strings = ("media_id", "incident_id")
        if expected_action == "upload":
            required_strings = (*required_strings, "owner_id", "mime")
            expected_bytes = payload.get("expected_bytes")
            if (
                isinstance(expected_bytes, bool)
                or not isinstance(expected_bytes, int)
                or expected_bytes <= 0
                or expected_bytes > self.max_upload_bytes
            ):
                raise ForbiddenError("Invalid signed URL upload size")

        for field in required_strings:
            val = payload.get(field)
            if not isinstance(val, str) or not val:
                raise ForbiddenError(f"Missing signed URL claim: {field}")

        return payload

    def write_object(
        self,
        bucket: MediaBucket,
        object_key: str,
        data: bytes,
    ) -> VerifiedObject:
        target = self._resolve_object_path(bucket, object_key)
        byte_length = len(data)
        if byte_length > self.max_upload_bytes:
            raise ValidationError(
                f"Object size {byte_length} exceeds max_upload_bytes ({self.max_upload_bytes})"
            )

        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".tmp-", delete=False) as tmp:
                tmp_path = Path(tmp.name)
                tmp.write(data)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp_path, target)
            tmp_path = None
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)

        return VerifiedObject(
            byte_length=byte_length,
            sha256=hashlib.sha256(data).hexdigest(),
        )

    def verify_object(
        self,
        bucket: MediaBucket,
        object_key: str,
        expected_sha256: str,
        expected_bytes: int,
    ) -> VerifiedObject:
        target = self._resolve_object_path(bucket, object_key)
        if not target.is_file():
            raise NotFoundError(f"Media object not found: {bucket}/{object_key}")

        hasher = hashlib.sha256()
        actual_bytes = 0
        with target.open("rb") as fh:
            while chunk := fh.read(_HASH_CHUNK_SIZE):
                hasher.update(chunk)
                actual_bytes += len(chunk)
        actual_sha256 = hasher.hexdigest()

        if isinstance(expected_bytes, bool) or actual_bytes != expected_bytes:
            raise ValidationError(
                f"Object size mismatch: expected {expected_bytes} bytes, got {actual_bytes}"
            )

        normalized_expected = expected_sha256.strip().lower() if isinstance(expected_sha256, str) else ""
        if not hmac.compare_digest(actual_sha256.encode("ascii"), normalized_expected.encode("utf-8")):
            raise ValidationError("Object checksum mismatch")

        return VerifiedObject(byte_length=actual_bytes, sha256=actual_sha256)

    def read_path(self, bucket: MediaBucket, object_key: str) -> Path:
        target = self._resolve_object_path(bucket, object_key)
        if not target.is_file():
            raise NotFoundError(f"Media object not found: {bucket}/{object_key}")
        return target

    def delete_object(self, bucket: MediaBucket, object_key: str) -> None:
        target = self._resolve_object_path(bucket, object_key)
        target.unlink(missing_ok=True)
