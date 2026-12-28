# DEAR CI/CD Refactor & Unified Test Runner (T12.6) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor DEAR's GitHub Actions workflow (`dear-web.yml`) and add a cross-platform Python CI runner (`scripts/ci.py`) backed by a single suite manifest (`scripts/ci_suites.json`), composite actions, sharded E2E execution, `nightly.yml` via `workflow_call`, structured JSON reporting, and a strict `quality-gate` before starting T13 Backend/DB work.

**Architecture:** All test inventory, runtime dependencies, sharding, and execution tiers (`pr`, `extended`, `full`, `release`) live in `scripts/ci_suites.json` and are validated by `scripts/ci_manifest.py`. `scripts/ci.py` orchestrates local (Windows/Linux) and GitHub Actions execution using modular helpers (`ci_changes.py`, `ci_reporting.py`), while `.github/workflows/dear-web.yml` builds once, fans out E2E shards in parallel via `.github/actions/setup-*`, and enforces strict `quality-gate` verification. `.github/workflows/nightly.yml` triggers `dear-web.yml` via `workflow_call` with `mode: full`.

**Tech Stack:** Python 3.12+ (stdlib `unittest`, `json`, `argparse`, `subprocess`, `http.server`, `socket`, `fnmatch`), Node 22 (`.nvmrc`), Vite, Vitest, Playwright 1.63.0 (Chromium), GitHub Actions (`ubuntu-24.04`, `actions/checkout@v7`, `actions/setup-node@v7`, `actions/setup-python@v7`, `actions/cache@v4`, `actions/upload-artifact@v4`, `actions/download-artifact@v4`).

**Spec:** [docs/superpowers/specs/2026-12-28-ci-pipeline-refactor-design.md](../specs/2026-12-28-ci-pipeline-refactor-design.md) and [docs/architecture/architecture-blueprint.md](../../architecture/architecture-blueprint.md) (Sections 7–8).

## Global Constraints

- **Preserve repository layout (skip T12.5):** Keep Frontend at `DEM_to_3D/viewer/`, GIS tools/tests at `DEM_to_3D/tools/` & `DEM_to_3D/tests/`; do not break Vercel (`Root Directory: DEM_to_3D/viewer`), `package_workspace.py`, or `serve_workspace.py --drill`.
- **Keep workflow filename:** Upgrade `.github/workflows/dear-web.yml` in place; add `.github/workflows/nightly.yml` calling `dear-web.yml` via `workflow_call` (no concurrency block in caller).
- **Zero unverified skips & zero security downgrades:** Keep `npm audit --audit-level=moderate` blocking on vulnerabilities; remove top-level `paths:` from `on.pull_request`/`on.push`; `quality-gate` must fail on unexpected `skipped`, missing reports, empty shards, `failed`, or `flaky` (strict Option A policy).
- **100% file accountability:** Every `DEM_to_3D/viewer/scripts/check_*.py` (84 files) and `DEM_to_3D/tests/test_*.py` (12 files) must be explicitly declared in `scripts/ci_suites.json` (either as an active case or in `excluded_*` with an explicit category and reason).
- **No runtime/test artifacts in Git:** `artifacts/` and `data/` must be ignored in `.gitignore`; temporary browser captures never land in `src/` or `docs/`.
- **Stdlib-only CI runner:** `scripts/ci*.py` and `scripts/tests/test_ci*.py` use Python 3.12 stdlib only (no third-party packages required to run `validate-suites`, `changes`, `quality-gate`, or runner unit tests; YAML checks use a lightweight parser or optional `PyYAML` check with stdlib fallback).

## Review Focus

1. **Shallow clone, new-branch (`0000...`), or force-push in `ci_changes.py`:** Missing or unreachable base SHA must never silently return empty changed files and skip CI; it must fail-safe to enabling all required subsystems. *(Pinned in Task 3)*
2. **`npm audit --audit-level=moderate --json` error discrimination:** Registry outages (`ENOTFOUND`, `EAI_AGAIN`, `E5xx`, missing `metadata.vulnerabilities`) retry up to 2 times as `infra`; any real moderate+ vulnerability fails immediately on attempt 1 with `failure_class: "functional"` and 0 retries. *(Pinned in Task 3)*
3. **Strict `quality-gate` against unexpected `skipped`, missing shard reports, or partial runs:** If `changes` marks `frontend` required, any required shard returning `skipped`, missing its JSON file, executing 0 cases, or missing a declared required case must fail `quality-gate` with exit code 1. *(Pinned in Task 3)*
4. **Windows/Linux server teardown & artifact hygiene:** Starting static HTTP or Vite servers in `scripts/ci.py` must allocate a free loopback port, cleanly terminate the entire process tree in `finally:` on failure/timeout (no lingering processes on Windows), and direct `--captures` / logs exclusively under `artifacts/`. *(Pinned in Task 3)*
5. **`flaky` vs `infra_retry` classification under strict Nightly policy:** Passing on attempt 2 after an `infra` error sets `infra_retries=1, flaky=False` (passes `quality-gate`); passing on attempt 2 after a `functional` error sets `flaky=True` and causes `quality-gate` to exit 1 while separating `failed` and `flaky` counts in the summary. *(Pinned in Tasks 3 & 6)*

