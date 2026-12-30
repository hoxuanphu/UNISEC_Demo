from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import secrets
import shutil
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from uuid import uuid4

from pyproj import Transformer

from services.api.auth.passwords import hash_password
from services.api.auth.rbac import VALID_ROLES, Actor, normalize_email, resolve_incident_actor
from services.api.auth.tokens import format_utc, generate_invite_code, normalize_utc_iso, utc_now
from services.api.config import ApiSettings, load_settings
from services.api.services import auth_service
from services.api.storage.sqlite.store import SqliteStorageBackend
from services.api.tls import generate_local_tls_cert

_DEFAULT_SCENARIO_PUBLIC_DIR = (
    Path(__file__).resolve().parents[2] / "DEM_to_3D" / "viewer" / "public"
)
_HASH_CHUNK_SIZE = 65_536
_SEED_ACCOUNTS = (
    ("admin@dear.local", "System Admin", True, "admin", "DEAR_SEED_ADMIN_PASSWORD"),
    ("coord@dear.local", "Incident Coordinator", False, "coordinator", "DEAR_SEED_COORD_PASSWORD"),
    ("team@dear.local", "Rescue Team CH-05", False, "rescue_team", "DEAR_SEED_TEAM_PASSWORD"),
    ("resident@dear.local", "Local Resident", False, "resident", "DEAR_SEED_RESIDENT_PASSWORD"),
    ("reviewer@dear.local", "RS Reviewer", False, "rs_reviewer", "DEAR_SEED_REVIEWER_PASSWORD"),
)


def _sha256_and_size(path: Path) -> tuple[str, int]:
    hasher = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while chunk := fh.read(_HASH_CHUNK_SIZE):
            hasher.update(chunk)
            total += len(chunk)
    return hasher.hexdigest(), total


def _copy_file_atomic(src: Path, dest: Path) -> tuple[str, int, bool]:
    src_hash, src_size = _sha256_and_size(src)
    if dest.is_file():
        dst_hash, dst_size = _sha256_and_size(dest)
        if dst_hash == src_hash and dst_size == src_size:
            return src_hash, src_size, False
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    written_hasher = hashlib.sha256()
    written_size = 0
    try:
        with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".tmp-", delete=False) as tmp:
            tmp_path = Path(tmp.name)
            with src.open("rb") as fh:
                while chunk := fh.read(_HASH_CHUNK_SIZE):
                    tmp.write(chunk)
                    written_hasher.update(chunk)
                    written_size += len(chunk)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp_path, dest)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)
    return written_hasher.hexdigest(), written_size, True


def _write_json_atomic(dest: Path, payload: dict[str, Any]) -> tuple[str, int]:
    raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".tmp-", delete=False) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp_path, dest)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)
    return hashlib.sha256(raw).hexdigest(), len(raw)


def _rewrite_manifest_urls(
    node: Any,
    *,
    incident_id: str,
    geo_prefix_dir: Path,
    override_digests: dict[str, tuple[str, int]] | None = None,
) -> Any:
    if isinstance(node, list):
        return [
            _rewrite_manifest_urls(
                item,
                incident_id=incident_id,
                geo_prefix_dir=geo_prefix_dir,
                override_digests=override_digests,
            )
            for item in node
        ]
    if isinstance(node, dict):
        rewritten = {
            k: _rewrite_manifest_urls(
                v,
                incident_id=incident_id,
                geo_prefix_dir=geo_prefix_dir,
                override_digests=override_digests,
            )
            for k, v in node.items()
        }
        url = rewritten.get("url")
        if isinstance(url, str) and url.startswith("/") and "sha256" in rewritten:
            rel = url.lstrip("/")
            if override_digests is not None and rel in override_digests:
                digest, size = override_digests[rel]
                rewritten["url"] = f"/api/v1/incidents/{incident_id}/assets/{rel}"
                rewritten["byteLength"] = size
                rewritten["sha256"] = digest
            else:
                copied_path = geo_prefix_dir / Path(*rel.split("/"))
                if copied_path.is_file():
                    digest, size = _sha256_and_size(copied_path)
                    rewritten["url"] = f"/api/v1/incidents/{incident_id}/assets/{rel}"
                    rewritten["byteLength"] = size
                    rewritten["sha256"] = digest
        return rewritten
    return node


def _bbox_from_coords(coords: Sequence[tuple[float, float]]) -> tuple[float, float, float, float]:
    lons = [c[0] for c in coords]
    lats = [c[1] for c in coords]
    return min(lons), min(lats), max(lons), max(lats)


def _polygon_geojson_from_ring(ring: Sequence[tuple[float, float]]) -> dict[str, Any]:
    points = [[lon, lat] for lon, lat in ring]
    if points[0] != points[-1]:
        points.append(points[0])
    return {"type": "Polygon", "coordinates": [points]}


