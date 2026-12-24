#!/usr/bin/env python3
"""Validate deterministic repository contracts."""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

from repository_model import (
    AVAILABLE_CHECKS,
    ValidationReport,
    render_json,
    render_text,
    validate_repository,
)


RUNTIME_CHECK = "runtime"
ALL_CHECKS = (*AVAILABLE_CHECKS, RUNTIME_CHECK)
RUNTIME_SKIP_DIRECTORIES = frozenset(
    {".git", "node_modules", "__pycache__", ".venv", ".vitest", "coverage"}
)
# Asset-plane execution surfaces must never depend on the runtime layer; the
# runtime layer consumes canonical contracts read-only, not the reverse.
ASSET_PLANE_EXECUTION_SURFACES = (
    "install.sh",
    "config/team-manifest.json",
    "config/agent-hierarchy.json",
    "scripts/repository_model.py",
    "scripts/build_skill_catalog.py",
    "scripts/build_original_skills_index.py",
    "scripts/build_agent_skill_indexes.py",
    "scripts/audit_skill_quality.py",
    "scripts/skill_evidence.py",
)
RUNTIME_DEPENDENCY_PATTERN = re.compile(r"ast-conductor|(?<![A-Za-z0-9_])runtime/")


def _is_example_skill_fixture(relative_parts: tuple[str, ...]) -> bool:
    """Allow only example .ast/skills fixtures copied with the runtime package."""

    if relative_parts[-1] != "SKILL.md":
        return False
    try:
        examples_index = relative_parts.index("examples")
        ast_index = relative_parts.index(".ast", examples_index + 1)
        skills_index = relative_parts.index("skills", ast_index + 1)
    except ValueError:
        return False
    return skills_index < len(relative_parts) - 1


def validate_runtime_boundary(root: Path) -> ValidationReport:
    """Keep runtime implementation files out of canonical inventory and authority."""

    report = ValidationReport()
    runtime_root = root / "runtime"
    if runtime_root.is_dir():
        for current, directory_names, file_names in os.walk(runtime_root):
            directory_names[:] = sorted(
                name for name in directory_names
                if name not in RUNTIME_SKIP_DIRECTORIES
            )
            if "SKILL.md" not in file_names:
                continue
            relative_path = (Path(current) / "SKILL.md").relative_to(root)
            if not _is_example_skill_fixture(relative_path.parts):
                report.add(
                    "error",
                    RUNTIME_CHECK,
                    "runtime.skill_entrypoint_forbidden",
                    "runtime must not declare canonical SKILL.md entrypoints outside examples/.ast fixtures",
                    relative_path.as_posix(),
                )
    for relative in ASSET_PLANE_EXECUTION_SURFACES:
        source = root / relative
        if not source.is_file():
            continue
        content = source.read_text(encoding="utf-8", errors="replace")
        match = RUNTIME_DEPENDENCY_PATTERN.search(content)
        if match is not None:
            report.add(
                "error",
                RUNTIME_CHECK,
                "runtime.asset_plane_depends_on_runtime",
                "asset-plane execution surface must not depend on the runtime layer "
                f"({match.group(0)})",
                relative,
            )
    if not report.issues:
        report.passes[RUNTIME_CHECK] = (
            "runtime layer is isolated from canonical skill inventory "
            "and asset-plane execution"
        )
    return report


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=Path.cwd(),
        help="repository or fixture root (default: current directory)",
    )
    parser.add_argument(
        "--checks",
        default=",".join(ALL_CHECKS),
        help=f"comma-separated checks: {', '.join(ALL_CHECKS)}",
    )
    parser.add_argument(
        "--warnings-as-errors",
        action="store_true",
        help="make documented drift warnings fail the command",
    )
    parser.add_argument(
        "--max-details",
        type=int,
        default=25,
        help="maximum error and warning details to print (default: 25 each)",
    )
    parser.add_argument(
        "--format",
        choices=("text", "json"),
        default="text",
        help="output format (default: text)",
    )
    return parser.parse_args()


def main() -> int:
    arguments = parse_arguments()
    if arguments.max_details < 1:
        raise SystemExit("--max-details must be at least 1")

    requested_checks = [
        check.strip() for check in arguments.checks.split(",") if check.strip()
    ]
    unknown_checks = sorted(set(requested_checks) - set(ALL_CHECKS))
    if unknown_checks:
        raise SystemExit(f"unknown check(s): {', '.join(unknown_checks)}")
    try:
        report = validate_repository(
            arguments.root,
            [check for check in requested_checks if check in AVAILABLE_CHECKS],
        )
    except ValueError as error:
        raise SystemExit(str(error)) from error
    runtime_report = (
        validate_runtime_boundary(arguments.root)
        if RUNTIME_CHECK in requested_checks
        else None
    )
    if runtime_report is not None:
        report.extend(runtime_report)

    output = (
        render_json(report, arguments.max_details)
        if arguments.format == "json"
        else render_text(report, arguments.max_details)
    )
    if (
        arguments.format == "text"
        and runtime_report is not None
        and RUNTIME_CHECK in runtime_report.passes
        and not runtime_report.issues
    ):
        lines = output.splitlines()
        insert_at = 0
        while insert_at < len(lines) and lines[insert_at].startswith("PASS "):
            insert_at += 1
        lines.insert(
            insert_at,
            f"PASS {RUNTIME_CHECK}: {runtime_report.passes[RUNTIME_CHECK]}",
        )
        output = "\n".join(lines) + "\n"
    sys.stdout.write(output)
    return 1 if report.error_count or (
        arguments.warnings_as_errors and report.warning_count
    ) else 0


if __name__ == "__main__":
    raise SystemExit(main())
