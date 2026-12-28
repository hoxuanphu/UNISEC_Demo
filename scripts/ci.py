"""Unified cross-platform CI runner for DEAR (Windows local & Linux GitHub Actions)."""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.ci_changes import detect_changes, write_github_outputs
from scripts.ci_manifest import (
    DEFAULT_MANIFEST_REL,
    VALID_MODES,
    load_manifest,
    select_browser_cases,
    select_terrain_tests,
    validate_manifest,
)
from scripts.ci_reporting import (
    build_case_result,
    classify_npm_audit,
    classify_process_failure,
    evaluate_quality_gate,
    render_step_summary,
    write_suite_report,
)

MAX_INFRA_RETRIES = 2
FAILURE_TAIL_LINES = 120


def default_retries_for_mode(mode: str) -> int:
    if mode not in VALID_MODES:
        raise ValueError(f"Unsupported CI mode: {mode!r}")
    return 1 if mode == "full" else 0


def _npm_exe() -> str:
    return shutil.which("npm") or ("npm.cmd" if os.name == "nt" else "npm")


def _node_exe() -> str:
    return shutil.which("node") or "node"


def _child_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_for_http(
    url: str, timeout_s: float = 60.0, proc: subprocess.Popen[Any] | None = None
) -> None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout_s
    last_error = "timeout"
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            raise RuntimeError(f"Server exited prematurely with code {proc.returncode}")
        try:
            req_timeout = min(5.0, max(0.5, deadline - time.monotonic()))
            with opener.open(url, timeout=req_timeout) as resp:
                if resp.status < 500:
                    return
        except urllib.error.HTTPError as exc:
            if exc.code < 500:
                return
            last_error = f"HTTP {exc.code}"
        except Exception as exc:  # noqa: BLE001
            last_error = str(exc)
        time.sleep(0.25)
    raise RuntimeError(f"Server at {url} did not become ready within {timeout_s}s ({last_error})")


def _attach_windows_kill_job(proc: subprocess.Popen[Any]) -> int | None:
    """Attach a Windows child process to a Job Object configured with KILL_ON_JOB_CLOSE."""
    if os.name != "nt":
        return None
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
        kernel32.CreateJobObjectW.restype = ctypes.c_void_p
        kernel32.SetInformationJobObject.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        kernel32.SetInformationJobObject.restype = ctypes.c_int
        kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        kernel32.AssignProcessToJobObject.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int

        class _BasicLimit(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.c_uint32),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.c_uint32),
                ("SchedulingClass", ctypes.c_uint32),
            ]

        class _IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class _ExtendedLimit(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimit),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None

        info = _ExtendedLimit()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok_info = kernel32.SetInformationJobObject(
            job, 9, ctypes.byref(info), ctypes.sizeof(info)
        )
        if not ok_info:
            kernel32.CloseHandle(job)
            return None

        proc_handle = getattr(proc, "_handle", None)
        if not proc_handle or not kernel32.AssignProcessToJobObject(job, int(proc_handle)):
            kernel32.CloseHandle(job)
            return None
        return int(job)
    except Exception:  # noqa: BLE001
        return None


def _close_windows_job(job_handle: int | None) -> None:
    if job_handle is None or os.name != "nt":
        return
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.TerminateJobObject.restype = ctypes.c_int
        kernel32.QueryInformationJobObject.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32),
        ]
        kernel32.QueryInformationJobObject.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int

        class _BasicAccounting(ctypes.Structure):
            _fields_ = [
                ("TotalUserTime", ctypes.c_int64),
                ("TotalKernelTime", ctypes.c_int64),
                ("ThisPeriodTotalUserTime", ctypes.c_int64),
                ("ThisPeriodTotalKernelTime", ctypes.c_int64),
                ("TotalPageFaultCount", ctypes.c_uint32),
                ("TotalProcesses", ctypes.c_uint32),
                ("ActiveProcesses", ctypes.c_uint32),
                ("TotalTerminatedProcesses", ctypes.c_uint32),
            ]

        kernel32.TerminateJobObject(job_handle, 1)
        acct = _BasicAccounting()
        ret_len = ctypes.c_uint32(0)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            ok = kernel32.QueryInformationJobObject(
                job_handle, 1, ctypes.byref(acct), ctypes.sizeof(acct), ctypes.byref(ret_len)
            )
            if not ok or acct.ActiveProcesses == 0:
                break
            time.sleep(0.02)
        kernel32.CloseHandle(job_handle)
    except Exception:  # noqa: BLE001
        pass


