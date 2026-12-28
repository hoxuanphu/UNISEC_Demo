"""Structured CI reporting, error classification, quality gate, and Step Summary."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from scripts.ci_manifest import select_browser_cases, select_terrain_tests

NPM_AUDIT_INFRA_PATTERNS = (
    re.compile(r"\bENOTFOUND\b", re.IGNORECASE),
    re.compile(r"\bEAI_AGAIN\b", re.IGNORECASE),
    re.compile(r"\bETIMEDOUT\b", re.IGNORECASE),
    re.compile(r"\bECONNRESET\b", re.IGNORECASE),
    re.compile(r"\bECONNREFUSED\b", re.IGNORECASE),
    re.compile(r"\bE50[0234]\b", re.IGNORECASE),
    re.compile(r"Temporary failure in name resolution", re.IGNORECASE),
    re.compile(r"\b50[234]\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout)", re.IGNORECASE),
    re.compile(r"Runner received a shutdown signal", re.IGNORECASE),
    re.compile(r"FETCH_ERROR", re.IGNORECASE),
)

# Strictly runner/OS interruption signals for offline/loopback test suites:
# never mask loopback socket crashes (ECONNREFUSED/ECONNRESET/FETCH_ERROR) as infra.
PROCESS_INFRA_PATTERNS = (
    re.compile(r"Runner received a shutdown signal", re.IGNORECASE),
    re.compile(r"The hosted runner .* lost communication with the server", re.IGNORECASE),
)


def _tail_line(stdout: str, stderr: str) -> str:
    for text in (stderr, stdout):
        lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
        if lines:
            return lines[-1][:300]
    return ""


def classify_npm_audit(returncode: int, stdout: str, stderr: str) -> tuple[str, str]:
    if returncode == 0:
        return "none", ""
    combined = f"{stdout}\n{stderr}"
    parsed: dict[str, Any] | None = None
    try:
        data = json.loads(stdout)
        if isinstance(data, dict):
            parsed = data
    except Exception:  # noqa: BLE001
        parsed = None

    if parsed is not None:
        meta = parsed.get("metadata")
        if isinstance(meta, dict) and isinstance(meta.get("vulnerabilities"), dict):
            vulns = meta["vulnerabilities"]
            mod = int(vulns.get("moderate", 0))
            high = int(vulns.get("high", 0))
            crit = int(vulns.get("critical", 0))
            return (
                "functional",
                f"npm audit vulnerabilities >= moderate: moderate={mod}, high={high}, critical={crit}",
            )
        err = parsed.get("error")
        if isinstance(err, dict):
            err_text = f"{err.get('code', '')} {err.get('summary', '')} {err.get('detail', '')}"
            if any(pat.search(err_text) for pat in NPM_AUDIT_INFRA_PATTERNS):
                return "infra", err_text.strip()[:300]

    if any(pat.search(combined) for pat in NPM_AUDIT_INFRA_PATTERNS):
        return "infra", _tail_line(stdout, stderr) or "npm registry infrastructure error"
    return "functional", _tail_line(stdout, stderr) or f"npm audit exited {returncode}"


def classify_process_failure(returncode: int, stdout: str, stderr: str) -> tuple[str, str]:
    if returncode == 0:
        return "none", ""
    combined = f"{stdout}\n{stderr}"
    if any(pat.search(combined) for pat in PROCESS_INFRA_PATTERNS):
        return "infra", _tail_line(stdout, stderr) or f"infrastructure failure (rc={returncode})"
    return "functional", _tail_line(stdout, stderr) or f"process exited with code {returncode}"


def build_case_result(
    *,
    name: str,
    suite: str,
    shard: str | None,
    mode: str,
    required: bool,
    attempts: list[dict[str, Any]],
) -> dict[str, Any]:
    if not attempts:
        raise ValueError(f"Case {name!r} must have at least one attempt")
    final_passed = attempts[-1]["exit_code"] == 0
    status = "passed" if final_passed else "failed"
    prior = attempts[:-1]
    flaky = final_passed and any(a.get("failure_class") == "functional" for a in prior)
    infra_retries = sum(1 for a in prior if a.get("failure_class") == "infra")
    total_ms = sum(int(a.get("duration_ms", 0)) for a in attempts)
    return {
        "name": name,
        "suite": suite,
        "shard": shard,
        "mode": mode,
        "status": status,
        "duration_ms": total_ms,
        "attempts": len(attempts),
        "flaky": flaky,
        "infra_retries": infra_retries,
        "required": required,
        "attempt_history": attempts,
    }


def write_suite_report(
    report_path: Path,
    *,
    suite: str,
    cases: list[dict[str, Any]],
    shard: str | None = None,
    mode: str | None = None,
) -> Path:
    report_path.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = {
        "suite": suite,
        "shard": shard,
        "mode": mode,
        "cases": cases,
    }
    report_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return report_path


def _normalize_job_results(raw: dict[str, Any]) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for job_id, value in raw.items():
        if isinstance(value, dict) and "result" in value:
            normalized[job_id] = str(value["result"])
        else:
            normalized[job_id] = str(value)
    return normalized


def evaluate_quality_gate(
    *,
    plan: dict[str, Any],
    manifest: dict[str, Any],
    job_results: dict[str, Any],
    report_files: list[Path],
) -> dict[str, Any]:
    jobs = _normalize_job_results(job_results)
    errors: list[str] = []
    required_jobs: list[str] = list(plan.get("required_jobs", ["changes"]))

    # 1. Check changes job and required vs optional jobs
    if jobs.get("changes") != "success":
        errors.append(f"Required job 'changes' did not succeed (result={jobs.get('changes')!r}).")

    for job_id in required_jobs:
        res = jobs.get(job_id)
        if res != "success":
            errors.append(
                f"Required job '{job_id}' must succeed, got result={res!r} (unexpected skip/failure)."
            )

    for job_id, res in sorted(jobs.items()):
        if job_id not in required_jobs and res not in ("success", "skipped"):
            errors.append(f"Non-required job '{job_id}' failed with result={res!r}.")

    # 2. Load structured JSON reports
    all_cases: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str]] = set()
    duplicate_cases: list[str] = []
    shard_case_counts: dict[str, int] = {}
    reported_suites: set[str] = set()

    for rfile in sorted(report_files):
        if rfile.name in ("changes-plan.json", "quality-gate.json", "session-ci.json"):
            continue
        try:
            data = json.loads(rfile.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"Unreadable report file {rfile.name}: {exc}")
            continue
        if not isinstance(data, dict) or "cases" not in data:
            continue
        suite_name = str(data.get("suite", rfile.stem))
        reported_suites.add(suite_name)
        shard_id = data.get("shard")
        cases = data.get("cases", [])
        if shard_id:
            shard_case_counts[shard_id] = shard_case_counts.get(shard_id, 0) + len(cases)
        for case in cases:
            key = (suite_name, str(case.get("name", "")))
            if key in seen_keys:
                duplicate_cases.append(f"{suite_name}:{case.get('name')}")
            else:
                seen_keys.add(key)
            all_cases.append(case)

    # 3. Verify expected required cases & non-empty active shards
    mode = plan["effective_mode"]
    flags = plan.get("flags", {})
    expected_shards: set[str] = set()
    if "e2e-static" in required_jobs:
        expected_shards.update(s["id"] for s in plan.get("static_shards", []))
    if "e2e-drill-offline" in required_jobs:
        expected_shards.add("drill-offline")
    if "e2e-vite" in required_jobs:
        expected_shards.add("vite")
    if "e2e-media" in required_jobs:
        expected_shards.add("media")

    empty_shards: list[str] = []
    for shard_id in sorted(expected_shards):
        if shard_case_counts.get(shard_id, 0) == 0:
            empty_shards.append(shard_id)
            errors.append(f"Required E2E shard '{shard_id}' reported 0 executed cases.")

    executed_names = {str(c.get("name", "")) for c in all_cases}
    missing_cases: list[str] = []

    for shard_id in sorted(expected_shards):
        expected_browser = select_browser_cases(
            manifest, mode=mode, shard=shard_id, changed_flags=flags
        )
        for item in expected_browser:
            if item["id"] not in executed_names:
                missing_cases.append(item["id"])

    if "terrain-tools" in required_jobs:
        for item in select_terrain_tests(manifest, mode=mode):
            if item["id"] not in executed_names:
                missing_cases.append(item["id"])

    if "frontend-checks" in required_jobs and "frontend-checks" not in reported_suites:
        errors.append("Missing report for required job 'frontend-checks'.")
    if "build" in required_jobs and "build" not in reported_suites:
        errors.append("Missing report for required job 'build'.")

    suite_step_map: dict[str, set[str]] = {}
    for c in all_cases:
        suite_step_map.setdefault(str(c.get("suite", "")), set()).add(str(c.get("name", "")))
    required_steps_cfg = manifest.get("required_suite_steps", {})
    for suite_job in ("frontend-checks", "build"):
        if suite_job in required_jobs:
            present_steps = suite_step_map.get(suite_job, set())
            for expected_step in required_steps_cfg.get(suite_job, []):
                if expected_step not in present_steps:
                    missing_cases.append(expected_step)

    if missing_cases:
        errors.append(f"Missing {len(missing_cases)} required case(s): {', '.join(missing_cases[:10])}")
    if duplicate_cases:
        errors.append(f"Duplicate reported case(s): {', '.join(duplicate_cases[:10])}")

    # 4. Separate failed, flaky, and infra-retried cases
    failed_cases = [c for c in all_cases if c.get("status") != "passed"]
    flaky_cases = [c for c in all_cases if c.get("status") == "passed" and c.get("flaky")]
    infra_retried_cases = [c for c in all_cases if int(c.get("infra_retries", 0)) > 0]
    clean_passed = [c for c in all_cases if c.get("status") == "passed" and not c.get("flaky")]

    if failed_cases:
        errors.append(f"{len(failed_cases)} case(s) failed.")
    if flaky_cases:
        # Strict Option A policy: flaky is never counted as a clean pass.
        errors.append(
            f"{len(flaky_cases)} flaky case(s) detected (strict policy: flaky fails quality gate)."
        )

    passed = (
        not errors
        and not failed_cases
        and not flaky_cases
        and not missing_cases
        and not duplicate_cases
        and not empty_shards
    )

    return {
        "passed": passed,
        "errors": errors,
        "totals": {
            "total": len(all_cases),
            "passed": len(clean_passed),
            "failed": len(failed_cases),
            "flaky": len(flaky_cases),
            "infra_retried": len(infra_retried_cases),
            "missing": len(missing_cases),
            "duplicate": len(duplicate_cases),
            "empty_shards": len(empty_shards),
        },
        "failed_cases": failed_cases,
        "flaky_cases": flaky_cases,
        "infra_retried_cases": infra_retried_cases,
        "missing_cases": missing_cases,
        "duplicate_cases": duplicate_cases,
        "empty_shards": empty_shards,
    }


def render_step_summary(evaluation: dict[str, Any], plan: dict[str, Any]) -> str:
    totals = evaluation["totals"]
    verdict = "PASS" if evaluation["passed"] else "FAIL"
    lines = [
        f"## DEAR CI Quality Gate — {verdict}",
        "",
        f"- **Mode:** `{plan.get('effective_mode')}` · **Event:** `{plan.get('event_name')}` · **Reason:** `{plan.get('reason')}`",
        f"- **Required jobs:** {', '.join(f'`{j}`' for j in plan.get('required_jobs', []))}",
        "",
        "| Metric | Count |",
        "|---|---:|",
        f"| Total reported cases | {totals['total']} |",
        f"| Clean passed | {totals['passed']} |",
        f"| Failed | {totals['failed']} |",
        f"| Flaky (strict fail) | {totals['flaky']} |",
        f"| Infra-retried | {totals['infra_retried']} |",
        f"| Missing required | {totals['missing']} |",
        f"| Empty shards | {totals['empty_shards']} |",
        "",
    ]

    if evaluation["failed_cases"]:
        lines.extend(["### Failed Cases", "| Case | Suite | Shard | Duration (ms) | Attempts |", "|---|---|---|---:|---:|"])
        for c in evaluation["failed_cases"]:
            lines.append(
                f"| `{c['name']}` | `{c['suite']}` | `{c.get('shard') or '-'}` | {c['duration_ms']} | {c['attempts']} |"
            )
        lines.append("")

    if evaluation["flaky_cases"]:
        lines.extend(["### Flaky Cases (Passed Only on Retry After Functional Error)", "| Case | Suite | Shard | Attempts | Duration (ms) |", "|---|---|---|---:|---:|"])
        for c in evaluation["flaky_cases"]:
            lines.append(
                f"| `{c['name']}` | `{c['suite']}` | `{c.get('shard') or '-'}` | {c['attempts']} | {c['duration_ms']} |"
            )
        lines.append("")

    if evaluation["infra_retried_cases"]:
        lines.extend(["### Infrastructure Retries", "| Case | Suite | Infra Retries | Final Status |", "|---|---|---:|---|"])
        for c in evaluation["infra_retried_cases"]:
            lines.append(
                f"| `{c['name']}` | `{c['suite']}` | {c['infra_retries']} | `{c['status']}` |"
            )
        lines.append("")

    if evaluation["errors"]:
        lines.append("### Quality Gate Errors")
        for err in evaluation["errors"]:
            lines.append(f"- {err}")
        lines.append("")

    return "\n".join(lines)