---

## File Structure Overview

- **Root hygiene:** `.gitignore` (add `artifacts/`, `data/`).
- **CI runner & manifest (`scripts/`):**
  - `scripts/ci_suites.json`: canonical manifest for all 96 scripts + shards + change rules + tiers.
  - `scripts/ci_manifest.py`: manifest loading, completeness/consistency validation, case filtering.
  - `scripts/ci_changes.py`: git diff change detection with fail-safe fallback and required-job planning.
  - `scripts/ci_reporting.py`: structured per-case JSON result model, failure classification, report aggregation, `quality-gate` evaluation, Markdown Step Summary formatter.
  - `scripts/ci.py`: unified CLI (`validate-suites`, `changes`, `frontend`, `build`, `terrain-tools`, `e2e`, `quality-gate`, `all`) and cross-platform server lifecycle management.
  - `scripts/tests/test_ci_manifest.py`, `scripts/tests/test_ci.py`, `scripts/tests/test_ci_workflows.py`: stdlib `unittest` suites locking every invariant.
- **GitHub Actions (`.github/`):**
  - `.github/actions/setup-node/action.yml`, `.github/actions/setup-python/action.yml`, `.github/actions/setup-playwright/action.yml`.
  - `.github/workflows/dear-web.yml`, `.github/workflows/nightly.yml`.
- **Docs:** `docs/superpowers/specs/2026-12-28-ci-pipeline-refactor-design.md`, `docs/quality/workspace-review.md`, `docs/architecture/architecture-blueprint.md`.

---

### Task 1: Complete 96-File Inventory, Empirical Static Flyover Check & `.gitignore` Prep (T12.6.1)

**Files:**
- Modify: `.gitignore`
- Modify: `docs/superpowers/specs/2026-12-28-ci-pipeline-refactor-design.md` (append verified T12.6.1 classification table for the 12 outside-CI files and empirical `check_flyover.py` static result)

**Interfaces:**
- Produces:
  - Verified classification of all 10 outside-CI `DEM_to_3D/viewer/scripts/check_*.py` files and 2 outside-CI `DEM_to_3D/tests/test_*.py` files.
  - Empirical confirmation of whether `check_flyover.py` passes against static `dist/` (`mode: "static"`) or requires Vite (`mode: "vite"`).
  - `.gitignore` entries `artifacts/` and `data/`.

- [ ] **Step 1: Add `artifacts/` and `data/` to `.gitignore`**

Append an ignored runtime/CI section to `.gitignore`:
```gitignore
# CI runner outputs and Stage 1 local runtime data
artifacts/
data/
```

- [ ] **Step 2: Build `DEM_to_3D/viewer/dist/` and run empirical verification on the 12 outside-CI files + `check_flyover.py`**

Run from `DEM_to_3D/viewer`:
1. `npm run build`
2. Start a temporary loopback static server on `dist/` (`python -m http.server 5299 --bind 127.0.0.1 --directory dist`) and test:
   - `python scripts/check_flyover.py --url http://127.0.0.1:5299` → record exact pass/fail and duration to lock `e2e-media` mode (`static` vs `vite`).
   - Run the 7 CLI-capable outside-CI scripts against static `dist/`: `check_adaptive_basemap.py`, `check_coordination_guidance.py`, `check_map_labels.py`, `check_map_tools.py`, `check_overlay_coordination.py`, `check_rescue_overview.py`, `check_response_surfaces.py` → record pass/fail and whether any are superseded or stale.
   - Verify the 3 special outside-CI browser scripts by inspection: `check_demo_package.py` (Windows portable runtime + helper imported by `check_offline_package.py`), `check_map_sources.py` (hardcodes `C:/Program Files/Google/Chrome/Application/chrome.exe`), `check_mobile_surface_layout.py` (no `__main__` entrypoint).
   - Run `python -m unittest discover -s DEM_to_3D/tests -p "test_phase7_benchmark.py"` and `python -m unittest discover -s DEM_to_3D/tests -p "test_exporter.py"` from repo root → record dependencies (`trimesh` for `test_exporter.py`) and pass/fail.

- [ ] **Step 3: Record the verified classification table in `docs/superpowers/specs/2026-12-28-ci-pipeline-refactor-design.md`**

Append Section 5 (`Kết quả kiểm kê T12.6.1`) with:
- Exact disposition for all 12 outside-CI files (`pr`, `extended`, `full`, or `excluded` with category + reason).
- Confirmed runtime mode for `check_flyover.py`.
- Note on FE-F07 `browser-results.csv` timing inputs used for initial shard balancing (if supplied by user; otherwise mark baseline timings to calibrate in T12.6.7).

- [ ] **Step 4: Commit T12.6.1**

```bash
git add .gitignore docs/superpowers/specs/2026-12-28-ci-pipeline-refactor-design.md
git commit -m "chore(ci): record T12.6.1 test inventory and ignore artifacts/data"
```

