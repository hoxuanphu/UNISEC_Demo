import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from scripts.ci import (
    _run_with_policy,
    cmd_all,
    cmd_terrain_tools,
    default_retries_for_mode,
    managed_server,
    pick_free_port,
)
from scripts.ci_changes import _git_changed_files, detect_changes, write_github_outputs
from scripts.ci_manifest import load_manifest
from scripts.ci_reporting import (
    build_case_result,
    classify_npm_audit,
    classify_process_failure,
    evaluate_quality_gate,
    render_step_summary,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


class CiChangesTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")

    def test_docs_only_pr_skips_code_jobs_cleanly(self):
        plan = detect_changes(
            REPO_ROOT,
            self.manifest,
            event_name="pull_request",
            mode="pr",
            changed_files=["docs/product/interface.md", "README.md"],
        )
        self.assertFalse(plan["all_changed"])
        self.assertFalse(plan["flags"]["frontend"])
        self.assertFalse(plan["flags"]["terrain_tools"])
        self.assertFalse(plan["flags"]["media_e2e"])
        self.assertFalse(plan["has_static_shards"])
        self.assertEqual(plan["required_jobs"], ["changes"])

    def test_changes_fails_safe_on_zero_sha_unreachable_base_or_manual_events(self):
        for kwargs in [
            {"event_name": "push", "mode": "pr", "base_sha": "0" * 40, "head_sha": "HEAD"},
            {"event_name": "pull_request", "mode": "pr", "base_sha": "deadbeef" * 5, "head_sha": "HEAD"},
            {"event_name": "schedule", "mode": "full"},
            {"event_name": "workflow_call", "mode": "full"},
            {"event_name": "workflow_dispatch", "mode": "extended"},
        ]:
            with self.subTest(kwargs=kwargs):
                plan = detect_changes(REPO_ROOT, self.manifest, **kwargs)
                self.assertTrue(plan["all_changed"])
                self.assertTrue(plan["flags"]["frontend"])
                self.assertTrue(plan["flags"]["terrain_tools"])
                self.assertIn("frontend-checks", plan["required_jobs"])
                self.assertIn("terrain-tools", plan["required_jobs"])
                self.assertIn("build", plan["required_jobs"])
                self.assertIn("e2e-static", plan["required_jobs"])
                self.assertIn("e2e-drill-offline", plan["required_jobs"])
                self.assertIn("e2e-vite", plan["required_jobs"])

    def test_changes_triggers_media_and_extended_on_matching_paths(self):
        for rel in (
            "DEM_to_3D/viewer/src/map-engine/three/TerrainEngine.ts",
            "DEM_to_3D/viewer/src/terrain/flyover/corridorImagery.ts",
            "DEM_to_3D/viewer/src/features/route-film/route-film.css",
            "DEM_to_3D/viewer/src/features/flyover/FlyoverControls.tsx",
        ):
            with self.subTest(path=rel):
                plan = detect_changes(
                    REPO_ROOT,
                    self.manifest,
                    event_name="pull_request",
                    mode="pr",
                    changed_files=[rel],
                )
                self.assertTrue(plan["flags"]["frontend"])
                self.assertTrue(plan["flags"]["media_e2e"])
                self.assertFalse(plan["flags"]["terrain_tools"])
                self.assertIn("e2e-media", plan["required_jobs"])
                self.assertNotIn("terrain-tools", plan["required_jobs"])

    def test_ci_infra_matches_scripts_tests(self):
        plan = detect_changes(
            REPO_ROOT,
            self.manifest,
            event_name="pull_request",
            mode="pr",
            changed_files=["scripts/tests/test_ci.py"],
        )
        self.assertTrue(plan["flags"]["ci_infra"])
        self.assertTrue(plan["flags"]["frontend"])
        self.assertTrue(plan["flags"]["terrain_tools"])

    def test_git_changed_files_uses_no_renames_and_unquoted_utf8_paths(self):
        fake = subprocess.CompletedProcess(args=[], returncode=0, stdout="docs/Tài liệu.md\n", stderr="")
        with mock.patch("scripts.ci_changes.subprocess.run", return_value=fake) as run_mock:
            files, reason = _git_changed_files(REPO_ROOT, "a" * 40, "b" * 40)
        self.assertEqual(reason, "git_diff")
        self.assertEqual(files, ["docs/Tài liệu.md"])
        cmd = run_mock.call_args.args[0]
        kwargs = run_mock.call_args.kwargs
        self.assertIn("core.quotepath=false", cmd)
        self.assertIn("--no-renames", cmd)
        self.assertEqual(kwargs.get("encoding"), "utf-8")
        self.assertEqual(kwargs.get("errors"), "replace")

    def test_write_github_outputs_emits_non_empty_placeholder_matrix_when_skipped(self):
        plan = detect_changes(
            REPO_ROOT,
            self.manifest,
            event_name="pull_request",
            mode="pr",
            changed_files=["README.md"],
        )
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "github_output.txt"
            write_github_outputs(plan, out)
            lines = dict(
                line.split("=", 1) for line in out.read_text(encoding="utf-8").splitlines() if "=" in line
            )
        self.assertEqual(lines["has_static_shards"], "false")
        matrix = json.loads(lines["static_shards_json"])
        self.assertIsInstance(matrix, list)
        self.assertGreaterEqual(len(matrix), 1)


class CiReportingAndAuditTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")

    def test_npm_audit_classifier_separates_registry_infra_from_real_vulnerabilities(self):
        vuln_json = json.dumps(
            {
                "metadata": {
                    "vulnerabilities": {"info": 0, "low": 0, "moderate": 1, "high": 0, "critical": 0}
                }
            }
        )
        cls, msg = classify_npm_audit(1, vuln_json, "")
        self.assertEqual(cls, "functional")
        self.assertIn("moderate", msg.lower())

        infra_json = json.dumps({"error": {"code": "ENOTFOUND", "summary": "getaddrinfo ENOTFOUND registry.npmjs.org"}})
        cls_infra, _ = classify_npm_audit(1, infra_json, "")
        self.assertEqual(cls_infra, "infra")

        cls_503, _ = classify_npm_audit(1, "", "npm error code E503 Service Unavailable")
        self.assertEqual(cls_503, "infra")

        cls_ok, _ = classify_npm_audit(0, '{"metadata":{"vulnerabilities":{"moderate":0}}}', "")
        self.assertEqual(cls_ok, "none")

    def test_process_failure_classifier_does_not_mask_loopback_socket_errors_as_infra(self):
        for err in (
            "AssertionError: expected 1 got 2",
            "Error: connect ECONNREFUSED 127.0.0.1:5214",
            "Error: read ECONNRESET",
            "Error: ETIMEDOUT",
            "FETCH_ERROR: local vite died",
        ):
            with self.subTest(err=err):
                cls, _ = classify_process_failure(1, "", err)
                self.assertEqual(cls, "functional")
        cls_runner, _ = classify_process_failure(1, "", "Runner received a shutdown signal")
        self.assertEqual(cls_runner, "infra")

    def test_flaky_vs_infra_retry_classification(self):
        flaky_case = build_case_result(
            name="check_warning_emphasis",
            suite="e2e-static",
            shard="routing",
            mode="static",
            required=True,
            attempts=[
                {"attempt": 1, "exit_code": 1, "duration_ms": 1000, "failure_class": "functional", "error_summary": "assert"},
                {"attempt": 2, "exit_code": 0, "duration_ms": 900, "failure_class": "none", "error_summary": ""},
            ],
        )
        self.assertEqual(flaky_case["status"], "passed")
        self.assertTrue(flaky_case["flaky"])
        self.assertEqual(flaky_case["infra_retries"], 0)
        self.assertEqual(flaky_case["attempts"], 2)

        infra_case = build_case_result(
            name="npm_audit",
            suite="frontend-checks",
            shard=None,
            mode="static",
            required=True,
            attempts=[
                {"attempt": 1, "exit_code": 1, "duration_ms": 500, "failure_class": "infra", "error_summary": "E503"},
                {"attempt": 2, "exit_code": 0, "duration_ms": 400, "failure_class": "none", "error_summary": ""},
            ],
        )
        self.assertEqual(infra_case["status"], "passed")
        self.assertFalse(infra_case["flaky"])
        self.assertEqual(infra_case["infra_retries"], 1)

    def _write_report(self, directory: Path, filename: str, payload: dict) -> Path:
        path = directory / filename
        path.write_text(json.dumps(payload), encoding="utf-8")
        return path

    def test_quality_gate_allows_docs_only_skipped_jobs(self):
        plan = detect_changes(
            REPO_ROOT,
            self.manifest,
            event_name="pull_request",
            mode="pr",
            changed_files=["README.md"],
        )
        job_results = {
            "changes": "success",
            "frontend-checks": "skipped",
            "terrain-tools": "skipped",
            "build": "skipped",
            "e2e-static": "skipped",
            "e2e-drill-offline": "skipped",
            "e2e-vite": "skipped",
            "e2e-media": "skipped",
        }
        evaluation = evaluate_quality_gate(
            plan=plan, manifest=self.manifest, job_results=job_results, report_files=[]
        )
        self.assertTrue(evaluation["passed"], evaluation["errors"])

    def test_quality_gate_rejects_unexpected_skipped_missing_report_and_flaky(self):
        plan = detect_changes(
            REPO_ROOT,
            self.manifest,
            event_name="workflow_call",
            mode="full",
        )
        # Case 1: required job skipped -> FAIL
        job_results_skip = {j: "success" for j in plan["required_jobs"]}
        job_results_skip["e2e-vite"] = "skipped"
        ev_skip = evaluate_quality_gate(
            plan=plan, manifest=self.manifest, job_results=job_results_skip, report_files=[]
        )
        self.assertFalse(ev_skip["passed"])
        self.assertTrue(any("e2e-vite" in e and "skipped" in e.lower() for e in ev_skip["errors"]))

        # Case 2: all jobs green, all cases reported, 1 flaky -> FAIL (strict Option A)
        all_green = {j: "success" for j in plan["required_jobs"]}
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            reports = []
            # Frontend checks (all 6 required steps) + build (both required steps) + terrain
            fe_cases = [
                build_case_result(
                    name=step_name,
                    suite="frontend-checks",
                    shard=None,
                    mode="static",
                    required=True,
                    attempts=[
                        {"attempt": 1, "exit_code": 1, "duration_ms": 100, "failure_class": "infra", "error_summary": "E503"},
                        {"attempt": 2, "exit_code": 0, "duration_ms": 100, "failure_class": "none", "error_summary": ""},
                    ]
                    if step_name == "npm_audit"
                    else [{"attempt": 1, "exit_code": 0, "duration_ms": 100, "failure_class": "none", "error_summary": ""}],
                )
                for step_name in ("lint", "format_check", "typecheck", "vitest", "viewer_python_tests", "npm_audit")
            ]
            reports.append(
                self._write_report(
                    tmp_dir,
                    "frontend-checks.json",
                    {"suite": "frontend-checks", "cases": fe_cases},
                )
            )
            reports.append(
                self._write_report(
                    tmp_dir,
                    "build.json",
                    {
                        "suite": "build",
                        "cases": [
                            build_case_result(
                                name=step_name,
                                suite="build",
                                shard=None,
                                mode="static",
                                required=True,
                                attempts=[{"attempt": 1, "exit_code": 0, "duration_ms": 100, "failure_class": "none", "error_summary": ""}],
                            )
                            for step_name in ("vite_build", "package_offline")
                        ],
                    },
                )
            )
            reports.append(
                self._write_report(
                    tmp_dir,
                    "terrain-tools.json",
                    {
                        "suite": "terrain-tools",
                        "cases": [
                            build_case_result(
                                name=t["id"],
                                suite="terrain-tools",
                                shard=None,
                                mode="static",
                                required=True,
                                attempts=[{"attempt": 1, "exit_code": 0, "duration_ms": 50, "failure_class": "none", "error_summary": ""}],
                            )
                            for t in self.manifest["terrain_tests"]
                        ],
                    },
                )
            )
            # Group browser cases by shard
            by_shard: dict[str, list[dict]] = {}
            for c in self.manifest["browser_cases"]:
                attempts = [{"attempt": 1, "exit_code": 0, "duration_ms": 50, "failure_class": "none", "error_summary": ""}]
                if c["id"] == "check_warning_emphasis":
                    attempts = [
                        {"attempt": 1, "exit_code": 1, "duration_ms": 50, "failure_class": "functional", "error_summary": "timeout"},
                        {"attempt": 2, "exit_code": 0, "duration_ms": 50, "failure_class": "none", "error_summary": ""},
                    ]
                by_shard.setdefault(c["shard"], []).append(
                    build_case_result(
                        name=c["id"],
                        suite=f"e2e-{c['shard']}",
                        shard=c["shard"],
                        mode=c["mode"],
                        required=True,
                        attempts=attempts,
                    )
                )
            for shard_id, cases in by_shard.items():
                reports.append(
                    self._write_report(
                        tmp_dir,
                        f"e2e-{shard_id}.json",
                        {"suite": f"e2e-{shard_id}", "shard": shard_id, "cases": cases},
                    )
                )

            ev_flaky = evaluate_quality_gate(
                plan=plan, manifest=self.manifest, job_results=all_green, report_files=reports
            )
            self.assertFalse(ev_flaky["passed"])
            self.assertEqual(len(ev_flaky["failed_cases"]), 0)
            self.assertEqual(len(ev_flaky["flaky_cases"]), 1)
            self.assertEqual(ev_flaky["flaky_cases"][0]["name"], "check_warning_emphasis")
            self.assertEqual(len(ev_flaky["infra_retried_cases"]), 1)
            md = render_step_summary(ev_flaky, plan)
            self.assertIn("Flaky", md)
            self.assertIn("check_warning_emphasis", md)

            # Fix the flaky case to clean pass -> should PASS even with infra_retries=1!
            for r in reports:
                if r.name == "e2e-routing.json":
                    data = json.loads(r.read_text(encoding="utf-8"))
                    for item in data["cases"]:
                        if item["name"] == "check_warning_emphasis":
                            item["flaky"] = False
                            item["attempts"] = 1
                            item["attempt_history"] = [item["attempt_history"][-1]]
                    r.write_text(json.dumps(data), encoding="utf-8")

            ev_clean = evaluate_quality_gate(
                plan=plan, manifest=self.manifest, job_results=all_green, report_files=reports
            )
            self.assertTrue(ev_clean["passed"], ev_clean["errors"])

            # Empty shard or missing case -> FAIL
            for r in reports:
                if r.name == "e2e-vite.json":
                    r.write_text(json.dumps({"suite": "e2e-vite", "shard": "vite", "cases": []}), encoding="utf-8")
            ev_empty = evaluate_quality_gate(
                plan=plan, manifest=self.manifest, job_results=all_green, report_files=reports
            )
            self.assertFalse(ev_empty["passed"])
            self.assertIn("vite", ev_empty["empty_shards"])
            self.assertIn("check_gis_storage_sync", ev_empty["missing_cases"])

            # Partial frontend-checks or build report missing required steps -> FAIL
            for r in reports:
                if r.name == "frontend-checks.json":
                    r.write_text(json.dumps({"suite": "frontend-checks", "cases": []}), encoding="utf-8")
                if r.name == "build.json":
                    r.write_text(json.dumps({"suite": "build", "cases": [fe_cases[0]]}), encoding="utf-8")
            ev_partial = evaluate_quality_gate(
                plan=plan, manifest=self.manifest, job_results=all_green, report_files=reports
            )
            self.assertFalse(ev_partial["passed"])
            self.assertIn("npm_audit", ev_partial["missing_cases"])
            self.assertIn("package_offline", ev_partial["missing_cases"])


class CiRunnerRuntimeTests(unittest.TestCase):
    def test_default_retries_policy_matches_spec(self):
        self.assertEqual(default_retries_for_mode("pr"), 0)
        self.assertEqual(default_retries_for_mode("extended"), 0)
        self.assertEqual(default_retries_for_mode("full"), 1)
        self.assertEqual(default_retries_for_mode("release"), 0)

    def test_managed_server_cleans_up_on_exception(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "dist").mkdir()
            (root / "dist" / "index.html").write_text("<h1>ok</h1>", encoding="utf-8")
            log_path = root / "server.log"
            captured_port = None
            with self.assertRaises(RuntimeError):
                with managed_server("static", root, log_path) as url:
                    captured_port = int(url.rsplit(":", 1)[1])
                    raise RuntimeError("boom")
            # Port must be closed / bindable again after context exit
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", captured_port))

    def test_pick_free_port_returns_ephemeral_port(self):
        port = pick_free_port()
        self.assertGreater(port, 1024)

    def test_run_with_policy_persists_failure_log_surfaces_output_and_handles_utf8(self):
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp) / "logs"
            code = (
                "import sys; "
                "sys.stdout.buffer.write('Chế Tạo ✓ line1\\nDETAILED_DIAGNOSTIC_MARKER\\n'.encode('utf-8')); "
                "sys.stderr.buffer.write('Traceback line\\nFINAL_ERR_LINE\\n'.encode('utf-8')); "
                "sys.exit(1)"
            )
            buf = io.StringIO()
            with redirect_stdout(buf):
                res = _run_with_policy(
                    name="utf8_fail",
                    suite="unit-test",
                    shard=None,
                    mode="static",
                    required=True,
                    cmd=[sys.executable, "-c", code],
                    cwd=REPO_ROOT,
                    functional_retries=0,
                    logs_dir=logs_dir,
                )
            self.assertEqual(res["status"], "failed")
            log_file = logs_dir / "unit-test-utf8_fail-attempt1.log"
            self.assertTrue(log_file.is_file(), f"Expected failure log at {log_file}")
            log_text = log_file.read_text(encoding="utf-8")
            self.assertIn("DETAILED_DIAGNOSTIC_MARKER", log_text)
            self.assertIn("Chế Tạo ✓", log_text)
            self.assertIn("DETAILED_DIAGNOSTIC_MARKER", buf.getvalue())

    def test_managed_server_kills_child_process_tree_on_exit(self):
        # Verify Windows Win32 Job Object / POSIX killpg kills grandchildren spawned by server.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            child_port = pick_free_port()
            # Wrapper spawns a grandchild listening on child_port, plus a static dist server
            wrapper = root / "spawn_tree.py"
            wrapper.write_text(
                "import http.server, socketserver, subprocess, sys, time\n"
                "main_port, child_port = int(sys.argv[1]), int(sys.argv[2])\n"
                "grand = subprocess.Popen([sys.executable, '-m', 'http.server', str(child_port), '--bind', '127.0.0.1'])\n"
                "class Q(http.server.SimpleHTTPRequestHandler):\n"
                "    def log_message(self, *a): pass\n"
                "with socketserver.TCPServer(('127.0.0.1', main_port), Q) as srv:\n"
                "    srv.serve_forever()\n",
                encoding="utf-8",
            )
            log_path = root / "tree.log"
            with mock.patch("scripts.ci._server_command", return_value=[sys.executable, str(wrapper), "{port}", str(child_port)]):
                with managed_server("static", root, log_path):
                    # Wait briefly for grandchild to bind child_port
                    import time
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline:
                        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                            if probe.connect_ex(("127.0.0.1", child_port)) == 0:
                                break
                        time.sleep(0.05)
            # After managed_server exits, grandchild must also be terminated -> child_port bindable!
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as check_sock:
                check_sock.bind(("127.0.0.1", child_port))

    def test_terrain_tools_fails_when_only_matches_nothing(self):
        import argparse
        rc = cmd_terrain_tools(argparse.Namespace(mode="pr", only=["test_nonexistent_typo"]))
        self.assertNotEqual(rc, 0)

    def test_cmd_all_clears_stale_reports_and_reaches_quality_gate_when_build_fails(self):
        import argparse
        with tempfile.TemporaryDirectory() as tmp:
            fake_artifacts = Path(tmp) / "artifacts"
            stale = fake_artifacts / "reports" / "e2e-media.json"
            stale.parent.mkdir(parents=True)
            stale.write_text('{"suite":"e2e-media","cases":[]}', encoding="utf-8")

            captured_jobs = {}
            def fake_qg(ns):
                captured_jobs.update(json.loads(ns.job_results_json))
                return 1

            called_shards = []
            def fake_e2e(ns):
                called_shards.append(ns.shard)
                return 0

            with (
                mock.patch("scripts.ci._artifacts_dir", return_value=fake_artifacts),
                mock.patch("scripts.ci.cmd_validate_suites", return_value=0),
                mock.patch("scripts.ci.cmd_frontend", return_value=0),
                mock.patch("scripts.ci.cmd_terrain_tools", return_value=0),
                mock.patch("scripts.ci.cmd_build", return_value=1),
                mock.patch("scripts.ci.cmd_e2e", side_effect=fake_e2e),
                mock.patch("scripts.ci.cmd_quality_gate", side_effect=fake_qg),
            ):
                rc = cmd_all(argparse.Namespace(mode="pr", retries=0, chrome=None))
            self.assertEqual(rc, 1)
            self.assertFalse(stale.exists(), "Stale e2e-media.json must be cleared at start of cmd_all")
            self.assertEqual(captured_jobs.get("build"), "failure")
            self.assertEqual(captured_jobs.get("e2e-static"), "skipped")
            self.assertEqual(captured_jobs.get("e2e-drill-offline"), "skipped")
            self.assertEqual(captured_jobs.get("e2e-media"), "skipped")
            self.assertEqual(called_shards, ["vite"])


if __name__ == "__main__":
    unittest.main()
