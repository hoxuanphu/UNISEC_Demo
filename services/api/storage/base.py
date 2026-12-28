from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

SqlParams = Sequence[Any] | Mapping[str, Any]


class StorageError(Exception):
    """Base error for storage and repository operations."""


class NotFoundError(StorageError):
    """Raised when a requested entity does not exist or is out of scope."""


class ForbiddenError(StorageError):
    """Raised when the caller lacks permission for the requested entity or action."""


class ConflictError(StorageError):
    """Raised on optimistic-lock, uniqueness, or lifecycle state conflicts (HTTP 409)."""

    def __init__(
        self,
        code: str,
        detail: str,
        current_version: int | None = None,
        current_hazard_revision: int | None = None,
    ) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.current_version = current_version
        self.current_hazard_revision = current_hazard_revision


class ValidationError(StorageError):
    """Raised when persisted data violates domain or schema rules."""


class IdempotencyMismatchError(ConflictError):
    """Raised when an idempotency key is reused with a different payload hash."""

    def __init__(
        self,
        detail: str,
        code: str = "idempotency_mismatch",
        current_version: int | None = None,
        current_hazard_revision: int | None = None,
    ) -> None:
        super().__init__(
            code=code,
            detail=detail,
            current_version=current_version,
            current_hazard_revision=current_hazard_revision,
        )


@runtime_checkable
class DatabaseTransaction(Protocol):
    """Database-agnostic transaction handle passed to service operations."""

    def execute(self, sql: str, params: SqlParams = ()) -> Any: ...

    def executemany(self, sql: str, params_seq: Iterable[SqlParams]) -> Any: ...

    def fetchone(self, sql: str, params: SqlParams = ()) -> Any | None: ...

    def fetchall(self, sql: str, params: SqlParams = ()) -> list[Any]: ...

    def executescript(self, sql: str) -> None: ...


@runtime_checkable
class StorageBackend(Protocol):
    """Swappable persistence contract (Stage 1 SQLite WAL, Stage 2 PostgreSQL/PostGIS)."""

    def migrate(self) -> None: ...

    def read(self) -> AbstractContextManager[DatabaseTransaction]: ...

    def write(self) -> AbstractContextManager[DatabaseTransaction]: ...

    def backup_to(self, dest_path: Path) -> None: ...

    def close(self) -> None: ...