---

### Task 2: Canonical Suite Manifest (`scripts/ci_suites.json`) & Completeness Validator (`scripts/ci_manifest.py`) (T12.6.2)

**Files:**
- Create: `scripts/ci_suites.json`
- Create: `scripts/ci_manifest.py`
- Test: `scripts/tests/test_ci_manifest.py`

**Interfaces:**
- Consumes: T12.6.1 verified inventory and classification.
- Produces (`scripts/ci_manifest.py`):
  - `VALID_MODES: tuple[str, ...] = ("pr", "extended", "full", "release")`
  - `VALID_RUNTIME_MODES: tuple[str, ...] = ("static", "vite", "drill", "offline")`
  - `load_manifest(path: Path) -> dict`
  - `validate_manifest(repo_root: Path, manifest_path: Path | None = None) -> list[str]`
  - `select_browser_cases(manifest: dict, *, mode: str, shard: str | None = None, only: list[str] | None = None, changed_flags: dict[str, bool] | None = None) -> list[dict]`
  - `select_terrain_tests(manifest: dict, *, mode: str, only: list[str] | None = None) -> list[dict]`
  - `active_static_shards(manifest: dict, *, mode: str, changed_flags: dict[str, bool] | None = None) -> list[dict]` returning `[{"id": str, "needs_node": bool, "needs_prepared_public": bool}, ...]` for non-empty static shards active in `mode`.

- [ ] **Step 1: Write failing unit tests in `scripts/tests/test_ci_manifest.py`**

```python
import copy
import json
import tempfile
import unittest
from pathlib import Path
from scripts.ci_manifest import (
    active_static_shards,
    load_manifest,
    select_browser_cases,
    select_terrain_tests,
    validate_manifest,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


class CiManifestTests(unittest.TestCase):
    def test_repo_manifest_has_zero_validation_errors(self):
        self.assertEqual(validate_manifest(REPO_ROOT), [])

    def test_validate_detects_unlisted_browser_script(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts/ci_suites.json"))
        manifest["browser_cases"] = [
            c for c in manifest["browser_cases"] if c["script"] != "check_workspace.py"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        self.assertTrue(any("check_workspace.py" in e and "unlisted" in e.lower() for e in errors), errors)

    def test_validate_detects_missing_file_duplicate_case_empty_shard_and_dep_mismatch(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts/ci_suites.json"))
        manifest["browser_cases"].append(copy.deepcopy(manifest["browser_cases"][0]))
        manifest["browser_cases"].append({
            "id": "ghost_case",
            "script": "check_does_not_exist.py",
            "args": [],
            "shard": "gis",
            "mode": "static",
            "tiers": ["pr", "extended", "full", "release"],
            "needs_node": True,
            "needs_prepared_public": False,
            "needs_offline_zip": False,
        })
        manifest["shards"]["empty_shard"] = {
            "mode": "static",
            "needs_node": False,
            "needs_prepared_public": False,
            "needs_offline_zip": False,
        }
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        joined = "\n".join(errors).lower()
        self.assertIn("duplicate", joined)
        self.assertIn("check_does_not_exist.py", joined)
        self.assertIn("empty_shard", joined)
        self.assertIn("needs_node", joined)

    def test_select_cases_enforces_tier_and_conditional_triggers(self):
        manifest = load_manifest(REPO_ROOT / "scripts/ci_suites.json")
        pr_cases = {c["id"] for c in select_browser_cases(manifest, mode="pr", changed_flags={"media_e2e": False, "extended_e2e": False})}
        full_cases = {c["id"] for c in select_browser_cases(manifest, mode="full")}
        self.assertIn("check_gis_storage_sync", pr_cases)
        self.assertIn("check_measurement_tools", pr_cases)
        self.assertIn("check_rescue_dispatch", pr_cases)
        self.assertNotIn("check_flyover", pr_cases)
        self.assertIn("check_flyover", full_cases)
        pr_media = {c["id"] for c in select_browser_cases(manifest, mode="pr", changed_flags={"media_e2e": True})}
        self.assertIn("check_flyover", pr_media)

    def test_select_cases_rejects_invalid_mode(self):
        manifest = load_manifest(REPO_ROOT / "scripts/ci_suites.json")
        with self.assertRaises(ValueError):
            select_browser_cases(manifest, mode="invalid-mode")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_manifest.py" -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'scripts.ci_manifest'`.

- [ ] **Step 3: Create `scripts/ci_suites.json` and `scripts/ci_manifest.py`**

