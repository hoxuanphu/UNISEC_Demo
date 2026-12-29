import type {
  DispatchOptionV2,
  DispatchOrder,
  DispatchOrderV2,
  DispatchPhase,
  DispatchPhaseV2,
  DispatchTerrainLeg,
  ResidentGuidance
} from '../../contracts/dispatch';
import { workSignatureDigest, type WorkEntry, type WorkStatus } from '../../domain/response/responseWork';
import { createProjector, dataCrs } from '../../geo/projection';
import type { GeometryRecord } from '../../geo/vector/types';
import type {
  DispatchConflictInfo,
  DispatchMutationResult,
  DispatchRepository,
  FieldReportRepo,
  IncidentRevisionSummary,
  IssueDispatchV2Input,
  OpsRepo,
  RecallDispatchV2Input,
  RecordStore,
  ResumeDispatchV2Input,
  SaveResult,
  ScenarioRevision,
  Stored,
  UpdateDispatchPhaseV2Input
} from '../contracts';
import { ApiHttpError, type ApiClient } from './apiClient';
import type { ApiEventStream } from './eventStream';

export type ApiOpsRepoOptions = {
  eventStream?: ApiEventStream;
  fieldReports?: FieldReportRepo;
  getIncidentCrs?: () => string;
  isResidentOnly?: () => boolean;
  now?: () => number;
};

type ApiWorkEventRow = {
  id: string;
  incidentId: string;
  taskKey: string;
  status: 'open' | 'in-progress' | 'done' | 'deferred';
  note: string | null;
  ownerId: string;
  createdAt: string;
  seq?: number | null;
  signature?: string | null;
  objectId?: string | null;
  title?: [string, string] | string[] | null;
  ownerName?: string | null;
};

type ApiGuidanceRow = {
  id: string;
  incidentId?: string;
  deviceId: string;
  routeGeom?: { type?: string; coordinates?: number[][] };
  startedAt?: string | null;
  pausedAt?: string | null;
  createdAt: string;
};

type ApiDispatchListResponse = {
  items?: DispatchOrderV2[];
  hazardRevision?: number;
};

const WORK_STATUS_FROM_API: Record<ApiWorkEventRow['status'], WorkStatus> = {
  open: 'pending',
  'in-progress': 'active',
  deferred: 'blocked',
  done: 'done'
};

const WORK_STATUS_TO_API: Record<WorkStatus, ApiWorkEventRow['status']> = {
  pending: 'open',
  active: 'in-progress',
  blocked: 'deferred',
  done: 'done'
};

const OCCUPYING_STATUSES = new Set(['active', 'suspended', 'returning', 'recalling']);

function mapPhaseV2ToV1(phase: DispatchPhaseV2): DispatchPhase {
  if (phase === 'en_route') return 'accepted';
  if (phase === 'returning' || phase === 'arrived') return 'handover';
  return phase;
}

function parseConflictInfo(error: ApiHttpError): DispatchConflictInfo {
  const body =
    error.body && typeof error.body === 'object' && !Array.isArray(error.body)
      ? (error.body as Record<string, unknown>)
      : {};
  return {
    code: error.code ?? (typeof body.code === 'string' ? body.code : undefined),
    currentVersion: typeof body.currentVersion === 'number' ? body.currentVersion : undefined,
    currentHazardRevision: typeof body.currentHazardRevision === 'number' ? body.currentHazardRevision : undefined
  };
}

function finiteMetric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function mapOptionToOrderFields(
  order: DispatchOrderV2,
  option: DispatchOptionV2 | undefined,
  crs: string
): Pick<DispatchOrder, 'points' | 'roadIds' | 'terrainLegs' | 'terrainOnly' | 'mode' | 'baseId'> {
  const projector = createProjector(crs || dataCrs);
  const coords = option?.routeGeom?.coordinates ?? [];
  const points = coords.map(([lon, lat]) => projector.toProjected(lat, lon));
  const legs = option?.legs ?? [];
  const roadIds = legs
    .filter((leg) => leg.kind === 'road' && typeof leg.roadId === 'string')
    .map((leg) => leg.roadId as string);
  const terrainLegs: DispatchTerrainLeg[] = legs
    .filter((leg) => leg.kind === 'terrain')
    .map((leg) => ({
      from: leg.fromIndex,
      to: leg.toIndex,
      lengthM: finiteMetric(leg.terrainMetrics?.lengthM),
      maxGrade: finiteMetric(leg.terrainMetrics?.maxGrade),
      ascentM: finiteMetric(leg.terrainMetrics?.ascentM),
      descentM: finiteMetric(leg.terrainMetrics?.descentM),
      hazardLengthM: finiteMetric(leg.terrainMetrics?.hazardLengthM),
      maxSlopeDeg: finiteMetric(leg.terrainMetrics?.maxSlopeDeg)
    }));
  const terrainOnly = legs.length > 0 && legs.every((leg) => leg.kind === 'terrain');
  return {
    points,
    roadIds,
    terrainLegs,
    ...(terrainOnly ? { terrainOnly: true } : {}),
    mode: option?.mode ?? order.mode,
    baseId: option?.baseId ?? order.baseId
  };
}

