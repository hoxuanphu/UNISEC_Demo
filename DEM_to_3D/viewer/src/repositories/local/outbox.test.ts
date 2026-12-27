import { describe, expect, it } from 'vitest';
import type { GeometryRecord } from '../../geo/vector/types';
import { createMemoryDearDatabase } from './database';
import { createLocalOutbox, createSimulatedFieldReportTransport, migrateLegacyPendingSos } from './outbox';
import { createDrillClient } from '../drill/drillClient';
import { storageKeys } from '../../shared/storage/storageKeys';

function makeSosRecord(id: string, authorId: string, note = 'Need rescue'): GeometryRecord {
  return {
    id,
    name: `SOS ${id}`,
    role: 'reference',
    visible: true,
    source: { name: 'Resident', format: 'coordinate', importedAt: '2026-10-15T01:00:00Z' },
    feature: {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [104.041, 21.715] },
      properties: {
        dearObservation: {
          schema: 'field-observation/v1',
          kind: 'help',
          note,
          observedAt: '2026-10-15T01:00:00Z',
          observer: authorId,
          accuracyM: 15,
          status: 'unreviewed',
          updatedAt: '2026-10-15T01:00:00Z',
          photos: []
        },
        dearSubmission: {
          schema: 'field-submission/v1',
          authorId,
          authorName: authorId,
          role: 'resident',
          locationSource: 'device',
          submittedAt: '2026-10-15T01:00:00Z',
          review: 'pending'
        }
      }
    }
  };
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    }
  };
}