1. Populate `scripts/ci_suites.json` with:
   - All 74 existing CI browser checks + dispositions of the 10 outside-CI `check_*.py` scripts (total **84** scripts accounted for across `browser_cases` and `excluded_browser_scripts`).
   - Exact original CI flags preserved per case (e.g., `--prepared` for `check_workspace.py`, `--fixture` for `check_local_route_film.py`, `--duration-seconds 30 --cycle-interval-seconds 0 --output {artifacts}/reports/session-ci.json` for `check_session.py`, `--captures {artifacts}/screenshots/<name>` for the 5 capture-checked scripts).
   - Promoted P0/P1 regression checks (`check_measurement_tools.py`, `check_gis_storage_sync.py`, `check_storage_migration.py`, `check_rescue_dispatch.py`, `check_rescue_drill.py`, `check_offline_package.py`) in `tiers: ["pr", "extended", "full", "release"]`.
   - `check_flyover.py` in shard `media` with `tiers: ["full", "release"]` and `conditional_flag: "media_e2e"` (using the static/vite mode confirmed in T12.6.1).
   - `shards` explicitly declaring `gis`, `rescue` (`needs_node: true, needs_prepared_public: true`), `routing` (`needs_prepared_public: true` for `check_measurement_tools.py`), `terrain`, `ui`, `drill-offline` (`mode: "mixed"`, `needs_offline_zip: true`), `vite` (`mode: "vite"`, `needs_node: true`), `media` (`mode: "<confirmed>"`).
   - All 12 `DEM_to_3D/tests/test_*.py` scripts declared across `terrain_tests` and `excluded_terrain_tests`.
   - `change_rules` mapping glob patterns to `frontend`, `terrain_tools`, `media_e2e`, `extended_e2e`, and `ci_infra`.
2. Implement `scripts/ci_manifest.py` with `load_manifest`, `validate_manifest`, `select_browser_cases`, `select_terrain_tests`, `active_static_shards`. Validate every rule from Spec §4A: unlisted scripts on disk, missing scripts on disk, duplicate `id` or `(script, tuple(args))`, empty shards, invalid `mode`/`tiers`, shard-vs-case mode compatibility, shard-vs-case runtime dep flags (`needs_node`, `needs_prepared_public`, `needs_offline_zip`), and tier monotonicity (`pr ⊆ extended ⊆ full == release` for non-excluded active cases).

- [ ] **Step 4: Run test to verify it passes**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_manifest.py" -v`
Expected: PASS (all tests OK).

- [ ] **Step 5: Commit T12.6.2**

```bash
git add scripts/ci_suites.json scripts/ci_manifest.py scripts/tests/test_ci_manifest.py
git commit -m "feat(ci): add canonical ci_suites.json manifest and validator"
```

---

### Task 3: Cross-Platform Runner (`scripts/ci.py`), Change Detection (`scripts/ci_changes.py`) & Reporting/Quality Gate (`scripts/ci_reporting.py`) (T12.6.3)

**Files:**
- Create: `scripts/ci_changes.py`
- Create: `scripts/ci_reporting.py`
- Create: `scripts/ci.py`
- Test: `scripts/tests/test_ci.py`

**Interfaces:**
- Consumes: `scripts/ci_manifest.py` (`VALID_MODES`, `load_manifest`, `validate_manifest`, `select_browser_cases`, `select_terrain_tests`, `active_static_shards`).
- Produces:
  - `scripts/ci_changes.py`:
    - `detect_changes(repo_root: Path, manifest: dict, *, event_name: str, mode: str, base_sha: str | None = None, head_sha: str | None = None, changed_files: list[str] | None = None) -> dict` returning `{effective_mode, all_changed, reason, changed_files, flags: {frontend, terrain_tools, media_e2e, extended_e2e, ci_infra}, static_shards: list[dict], has_static_shards: bool, required_jobs: list[str]}`.
    - `write_github_outputs(plan: dict, output_path: Path) -> None` (emits `effective_mode`, `run_frontend`, `run_terrain_tools`, `run_e2e_vite`, `run_e2e_media`, `has_static_shards`, `static_shards_json` — using a non-empty placeholder matrix entry when `has_static_shards` is `false` so GitHub Actions never errors on empty matrix expansion — and `required_jobs_json`).
  - `scripts/ci_reporting.py`:
    - `classify_npm_audit(returncode: int, stdout: str, stderr: str) -> tuple[str, str]` returning `("none" | "functional" | "infra", summary)`.
    - `classify_process_failure(returncode: int, stdout: str, stderr: str) -> tuple[str, str]` returning `("none" | "functional" | "infra", summary)`.
    - `build_case_result(*, name: str, suite: str, shard: str | None, mode: str, required: bool, attempts: list[dict]) -> dict` enforcing `flaky = (status == "passed" and any(a["failure_class"] == "functional" for a in attempts))` and `infra_retries = sum(1 for a in attempts[:-1] if a["failure_class"] == "infra")`.
    - `evaluate_quality_gate(*, plan: dict, manifest: dict, job_results: dict[str, str], report_files: list[Path]) -> dict` returning `{passed: bool, errors: list[str], totals: dict, failed_cases: list[dict], flaky_cases: list[dict], infra_retried_cases: list[dict], missing_cases: list[str], duplicate_cases: list[str], empty_shards: list[str]}`.
    - `render_step_summary(evaluation: dict, plan: dict) -> str`.
  - `scripts/ci.py`:
    - CLI subcommands: `validate-suites`, `changes`, `frontend`, `build`, `terrain-tools`, `e2e`, `quality-gate`, `all`.
    - `default_retries_for_mode(mode: str) -> int` (`full` → `1`, `pr`/`extended`/`release` → `0`).
    - `pick_free_port() -> int` and `managed_server(mode: str, viewer_dir: Path, log_path: Path) -> ContextManager[str]` (binds free loopback port, waits via `wait_for_server.py`, terminates child process tree cleanly in `finally:` on Windows & Linux).