/**
 * Project an authoritative backend `DispatchOrderV2` into the viewer's projected `DispatchOrder`
 * contract, projecting WGS84 GeoJSON `[lon, lat]` coordinates into `crs` metres and preserving
 * `terrainLegs`, `terrainOnly`, `alternatives`, and v2 optimistic-lock fields.
 */
export function mapOrderV2ToCompat(order: DispatchOrderV2, crs: string = dataCrs): DispatchOrder {
  const outbound = order.options.filter((opt) => opt.direction === 'outbound');
  const chosen =
    (order.chosenOptionId ? order.options.find((opt) => opt.id === order.chosenOptionId) : undefined) ??
    outbound.find((opt) => opt.isPrimary) ??
    order.options.find((opt) => opt.isPrimary) ??
    order.options[0];
  const primaryFields = mapOptionToOrderFields(order, chosen, crs);
  const label: [string, string] | undefined =
    Array.isArray(order.routeLabel) && order.routeLabel.length >= 2
      ? [String(order.routeLabel[0]), String(order.routeLabel[1])]
      : undefined;
  const atMs = Date.parse(order.dispatchedAt);
  const phaseAtMs = Date.parse(order.phaseAt);
  const recalledMs = order.recalledAt ? Date.parse(order.recalledAt) : undefined;
  const targetPoint = primaryFields.points.at(-1) ?? { x: 0, y: 0 };

  const resolvedChoiceId = order.chosenOptionId ?? chosen?.id;
  const baseOrder: DispatchOrder = {
    schema: 1,
    id: order.id,
    serverId: order.id,
    version: order.version,
    hazardRevision: order.hazardRevision,
    status: order.status,
    phaseV2: order.phase,
    at: Number.isFinite(atMs) ? atMs : 0,
    target: { id: order.targetRef, name: [order.targetRef, order.targetRef], point: targetPoint },
    teamId: order.teamCode ?? order.teamId,
    ...primaryFields,
    gapM: order.gapM,
    phase: mapPhaseV2ToV1(order.phase),
    phaseAt: Number.isFinite(phaseAtMs) ? phaseAtMs : undefined,
    ...(label ? { routeLabel: label } : {}),
    ...(resolvedChoiceId ? { choiceId: resolvedChoiceId } : {}),
    ...(recalledMs !== undefined && Number.isFinite(recalledMs) ? { recalledAt: recalledMs } : {})
  };

  if (order.phase === 'pending') {
    const alternatives = outbound
      .filter((opt) => opt.id !== chosen?.id)
      .slice(0, 3)
      .map<DispatchOrder>((opt) => {
        const altFields = mapOptionToOrderFields(order, opt, crs);
        return {
          schema: 1,
          id: opt.id,
          serverId: order.id,
          version: order.version,
          hazardRevision: order.hazardRevision,
          at: Number.isFinite(atMs) ? atMs : 0,
          target: { id: order.targetRef, name: [order.targetRef, order.targetRef], point: targetPoint },
          teamId: order.teamCode ?? order.teamId,
          ...altFields,
          gapM: order.gapM,
          ...(label ? { routeLabel: label } : {})
        };
      });
    if (alternatives.length > 0) baseOrder.alternatives = alternatives;
  }

  return baseOrder;
}

/**
 * Project a backend `resident_guidance` row into the viewer's `ResidentGuidance` contract
 * so `validGuidance()` accepts API records cleanly.
 */
export function mapGuidanceRow(row: ApiGuidanceRow, crs: string = dataCrs): ResidentGuidance {
  const projector = createProjector(crs || dataCrs);
  const coords = Array.isArray(row.routeGeom?.coordinates) ? row.routeGeom.coordinates : [];
  const points = coords
    .filter((pos): pos is number[] => Array.isArray(pos) && pos.length >= 2)
    .map(([lon, lat]) => projector.toProjected(lat, lon));
  const parsedStart = row.startedAt ? Date.parse(row.startedAt) : Number.NaN;
  const parsedPause = row.pausedAt ? Date.parse(row.pausedAt) : Number.NaN;
  const startedAt = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : undefined;
  const pausedAt =
    startedAt !== undefined && Number.isFinite(parsedPause) && parsedPause >= startedAt ? parsedPause : undefined;
  const origin = points[0] ?? { x: 0, y: 0 };
  const isRoute = points.length >= 2;
  return {
    schema: 1,
    id: row.id,
    recipientId: row.deviceId.slice(0, 100),
    mode: isRoute ? 'route' : 'hold',
    issuedAt: Number.isFinite(Date.parse(row.createdAt)) ? row.createdAt : new Date(0).toISOString(),
    issuedBy: 'api',
    origin,
    destination: isRoute
      ? {
          id: `${row.id}:dest`,
          name: ['Điểm tập kết', 'Assembly point'],
          projected: points[points.length - 1]
        }
      : null,
    roadIds: [],
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(pausedAt !== undefined ? { pausedAt } : {})
  };
}

