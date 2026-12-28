from __future__ import annotations

import math
import re
import threading
from typing import Any

from pyproj import Transformer

from services.api.storage.base import ValidationError

# Mirrors DEM_to_3D/viewer/src/geo/projection/projector.ts (WGS84 UTM metric zones only).
# Web Mercator (EPSG:3857) and geographic CRS (EPSG:4326) are strictly forbidden for metric math.
SUPPORTED_PROJECTED_CRS_PATTERN = re.compile(
    r"^EPSG:(326(0[1-9]|[1-5][0-9]|60)|327(0[1-9]|[1-5][0-9]|60))$"
)

_thread_local = threading.local()


def is_supported_projected_crs(crs: str) -> bool:
    if not isinstance(crs, str):
        return False
    return bool(SUPPORTED_PROJECTED_CRS_PATTERN.match(crs.strip().upper()))


def normalize_projected_crs(crs: str) -> str:
    if not isinstance(crs, str) or not crs.strip():
        raise ValidationError("CRS must be a non-empty string")
    normalized = crs.strip().upper()
    if normalized == "EPSG:3857":
        raise ValidationError(
            "Web Mercator (EPSG:3857) is forbidden for metric safety calculations; "
            "use a WGS84 UTM CRS (EPSG:32601-32660 or EPSG:32701-32760)"
        )
    if not SUPPORTED_PROJECTED_CRS_PATTERN.match(normalized):
        raise ValidationError(
            f"Unsupported projected CRS: {crs!r}. "
            "Only WGS84 UTM metric zones (EPSG:32601-32660, EPSG:32701-32760) are supported"
        )
    return normalized


def _validate_finite_number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(f"{field} must be a finite number")
    num = float(value)
    if not math.isfinite(num):
        raise ValidationError(f"{field} must be a finite number")
    return num


def _get_transformer(normalized_crs: str, *, inverse: bool) -> Transformer:
    cache: dict[tuple[str, bool], Transformer] | None = getattr(_thread_local, "transformers", None)
    if cache is None:
        cache = {}
        _thread_local.transformers = cache
    key = (normalized_crs, inverse)
    transformer = cache.get(key)
    if transformer is None:
        if inverse:
            transformer = Transformer.from_crs(normalized_crs, "EPSG:4326", always_xy=True)
        else:
            transformer = Transformer.from_crs("EPSG:4326", normalized_crs, always_xy=True)
        cache[key] = transformer
    return transformer


def project_to_crs(lon: float, lat: float, crs: str) -> tuple[float, float]:
    """Project WGS84 (lon, lat) degrees to a validated WGS84 UTM CRS in metres."""
    normalized_crs = normalize_projected_crs(crs)
    lon_f = _validate_finite_number(lon, "lon")
    lat_f = _validate_finite_number(lat, "lat")
    if lon_f < -180.0 or lon_f > 180.0 or lat_f < -90.0 or lat_f > 90.0:
        raise ValidationError(f"Invalid WGS84 coordinates: lon={lon_f}, lat={lat_f}")
    x, y = _get_transformer(normalized_crs, inverse=False).transform(lon_f, lat_f)
    if not (math.isfinite(x) and math.isfinite(y)):
        raise ValidationError(f"Projection to {normalized_crs} produced non-finite coordinates")
    return float(x), float(y)


def project_to_wgs84(x: float, y: float, crs: str) -> tuple[float, float]:
    """Project metric coordinates (x, y) from a validated WGS84 UTM CRS back to WGS84 (lon, lat)."""
    normalized_crs = normalize_projected_crs(crs)
    x_f = _validate_finite_number(x, "x")
    y_f = _validate_finite_number(y, "y")
    lon, lat = _get_transformer(normalized_crs, inverse=True).transform(x_f, y_f)
    if not (math.isfinite(lon) and math.isfinite(lat)):
        raise ValidationError(f"Inverse projection from {normalized_crs} produced non-finite coordinates")
    if lon < -180.0 or lon > 180.0 or lat < -90.0 or lat > 90.0:
        raise ValidationError(
            f"Inverse projection from {normalized_crs} produced out-of-range WGS84 coordinates"
        )
    return float(lon), float(lat)
