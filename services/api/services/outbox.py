from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from services.api.auth.rbac import IncidentActor
from services.api.auth.tokens import format_utc, utc_now
from services.api.storage.base import DatabaseTransaction, StorageBackend

_RS_REVIEWER_EVENTS = frozenset(
    {
        "revision.published",
        "gis.published",
        "hazard.updated",
        "submission.created",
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
        "landslide.created",
        "landslide.updated",
        "landslide.deleted",
    }
)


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


def event_visible_to_actor(event: OutboxEvent, actor: IncidentActor) -> bool:
    """Enforce incident-scoped RBAC/team/ownership filtering for SSE outbox events."""
    if event.incident_id != actor.incident_id:
        return False

    if actor.has_role("admin") or actor.has_role("coordinator") or actor.has_permission("dispatch:read"):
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
        if etype == "submission.reviewed":
            return payload.get("authorId") == user_id
        if etype.startswith("guidance."):
            return payload.get("userId") == user_id or payload.get("deviceId") == user_id

    return False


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


class OutboxBroker:
    """In-process post-commit fan-out broker paired with DB-backed cursor replay."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: dict[str, set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[OutboxEvent]]]] = {}

    def notify_after_commit(self, events: Sequence[OutboxEvent]) -> None:
        """Deliver committed outbox events to live asyncio subscribers.

        Callers MUST invoke this only after the write transaction commits cleanly.
        """
        if not events:
            return
        for event in events:
            with self._lock:
                targets = list(self._subscribers.get(event.incident_id, ()))
            for loop, queue in targets:
                if loop.is_closed():
                    continue
                try:
                    loop.call_soon_threadsafe(queue.put_nowait, event)
                except RuntimeError:
                    pass

    def replay_after_cursor(
        self,
        storage: StorageBackend,
        incident_id: str,
        after_cursor: int,
        actor: IncidentActor,
    ) -> list[OutboxEvent]:
        """Load persisted events strictly newer than after_cursor and filter for actor."""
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
        return [evt for evt in events if event_visible_to_actor(evt, actor)]

    async def subscribe(self, incident_id: str) -> AsyncIterator[OutboxEvent]:
        """Async generator yielding live committed events for an incident."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[OutboxEvent] = asyncio.Queue()
        entry = (loop, queue)
        with self._lock:
            self._subscribers.setdefault(incident_id, set()).add(entry)
        try:
            while True:
                event = await queue.get()
                yield event
        finally:
            with self._lock:
                bucket = self._subscribers.get(incident_id)
                if bucket is not None:
                    bucket.discard(entry)
                    if not bucket:
                        self._subscribers.pop(incident_id, None)