def _terminate_process_tree(proc: subprocess.Popen[Any], job_handle: int | None = None) -> None:
    if job_handle is not None:
        _close_windows_job(job_handle)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            proc.kill()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def _server_command(mode: str, viewer_dir: Path, port: int) -> list[str]:
    if mode == "static":
        return [
            sys.executable,
            "-m",
            "http.server",
            str(port),
            "--bind",
            "127.0.0.1",
            "--directory",
            "dist",
        ]
    if mode == "vite":
        vite_bin = viewer_dir.resolve() / "node_modules" / "vite" / "bin" / "vite.js"
        return [
            _node_exe(),
            str(vite_bin),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--strictPort",
        ]
    raise ValueError(f"managed_server only supports static/vite, got {mode!r}")


@contextmanager
def managed_server(mode: str, viewer_dir: Path, log_path: Path) -> Iterator[str]:
    port = pick_free_port()
    url = f"http://127.0.0.1:{port}"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    raw_cmd = _server_command(mode, viewer_dir, port)
    cmd = [arg.replace("{port}", str(port)) for arg in raw_cmd]

    with log_path.open("w", encoding="utf-8") as log_file:
        popen_kwargs: dict[str, Any] = {
            "cwd": viewer_dir,
            "stdout": log_file,
            "stderr": subprocess.STDOUT,
            "env": _child_env(),
        }
        if os.name != "nt":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, **popen_kwargs)
        job_handle = _attach_windows_kill_job(proc)
        try:
            _wait_for_http(url, timeout_s=60.0, proc=proc)
            yield url
        finally:
            _terminate_process_tree(proc, job_handle=job_handle)


def _persist_and_surface_failure(
    *,
    logs_dir: Path | None,
    suite: str,
    name: str,
    attempt_no: int,
    cmd: list[str],
    rc: int,
    stdout: str,
    stderr: str,
) -> Path | None:
    safe_suite = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in suite)
    safe_name = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in name)
    log_path: Path | None = None
    body = (
        f"$ {' '.join(cmd)}\n"
        f"exit_code={rc}\n"
        f"--- STDOUT ---\n{stdout}\n"
        f"--- STDERR ---\n{stderr}\n"
    )
    if logs_dir is not None:
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = logs_dir / f"{safe_suite}-{safe_name}-attempt{attempt_no}.log"
        log_path.write_text(body, encoding="utf-8", errors="replace")

    combined_lines = (stdout + "\n" + stderr).splitlines()
    tail_lines = [ln for ln in combined_lines if ln.strip()][-FAILURE_TAIL_LINES:]
    if tail_lines:
        in_gha = os.environ.get("GITHUB_ACTIONS", "").lower() == "true"
        if in_gha:
            print(f"::group::Failure output: [{suite}] {name} (attempt {attempt_no})", flush=True)
        for line in tail_lines:
            print(f"  | {line}", flush=True)
        if log_path is not None:
            print(f"  | full log: {log_path}", flush=True)
        if in_gha:
            print("::endgroup::", flush=True)
    return log_path


