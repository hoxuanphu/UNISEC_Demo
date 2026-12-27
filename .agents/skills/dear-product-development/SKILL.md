---
name: dear-product-development
description: Apply DEAR product UI, GIS/EO correctness and engineering conventions when changing the UNISEC DEAR web app and self-contained backend.
---

# DEAR product development

Use the repository's canonical product and architecture documents as the source of truth:

- `docs/architecture/architecture-blueprint.md` and `docs/superpowers/specs/2026-12-27-self-contained-platform-design.md` for three-subsystem architecture, self-contained monorepo boundaries (`DEM_to_3D/viewer/`, `services/api/`, `pipelines/`), and two-stage storage (`SQLite+Disk` → `PostGIS+S3`).
- `docs/product/interface.md`, `docs/product/design-system.md`, `docs/product/cartography.md`, and `docs/product/terminology.md` for layout, controls, typography, map symbology, and copy.
- `docs/product/geodata-workspace.md` and `docs/architecture/data-contract.md` for imported points, layers, linked affected areas, CRS rules, and DEM/imagery interpretation.
- `docs/architecture/source-structure.md` and `docs/quality/workspace-review.md` for component/state ownership, tests, local persistence, and verification scope.

Keep DEAR's resident, rescue-team, public-alerts, GIS, and coordinator workflows distinct. Photo/GPS submission stays simple; source metadata supports review rather than filling every panel. Imported reference points are not automatically confirmed hazards. Browser-local storage is not a shared review queue, and the demo identity selector is not production authentication (API mode requires real server-side auth/RBAC and fail-closed dispatch/publish).

Do not create dated review documents or screenshot folders for routine changes. Keep temporary browser captures in the system temporary directory and execution history in Git/CI. Landslide extents may be independent mapped polygons: distinguish potential source/runout areas, observed scars/deposits, evidence and review; a source point is an optional evidence link, not a prerequisite for an area.

Consult primary external specifications when verifying GIS, EO, UI state, or accessibility behavior: [QGIS layer guidance](https://docs.qgis.org/3.44/en/docs/user_manual/working_with_vector/vector_properties.html), [Earth Engine scale](https://developers.google.com/earth-engine/guides/scale), [React state guidance](https://react.dev/learn/choosing-the-state-structure) and [WCAG non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html).