- [ ] **Step 1: Write failing unit tests in `scripts/tests/test_ci.py`**

Cover all 5 Review Focus items explicitly:
1. `test_changes_fails_safe_on_zero_sha_missing_base_or_manual_events`: verifies `base_sha="0"*40`, unreachable git SHA, `schedule`, `workflow_call`, and `workflow_dispatch` all set `all_changed=True` and enable all subsystems; verifies docs-only PR sets `frontend=False, terrain_tools=False` and `required_jobs=["changes"]`.
2. `test_changes_triggers_media_and_extended_on_matching_paths`: verifies editing `flyover` code flips `media_e2e=True` and adds `e2e-media` to `required_jobs`.
3. `test_npm_audit_classifier_separates_registry_infra_from_real_vulnerabilities`: verifies JSON output containing `metadata.vulnerabilities.moderate=1` returns `("functional", ...)` (0 retries), whereas `ENOTFOUND` / HTTP 503 without vulnerability metadata returns `("infra", ...)` (bounded retry).
4. `test_flaky_vs_infra_retry_classification`: verifies attempt 1 `functional` + attempt 2 `passed` → `flaky=True, infra_retries=0`; attempt 1 `infra` + attempt 2 `passed` → `flaky=False, infra_retries=1`.
5. `test_quality_gate_rejects_unexpected_skipped_missing_report_empty_shard_and_flaky`:
   - Required job `skipped` → `passed=False`.
   - Unrequired job `skipped` (docs-only PR) → `passed=True`.
   - Missing required browser case or empty shard JSON → `passed=False`.
   - Nightly (`mode="full"`) with 1 `flaky` case and 0 `failed` cases → `passed=False` (strict Option A) with `flaky_cases` separated from `failed_cases`.
   - `infra_retries=1` and `flaky=False` → `passed=True`.
6. `test_managed_server_cleans_up_on_exception`: starts static server against a temp directory, raises an exception inside `with managed_server(...)`, asserts port is released and child process `poll() is not None`.
7. `test_default_retries_policy_matches_spec`: `pr -> 0`, `extended -> 0`, `full -> 1`, `release -> 0`.

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest discover -s scripts/tests -p "test_ci.py" -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `scripts/ci_changes.py`, `scripts/ci_reporting.py`, and `scripts/ci.py`**

Implement each module cleanly using stdlib only:
- `scripts/ci_changes.py`: validate `mode`, resolve diff files via `git diff --name-only <base> <head>` when `changed_files` is `None` (handling `0000...` and non-zero `git` exit as fail-safe `all_changed=True`), match globs with `PurePosixPath` / `fnmatch`, compute `static_shards` and `required_jobs`.
- `scripts/ci_reporting.py`: implement `classify_npm_audit`, `classify_process_failure` (detecting deterministic infra signatures like `ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT`, `ECONNRESET`, `E502`/`E503`/`E504`), `build_case_result`, `write_suite_report` (to `artifacts/reports/<suite>.json`), `evaluate_quality_gate`, and `render_step_summary` (Markdown tables separating Totals, Failed, Flaky, Infra-Retried, Missing/Skipped).
- `scripts/ci.py`: implement subcommands:
  - `validate-suites`: runs `validate_manifest`, prints structured summary, exits non-zero on any error.
  - `changes`: runs `detect_changes`, prints JSON, optionally writes `--github-output` and saves `artifacts/reports/changes-plan.json`.
  - `frontend`: runs `lint`, `format:check`, `typecheck`, `test` (Vitest), `python -m unittest discover -s scripts -p "test_*.py"`, and `npm audit --audit-level=moderate --json` (with infra-only retry ≤ 2); emits `artifacts/reports/frontend-checks.json`.
  - `build`: runs `npm run build` and `python scripts/package_workspace.py --output dist-release/dear-offline.zip`; emits `artifacts/reports/build.json`.
  - `terrain-tools`: runs selected `DEM_to_3D/tests/test_*.py` cases; emits `artifacts/reports/terrain-tools.json`.
  - `e2e`: accepts `--mode`, `--shard`, `--only`, `--retries`, `--chrome`, `--plan`; selects cases from `ci_suites.json`, runs static/Vite server via `managed_server` on an ephemeral free port (or invokes `drill`/`offline` directly), resolves `{artifacts}` placeholders inside args into `artifacts/`, records per-case JSON into `artifacts/reports/e2e-<shard>.json`.
  - `quality-gate`: loads plan, `--job-results-json`, and all `artifacts/reports/*.json`, runs `evaluate_quality_gate`, writes `artifacts/reports/quality-gate.json` and `--step-summary` Markdown, exits `0` iff `passed`.
  - `all`: local convenience chain running `validate-suites` → `frontend` → `terrain-tools` → `build` → selected `e2e` shards → `quality-gate`.

