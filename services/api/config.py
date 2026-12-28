from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

_VALID_STORAGE_BACKENDS = frozenset({"sqlite", "postgres"})
_VALID_MEDIA_BACKENDS = frozenset({"local", "s3"})
_DEV_DEFAULT_JWT_SECRET = "dev-insecure-secret-change-in-production"
_KNOWN_WEAK_SECRETS = frozenset(
    {
        "",
        "dev-insecure-secret",
        _DEV_DEFAULT_JWT_SECRET,
        "changeme",
        "secret",
    }
)
_MIN_PRODUCTION_SECRET_LENGTH = 32


@dataclass(frozen=True)
class ApiSettings:
    env: str = "development"
    storage_backend: str = "sqlite"
    media_backend: str = "local"
    sqlite_path: Path = Path("data/dear.sqlite")
    media_root: Path = Path("data/media")
    jwt_secret: str = _DEV_DEFAULT_JWT_SECRET
    access_ttl_s: int = 900
    refresh_ttl_s: int = 604800
    media_url_ttl_s: int = 600
    max_upload_bytes: int = 8_388_608
    serve_static: bool = False
    static_dir: Path = Path("DEM_to_3D/viewer/dist")
    tls_certfile: Path | None = None
    tls_keyfile: Path | None = None
    cors_origins: tuple[str, ...] = ()


def _parse_bool(raw: str | None, default: bool, name: str) -> bool:
    if raw is None or raw.strip() == "":
        return default
    normalized = raw.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be a boolean value, got {raw!r}")


def _parse_positive_int(raw: str | None, default: int, name: str) -> int:
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer, got {raw!r}") from exc
    if value <= 0:
        raise ValueError(f"{name} must be positive, got {value}")
    return value


def _parse_optional_path(raw: str | None) -> Path | None:
    if raw is None:
        return None
    stripped = raw.strip()
    return Path(stripped) if stripped else None


def _parse_csv(raw: str | None) -> tuple[str, ...]:
    if not raw:
        return ()
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def load_settings(env: Mapping[str, str] | None = None) -> ApiSettings:
    source = os.environ if env is None else env

    env_name = source.get("DEAR_ENV", "development").strip().lower() or "development"

    storage_backend = source.get("DEAR_STORAGE_BACKEND", "sqlite").strip().lower()
    if storage_backend not in _VALID_STORAGE_BACKENDS:
        raise ValueError(
            f"DEAR_STORAGE_BACKEND must be one of {sorted(_VALID_STORAGE_BACKENDS)}, "
            f"got {storage_backend!r}"
        )

    media_backend = source.get("DEAR_MEDIA_BACKEND", "local").strip().lower()
    if media_backend not in _VALID_MEDIA_BACKENDS:
        raise ValueError(
            f"DEAR_MEDIA_BACKEND must be one of {sorted(_VALID_MEDIA_BACKENDS)}, "
            f"got {media_backend!r}"
        )

    raw_secret = source.get("DEAR_JWT_SECRET")
    if env_name == "production":
        candidate = (raw_secret or "").strip()
        if candidate in _KNOWN_WEAK_SECRETS or len(candidate) < _MIN_PRODUCTION_SECRET_LENGTH:
            raise ValueError(
                f"DEAR_JWT_SECRET must be a non-default secret of at least "
                f"{_MIN_PRODUCTION_SECRET_LENGTH} characters when DEAR_ENV=production"
            )
        jwt_secret = candidate
    else:
        jwt_secret = raw_secret.strip() if raw_secret and raw_secret.strip() else _DEV_DEFAULT_JWT_SECRET

    return ApiSettings(
        env=env_name,
        storage_backend=storage_backend,
        media_backend=media_backend,
        sqlite_path=Path(source.get("DEAR_SQLITE_PATH", "data/dear.sqlite").strip() or "data/dear.sqlite"),
        media_root=Path(source.get("DEAR_MEDIA_ROOT", "data/media").strip() or "data/media"),
        jwt_secret=jwt_secret,
        access_ttl_s=_parse_positive_int(source.get("DEAR_ACCESS_TTL_S"), 900, "DEAR_ACCESS_TTL_S"),
        refresh_ttl_s=_parse_positive_int(source.get("DEAR_REFRESH_TTL_S"), 604800, "DEAR_REFRESH_TTL_S"),
        media_url_ttl_s=_parse_positive_int(source.get("DEAR_MEDIA_URL_TTL_S"), 600, "DEAR_MEDIA_URL_TTL_S"),
        max_upload_bytes=_parse_positive_int(
            source.get("DEAR_MAX_UPLOAD_BYTES"), 8_388_608, "DEAR_MAX_UPLOAD_BYTES"
        ),
        serve_static=_parse_bool(source.get("DEAR_SERVE_STATIC"), False, "DEAR_SERVE_STATIC"),
        static_dir=Path(
            source.get("DEAR_STATIC_DIR", "DEM_to_3D/viewer/dist").strip() or "DEM_to_3D/viewer/dist"
        ),
        tls_certfile=_parse_optional_path(source.get("DEAR_TLS_CERTFILE")),
        tls_keyfile=_parse_optional_path(source.get("DEAR_TLS_KEYFILE")),
        cors_origins=_parse_csv(source.get("DEAR_CORS_ORIGINS")),
    )
