from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

_ALGORITHM = "scrypt"
_SCRYPT_N = 16_384
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32
_SALT_BYTES = 16
_MAXMEM = 64 * 1024 * 1024
_MAX_N = 1 << 20
_MAX_R = 64
_MAX_P = 16


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64decode(encoded: str) -> bytes:
    if not encoded or not encoded.isascii() or "=" in encoded or len(encoded) % 4 == 1:
        raise ValueError("Invalid base64url encoding")
    padded = encoded + ("=" * (-len(encoded) % 4))
    return base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)


def hash_password(plain: str) -> str:
    """Hash a plaintext password using stdlib hashlib.scrypt with a random per-user salt."""
    if not isinstance(plain, str) or not plain:
        raise ValueError("Password must be a non-empty string")
    salt = secrets.token_bytes(_SALT_BYTES)
    derived = hashlib.scrypt(
        plain.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        maxmem=_MAXMEM,
        dklen=_SCRYPT_DKLEN,
    )
    return f"{_ALGORITHM}${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${_b64encode(salt)}${_b64encode(derived)}"


def verify_password(plain: str, encoded: str) -> bool:
    """Verify a plaintext password against an encoded scrypt hash in constant time."""
    if not isinstance(plain, str) or not isinstance(encoded, str) or not encoded:
        return False
    parts = encoded.split("$")
    if len(parts) != 6 or parts[0] != _ALGORITHM:
        return False
    try:
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        if n < 2 or (n & (n - 1)) != 0 or n > _MAX_N:
            return False
        if r < 1 or r > _MAX_R or p < 1 or p > _MAX_P:
            return False
        salt = _b64decode(parts[4])
        expected = _b64decode(parts[5])
        if not salt or not expected:
            return False
        derived = hashlib.scrypt(
            plain.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            maxmem=_MAXMEM,
            dklen=len(expected),
        )
    except (ValueError, OverflowError):
        return False
    return hmac.compare_digest(derived, expected)
