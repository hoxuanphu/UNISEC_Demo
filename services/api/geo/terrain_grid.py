from __future__ import annotations

import hashlib
import hmac
import json
import math
import sys
import threading
from array import array
from pathlib import Path
from typing import Any

from services.api.geo.projection import normalize_projected_crs
from services.api.storage.base import ValidationError

_NODATA_EPS = 1e-6
_DOMAIN_EPS = 1e-9
_DET_EPS = 1e-15

_CacheKey = tuple[str, str, int, int, int, int, str, str]
_grid_cache: dict[_CacheKey, ElevationGrid] = {}
_grid_cache_lock = threading.Lock()


def _as_finite_float(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(f"{field} must be a finite number")
    num = float(value)
    if not math.isfinite(num):
        raise ValidationError(f"{field} must be a finite number")
    return num


def _as_positive_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 2:
        raise ValidationError(f"{field} must be an integer >= 2")
    return value


def _parse_crs(meta: dict[str, Any]) -> str:
    crs_info = meta.get("crs")
    if isinstance(crs_info, str):
        return normalize_projected_crs(crs_info)
    if not isinstance(crs_info, dict):
        raise ValidationError("Terrain metadata must include a valid 'crs' object")
    authority = crs_info.get("authority")
    code = crs_info.get("code")
    if not isinstance(authority, str) or code is None or isinstance(code, bool):
        raise ValidationError("Terrain metadata 'crs' must specify authority and code")
    linear_unit = crs_info.get("linear_unit")
    if linear_unit is not None and str(linear_unit).strip().lower() not in ("metre", "meter", "m"):
        raise ValidationError(f"Terrain CRS linear_unit must be metre, got {linear_unit!r}")
    return normalize_projected_crs(f"{authority}:{code}")


def _parse_geometry_and_nodata(
    meta: dict[str, Any],
) -> tuple[int, int, tuple[float, float, float, float, float, float], float | None]:
    if meta.get("analysis_supported") is False:
        raise ValidationError("Terrain metadata marks analysis_supported=false")

    raw_nodata = meta.get("noData", meta.get("nodata"))
    no_data: float | None = None
    if raw_nodata is not None:
        no_data = _as_finite_float(raw_nodata, "noData")

    grid_info = meta.get("grid")
    transform_info = meta.get("grid_transform")
    if isinstance(grid_info, dict) and isinstance(transform_info, dict):
        shape = grid_info.get("shape")
        if not isinstance(shape, list) or len(shape) != 2:
            raise ValidationError("Terrain metadata 'grid.shape' must be [rows, cols]")
        rows = _as_positive_int(shape[0], "grid.shape[0]")
        cols = _as_positive_int(shape[1], "grid.shape[1]")
        if grid_info.get("shape_order", "rows_cols") != "rows_cols":
            raise ValidationError("Unsupported grid.shape_order; expected 'rows_cols'")
        if grid_info.get("dtype", "float32") != "float32":
            raise ValidationError("Unsupported grid.dtype; expected 'float32'")
        if grid_info.get("byte_order", "little_endian") != "little_endian":
            raise ValidationError("Unsupported grid.byte_order; expected 'little_endian'")
        if grid_info.get("layout", "row_major") != "row_major":
            raise ValidationError("Unsupported grid.layout; expected 'row_major'")
        expected_bytes = rows * cols * 4
        if "byte_length" in grid_info and grid_info["byte_length"] != expected_bytes:
            raise ValidationError(
                f"Terrain grid byte_length mismatch: metadata says {grid_info['byte_length']}, "
                f"expected {expected_bytes}"
            )
        if no_data is None and "nodata_value" in grid_info and grid_info["nodata_value"] is not None:
            no_data = _as_finite_float(grid_info["nodata_value"], "grid.nodata_value")

        a = _as_finite_float(transform_info.get("a"), "grid_transform.a")
        b = _as_finite_float(transform_info.get("b"), "grid_transform.b")
        c = _as_finite_float(transform_info.get("c"), "grid_transform.c")
        d = _as_finite_float(transform_info.get("d"), "grid_transform.d")
        e = _as_finite_float(transform_info.get("e"), "grid_transform.e")
        f = _as_finite_float(transform_info.get("f"), "grid_transform.f")
        det = a * e - b * d
        if abs(det) <= _DET_EPS:
            raise ValidationError("Terrain grid_transform is not invertible")
        return rows, cols, (a, b, c, d, e, f), no_data

    # Simplified test fixture schema: {width, height, bounds: {minX, maxX, minY, maxY}, noData}
    bounds = meta.get("bounds")
    if isinstance(bounds, dict) and "width" in meta and "height" in meta:
        cols = _as_positive_int(meta["width"], "width")
        rows = _as_positive_int(meta["height"], "height")
        min_x = _as_finite_float(bounds.get("minX"), "bounds.minX")
        max_x = _as_finite_float(bounds.get("maxX"), "bounds.maxX")
        min_y = _as_finite_float(bounds.get("minY"), "bounds.minY")
        max_y = _as_finite_float(bounds.get("maxY"), "bounds.maxY")
        if max_x <= min_x or max_y <= min_y:
            raise ValidationError("Terrain bounds must have maxX > minX and maxY > minY")
        # North-up pixel-center affine matching .terrain.json:
        # col=0..cols-1 maps to minX..maxX; row=0..rows-1 maps to maxY..minY.
        dx = (max_x - min_x) / (cols - 1)
        dy = (max_y - min_y) / (rows - 1)
        transform = (dx, 0.0, min_x - 0.5 * dx, 0.0, -dy, max_y + 0.5 * dy)
        return rows, cols, transform, no_data

    raise ValidationError(
        "Terrain metadata must provide either (grid + grid_transform) or (width + height + bounds)"
    )


class ElevationGrid:
    """Immutable float32 DEM elevation grid indexed in a validated WGS84 UTM projected CRS."""

    def __init__(
        self,
        *,
        crs: str,
        rows: int,
        cols: int,
        transform: tuple[float, float, float, float, float, float],
        values: array,
        no_data: float | None = None,
    ) -> None:
        self._crs = normalize_projected_crs(crs)
        self._rows = rows
        self._cols = cols
        self._transform = transform
        a, b, c, d, e, f = transform
        det = a * e - b * d
        if abs(det) <= _DET_EPS:
            raise ValidationError("Terrain grid_transform is not invertible")
        self._det = det
        if len(values) != rows * cols:
            raise ValidationError(
                f"Terrain grid value count mismatch: got {len(values)}, expected {rows * cols}"
            )
        self._values = values
        self._no_data = no_data
        self._cell_spacing_m = min(math.hypot(a, d), math.hypot(b, e))

        corners = [
            self._pixel_to_projected(0.0, 0.0),
            self._pixel_to_projected(float(cols - 1), 0.0),
            self._pixel_to_projected(0.0, float(rows - 1)),
            self._pixel_to_projected(float(cols - 1), float(rows - 1)),
        ]
        xs = [pt[0] for pt in corners]
        ys = [pt[1] for pt in corners]
        self._bounds = (min(xs), min(ys), max(xs), max(ys))

    @classmethod
    def from_files(
        cls,
        metadata_path: str | Path,
        grid_path: str | Path,
        *,
        expected_meta_sha256: str | None = None,
        expected_grid_sha256: str | None = None,
    ) -> ElevationGrid:
        meta_p = Path(metadata_path)
        grid_p = Path(grid_path)
        if meta_p.name.endswith(".terrain.json"):
            expected_grid_name = meta_p.name[: -len(".terrain.json")] + ".grid.bin"
            if grid_p.name != expected_grid_name:
                raise ValidationError(
                    f"Terrain grid filename {grid_p.name!r} does not match metadata pair {expected_grid_name!r}"
                )
        try:
            meta_bytes = meta_p.read_bytes()
        except OSError as exc:
            raise ValidationError(f"Failed to read terrain metadata {meta_p}: {exc}") from exc
        if expected_meta_sha256 is not None:
            actual_meta_sha = hashlib.sha256(meta_bytes).hexdigest()
            if not hmac.compare_digest(actual_meta_sha, expected_meta_sha256.strip().lower()):
                raise ValidationError("Terrain metadata SHA-256 checksum mismatch")
        try:
            meta = json.loads(meta_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValidationError(f"Failed to parse terrain metadata {meta_p}: {exc}") from exc
        if not isinstance(meta, dict):
            raise ValidationError("Terrain metadata must be a JSON object")

        asset_id = meta.get("asset_id")
        if isinstance(asset_id, str) and asset_id.strip():
            clean_aid = asset_id.strip()
            if meta_p.name != f"{clean_aid}.terrain.json" or grid_p.name != f"{clean_aid}.grid.bin":
                raise ValidationError(
                    f"Terrain asset_id {clean_aid!r} does not match files ({meta_p.name!r}, {grid_p.name!r})"
                )
        grid_info = meta.get("grid")
        if isinstance(grid_info, dict) and isinstance(grid_info.get("file"), str) and grid_info["file"].strip():
            declared_grid = grid_info["file"].strip()
            if grid_p.name != declared_grid:
                raise ValidationError(
                    f"Terrain grid file {grid_p.name!r} does not match metadata grid.file {declared_grid!r}"
                )

        crs = _parse_crs(meta)
        rows, cols, transform, no_data = _parse_geometry_and_nodata(meta)
        expected_bytes = rows * cols * 4
        try:
            raw = grid_p.read_bytes()
        except OSError as exc:
            raise ValidationError(f"Failed to read terrain grid {grid_p}: {exc}") from exc
        if expected_grid_sha256 is not None:
            actual_grid_sha = hashlib.sha256(raw).hexdigest()
            if not hmac.compare_digest(actual_grid_sha, expected_grid_sha256.strip().lower()):
                raise ValidationError("Terrain grid SHA-256 checksum mismatch")
        if len(raw) != expected_bytes:
            raise ValidationError(
                f"Terrain grid byte length mismatch: got {len(raw)}, expected {expected_bytes}"
            )
        values = array("f")
        values.frombytes(raw)
        if sys.byteorder != "little":
            values.byteswap()
        return cls(
            crs=crs,
            rows=rows,
            cols=cols,
            transform=transform,
            values=values,
            no_data=no_data,
        )

    @property
    def crs(self) -> str:
        return self._crs

    @property
    def rows(self) -> int:
        return self._rows

    @property
    def cols(self) -> int:
        return self._cols

    @property
    def cell_spacing_m(self) -> float:
        return self._cell_spacing_m

    @property
    def bounds(self) -> tuple[float, float, float, float]:
        return self._bounds

    @property
    def no_data(self) -> float | None:
        return self._no_data

    def _pixel_to_projected(self, col: float, row: float) -> tuple[float, float]:
        a, b, c, d, e, f = self._transform
        col_center = col + 0.5
        row_center = row + 0.5
        return (a * col_center + b * row_center + c, d * col_center + e * row_center + f)

    def _projected_to_pixel(self, x: float, y: float) -> tuple[float, float]:
        a, b, c, d, e, f = self._transform
        dx = x - c
        dy = y - f
        col_center = (e * dx - b * dy) / self._det
        row_center = (-d * dx + a * dy) / self._det
        return (col_center - 0.5, row_center - 0.5)

    def _cell_value(self, row: int, col: int) -> float | None:
        if row < 0 or col < 0 or row >= self._rows or col >= self._cols:
            return None
        val = self._values[row * self._cols + col]
        if not math.isfinite(val):
            return None
        if self._no_data is not None and abs(val - self._no_data) < _NODATA_EPS:
            return None
        return float(val)

    def sample_elevation_and_slope_deg(
        self, x: float, y: float
    ) -> tuple[float | None, float | None]:
        """Return (elevation_m, slope_deg) in projected CRS metres, or (None, None) on OOB/NoData.

        Fail-closed: if any of the 4 bilinear interpolation/gradient stencil cells is
        NoData or non-finite, returns (None, None).
        """
        if (
            isinstance(x, bool)
            or isinstance(y, bool)
            or not isinstance(x, (int, float))
            or not isinstance(y, (int, float))
            or not math.isfinite(x)
            or not math.isfinite(y)
        ):
            return (None, None)

        col, row = self._projected_to_pixel(float(x), float(y))
        max_col = self._cols - 1
        max_row = self._rows - 1
        if (
            col < -_DOMAIN_EPS
            or row < -_DOMAIN_EPS
            or col > max_col + _DOMAIN_EPS
            or row > max_row + _DOMAIN_EPS
        ):
            return (None, None)

        col = min(max(col, 0.0), float(max_col))
        row = min(max(row, 0.0), float(max_row))

        c0 = min(max(int(math.floor(col)), 0), self._cols - 2)
        r0 = min(max(int(math.floor(row)), 0), self._rows - 2)
        fx = col - c0
        fy = row - r0

        z00 = self._cell_value(r0, c0)
        z10 = self._cell_value(r0, c0 + 1)
        z01 = self._cell_value(r0 + 1, c0)
        z11 = self._cell_value(r0 + 1, c0 + 1)
        if z00 is None or z10 is None or z01 is None or z11 is None:
            return (None, None)

        elev = (1.0 - fy) * ((1.0 - fx) * z00 + fx * z10) + fy * ((1.0 - fx) * z01 + fx * z11)

        dz_dcol = (1.0 - fy) * (z10 - z00) + fy * (z11 - z01)
        dz_drow = (1.0 - fx) * (z01 - z00) + fx * (z11 - z10)
        a, b, _, d, e, _ = self._transform
        dz_dx = (e * dz_dcol - d * dz_drow) / self._det
        dz_dy = (-b * dz_dcol + a * dz_drow) / self._det
        slope_deg = math.degrees(math.atan(math.hypot(dz_dx, dz_dy)))
        return (float(elev), float(slope_deg))


def load_elevation_grid_cached(
    metadata_path: str | Path,
    grid_path: str | Path,
    *,
    expected_meta_sha256: str | None = None,
    expected_grid_sha256: str | None = None,
) -> ElevationGrid:
    """Load and cache a read-only ElevationGrid outside database write transactions."""
    meta_p = Path(metadata_path).resolve()
    grid_p = Path(grid_path).resolve()
    try:
        meta_stat = meta_p.stat()
        grid_stat = grid_p.stat()
    except OSError as exc:
        raise ValidationError(f"Terrain files not accessible: {exc}") from exc

    norm_meta_sha = expected_meta_sha256.strip().lower() if expected_meta_sha256 else ""
    norm_grid_sha = expected_grid_sha256.strip().lower() if expected_grid_sha256 else ""
    key: _CacheKey = (
        str(meta_p),
        str(grid_p),
        meta_stat.st_mtime_ns,
        meta_stat.st_size,
        grid_stat.st_mtime_ns,
        grid_stat.st_size,
        norm_meta_sha,
        norm_grid_sha,
    )
    with _grid_cache_lock:
        cached = _grid_cache.get(key)
        if cached is not None:
            return cached

    loaded = ElevationGrid.from_files(
        meta_p,
        grid_p,
        expected_meta_sha256=expected_meta_sha256,
        expected_grid_sha256=expected_grid_sha256,
    )
    with _grid_cache_lock:
        # Remove older entries for the same file pair to keep cache bounded.
        stale_keys = [
            existing_key
            for existing_key in _grid_cache
            if existing_key[0] == key[0] and existing_key[1] == key[1] and existing_key != key
        ]
        for stale in stale_keys:
            del _grid_cache[stale]
        _grid_cache[key] = loaded
    return loaded


def clear_elevation_grid_cache() -> None:
    """Clear cached ElevationGrid instances."""
    with _grid_cache_lock:
        _grid_cache.clear()