function mapWorkRow(row: ApiWorkEventRow): WorkEntry {
  const status = WORK_STATUS_FROM_API[row.status] ?? 'pending';
  // Clamp note/owner defensively so legacy rows stored before the 1000/100-char API limit
  // never cause `restoreWork()` to reject the entire incident history.
  const rawNote = (row.note?.trim() ?? '').slice(0, 1000);
  const signature = row.signature?.trim() || row.taskKey;
  const objectId = row.objectId?.trim() || row.taskKey;
  const title: [string, string] =
    Array.isArray(row.title) &&
    row.title.length === 2 &&
    typeof row.title[0] === 'string' &&
    typeof row.title[1] === 'string' &&
    row.title[0].trim() &&
    row.title[1].trim()
      ? [row.title[0], row.title[1]]
      : [row.taskKey, row.taskKey];
  const owner = (row.ownerName?.trim() || row.ownerId?.trim() || (status !== 'pending' ? 'coordinator' : '')).slice(
    0,
    100
  );
  return {
    id: row.id,
    taskId: row.taskKey,
    signature,
    title,
    objectId,
    status,
    note: rawNote || (status === 'done' || status === 'blocked' ? '-' : ''),
    owner,
    at: row.createdAt
  };
}

function extractSubMillisecondDigits(iso: string): string {
  const match = iso.match(/[T ]\d{2}:\d{2}:\d{2}\.(\d+)/);
  if (!match) return '000000';
  return match[1].padEnd(9, '0').slice(3, 9);
}

function compareIsoTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 0;
  if (ta !== tb) return ta - tb;
  const subA = extractSubMillisecondDigits(a);
  const subB = extractSubMillisecondDigits(b);
  if (subA !== subB) return subA < subB ? -1 : 1;
  return 0;
}

function compareWorkRows(a: ApiWorkEventRow, b: ApiWorkEventRow): number {
  const tsDiff = compareIsoTimestamps(a.createdAt, b.createdAt);
  if (tsDiff !== 0) return tsDiff;
  if (typeof a.seq === 'number' && typeof b.seq === 'number' && a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  return 0;
}

/**
 * Build an unbounded latest-per-task map from recent + `/work-events/latest` rows,
 * using microsecond timestamp precision and backend `seq` tie-breaker so >500 distinct tasks
 * never lose their current state.
 */
export function buildLatestByTask(recent: ApiWorkEventRow[], latest: ApiWorkEventRow[]): Record<string, WorkEntry> {
  const orderedRecent = normalizeWorkRowsChronological(recent);
  const orderedLatest = normalizeWorkRowsChronological(latest);
  const seenIds = new Set<string>();
  const combined: ApiWorkEventRow[] = [];
  // Keep recent before latest so even identical timestamps without `seq` let latest rows win stably.
  for (const row of orderedRecent) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    combined.push(row);
  }
  for (const row of orderedLatest) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    combined.push(row);
  }
  combined.sort(compareWorkRows);
  const byTask: Record<string, WorkEntry> = {};
  for (const row of combined) {
    const entry = mapWorkRow(row);
    byTask[entry.taskId] = entry;
  }
  return byTask;
}

/**
 * Merge latest-per-task rows into a recent work-event window without exceeding 500 entries,
 * ensuring older completed tasks evicted from the 500-event tail remain visible to `workState()`.
 */
export function mergeLatestIntoWindow(
  recent: ApiWorkEventRow[],
  latest: ApiWorkEventRow[],
  limit = 500
): ApiWorkEventRow[] {
  const orderedRecent = normalizeWorkRowsChronological(recent);
  if (!latest.length) return orderedRecent.slice(-limit);
  const orderedLatest = normalizeWorkRowsChronological(latest);
  const pinnedById = new Map<string, ApiWorkEventRow>();
  for (const row of orderedLatest.slice(-limit)) pinnedById.set(row.id, row);
  const remainingSlots = Math.max(0, limit - pinnedById.size);
  // Guard `remainingSlots > 0`: in JavaScript `arr.slice(-0)` equals `arr.slice(0)` and returns the full array.
  const extraRecent =
    remainingSlots > 0 ? orderedRecent.filter((row) => !pinnedById.has(row.id)).slice(-remainingSlots) : [];
  // Keep `extraRecent` before `pinnedById` so even identical timestamps without `seq` retain latest-after-older stability.
  return normalizeWorkRowsChronological([...extraRecent, ...pinnedById.values()]).slice(-limit);
}