def _run_with_policy(
    *,
    name: str,
    suite: str,
    shard: str | None,
    mode: str,
    required: bool,
    cmd: list[str],
    cwd: Path,
    functional_retries: int,
    classifier: Callable[[int, str, str], tuple[str, str]] = classify_process_failure,
    timeout_s: int | None = None,
    logs_dir: Path | None = None,
) -> dict[str, Any]:
    attempts: list[dict[str, Any]] = []
    func_failures = 0
    infra_failures = 0

    while True:
        attempt_no = len(attempts) + 1
        t0 = time.monotonic()
        try:
            proc = subprocess.run(
                cmd,
                cwd=cwd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=_child_env(),
                timeout=timeout_s,
                check=False,
            )
            rc = proc.returncode
            stdout = proc.stdout or ""
            stderr = proc.stderr or ""
            failure_class, summary = classifier(rc, stdout, stderr)
        except subprocess.TimeoutExpired as exc:
            rc = 124
            stdout = (
                exc.stdout.decode("utf-8", errors="replace")
                if isinstance(exc.stdout, bytes)
                else (exc.stdout or "")
            )
            stderr = (
                exc.stderr.decode("utf-8", errors="replace")
                if isinstance(exc.stderr, bytes)
                else (exc.stderr or "")
            )
            failure_class = "functional"
            summary = f"Command timed out after {timeout_s}s"

        duration_ms = int((time.monotonic() - t0) * 1000)
        attempt_entry: dict[str, Any] = {
            "attempt": attempt_no,
            "exit_code": rc,
            "duration_ms": duration_ms,
            "failure_class": failure_class,
            "error_summary": summary,
        }
        attempts.append(attempt_entry)

        status_label = "PASS" if rc == 0 else f"FAIL({failure_class})"
        print(
            f"[{suite}] {name} attempt={attempt_no} -> {status_label} ({duration_ms}ms)",
            flush=True,
        )
        if rc != 0:
            if summary:
                print(f"  detail: {summary}", flush=True)
            log_path = _persist_and_surface_failure(
                logs_dir=logs_dir,
                suite=suite,
                name=name,
                attempt_no=attempt_no,
                cmd=cmd,
                rc=rc,
                stdout=stdout,
                stderr=stderr,
            )
            if log_path is not None:
                attempt_entry["log_file"] = str(log_path)

        if rc == 0:
            break
        if failure_class == "infra":
            infra_failures += 1
            if infra_failures <= MAX_INFRA_RETRIES:
                time.sleep(min(2 * infra_failures, 5))
                continue
            break
        func_failures += 1
        if func_failures <= functional_retries:
            continue
        break

    return build_case_result(
        name=name,
        suite=suite,
        shard=shard,
        mode=mode,
        required=required,
        attempts=attempts,
    )


def _artifacts_dir(manifest: dict[str, Any], repo_root: Path) -> Path:
    return repo_root / manifest.get("paths", {}).get("artifacts", "artifacts")


def _expand_args(args: list[str], artifacts_dir: Path) -> list[str]:
    artifacts_str = str(artifacts_dir.resolve())
    return [arg.replace("{artifacts}", artifacts_str) for arg in args]