- [ ] **Step 4: Run all CI runner unit tests to verify they pass**

Run: `python -m unittest discover -s scripts/tests -p "test_*.py" -v`
Expected: PASS (all tests in `test_ci_manifest.py` and `test_ci.py` OK).

- [ ] **Step 5: Commit T12.6.3**

```bash
git add scripts/ci.py scripts/ci_changes.py scripts/ci_reporting.py scripts/tests/test_ci.py
git commit -m "feat(ci): add cross-platform CI runner, change detector, and quality gate"
```

---

### Task 4: Composite GitHub Actions (`.github/actions/`) (T12.6.4)

**Files:**
- Create: `.github/actions/setup-node/action.yml`
- Create: `.github/actions/setup-python/action.yml`
- Create: `.github/actions/setup-playwright/action.yml`
- Test: `scripts/tests/test_ci_workflows.py` (initial composite action validation tests)

**Interfaces:**
- Produces:
  - `./.github/actions/setup-node`: inputs `working-directory` (default `DEM_to_3D/viewer`), `install` (default `'true'`). Sets up Node from `DEM_to_3D/viewer/.nvmrc` with npm cache and runs `npm ci` when `install == 'true'`.
  - `./.github/actions/setup-python`: inputs `python-version` (default `'3.12'`), `requirements` (default `''`), `extra-packages` (default `''`). Sets up Python with pip cache and installs requested requirements/packages.
  - `./.github/actions/setup-playwright`: inputs `requirements-file` (default `DEM_to_3D/viewer/scripts/requirements-browser.txt`). Installs Python Playwright, restores/saves `~/.cache/ms-playwright` via `actions/cache@v4` keyed on `${{ runner.os }}-playwright-${{ hashFiles(inputs.requirements-file) }}`, installs Chromium binary on cache miss, always runs `python -m playwright install-deps chromium`, and verifies headless Chromium launch.

- [ ] **Step 1: Write failing structural tests in `scripts/tests/test_ci_workflows.py` for the 3 composite actions**

Assert all 3 `action.yml` files exist, declare `runs.using: composite`, specify explicit `shell: bash` on every `run:` step (required by GitHub Actions for composite actions), cache `~/.cache/ms-playwright` keyed on `requirements-browser.txt`, and run `playwright install-deps chromium` unconditionally even on cache hit.

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_workflows.py" -v`
Expected: FAIL (missing `.github/actions/*/action.yml`).

- [ ] **Step 3: Create the 3 composite action files**

Create `.github/actions/setup-node/action.yml`, `.github/actions/setup-python/action.yml`, and `.github/actions/setup-playwright/action.yml` matching the exact interfaces above.

- [ ] **Step 4: Run workflow test to verify it passes**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_workflows.py" -v`
Expected: PASS.

- [ ] **Step 5: Commit T12.6.4**

```bash
git add .github/actions/ scripts/tests/test_ci_workflows.py
git commit -m "ci: add reusable setup-node, setup-python, and setup-playwright actions"
```

---

### Task 5: Balance Shards with FE-F07 Timings & Refactor `.github/workflows/dear-web.yml` (T12.6.5)

**Files:**
- Modify: `scripts/ci_suites.json` (balance static shards using FE-F07 timing CSV if provided / T12.6.1 timing notes; isolate `needs_node: true` to `rescue` and `vite`)
- Modify: `.github/workflows/dear-web.yml`
- Modify: `scripts/tests/test_ci_workflows.py` (add `dear-web.yml` contract tests)

**Interfaces:**
- Consumes: `scripts/ci.py`, `scripts/ci_suites.json`, `.github/actions/setup-{node,python,playwright}`.
- Produces:
  - `.github/workflows/dear-web.yml` supporting `push`, `pull_request` (no top-level `paths:`), `workflow_dispatch` (`mode`: choice `pr|extended|full|release`), and `workflow_call` (`mode`: string, required `true`).
  - Jobs: `changes`, `frontend-checks`, `terrain-tools`, `build`, `e2e-static` (matrix), `e2e-drill-offline`, `e2e-vite`, `e2e-media`, `quality-gate`.

- [ ] **Step 1: Extend `scripts/tests/test_ci_workflows.py` with failing tests for `dear-web.yml`**

Assert:
1. `on.push` and `on.pull_request` do NOT define top-level `paths:` filters.
2. `on.workflow_dispatch.inputs.mode.type == "choice"` with options `["pr", "extended", "full", "release"]` and `on.workflow_call.inputs.mode` has `type: string, required: true`.
3. `concurrency.group` is `dear-web-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}` and `cancel-in-progress` is `${{ github.event_name == 'pull_request' }}`.
4. `jobs.changes` uses `fetch-depth: 0`, `persist-credentials: false`, runs `python scripts/ci.py validate-suites` and `python scripts/ci.py changes`.
5. Every job uses `persist-credentials: false` on `actions/checkout@v7`.
6. `jobs.quality-gate` has `if: always()` and lists every upstream job (`changes`, `frontend-checks`, `terrain-tools`, `build`, `e2e-static`, `e2e-drill-offline`, `e2e-vite`, `e2e-media`) in `needs`.
7. Shard matrix in `dear-web.yml` consumes `needs.changes.outputs.static_shards_json` (single source of truth from `ci_suites.json`) with `fail-fast: false`.

