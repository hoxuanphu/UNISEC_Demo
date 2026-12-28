"""Canonical CI suite manifest loader, completeness validator, and case selector."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

VALID_MODES: tuple[str, ...] = ("pr", "extended", "full", "release")
VALID_RUNTIME_MODES: tuple[str, ...] = ("static", "vite", "drill", "offline")
VALID_SHARD_MODES: tuple[str, ...] = (*VALID_RUNTIME_MODES, "mixed")
TIER_ORDER: dict[str, int] = {"pr": 0, "extended": 1, "full": 2, "release": 3}

DEFAULT_MANIFEST_REL = Path("scripts") / "ci_suites.json"


def load_manifest(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"CI manifest must be a JSON object: {path}")
    return data


def _validate_mode(mode: str) -> None:
    if mode not in VALID_MODES:
        raise ValueError(f"Unsupported CI mode {mode!r}; expected one of {VALID_MODES}")


def validate_manifest(repo_root: Path, manifest_path: Path | None = None) -> list[str]:
    """Return a list of schema/completeness violations (empty list means valid)."""
    manifest_file = manifest_path or (repo_root / DEFAULT_MANIFEST_REL)
    errors: list[str] = []

    try:
        manifest = load_manifest(manifest_file)
    except Exception as exc:  # noqa: BLE001
        return [f"Cannot load manifest {manifest_file}: {exc}"]

    if manifest.get("schema_version") != 1:
        errors.append(f"Unsupported schema_version: {manifest.get('schema_version')!r}")

    if tuple(manifest.get("modes", [])) != VALID_MODES:
        errors.append(f"Manifest modes must equal {list(VALID_MODES)}")

    paths = manifest.get("paths", {})
    viewer_scripts_dir = repo_root / paths.get("viewer_scripts", "DEM_to_3D/viewer/scripts")
    terrain_tests_dir = repo_root / paths.get("terrain_tests", "DEM_to_3D/tests")

    shards = manifest.get("shards", {})
    if not isinstance(shards, dict) or not shards:
        errors.append("Manifest must define at least one shard.")
        shards = {}

    for shard_id, shard in shards.items():
        if shard.get("mode") not in VALID_SHARD_MODES:
            errors.append(f"Shard {shard_id!r} has invalid mode {shard.get('mode')!r}")

    # Validate browser_cases and excluded_browser_scripts
    seen_case_ids: set[str] = set()
    seen_case_signatures: set[tuple[str, tuple[str, ...]]] = set()
    declared_browser_scripts: set[str] = set()
    shard_case_counts: dict[str, int] = {sid: 0 for sid in shards}

    for case in manifest.get("browser_cases", []):
        cid = case.get("id")
        script = case.get("script")
        args = tuple(case.get("args", []))
        shard_id = case.get("shard")
        case_mode = case.get("mode")
        tiers = case.get("tiers", [])

        if not cid or not isinstance(cid, str):
            errors.append(f"Browser case missing valid string id: {case!r}")
        elif cid in seen_case_ids:
            errors.append(f"Duplicate browser case id: {cid!r}")
        else:
            seen_case_ids.add(cid)

        sig = (script, args)
        if sig in seen_case_signatures:
            errors.append(f"Duplicate browser case script+args: {script} {list(args)}")
        else:
            seen_case_signatures.add(sig)

        if not script or not isinstance(script, str):
            errors.append(f"Browser case {cid!r} missing valid script name")
        else:
            declared_browser_scripts.add(script)
            if not (viewer_scripts_dir / script).is_file():
                errors.append(f"Missing browser test script on disk: {script}")

        if case_mode not in VALID_RUNTIME_MODES:
            errors.append(f"Browser case {cid!r} has invalid mode {case_mode!r}")

        if shard_id not in shards:
            errors.append(f"Browser case {cid!r} references unknown shard {shard_id!r}")
        else:
            shard_case_counts[shard_id] += 1
            shard = shards[shard_id]
            shard_mode = shard.get("mode")
            if shard_mode == "mixed":
                allowed = set(shard.get("allowed_case_modes", []))
                if case_mode not in allowed:
                    errors.append(
                        f"Browser case {cid!r} mode {case_mode!r} not in shard {shard_id!r} allowed_case_modes {sorted(allowed)}"
                    )
            elif case_mode != shard_mode:
                errors.append(
                    f"Browser case {cid!r} mode {case_mode!r} does not match shard {shard_id!r} mode {shard_mode!r}"
                )

            for dep in ("needs_node", "needs_prepared_public", "needs_offline_zip"):
                if case.get(dep) and not shard.get(dep):
                    errors.append(
                        f"Browser case {cid!r} requires {dep}=true but shard {shard_id!r} has {dep}=false"
                    )

        if not tiers or any(t not in VALID_MODES for t in tiers):
            errors.append(f"Browser case {cid!r} has invalid tiers: {tiers!r}")
        else:
            # Enforce tier monotonicity: if included in an earlier tier, must be included in all later tiers.
            min_rank = min(TIER_ORDER[t] for t in tiers)
            expected_tail = [m for m in VALID_MODES if TIER_ORDER[m] >= min_rank]
            if [m for m in VALID_MODES if m in tiers] != expected_tail:
                errors.append(
                    f"Browser case {cid!r} has non-monotonic tiers {tiers!r}; expected {expected_tail!r}"
                )

    excluded_browser_scripts: set[str] = set()
    for entry in manifest.get("excluded_browser_scripts", []):
        script = entry.get("script")
        if not script or not entry.get("category") or not entry.get("reason"):
            errors.append(f"Excluded browser entry must define script, category, and reason: {entry!r}")
            continue
        if script in excluded_browser_scripts or script in declared_browser_scripts:
            errors.append(f"Duplicate declaration for browser script: {script}")
        excluded_browser_scripts.add(script)
        if not (viewer_scripts_dir / script).is_file():
            errors.append(f"Excluded browser script missing on disk: {script}")

    for shard_id, count in shard_case_counts.items():
        if count == 0:
            errors.append(f"Empty shard with zero assigned browser cases: {shard_id!r}")

    # Verify 100% disk accountability for check_*.py
    actual_browser_scripts = {p.name for p in viewer_scripts_dir.glob("check_*.py")}
    accounted_browser = declared_browser_scripts | excluded_browser_scripts
    for unlisted in sorted(actual_browser_scripts - accounted_browser):
        errors.append(f"Unlisted browser test script on disk: {unlisted}")

    # Validate terrain_tests and excluded_terrain_tests
    seen_terrain_ids: set[str] = set()
    declared_terrain_scripts: set[str] = set()
    for item in manifest.get("terrain_tests", []):
        tid = item.get("id")
        script = item.get("script")
        tiers = item.get("tiers", [])
        if not tid or tid in seen_terrain_ids:
            errors.append(f"Invalid or duplicate terrain test id: {tid!r}")
        else:
            seen_terrain_ids.add(tid)
        if not script or not (terrain_tests_dir / script).is_file():
            errors.append(f"Missing terrain test script on disk: {script!r}")
        else:
            if script in declared_terrain_scripts:
                errors.append(f"Duplicate terrain test script: {script}")
            declared_terrain_scripts.add(script)
        if not tiers or any(t not in VALID_MODES for t in tiers):
            errors.append(f"Terrain test {tid!r} has invalid tiers: {tiers!r}")
        else:
            min_rank = min(TIER_ORDER[t] for t in tiers)
            expected_tail = [m for m in VALID_MODES if TIER_ORDER[m] >= min_rank]
            if [m for m in VALID_MODES if m in tiers] != expected_tail:
                errors.append(
                    f"Terrain test {tid!r} has non-monotonic tiers {tiers!r}; expected {expected_tail!r}"
                )

    excluded_terrain_scripts: set[str] = set()
    for entry in manifest.get("excluded_terrain_tests", []):
        script = entry.get("script")
        if not script or not entry.get("category") or not entry.get("reason"):
            errors.append(f"Excluded terrain entry must define script, category, and reason: {entry!r}")
            continue
        if script in excluded_terrain_scripts or script in declared_terrain_scripts:
            errors.append(f"Duplicate declaration for terrain test: {script}")
        excluded_terrain_scripts.add(script)
        if not (terrain_tests_dir / script).is_file():
            errors.append(f"Excluded terrain test missing on disk: {script}")

    actual_terrain_scripts = {p.name for p in terrain_tests_dir.glob("test_*.py")}
    accounted_terrain = declared_terrain_scripts | excluded_terrain_scripts
    for unlisted in sorted(actual_terrain_scripts - accounted_terrain):
        errors.append(f"Unlisted terrain test script on disk: {unlisted}")

    return errors


def _matches_only(case: dict[str, Any], only: list[str] | None) -> bool:
    if not only:
        return True
    targets = {item.removesuffix(".py") for item in only}
    return case["id"] in targets or case["script"].removesuffix(".py") in targets


def select_browser_cases(
    manifest: dict[str, Any],
    *,
    mode: str,
    shard: str | None = None,
    only: list[str] | None = None,
    changed_flags: dict[str, bool] | None = None,
) -> list[dict[str, Any]]:
    _validate_mode(mode)
    flags = changed_flags or {}
    if shard is not None and shard not in manifest.get("shards", {}):
        raise ValueError(f"Unknown shard: {shard!r}")

    selected: list[dict[str, Any]] = []
    for case in manifest.get("browser_cases", []):
        if shard is not None and case["shard"] != shard:
            continue
        if not _matches_only(case, only):
            continue
        in_tier = mode in case.get("tiers", [])
        cond_flag = case.get("conditional_flag")
        promoted = bool(cond_flag and flags.get(cond_flag, False))
        if in_tier or promoted or (only is not None):
            selected.append(case)
    return selected


def select_terrain_tests(
    manifest: dict[str, Any],
    *,
    mode: str,
    only: list[str] | None = None,
) -> list[dict[str, Any]]:
    _validate_mode(mode)
    selected: list[dict[str, Any]] = []
    for item in manifest.get("terrain_tests", []):
        if not _matches_only(item, only):
            continue
        if mode in item.get("tiers", []) or (only is not None):
            selected.append(item)
    return selected


def active_static_shards(
    manifest: dict[str, Any],
    *,
    mode: str,
    changed_flags: dict[str, bool] | None = None,
) -> list[dict[str, Any]]:
    _validate_mode(mode)
    shards = manifest.get("shards", {})
    result: list[dict[str, Any]] = []
    for shard_id, cfg in shards.items():
        if cfg.get("kind") != "static_matrix":
            continue
        cases = select_browser_cases(
            manifest,
            mode=mode,
            shard=shard_id,
            changed_flags=changed_flags,
        )
        if not cases:
            continue
        result.append(
            {
                "id": shard_id,
                "needs_node": any(c.get("needs_node", False) for c in cases),
                "needs_prepared_public": any(c.get("needs_prepared_public", False) for c in cases),
            }
        )
    return result
