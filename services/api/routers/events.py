from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import StreamingResponse

from services.api.auth.dependencies import (
    get_outbox_broker,
    get_storage,
    require_incident_permission,
)
from services.api.auth.rbac import IncidentActor
from services.api.services.outbox import OutboxBroker
from services.api.storage.base import ForbiddenError, NotFoundError, StorageBackend, ValidationError

router = APIRouter(prefix="/api/v1", tags=["events"])

HEARTBEAT_INTERVAL_S = 15.0


def _resolve_start_cursor(after_cursor: int, last_event_id: str | None) -> int:
    cursor = after_cursor
    if last_event_id is not None and last_event_id.strip() != "":
        raw = last_event_id.strip()
        try:
            header_cursor = int(raw)
        except ValueError as exc:
            raise ValidationError("Last-Event-ID header must be a non-negative integer") from exc
        if header_cursor < 0:
            raise ValidationError("Last-Event-ID header must be a non-negative integer")
        if header_cursor > cursor:
            cursor = header_cursor
    return cursor


@router.get("/incidents/{incident_id}/events")
async def stream_incident_events(
    request: Request,
    after_cursor: int = Query(default=0, ge=0, alias="afterCursor"),
    once: bool = Query(default=False),
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
    incident_actor: IncidentActor = Depends(require_incident_permission("incident:read")),
    storage: StorageBackend = Depends(get_storage),
    outbox_broker: OutboxBroker = Depends(get_outbox_broker),
) -> StreamingResponse:
    incident_id = incident_actor.incident_id
    user = incident_actor.actor
    start_cursor = _resolve_start_cursor(after_cursor, last_event_id)
    heartbeat_s = float(getattr(request.app.state, "sse_heartbeat_s", HEARTBEAT_INTERVAL_S))

    async def _event_stream() -> AsyncIterator[str]:
        if once:
            cursor = start_cursor
            while True:
                try:
                    missed, next_cursor = await asyncio.to_thread(
                        outbox_broker.drain_after_cursor,
                        storage,
                        incident_id,
                        cursor,
                        user,
                    )
                except (ForbiddenError, NotFoundError):
                    return
                for evt in missed:
                    yield evt.to_sse()
                if next_cursor <= cursor:
                    return
                cursor = next_cursor

        # Register wake subscription synchronously BEFORE initial DB replay so commits
        # racing with replay are never lost, and drain strictly in bounded DB cursor batches.
        with outbox_broker.open_subscription(incident_id) as sub:
            last_sent_cursor = start_cursor
            while True:
                while True:
                    try:
                        batch, next_cursor = await asyncio.to_thread(
                            outbox_broker.drain_after_cursor,
                            storage,
                            incident_id,
                            last_sent_cursor,
                            user,
                        )
                    except (ForbiddenError, NotFoundError):
                        return
                    for evt in batch:
                        yield evt.to_sse()
                    if next_cursor <= last_sent_cursor:
                        break
                    last_sent_cursor = next_cursor
                    if await request.is_disconnected():
                        return
                if await request.is_disconnected():
                    break
                try:
                    await asyncio.wait_for(sub.wait(), timeout=heartbeat_s)
                except TimeoutError:
                    yield ": keep-alive\n\n"

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
