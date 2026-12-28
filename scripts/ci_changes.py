"""Change detection and required-job planning for DEAR CI."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

from scripts.ci_manifest import VALID_MODES, active_static_shards

PLACEHOLDER_STATIC_MATRIX = [
    {"id": "none", "needs_node": False, "needs_prepared_public": False}
]


def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    norm = pattern.replace("\\", "/")
    out: list[str] = ["^"]
    i = 0
    n = len(norm)
    while i < n:
        if norm[i : i + 3] == "**/":
            out.append("(?:.*/)?")
            i += 3
        elif norm[i : i + 2] == "**":
            out.append(".*")
            i += 2
        elif norm[i] == "*":
            out.append("[^/]*")
            i += 1
        elif norm[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(norm[i]))
            i += 1
    out.append("$")
    return re.compile("".join(out))


def matches_any_glob(rel_path: str, patterns: list[str]) -> bool:
    norm = rel_path.replace("\\", "/").lstrip("./")
    return any(_glob_to_regex(pat).match(norm) for pat in patterns)


def _git_changed_files(
    repo_root: Path, base_sha: str | None, head_sha: str | None
) -> tuple[list[str] | None, str]:
    if not base_sha or set(base_sha) == {"0"}:
        return None, "missing_or_zero_base_sha"
    head = head_sha or "HEAD"
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", f"{base_sha}..{head}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        return None, f"git_diff_failed(rc={proc.returncode})"
    files = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    return files, "git_diff"


def detect_changes(
    repo_root: Path,
    manifest: dict[str, Any],
    *,
    event_name: str,
    mode: str,
    base_sha: str | None = None,
    head_sha: str | None = None,
    changed_files: list[str] | None = None,
) -> dict[str, Any]:
    if mode not in VALID_MODES:
        raise ValueError(f"Unsupported CI mode {mode!r}; expected one of {VALID_MODES}")

    rules = manifest.get("change_rules", {})
    force_all = event_name in ("schedule", "workflow_call", "workflow_dispatch") or mode in (
        "extended",
        "full",
        "release",
    )

    reason = f"event={event_name},mode={mode}"
    resolved_files: list[str] = []
    all_changed = False

    if force_all:
        all_changed = True
    elif changed_files is not None:
        resolved_files = [f.replace("\\", "/") for f in changed_files]
        reason = "explicit_changed_files"
    else:
        diff_files, diff_reason = _git_changed_files(repo_root, base_sha, head_sha)
        reason = diff_reason
        if diff_files is None:
            all_changed = True
        else:
            resolved_files = diff_files

    flags = {
        "ci_infra": False,
        "frontend": False,
        "terrain_tools": False,
        "media_e2e": False,
        "extended_e2e": False,
    }

    if all_changed:
        flags["frontend"] = True
        flags["terrain_tools"] = True
        flags["media_e2e"] = mode in ("full", "release")
        flags["extended_e2e"] = mode in ("extended", "full", "release")
    else:
        for flag_name, patterns in rules.items():
            if flag_name in flags and any(matches_any_glob(f, patterns) for f in resolved_files):
                flags[flag_name] = True
        if flags["ci_infra"]:
            flags["frontend"] = True
            flags["terrain_tools"] = True

    run_frontend = flags["frontend"]
    run_terrain_tools = flags["terrain_tools"]
    run_e2e_vite = run_frontend
    run_e2e_media = run_frontend and (mode in ("full", "release") or flags["media_e2e"])

    static_shards = (
        active_static_shards(manifest, mode=mode, changed_flags=flags) if run_frontend else []
    )
    has_static_shards = bool(static_shards)

    required_jobs: list[str] = ["changes"]
    if run_frontend:
        required_jobs.append("frontend-checks")
        required_jobs.append("build")
        if has_static_shards:
            required_jobs.append("e2e-static")
        required_jobs.append("e2e-drill-offline")
    if run_terrain_tools:
        required_jobs.append("terrain-tools")
    if run_e2e_vite:
        required_jobs.append("e2e-vite")
    if run_e2e_media:
        required_jobs.append("e2e-media")

    return {
        "effective_mode": mode,
        "event_name": event_name,
        "all_changed": all_changed,
        "reason": reason,
        "changed_files": resolved_files,
        "flags": flags,
        "run_frontend": run_frontend,
        "run_terrain_tools": run_terrain_tools,
        "run_e2e_vite": run_e2e_vite,
        "run_e2e_media": run_e2e_media,
        "static_shards": static_shards,
        "has_static_shards": has_static_shards,
        "required_jobs": required_jobs,
    }


def write_github_outputs(plan: dict[str, Any], output_path: Path) -> None:
    matrix_payload = (
        plan["static_shards"] if plan["has_static_shards"] else PLACEHOLDER_STATIC_MATRIX
    )
    lines = [
        f"effective_mode={plan['effective_mode']}",
        f"run_frontend={'true' if plan['run_frontend'] else 'false'}",
        f"run_terrain_tools={'true' if plan['run_terrain_tools'] else 'false'}",
        f"run_e2e_vite={'true' if plan['run_e2e_vite'] else 'false'}",
        f"run_e2e_media={'true' if plan['run_e2e_media'] else 'false'}",
        f"has_static_shards={'true' if plan['has_static_shards'] else 'false'}",
        f"static_shards_json={json.dumps(matrix_payload, separators=(',', ':'))}",
        f"required_jobs_json={json.dumps(plan['required_jobs'], separators=(',', ':'))}",
    ]
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
