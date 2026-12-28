from __future__ import annotations

import sqlite3
import threading
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from services.api.storage.base import DatabaseTransaction, SqlParams
from services.api.storage.sqlite.connection import open_sqlite_connection
from services.api.storage.sqlite.migrations import apply_sqlite_migrations

_DEFAULT_MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations" / "sqlite"


class SqliteTransaction:
    """Thin adapter around a sqlite3.Connection implementing DatabaseTransaction."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn

    def execute(self, sql: str, params: SqlParams = ()) -> sqlite3.Cursor:
        return self._conn.execute(sql, params)

    def executemany(self, sql: str, params_seq: Iterable[SqlParams]) -> sqlite3.Cursor:
        return self._conn.executemany(sql, params_seq)

    def fetchone(self, sql: str, params: SqlParams = ()) -> Any | None:
        return self._conn.execute(sql, params).fetchone()

    def fetchall(self, sql: str, params: SqlParams = ()) -> list[Any]:
        return self._conn.execute(sql, params).fetchall()


class SqliteStorageBackend:
    """Stage 1 SQLite 3.45 WAL storage backend implementing StorageBackend."""

    def __init__(self, db_path: Path | str, migrations_dir: Path | None = None) -> None:
        self.db_path = Path(db_path)
        self.migrations_dir = migrations_dir if migrations_dir is not None else _DEFAULT_MIGRATIONS_DIR
        self._local = threading.local()
        self._lock = threading.Lock()
        self._connections: list[sqlite3.Connection] = []

    def _get_connection(self) -> sqlite3.Connection:
        conn: sqlite3.Connection | None = getattr(self._local, "conn", None)
        if conn is None:
            conn = open_sqlite_connection(self.db_path)
            self._local.conn = conn
            with self._lock:
                self._connections.append(conn)
        return conn

    def migrate(self) -> None:
        apply_sqlite_migrations(self, self.migrations_dir)

    @contextmanager
    def read(self) -> Iterator[DatabaseTransaction]:
        conn = self._get_connection()
        conn.execute("PRAGMA query_only=ON")
        try:
            conn.execute("BEGIN DEFERRED")
            yield SqliteTransaction(conn)
        finally:
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
            finally:
                conn.execute("PRAGMA query_only=OFF")

    @contextmanager
    def write(self) -> Iterator[DatabaseTransaction]:
        conn = self._get_connection()
        conn.execute("BEGIN IMMEDIATE")
        committed = False
        try:
            yield SqliteTransaction(conn)
            if conn.in_transaction:
                conn.execute("COMMIT")
            committed = True
        finally:
            if not committed and conn.in_transaction:
                conn.execute("ROLLBACK")

    def backup_to(self, dest_path: Path) -> None:
        destination = Path(dest_path)
        destination.parent.mkdir(parents=True, exist_ok=True)
        source_conn = self._get_connection()
        temp_source: sqlite3.Connection | None = None
        if source_conn.in_transaction:
            temp_source = open_sqlite_connection(self.db_path)
            source_conn = temp_source
        dest_conn = sqlite3.connect(str(destination))
        try:
            source_conn.backup(dest_conn)
        finally:
            dest_conn.close()
            if temp_source is not None:
                temp_source.close()

    def close(self) -> None:
        with self._lock:
            connections = list(self._connections)
            self._connections.clear()
        for conn in connections:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        self._local = threading.local()