def cmd_validate_suites(args: argparse.Namespace) -> int:
    manifest_path = Path(args.manifest) if args.manifest else (REPO_ROOT / DEFAULT_MANIFEST_REL)
    errors = validate_manifest(REPO_ROOT, manifest_path)
    if errors:
        print(f"Suite manifest validation FAILED ({len(errors)} error(s)):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    manifest = load_manifest(manifest_path)
    print(
        f"Suite manifest valid: {len(manifest['browser_cases'])} active browser cases, "
        f"{len(manifest['excluded_browser_scripts'])} excluded browser scripts, "
        f"{len(manifest['terrain_tests'])} active terrain tests, "
        f"{len(manifest['shards'])} shards."
    )
    return 0


def cmd_changes(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    mode = args.mode or os.environ.get("EFFECTIVE_MODE") or "pr"
    event_name = args.event_name or os.environ.get("GITHUB_EVENT_NAME") or "local"
    plan = detect_changes(
        REPO_ROOT,
        manifest,
        event_name=event_name,
        mode=mode,
        base_sha=args.base_sha,
        head_sha=args.head_sha,
        changed_files=args.changed_file if args.changed_file is not None else None,
    )
    plan_out = (
        Path(args.plan_out)
        if args.plan_out
        else (_artifacts_dir(manifest, REPO_ROOT) / "reports" / "changes-plan.json")
    )
    plan_out.parent.mkdir(parents=True, exist_ok=True)
    plan_out.write_text(json.dumps(plan, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.github_output:
        write_github_outputs(plan, Path(args.github_output))
    print(json.dumps(plan, indent=2))
    return 0


def cmd_frontend(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    viewer_dir = REPO_ROOT / manifest["paths"]["viewer"]
    artifacts = _artifacts_dir(manifest, REPO_ROOT)
    logs_dir = artifacts / "logs"
    npm = _npm_exe()

    steps: list[tuple[str, list[str], Callable[[int, str, str], tuple[str, str]]]] = [
        ("lint", [npm, "run", "lint"], classify_process_failure),
        ("format_check", [npm, "run", "format:check"], classify_process_failure),
        ("typecheck", [npm, "run", "typecheck"], classify_process_failure),
        ("vitest", [npm, "test"], classify_process_failure),
        (
            "viewer_python_tests",
            [sys.executable, "-m", "unittest", "discover", "-s", "scripts", "-p", "test_*.py"],
            classify_process_failure,
        ),
        (
            "npm_audit",
            [npm, "audit", "--audit-level=moderate", "--json"],
            classify_npm_audit,
        ),
    ]
    results = [
        _run_with_policy(
            name=name,
            suite="frontend-checks",
            shard=None,
            mode="static",
            required=True,
            cmd=cmd,
            cwd=viewer_dir,
            functional_retries=0,
            classifier=clf,
            logs_dir=logs_dir,
        )
        for name, cmd, clf in steps
    ]
    write_suite_report(
        artifacts / "reports" / "frontend-checks.json",
        suite="frontend-checks",
        cases=results,
        mode=args.mode,
    )
    return 0 if all(r["status"] == "passed" for r in results) else 1


def cmd_build(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    viewer_dir = REPO_ROOT / manifest["paths"]["viewer"]
    artifacts = _artifacts_dir(manifest, REPO_ROOT)
    logs_dir = artifacts / "logs"
    npm = _npm_exe()

    steps = [
        ("vite_build", [npm, "run", "build"]),
        (
            "package_offline",
            [
                sys.executable,
                "scripts/package_workspace.py",
                "--output",
                "dist-release/dear-offline.zip",
            ],
        ),
    ]
    results = [
        _run_with_policy(
            name=name,
            suite="build",
            shard=None,
            mode="static",
            required=True,
            cmd=cmd,
            cwd=viewer_dir,
            functional_retries=0,
            logs_dir=logs_dir,
        )
        for name, cmd in steps
    ]
    write_suite_report(
        artifacts / "reports" / "build.json",
        suite="build",
        cases=results,
        mode=args.mode,
    )
    return 0 if all(r["status"] == "passed" for r in results) else 1


def cmd_terrain_tools(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    artifacts = _artifacts_dir(manifest, REPO_ROOT)
    logs_dir = artifacts / "logs"
    tests_dir = manifest["paths"]["terrain_tests"]
    selected = select_terrain_tests(manifest, mode=args.mode, only=args.only)

    if not selected:
        print(
            f"No terrain tests matched mode={args.mode!r}, only={args.only!r}.",
            file=sys.stderr,
        )
        return 1
    if args.only:
        matched_ids = {t["id"] for t in selected} | {
            t["script"].removesuffix(".py") for t in selected
        }
        unmatched = [o for o in args.only if o.removesuffix(".py") not in matched_ids]
        if unmatched:
            print(f"Unmatched terrain test filter(s): {', '.join(unmatched)}", file=sys.stderr)
            return 1

    results = [
        _run_with_policy(
            name=item["id"],
            suite="terrain-tools",
            shard=None,
            mode="static",
            required=True,
            cmd=[
                sys.executable,
                "-m",
                "unittest",
                "discover",
                "-s",
                tests_dir,
                "-p",
                item["script"],
            ],
            cwd=REPO_ROOT,
            functional_retries=0,
            logs_dir=logs_dir,
        )
        for item in selected
    ]
    write_suite_report(
        artifacts / "reports" / "terrain-tools.json",
        suite="terrain-tools",
        cases=results,
        mode=args.mode,
    )
    return 0 if all(r["status"] == "passed" for r in results) else 1


def cmd_e2e(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    viewer_dir = REPO_ROOT / manifest["paths"]["viewer"]
    artifacts = _artifacts_dir(manifest, REPO_ROOT)
    logs_dir = artifacts / "logs"

    changed_flags: dict[str, bool] = {}
    if args.plan and Path(args.plan).is_file():
        plan_data = json.loads(Path(args.plan).read_text(encoding="utf-8"))
        changed_flags = plan_data.get("flags", {})

    cases = select_browser_cases(
        manifest,
        mode=args.mode,
        shard=args.shard,
        only=args.only,
        changed_flags=changed_flags,
    )
    if not cases:
        print(
            f"No browser cases selected for mode={args.mode!r}, shard={args.shard!r}, only={args.only!r}.",
            file=sys.stderr,
        )
        return 1
    if args.only:
        matched_ids = {c["id"] for c in cases} | {
            c["script"].removesuffix(".py") for c in cases
        }
        unmatched = [o for o in args.only if o.removesuffix(".py") not in matched_ids]
        if unmatched:
            print(f"Unmatched browser test filter(s): {', '.join(unmatched)}", file=sys.stderr)
            return 1

    retries = args.retries if args.retries is not None else default_retries_for_mode(args.mode)
    suite_name = f"e2e-{args.shard}" if args.shard else "e2e"
    results: list[dict[str, Any]] = []

    by_runtime: dict[str, list[dict[str, Any]]] = {}
    for case in cases:
        by_runtime.setdefault(case["mode"], []).append(case)

    def run_case(case: dict[str, Any], base_url: str | None) -> dict[str, Any]:
        cmd = [sys.executable, f"scripts/{case['script']}"]
        extra_args = _expand_args(list(case.get("args", [])), artifacts)
        if base_url is not None:
            cmd.extend(["--url", base_url])
        cmd.extend(extra_args)
        if args.chrome:
            cmd.extend(["--chrome", args.chrome])
        return _run_with_policy(
            name=case["id"],
            suite=suite_name,
            shard=case["shard"],
            mode=case["mode"],
            required=True,
            cmd=cmd,
            cwd=viewer_dir,
            functional_retries=retries,
            logs_dir=logs_dir,
        )

    for runtime_mode in ("static", "vite", "drill", "offline"):
        group = by_runtime.get(runtime_mode, [])
        if not group:
            continue
        if runtime_mode in ("static", "vite"):
            log_path = logs_dir / f"{suite_name}-{runtime_mode}-server.log"
            with managed_server(runtime_mode, viewer_dir, log_path) as url:
                for case in group:
                    results.append(run_case(case, url))
        else:
            for case in group:
                results.append(run_case(case, None))

    write_suite_report(
        artifacts / "reports" / f"{suite_name}.json",
        suite=suite_name,
        shard=args.shard,
        mode=args.mode,
        cases=results,
    )
    # Strict policy: fail if any case failed OR was flaky.
    return 0 if all(r["status"] == "passed" and not r["flaky"] for r in results) else 1


def cmd_quality_gate(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    artifacts = _artifacts_dir(manifest, REPO_ROOT)
    plan_path = Path(args.plan) if args.plan else (artifacts / "reports" / "changes-plan.json")
    job_results_raw = args.job_results_json or os.environ.get("JOB_RESULTS_JSON") or "{}"
    job_results = json.loads(job_results_raw)
    if plan_path.is_file():
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
    else:
        plan = {
            "effective_mode": os.environ.get("EFFECTIVE_MODE", "pr"),
            "event_name": os.environ.get("GITHUB_EVENT_NAME", "unknown"),
            "reason": "missing_changes_plan",
            "flags": {},
            "static_shards": [],
            "required_jobs": ["changes"],
        }

    reports_root = Path(args.reports_dir) if args.reports_dir else (artifacts / "reports")
    report_files = sorted(reports_root.rglob("*.json")) if reports_root.exists() else []

    evaluation = evaluate_quality_gate(
        plan=plan,
        manifest=manifest,
        job_results=job_results,
        report_files=report_files,
    )
    if not plan_path.is_file():
        evaluation["errors"].insert(0, f"Missing changes plan artifact: {plan_path}")
        evaluation["passed"] = False

    out_path = artifacts / "reports" / "quality-gate.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(evaluation, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    summary = render_step_summary(evaluation, plan)
    print(summary)
    if args.step_summary:
        summary_path = Path(args.step_summary)
        summary_path.parent.mkdir(parents=True, exist_ok=True)
        with summary_path.open("a", encoding="utf-8") as fh:
            fh.write(summary + "\n")
    return 0 if evaluation["passed"] else 1


def cmd_all(args: argparse.Namespace) -> int:
    manifest = load_manifest(REPO_ROOT / DEFAULT_MANIFEST_REL)
    if cmd_validate_suites(argparse.Namespace(manifest=None)) != 0:
        return 1

    reports_dir = _artifacts_dir(manifest, REPO_ROOT) / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    # Clear stale reports from earlier local runs so quality-gate sees only this invocation.
    for stale in reports_dir.glob("*.json"):
        stale.unlink()

    plan = detect_changes(REPO_ROOT, manifest, event_name="local", mode=args.mode)
    plan_path = reports_dir / "changes-plan.json"
    plan_path.write_text(json.dumps(plan, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    job_results: dict[str, str] = {"changes": "success"}
    rc_fe = cmd_frontend(argparse.Namespace(mode=args.mode))
    job_results["frontend-checks"] = "success" if rc_fe == 0 else "failure"

    rc_tt = cmd_terrain_tools(argparse.Namespace(mode=args.mode, only=None))
    job_results["terrain-tools"] = "success" if rc_tt == 0 else "failure"

    rc_build = cmd_build(argparse.Namespace(mode=args.mode))
    job_results["build"] = "success" if rc_build == 0 else "failure"

    # Vite E2E depends only on changes (not build), matching dear-web.yml.
    rc_vite = cmd_e2e(
        argparse.Namespace(
            mode=args.mode,
            shard="vite",
            only=None,
            retries=args.retries,
            chrome=args.chrome,
            plan=str(plan_path),
        )
    )
    job_results["e2e-vite"] = "success" if rc_vite == 0 else "failure"

    if rc_build != 0:
        job_results["e2e-static"] = "skipped"
        job_results["e2e-drill-offline"] = "skipped"
        job_results["e2e-media"] = "skipped"
    else:
        static_ok = True
        for shard in plan["static_shards"]:
            rc = cmd_e2e(
                argparse.Namespace(
                    mode=args.mode,
                    shard=shard["id"],
                    only=None,
                    retries=args.retries,
                    chrome=args.chrome,
                    plan=str(plan_path),
                )
            )
            static_ok = static_ok and (rc == 0)
        job_results["e2e-static"] = "success" if static_ok else "failure"

        rc_do = cmd_e2e(
            argparse.Namespace(
                mode=args.mode,
                shard="drill-offline",
                only=None,
                retries=args.retries,
                chrome=args.chrome,
                plan=str(plan_path),
            )
        )
        job_results["e2e-drill-offline"] = "success" if rc_do == 0 else "failure"

        if plan["run_e2e_media"]:
            rc_media = cmd_e2e(
                argparse.Namespace(
                    mode=args.mode,
                    shard="media",
                    only=None,
                    retries=args.retries,
                    chrome=args.chrome,
                    plan=str(plan_path),
                )
            )
            job_results["e2e-media"] = "success" if rc_media == 0 else "failure"
        else:
            job_results["e2e-media"] = "skipped"

    return cmd_quality_gate(
        argparse.Namespace(
            plan=str(plan_path),
            job_results_json=json.dumps(job_results),
            reports_dir=str(reports_dir),
            step_summary=None,
        )
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="DEAR unified CI runner (local & GitHub Actions)")
    sub = parser.add_subparsers(dest="command", required=True)

    p_val = sub.add_parser("validate-suites", help="Verify ci_suites.json completeness & consistency")
    p_val.add_argument("--manifest", help="Optional override path to ci_suites.json")
    p_val.set_defaults(func=cmd_validate_suites)

    p_chg = sub.add_parser("changes", help="Detect changed subsystems and emit required jobs")
    p_chg.add_argument("--mode", choices=VALID_MODES, default=None)
    p_chg.add_argument("--event-name", default=None)
    p_chg.add_argument("--base-sha", default=None)
    p_chg.add_argument("--head-sha", default=None)
    p_chg.add_argument("--changed-file", action="append", default=None)
    p_chg.add_argument("--github-output", default=None)
    p_chg.add_argument("--plan-out", default=None)
    p_chg.set_defaults(func=cmd_changes)

    p_fe = sub.add_parser(
        "frontend", help="Run lint, format, typecheck, vitest, viewer Python tests, npm audit"
    )
    p_fe.add_argument("--mode", choices=VALID_MODES, default="pr")
    p_fe.set_defaults(func=cmd_frontend)

    p_bld = sub.add_parser("build", help="Build viewer dist/ and offline ZIP package")
    p_bld.add_argument("--mode", choices=VALID_MODES, default="pr")
    p_bld.set_defaults(func=cmd_build)

    p_tt = sub.add_parser("terrain-tools", help="Run DEM_to_3D/tests unittest suites")
    p_tt.add_argument("--mode", choices=VALID_MODES, default="pr")
    p_tt.add_argument("--only", action="append", default=None)
    p_tt.set_defaults(func=cmd_terrain_tools)

    p_e2e = sub.add_parser("e2e", help="Run Playwright E2E checks for a shard/mode")
    p_e2e.add_argument("--mode", choices=VALID_MODES, default="pr")
    p_e2e.add_argument("--shard", default=None)
    p_e2e.add_argument("--only", action="append", default=None)
    p_e2e.add_argument("--retries", type=int, default=None)
    p_e2e.add_argument("--chrome", default=None)
    p_e2e.add_argument("--plan", default=None)
    p_e2e.set_defaults(func=cmd_e2e)

    p_qg = sub.add_parser("quality-gate", help="Aggregate reports and enforce CI quality gate")
    p_qg.add_argument("--plan", default=None)
    p_qg.add_argument("--job-results-json", default=None)
    p_qg.add_argument("--reports-dir", default=None)
    p_qg.add_argument("--step-summary", default=None)
    p_qg.set_defaults(func=cmd_quality_gate)

    p_all = sub.add_parser("all", help="Run full local CI pipeline for the selected mode")
    p_all.add_argument("--mode", choices=VALID_MODES, default="pr")
    p_all.add_argument("--retries", type=int, default=None)
    p_all.add_argument("--chrome", default=None)
    p_all.set_defaults(func=cmd_all)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
