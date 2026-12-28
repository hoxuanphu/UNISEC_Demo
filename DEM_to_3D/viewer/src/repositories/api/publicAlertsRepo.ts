import type { PublicAlertsRepo, PublicAlertsSnapshot, PublicAlertsSummary, PublicWarning } from '../contracts';
import type { ApiClient } from './apiClient';

const VALID_WARNING_KINDS = new Set<PublicWarning['kind']>(['suspected-landslide', 'road-damage', 'water']);

export type ApiPublicAlertsOptions = {
  pollIntervalMs?: number;
};

function sanitizeSummary(raw: unknown): PublicAlertsSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid public summary payload');
  }
  const obj = raw as Record<string, unknown>;
  const requests = typeof obj.requests === 'number' && Number.isFinite(obj.requests) ? Math.max(0, obj.requests) : 0;
  const warnings: PublicWarning[] = [];
  if (Array.isArray(obj.warnings)) {
    for (const item of obj.warnings) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const w = item as Record<string, unknown>;
      if (
        typeof w.kind === 'string' &&
        VALID_WARNING_KINDS.has(w.kind as PublicWarning['kind']) &&
        typeof w.latitude === 'number' &&
        Number.isFinite(w.latitude) &&
        typeof w.longitude === 'number' &&
        Number.isFinite(w.longitude)
      ) {
        warnings.push({
          kind: w.kind as PublicWarning['kind'],
          latitude: w.latitude,
          longitude: w.longitude
        });
      }
    }
  }
  return { requests, warnings };
}

/**
 * Unauthenticated PII-free public alerts repository backed by
 * `GET /api/v1/incidents/{incidentId}/public-summary`.
 */
export function createApiPublicAlertsRepo(
  client: ApiClient,
  getIncidentId: () => string | null,
  options: ApiPublicAlertsOptions = {}
): PublicAlertsRepo {
  const pollIntervalMs = options.pollIntervalMs ?? 0;
  let current: PublicAlertsSnapshot = { summary: null, online: false };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeController: AbortController | null = null;

  const emit = (next: PublicAlertsSnapshot) => {
    if (current.online === next.online && JSON.stringify(current.summary) === JSON.stringify(next.summary)) {
      return;
    }
    current = next;
    for (const listener of listeners) listener();
  };

  const refresh = async (signal?: AbortSignal): Promise<PublicAlertsSummary | null> => {
    const incidentId = getIncidentId();
    if (!incidentId) return null;
    try {
      const raw = await client.json<unknown>(`/api/v1/incidents/${encodeURIComponent(incidentId)}/public-summary`, {
        auth: false,
        retryOn401: false,
        signal
      });
      const summary = sanitizeSummary(raw);
      emit({
        summary: JSON.stringify(current.summary) === JSON.stringify(summary) ? current.summary : summary,
        online: true
      });
      return summary;
    } catch {
      emit({ summary: current.summary, online: false });
      return null;
    }
  };

  const tick = async () => {
    timer = undefined;
    if (!listeners.size) return;
    const controller = new AbortController();
    activeController = controller;
    await refresh(controller.signal);
    if (
      pollIntervalMs > 0 &&
      listeners.size &&
      !controller.signal.aborted &&
      activeController === controller &&
      timer === undefined
    ) {
      timer = setTimeout(tick, pollIntervalMs);
    }
  };

  return {
    snapshot: () => current,
    refresh,
    subscribe(listener) {
      listeners.add(listener);
      if (timer === undefined) timer = setTimeout(tick, 0);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          activeController?.abort();
          activeController = null;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
        }
      };
    }
  };
}
