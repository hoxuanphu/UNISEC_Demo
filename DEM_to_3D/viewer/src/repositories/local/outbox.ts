import type { GeometryRecord } from '../../geo/vector/types';
import { storageKeys } from '../../shared/storage/storageKeys';
import type { OutboxFlushSummary, QueuedMutationResult, ReportOutboxItem, SaveResult } from '../contracts';
import { getDefaultDearDatabase, type DearLocalDatabase } from './database';

const OUTBOX_SYNC_CHANNEL = 'dear:outbox-sync';
const DEFAULT_LEASE_MS = 15_000;

export type OutboxStoredRow = ReportOutboxItem & {
  leaseOwner?: string;
  leaseExpiresAt?: number;
};

export type FieldReportSendPayload = {
  idempotencyKey: string;
  incidentVersion: string;
  ownerId: string;
  sessionId: string;
  record: GeometryRecord;
  mediaIds: string[];
  serverMediaIds?: Record<string, string>;
};

export type FieldReportSendResponse = {
  status: SaveResult;
  serverId?: string;
};

export interface FieldReportTransport {
  send(payload: FieldReportSendPayload): Promise<FieldReportSendResponse>;
  attachMedia?(payload: {
    serverId: string;
    mediaId: string;
    idempotencyKey: string;
    serverMediaIds?: Record<string, string>;
  }): Promise<SaveResult>;
}

export type LocalOutboxOptions = {
  db?: DearLocalDatabase;
  tabId?: string;
  leaseMs?: number;
  now?: () => number;
};

export type OutboxPreparedMedia = {
  verifiedLocalIds: ReadonlySet<string>;
  transientFailedLocalIds: ReadonlySet<string>;
  permanentRejectedLocalIds: ReadonlySet<string>;
};

export type OutboxFlushOptions = {
  verifiedMediaIds?: ReadonlySet<string>;
  /** Optional media uploader executed strictly inside the item's transactional lease (prevents multi-tab races). */
  prepareMedia?: (item: ReportOutboxItem, leaseToken: string) => Promise<OutboxPreparedMedia>;
  allowMinimalSos?: boolean;
  waitForMedia?: boolean;
  getActiveOwnerId?: () => string;
  getActiveIncidentVersion?: () => string;
};

export interface LocalReportOutbox {
  enqueue(item: Omit<ReportOutboxItem, 'status' | 'attempts'>): Promise<QueuedMutationResult>;
  list(incidentVersion: string, ownerId: string): Promise<ReportOutboxItem[]>;
  discard(id: string): Promise<SaveResult>;
  discardStale(expected: ReportOutboxItem, activeSession: () => string): Promise<SaveResult>;
  reconcileStale(id: string, activeSessionId: string): Promise<SaveResult>;
  recordServerMediaId(itemId: string, localMediaId: string, serverMediaId: string): Promise<string | undefined>;
  recordRejectedMediaId(itemId: string, localMediaId: string, reason?: string, leaseToken?: string): Promise<void>;
  markRejected(itemId: string, reason: string): Promise<void>;
  flush(
    incidentVersion: string,
    ownerId: string,
    activeSessionId: string | (() => string),
    transport: FieldReportTransport,
    options?: OutboxFlushOptions
  ): Promise<OutboxFlushSummary>;
  subscribe(listener: () => void): () => void;
}

function isObservationRecord(record: GeometryRecord): boolean {
  if (!record || record.feature?.geometry?.type !== 'Point') return false;
  const obs = record.feature.properties?.dearObservation as { schema?: unknown; kind?: unknown } | undefined;
  return !!obs && obs.schema === 'field-observation/v1' && typeof obs.kind === 'string';
}

function isHelpRecord(record: GeometryRecord): boolean {
  const obs = record.feature.properties?.dearObservation as { kind?: unknown } | undefined;
  return obs?.kind === 'help';
}

function broadcastOutboxSync(): void {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(OUTBOX_SYNC_CHANNEL);
      ch.postMessage({ type: 'outbox-updated' });
      ch.close();
    } catch {
      /* Ignore restricted channels. */
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OUTBOX_SYNC_CHANNEL));
  }
}