/**
 * Normalize server work-event rows into ascending chronological order (with microsecond precision
 * and backend `seq` tie-breaker) so `workState()` always selects the newest status for every task,
 * even if rows share the same millisecond or arrive newest-first (`DESC`).
 */
function normalizeWorkRowsChronological(rows: ApiWorkEventRow[]): ApiWorkEventRow[] {
  if (rows.length <= 1) return rows;
  const base = compareWorkRows(rows[0], rows[rows.length - 1]) > 0 ? [...rows].reverse() : [...rows];
  return base.sort(compareWorkRows);
}

function sameWorkEntry(a: WorkEntry, b: WorkEntry): boolean {
  return (
    a.id === b.id &&
    a.taskId === b.taskId &&
    a.signature === b.signature &&
    a.objectId === b.objectId &&
    a.status === b.status &&
    a.note === b.note &&
    a.owner === b.owner &&
    a.at === b.at &&
    a.title[0] === b.title[0] &&
    a.title[1] === b.title[1]
  );
}

function createFailClosedEmptyStore<T>(empty: T): RecordStore<T> {
  const state: Stored<T> = { value: empty, error: false };
  return {
    snapshot: () => state,
    subscribe: () => () => {},
    update: async () => 'refused',
    clear: async () => 'refused'
  };
}

/**
 * Strictly online, fail-closed operational records repository for API mode.
 * Never writes dispatch, work, guidance, or revision mutations to `localStorage` or IndexedDB.
 */
