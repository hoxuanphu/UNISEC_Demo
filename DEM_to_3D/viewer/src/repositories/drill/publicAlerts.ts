import type { PublicAlertsRepo, PublicAlertsSnapshot, PublicAlertsSummary } from '../contracts';

export type DrillPublicAlertsOptions = {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
};

/** Read-only PII-free public alerts adapter for `--drill`, polling only while subscribed. */
export function createDrillPublicAlertsRepo(options: DrillPublicAlertsOptions = {}): PublicAlertsRepo {
  const endpoint = options.endpoint ?? '/api/drill/public';
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const pollIntervalMs = options.pollIntervalMs ?? 1000;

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
    try {
      const timeout = AbortSignal.timeout(4500);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await fetchImpl(endpoint, { cache: 'no-store', signal: combined });
      if (!response.ok) throw new Error();
      const next: PublicAlertsSummary = await response.json();
      emit({
        summary: JSON.stringify(current.summary) === JSON.stringify(next) ? current.summary : next,
        online: true
      });
      return next;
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
    if (listeners.size && !controller.signal.aborted && activeController === controller && timer === undefined) {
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
