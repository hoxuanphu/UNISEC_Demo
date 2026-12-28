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
from services.api.services.outbox import OutboxBroker, event_visible_to_actor
from services.api.storage.base import StorageBackend, ValidationError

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
    start_cursor = _resolve_start_cursor(after_cursor, last_event_id)

    async def _event_stream() -> AsyncIterator[str]:
        if once:
            missed = outbox_broker.replay_after_cursor(
                storage, incident_id, start_cursor, incident_actor
            )
            for evt in missed:
                yield evt.to_sse()
            return

        # Subscribe BEFORE replaying so events committed between replay and live listen are never lost.
        sub = outbox_broker.subscribe(incident_id)
        try:
            last_sent_cursor = start_cursor
            missed = outbox_broker.replay_after_cursor(
                storage, incident_id, start_cursor, incident_actor
            )
            for evt in missed:
                if evt.cursor > last_sent_cursor:
                    last_sent_cursor = evt.cursor
                yield evt.to_sse()

            while True:
                if await request.is_disconnected():
                    break
                try:
                    evt = await asyncio.wait_for(anext(sub), timeout=HEARTBEAT_INTERVAL_S)
                except TimeoutError:
                    yield ": keep-alive\n\n"
                    continue
                except StopAsyncIteration:
                    break
                if evt.cursor <= last_sent_cursor:
                    continue
                last_sent_cursor = evt.cursor
                if event_visible_to_actor(evt, incident_actor):
                    yield evt.to_sse()
        finally:
            await sub.aclose()

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
