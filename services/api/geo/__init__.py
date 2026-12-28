"""Server-side metric CRS projection, DEM terrain grid sampling, and dispatch safety validation."""

from services.api.geo.projection import (
    is_supported_projected_crs,
    normalize_projected_crs,
    project_to_crs,
    project_to_wgs84,
)
from services.api.geo.safety import SafetyValidationResult, validate_dispatch_option
from services.api.geo.terrain_grid import (
    ElevationGrid,
    clear_elevation_grid_cache,
    load_elevation_grid_cached,
)

__all__ = [
    "ElevationGrid",
    "SafetyValidationResult",
    "clear_elevation_grid_cache",
    "is_supported_projected_crs",
    "load_elevation_grid_cached",
    "normalize_projected_crs",
    "project_to_crs",
    "project_to_wgs84",
    "validate_dispatch_option",
]
