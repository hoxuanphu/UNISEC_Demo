from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from pathlib import Path

from services.api.storage.base import StorageBackend, StorageError

_CREATE_SCHEMA_MIGRATIONS_SQL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL
)
"""


def _split_sql_statements(sql: str) -> list[str]:
    """Split SQL text on semicolons outside string literals and comments."""
    statements: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(sql)
    in_single = False
    in_double = False
    in_line_comment = False
    in_block_comment = False

    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""

        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
                buf.append(ch)
            i += 1
            continue

        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                i += 2
            else:
                i += 1
            continue

        if in_single:
            buf.append(ch)
            if ch == "'" and nxt == "'":
                buf.append(nxt)
                i += 2
                continue
            if ch == "'":
                in_single = False
            i += 1
            continue

        if in_double:
            buf.append(ch)
            if ch == '"' and nxt == '"':
                buf.append(nxt)
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue

        if ch == "-" and nxt == "-":
            in_line_comment = True
            i += 2
            continue

        if ch == "/" and nxt == "*":
            in_block_comment = True
            i += 2
            continue

        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
            continue

        if ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
            continue

        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                statements.append(stmt)
            buf.clear()
            i += 1
            continue

        buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    if tail:
        statements.append(tail)
    return statements


_COMPATIBLE_REWRITTEN_CHECKSUMS: dict[str, frozenset[str]] = {
    # Pre-release dev revisions of idempotent 003 (1cbae98 ms-truncated, d4eb3f0 pre-strip rounding).
    "003_normalize_road_assessment_utc.sql": frozenset(
        {
            "c9735a87006857ec196b7a5eed03dfdd1bc5a7a71227857d5650df8473f9396a",
            "b128e11cf25e984e8359345145989855239f5520f85be143de45482fa08c92d3",
        }
    ),
}


def apply_sqlite_migrations(store: StorageBackend, migrations_dir: Path) -> list[str]:
    """Apply pending SQLite migrations atomically in sorted filename order."""
    if not migrations_dir.is_dir():
        raise StorageError(f"Migrations directory does not exist: {migrations_dir}")

    migration_files = sorted(migrations_dir.glob("*.sql"))
    applied_now: list[str] = []

    with store.write() as tx:
        tx.execute(_CREATE_SCHEMA_MIGRATIONS_SQL)
        rows = tx.fetchall("SELECT version, checksum FROM schema_migrations")
        applied_map = {row[0]: row[1] for row in rows}

        for path in migration_files:
            version = path.name
            sql = path.read_text(encoding="utf-8")
            checksum = hashlib.sha256(sql.encode("utf-8")).hexdigest()

            existing_checksum = applied_map.get(version)
            if existing_checksum is not None:
                if existing_checksum == checksum:
                    continue
                if existing_checksum in _COMPATIBLE_REWRITTEN_CHECKSUMS.get(version, frozenset()):
                    for statement in _split_sql_statements(sql):
                        tx.execute(statement)
                    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
                    tx.execute(
                        "UPDATE schema_migrations SET checksum = ?, applied_at = ? WHERE version = ?",
                        (checksum, now_iso, version),
                    )
                    applied_now.append(version)
                    continue
                raise StorageError(
                    f"Migration checksum mismatch for {version}: "
                    f"recorded={existing_checksum}, file={checksum}"
                )

            for statement in _split_sql_statements(sql):
                tx.execute(statement)

            now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (?, ?, ?)",
                (version, now_iso, checksum),
            )
            applied_now.append(version)

    return applied_now