function stripLease(row: OutboxStoredRow): ReportOutboxItem {
  const { leaseOwner: _owner, leaseExpiresAt: _exp, ...item } = row;
  void _owner;
  void _exp;
  return item;
}

/**
 * Multi-report IndexedDB outbox with strict `(incidentVersion, ownerId)` isolation,
 * session-change deferral (`stale-session`), and transactional finite single-tab leasing
 * to prevent duplicate sends across browser tabs.
 */
export function createLocalOutbox(options: LocalOutboxOptions = {}): LocalReportOutbox {
  const db = options.db ?? getDefaultDearDatabase();
  const tabId =
    options.tabId ??
    `tab-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const now = options.now ?? (() => Date.now());

  return {
    async enqueue(item) {
      if (!item.incidentVersion || !item.ownerId || !item.sessionId || !item.idempotencyKey) return 'refused';
      if (!isObservationRecord(item.record)) return 'refused';
      const submission = item.record.feature?.properties?.dearSubmission as { authorId?: unknown } | undefined;
      if (typeof submission?.authorId === 'string' && submission.authorId !== item.ownerId) return 'refused';
      try {
        await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const existing = await tx.store('outbox').getAll<OutboxStoredRow>();
          const duplicate = existing.find(
            (row) =>
              row.incidentVersion === item.incidentVersion &&
              row.ownerId === item.ownerId &&
              row.idempotencyKey === item.idempotencyKey
          );
          if (duplicate) return;
          const row: OutboxStoredRow = {
            ...item,
            status: 'queued',
            attempts: 0
          };
          await tx.store('outbox').put(row as unknown as Record<string, unknown>);
        });
        broadcastOutboxSync();
        return 'queued';
      } catch {
        return 'failed';
      }
    },

    async list(incidentVersion, ownerId) {
      if (!incidentVersion || !ownerId) return [];
      const rows = await db.transaction(['outbox'], 'readonly', (tx) => tx.store('outbox').getAll<OutboxStoredRow>());
      return rows
        .filter((row) => row.incidentVersion === incidentVersion && row.ownerId === ownerId)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)))
        .map(stripLease);
    },

    async discard(id) {
      try {
        await db.transaction(['outbox'], 'readwrite', (tx) => tx.store('outbox').delete(id));
        broadcastOutboxSync();
        return 'saved';
      } catch {
        return 'failed';
      }
    },

    async discardStale(expected, activeSession) {
      try {
        const deleted = await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const store = tx.store('outbox');
          const current = await store.get<OutboxStoredRow>(expected.id);
          const session = activeSession();
          if (
            !session ||
            !current ||
            current.sessionId === session ||
            current.sessionId !== expected.sessionId ||
            current.ownerId !== expected.ownerId ||
            current.incidentVersion !== expected.incidentVersion ||
            current.idempotencyKey !== expected.idempotencyKey
          )
            return false;
          await store.delete(expected.id);
          return true;
        });
        if (!deleted) return 'refused';
        broadcastOutboxSync();
        return 'saved';
      } catch {
        return 'failed';
      }
    },

    async reconcileStale(id, activeSessionId) {
      if (!activeSessionId) return 'refused';
      try {
        const updated = await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const current = await tx.store('outbox').get<OutboxStoredRow>(id);
          if (!current) return false;
          await tx.store('outbox').put({
            ...current,
            sessionId: activeSessionId,
            status: 'queued',
            leaseOwner: undefined,
            leaseExpiresAt: undefined
          } as unknown as Record<string, unknown>);
          return true;
        });
        if (!updated) return 'refused';
        broadcastOutboxSync();
        return 'saved';
      } catch {
        return 'failed';
      }
    },

    async recordServerMediaId(itemId, localMediaId, serverMediaId) {
      if (!itemId || !localMediaId || !serverMediaId) return undefined;
      return db.transaction(['outbox'], 'readwrite', async (tx) => {
        const current = await tx.store('outbox').get<OutboxStoredRow>(itemId);
        if (!current) return undefined;
        // First-writer-wins: never overwrite a committed local->server media mapping across tabs/retries (R2-07).
        const existing = current.serverMediaIds?.[localMediaId];
        if (existing) return existing;
        const nextMap = { ...(current.serverMediaIds ?? {}), [localMediaId]: serverMediaId };
        await tx.store('outbox').put({
          ...current,
          serverMediaIds: nextMap
        } as unknown as Record<string, unknown>);
        return serverMediaId;
      });
    },

    async recordRejectedMediaId(itemId, localMediaId, reason = 'media-rejected', leaseToken) {
      if (!itemId || !localMediaId) return;
      await db.transaction(['outbox'], 'readwrite', async (tx) => {
        const current = await tx.store('outbox').get<OutboxStoredRow>(itemId);
        if (!current) return;
        if (leaseToken && current.leaseOwner !== leaseToken) return;
        const nextRejected = current.rejectedMediaIds?.includes(localMediaId)
          ? current.rejectedMediaIds
          : [...(current.rejectedMediaIds ?? []), localMediaId];
        await tx.store('outbox').put({
          ...current,
          rejectedMediaIds: nextRejected,
          lastError: reason
        } as unknown as Record<string, unknown>);
      });
    },

    async markRejected(itemId, reason) {
      if (!itemId) return;
      await db.transaction(['outbox'], 'readwrite', async (tx) => {
        const current = await tx.store('outbox').get<OutboxStoredRow>(itemId);
        if (!current) return;
        await tx.store('outbox').put({
          ...current,
          status: 'failed',
          lastError: reason,
          leaseOwner: undefined,
          leaseExpiresAt: undefined
        } as unknown as Record<string, unknown>);
      });
      broadcastOutboxSync();
    },

    async flush(incidentVersion, ownerId, activeSessionId, transport, flushOptions = {}) {
      const summary: OutboxFlushSummary = { synced: [], deferred: [], failed: [] };
      const resolveSession = () => (typeof activeSessionId === 'function' ? activeSessionId() : activeSessionId);
      const resolveOwner = () => flushOptions.getActiveOwnerId?.() ?? ownerId;
      const resolveIncident = () => flushOptions.getActiveIncidentVersion?.() ?? incidentVersion;
      if (!incidentVersion || !ownerId || !resolveSession()) return summary;

      const markStale = async (id: string, leaseToken?: string) => {
        await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const current = await tx.store('outbox').get<OutboxStoredRow>(id);
          if (!current) return;
          if (leaseToken && current.leaseOwner !== leaseToken) return;
          const live = resolveSession();
          if (live && current.sessionId === live) return;
          await tx.store('outbox').put({
            ...current,
            status: 'stale-session',
            leaseOwner: undefined,
            leaseExpiresAt: undefined
          } as unknown as Record<string, unknown>);
        });
        broadcastOutboxSync();
      };

      let earliestLeaseExpiry: number | undefined;
      const pushUnique = (list: string[], id: string) => {
        if (!list.includes(id)) list.push(id);
      };
      const recordMediaRetryPending = (id: string) => {
        if (!summary.mediaRetryPending) summary.mediaRetryPending = [];
        pushUnique(summary.mediaRetryPending, id);
      };
      const recordRejected = (id: string) => {
        if (!summary.rejected) summary.rejected = [];
        pushUnique(summary.rejected, id);
      };

      const scoped = await this.list(incidentVersion, ownerId);
      for (const candidate of scoped) {
        const liveSession = resolveSession();
        const liveOwner = resolveOwner();
        const liveIncident = resolveIncident();
        if (!liveSession || liveOwner !== ownerId || liveIncident !== incidentVersion) {
          break;
        }
        // Skip items already permanently rejected (media-rejected) without re-claiming, re-uploading, or re-POSTing.
        if (candidate.status === 'failed' && candidate.lastError === 'media-rejected') {
          recordRejected(candidate.id);
          summary.deferred.push(candidate.id);
          continue;
        }
        const embeddedAuthor = (
          candidate.record.feature?.properties?.dearSubmission as { authorId?: unknown } | undefined
        )?.authorId;
        if (typeof embeddedAuthor === 'string' && embeddedAuthor !== ownerId) {
          summary.deferred.push(candidate.id);
          continue;
        }
        if (candidate.sessionId !== liveSession) {
          await markStale(candidate.id);
          summary.deferred.push(candidate.id);
          continue;
        }

        // Atomically acquire a unique per-attempt finite lease before touching the network.
        // Rejects any active lease (including another concurrent flush in the same tab) and re-verifies live session/owner.
        const leaseToken = `${tabId}:${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`;
        const claimed = await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const current = await tx.store('outbox').get<OutboxStoredRow>(candidate.id);
          if (!current || current.ownerId !== ownerId || current.incidentVersion !== incidentVersion) return null;
          const currentLiveSession = resolveSession();
          if (
            !currentLiveSession ||
            current.sessionId !== currentLiveSession ||
            resolveOwner() !== ownerId ||
            resolveIncident() !== incidentVersion
          ) {
            return null;
          }
          const timestamp = now();
          if (current.leaseOwner && (current.leaseExpiresAt ?? 0) > timestamp) {
            const expiry = current.leaseExpiresAt!;
            earliestLeaseExpiry = earliestLeaseExpiry === undefined ? expiry : Math.min(earliestLeaseExpiry, expiry);
            return null;
          }
          const prevStatus = current.status;
          const next: OutboxStoredRow = {
            ...current,
            status: 'syncing',
            attempts: current.attempts + 1,
            leaseOwner: leaseToken,
            leaseExpiresAt: timestamp + leaseMs
          };
          await tx.store('outbox').put(next as unknown as Record<string, unknown>);
          return { row: next, prevStatus };
        });
        if (!claimed) {
          const postClaimSession = resolveSession();
          if (postClaimSession && candidate.sessionId !== postClaimSession) {
            await markStale(candidate.id);
            summary.deferred.push(candidate.id);
          }
          continue;
        }

        const { row: initialClaimedRow, prevStatus } = claimed;
        let claimedRow = initialClaimedRow;
        let verifiedSet: ReadonlySet<string> | undefined = flushOptions.verifiedMediaIds;
        let transientFailedSet: ReadonlySet<string> = new Set();
        let permanentRejectedSet: ReadonlySet<string> = new Set(claimedRow.rejectedMediaIds ?? []);

        if (flushOptions.prepareMedia) {
          try {
            const prep = await flushOptions.prepareMedia(stripLease(claimedRow), leaseToken);
            verifiedSet = prep.verifiedLocalIds;
            transientFailedSet = prep.transientFailedLocalIds;
            const refreshed = await db.transaction(['outbox'], 'readonly', (tx) =>
              tx.store('outbox').get<OutboxStoredRow>(claimedRow.id)
            );
            // If our lease was lost or superseded while uploading, abort this item without hitting the network.
            if (!refreshed || refreshed.leaseOwner !== leaseToken) {
              continue;
            }
            claimedRow = refreshed;
            permanentRejectedSet = new Set([...(claimedRow.rejectedMediaIds ?? []), ...prep.permanentRejectedLocalIds]);
          } catch {
            // Release lease cleanly back to prevStatus so a prepareMedia failure never stalls the item or sibling items.
            await db
              .transaction(['outbox'], 'readwrite', async (tx) => {
                const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
                if (!current || current.leaseOwner !== leaseToken) return;
                await tx.store('outbox').put({
                  ...current,
                  status: prevStatus,
                  leaseOwner: undefined,
                  leaseExpiresAt: undefined
                } as unknown as Record<string, unknown>);
              })
              .catch(() => {});
            summary.failed.push(claimedRow.id);
            continue;
          }
        }

        const allMediaIds = claimedRow.mediaIds ?? [];
        const verifiedIds = verifiedSet ? allMediaIds.filter((id) => verifiedSet.has(id)) : allMediaIds;

        // Any item that already has a serverId NEVER falls through to transport.send() again;
        // it only reconciles remaining delayed media attachments (preventing re-POST / attachedMediaIds wipe).
        if (claimedRow.serverId) {
          const alreadyAttached = new Set(claimedRow.attachedMediaIds ?? []);
          const remaining = allMediaIds.filter((id) => !alreadyAttached.has(id));
          const retryableRemaining = remaining.filter((id) => !permanentRejectedSet.has(id));
          const ready = retryableRemaining.filter((id) => verifiedIds.includes(id));

          if (!remaining.length) {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').delete(claimedRow.id);
            });
            summary.synced.push(claimedRow.id);
            broadcastOutboxSync();
            continue;
          }

          if (!retryableRemaining.length) {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'failed',
                lastError: 'media-rejected',
                rejectedMediaIds: [...permanentRejectedSet],
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
            recordRejected(claimedRow.id);
            summary.deferred.push(claimedRow.id);
            broadcastOutboxSync();
            continue;
          }

          if (!ready.length || !transport.attachMedia) {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'media-pending',
                rejectedMediaIds: permanentRejectedSet.size > 0 ? [...permanentRejectedSet] : current.rejectedMediaIds,
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
            if (retryableRemaining.some((id) => transientFailedSet.has(id))) {
              recordMediaRetryPending(claimedRow.id);
            } else {
              summary.deferred.push(claimedRow.id);
            }
            if (remaining.some((id) => permanentRejectedSet.has(id))) {
              recordRejected(claimedRow.id);
            }
            continue;
          }

          let failedAttach = false;
          const newlyRejected = new Set(permanentRejectedSet);
          for (const mediaId of ready) {
            try {
              const res = await transport.attachMedia({
                serverId: claimedRow.serverId,
                mediaId,
                idempotencyKey: `${claimedRow.idempotencyKey}:media:${mediaId}`,
                serverMediaIds: claimedRow.serverMediaIds
              });
              if (res === 'saved') {
                alreadyAttached.add(mediaId);
              } else if (res === 'refused') {
                newlyRejected.add(mediaId);
              } else {
                failedAttach = true;
              }
            } catch {
              failedAttach = true;
            }
          }
          const stillRemaining = allMediaIds.filter((id) => !alreadyAttached.has(id));
          const stillRetryable = stillRemaining.filter((id) => !newlyRejected.has(id));
          if (!stillRemaining.length) {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').delete(claimedRow.id);
            });
            summary.synced.push(claimedRow.id);
            broadcastOutboxSync();
          } else if (!stillRetryable.length) {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'failed',
                lastError: 'media-rejected',
                attachedMediaIds: [...alreadyAttached],
                rejectedMediaIds: [...newlyRejected],
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
            recordRejected(claimedRow.id);
            summary.deferred.push(claimedRow.id);
            broadcastOutboxSync();
          } else {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'media-pending',
                attachedMediaIds: [...alreadyAttached],
                rejectedMediaIds: newlyRejected.size > 0 ? [...newlyRejected] : current.rejectedMediaIds,
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
            if (failedAttach) {
              summary.failed.push(claimedRow.id);
              recordMediaRetryPending(claimedRow.id);
            } else if (stillRetryable.some((id) => transientFailedSet.has(id))) {
              recordMediaRetryPending(claimedRow.id);
            } else {
              summary.deferred.push(claimedRow.id);
            }
            if (stillRemaining.some((id) => newlyRejected.has(id))) {
              recordRejected(claimedRow.id);
            }
            broadcastOutboxSync();
          }
          continue;
        }

        const hasPendingMedia = verifiedIds.length < allMediaIds.length;
        const allowMinimal = flushOptions.allowMinimalSos !== false && isHelpRecord(claimedRow.record);
        const hasPermanentMediaRejection = allMediaIds.some((id) => permanentRejectedSet.has(id));
        const hasTransientMediaFailure = allMediaIds.some((id) => transientFailedSet.has(id));

        // Non-SOS items with permanently rejected media (400/403/413/422) stop retrying until user edits/replaces (R2-08).
        if (!allowMinimal && hasPermanentMediaRejection) {
          await db.transaction(['outbox'], 'readwrite', async (tx) => {
            const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
            if (!current || current.leaseOwner !== leaseToken) return;
            await tx.store('outbox').put({
              ...current,
              status: 'failed',
              lastError: 'media-rejected',
              rejectedMediaIds: [...permanentRejectedSet],
              leaseOwner: undefined,
              leaseExpiresAt: undefined
            } as unknown as Record<string, unknown>);
          });
          recordRejected(claimedRow.id);
          summary.deferred.push(claimedRow.id);
          broadcastOutboxSync();
          continue;
        }

        if (hasPendingMedia && !allowMinimal && flushOptions.waitForMedia) {
          await db.transaction(['outbox'], 'readwrite', async (tx) => {
            const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
            if (!current || current.leaseOwner !== leaseToken) return;
            await tx.store('outbox').put({
              ...current,
              status: 'queued',
              leaseOwner: undefined,
              leaseExpiresAt: undefined
            } as unknown as Record<string, unknown>);
          });
          if (hasTransientMediaFailure) {
            summary.failed.push(claimedRow.id);
          } else {
            summary.deferred.push(claimedRow.id);
          }
          continue;
        }

        // Final live scope check right before touching the network.
        const preSendSession = resolveSession();
        if (
          !preSendSession ||
          preSendSession !== claimedRow.sessionId ||
          resolveOwner() !== ownerId ||
          resolveIncident() !== incidentVersion
        ) {
          if (preSendSession && preSendSession !== claimedRow.sessionId) {
            await markStale(claimedRow.id, leaseToken);
          } else {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'queued',
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
          }
          summary.deferred.push(claimedRow.id);
          continue;
        }

        // Atomically freeze sentMediaIds and canonical serverMediaIds in IndexedDB BEFORE the first POST
        // so retries after dropped responses or page reloads replay the exact same payload hash (BE-04-02, R2-07).
        const frozenPayload = await db.transaction(['outbox'], 'readwrite', async (tx) => {
          const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
          if (!current || current.leaseOwner !== leaseToken) return null;
          const mediaIds = current.sentMediaIds !== undefined ? [...current.sentMediaIds] : [...verifiedIds];
          const serverMediaIds = current.serverMediaIds ? { ...current.serverMediaIds } : undefined;
          if (current.sentMediaIds === undefined) {
            await tx.store('outbox').put({
              ...current,
              sentMediaIds: mediaIds
            } as unknown as Record<string, unknown>);
          }
          return { mediaIds, serverMediaIds };
        });
        if (!frozenPayload) continue;
        const { mediaIds: submissionMediaIds, serverMediaIds: frozenServerMediaIds } = frozenPayload;

        try {
          const response = await transport.send({
            idempotencyKey: claimedRow.idempotencyKey,
            incidentVersion: claimedRow.incidentVersion,
            ownerId: claimedRow.ownerId,
            sessionId: claimedRow.sessionId,
            record: claimedRow.record,
            mediaIds: submissionMediaIds,
            serverMediaIds: frozenServerMediaIds
          });
          if (response.status === 'saved') {
            const unattached = allMediaIds.filter((id) => !submissionMediaIds.includes(id));
            const retryableUnattached = unattached.filter((id) => !permanentRejectedSet.has(id));
            if (retryableUnattached.length > 0 && response.serverId && transport.attachMedia) {
              await db.transaction(['outbox'], 'readwrite', async (tx) => {
                const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
                if (!current || current.leaseOwner !== leaseToken) return;
                await tx.store('outbox').put({
                  ...current,
                  status: 'media-pending',
                  serverId: response.serverId,
                  attachedMediaIds: submissionMediaIds,
                  rejectedMediaIds:
                    permanentRejectedSet.size > 0 ? [...permanentRejectedSet] : current.rejectedMediaIds,
                  leaseOwner: undefined,
                  leaseExpiresAt: undefined
                } as unknown as Record<string, unknown>);
              });
              // R2-06: SOS text succeeded, but transiently failed media MUST trigger backoff retry!
              if (retryableUnattached.some((id) => transientFailedSet.has(id))) {
                recordMediaRetryPending(claimedRow.id);
              }
              if (unattached.some((id) => permanentRejectedSet.has(id))) {
                recordRejected(claimedRow.id);
              }
            } else if (unattached.length > 0 && unattached.every((id) => permanentRejectedSet.has(id))) {
              // R2-06: SOS text succeeded while all remaining attachments were permanently rejected (422):
              // record rejection without scheduling futile retries.
              await db.transaction(['outbox'], 'readwrite', async (tx) => {
                const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
                if (!current || current.leaseOwner !== leaseToken) return;
                await tx.store('outbox').put({
                  ...current,
                  status: 'failed',
                  serverId: response.serverId,
                  attachedMediaIds: submissionMediaIds,
                  rejectedMediaIds: [...permanentRejectedSet],
                  lastError: 'media-rejected',
                  leaseOwner: undefined,
                  leaseExpiresAt: undefined
                } as unknown as Record<string, unknown>);
              });
              recordRejected(claimedRow.id);
            } else {
              await db.transaction(['outbox'], 'readwrite', async (tx) => {
                const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
                if (!current || current.leaseOwner !== leaseToken) return;
                await tx.store('outbox').delete(claimedRow.id);
              });
            }
            summary.synced.push(claimedRow.id);
            broadcastOutboxSync();
          } else if (response.status === 'refused' && resolveSession() !== claimedRow.sessionId) {
            await markStale(claimedRow.id, leaseToken);
            summary.deferred.push(claimedRow.id);
          } else {
            await db.transaction(['outbox'], 'readwrite', async (tx) => {
              const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
              if (!current || current.leaseOwner !== leaseToken) return;
              await tx.store('outbox').put({
                ...current,
                status: 'failed',
                leaseOwner: undefined,
                leaseExpiresAt: undefined
              } as unknown as Record<string, unknown>);
            });
            summary.failed.push(claimedRow.id);
          }
        } catch {
          await db.transaction(['outbox'], 'readwrite', async (tx) => {
            const current = await tx.store('outbox').get<OutboxStoredRow>(claimedRow.id);
            if (!current || current.leaseOwner !== leaseToken) return;
            await tx.store('outbox').put({
              ...current,
              status: 'failed',
              leaseOwner: undefined,
              leaseExpiresAt: undefined
            } as unknown as Record<string, unknown>);
          });
          summary.failed.push(claimedRow.id);
        }
      }

      if (earliestLeaseExpiry !== undefined) {
        summary.nextLeaseExpiryMs = earliestLeaseExpiry;
      }
      return summary;
    },

    subscribe(listener) {
      const onSync = () => listener();
      let channel: BroadcastChannel | null = null;
      if (typeof BroadcastChannel !== 'undefined') {
        try {
          channel = new BroadcastChannel(OUTBOX_SYNC_CHANNEL);
          channel.addEventListener('message', onSync);
        } catch {
          channel = null;
        }
      }
      if (typeof window !== 'undefined') {
        window.addEventListener(OUTBOX_SYNC_CHANNEL, onSync);
      }
      return () => {
        channel?.removeEventListener('message', onSync);
        channel?.close();
        if (typeof window !== 'undefined') {
          window.removeEventListener(OUTBOX_SYNC_CHANNEL, onSync);
        }
      };
    }
  };
}

/**
 * Migrate any legacy single-entry `dear.pending-sos.v1:${version}:${owner}` entry into IndexedDB `outbox`.
 * Never auto-deletes legacy storage and strictly refuses entries belonging to a different author.
 */
export async function migrateLegacyPendingSos(options: {
  db?: DearLocalDatabase;
  storage?: Storage;
  incidentVersion: string;
  ownerId: string;
}): Promise<number> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  if (!storage || !options.incidentVersion || !options.ownerId) return 0;

  const raw = storage.getItem(storageKeys.pendingSOS(options.incidentVersion, options.ownerId));
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as { session?: unknown; report?: GeometryRecord };
    if (typeof parsed.session !== 'string' || !parsed.session || !parsed.report) return 0;
    const submission = parsed.report.feature?.properties?.dearSubmission as { authorId?: unknown } | undefined;
    if (submission?.authorId !== options.ownerId) return 0;
    if (!isObservationRecord(parsed.report)) return 0;
    const markerId = `legacy-sos:${options.incidentVersion}:${options.ownerId}`;
    const inserted = await db.transaction(['outbox', 'migrationState'], 'readwrite', async (tx) => {
      const marker = await tx.store('migrationState').get<{ id: string; sourceFingerprint?: string }>(markerId);
      if (marker?.sourceFingerprint === raw) return false;
      const existing = await tx.store('outbox').getAll<OutboxStoredRow>();
      const idempotencyKey = `legacy-sos:${parsed.report!.id}`;
      const duplicate = existing.some(
        (row) =>
          row.incidentVersion === options.incidentVersion &&
          row.ownerId === options.ownerId &&
          row.idempotencyKey === idempotencyKey
      );
      const ops: Array<Promise<void>> = [
        tx.store('migrationState').put({
          id: markerId,
          status: 'verified',
          sourceFingerprint: raw,
          updatedAt: new Date().toISOString()
        })
      ];
      if (!duplicate) {
        const row: OutboxStoredRow = {
          id: parsed.report!.id,
          idempotencyKey,
          incidentVersion: options.incidentVersion,
          ownerId: options.ownerId,
          sessionId: parsed.session as string,
          createdAt: parsed.report!.source?.importedAt ?? new Date().toISOString(),
          record: parsed.report!,
          status: 'queued',
          attempts: 0
        };
        ops.push(tx.store('outbox').put(row as unknown as Record<string, unknown>));
      }
      await Promise.all(ops);
      return !duplicate;
    });
    if (inserted) broadcastOutboxSync();
    return inserted ? 1 : 0;
  } catch {
    return 0;
  }
}

/**
 * Simulated idempotent backend submission transport for T09–T12 testing before real platform API (T13).
 * Deduplicates by `(incidentVersion, ownerId, idempotencyKey)` and rejects payload mismatches (`refused`).
 */
export function createSimulatedFieldReportTransport(
  options: {
    beforeSend?: (payload: FieldReportSendPayload) => Promise<void>;
  } = {}
): FieldReportTransport & {
  received: Array<FieldReportSendPayload & { serverId: string }>;
  attachments: Array<{ serverId: string; mediaId: string; idempotencyKey: string }>;
} {
  const received: Array<FieldReportSendPayload & { serverId: string }> = [];
  const attachments: Array<{ serverId: string; mediaId: string; idempotencyKey: string }> = [];
  const byKey = new Map<string, { payloadKey: string; serverId: string }>();
  const attachKeys = new Set<string>();

  return {
    received,
    attachments,
    async send(payload) {
      await options.beforeSend?.(payload);
      const scopeKey = `${payload.incidentVersion}|${payload.ownerId}|${payload.idempotencyKey}`;
      const payloadKey = JSON.stringify({ record: payload.record, mediaIds: payload.mediaIds });
      const prev = byKey.get(scopeKey);
      if (prev) {
        if (prev.payloadKey !== payloadKey) return { status: 'refused' };
        return { status: 'saved', serverId: prev.serverId };
      }
      const serverId = `srv-${received.length + 1}`;
      byKey.set(scopeKey, { payloadKey, serverId });
      received.push({ ...payload, serverId });
      return { status: 'saved', serverId };
    },
    async attachMedia(payload) {
      if (attachKeys.has(payload.idempotencyKey)) return 'saved';
      attachKeys.add(payload.idempotencyKey);
      attachments.push(payload);
      return 'saved';
    }
  };
}
