from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import Actor, IncidentActor, check_incident_permission
from services.api.auth.tokens import format_utc, utc_now
from services.api.storage.base import DatabaseTransaction, StorageBackend

_RS_REVIEWER_EVENTS = frozenset(
    {
        "revision.published",
        "gis.published",
        "hazard.updated",
        "submission.created",
        "submission.updated",
        "submission.reviewed",
        "landslide.created",
        "landslide.updated",
        "landslide.deleted",
    }
)
_RESCUE_TEAM_PUBLIC_EVENTS = frozenset(
    {
        "revision.published",
        "hazard.updated",
        "gis.published",
        "submission.created",
        "submission.updated",
        "landslide.created",
        "landslide.updated",
        "landslide.deleted",
    }
)
_HAZARD_INTERNAL_FIELDS = frozenset({"suspendedOrderIds", "actorId"})


@dataclass(frozen=True)
class OutboxEvent:
    event_id: str
    incident_id: str
    cursor: int
    event_type: str
    payload: dict[str, Any]
    published_at: str

    def to_sse(self) -> str:
        data = json.dumps(self.payload, ensure_ascii=False, separators=(",", ":"))
        return f"id: {self.cursor}\nevent: {self.event_type}\ndata: {data}\n\n"


def append_event(
    tx: DatabaseTransaction,
    incident_id: str,
    event_type: str,
    payload: dict[str, Any],
    *,
    target_scope: str | None = None,
    published_at: str | None = None,
) -> OutboxEvent:
    """Append an event to outbox_events inside the caller's active DB transaction."""
    cursor_row = tx.fetchone(
        "SELECT COALESCE(MAX(cursor), 0) + 1 AS next_cursor FROM outbox_events WHERE incident_id = ?",
        (incident_id,),
    )
    cursor = int(cursor_row["next_cursor"])
    event_id = f"evt-{uuid4().hex}"
    ts = published_at if published_at is not None else format_utc(utc_now())
    stored_payload = dict(payload)
    if target_scope is not None:
        stored_payload["targetScope"] = target_scope
    tx.execute(
        """
        INSERT INTO outbox_events (
            event_id, incident_id, cursor, event_type, payload, published_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            event_id,
            incident_id,
            cursor,
            event_type,
            json.dumps(stored_payload, ensure_ascii=False, separators=(",", ":")),
            ts,
        ),
    )
    return OutboxEvent(
        event_id=event_id,
        incident_id=incident_id,
        cursor=cursor,
        event_type=event_type,
        payload=stored_payload,
        published_at=ts,
    )


def _has_full_dispatch_scope(actor: IncidentActor) -> bool:
    return (
        actor.has_role("admin")
        or actor.has_role("coordinator")
        or actor.has_permission("dispatch:read")
    )


def event_visible_to_actor(event: OutboxEvent, actor: IncidentActor) -> bool:
    """Enforce incident-scoped RBAC/team/ownership filtering for SSE outbox events."""
    if event.incident_id != actor.incident_id:
        return False

    if _has_full_dispatch_scope(actor):
        return True

    etype = event.event_type
    payload = event.payload
    user_id = actor.actor.user_id

    if actor.has_role("rs_reviewer") and etype in _RS_REVIEWER_EVENTS:
        return True

    if actor.has_role("rescue_team"):
        if etype in _RESCUE_TEAM_PUBLIC_EVENTS:
            return True
        if etype.startswith("dispatch."):
            team_id = payload.get("teamId")
            return isinstance(team_id, str) and team_id in actor.team_ids
        if etype.startswith("guidance.") and actor.has_permission("guidance:read"):
            return True

    if actor.has_role("resident"):
        if etype in ("revision.published", "hazard.updated"):
            return True
        if etype in ("submission.reviewed", "submission.updated"):
            return payload.get("authorId") == user_id
        if etype.startswith("guidance."):
            return payload.get("userId") == user_id or payload.get("deviceId") == user_id

    return False


def project_event_for_actor(event: OutboxEvent, actor: IncidentActor) -> OutboxEvent:
    """Strip internal coordinator-only fields from shared events for non-coordinator actors."""
    if event.event_type == "hazard.updated" and not _has_full_dispatch_scope(actor):
        redacted = {
            key: value
            for key, value in event.payload.items()
            if key not in _HAZARD_INTERNAL_FIELDS
        }
        return OutboxEvent(
            event_id=event.event_id,
            incident_id=event.incident_id,
            cursor=event.cursor,
            event_type=event.event_type,
            payload=redacted,
            published_at=event.published_at,
        )
    return event


def _row_to_event(row: Any) -> OutboxEvent:
    try:
        parsed = json.loads(row["payload"])
    except (TypeError, json.JSONDecodeError):
        parsed = {}
    if not isinstance(parsed, dict):
        parsed = {}
    return OutboxEvent(
        event_id=str(row["event_id"]),
        incident_id=str(row["incident_id"]),
        cursor=int(row["cursor"]),
        event_type=str(row["event_type"]),
        payload=parsed,
        published_at=str(row["published_at"]),
    )


class OutboxSubscription:
    """Eagerly registered wake-signal handle for DB-ordered SSE draining.

    Waiting on `wait()` uses a coalescing maxsize=1 queue so heartbeat timeouts
    only cancel the wait coroutine and never tear down the subscription.
    """

    def __init__(self, broker: OutboxBroker, incident_id: str) -> None:
        self._broker = broker
        self._incident_id = incident_id
        self._loop = asyncio.get_running_loop()
        self._queue: asyncio.Queue[None] = asyncio.Queue(maxsize=1)
        self._closed = False

    def signal(self) -> None:
        if self._closed or self._loop.is_closed():
            return
        try:
            self._loop.call_soon_threadsafe(self._set_nowait)
        except RuntimeError:
            pass

    def _set_nowait(self) -> None:
        if self._closed:
            return
        try:
            self._queue.put_nowait(None)
        except asyncio.QueueFull:
            # A wake signal is already queued; next DB drain fetches all newer cursors.
            pass

    async def wait(self) -> None:
        await self._queue.get()

    def close(self) -> None:
        self._closed = True
        self._broker._remove_subscription(self._incident_id, self)


class OutboxBroker:
    """In-process post-commit wake broker paired with DB-backed cursor replay."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscriptions: dict[str, set[OutboxSubscription]] = {}

    def _remove_subscription(self, incident_id: str, sub: OutboxSubscription) -> None:
        with self._lock:
            bucket = self._subscriptions.get(incident_id)
            if bucket is not None:
                bucket.discard(sub)
                if not bucket:
                    self._subscriptions.pop(incident_id, None)

    @contextmanager
    def open_subscription(self, incident_id: str) -> Iterator[OutboxSubscription]:
        """Synchronously register a wake subscription before initial DB replay."""
        sub = OutboxSubscription(self, incident_id)
        with self._lock:
            self._subscriptions.setdefault(incident_id, set()).add(sub)
        try:
            yield sub
        finally:
            sub.close()

    def notify_after_commit(self, events: Sequence[OutboxEvent]) -> None:
        """Wake live subscribers after the DB write transaction commits cleanly.

        Subscribers always drain persisted rows in `ORDER BY cursor ASC` rather
        than trusting notification arrival order.
        """
        if not events:
            return
        incident_ids = {event.incident_id for event in events}
        for incident_id in incident_ids:
            with self._lock:
                targets = list(self._subscriptions.get(incident_id, ()))
            for sub in targets:
                sub.signal()

    def replay_after_cursor(
        self,
        storage: StorageBackend,
        incident_id: str,
        after_cursor: int,
        actor: IncidentActor,
    ) -> list[OutboxEvent]:
        """Load persisted events strictly newer than after_cursor, filter and project for actor."""
        if after_cursor < 0:
            after_cursor = 0
        with storage.read() as tx:
            rows = tx.fetchall(
                """
                SELECT event_id, incident_id, cursor, event_type, payload, published_at
                FROM outbox_events
                WHERE incident_id = ? AND cursor > ?
                ORDER BY cursor ASC
                """,
                (incident_id, after_cursor),
            )
        events = [_row_to_event(row) for row in rows]
        return [
            project_event_for_actor(evt, actor)
            for evt in events
            if event_visible_to_actor(evt, actor)
        ]

    def drain_after_cursor(
        self,
        storage: StorageBackend,
        incident_id: str,
        after_cursor: int,
        user: Actor,
        *,
        batch_size: int = 500,
    ) -> tuple[list[OutboxEvent], int]:
        """Re-verify incident:read, drain up to `batch_size` rows strictly in cursor order, and project for actor.

        Returns `(visible_events, highest_seen_cursor)`. Raises `ForbiddenError` or
        `NotFoundError` if the caller's membership or `incident:read` permission was revoked.
        """
        if after_cursor < 0:
            after_cursor = 0
        limit = max(1, min(int(batch_size), 2000))
        with storage.read() as tx:
            fresh_actor = check_incident_permission(tx, user, incident_id, "incident:read")
            rows = tx.fetchall(
                """
                SELECT event_id, incident_id, cursor, event_type, payload, published_at
                FROM outbox_events
                WHERE incident_id = ? AND cursor > ?
                ORDER BY cursor ASC
                LIMIT ?
                """,
                (incident_id, after_cursor, limit),
            )
        if not rows:
            return [], after_cursor
        highest_cursor = int(rows[-1]["cursor"])
        visible: list[OutboxEvent] = []
        for row in rows:
            evt = _row_to_event(row)
            if event_visible_to_actor(evt, fresh_actor):
                visible.append(project_event_for_actor(evt, fresh_actor))
        return visible, highest_cursor
