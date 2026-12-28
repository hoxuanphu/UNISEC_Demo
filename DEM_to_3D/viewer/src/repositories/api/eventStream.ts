import type { ConnectionState } from '../contracts';
import { resolveApiUrl } from './apiClient';

export type RealtimeEvent = {
  id: string;
  cursor: number;
  type: string;
  data: Record<string, unknown>;
  receivedAt: number;
};

export type ApiEventStreamOptions = {
  baseUrl?: string;
  getToken: () => string | null;
  getIncidentId: () => string | null;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => Promise<string | null>;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
};

export interface ApiEventStream {
  status(): ConnectionState;
  lastSyncedAt(): number | null;
  cursor(): number;
  subscribeStatus(listener: () => void): () => void;
  subscribeEvents(listener: (event: RealtimeEvent) => void): () => void;
  start(): void;
  stop(): void;
  restart(): void;
  reset(): void;
}

type ParsedSseFrame = {
  id?: string;
  event?: string;
  dataLines: string[];
  hasComment: boolean;
};

function parseFrameBlock(block: string): ParsedSseFrame {
  const frame: ParsedSseFrame = { dataLines: [], hasComment: false };
  for (const rawLine of block.split('\n')) {
    if (!rawLine) continue;
    if (rawLine.startsWith(':')) {
      frame.hasComment = true;
      continue;
    }
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') frame.id = value.trim();
    else if (field === 'event') frame.event = value.trim();
    else if (field === 'data') frame.dataLines.push(value);
  }
  return frame;
}

/**
 * Fetch-based SSE client so JWTs stay strictly in `Authorization: Bearer` headers
 * (never in URL query strings), with monotonic cursor replay via `Last-Event-ID`
 * and `?afterCursor=` plus bounded exponential backoff reconnect.
 */
export function createApiEventStream(options: ApiEventStreamOptions): ApiEventStream {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const initialBackoffMs = options.initialBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 15_000;
  const now = options.now ?? (() => Date.now());

  let state: ConnectionState = 'offline';
  let syncedAt: number | null = null;
  let currentCursor = 0;
  let running = false;
  let generation = 0;
  let activeIncidentId: string | null = null;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = initialBackoffMs;

  const statusListeners = new Set<() => void>();
  const eventListeners = new Set<(event: RealtimeEvent) => void>();

  const notifyStatus = () => {
    for (const listener of statusListeners) listener();
  };

  const setState = (next: ConnectionState) => {
    if (state === next) return;
    state = next;
    notifyStatus();
  };

  const touchSynced = () => {
    syncedAt = now();
    notifyStatus();
  };

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const scheduleReconnect = (gen: number) => {
    if (!running || gen !== generation) return;
    clearReconnect();
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (running && gen === generation) void connect(gen, false);
    }, delay);
  };

  const dispatchFrame = (block: string) => {
    const frame = parseFrameBlock(block);
    if (frame.hasComment && frame.dataLines.length === 0) {
      touchSynced();
      return;
    }
    let eventCursor = currentCursor;
    if (frame.id !== undefined && frame.id !== '') {
      const parsed = Number.parseInt(frame.id, 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        if (parsed > currentCursor) currentCursor = parsed;
        eventCursor = parsed;
      }
    }
    if (frame.dataLines.length === 0) return;
    const rawData = frame.dataLines.join('\n');
    let parsedData: unknown;
    try {
      parsedData = JSON.parse(rawData);
    } catch {
      return;
    }
    const data =
      parsedData && typeof parsedData === 'object' && !Array.isArray(parsedData)
        ? (parsedData as Record<string, unknown>)
        : { value: parsedData };
    const receivedAt = now();
    syncedAt = receivedAt;
    const event: RealtimeEvent = {
      id: frame.id ?? String(eventCursor),
      cursor: eventCursor,
      type: frame.event || 'message',
      data,
      receivedAt
    };
    notifyStatus();
    for (const listener of eventListeners) listener(event);
  };

  const consumeStream = async (response: Response, gen: number) => {
    if (!response.body) throw new Error('SSE response body missing');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (running && gen === generation) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (block.trim()) dispatchFrame(block);
          boundary = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (buffer.trim()) dispatchFrame(buffer);
    } finally {
      reader.releaseLock();
    }
  };

  const connect = async (gen: number, retried401: boolean, tokenOverride?: string): Promise<void> => {
    if (!running || gen !== generation) return;
    const incidentId = options.getIncidentId();
    const token = tokenOverride ?? options.getToken();
    if (!incidentId || !token) {
      setState('offline');
      return;
    }
    if (activeIncidentId !== incidentId) {
      activeIncidentId = incidentId;
      currentCursor = 0;
      syncedAt = null;
    }

    controller?.abort();
    const localController = new AbortController();
    controller = localController;
    setState('connecting');

    const headers = new Headers({
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`
    });
    if (currentCursor > 0) headers.set('Last-Event-ID', String(currentCursor));

    const url = resolveApiUrl(
      baseUrl,
      `/api/v1/incidents/${encodeURIComponent(incidentId)}/events?afterCursor=${currentCursor}`
    );

    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: localController.signal
      });
      if (!running || gen !== generation) return;

      if (response.status === 401 && !retried401 && options.onUnauthorized) {
        const fresh = await options.onUnauthorized().catch(() => null);
        if (!running || gen !== generation) return;
        if (fresh) {
          await connect(gen, true, fresh);
          return;
        }
        setState('offline');
        return;
      }

      if (!response.ok) {
        setState('offline');
        scheduleReconnect(gen);
        return;
      }

      backoffMs = initialBackoffMs;
      syncedAt = now();
      setState('online');
      await consumeStream(response, gen);
      if (running && gen === generation) {
        setState('offline');
        scheduleReconnect(gen);
      }
    } catch {
      if (!running || gen !== generation) return;
      setState('offline');
      scheduleReconnect(gen);
    }
  };

  const stop = () => {
    running = false;
    generation += 1;
    clearReconnect();
    controller?.abort();
    controller = null;
    setState('offline');
  };

  const start = () => {
    const incidentId = options.getIncidentId();
    const token = options.getToken();
    if (!incidentId || !token) {
      stop();
      return;
    }
    if (running && activeIncidentId === incidentId) return;
    clearReconnect();
    controller?.abort();
    controller = null;
    if (activeIncidentId !== incidentId) {
      activeIncidentId = incidentId;
      currentCursor = 0;
      syncedAt = null;
    }
    running = true;
    backoffMs = initialBackoffMs;
    const gen = ++generation;
    void connect(gen, false);
  };

  const restart = () => {
    const nextIncidentId = options.getIncidentId();
    if (activeIncidentId !== nextIncidentId) {
      activeIncidentId = nextIncidentId;
      currentCursor = 0;
      syncedAt = null;
    }
    running = false;
    generation += 1;
    clearReconnect();
    controller?.abort();
    controller = null;
    start();
  };

  const reset = () => {
    running = false;
    generation += 1;
    clearReconnect();
    controller?.abort();
    controller = null;
    activeIncidentId = null;
    currentCursor = 0;
    syncedAt = null;
    backoffMs = initialBackoffMs;
    if (state !== 'offline') state = 'offline';
    notifyStatus();
  };

  return {
    status: () => state,
    lastSyncedAt: () => syncedAt,
    cursor: () => currentCursor,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    subscribeEvents(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    start,
    stop,
    restart,
    reset
  };
}