- [ ] **Step 2: Run test to verify it fails against the old `dear-web.yml`**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_workflows.py" -v`
Expected: FAIL on the new `dear-web.yml` assertions.

- [ ] **Step 3: Balance shards in `scripts/ci_suites.json` and refactor `.github/workflows/dear-web.yml`**

1. Balance static shards (`gis`, `rescue`, `routing`, `terrain`, `ui`) to minimize max shard duration using FE-F07 timing data (keeping `check_workspace.py`, `check_terrain_overlays.py`, `check_selection_navigation.py`, `check_local_route_film.py` spread across different shards; keeping `check_rescue_dispatch.py` as the only static shard requiring `needs_node: true`).
2. Rewrite `.github/workflows/dear-web.yml` implementing the exact DAG from Spec §3:
   - `changes`: checkout (`fetch-depth: 0`), setup-python, `ci.py validate-suites`, `ci.py changes --github-output "$GITHUB_OUTPUT"`, upload `changes-plan` artifact.
   - `frontend-checks`: gated on `needs.changes.outputs.run_frontend == 'true'`, setup-node + setup-python, `ci.py frontend --mode ...`, upload `report-frontend-checks`.
   - `terrain-tools`: gated on `needs.changes.outputs.run_terrain_tools == 'true'`, setup-python with `numpy rasterio pillow pyshp 'affine>=3'`, `ci.py terrain-tools --mode ...`, upload `report-terrain-tools`.
   - `build`: gated on `needs.changes.outputs.run_frontend == 'true'`, setup-node + setup-python, `ci.py build`, upload `viewer-dist` (`DEM_to_3D/viewer/dist`), `viewer-offline-zip` (`DEM_to_3D/viewer/dist-release/dear-offline.zip`), and `report-build`.
   - `e2e-static`: gated on `needs.changes.outputs.run_frontend == 'true' && needs.changes.outputs.has_static_shards == 'true'`, `needs: [changes, build]`, matrix `shard: ${{ fromJSON(needs.changes.outputs.static_shards_json) }}` (`fail-fast: false`), downloads `viewer-dist`, conditionally runs `setup-node` (only if `matrix.shard.needs_node`) and `validate_dataset.py --prepare` (only if `matrix.shard.needs_prepared_public`), runs `setup-playwright`, executes `python scripts/ci.py e2e --mode ... --shard ${{ matrix.shard.id }} --plan ...`, uploads `report-e2e-${{ matrix.shard.id }}` (`if: always()`) and failure captures (`if: failure()`).
   - `e2e-drill-offline`: gated on `run_frontend == 'true'`, `needs: [changes, build]`, downloads `viewer-dist` + `viewer-offline-zip`, runs `ci.py e2e --shard drill-offline`, uploads `report-e2e-drill-offline` (`if: always()`).
   - `e2e-vite`: gated on `needs.changes.outputs.run_e2e_vite == 'true'`, `needs: [changes]`, runs `setup-node` + `prepare:dataset` + `setup-playwright`, executes `ci.py e2e --shard vite`, uploads `report-e2e-vite` (`if: always()`).
   - `e2e-media`: gated on `needs.changes.outputs.run_e2e_media == 'true'`, `needs: [changes, build]`, runs `ci.py e2e --shard media` on confirmed runtime mode, uploads `report-e2e-media` (`if: always()`).
   - `quality-gate`: `if: always()`, `needs: [changes, frontend-checks, terrain-tools, build, e2e-static, e2e-drill-offline, e2e-vite, e2e-media]`, downloads all `report-*` and `changes-plan` artifacts, runs `python scripts/ci.py quality-gate --job-results-json '${{ toJSON(needs) }}' --step-summary "$GITHUB_STEP_SUMMARY"`, uploads consolidated `ci-quality-report` (`if: always()`).

- [ ] **Step 4: Run workflow & manifest tests to verify they pass**

Run: `python -m unittest discover -s scripts/tests -p "test_*.py" -v`
Expected: PASS.

- [ ] **Step 5: Commit T12.6.5**

```bash
git add scripts/ci_suites.json .github/workflows/dear-web.yml scripts/tests/test_ci_workflows.py
git commit -m "ci: refactor dear-web.yml with sharded E2E, build reuse, and quality gate"
```

---

### Task 6: Nightly Workflow (`.github/workflows/nightly.yml`) & Caller/Callee Guardrails (T12.6.6)

**Files:**
- Create: `.github/workflows/nightly.yml`
- Modify: `scripts/tests/test_ci_workflows.py` (add `nightly.yml` contract tests)