describe('local multi-report outbox (T09)', () => {
  it('refuses to discard an SOS reconciled by another tab or a changed session', async () => {
    const db = createMemoryDearDatabase();
    const box = createLocalOutbox({ db });
    for (const id of ['reconciled', 'old']) {
      await box.enqueue({
        id,
        incidentVersion: 'v1',
        ownerId: 'user',
        sessionId: 'A',
        idempotencyKey: id,
        createdAt: new Date().toISOString(),
        record: makeSosRecord(id, 'user')
      });
    }
    const [old, reconciled] = await box
      .list('v1', 'user')
      .then((rows) => ['old', 'reconciled'].map((id) => rows.find((r) => r.id === id)!));
    await createLocalOutbox({ db }).reconcileStale('reconciled', 'B');
    expect(await box.discardStale(reconciled, () => 'B')).toBe('refused');
    expect(await box.discardStale(old, () => 'A')).toBe('refused');
    expect(await box.discardStale(old, () => '')).toBe('refused');
    expect(await box.discardStale(old, () => 'B')).toBe('saved');
    expect((await box.list('v1', 'user')).map((r) => r.id)).toEqual(['reconciled']);
  });

  it('queues multiple SOS reports per resident and distinguishes queued from saved', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    const r1 = makeSosRecord('sos-1', 'resident-a', 'First SOS');
    const r2 = makeSosRecord('sos-2', 'resident-a', 'Second SOS');
    const r3 = makeSosRecord('sos-3', 'resident-a', 'Third SOS');

    expect(
      await outbox.enqueue({
        id: 'sos-1',
        idempotencyKey: 'sos:sos-1',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        sessionId: 'sess-1',
        createdAt: '2026-10-15T01:00:00Z',
        record: r1
      })
    ).toBe('queued');
    expect(
      await outbox.enqueue({
        id: 'sos-2',
        idempotencyKey: 'sos:sos-2',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        sessionId: 'sess-1',
        createdAt: '2026-10-15T01:01:00Z',
        record: r2
      })
    ).toBe('queued');
    expect(
      await outbox.enqueue({
        id: 'sos-3',
        idempotencyKey: 'sos:sos-3',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        sessionId: 'sess-1',
        createdAt: '2026-10-15T01:02:00Z',
        record: r3
      })
    ).toBe('queued');

    // Duplicate idempotencyKey does not duplicate row.
    expect(
      await outbox.enqueue({
        id: 'sos-3-dup',
        idempotencyKey: 'sos:sos-3',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        sessionId: 'sess-1',
        createdAt: '2026-10-15T01:02:05Z',
        record: r3
      })
    ).toBe('queued');

    const queued = await outbox.list('che-tao-v0.3', 'resident-a');
    expect(queued.map((item) => item.id)).toEqual(['sos-1', 'sos-2', 'sos-3']);

    const transport = createSimulatedFieldReportTransport();
    const summary = await outbox.flush('che-tao-v0.3', 'resident-a', 'sess-1', transport);
    expect(summary.synced).toEqual(['sos-1', 'sos-2', 'sos-3']);
    expect(await outbox.list('che-tao-v0.3', 'resident-a')).toEqual([]);
    expect(transport.received.map((entry) => entry.record.id)).toEqual(['sos-1', 'sos-2', 'sos-3']);
  });

  it('isolates outbox strictly when switching accounts', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    await outbox.enqueue({
      id: 'sos-a',
      idempotencyKey: 'sos:sos-a',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:00:00Z',
      record: makeSosRecord('sos-a', 'resident-a')
    });

    // Account B sees no items and flushing Account B must not touch Account A's SOS.
    expect(await outbox.list('che-tao-v0.3', 'resident-b')).toEqual([]);
    const transport = createSimulatedFieldReportTransport();
    const summaryB = await outbox.flush('che-tao-v0.3', 'resident-b', 'sess-1', transport);
    expect(summaryB).toEqual({ synced: [], deferred: [], failed: [] });
    expect(transport.received).toEqual([]);
    expect((await outbox.list('che-tao-v0.3', 'resident-a')).map((i) => i.id)).toEqual(['sos-a']);
  });

  it('defers stale-session SOS for explicit reconciliation instead of auto-sending', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    await outbox.enqueue({
      id: 'sos-old',
      idempotencyKey: 'sos:sos-old',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-old',
      createdAt: '2026-10-15T01:00:00Z',
      record: makeSosRecord('sos-old', 'resident-a')
    });

    const transport = createSimulatedFieldReportTransport();
    const deferredFlush = await outbox.flush('che-tao-v0.3', 'resident-a', 'sess-new', transport);
    expect(deferredFlush.synced).toEqual([]);
    expect(deferredFlush.deferred).toEqual(['sos-old']);
    expect(transport.received).toEqual([]);

    const items = await outbox.list('che-tao-v0.3', 'resident-a');
    expect(items[0].status).toBe('stale-session');

    // Explicit user reconciliation binds the confirmed report to the new session and sends with same idempotencyKey.
    expect(await outbox.reconcileStale('sos-old', 'sess-new')).toBe('saved');
    const afterReconcile = await outbox.flush('che-tao-v0.3', 'resident-a', 'sess-new', transport);
    expect(afterReconcile.synced).toEqual(['sos-old']);
    expect(transport.received[0].idempotencyKey).toBe('sos:sos-old');
  });

  it('prevents duplicate two-tab sends via finite lease and preserves idempotencyKey after lease expiry', async () => {
    let now = 1_000_000;
    const db = createMemoryDearDatabase();
    const tab1 = createLocalOutbox({ db, tabId: 'tab-1', leaseMs: 10_000, now: () => now });
    const tab2 = createLocalOutbox({ db, tabId: 'tab-2', leaseMs: 10_000, now: () => now });

    await tab1.enqueue({
      id: 'sos-race',
      idempotencyKey: 'sos:race-key',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:00:00Z',
      record: makeSosRecord('sos-race', 'resident-a')
    });

    let releaseSend!: () => void;
    let sendCalls = 0;
    const slowTransport = createSimulatedFieldReportTransport({
      beforeSend: async () => {
        sendCalls += 1;
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
      }
    });

    const p1 = tab1.flush('che-tao-v0.3', 'resident-a', 'sess-1', slowTransport);
    // Allow tab 1 to acquire lease and enter send.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const res2 = await tab2.flush('che-tao-v0.3', 'resident-a', 'sess-1', slowTransport);
    expect(res2.synced).toEqual([]);
    expect(sendCalls).toBe(1);

    releaseSend();
    const res1 = await p1;
    expect(res1.synced).toEqual(['sos-race']);
    expect(sendCalls).toBe(1);

    // Lost acknowledgement / crash recovery after lease expiry resends with identical idempotencyKey.
    await tab1.enqueue({
      id: 'sos-timeout',
      idempotencyKey: 'sos:timeout-key',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:05:00Z',
      record: makeSosRecord('sos-timeout', 'resident-a')
    });
    const retryTransport = createSimulatedFieldReportTransport();
    let failFirstAck = true;
    const flakyTransport: typeof retryTransport = {
      ...retryTransport,
      async send(item) {
        const res = await retryTransport.send(item);
        if (failFirstAck) {
          failFirstAck = false;
          throw new Error('Network timeout after server commit');
        }
        return res;
      }
    };
    const failedAttempt = await tab1.flush('che-tao-v0.3', 'resident-a', 'sess-1', flakyTransport);
    expect(failedAttempt.failed).toEqual(['sos-timeout']);
    now += 15_000;
    const retryAttempt = await tab2.flush('che-tao-v0.3', 'resident-a', 'sess-1', flakyTransport);
    expect(retryAttempt.synced).toEqual(['sos-timeout']);
    // Server deduplicated on idempotencyKey: only 1 logical submission exists!
    expect(retryTransport.received.length).toBe(1);
    expect(retryTransport.received[0].idempotencyKey).toBe('sos:timeout-key');
  });

  it('sends minimal SOS without blocking on unverified media and rejects non-observation records', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    const sos = makeSosRecord('sos-media', 'resident-a');

    await outbox.enqueue({
      id: 'sos-media',
      idempotencyKey: 'sos:media-1',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:00:00Z',
      record: sos,
      mediaIds: ['photo-pending-1']
    });

    const transport = createSimulatedFieldReportTransport();
    // photo-pending-1 is not verified yet: minimal SOS sends immediately, retains row in media-pending for delayed attachment.
    const result = await outbox.flush('che-tao-v0.3', 'resident-a', 'sess-1', transport, {
      verifiedMediaIds: new Set<string>(),
      allowMinimalSos: true
    });
    expect(result.synced).toEqual(['sos-media']);
    expect(transport.received).toHaveLength(1);
    expect(transport.received[0].mediaIds).toEqual([]);
    const pendingAfterMinimal = await outbox.list('che-tao-v0.3', 'resident-a');
    expect(pendingAfterMinimal).toHaveLength(1);
    expect(pendingAfterMinimal[0].status).toBe('media-pending');

    // Once photo-pending-1 finishes upload/verification, a subsequent flush attaches it idempotently and removes the row.
    const attachResult = await outbox.flush('che-tao-v0.3', 'resident-a', 'sess-1', transport, {
      verifiedMediaIds: new Set<string>(['photo-pending-1']),
      allowMinimalSos: true
    });
    expect(attachResult.synced).toEqual(['sos-media']);
    expect(transport.received).toHaveLength(1);
    expect(transport.attachments).toHaveLength(1);
    expect(transport.attachments[0]).toEqual({
      serverId: transport.received[0].serverId,
      mediaId: 'photo-pending-1',
      idempotencyKey: 'sos:media-1:media:photo-pending-1'
    });
    expect(await outbox.list('che-tao-v0.3', 'resident-a')).toEqual([]);

    // Non-observation records (e.g. GIS polygon or operational mutations) are refused from outbox.
    const nonObs: GeometryRecord = {
      id: 'poly-1',
      name: 'AOI',
      role: 'aoi',
      visible: true,
      source: { name: 'GIS', format: 'drawing', importedAt: '2026-10-15T01:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [104, 21],
              [104.01, 21],
              [104.01, 21.01],
              [104, 21]
            ]
          ]
        },
        properties: {}
      }
    };
    expect(
      await outbox.enqueue({
        id: 'poly-1',
        idempotencyKey: 'poly:1',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        sessionId: 'sess-1',
        createdAt: '2026-10-15T01:00:00Z',
        record: nonObs
      })
    ).toBe('refused');
  });

  it('prevents same-tab concurrent flush double-sends and protects renewed leases from stale failures', async () => {
    let nowMs = 1_000;
    const db = createMemoryDearDatabase();
    const sameTab = createLocalOutbox({ db, tabId: 'tab-same', leaseMs: 10_000, now: () => nowMs });
    const otherTab = createLocalOutbox({ db, tabId: 'tab-other', leaseMs: 10_000, now: () => nowMs });

    await sameTab.enqueue({
      id: 'sos-same',
      idempotencyKey: 'sos:same',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:00:00Z',
      record: makeSosRecord('sos-same', 'resident-a')
    });

    let releaseFirst!: () => void;
    let sendCalls = 0;
    const slowTransport = createSimulatedFieldReportTransport({
      beforeSend: async () => {
        sendCalls += 1;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const flush1 = sameTab.flush('che-tao-v0.3', 'resident-a', 'sess-1', slowTransport);
    await new Promise((r) => setTimeout(r, 10));
    // Second concurrent flush in the SAME tab must NOT steal the active lease or double-send.
    const flush2 = await sameTab.flush('che-tao-v0.3', 'resident-a', 'sess-1', slowTransport);
    expect(flush2.synced).toEqual([]);
    expect(sendCalls).toBe(1);
    releaseFirst();
    expect((await flush1).synced).toEqual(['sos-same']);

    // Stale expired-lease failure must NOT clobber a newer tab's active lease.
    await sameTab.enqueue({
      id: 'sos-expire',
      idempotencyKey: 'sos:expire',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:01:00Z',
      record: makeSosRecord('sos-expire', 'resident-a')
    });
    let rejectStale!: (err: Error) => void;
    const staleAttempt = sameTab.flush('che-tao-v0.3', 'resident-a', 'sess-1', {
      send: () =>
        new Promise((_, reject) => {
          rejectStale = reject;
        })
    });
    await new Promise((r) => setTimeout(r, 10));
    // Lease expires and otherTab acquires it and is in flight.
    nowMs += 20_000;
    let resolveOther!: () => void;
    const otherAttempt = otherTab.flush('che-tao-v0.3', 'resident-a', 'sess-1', {
      send: async () => {
        await new Promise<void>((resolve) => {
          resolveOther = resolve;
        });
        return { status: 'saved', serverId: 'srv-ok' };
      }
    });
    await new Promise((r) => setTimeout(r, 10));
    // Stale tab now rejects — must NOT overwrite otherTab's syncing status or delete/corrupt it.
    rejectStale(new Error('timeout'));
    await staleAttempt;
    const mid = await otherTab.list('che-tao-v0.3', 'resident-a');
    expect(mid[0]?.status).toBe('syncing');
    resolveOther();
    expect((await otherAttempt).synced).toEqual(['sos-expire']);
  });

  it('migrates legacy dear.pending-sos.v1 once without resurrecting after sync or discard', async () => {
    const db = createMemoryDearDatabase();
    const storage = makeMemoryStorage();
    const record = makeSosRecord('legacy-sos-1', 'resident-a');
    storage.setItem(
      storageKeys.pendingSOS('che-tao-v0.3', 'resident-a'),
      JSON.stringify({ session: 'sess-legacy', report: record })
    );

    const migrated = await migrateLegacyPendingSos({
      db,
      storage,
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a'
    });
    expect(migrated).toBe(1);
    const outbox = createLocalOutbox({ db });
    const itemsA = await outbox.list('che-tao-v0.3', 'resident-a');
    expect(itemsA).toHaveLength(1);
    expect(itemsA[0].id).toBe('legacy-sos-1');
    expect(itemsA[0].sessionId).toBe('sess-legacy');
    expect(await outbox.list('che-tao-v0.3', 'resident-b')).toEqual([]);

    // After discarding or syncing, legacy storage remains untouched (no auto-delete),
    // and re-running migration on reload must NOT re-enqueue the same legacy SOS.
    await outbox.discard('legacy-sos-1');
    expect(storage.getItem(storageKeys.pendingSOS('che-tao-v0.3', 'resident-a'))).not.toBeNull();
    const migratedAgain = await migrateLegacyPendingSos({
      db,
      storage,
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a'
    });
    expect(migratedAgain).toBe(0);
    expect(await outbox.list('che-tao-v0.3', 'resident-a')).toEqual([]);
  });

  it('FE-F02: refuses to send SOS2 into Session B when Drill session switches between SOS1 and SOS2', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    const sos1 = makeSosRecord('sos-1', 'resident-a', 'SOS 1 in Session A');
    const sos2 = makeSosRecord('sos-2', 'resident-a', 'SOS 2 in Session A');

    await outbox.enqueue({
      id: 'sos-1',
      idempotencyKey: 'report:sos-1',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'session-A',
      createdAt: '2026-10-15T01:00:00Z',
      record: sos1
    });
    await outbox.enqueue({
      id: 'sos-2',
      idempotencyKey: 'report:sos-2',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'session-A',
      createdAt: '2026-10-15T01:00:01Z',
      record: sos2
    });

    // Mock Drill server that starts in session-A, accepts SOS1, then switches to session-B.
    let serverSession = 'session-A';
    let serverRevision = 1;
    const recordsBySession: Record<string, string[]> = { 'session-A': [], 'session-B': [] };
    const postedSessions: Array<{ session: string; ids: string[] }> = [];

    const fetchImpl: typeof fetch = (async (_input, init) => {
      if (!init || init.method !== 'POST') {
        return new Response(
          JSON.stringify({
            session: serverSession,
            revision: serverRevision,
            records: {
              'dear.signals.v1:che-tao-v0.3': {
                version: serverRevision,
                value: JSON.stringify(recordsBySession[serverSession].map((id) => makeSosRecord(id, 'resident-a')))
              }
            }
          }),
          { status: 200 }
        );
      }
      const body = JSON.parse(String(init.body)) as { session: string; value: string };
      const parsed = JSON.parse(body.value) as GeometryRecord[];
      postedSessions.push({ session: body.session, ids: parsed.map((r) => r.id) });
      if (body.session !== serverSession) {
        return new Response(
          JSON.stringify({
            session: serverSession,
            revision: serverRevision,
            records: {}
          }),
          { status: 409 }
        );
      }
      recordsBySession[serverSession] = parsed.map((r) => r.id);
      serverRevision += 1;
      const acceptedResponse = new Response(
        JSON.stringify({
          session: serverSession,
          revision: serverRevision,
          records: {
            'dear.signals.v1:che-tao-v0.3': {
              version: serverRevision,
              value: body.value
            }
          }
        }),
        { status: 200 }
      );
      // Immediately switch server to session-B right after SOS1 is committed.
      if (recordsBySession['session-A'].includes('sos-1')) {
        serverSession = 'session-B';
        serverRevision = 1;
      }
      return acceptedResponse;
    }) as typeof fetch;

    const drill = createDrillClient({ fetchImpl, pollIntervalMs: 5 });
    const stop = drill.connection.subscribe(() => undefined);
    // Wait for initial poll to reach session-A.
    await new Promise((r) => setTimeout(r, 20));
    expect(drill.connection.sessionId()).toBe('session-A');

    const signalsStore = drill.recordStore<GeometryRecord[]>('dear.signals.v1:che-tao-v0.3', [], (t) => JSON.parse(t));
    const flushSession = drill.connection.sessionId();
    const summary = await outbox.flush('che-tao-v0.3', 'resident-a', () => drill.connection.sessionId(), {
      async send(payload) {
        // Allow background poll to observe session-B before sending SOS2 (simulating real Chrome timing).
        if (payload.record.id === 'sos-2') await new Promise((r) => setTimeout(r, 25));
        const status = await signalsStore.update(
          (current) => (current.some((r) => r.id === payload.record.id) ? current : [...current, payload.record]),
          { expectedSessionId: payload.sessionId }
        );
        return { status };
      }
    });
    stop();

    expect(flushSession).toBe('session-A');
    expect(summary.synced).toEqual(['sos-1']);
    expect(summary.deferred).toEqual(['sos-2']);
    expect(summary.failed).toEqual([]);
    expect(recordsBySession['session-B']).toEqual([]);
    expect(postedSessions.some((p) => p.session === 'session-B')).toBe(false);

    const remaining = await outbox.list('che-tao-v0.3', 'resident-a');
    expect(remaining.map((r) => r.id)).toEqual(['sos-2']);
    expect(remaining[0].status).toBe('stale-session');
  });

  it('FE-F04: reports nextLeaseExpiryMs when an active lease from a closed tab blocks flushing so retry can auto-schedule', async () => {
    let now = 500_000;
    const db = createMemoryDearDatabase();
    const tab1 = createLocalOutbox({ db, tabId: 'tab-closed', leaseMs: 15_000, now: () => now });
    const tab2 = createLocalOutbox({ db, tabId: 'tab-alive', leaseMs: 15_000, now: () => now });

    await tab1.enqueue({
      id: 'sos-stuck',
      idempotencyKey: 'report:sos-stuck',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      sessionId: 'sess-1',
      createdAt: '2026-10-15T01:00:00Z',
      record: makeSosRecord('sos-stuck', 'resident-a')
    });

    // Tab 1 acquires lease and never finishes (simulates tab closing mid-flight).
    void tab1.flush('che-tao-v0.3', 'resident-a', 'sess-1', {
      send: () => new Promise(() => undefined)
    });
    await new Promise((r) => setTimeout(r, 10));

    // Tab 2 flushes 2 seconds later while lease is still active.
    now += 2_000;
    const transport = createSimulatedFieldReportTransport();
    const blocked = await tab2.flush('che-tao-v0.3', 'resident-a', 'sess-1', transport);
    expect(blocked.synced).toEqual([]);
    expect(blocked.failed).toEqual([]);
    expect(blocked.nextLeaseExpiryMs).toBe(515_000);

    // After lease expires, Tab 2 retries and delivers the SOS cleanly.
    now = 515_200;
    const recovered = await tab2.flush('che-tao-v0.3', 'resident-a', 'sess-1', transport);
    expect(recovered.synced).toEqual(['sos-stuck']);
    expect(recovered.nextLeaseExpiryMs).toBeUndefined();
  });
});