def _seed_eo_assets(
    tx: Any,
    *,
    incident_id: str,
    revision_id: str,
    manifest: dict[str, Any],
    imagery_meta: dict[str, Any] | None,
    aoi_geojson_str: str,
    aoi_bbox: tuple[float, float, float, float],
    snapshot_at: str,
) -> int:
    count = 0

    def _insert(
        asset_id: str,
        asset_kind: str,
        sensor: str,
        acquired_at: str,
        gsd_m: float | None,
        cloud_pct: float | None,
        object_uri: str,
        sha256: str,
        geom_str: str,
        bbox: tuple[float, float, float, float],
    ) -> None:
        nonlocal count
        tx.execute(
            """
            INSERT OR IGNORE INTO eo_assets (
                id, incident_id, asset_kind, sensor, acquired_at, gsd_m, cloud_pct,
                object_uri, sha256, geom_geojson, min_lon, min_lat, max_lon, max_lat
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                asset_id,
                incident_id,
                asset_kind,
                sensor,
                acquired_at,
                gsd_m,
                cloud_pct,
                object_uri,
                sha256,
                geom_str,
                bbox[0],
                bbox[1],
                bbox[2],
                bbox[3],
            ),
        )
        tx.execute(
            """
            INSERT OR IGNORE INTO revision_assets (revision_id, asset_id, content_hash)
            VALUES (?, ?, ?)
            """,
            (revision_id, asset_id, sha256),
        )
        count += 1

    terrain = manifest.get("terrain") or {}
    if isinstance(terrain.get("glb"), dict):
        _insert(
            f"{incident_id}-terrain-glb",
            "glb",
            "DEM Terrain Mesh",
            snapshot_at,
            None,
            None,
            terrain["glb"]["url"],
            terrain["glb"]["sha256"],
            aoi_geojson_str,
            aoi_bbox,
        )
    if isinstance(terrain.get("grid"), dict):
        _insert(
            f"{incident_id}-terrain-grid",
            "grid",
            "DEM Elevation Grid",
            snapshot_at,
            None,
            None,
            terrain["grid"]["url"],
            terrain["grid"]["sha256"],
            aoi_geojson_str,
            aoi_bbox,
        )
    if isinstance(terrain.get("metadata"), dict):
        _insert(
            f"{incident_id}-terrain-dem",
            "dem",
            "DEM Terrain Metadata",
            snapshot_at,
            None,
            None,
            terrain["metadata"]["url"],
            terrain["metadata"]["sha256"],
            aoi_geojson_str,
            aoi_bbox,
        )

    def _bounds_and_geom(web: dict[str, Any]) -> tuple[tuple[float, float, float, float], str]:
        bounds = web.get("latLngBounds")
        if (
            isinstance(bounds, list)
            and len(bounds) == 2
            and isinstance(bounds[0], list)
            and isinstance(bounds[1], list)
        ):
            south, west = float(bounds[0][0]), float(bounds[0][1])
            north, east = float(bounds[1][0]), float(bounds[1][1])
            return (
                (west, south, east, north),
                json.dumps(
                    _polygon_geojson_from_ring(
                        [(west, south), (east, south), (east, north), (west, north)]
                    ),
                    separators=(",", ":"),
                ),
            )
        return aoi_bbox, aoi_geojson_str

    if imagery_meta:
        for layer in imagery_meta.get("layers", []):
            kind = layer.get("kind")
            asset_kind = "sar" if kind == "sar" else "optical"
            layer_name = layer.get("name")
            sensor = layer_name[1] if isinstance(layer_name, list) and len(layer_name) > 1 else layer.get("id", "EO")
            for part in layer.get("parts", []):
                web = part.get("web") or {}
                terrain_info = part.get("terrain") or {}
                bbox, geom_str = _bounds_and_geom(web)
                rel_url = web.get("url") or terrain_info.get("url") or ""
                sha = web.get("sha256") or terrain_info.get("sha256") or ""
                if not rel_url or not sha:
                    continue
                _insert(
                    f"{incident_id}-{part['id']}",
                    asset_kind,
                    str(part.get("source") or sensor),
                    str(part.get("acquired") or snapshot_at),
                    part.get("gsdM"),
                    part.get("cloudPercent"),
                    f"/api/v1/incidents/{incident_id}/assets/scenarios/che-tao/imagery/{rel_url}",
                    sha,
                    geom_str,
                    bbox,
                )
            modes = layer.get("modes")
            if isinstance(modes, dict):
                for mode_key, mode_info in modes.items():
                    if not isinstance(mode_info, dict):
                        continue
                    web = mode_info.get("web") or {}
                    terrain_info = mode_info.get("terrain") or {}
                    bbox, geom_str = _bounds_and_geom(web)
                    rel_url = web.get("url") or terrain_info.get("url") or ""
                    sha = web.get("sha256") or terrain_info.get("sha256") or ""
                    if not rel_url or not sha:
                        continue
                    _insert(
                        f"{incident_id}-{layer['id']}-{mode_key}",
                        asset_kind,
                        str(layer.get("source") or layer.get("sensor") or sensor),
                        str(layer.get("acquired") or snapshot_at),
                        layer.get("pixelM"),
                        None,
                        f"/api/v1/incidents/{incident_id}/assets/scenarios/che-tao/imagery/{rel_url}",
                        sha,
                        geom_str,
                        bbox,
                    )
    return count


def _validate_incident_id_slug(incident_id: str) -> str:
    if (
        not isinstance(incident_id, str)
        or not incident_id
        or incident_id in (".", "..")
        or any(ch in incident_id for ch in ("/", "\\", "\x00"))
        or any(ch.isspace() for ch in incident_id)
    ):
        raise ValueError(f"Invalid incident_id: {incident_id!r}")
    return incident_id


def seed_local_workspace(
    settings: ApiSettings,
    *,
    scenario_public_dir: Path | None = None,
    incident_id: str = "inc-che-tao",
) -> dict[str, Any]:
    if settings.env == "production":
        raise RuntimeError("Refusing to seed local workspace in production environment")

    _validate_incident_id_slug(incident_id)
    is_default_incident = incident_id == "inc-che-tao"
    storage_prefix = "che-tao" if is_default_incident else f"che-tao-{incident_id}"
    id_prefix = "" if is_default_incident else f"{incident_id}-"

    public_dir = (
        _DEFAULT_SCENARIO_PUBLIC_DIR if scenario_public_dir is None else Path(scenario_public_dir)
    )
    manifest_src = public_dir / "scenarios" / "che-tao" / "v0.3" / "manifest.json"
    incident_src = public_dir / "scenarios" / "che-tao" / "v0.3" / "incident.json"
    if not manifest_src.is_file() or not incident_src.is_file():
        raise FileNotFoundError(f"Prepared che-tao scenario not found under {public_dir}")

    geo_root = settings.media_root.resolve() / "geo"
    geo_prefix_dir = geo_root / storage_prefix
    source_files: list[tuple[Path, Path]] = []
    for subdir in ("terrain", "scenarios/che-tao"):
        src_root = public_dir / Path(*subdir.split("/"))
        if not src_root.is_dir():
            continue
        for src_file in sorted(src_root.rglob("*")):
            if not src_file.is_file():
                continue
            rel = src_file.relative_to(public_dir)
            source_files.append((src_file, rel))

    # Snapshot pre-copy digests so any mid-seed mutation of source files (TOCTOU) is caught fail-closed (R2-12).
    pre_copy_digests: dict[str, tuple[str, int]] = {
        rel.as_posix(): _sha256_and_size(src_file) for src_file, rel in source_files
    }

    # Stage ALL assets, scoped incident.json, and manifest-v1.json in a private temp directory under geo_root
    # so an interruption or validation error NEVER leaves partial/unscoped files in geo_prefix_dir (R2-11).
    geo_root.mkdir(parents=True, exist_ok=True)
    staging_dir = Path(tempfile.mkdtemp(prefix=f".staging-{storage_prefix}-", dir=geo_root))
    storage: SqliteStorageBackend | None = None
    assets_copied = 0
    users_summary: dict[str, dict[str, Any]] = {}
    sample_invite_code: str | None = None
    eo_count = 0

    try:
        override_digests: dict[str, tuple[str, int]] = {}
        staged_files: list[tuple[Path, Path]] = []
        for src_file, rel in source_files:
            staged_dest = staging_dir / rel
            written_hash, written_size, _ = _copy_file_atomic(src_file, staged_dest)
            # Re-verify written bytes on disk match the pre-copy source snapshot (fail closed on TOCTOU, R2-12).
            disk_hash, disk_size = _sha256_and_size(staged_dest)
            expected_src_hash, expected_src_size = pre_copy_digests[rel.as_posix()]
            if (
                disk_hash != written_hash
                or disk_size != written_size
                or disk_hash != expected_src_hash
                or disk_size != expected_src_size
            ):
                raise RuntimeError(
                    f"Source asset {rel.as_posix()!r} changed during seed staging "
                    f"(expected {expected_src_hash}/{expected_src_size}, staged {disk_hash}/{disk_size})."
                )
            override_digests[rel.as_posix()] = (disk_hash, disk_size)
            staged_files.append((staged_dest, rel))

        staged_manifest_path = staging_dir / "scenarios" / "che-tao" / "v0.3" / "manifest.json"
        staged_incident_path = staging_dir / "scenarios" / "che-tao" / "v0.3" / "incident.json"
        raw_manifest = json.loads(staged_manifest_path.read_text(encoding="utf-8"))
        packet = json.loads(staged_incident_path.read_text(encoding="utf-8"))
        inc_meta = packet["incident"]
        incident_code = inc_meta["id"] if is_default_incident else f"{inc_meta['id']}-{incident_id}"
        dataset_version = (
            raw_manifest["datasetVersion"]
            if is_default_incident
            else f"{raw_manifest['datasetVersion']}-{incident_id}"
        )

        if not is_default_incident:
            scoped_packet = dict(packet)
            scoped_packet["datasetVersion"] = dataset_version
            scoped_inc_meta = dict(inc_meta)
            scoped_inc_meta["id"] = incident_code
            scoped_packet["incident"] = scoped_inc_meta
            scoped_hash, scoped_size = _write_json_atomic(staged_incident_path, scoped_packet)
            override_digests["scenarios/che-tao/v0.3/incident.json"] = (scoped_hash, scoped_size)
            packet = scoped_packet
            inc_meta = scoped_inc_meta

        rewritten_manifest = _rewrite_manifest_urls(
            raw_manifest,
            incident_id=incident_id,
            geo_prefix_dir=staging_dir,
            override_digests=override_digests,
        )
        rewritten_manifest["incidentId"] = incident_code
        rewritten_manifest["datasetVersion"] = dataset_version
        manifest_object_key = f"{storage_prefix}/manifest-v1.json"
        staged_manifest_dest = staging_dir / "manifest-v1.json"
        manifest_hash, _ = _write_json_atomic(staged_manifest_dest, rewritten_manifest)

        revision_id = f"rev-{incident_id}-1"
        storage = SqliteStorageBackend(settings.sqlite_path)
        storage.migrate()

        # BE-07-01: Never overwrite an existing revision's manifest or asset files on disk when content diverges.
        with storage.read() as tx:
            existing_rev = tx.fetchone(
                "SELECT manifest_hash, manifest_object_key FROM incident_revisions WHERE id = ? AND incident_id = ?",
                (revision_id, incident_id),
            )
        if existing_rev is not None:
            existing_manifest_hash = str(existing_rev["manifest_hash"])
            if existing_manifest_hash != manifest_hash:
                raise RuntimeError(
                    f"Refusing to overwrite existing revision {revision_id!r}: manifest hash mismatch "
                    f"(db={existing_manifest_hash}, candidate={manifest_hash}). "
                    "Create a new revision or reset the development database."
                )
            for _, rel in staged_files:
                dest_file = geo_prefix_dir / rel
                if dest_file.is_file():
                    expected_hash = override_digests[rel.as_posix()][0]
                    disk_hash, _ = _sha256_and_size(dest_file)
                    if disk_hash != expected_hash:
                        raise RuntimeError(
                            f"Refusing to overwrite existing revision {revision_id!r} asset {rel.as_posix()!r}: "
                            f"hash mismatch (disk={disk_hash}, candidate={expected_hash})."
                        )
            manifest_disk_check = geo_prefix_dir / "manifest-v1.json"
            if manifest_disk_check.is_file():
                disk_manifest_hash, _ = _sha256_and_size(manifest_disk_check)
                if disk_manifest_hash != manifest_hash:
                    raise RuntimeError(
                        f"Refusing to overwrite existing revision {revision_id!r} manifest on disk: "
                        f"hash mismatch (disk={disk_manifest_hash}, db={manifest_hash})."
                    )

        crs = packet["crs"]
        transformer = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)

        def _to_lon_lat(pt: dict[str, Any]) -> tuple[float, float]:
            lon, lat = transformer.transform(float(pt["x"]), float(pt["y"]))
            return float(lon), float(lat)

        aoi_coords = [_to_lon_lat(p) for p in packet["aoi"]["points"]]
        aoi_bbox = _bbox_from_coords(aoi_coords)
        aoi_geojson_str = json.dumps(_polygon_geojson_from_ring(aoi_coords), separators=(",", ":"))

        triggered_at = inc_meta["triggeredAt"]
        snapshot_at = rewritten_manifest["snapshotAt"]
        snapshot_at_utc = normalize_utc_iso(snapshot_at, "snapshotAt")
        team_id = "team-ch05"
        now_iso = format_utc(utc_now())

        imagery_path = staging_dir / "scenarios" / "che-tao" / "imagery" / "imagery.json"
        imagery_meta = (
            json.loads(imagery_path.read_text(encoding="utf-8")) if imagery_path.is_file() else None
        )

        local_network_path = staging_dir / "scenarios" / "che-tao" / "local-network.json"
        local_network_meta = (
            json.loads(local_network_path.read_text(encoding="utf-8"))
            if local_network_path.is_file()
            else None
        )

        presence_path = staging_dir / "scenarios" / "che-tao" / "resident-presence.json"
        presence_meta = (
            json.loads(presence_path.read_text(encoding="utf-8"))
            if presence_path.is_file()
            else None
        )

        with storage.write() as tx:
            tx.execute(
                """
                INSERT OR IGNORE INTO incidents (
                    id, code, title_i18n, data_kind, default_crs, hazard_revision,
                    aoi_geojson, triggered_at, created_at
                )
                VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
                """,
                (
                    incident_id,
                    incident_code,
                    json.dumps(inc_meta["title"], ensure_ascii=False),
                    packet.get("dataKind", "synthetic"),
                    crs,
                    aoi_geojson_str,
                    triggered_at,
                    now_iso,
                ),
            )
            tx.execute(
                """
                INSERT OR IGNORE INTO incident_revisions (
                    id, incident_id, version_no, dataset_version, review_status,
                    snapshot_at, manifest_hash, manifest_object_key, hazard_revision
                )
                VALUES (?, ?, 1, ?, ?, ?, ?, ?, 1)
                """,
                (
                    revision_id,
                    incident_id,
                    dataset_version,
                    rewritten_manifest.get("reviewStatus", "draft"),
                    snapshot_at,
                    manifest_hash,
                    manifest_object_key,
                ),
            )

            road_net = rewritten_manifest.get("roadNetwork")
            if isinstance(road_net, dict) and road_net.get("sha256"):
                tx.execute(
                    """
                    INSERT OR IGNORE INTO revision_networks (
                        revision_id, network_version, network_object_key, content_hash
                    )
                    VALUES (?, 'local-network-v1', ?, ?)
                    """,
                    (
                        revision_id,
                        f"{storage_prefix}/scenarios/che-tao/local-network.json",
                        road_net["sha256"],
                    ),
                )

            eo_count = _seed_eo_assets(
                tx,
                incident_id=incident_id,
                revision_id=revision_id,
                manifest=rewritten_manifest,
                imagery_meta=imagery_meta,
                aoi_geojson_str=aoi_geojson_str,
                aoi_bbox=aoi_bbox,
                snapshot_at=snapshot_at,
            )

            for comm in packet.get("communities", []):
                lon, lat = _to_lon_lat(comm["projected"])
                tx.execute(
                    """
                    INSERT OR IGNORE INTO communities (
                        id, incident_id, code, name, commune, population, households, geom_geojson
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"{id_prefix}{comm['id']}",
                        incident_id,
                        comm["id"],
                        comm["name"],
                        comm.get("commune"),
                        int(comm.get("pop", 0)),
                        int(comm.get("hh", 0)),
                        json.dumps({"type": "Point", "coordinates": [lon, lat]}),
                    ),
                )

            if isinstance(presence_meta, dict):
                for cluster in presence_meta.get("clusters", []):
                    if not isinstance(cluster, dict) or not cluster.get("id"):
                        continue
                    lon_val = cluster.get("longitude")
                    lat_val = cluster.get("latitude")
                    if not isinstance(lon_val, (int, float)) or not isinstance(lat_val, (int, float)):
                        continue
                    need_val = cluster.get("need")
                    need_json = json.dumps(need_val, ensure_ascii=False) if isinstance(need_val, list) else "[]"
                    tx.execute(
                        """
                        INSERT OR IGNORE INTO presence_clusters (
                            id, incident_id, name_i18n, households, people, devices,
                            need_i18n, geom_geojson, last_seen_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            f"{id_prefix}{cluster['id']}",
                            incident_id,
                            json.dumps(cluster.get("name", [cluster["id"], cluster["id"]]), ensure_ascii=False),
                            int(cluster.get("households", 0)),
                            int(cluster.get("people", 0)),
                            int(cluster.get("devices", 0)),
                            need_json,
                            json.dumps({"type": "Point", "coordinates": [float(lon_val), float(lat_val)]}),
                            str(cluster.get("lastSeenAt") or snapshot_at_utc),
                        ),
                    )

            for site in packet.get("responseSites", []):
                lon, lat = _to_lon_lat(site["projected"])
                tx.execute(
                    """
                    INSERT OR IGNORE INTO response_sites (
                        id, incident_id, kind, name_i18n, assessment, geom_geojson, observed_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"{id_prefix}{site['id']}",
                        incident_id,
                        site["kind"],
                        json.dumps(site["name"], ensure_ascii=False),
                        site.get("assessment", "candidate"),
                        json.dumps({"type": "Point", "coordinates": [lon, lat]}),
                        site.get("observedAt", snapshot_at),
                    ),
                )

            for road in packet.get("roads", []):
                scoped_road_id = f"{id_prefix}{road['id']}"
                coords = [_to_lon_lat(p) for p in road["points"]]
                min_lon, min_lat, max_lon, max_lat = _bbox_from_coords(coords)
                length_m = float(road.get("len", 0.0)) * 1000.0
                tx.execute(
                    """
                    INSERT OR IGNORE INTO road_segments (
                        id, incident_id, network_version, code, name_i18n, road_class,
                        length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
                    )
                    VALUES (?, ?, 'local-network-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        scoped_road_id,
                        incident_id,
                        road["id"],
                        json.dumps(road["name"], ensure_ascii=False),
                        road["cls"],
                        length_m,
                        json.dumps(
                            {"type": "LineString", "coordinates": [[lon, lat] for lon, lat in coords]},
                            separators=(",", ":"),
                        ),
                        min_lon,
                        min_lat,
                        max_lon,
                        max_lat,
                    ),
                )
                status = road.get("status", "uncertain")
                passable = "4x4" if status == "open" else ("none" if status == "blocked" else "foot")
                note_val = road.get("note")
                note_str = json.dumps(note_val, ensure_ascii=False) if note_val is not None else None
                tx.execute(
                    """
                    INSERT OR IGNORE INTO road_assessments (
                        id, road_id, revision_id, status, vehicle_passable,
                        source_kind, observed_at, reviewer_id, note
                    )
                    VALUES (?, ?, ?, ?, ?, 'prepared', ?, NULL, ?)
                    """,
                    (
                        f"ra-{incident_id}-{road['id']}-v1",
                        scoped_road_id,
                        revision_id,
                        status,
                        passable,
                        snapshot_at_utc,
                        note_str,
                    ),
                )

            if isinstance(local_network_meta, dict):
                for road in local_network_meta.get("roads", []):
                    pts = road.get("points")
                    if not isinstance(pts, list) or len(pts) < 2:
                        continue
                    scoped_road_id = f"{id_prefix}{road['id']}"
                    coords = [_to_lon_lat(p) for p in pts]
                    min_lon, min_lat, max_lon, max_lat = _bbox_from_coords(coords)
                    length_m = float(road.get("len", 0.0)) * 1000.0
                    road_cls = road.get("cls", "secondary")
                    if road_cls not in ("primary", "secondary", "track"):
                        road_cls = "secondary"
                    tx.execute(
                        """
                        INSERT OR IGNORE INTO road_segments (
                            id, incident_id, network_version, code, name_i18n, road_class,
                            length_m, geom_geojson, min_lon, min_lat, max_lon, max_lat
                        )
                        VALUES (?, ?, 'local-network-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            scoped_road_id,
                            incident_id,
                            road["id"],
                            json.dumps(road.get("name", [road["id"], road["id"]]), ensure_ascii=False),
                            road_cls,
                            length_m,
                            json.dumps(
                                {"type": "LineString", "coordinates": [[lon, lat] for lon, lat in coords]},
                                separators=(",", ":"),
                            ),
                            min_lon,
                            min_lat,
                            max_lon,
                            max_lat,
                        ),
                    )
                    status = road.get("status", "uncertain")
                    if status not in ("open", "blocked", "uncertain"):
                        status = "uncertain"
                    passable = "4x4" if status == "open" else ("none" if status == "blocked" else "foot")
                    note_val = road.get("note")
                    note_str = json.dumps(note_val, ensure_ascii=False) if note_val is not None else None
                    tx.execute(
                        """
                        INSERT OR IGNORE INTO road_assessments (
                            id, road_id, revision_id, status, vehicle_passable,
                            source_kind, observed_at, reviewer_id, note
                        )
                        VALUES (?, ?, ?, ?, ?, 'prepared', ?, NULL, ?)
                        """,
                        (
                            f"ra-{incident_id}-{road['id']}-v1",
                            scoped_road_id,
                            revision_id,
                            status,
                            passable,
                            snapshot_at_utc,
                            note_str,
                        ),
                    )

            for hazard in packet.get("hazards", []):
                lon, lat = _to_lon_lat(hazard["projected"])
                h_name = hazard["name"]
                display_name = h_name[1] if isinstance(h_name, list) and len(h_name) > 1 else str(h_name)
                tx.execute(
                    """
                    INSERT OR IGNORE INTO landslide_areas (
                        id, incident_id, version, name, state, part, review_status,
                        sources_json, geom_geojson, min_lon, min_lat, max_lon, max_lat, updated_at
                    )
                    VALUES (?, ?, 1, ?, 'occurred', 'undifferentiated', 'unreviewed', ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"{id_prefix}{hazard['id']}",
                        incident_id,
                        display_name,
                        json.dumps(hazard.get("src", []), ensure_ascii=False),
                        json.dumps({"type": "Point", "coordinates": [lon, lat]}),
                        lon,
                        lat,
                        lon,
                        lat,
                        snapshot_at,
                    ),
                )

            tx.execute(
                "INSERT OR IGNORE INTO rescue_teams (id, code, readiness) VALUES (?, 'CH-05', 'ready')",
                (team_id,),
            )

            shared_env_pw = os.environ.get("DEAR_SEED_PASSWORD")
            for email, full_name, is_admin, role, role_env_key in _SEED_ACCOUNTS:
                existing = tx.fetchone("SELECT id FROM users WHERE email = ?", (email,))
                if existing is not None:
                    user_id = existing["id"]
                    users_summary[email] = {
                        "id": user_id,
                        "role": role,
                        "created": False,
                    }
                else:
                    password = (
                        os.environ.get(role_env_key)
                        or shared_env_pw
                        or secrets.token_urlsafe(16)
                    )
                    user_id = f"usr-{role}-{uuid4().hex[:8]}"
                    tx.execute(
                        """
                        INSERT INTO users (
                            id, email, full_name, password_hash, is_admin, account_status, created_at
                        )
                        VALUES (?, ?, ?, ?, ?, 'active', ?)
                        """,
                        (
                            user_id,
                            email,
                            full_name,
                            hash_password(password),
                            1 if is_admin else 0,
                            now_iso,
                        ),
                    )
                    users_summary[email] = {
                        "id": user_id,
                        "role": role,
                        "created": True,
                        "password": password,
                    }

                tx.execute(
                    "INSERT OR IGNORE INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, ?)",
                    (incident_id, user_id, role),
                )
                if role == "rescue_team":
                    tx.execute(
                        "INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES (?, ?)",
                        (team_id, user_id),
                    )

            existing_invite = tx.fetchone(
                """
                SELECT code FROM incident_invites
                WHERE incident_id = ? AND revoked_at IS NULL
                ORDER BY created_at ASC
                LIMIT 1
                """,
                (incident_id,),
            )
            if existing_invite is not None:
                sample_invite_code = existing_invite["code"]
            else:
                coord_id = users_summary["coord@dear.local"]["id"]
                sample_invite_code = generate_invite_code()
                tx.execute(
                    """
                    INSERT OR IGNORE INTO incident_invites (
                        id, incident_id, code, role, created_by, expires_at, revoked_at,
                        max_uses, used_count, created_at
                    )
                    VALUES (?, ?, ?, 'resident', ?, NULL, NULL, NULL, 0, ?)
                    """,
                    (f"inv-{uuid4().hex}", incident_id, sample_invite_code, coord_id, now_iso),
                )

        # Atomically publish the verified staged directory only after the DB transaction commits (R2-11).
        if existing_rev is None:
            orphan_backup: Path | None = None
            if geo_prefix_dir.exists():
                orphan_backup = geo_root / f".orphan-{storage_prefix}-{uuid4().hex[:8]}"
                os.replace(geo_prefix_dir, orphan_backup)
            try:
                os.replace(staging_dir, geo_prefix_dir)
                assets_copied = len(staged_files)
            except Exception:
                if orphan_backup is not None and orphan_backup.exists() and not geo_prefix_dir.exists():
                    os.replace(orphan_backup, geo_prefix_dir)
                raise
            finally:
                if orphan_backup is not None and orphan_backup.exists():
                    shutil.rmtree(orphan_backup, ignore_errors=True)
        else:
            for staged_file, rel in staged_files:
                _, _, copied = _copy_file_atomic(staged_file, geo_prefix_dir / rel)
                if copied:
                    assets_copied += 1
            manifest_dest = geo_prefix_dir / "manifest-v1.json"
            if not manifest_dest.is_file() or _sha256_and_size(manifest_dest)[0] != manifest_hash:
                _copy_file_atomic(staged_manifest_dest, manifest_dest)
    finally:
        if storage is not None:
            storage.close()
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)

    return {
        "incidentId": incident_id,
        "incidentCode": incident_code,
        "revisionId": revision_id,
        "datasetVersion": dataset_version,
        "teamId": team_id,
        "teamCode": "CH-05",
        "assetsCopied": assets_copied,
        "eoAssets": eo_count,
        "inviteCode": sample_invite_code,
        "users": users_summary,
    }


def _cmd_migrate(settings: ApiSettings, _: argparse.Namespace) -> None:
    storage = SqliteStorageBackend(settings.sqlite_path)
    try:
        storage.migrate()
    finally:
        storage.close()
    print(f"Migrated {settings.sqlite_path}")


def _cmd_seed(settings: ApiSettings, args: argparse.Namespace) -> None:
    summary = seed_local_workspace(
        settings,
        scenario_public_dir=Path(args.scenario_dir) if args.scenario_dir else None,
        incident_id=args.incident_id,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))


def _cmd_create_user(settings: ApiSettings, args: argparse.Namespace) -> None:
    if bool(args.incident_id) != bool(args.role):
        raise SystemExit("--incident-id and --role must be provided together")
    if args.role is not None and args.role not in VALID_ROLES:
        raise SystemExit(f"Invalid role {args.role!r}; expected one of {sorted(VALID_ROLES)}")

    password = args.password or (os.environ.get(args.password_env) if args.password_env else None)
    if not password:
        password = getpass.getpass("Password: ")

    storage = SqliteStorageBackend(settings.sqlite_path)
    storage.migrate()
    try:
        assigning_admin: Actor | None = None
        if args.incident_id and args.role:
            with storage.read() as tx:
                if tx.fetchone("SELECT 1 FROM incidents WHERE id = ?", (args.incident_id,)) is None:
                    raise SystemExit(f"Incident not found: {args.incident_id}")
                if args.actor_email:
                    actor_email = normalize_email(args.actor_email)
                    row = tx.fetchone(
                        """
                        SELECT id, email, full_name, is_admin, account_status
                        FROM users
                        WHERE email = ?
                        """,
                        (actor_email,),
                    )
                    if row is None or not row["is_admin"] or row["account_status"] != "active":
                        raise SystemExit(f"Actor user is not an active admin: {actor_email}")
                    assigning_admin = Actor(
                        user_id=row["id"],
                        email=row["email"],
                        full_name=row["full_name"],
                        is_admin=True,
                    )
                else:
                    row = tx.fetchone(
                        """
                        SELECT id, email, full_name
                        FROM users
                        WHERE is_admin = 1 AND account_status = 'active'
                        ORDER BY created_at ASC, id ASC
                        LIMIT 1
                        """
                    )
                    if row is not None:
                        assigning_admin = Actor(
                            user_id=row["id"],
                            email=row["email"],
                            full_name=row["full_name"],
                            is_admin=True,
                        )

        user = auth_service.admin_create_user(
            storage,
            email=args.email,
            password=password,
            full_name=args.full_name,
            is_admin=args.admin,
        )
        if args.incident_id and args.role:
            if assigning_admin is not None:
                auth_service.admin_assign_membership(
                    storage,
                    admin=assigning_admin,
                    incident_id=args.incident_id,
                    user_id=user["id"],
                    role=args.role,
                )
            else:
                now_iso = format_utc(utc_now())
                with storage.write() as tx:
                    tx.execute(
                        "INSERT INTO incident_memberships (incident_id, user_id, role) VALUES (?, ?, ?)",
                        (args.incident_id, user["id"], args.role),
                    )
                    tx.execute(
                        """
                        INSERT INTO audit_logs (id, incident_id, actor_id, action, resource_ref, created_at)
                        VALUES (?, ?, NULL, 'membership.granted', ?, ?)
                        """,
                        (
                            uuid4().hex,
                            args.incident_id,
                            f"user:{user['id']}:role:{args.role}",
                            now_iso,
                        ),
                    )
            user["assignedIncidentId"] = args.incident_id
            user["assignedRole"] = args.role
    finally:
        storage.close()
    print(json.dumps(user, ensure_ascii=False, indent=2))


def _cmd_create_invite(settings: ApiSettings, args: argparse.Namespace) -> None:
    storage = SqliteStorageBackend(settings.sqlite_path)
    storage.migrate()
    try:
        with storage.read() as tx:
            actor_email = normalize_email(args.actor_email)
            row = tx.fetchone(
                "SELECT id, email, full_name, is_admin FROM users WHERE email = ?",
                (actor_email,),
            )
            if row is None:
                raise SystemExit(f"Actor user not found: {actor_email}")
            actor = Actor(
                user_id=row["id"],
                email=row["email"],
                full_name=row["full_name"],
                is_admin=bool(row["is_admin"]),
            )
            incident_actor = resolve_incident_actor(tx, actor, args.incident_id)
        invite = auth_service.create_invite(
            storage,
            incident_actor=incident_actor,
            ttl_hours=args.ttl_hours,
            max_uses=args.max_uses,
        )
    finally:
        storage.close()
    print(json.dumps(invite, ensure_ascii=False, indent=2))


def _cmd_gen_cert(_: ApiSettings, args: argparse.Namespace) -> None:
    cert_path, key_path = generate_local_tls_cert(
        Path(args.cert),
        Path(args.key),
        extra_sans=args.san,
        validity_days=args.days,
    )
    print(f"Generated TLS certificate: {cert_path}")
    print(f"Generated TLS private key: {key_path}")


def _cmd_backup(settings: ApiSettings, args: argparse.Namespace) -> None:
    storage = SqliteStorageBackend(settings.sqlite_path)
    try:
        dest = Path(args.dest)
        storage.backup_to(dest)
    finally:
        storage.close()
    print(f"Backed up database to {dest}")


def _cmd_serve(settings: ApiSettings, args: argparse.Namespace) -> None:
    import uvicorn

    certfile = args.ssl_certfile or (str(settings.tls_certfile) if settings.tls_certfile else None)
    keyfile = args.ssl_keyfile or (str(settings.tls_keyfile) if settings.tls_keyfile else None)
    if bool(certfile) != bool(keyfile):
        raise SystemExit("Both TLS certfile and keyfile must be provided together")

    uvicorn.run(
        "services.api.app:create_app",
        factory=True,
        host=args.host,
        port=args.port,
        reload=args.reload,
        ssl_certfile=certfile,
        ssl_keyfile=keyfile,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m services.api.cli", description="DEAR API CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("migrate", help="Apply database migrations").set_defaults(func=_cmd_migrate)

    seed = sub.add_parser("seed", help="Seed local che-tao scenario and dev accounts (non-production only)")
    seed.add_argument("--scenario-dir", default=None, help="Path to DEM_to_3D/viewer/public")
    seed.add_argument("--incident-id", default="inc-che-tao")
    seed.set_defaults(func=_cmd_seed)

    cu = sub.add_parser("create-user", help="Create a user account")
    cu.add_argument("--email", required=True)
    cu.add_argument("--full-name", required=True)
    cu.add_argument("--password", default=None)
    cu.add_argument("--password-env", default=None)
    cu.add_argument("--admin", action="store_true")
    cu.add_argument("--incident-id", default=None)
    cu.add_argument("--role", default=None)
    cu.add_argument("--actor-email", default=None)
    cu.set_defaults(func=_cmd_create_user)

    ci = sub.add_parser("create-invite", help="Create a resident invite code")
    ci.add_argument("--incident-id", required=True)
    ci.add_argument("--actor-email", default="coord@dear.local")
    ci.add_argument("--ttl-hours", type=int, default=24)
    ci.add_argument("--max-uses", type=int, default=None)
    ci.set_defaults(func=_cmd_create_invite)

    gc = sub.add_parser("gen-cert", help="Generate self-signed local TLS SAN certificate")
    gc.add_argument("--cert", default="data/tls/cert.pem")
    gc.add_argument("--key", default="data/tls/key.pem")
    gc.add_argument("--san", action="append", default=[])
    gc.add_argument("--days", type=int, default=365)
    gc.set_defaults(func=_cmd_gen_cert)

    bk = sub.add_parser("backup", help="Create a consistent SQLite online backup")
    bk.add_argument("--dest", required=True)
    bk.set_defaults(func=_cmd_backup)

    sv = sub.add_parser("serve", help="Run the DEAR API server via uvicorn")
    sv.add_argument("--host", default="0.0.0.0")
    sv.add_argument("--port", type=int, default=8000)
    sv.add_argument("--reload", action="store_true")
    sv.add_argument("--ssl-certfile", default=None)
    sv.add_argument("--ssl-keyfile", default=None)
    sv.set_defaults(func=_cmd_serve)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    settings = load_settings()
    args.func(settings, args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