export function createApiOpsRepo(
  client: ApiClient,
  getIncidentId: () => string | null,
  options: ApiOpsRepoOptions = {}
): OpsRepo {
  const eventStream = options.eventStream;
  const getIncidentCrs = options.getIncidentCrs ?? (() => dataCrs);
  const now = options.now ?? (() => Date.now());

  let epoch = 0;
  let orders: DispatchOrderV2[] = [];
  let dispatchLoaded = false;
  let dispatchLoading = false;
  let dispatchError = false;
  let dispatchSyncedAt: number | null = null;
  let dispatchConflict: DispatchConflictInfo | null = null;
  let latestHazardRevision: number | null = null;
  let dispatchController: AbortController | null = null;
  const dispatchListeners = new Set<() => void>();
  let unsubDispatchEvents: (() => void) | null = null;
  const resetCallbacks = new Set<() => void>();

  const recordHazardRevision = (value: unknown) => {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
      if (latestHazardRevision === null || value > latestHazardRevision) {
        latestHazardRevision = value;
      }
    }
  };

  const notifyDispatch = () => {
    for (const listener of dispatchListeners) listener();
  };

  const upsertOrder = (order: DispatchOrderV2) => {
    const idx = orders.findIndex((item) => item.id === order.id);
    if (idx === -1) orders = [order, ...orders];
    else orders = orders.map((item, i) => (i === idx ? order : item));
    recordHazardRevision(order.hazardRevision);
    dispatchLoaded = true;
    dispatchError = false;
    dispatchSyncedAt = now();
    dispatchConflict = null;
    notifyDispatch();
  };

  const listOrdersV2 = async (signal?: AbortSignal): Promise<DispatchOrderV2[]> => {
    const incidentId = getIncidentId();
    if (!incidentId) throw new Error('No active incident selected');
    const reqEpoch = epoch;
    const response = await client.json<ApiDispatchListResponse>(
      `/api/v1/incidents/${encodeURIComponent(incidentId)}/dispatch-orders`,
      { signal }
    );
    const items = Array.isArray(response?.items) ? response.items : [];
    if (reqEpoch !== epoch) return items;
    recordHazardRevision(response?.hazardRevision);
    for (const item of items) recordHazardRevision(item.hazardRevision);
    orders = items;
    dispatchLoaded = true;
    dispatchError = false;
    dispatchSyncedAt = now();
    notifyDispatch();
    return items;
  };

  const refreshDispatch = async (signal?: AbortSignal): Promise<void> => {
    const incidentId = getIncidentId();
    if (!incidentId) return;
    const reqEpoch = epoch;
    dispatchController?.abort();
    const localController = signal ? null : new AbortController();
    dispatchController = localController;
    dispatchLoading = true;
    try {
      await listOrdersV2(signal ?? localController?.signal);
    } catch (error) {
      if (reqEpoch !== epoch || localController?.signal.aborted) return;
      if (error instanceof ApiHttpError && error.status === 403 && options.isResidentOnly?.() === true) {
        // Resident-only accounts do not have dispatch:read; show an empty dispatch view without a false error banner.
        orders = [];
        dispatchLoaded = true;
        dispatchError = false;
        notifyDispatch();
        return;
      }
      dispatchError = true;
      notifyDispatch();
    } finally {
      if (reqEpoch === epoch) dispatchLoading = false;
    }
  };

  const runDispatchMutation = async (path: string, method: string, body: unknown): Promise<DispatchMutationResult> => {
    const incidentId = getIncidentId();
    if (!incidentId) return 'failed';
    const reqEpoch = epoch;
    try {
      const updated = await client.json<DispatchOrderV2>(path, { method, json: body });
      if (reqEpoch !== epoch) return 'failed';
      if (updated && typeof updated.id === 'string') upsertOrder(updated);
      else await refreshDispatch();
      return 'saved';
    } catch (error) {
      if (reqEpoch !== epoch) return 'failed';
      if (error instanceof ApiHttpError) {
        if (error.status === 409) {
          dispatchConflict = parseConflictInfo(error);
          recordHazardRevision(dispatchConflict.currentHazardRevision);
          await refreshDispatch().catch(() => undefined);
          return 'conflict';
        }
        if (error.status === 400 || error.status === 403 || error.status === 422) {
          return 'refused';
        }
      }
      return 'failed';
    }
  };

  const dispatch: DispatchRepository = {
    listV2: listOrdersV2,
    refresh: refreshDispatch,
    lastSyncedAt: () => dispatchSyncedAt,
    lastConflict: () => dispatchConflict,
    lastHazardRevision: () => latestHazardRevision,
    async issueV2(input: IssueDispatchV2Input): Promise<DispatchMutationResult> {
      const incidentId = getIncidentId();
      if (!incidentId) return 'failed';
      return runDispatchMutation(`/api/v1/incidents/${encodeURIComponent(incidentId)}/dispatch-orders`, 'POST', input);
    },
    async updatePhaseV2(input: UpdateDispatchPhaseV2Input): Promise<DispatchMutationResult> {
      const { orderId, ...body } = input;
      return runDispatchMutation(`/api/v1/dispatch-orders/${encodeURIComponent(orderId)}/phase`, 'PATCH', body);
    },
    async recallV2(input: RecallDispatchV2Input): Promise<DispatchMutationResult> {
      const { orderId, ...body } = input;
      return runDispatchMutation(`/api/v1/dispatch-orders/${encodeURIComponent(orderId)}/recall`, 'POST', body);
    },
    async resumeV2(input: ResumeDispatchV2Input): Promise<DispatchMutationResult> {
      const { orderId, ...body } = input;
      return runDispatchMutation(`/api/v1/dispatch-orders/${encodeURIComponent(orderId)}/resume`, 'POST', body);
    },
    store(_scope: string, decode: (text: string) => DispatchOrder | null): RecordStore<DispatchOrder | null> {
      const loadingSnapshot: Stored<DispatchOrder | null> = { value: null, error: false, loading: true };
      const loadingErrorSnapshot: Stored<DispatchOrder | null> = { value: null, error: true, loading: true };
      const errorSnapshot: Stored<DispatchOrder | null> = { value: null, error: true };
      const emptySnapshot: Stored<DispatchOrder | null> = { value: null, error: false };
      let cachedKey = '';
      let cachedSnapshot: Stored<DispatchOrder | null> = loadingSnapshot;

      resetCallbacks.add(() => {
        cachedKey = '';
        cachedSnapshot = loadingSnapshot;
      });

      const snapshot = (): Stored<DispatchOrder | null> => {
        if (!dispatchLoaded) {
          const key = dispatchError ? 'loading:err' : 'loading:ok';
          if (cachedKey !== key) {
            cachedKey = key;
            cachedSnapshot = dispatchError ? loadingErrorSnapshot : loadingSnapshot;
          }
          return cachedSnapshot;
        }
        if (dispatchError) {
          if (cachedKey !== 'error') {
            cachedKey = 'error';
            cachedSnapshot = errorSnapshot;
          }
          return cachedSnapshot;
        }
        const active = orders.find((item) => OCCUPYING_STATUSES.has(item.status)) ?? orders[0] ?? null;
        if (!active) {
          if (cachedKey !== 'empty') {
            cachedKey = 'empty';
            cachedSnapshot = emptySnapshot;
          }
          return cachedSnapshot;
        }
        const crs = getIncidentCrs();
        const key = `${crs}:${active.id}:${active.version}:${active.phase}:${active.status}:${active.recalledAt ?? ''}:${active.chosenOptionId ?? ''}`;
        if (key !== cachedKey) {
          cachedKey = key;
          try {
            const compat = mapOrderV2ToCompat(active, crs);
            cachedSnapshot = { value: decode(JSON.stringify(compat)), error: false };
          } catch {
            cachedSnapshot = errorSnapshot;
          }
        }
        return cachedSnapshot;
      };

      return {
        snapshot,
        subscribe(listener) {
          dispatchListeners.add(listener);
          if (dispatchListeners.size === 1) {
            if (!dispatchLoaded && !dispatchLoading) void refreshDispatch();
            if (eventStream && !unsubDispatchEvents) {
              unsubDispatchEvents = eventStream.subscribeEvents((event) => {
                if (event.type.startsWith('dispatch.') || event.type === 'hazard.updated') {
                  recordHazardRevision(event.data?.hazardRevision);
                  void refreshDispatch();
                }
              });
            }
          }
          return () => {
            dispatchListeners.delete(listener);
            if (!dispatchListeners.size && unsubDispatchEvents) {
              unsubDispatchEvents();
              unsubDispatchEvents = null;
            }
          };
        },
        // Generic RecordStore writes cannot supply v2 optimistic-lock versions or server-verified route options.
        update: async () => 'failed',
        clear: async () => 'refused'
      };
    }
  };

  type WorkChannel = {
    hydrated: boolean;
    historyEntries: WorkEntry[];
    error: boolean;
    latestSnapshot: Stored<Record<string, WorkEntry>>;
    historySyncCallbacks: Set<() => void>;
    historyResetCallbacks: Set<() => void>;
    latestSubscribers: Set<() => void>;
    activeListenerCount: number;
    unsubEvents: (() => void) | null;
    controller: AbortController | null;
    reload: () => Promise<void>;
    onListenerAdded: () => void;
    onListenerRemoved: () => void;
  };

  const emptyWorkLatest: Record<string, WorkEntry> = {};
  const workChannels = new Map<string, WorkChannel>();

  const getWorkChannel = (datasetVersion: string): WorkChannel => {
    const existing = workChannels.get(datasetVersion);
    if (existing) return existing;
    const initialLatest: Stored<Record<string, WorkEntry>> = { value: emptyWorkLatest, error: false, loading: true };
    const channel: WorkChannel = {
      hydrated: false,
      historyEntries: [],
      error: false,
      latestSnapshot: initialLatest,
      historySyncCallbacks: new Set(),
      historyResetCallbacks: new Set(),
      latestSubscribers: new Set(),
      activeListenerCount: 0,
      unsubEvents: null,
      controller: null,
      reload: async () => {
        const incidentId = getIncidentId();
        if (!incidentId) return;
        const reqEpoch = epoch;
        channel.controller?.abort();
        const localController = new AbortController();
        channel.controller = localController;
        try {
          const res = await client.json<{ items?: ApiWorkEventRow[]; total?: number }>(
            `/api/v1/incidents/${encodeURIComponent(incidentId)}/work-events?limit=500`,
            { signal: localController.signal }
          );
          if (reqEpoch !== epoch || localController.signal.aborted) return;
          const rows = Array.isArray(res?.items) ? res.items : [];
          let latestRows: ApiWorkEventRow[] = [];
          if (typeof res?.total === 'number' && res.total > rows.length) {
            try {
              const latestRes = await client.json<{ items?: ApiWorkEventRow[] }>(
                `/api/v1/incidents/${encodeURIComponent(incidentId)}/work-events/latest`,
                { signal: localController.signal }
              );
              if (reqEpoch !== epoch || localController.signal.aborted) return;
              latestRows = Array.isArray(latestRes?.items) ? latestRes.items : [];
            } catch {
              if (reqEpoch !== epoch || localController.signal.aborted) return;
              /* Best-effort: keep recent 500 window if /latest is unavailable on older server. */
            }
          }
          if (reqEpoch !== epoch || localController.signal.aborted) return;
          const ordered = mergeLatestIntoWindow(rows, latestRows, 500);
          channel.historyEntries = ordered.map(mapWorkRow);
          channel.hydrated = true;
          channel.error = false;
          channel.latestSnapshot = { value: buildLatestByTask(rows, latestRows), error: false };
          for (const sync of channel.historySyncCallbacks) sync();
          for (const listener of channel.latestSubscribers) listener();
        } catch {
          if (reqEpoch !== epoch || localController.signal.aborted) return;
          channel.error = true;
          channel.latestSnapshot = { value: channel.latestSnapshot.value, error: true };
          for (const sync of channel.historySyncCallbacks) sync();
          for (const listener of channel.latestSubscribers) listener();
        }
      },
      onListenerAdded: () => {
        channel.activeListenerCount += 1;
        if (channel.activeListenerCount === 1) {
          void channel.reload();
          if (eventStream) {
            channel.unsubEvents = eventStream.subscribeEvents((event) => {
              if (event.type === 'work.created') void channel.reload();
            });
          }
        }
      },
      onListenerRemoved: () => {
        channel.activeListenerCount = Math.max(0, channel.activeListenerCount - 1);
        if (channel.activeListenerCount === 0) {
          channel.controller?.abort();
          channel.controller = null;
          channel.unsubEvents?.();
          channel.unsubEvents = null;
        }
      }
    };

    resetCallbacks.add(() => {
      channel.controller?.abort();
      channel.controller = null;
      channel.hydrated = false;
      channel.historyEntries = [];
      channel.error = false;
      channel.latestSnapshot = initialLatest;
      for (const resetHistory of channel.historyResetCallbacks) resetHistory();
      for (const listener of channel.latestSubscribers) listener();
    });

    workChannels.set(datasetVersion, channel);
    return channel;
  };

  const work = (datasetVersion: string, decode: (text: string) => WorkEntry[]): RecordStore<WorkEntry[]> => {
    const channel = getWorkChannel(datasetVersion);
    const initial: Stored<WorkEntry[]> = { value: [], error: false, loading: true };
    const decodeFromChannel = (prev: WorkEntry[]): Stored<WorkEntry[]> => {
      if (channel.error) return { value: prev, error: true };
      if (!channel.hydrated) return initial;
      try {
        return { value: decode(JSON.stringify(channel.historyEntries)), error: false };
      } catch {
        return { value: prev, error: true };
      }
    };
    let current: Stored<WorkEntry[]> = decodeFromChannel([]);
    const listeners = new Set<() => void>();

    const emit = (next: Stored<WorkEntry[]>) => {
      current = next;
      for (const listener of listeners) listener();
    };

    const syncFromChannel = () => {
      emit(decodeFromChannel(current.value));
    };

    const resetStore = () => {
      emit(initial);
    };

    channel.historyResetCallbacks.add(resetStore);

    return {
      snapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          channel.historySyncCallbacks.add(syncFromChannel);
          channel.onListenerAdded();
        }
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            channel.historySyncCallbacks.delete(syncFromChannel);
            channel.onListenerRemoved();
          }
        };
      },
      async update(change): Promise<SaveResult> {
        const incidentId = getIncidentId();
        if (!incidentId) return 'failed';
        const proposed = change(current.value);
        if (proposed === null) return 'refused';
        if (proposed === current.value) return 'saved';
        const proposedById = new Map(proposed.map((entry) => [entry.id, entry]));
        for (const existing of current.value) {
          const next = proposedById.get(existing.id);
          if (!next || !sameWorkEntry(existing, next)) {
            // Work events are append-only in the API; refuse dropped in-place edits or deletions.
            return 'refused';
          }
        }
        const existingIds = new Set(current.value.map((entry) => entry.id));
        const additions = proposed.filter((entry) => !existingIds.has(entry.id));
        if (!additions.length) return 'saved';
        try {
          for (const entry of additions) {
            const safeSignature = entry.signature.length > 512 ? workSignatureDigest(entry.signature) : entry.signature;
            await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/work-events`, {
              method: 'POST',
              json: {
                taskKey: entry.taskId,
                status: WORK_STATUS_TO_API[entry.status],
                note: entry.note || null,
                signature: safeSignature,
                objectId: entry.objectId,
                title: entry.title,
                ownerName: entry.owner || null
              }
            });
          }
          await channel.reload();
          return 'saved';
        } catch (error) {
          if (error instanceof ApiHttpError && (error.status === 403 || error.status === 409 || error.status === 422)) {
            return 'refused';
          }
          return 'failed';
        }
      },
      clear: async () => 'refused'
    };
  };

  const workLatest = (datasetVersion: string): RecordStore<Record<string, WorkEntry>> => {
    const channel = getWorkChannel(datasetVersion);
    return {
      snapshot: () => channel.latestSnapshot,
      subscribe(listener) {
        channel.latestSubscribers.add(listener);
        channel.onListenerAdded();
        return () => {
          channel.latestSubscribers.delete(listener);
          channel.onListenerRemoved();
        };
      },
      update: async () => 'refused',
      clear: async () => 'refused'
    };
  };

  const scenarioRevision = (
    _datasetVersion: string,
    decode: (text: string) => ScenarioRevision
  ): RecordStore<ScenarioRevision> => {
    const initial: Stored<ScenarioRevision> = { value: { applied: false, at: null }, error: false, loading: true };
    let current: Stored<ScenarioRevision> = initial;
    const listeners = new Set<() => void>();
    let unsubEvents: (() => void) | null = null;
    let controller: AbortController | null = null;

    const emit = (next: Stored<ScenarioRevision>) => {
      current = next;
      for (const listener of listeners) listener();
    };

    resetCallbacks.add(() => {
      controller?.abort();
      controller = null;
      emit(initial);
    });

    const reload = async () => {
      const incidentId = getIncidentId();
      if (!incidentId) return;
      const reqEpoch = epoch;
      controller?.abort();
      const localController = new AbortController();
      controller = localController;
      try {
        const rows = await client.json<IncidentRevisionSummary[]>(
          `/api/v1/incidents/${encodeURIComponent(incidentId)}/revisions`,
          { signal: localController.signal }
        );
        if (reqEpoch !== epoch || localController.signal.aborted) return;
        const list = Array.isArray(rows) ? rows : [];
        const latest = list.at(-1);
        const next: ScenarioRevision = { applied: list.length > 0, at: latest?.publishedAt ?? null };
        emit({ value: decode(JSON.stringify(next)), error: false });
      } catch {
        if (reqEpoch !== epoch || localController.signal.aborted) return;
        emit({ value: current.value, error: true });
      }
    };

    return {
      snapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          void reload();
          if (eventStream) {
            unsubEvents = eventStream.subscribeEvents((event) => {
              if (event.type === 'revision.published') void reload();
            });
          }
        }
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            controller?.abort();
            controller = null;
            unsubEvents?.();
            unsubEvents = null;
          }
        };
      },
      // Publishing a revision requires an explicit expectedHazardRevision via incidents.publishRevision().
      update: async () => 'refused',
      clear: async () => 'refused'
    };
  };

  const guidance = (
    _networkId: string,
    decode: (text: string) => ResidentGuidance[]
  ): RecordStore<ResidentGuidance[]> => {
    const initial: Stored<ResidentGuidance[]> = { value: [], error: false, loading: true };
    let current: Stored<ResidentGuidance[]> = initial;
    const listeners = new Set<() => void>();
    let unsubEvents: (() => void) | null = null;
    let controller: AbortController | null = null;

    const emit = (next: Stored<ResidentGuidance[]>) => {
      current = next;
      for (const listener of listeners) listener();
    };

    resetCallbacks.add(() => {
      controller?.abort();
      controller = null;
      emit(initial);
    });

    const reload = async () => {
      const incidentId = getIncidentId();
      if (!incidentId) return;
      const reqEpoch = epoch;
      controller?.abort();
      const localController = new AbortController();
      controller = localController;
      try {
        const res = await client.json<{ items?: ApiGuidanceRow[] }>(
          `/api/v1/incidents/${encodeURIComponent(incidentId)}/guidance`,
          { signal: localController.signal }
        );
        if (reqEpoch !== epoch || localController.signal.aborted) return;
        const crs = getIncidentCrs();
        const items = (Array.isArray(res?.items) ? res.items : []).map((row) => mapGuidanceRow(row, crs));
        emit({ value: decode(JSON.stringify(items)), error: false });
      } catch {
        if (reqEpoch !== epoch || localController.signal.aborted) return;
        emit({ value: current.value, error: true });
      }
    };

    return {
      snapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          void reload();
          if (eventStream) {
            unsubEvents = eventStream.subscribeEvents((event) => {
              if (event.type === 'guidance.updated') void reload();
            });
          }
        }
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            controller?.abort();
            controller = null;
            unsubEvents?.();
            unsubEvents = null;
          }
        };
      },
      update: async () => 'failed',
      clear: async () => 'refused'
    };
  };

  const reset = () => {
    epoch += 1;
    dispatchController?.abort();
    dispatchController = null;
    orders = [];
    dispatchLoaded = false;
    dispatchLoading = false;
    dispatchError = false;
    dispatchSyncedAt = null;
    dispatchConflict = null;
    latestHazardRevision = null;
    for (const cb of resetCallbacks) cb();
    notifyDispatch();
  };

  return {
    work,
    workLatest,
    scenarioRevision,
    dispatch,
    guidance,
    signals: (datasetVersion: string, decode: (text: string) => GeometryRecord[]) =>
      options.fieldReports
        ? options.fieldReports.signalsStore(datasetVersion, decode)
        : createFailClosedEmptyStore<GeometryRecord[]>([]),
    pendingSos: <T>() => createFailClosedEmptyStore<T | null>(null),
    reset
  };
}