**Interfaces:**
- Consumes: `.github/workflows/dear-web.yml` (`workflow_call` with `inputs.mode`).
- Produces: `.github/workflows/nightly.yml` triggering `cron: '17 18 * * *'` (01:17 GMT+7) and `workflow_dispatch`, invoking `./.github/workflows/dear-web.yml` with `mode: full`.

- [ ] **Step 1: Add failing `nightly.yml` tests to `scripts/tests/test_ci_workflows.py`**

Assert:
1. `.github/workflows/nightly.yml` exists, declares `on.schedule` with `cron: '17 18 * * *'` and `on.workflow_dispatch`, sets `permissions.contents: read`.
2. `nightly.yml` does **NOT** declare a top-level `concurrency:` block (avoids caller/callee concurrency collision).
3. `jobs.nightly.uses == "./.github/workflows/dear-web.yml"` and `jobs.nightly.with.mode == "full"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest discover -s scripts/tests -p "test_ci_workflows.py" -v`
Expected: FAIL (missing `.github/workflows/nightly.yml`).

- [ ] **Step 3: Create `.github/workflows/nightly.yml`**

Create `.github/workflows/nightly.yml` matching Spec §2–3 exactly.

- [ ] **Step 4: Run all workflow tests to verify they pass**

Run: `python -m unittest discover -s scripts/tests -p "test_*.py" -v`
Expected: PASS.

- [ ] **Step 5: Commit T12.6.6**

```bash
git add .github/workflows/nightly.yml scripts/tests/test_ci_workflows.py
git commit -m "ci: add nightly.yml calling dear-web.yml via workflow_call"
```

---

### Task 7: Old-vs-New Parity Verification, Local Windows Smoke Run & Documentation Sync (T12.6.7)

**Files:**
- Modify: `scripts/tests/test_ci_manifest.py` (add explicit parity test asserting 100% of the 74 legacy `dear-web.yml` browser checks and 10 legacy `terrain-tools` tests remain active in `mode="full"`)
- Modify: `docs/quality/workspace-review.md` (document `dear-web.yml` modes, `nightly.yml`, `scripts/ci.py`, and `scripts/ci_suites.json` without hardcoding test counts)
- Modify: `docs/architecture/architecture-blueprint.md` (record T12.6 in roadmap and Section 8 local verification commands while keeping FE-F07 Linux verification status accurate)

**Interfaces:**
- Consumes: All artifacts from Tasks 1–6.
- Produces: Verified local Windows execution across all runner commands (`validate-suites`, `changes`, `frontend`, `terrain-tools`, `build`, `e2e` across static/vite/drill/offline modes, `quality-gate`) and 100% regression parity proof against the legacy 74-browser / 10-terrain set.

- [ ] **Step 1: Add regression-parity test to `scripts/tests/test_ci_manifest.py`**

Pin the exact set of 74 browser scripts and 10 `DEM_to_3D/tests/test_*.py` scripts from the pre-refactor `dear-web.yml` and assert every single one is present in `select_browser_cases(manifest, mode="full")` and `select_terrain_tests(manifest, mode="full")`, and all 44 legacy core scripts + promoted P0/P1 regression scripts (`check_measurement_tools.py`, `check_gis_storage_sync.py`) are present in `mode="pr"` (except `check_flyover.py` which is conditional on `media_e2e` for PR and always present in `full`/`release`).

- [ ] **Step 2: Run full local verification suite via `scripts/ci.py`**

Run sequentially and verify exit code 0 + generated JSON reports under `artifacts/reports/`:
1. `python scripts/ci.py validate-suites`
2. `python -m unittest discover -s scripts/tests -p "test_*.py" -v`
3. `python scripts/ci.py frontend --mode pr`
4. `python scripts/ci.py terrain-tools --mode pr`
5. `python scripts/ci.py build`
6. Targeted smoke E2E across all 4 runtime modes via the runner:
   - `python scripts/ci.py e2e --mode pr --shard rescue --only check_rescue_dispatch` (static + node/proj4 + prepared_public)
   - `python scripts/ci.py e2e --mode pr --shard vite --only check_gis_storage_sync` (vite)
   - `python scripts/ci.py e2e --mode pr --shard drill-offline` (drill + offline ZIP)
7. Verify `git status` shows zero untracked files leaked into `src/`, `docs/`, or repo root (all outputs confined to gitignored `artifacts/`).

- [ ] **Step 3: Sync `docs/quality/workspace-review.md` and `docs/architecture/architecture-blueprint.md`**

Update only durable usage/architecture references (`scripts/ci.py`, `scripts/ci_suites.json`, `dear-web.yml` modes, `nightly.yml`). Do not hardcode test counts in `workspace-review.md`. Keep FE-F07 Linux verification note truthful until GitHub Actions confirms Linux pass.

- [ ] **Step 4: Commit T12.6.7**

```bash
git add scripts/tests/test_ci_manifest.py docs/quality/workspace-review.md docs/architecture/architecture-blueprint.md
git commit -m "docs(ci): sync workspace review and verify T12.6 CI parity"
```
