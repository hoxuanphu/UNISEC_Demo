import unittest
from pathlib import Path

from scripts.tests.yaml_loader import load_yaml_file, parse_yaml_stdlib

REPO_ROOT = Path(__file__).resolve().parents[2]


def load_yaml(rel_path: str) -> dict:
    path = REPO_ROOT / rel_path
    if not path.is_file():
        raise FileNotFoundError(f"Missing workflow/action file: {rel_path}")
    data = load_yaml_file(path)
    assert isinstance(data, dict), f"Expected YAML mapping in {rel_path}"
    return data


class CompositeActionsTests(unittest.TestCase):
    def test_all_three_composite_actions_exist_and_specify_shell_on_run_steps(self):
        for rel in (
            ".github/actions/setup-node/action.yml",
            ".github/actions/setup-python/action.yml",
            ".github/actions/setup-playwright/action.yml",
        ):
            with self.subTest(action=rel):
                data = load_yaml(rel)
                self.assertEqual(data["runs"]["using"], "composite")
                steps = data["runs"]["steps"]
                self.assertTrue(len(steps) >= 1)
                for step in steps:
                    if "run" in step:
                        self.assertEqual(step.get("shell"), "bash", f"Missing shell: bash in {rel}: {step}")

    def test_setup_node_uses_nvmrc_and_conditional_npm_ci(self):
        data = load_yaml(".github/actions/setup-node/action.yml")
        self.assertIn("install", data.get("inputs", {}))
        steps = data["runs"]["steps"]
        node_step = next(s for s in steps if str(s.get("uses", "")).startswith("actions/setup-node@"))
        self.assertEqual(node_step["with"]["node-version-file"], "DEM_to_3D/viewer/.nvmrc")
        self.assertEqual(node_step["with"]["cache"], "npm")
        install_step = next(s for s in steps if "npm ci" in str(s.get("run", "")))
        self.assertIn("inputs.install", str(install_step.get("if", "")))

    def test_setup_playwright_caches_browser_and_always_installs_system_deps(self):
        data = load_yaml(".github/actions/setup-playwright/action.yml")
        steps = data["runs"]["steps"]
        cache_step = next(s for s in steps if str(s.get("uses", "")).startswith("actions/cache@"))
        self.assertEqual(cache_step["with"]["path"], "~/.cache/ms-playwright")
        self.assertIn("hashFiles(", cache_step["with"]["key"])
        # System dependencies (apt libs) are NOT cached in ~/.cache/ms-playwright,
        # so playwright install-deps chromium must run unconditionally.
        deps_steps = [s for s in steps if "playwright install-deps chromium" in str(s.get("run", ""))]
        self.assertEqual(len(deps_steps), 1)
        self.assertIsNone(deps_steps[0].get("if"), "install-deps must run unconditionally even on cache hit")

    def test_setup_python_only_caches_pip_when_requirements_file_provided(self):
        data = load_yaml(".github/actions/setup-python/action.yml")
        steps = data["runs"]["steps"]
        raw_text = (REPO_ROOT / ".github/actions/setup-python/action.yml").read_text(encoding="utf-8")
        self.assertNotIn("requirements-browser.txt", raw_text)
        cached_py = [s for s in steps if str(s.get("uses", "")).startswith("actions/setup-python@") and s.get("with", {}).get("cache") == "pip"]
        self.assertEqual(len(cached_py), 1)
        self.assertIn("inputs.requirements-file", str(cached_py[0].get("if", "")))

    def test_stdlib_yaml_fallback_parses_all_workflow_and_action_files(self):
        for rel in (
            ".github/actions/setup-node/action.yml",
            ".github/actions/setup-python/action.yml",
            ".github/actions/setup-playwright/action.yml",
            ".github/workflows/dear-web.yml",
            ".github/workflows/nightly.yml",
        ):
            with self.subTest(file=rel):
                parsed = parse_yaml_stdlib((REPO_ROOT / rel).read_text(encoding="utf-8"))
                self.assertIsInstance(parsed, dict)
                self.assertTrue(len(parsed) > 0)


class DearWebWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.wf = load_yaml(".github/workflows/dear-web.yml")
        self.triggers = self.wf.get("on", self.wf.get(True))
        self.jobs = self.wf["jobs"]

    def test_triggers_have_no_top_level_paths_and_support_modes_and_workflow_call(self):
        self.assertIn("push", self.triggers)
        self.assertIn("pull_request", self.triggers)
        push_cfg = self.triggers["push"] or {}
        pr_cfg = self.triggers["pull_request"] or {}
        self.assertNotIn("paths", push_cfg)
        self.assertNotIn("paths", pr_cfg)

        dispatch_mode = self.triggers["workflow_dispatch"]["inputs"]["mode"]
        self.assertEqual(dispatch_mode["type"], "choice")
        self.assertEqual(dispatch_mode["options"], ["pr", "extended", "full", "release"])
        self.assertEqual(dispatch_mode["default"], "pr")

        call_mode = self.triggers["workflow_call"]["inputs"]["mode"]
        self.assertEqual(call_mode["type"], "string")
        self.assertTrue(call_mode["required"])

    def test_concurrency_separates_workflow_event_and_ref(self):
        conc = self.wf["concurrency"]
        self.assertEqual(
            conc["group"],
            "dear-web-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}",
        )
        self.assertEqual(
            conc["cancel-in-progress"],
            "${{ github.event_name == 'pull_request' }}",
        )

    def test_changes_job_runs_validate_suites_and_uses_full_git_history(self):
        changes = self.jobs["changes"]
        checkout = next(s for s in changes["steps"] if str(s.get("uses", "")).startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["fetch-depth"], 0)
        self.assertIs(checkout["with"]["persist-credentials"], False)
        run_cmds = "\n".join(str(s.get("run", "")) for s in changes["steps"])
        self.assertIn("python scripts/ci.py validate-suites", run_cmds)
        self.assertIn("python -m unittest discover -s scripts/tests", run_cmds)
        self.assertIn("python scripts/ci.py changes", run_cmds)

    def test_every_checkout_step_disables_persist_credentials(self):
        for job_id, job in self.jobs.items():
            for step in job.get("steps", []):
                if str(step.get("uses", "")).startswith("actions/checkout@"):
                    self.assertIs(
                        step.get("with", {}).get("persist-credentials"),
                        False,
                        f"Job {job_id} checkout must set persist-credentials: false",
                    )

    def test_sharded_e2e_and_terrain_tools_and_strict_quality_gate(self):
        static_job = self.jobs["e2e-static"]
        self.assertIs(static_job["strategy"]["fail-fast"], False)
        self.assertIn(
            "fromJSON(needs.changes.outputs.static_shards_json)",
            str(static_job["strategy"]["matrix"]["shard"]),
        )

        terrain_steps = self.jobs["terrain-tools"]["steps"]
        python_step = next(s for s in terrain_steps if str(s.get("uses", "")).endswith("setup-python"))
        req_file = python_step["with"]["requirements-file"]
        self.assertEqual(req_file, "DEM_to_3D/requirements-terrain.txt")
        req_text = (REPO_ROOT / req_file).read_text(encoding="utf-8")
        for pkg in ("numpy", "rasterio", "pillow", "pyshp", "affine", "trimesh"):
            self.assertIn(pkg, req_text)

        # Every execution job must upload failure logs when failing
        for job_id in ("frontend-checks", "terrain-tools", "build", "e2e-static", "e2e-drill-offline", "e2e-vite", "e2e-media"):
            with self.subTest(failure_logs_job=job_id):
                steps = self.jobs[job_id]["steps"]
                log_uploads = [
                    s for s in steps
                    if str(s.get("uses", "")).startswith("actions/upload-artifact@")
                    and s.get("if") == "failure()"
                    and "artifacts/logs" in str(s.get("with", {}).get("path", ""))
                ]
                self.assertGreaterEqual(len(log_uploads), 1, f"Job {job_id} missing if: failure() artifacts/logs upload")

        qg = self.jobs["quality-gate"]
        self.assertEqual(qg["if"], "always()")
        expected_upstream = {j for j in self.jobs if j != "quality-gate"}
        self.assertEqual(set(qg["needs"]), expected_upstream)


class NightlyWorkflowTests(unittest.TestCase):
    def test_nightly_calls_dear_web_with_mode_full_and_no_caller_concurrency(self):
        wf = load_yaml(".github/workflows/nightly.yml")
        triggers = wf.get("on", wf.get(True))
        self.assertIn("schedule", triggers)
        self.assertEqual(triggers["schedule"][0]["cron"], "17 18 * * *")
        self.assertIn("workflow_dispatch", triggers)
        self.assertEqual(wf.get("permissions"), {"contents": "read"})
        self.assertNotIn("concurrency", wf, "Concurrency must live only in called dear-web.yml")

        nightly = wf["jobs"]["nightly"]
        self.assertEqual(nightly["uses"], "./.github/workflows/dear-web.yml")
        self.assertEqual(nightly["with"]["mode"], "full")


if __name__ == "__main__":
    unittest.main()
