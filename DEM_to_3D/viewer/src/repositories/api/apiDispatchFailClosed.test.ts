import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../map-engine/leaflet', () => ({
  mountMissionMap: () => ({ dispose: () => {} })
}));

import { ApiAuthGate, resolveBootFallback } from '../../app/ApiAuthGate';
import { RepositoryProvider, resolveRepositoryMode } from '../../app/RepositoryProvider';
import { resolveWorkspaceSurface } from '../../app/shells/resolveWorkspaceSurface';
import type { DispatchOrder, DispatchOrderV2 } from '../../contracts/dispatch';
import { ApiSignIn } from '../../features/access/ApiSignIn';
import { useScenarioEdits } from '../../features/access/useScenarioEdits';
import {
  apiSubmitStatusMessage,
  computeOutboxRetryDelayMs,
  drillSubmitStatusMessage,
  useDrillSignals
} from '../../features/field-reports/useDrillSignals';
import { restoreWork, workState, type ResponseWork, type WorkEntry } from '../../domain/response/responseWork';
import { useResponseWork } from '../../features/incident/useResponseWork';
import { createApiGisRepo } from './gisRepo';
import { createApiMediaRepo } from './mediaRepo';
import { createMemoryDearDatabase } from '../local/database';
import { createLocalOutbox } from '../local/outbox';
import { DrillMission, isOrderActionable, resolveChoiceOptionId } from '../../features/tracking/DrillMission';
import { validGuidance } from '../../features/tracking/residentGuidance';
import { orderToOptionInput, useRescueDispatch } from '../../features/tracking/useRescueDispatch';
import { createProjector } from '../../geo/projection';
import type { IncidentPacket } from '../../data/incidentPacket';
import type { GeometryRecord } from '../../geo/vector/types';
import type { RoadSegment } from '../../types/dear';
import type {
  AuthRepo,
  AuthSnapshot,
  FieldReportRepo,
  GisLayerRepo,
  OutboxFlushSummary,
  ReportOutboxItem,
  WorkspaceRepositories
} from '../contracts';
import type { IssueDispatchV2Input } from '../contracts/ops';
import { createApiClient } from './apiClient';
import { createApiEventStream, type ApiEventStream, type RealtimeEvent } from './eventStream';
import { createApiFieldReportRepo } from './fieldReportRepo';
import { createApiRepositories } from './index';
import { createApiOpsRepo, mapGuidanceRow, mapOrderV2ToCompat, mergeLatestIntoWindow } from './opsRepo';
import { apiAssetHeaders } from '../RepositoryContext';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubLocalStorage() {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
    setItem,
    removeItem: vi.fn(),
    clear: vi.fn(),
    key: vi.fn(() => null),
    length: 0
  });
  return setItem;
}

const issueInputFixture: IssueDispatchV2Input = {
  idempotencyKey: 'idem-order-1',
  expectedHazardRevision: 2,
  teamId: 'CH-05',
  baseId: 'base-1',
  targetRef: 'GPS-AP01',
  revisionId: 'rev-1',
  networkVersion: 'net-1',
  mode: 'foot',
  routeLabel: ['Đường chính', 'Main road'],
  gapM: 0,
  options: [
    {
      baseId: 'base-1',
      mode: 'foot',
      isPrimary: true,
      direction: 'outbound',
      routeGeom: {
        type: 'LineString',
        coordinates: [
          [104.04, 21.71],
          [104.045, 21.715]
        ]
      },
      legs: [{ sequenceNo: 1, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 }]
    }
  ]
};

function makeAuthStub(snapshot: AuthSnapshot): AuthRepo {
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    login: vi.fn(),
    register: vi.fn(),
    joinInvite: vi.fn(),
    listIncidents: vi.fn(async () => []),
    selectIncident: vi.fn(),
    refresh: vi.fn(async () => snapshot.session),
    logout: vi.fn(async () => {})
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

describe('FE-T14 API dispatch fail-closed & mode selection', () => {
  it('selects api mode only when configured and never when offline is true', () => {
    expect(resolveRepositoryMode('', { dataSource: 'api' })).toBe('api');
    expect(resolveRepositoryMode('', { apiBaseUrl: 'https://api.example.test' })).toBe('api');
    expect(resolveRepositoryMode('', { dataSource: 'api', offlineConfig: true })).toBe('local');
    expect(resolveRepositoryMode('?offline=1', { dataSource: 'api' })).toBe('local');
    expect(resolveRepositoryMode('?offline=1', { apiBaseUrl: 'https://api.example.test' })).toBe('local');
    expect(resolveRepositoryMode('', { dataSource: 'prepared' })).toBe('local');
    expect(resolveRepositoryMode('?drill=1', { dataSource: 'prepared' })).toBe('drill');
    // serve_workspace.py --drill uses a prepared /scenarios/ manifest with dataSource: 'api' and no apiBaseUrl.
    expect(
      resolveRepositoryMode('?drill=1', {
        dataSource: 'api',
        manifestUrl: '/scenarios/che-tao/v0.3/manifest.json'
      })
    ).toBe('drill');
    // Real API deployments must never allow ?drill=1 to bypass ApiSignIn.
    expect(
      resolveRepositoryMode('?drill=1', {
        dataSource: 'api',
        manifestUrl: '/api/v1/incidents/inc-che-tao/manifest'
      })
    ).toBe('api');
    expect(
      resolveRepositoryMode('?drill=1', {
        dataSource: 'api',
        apiBaseUrl: 'https://api.example.test',
        manifestUrl: '/scenarios/che-tao/v0.3/manifest.json'
      })
    ).toBe('api');
    expect(resolveRepositoryMode('?drill=1', { dataSource: 'api' })).toBe('api');
  });

  it('routes all 5 API roles to the right shell without affecting local/drill', () => {
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'resident' })).toBe('citizen');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'rescue_team' })).toBe('team');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'coordinator' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'rs_reviewer' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: 'admin' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '?workspace=public', role: null })).toBe('public');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '?workspace=geodata', role: null })).toBe('gis');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '', role: null })).toBe('signin');
    // Local & drill routing stay unchanged.
    expect(resolveWorkspaceSurface({ mode: 'local', search: '?workspace=public', role: null })).toBe('signin');
    expect(resolveWorkspaceSurface({ mode: 'drill', search: '?drill=1&workspace=team', role: 'manager' })).toBe('team');
  });

  it('reloads fresh dispatch state on 409 conflict and never writes to localStorage on disconnect', async () => {
    const setItemSpy = stubLocalStorage();
    let reloadCount = 0;
    let offline = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline) throw new TypeError('Network offline');
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/dispatch-orders')) {
        return new Response(JSON.stringify({ code: 'stale_hazard_revision', currentHazardRevision: 3 }), {
          status: 409
        });
      }
      reloadCount += 1;
      return new Response(JSON.stringify({ items: [], hazardRevision: 3 }), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');

    const result = await ops.dispatch.issueV2!(issueInputFixture);
    expect(result).toBe('conflict');
    expect(reloadCount).toBeGreaterThanOrEqual(1);
    expect(ops.dispatch.lastConflict?.()?.code).toBe('stale_hazard_revision');
    expect(setItemSpy).not.toHaveBeenCalled();

    offline = true;
    const offlineResult = await ops.dispatch.issueV2!(issueInputFixture);
    expect(offlineResult).toBe('failed');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('parses SSE frames, updates cursor and lastSyncedAt, keeps JWT out of URL, and reconnects with Last-Event-ID', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const events: RealtimeEvent[] = [];
    const statuses: string[] = [];
    let attempt = 0;
    let resolveSecond!: () => void;
    const secondDone = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      if (attempt === 1) {
        return makeSseResponse([
          ': keep-alive\n\n',
          'id: 7\nevent: dispatch.issued\ndata: {"orderId":"ord-1","phase":"pending"}\n\n'
        ]);
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('id: 8\nevent: hazard.updated\ndata: {"hazardRevision":4}\n\n'));
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              /* Already closed. */
            }
          });
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    });

    let clock = 1_700_000_000_000;
    const stream = createApiEventStream({
      baseUrl: 'https://api.example.test',
      getToken: () => 'secret-jwt-token',
      getIncidentId: () => 'inc-1',
      fetchImpl: fetchMock as typeof fetch,
      initialBackoffMs: 10,
      maxBackoffMs: 25,
      now: () => (clock += 500)
    });

    const stopEvents = stream.subscribeEvents((event) => {
      events.push(event);
      if (event.cursor === 8) resolveSecond();
    });
    const stopStatus = stream.subscribeStatus(() => statuses.push(stream.status()));
    stream.start();

    await secondDone;
    stream.stop();
    stopEvents();
    stopStatus();

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0].url).toBe('https://api.example.test/api/v1/incidents/inc-1/events?afterCursor=0');
    expect(calls[0].url).not.toContain('secret-jwt-token');
    expect(calls[0].headers.get('Authorization')).toBe('Bearer secret-jwt-token');

    expect(calls[1].url).toBe('https://api.example.test/api/v1/incidents/inc-1/events?afterCursor=7');
    expect(calls[1].url).not.toContain('secret-jwt-token');
    expect(calls[1].headers.get('Authorization')).toBe('Bearer secret-jwt-token');
    expect(calls[1].headers.get('Last-Event-ID')).toBe('7');

    expect(events.map((e) => [e.cursor, e.type])).toEqual([
      [7, 'dispatch.issued'],
      [8, 'hazard.updated']
    ]);
    expect(stream.cursor()).toBe(8);
    expect(stream.lastSyncedAt()).toBeGreaterThan(1_700_000_000_000);
    expect(statuses).toContain('online');
    expect(statuses).toContain('offline');
  });

  it('renders ApiSignIn with real auth controls, register tab, invite form, and no demo role buttons', () => {
    const anonHtml = renderToStaticMarkup(
      createElement(ApiSignIn, {
        locale: 'en',
        onChangeLocale: () => {},
        auth: makeAuthStub({ status: 'anonymous', session: null })
      })
    );
    expect(anonHtml).toContain('type="email"');
    expect(anonHtml).toContain('type="password"');
    expect(anonHtml).toContain('Register');
    expect(anonHtml).not.toContain('demo-role-options');
    expect(anonHtml).not.toContain('name="role"');
    expect(anonHtml).not.toContain('workspace=team');

    const pickIncidentHtml = renderToStaticMarkup(
      createElement(ApiSignIn, {
        locale: 'en',
        onChangeLocale: () => {},
        auth: makeAuthStub({
          status: 'authenticated',
          session: {
            accessToken: 'tok',
            expiresAt: '2026-12-29T00:00:00Z',
            activeIncidentId: null,
            user: {
              id: 'u-1',
              email: 'coord@example.test',
              fullName: 'Coordinator A',
              isAdmin: false,
              memberships: [{ incidentId: 'inc-1', incidentCode: 'CT-01', role: 'coordinator' }],
              teamIds: []
            },
            incidents: [
              {
                id: 'inc-1',
                code: 'CT-01',
                title: ['Chế Tạo', 'Che Tao'],
                defaultCrs: 'EPSG:32648',
                hazardRevision: 2,
                roles: ['coordinator'],
                latestDatasetVersion: 'v1'
              }
            ]
          }
        })
      })
    );
    expect(pickIncidentHtml).toContain('CT-01');
    expect(pickIncidentHtml).toContain('Invite code');
    expect(pickIncidentHtml).not.toContain('demo-role-options');
  });

  it('keeps dispatch.store().snapshot() referentially stable across repeated reads while loading, errored, and loaded', async () => {
    let fail = false;
    let items: DispatchOrderV2[] = [];
    const fetchMock = vi.fn(async () => {
      if (fail) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ items }), { status: 200 });
    });
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const store = ops.dispatch.store('scope-1', (text) => JSON.parse(text) as DispatchOrder);

    const load1 = store.snapshot();
    const load2 = store.snapshot();
    expect(Object.is(load1, load2)).toBe(true);
    expect(load1.loading).toBe(true);

    fail = true;
    await ops.dispatch.refresh!();
    const err1 = store.snapshot();
    const err2 = store.snapshot();
    expect(Object.is(err1, err2)).toBe(true);
    expect(err1.error).toBe(true);

    fail = false;
    items = [
      {
        id: 'ord-1',
        incidentId: 'inc-1',
        teamId: 'CH-05',
        revisionId: 'rev-1',
        networkVersion: 'net-1',
        version: 2,
        baseId: 'base-1',
        targetRef: 'GPS-AP01',
        mode: 'foot',
        phase: 'pending',
        phaseAt: '2026-12-28T00:00:00Z',
        status: 'active',
        hazardRevision: 3,
        routeLabel: ['Tuyến A', 'Route A'],
        chosenOptionId: 'opt-1',
        gapM: 0,
        dispatchedAt: '2026-12-28T00:00:00Z',
        recalledAt: null,
        options: [
          {
            id: 'opt-1',
            baseId: 'base-1',
            mode: 'foot',
            isPrimary: true,
            direction: 'outbound',
            routeGeom: {
              type: 'LineString',
              coordinates: [
                [104.04, 21.71],
                [104.042, 21.712]
              ]
            },
            checkedHazardRevision: 3,
            legs: [{ sequenceNo: 1, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 }]
          }
        ]
      }
    ];
    await ops.dispatch.refresh!();
    const loaded1 = store.snapshot();
    const loaded2 = store.snapshot();
    expect(Object.is(loaded1, loaded2)).toBe(true);
    expect(loaded1.value?.id).toBe('ord-1');
    expect(loaded1.value?.version).toBe(2);
  });

  it('projects WGS84 API orders and guidance rows into EPSG:32648 metres with terrainLegs and alternatives', () => {
    const projector = createProjector('EPSG:32648');
    const apiOrder: DispatchOrderV2 = {
      id: 'ord-42',
      incidentId: 'inc-1',
      teamId: 'CH-05',
      revisionId: 'rev-1',
      networkVersion: 'net-1',
      version: 4,
      baseId: 'base-1',
      targetRef: 'HH-01',
      mode: 'foot',
      phase: 'pending',
      phaseAt: '2026-12-28T01:00:00Z',
      status: 'active',
      hazardRevision: 5,
      routeLabel: ['Tuyến chính', 'Primary route'],
      chosenOptionId: 'opt-primary',
      gapM: 0,
      dispatchedAt: '2026-12-28T01:00:00Z',
      recalledAt: null,
      options: [
        {
          id: 'opt-primary',
          baseId: 'base-1',
          mode: 'foot',
          isPrimary: true,
          direction: 'outbound',
          routeGeom: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.71],
              [104.041, 21.711],
              [104.042, 21.712]
            ]
          },
          checkedHazardRevision: 5,
          legs: [
            { sequenceNo: 1, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 },
            {
              sequenceNo: 2,
              kind: 'terrain',
              roadId: null,
              fromIndex: 1,
              toIndex: 2,
              terrainMetrics: {
                lengthM: 120,
                maxGrade: 0.12,
                ascentM: 10,
                descentM: 2,
                hazardLengthM: 0,
                maxSlopeDeg: 18
              }
            }
          ]
        },
        {
          id: 'opt-alt',
          baseId: 'base-1',
          mode: 'foot',
          isPrimary: false,
          direction: 'outbound',
          routeGeom: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.71],
              [104.042, 21.712]
            ]
          },
          checkedHazardRevision: 5,
          legs: [
            {
              sequenceNo: 1,
              kind: 'terrain',
              roadId: null,
              fromIndex: 0,
              toIndex: 1,
              terrainMetrics: {
                lengthM: 240,
                maxGrade: 0.1,
                ascentM: 8,
                descentM: 4,
                hazardLengthM: 0,
                maxSlopeDeg: 15
              }
            }
          ]
        }
      ]
    };

    const compat = mapOrderV2ToCompat(apiOrder, 'EPSG:32648');
    expect(compat.serverId).toBe('ord-42');
    expect(compat.version).toBe(4);
    expect(compat.hazardRevision).toBe(5);
    expect(compat.status).toBe('active');
    expect(compat.choiceId).toBe('opt-primary');
    expect(compat.points[0].x).toBeGreaterThan(100_000);
    const roundTrip = projector.toGeographic(compat.points[0]);
    expect(roundTrip.longitude).toBeCloseTo(104.04, 5);
    expect(roundTrip.latitude).toBeCloseTo(21.71, 5);
    expect(compat.terrainLegs).toHaveLength(1);
    expect(compat.terrainLegs![0]).toMatchObject({ from: 1, to: 2, lengthM: 120, maxSlopeDeg: 18 });
    expect(compat.alternatives).toHaveLength(1);
    expect(compat.alternatives![0].id).toBe('opt-alt');
    expect(compat.alternatives![0].terrainOnly).toBe(true);

    const mappedGuidance = mapGuidanceRow(
      {
        id: 'gd-1',
        deviceId: 'GPS-AP01',
        routeGeom: {
          type: 'LineString',
          coordinates: [
            [104.04, 21.71],
            [104.045, 21.715]
          ]
        },
        startedAt: '2026-12-28T01:05:00Z',
        pausedAt: '2026-12-28T01:10:00Z',
        createdAt: '2026-12-28T01:00:00Z'
      },
      'EPSG:32648'
    );
    expect(validGuidance(mappedGuidance)).toBe(true);
    expect(mappedGuidance.recipientId).toBe('GPS-AP01');
    expect(mappedGuidance.mode).toBe('route');
    expect(mappedGuidance.origin.x).toBeGreaterThan(100_000);
  });

  it('resets SSE cursor and cached ops state when switching users on the same incidentId', async () => {
    const sseUrls: string[] = [];
    let currentUser = 'user-a';
    let dispatchOrdersForUser: DispatchOrderV2[] = [
      {
        id: 'ord-user-a',
        incidentId: 'inc-shared',
        teamId: 'CH-05',
        revisionId: 'rev-1',
        networkVersion: 'net-1',
        version: 1,
        baseId: 'base-1',
        targetRef: 'HH-01',
        mode: 'foot',
        phase: 'pending',
        phaseAt: '2026-12-28T00:00:00Z',
        status: 'active',
        hazardRevision: 1,
        routeLabel: ['A', 'A'],
        chosenOptionId: null,
        gapM: 0,
        dispatchedAt: '2026-12-28T00:00:00Z',
        recalledAt: null,
        options: []
      }
    ];
    let resolveUserBSse!: () => void;
    const userBSseStarted = new Promise<void>((resolve) => {
      resolveUserBSse = resolve;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { email: string };
        currentUser = body.email.startsWith('b@') ? 'user-b' : 'user-a';
        return new Response(
          JSON.stringify({
            accessToken: `tok-${currentUser}`,
            expiresAt: '2026-12-29T00:00:00Z',
            user: {
              id: currentUser,
              email: body.email,
              fullName: currentUser,
              isAdmin: false,
              memberships: [{ incidentId: 'inc-shared', incidentCode: 'SH-01', role: 'coordinator' }],
              teamIds: []
            }
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents') {
        return new Response(
          JSON.stringify([
            {
              id: 'inc-shared',
              code: 'SH-01',
              title: 'Shared',
              defaultCrs: 'EPSG:32648',
              hazardRevision: 1,
              roles: ['coordinator'],
              latestDatasetVersion: 'v1'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/events?')) {
        sseUrls.push(`${currentUser}:${url}`);
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (currentUser === 'user-a') {
              controller.enqueue(encoder.encode('id: 42\nevent: dispatch.issued\ndata: {"orderId":"ord-user-a"}\n\n'));
            } else {
              resolveUserBSse();
            }
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                /* Already closed. */
              }
            });
          }
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.includes('/dispatch-orders')) {
        return new Response(JSON.stringify({ items: dispatchOrdersForUser }), { status: 200 });
      }
      if (url.includes('/auth/logout')) {
        return new Response(JSON.stringify({ revoked: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const repos = createApiRepositories({
      baseUrl: '',
      authStorage: null,
      fetchImpl: fetchMock as typeof fetch
    });

    await repos.auth.login('a@example.test', 'pw123456');
    await repos.ops.dispatch.refresh!();
    const store = repos.ops.dispatch.store('scope', (text) => JSON.parse(text) as DispatchOrder);
    expect(store.snapshot().value?.id).toBe('ord-user-a');
    await new Promise((r) => setTimeout(r, 15));
    expect(repos.eventStream.cursor()).toBe(42);

    dispatchOrdersForUser = [];
    await repos.auth.login('b@example.test', 'pw123456');
    await userBSseStarted;
    expect(store.snapshot().value).toBeNull();
    expect(repos.eventStream.cursor()).toBe(0);
    expect(sseUrls.some((entry) => entry.startsWith('user-b:') && entry.includes('afterCursor=0'))).toBe(true);
    repos.eventStream.stop();
  });

  it('wires useRescueDispatch to issueV2/updatePhaseV2/recallV2 online and fails closed offline in api mode', async () => {
    const projector = createProjector('EPSG:32648');
    const p1 = projector.toProjected(21.71, 104.04);
    const p2 = projector.toProjected(21.7105, 104.0405);
    const roads: RoadSegment[] = [
      {
        id: 'road-1',
        name: ['Đường 1', 'Road 1'],
        cls: 'primary',
        len: 0.1,
        status: 'open',
        points: [p1, p2]
      }
    ];
    const bases = [{ id: 'base-1', name: ['Cơ sở', 'Base'] as [string, string], projected: p1 }];
    const orderFixture: DispatchOrder = {
      schema: 1,
      id: 'local-ord-1',
      serverId: 'srv-ord-1',
      version: 3,
      hazardRevision: 2,
      status: 'active',
      phaseV2: 'pending',
      phase: 'pending',
      at: 1_700_000_000_000,
      target: { id: 'HH-01', name: ['Hộ 1', 'Household 1'], point: p2 },
      teamId: 'CH-05',
      baseId: 'base-1',
      points: [p1, p2],
      roadIds: ['road-1'],
      gapM: 0,
      mode: 'foot'
    };

    const opt = orderToOptionInput(orderFixture, 'EPSG:32648', true);
    expect(opt.routeGeom.type).toBe('LineString');
    expect(opt.routeGeom.coordinates[0][0]).toBeCloseTo(104.04, 5);
    expect(opt.routeGeom.coordinates[0][1]).toBeCloseTo(21.71, 5);

    const issueV2 = vi.fn(async () => 'saved' as const);
    const updatePhaseV2 = vi.fn(async () => 'saved' as const);
    const recallV2 = vi.fn(async () => 'saved' as const);
    let connStatus: 'online' | 'offline' = 'online';
    const orderSnapshot = { value: orderFixture, error: false };

    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => connStatus,
        sessionId: () => 'usr-1:inc-1',
        lastSyncedAt: () => 1_700_000_000_000,
        subscribe: () => () => {}
      },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => orderSnapshot,
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          }),
          issueV2,
          updatePhaseV2,
          recallV2,
          lastSyncedAt: () => 1_700_000_000_000,
          lastConflict: () => null
        }
      },
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    let handle!: ReturnType<typeof useRescueDispatch>;
    function Probe() {
      handle = useRescueDispatch('scope-1', bases, [], roads, { crs: 'EPSG:32648', hazardRevision: 2 });
      return null;
    }

    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    expect(await handle.dispatchCustom(orderFixture)).toBe('ok');
    expect(issueV2).toHaveBeenCalledTimes(1);
    expect(await handle.respond('accepted', 'opt-1')).toBe('saved');
    expect(updatePhaseV2).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'srv-ord-1', phase: 'accepted', ifVersion: 3, expectedHazardRevision: 2 })
    );
    expect(await handle.recall()).toBe('saved');
    expect(recallV2).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'srv-ord-1', ifVersion: 3 }));

    connStatus = 'offline';
    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    expect(await handle.dispatchCustom(orderFixture)).toBe('storage-error');
    expect(await handle.respond('accepted', 'opt-1')).toBe('failed');
    expect(await handle.recall()).toBe('failed');
    expect(issueV2).toHaveBeenCalledTimes(1);
    expect(updatePhaseV2).toHaveBeenCalledTimes(1);
    expect(recallV2).toHaveBeenCalledTimes(1);
  });

  it('renders DrillMission in api mode with lastSyncedAt, offline fail-closed warning, and conflict banner', () => {
    const orderFixture: DispatchOrder = {
      schema: 1,
      id: 'ord-1',
      serverId: 'ord-1',
      version: 2,
      hazardRevision: 3,
      status: 'active',
      phaseV2: 'en_route',
      phase: 'accepted',
      at: 1_700_000_000_000,
      target: { id: 'HH-01', name: ['Hộ 1', 'Household 1'], point: { x: 400_000, y: 2_400_000 } },
      teamId: 'CH-05',
      baseId: 'base-1',
      points: [
        { x: 400_000, y: 2_400_000 },
        { x: 400_100, y: 2_400_000 }
      ],
      roadIds: ['road-1'],
      gapM: 0,
      mode: 'foot'
    };

    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'offline',
        sessionId: () => 'u1:inc1',
        lastSyncedAt: () => 1_700_000_000_000,
        subscribe: () => () => {}
      },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => ({ value: orderFixture, error: false }),
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          }),
          lastSyncedAt: () => 1_700_000_000_000,
          lastConflict: () => ({ code: 'version_conflict', currentVersion: 3 })
        }
      },
      publicAlerts: {
        snapshot: () => ({ summary: null, online: false }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    const mission = {
      order: orderFixture,
      online: false,
      busy: true,
      feed: null,
      invalid: false,
      recall: vi.fn(),
      resume: vi.fn(),
      respond: vi.fn(),
      closeInvalid: vi.fn(),
      dispatchCustom: vi.fn(),
      lastSyncedAt: 1_700_000_000_000,
      conflict: { code: 'version_conflict', currentVersion: 3 },
      isApi: true
    };

    const html = renderToStaticMarkup(
      createElement(RepositoryProvider, {
        repositories: repos,
        children: createElement(DrillMission, { mission, locale: 'en', team: true, crs: 'EPSG:32648' })
      })
    );
    expect(html).toContain('Live dispatch');
    expect(html).toContain('Synced:');
    expect(html).toContain('Server disconnected');
    expect(html).toContain('version_conflict');
    expect(html).toContain('Confirm contact');
    expect(html).toContain('disabled=""');
  });

  it('routes useScenarioEdits through gis.saveEdits in api mode without touching IndexedDB', async () => {
    const saveEdits = vi.fn(async (_version: string, edits: unknown[]) => edits as never);
    const gis: GisLayerRepo = {
      read: vi.fn(),
      publishDraft: vi.fn(),
      saveRecords: vi.fn(),
      saveEdits,
      subscribe: () => () => {}
    };
    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc1',
        subscribe: () => () => {}
      },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => ({ value: null, error: false }),
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          })
        }
      },
      gis,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    const packet = {
      datasetVersion: 'v-api-1',
      crs: 'EPSG:32648',
      communities: [{ id: 'c-1', name: 'Village A', prio: 1, projected: { x: 400_000, y: 2_400_000 } }],
      roads: [],
      hazards: [],
      responseSites: []
    } as unknown as IncidentPacket;

    let editsApi!: ReturnType<typeof useScenarioEdits>;
    function Probe() {
      editsApi = useScenarioEdits(packet, { id: 'u-1', role: 'manager', name: 'Coord', communityId: null });
      return null;
    }

    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    const saved = await editsApi.record({
      target: { type: 'community', id: 'c-1', name: 'Village A' },
      change: {
        kind: 'rename',
        from: 'Village A',
        to: 'Village B'
      },
      note: 'Rename village'
    });
    expect(saved).toBe(true);
    expect(saveEdits).toHaveBeenCalledTimes(1);
    expect(saveEdits.mock.calls[0][0]).toBe('v-api-1');
  });

  it('resolves option choiceId (never order.id), disables terminal orders, and guards confirmResumed explicitly', () => {
    const primaryOrder: DispatchOrder = {
      schema: 1,
      id: 'ord-99',
      serverId: 'ord-99',
      choiceId: 'opt-primary-99',
      version: 1,
      hazardRevision: 2,
      status: 'active',
      phaseV2: 'pending',
      phase: 'pending',
      at: 1_700_000_000_000,
      target: { id: 'HH-01', name: ['Hộ 1', 'Household 1'], point: { x: 400_000, y: 2_400_000 } },
      teamId: 'CH-05',
      baseId: 'base-1',
      points: [
        { x: 400_000, y: 2_400_000 },
        { x: 400_100, y: 2_400_000 }
      ],
      roadIds: ['road-1'],
      gapM: 0,
      mode: 'foot',
      alternatives: [
        {
          schema: 1,
          id: 'opt-alt-99',
          at: 1_700_000_000_000,
          target: { id: 'HH-01', name: ['Hộ 1', 'Household 1'], point: { x: 400_000, y: 2_400_000 } },
          teamId: 'CH-05',
          baseId: 'base-1',
          points: [
            { x: 400_000, y: 2_400_000 },
            { x: 400_100, y: 2_400_000 }
          ],
          roadIds: ['road-1'],
          terrainLegs: [],
          gapM: 0,
          mode: 'foot'
        }
      ]
    };

    expect(resolveChoiceOptionId(primaryOrder, true, true)).toBe('opt-primary-99');
    expect(resolveChoiceOptionId(primaryOrder.alternatives![0], false, true)).toBe('opt-alt-99');
    expect(resolveChoiceOptionId(primaryOrder, true, false)).toBe('ord-99');

    expect(isOrderActionable({ status: 'active' }, true)).toBe(true);
    expect(isOrderActionable({ status: 'completed' }, true)).toBe(false);
    expect(isOrderActionable({ status: 'cancelled' }, true)).toBe(false);
    expect(isOrderActionable({ status: 'declined' }, true)).toBe(false);
    expect(isOrderActionable({ status: 'suspended' }, true)).toBe(false);
    expect(isOrderActionable({ status: 'active' }, false)).toBe(false);

    const makeRepos = (conflictCode?: string): WorkspaceRepositories => ({
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc1',
        lastSyncedAt: () => 1_700_000_000_000,
        subscribe: () => () => {}
      },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => ({ value: primaryOrder, error: false }),
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          }),
          lastSyncedAt: () => 1_700_000_000_000,
          lastConflict: () => (conflictCode ? { code: conflictCode } : null)
        }
      },
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    });

    const completedOrder: DispatchOrder = { ...primaryOrder, phaseV2: 'arrived', status: 'completed' };
    const completedHtml = renderToStaticMarkup(
      createElement(RepositoryProvider, {
        repositories: makeRepos(),
        children: createElement(DrillMission, {
          mission: {
            order: completedOrder,
            online: true,
            busy: false,
            feed: null,
            invalid: false,
            recall: vi.fn(),
            resume: vi.fn(),
            respond: vi.fn(),
            closeInvalid: vi.fn(),
            dispatchCustom: vi.fn(),
            lastSyncedAt: 1_700_000_000_000,
            conflict: null,
            isApi: true
          },
          locale: 'en',
          team: true,
          crs: 'EPSG:32648'
        })
      })
    );
    expect(completedHtml).toContain('Confirm ready');
    expect(completedHtml).toContain('disabled=""');

    const acceptedOrder: DispatchOrder = { ...primaryOrder, phaseV2: 'accepted', phase: 'accepted', status: 'active' };
    const normalAcceptedHtml = renderToStaticMarkup(
      createElement(RepositoryProvider, {
        repositories: makeRepos(),
        children: createElement(DrillMission, {
          mission: {
            order: acceptedOrder,
            online: true,
            busy: true,
            feed: null,
            invalid: false,
            recall: vi.fn(),
            resume: vi.fn(),
            respond: vi.fn(),
            closeInvalid: vi.fn(),
            dispatchCustom: vi.fn(),
            lastSyncedAt: 1_700_000_000_000,
            conflict: null,
            isApi: true
          },
          locale: 'en',
          team: true,
          crs: 'EPSG:32648'
        })
      })
    );
    expect(normalAcceptedHtml).toContain('Depart (en route)');
    expect(normalAcceptedHtml).not.toContain('Confirm resumed route');

    const resumeRequiredHtml = renderToStaticMarkup(
      createElement(RepositoryProvider, {
        repositories: makeRepos('resume_confirmation_required'),
        children: createElement(DrillMission, {
          mission: {
            order: acceptedOrder,
            online: true,
            busy: true,
            feed: null,
            invalid: false,
            recall: vi.fn(),
            resume: vi.fn(),
            respond: vi.fn(),
            closeInvalid: vi.fn(),
            dispatchCustom: vi.fn(),
            lastSyncedAt: 1_700_000_000_000,
            conflict: { code: 'resume_confirmation_required' },
            isApi: true
          },
          locale: 'en',
          team: true,
          crs: 'EPSG:32648'
        })
      })
    );
    expect(resumeRequiredHtml).toContain('Confirm resumed route');
  });

  it('attributes multi-road dispatch options to contiguous legs covering all road IDs', () => {
    const projector = createProjector('EPSG:32648');
    const p0 = projector.toProjected(21.71, 104.04);
    const p1 = projector.toProjected(21.71, 104.041);
    const p2 = projector.toProjected(21.71, 104.042);
    const p3 = projector.toProjected(21.71, 104.043);
    const roads: RoadSegment[] = [
      { id: 'road-1', name: ['R1', 'R1'], cls: 'primary', len: 0.1, status: 'open', points: [p0, p1] },
      { id: 'road-2', name: ['R2', 'R2'], cls: 'primary', len: 0.2, status: 'open', points: [p1, p2, p3] }
    ];
    const order: DispatchOrder = {
      schema: 1,
      id: 'ord-multi',
      at: 1_700_000_000_000,
      target: { id: 'HH-01', name: ['H1', 'H1'], point: p3 },
      teamId: 'CH-05',
      baseId: 'base-1',
      points: [p0, p1, p2, p3],
      roadIds: ['road-1', 'road-2'],
      terrainLegs: [],
      gapM: 0,
      mode: 'foot'
    };

    const opt = orderToOptionInput(order, 'EPSG:32648', true, roads);
    expect(opt.legs).toEqual([
      { sequenceNo: 0, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 },
      { sequenceNo: 1, kind: 'road', roadId: 'road-2', fromIndex: 1, toIndex: 3 }
    ]);

    // Hybrid road-1 -> terrain bridge -> road-2 must attribute each split road span via geometry.
    const hybridOrder: DispatchOrder = {
      ...order,
      id: 'ord-hybrid',
      terrainLegs: [
        { from: 1, to: 2, lengthM: 100, maxGrade: 0.1, ascentM: 5, descentM: 2, hazardLengthM: 0, maxSlopeDeg: 14 }
      ]
    };
    const hybridOpt = orderToOptionInput(hybridOrder, 'EPSG:32648', true, roads);
    expect(hybridOpt.legs).toEqual([
      { sequenceNo: 0, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 },
      { sequenceNo: 1, kind: 'terrain', roadId: null, fromIndex: 1, toIndex: 2 },
      { sequenceNo: 2, kind: 'road', roadId: 'road-2', fromIndex: 2, toIndex: 3 }
    ]);
  });

  it('sets terrainLegs: [] on road-only alternatives and populates choiceId from primaryOption.id when chosenOptionId is null', () => {
    const apiOrder: DispatchOrderV2 = {
      id: 'ord-road-only',
      incidentId: 'inc-1',
      teamId: 'CH-05',
      revisionId: 'rev-1',
      networkVersion: 'net-1',
      version: 1,
      baseId: 'base-1',
      targetRef: 'HH-01',
      mode: 'vehicle',
      phase: 'pending',
      phaseAt: '2026-12-28T01:00:00Z',
      status: 'active',
      hazardRevision: 2,
      routeLabel: ['Tuyến đường', 'Road route'],
      chosenOptionId: null,
      gapM: 0,
      dispatchedAt: '2026-12-28T01:00:00Z',
      recalledAt: null,
      options: [
        {
          id: 'opt-road-primary',
          baseId: 'base-1',
          mode: 'vehicle',
          isPrimary: true,
          direction: 'outbound',
          routeGeom: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.71],
              [104.042, 21.712]
            ]
          },
          checkedHazardRevision: 2,
          legs: [{ sequenceNo: 1, kind: 'road', roadId: 'road-1', fromIndex: 0, toIndex: 1 }]
        },
        {
          id: 'opt-road-alt',
          baseId: 'base-1',
          mode: 'vehicle',
          isPrimary: false,
          direction: 'outbound',
          routeGeom: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.71],
              [104.043, 21.713]
            ]
          },
          checkedHazardRevision: 2,
          legs: [{ sequenceNo: 1, kind: 'road', roadId: 'road-2', fromIndex: 0, toIndex: 1 }]
        }
      ]
    };

    const compat = mapOrderV2ToCompat(apiOrder, 'EPSG:32648');
    expect(compat.choiceId).toBe('opt-road-primary');
    expect(compat.terrainLegs).toEqual([]);
    expect(compat.alternatives).toHaveLength(1);
    expect(compat.alternatives![0].id).toBe('opt-road-alt');
    expect(compat.alternatives![0].terrainLegs).toEqual([]);
  });

  it('reruns flush when useDrillSignals.send() joins an earlier in-flight flush snapshot', async () => {
    const outbox = new Map<string, ReportOutboxItem>();
    let flushCall = 0;
    let releaseFirstFlush!: () => void;
    const firstFlushGate = new Promise<void>((resolve) => {
      releaseFirstFlush = resolve;
    });

    const fieldReports: FieldReportRepo = {
      signalsStore: () => ({
        snapshot: () => ({ value: [], error: false }),
        subscribe: () => () => {},
        update: async () => 'refused',
        clear: async () => 'refused'
      }),
      enqueueReport: async (item) => {
        outbox.set(item.id, { ...item, status: 'queued', attempts: 0 });
        return 'queued';
      },
      listOutbox: async () => [...outbox.values()],
      discardOutbox: async (id) => {
        outbox.delete(id);
        return 'saved';
      },
      flushOutbox: async (): Promise<OutboxFlushSummary> => {
        flushCall += 1;
        if (flushCall === 1) {
          await firstFlushGate;
          outbox.delete('rec-a');
          return { synced: ['rec-a'], deferred: [], failed: [] };
        }
        const ids = [...outbox.keys()];
        outbox.clear();
        return { synced: ids, deferred: [], failed: [] };
      }
    };

    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc1',
        subscribe: () => () => {}
      },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: fieldReports.signalsStore,
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => ({ value: null, error: false }),
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          })
        }
      },
      fieldReports,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    let signalsApi!: ReturnType<typeof useDrillSignals>;
    function Probe() {
      signalsApi = useDrillSignals('v1', [], false, 'u1');
      return null;
    }

    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));

    const makeRecord = (id: string): GeometryRecord => ({
      id,
      name: id,
      role: 'reference',
      visible: true,
      source: { name: 'Resident', format: 'coordinate', importedAt: '2026-12-28T00:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [104.04, 21.71] },
        properties: {
          dearObservation: {
            schema: 'field-observation/v1',
            kind: 'road-damage',
            note: id,
            observedAt: '2026-12-28T00:00:00Z',
            observer: 'u1',
            accuracyM: 5,
            status: 'unreviewed',
            updatedAt: '2026-12-28T00:00:00Z',
            photos: []
          },
          dearSubmission: {
            schema: 'field-submission/v1',
            authorId: 'u1',
            authorName: 'u1',
            role: 'resident',
            homeCommunityId: null,
            submittedAt: '2026-12-28T00:00:00Z',
            locationSource: 'device',
            review: { status: 'pending', note: '', reviewer: '', reviewedAt: '' }
          }
        }
      }
    });

    const firstSend = signalsApi.send(makeRecord('rec-a'));
    await new Promise((r) => setTimeout(r, 5));
    const secondSend = signalsApi.send(makeRecord('rec-b'));
    await new Promise((r) => setTimeout(r, 5));
    releaseFirstFlush();

    const [resA, resB] = await Promise.all([firstSend, secondSend]);
    expect(resA).toBe('saved');
    expect(resB).toBe('saved');
    expect(flushCall).toBe(2);
  });

  it('exposes conflict state after useRescueDispatch hits 409 conflict and reloads orders', async () => {
    const projector = createProjector('EPSG:32648');
    const p1 = projector.toProjected(21.71, 104.04);
    const p2 = projector.toProjected(21.7105, 104.0405);
    const roads: RoadSegment[] = [
      { id: 'road-1', name: ['Đường 1', 'Road 1'], cls: 'primary', len: 0.1, status: 'open', points: [p1, p2] }
    ];
    const bases = [{ id: 'base-1', name: ['Cơ sở', 'Base'] as [string, string], projected: p1 }];
    const orderFixture: DispatchOrder = {
      schema: 1,
      id: 'ord-c1',
      at: 1_700_000_000_000,
      target: { id: 'HH-01', name: ['H1', 'H1'], point: p2 },
      teamId: 'CH-05',
      baseId: 'base-1',
      points: [p1, p2],
      roadIds: ['road-1'],
      terrainLegs: [],
      gapM: 0,
      mode: 'foot'
    };

    let reloads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(input).includes('/dispatch-orders')) {
        return new Response(JSON.stringify({ code: 'stale_hazard_revision', currentHazardRevision: 9 }), {
          status: 409
        });
      }
      reloads += 1;
      return new Response(JSON.stringify({ items: [], hazardRevision: 9 }), { status: 200 });
    });
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc-1',
        subscribe: () => () => {}
      },
      ops,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    let handle!: ReturnType<typeof useRescueDispatch>;
    function Probe() {
      handle = useRescueDispatch('scope-1', bases, [], roads, { crs: 'EPSG:32648', hazardRevision: 2 });
      return null;
    }

    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    const outcome = await handle.dispatchCustom(orderFixture);
    expect(outcome).toBe('no-route');
    expect(reloads).toBeGreaterThanOrEqual(1);
    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    expect(handle.conflict?.code).toBe('stale_hazard_revision');
    expect(handle.conflict?.currentHazardRevision).toBe(9);
  });

  it('keeps ?workspace=geodata behind ApiSignIn in api mode and preserves ?workspace=public unauthenticated', async () => {
    expect(resolveWorkspaceSurface({ mode: 'api', search: '?workspace=public', role: null })).toBe('public');
    expect(resolveWorkspaceSurface({ mode: 'api', search: '?workspace=geodata', role: null })).toBe('gis');

    vi.stubGlobal('window', { location: { search: '?workspace=geodata' } });
    const anonHtml = renderToStaticMarkup(
      createElement(ApiAuthGate, {
        preferences: { locale: 'en', setLocale: () => {} },
        apiBaseUrl: '',
        auth: makeAuthStub({ status: 'anonymous', session: null })
      })
    );
    expect(anonHtml).toContain('type="email"');
    expect(anonHtml).toContain('type="password"');

    // Verify useTerrainWorkspace keys dataset reload only on [attempt, apiBaseUrl, manifestUrl] (never accessToken).
    const terrainHookSrc = await import('../../features/terrain/useTerrainWorkspace.ts?raw');
    expect(terrainHookSrc.default).toContain('authHeadersRef.current?.()');
    expect(terrainHookSrc.default).toContain('}, [attempt, apiBaseUrl, manifestUrl]);');
  });

  it('apiAssetHeaders only attaches Bearer token to configured API origin and never foreign origins', () => {
    vi.stubGlobal('window', { location: { origin: 'https://dear.local:8443' } });
    const sessionSnap: AuthSnapshot = {
      status: 'authenticated',
      session: {
        accessToken: 'jwt-secret-tok',
        expiresAt: '2026-12-28T00:00:00Z',
        activeIncidentId: 'inc-1',
        incidents: [],
        user: { id: 'u1', email: 'u1@dear.local', fullName: 'U1', isAdmin: false, memberships: [], teamIds: [] }
      }
    };
    const sameOriginAuth = makeAuthStub(sessionSnap);
    expect(apiAssetHeaders(sameOriginAuth, '/api/v1/incidents/inc-1/assets/a.json')).toEqual({
      Authorization: 'Bearer jwt-secret-tok'
    });
    expect(apiAssetHeaders(sameOriginAuth, 'https://dear.local:8443/api/v1/incidents/inc-1/assets/a.json')).toEqual({
      Authorization: 'Bearer jwt-secret-tok'
    });
    expect(
      apiAssetHeaders(sameOriginAuth, 'https://evil.example/api/v1/incidents/inc-1/assets/a.json')
    ).toBeUndefined();
    expect(apiAssetHeaders(sameOriginAuth, '/scenarios/che-tao/local-network.json')).toBeUndefined();

    const crossOriginAuth: AuthRepo = { ...makeAuthStub(sessionSnap), apiBaseUrl: 'https://api.dear.internal' };
    expect(apiAssetHeaders(crossOriginAuth, 'https://api.dear.internal/api/v1/incidents/inc-1/assets/a.json')).toEqual({
      Authorization: 'Bearer jwt-secret-tok'
    });
    expect(
      apiAssetHeaders(crossOriginAuth, 'https://evil.example/api/v1/incidents/inc-1/assets/a.json')
    ).toBeUndefined();
    expect(
      apiAssetHeaders(crossOriginAuth, 'https://dear.local:8443/api/v1/incidents/inc-1/assets/a.json')
    ).toBeUndefined();
  });

  it('signalsStore hoists SSE subscription so A-then-B unmount cleans up without leaking', async () => {
    const sseListeners = new Set<(event: RealtimeEvent) => void>();
    const unsubSpy = vi.fn();
    const fakeStream: ApiEventStream = {
      status: () => 'online',
      lastSyncedAt: () => 1,
      cursor: () => 0,
      subscribeStatus: () => () => {},
      subscribeEvents: (listener) => {
        sseListeners.add(listener);
        return () => {
          unsubSpy();
          sseListeners.delete(listener);
        };
      },
      start: () => {},
      stop: () => {},
      restart: () => {},
      reset: () => {}
    };
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }));
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchSpy as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const repo = createApiFieldReportRepo(client, () => 'inc-1', { eventStream: fakeStream });
    const store = repo.signalsStore('v1', () => []);

    const unsubA = store.subscribe(() => {});
    const unsubB = store.subscribe(() => {});
    expect(sseListeners.size).toBe(1);

    unsubA();
    expect(unsubSpy).not.toHaveBeenCalled();
    expect(sseListeners.size).toBe(1);

    unsubB();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(sseListeners.size).toBe(0);

    const callsBefore = fetchSpy.mock.calls.length;
    await repo.reviewReport?.('sub-1', 'checked', 'ok', 1);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore + 1);
  });

  it('refreshDispatch treats 403 as empty only for resident-only accounts and fails closed for staff roles', async () => {
    const forbiddenFetch = vi.fn(async () => new Response(JSON.stringify({ detail: 'Forbidden' }), { status: 403 }));
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: forbiddenFetch as unknown as typeof fetch,
      getToken: () => 'tok'
    });

    const staffOps = createApiOpsRepo(client, () => 'inc-1', { isResidentOnly: () => false });
    const staffStore = staffOps.dispatch.store('scope-1', () => null);
    await staffOps.dispatch.refresh?.();
    expect(staffStore.snapshot().error).toBe(true);
    expect(staffOps.dispatch.lastSyncedAt?.()).toBeNull();

    const defaultOps = createApiOpsRepo(client, () => 'inc-1');
    const defaultStore = defaultOps.dispatch.store('scope-1', () => null);
    await defaultOps.dispatch.refresh?.();
    expect(defaultStore.snapshot().error).toBe(true);

    const residentOps = createApiOpsRepo(client, () => 'inc-1', { isResidentOnly: () => true });
    const residentStore = residentOps.dispatch.store('scope-1', () => null);
    await residentOps.dispatch.refresh?.();
    expect(residentStore.snapshot()).toEqual({ value: null, error: false });
    expect(residentOps.dispatch.lastSyncedAt?.()).toBeNull();
  });

  it('useDrillSignals.send distinguishes queued (flush failed) from failed/refused (queue failed)', async () => {
    const queuedItems = new Map<string, ReportOutboxItem>();
    let enqueueOutcome: 'queued' | 'failed' | 'refused' = 'queued';

    const fieldReports: FieldReportRepo = {
      signalsStore: () => ({
        snapshot: () => ({ value: [], error: false }),
        subscribe: () => () => {},
        update: async () => 'refused',
        clear: async () => 'refused'
      }),
      enqueueReport: async (item) => {
        if (enqueueOutcome === 'queued') {
          queuedItems.set(item.id, { ...item, status: 'queued', attempts: 0 });
        }
        return enqueueOutcome;
      },
      listOutbox: async () => [...queuedItems.values()],
      discardOutbox: async (id) => {
        queuedItems.delete(id);
        return 'saved';
      },
      flushOutbox: async (v, o, s): Promise<OutboxFlushSummary> => {
        void v;
        void o;
        void s;
        return { synced: [], deferred: [], failed: [...queuedItems.keys()] };
      }
    };

    const repos: WorkspaceRepositories = {
      connection: { mode: 'api', status: () => 'online', sessionId: () => 'u1:inc1', subscribe: () => () => {} },
      ops: {
        work: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        scenarioRevision: () => ({
          snapshot: () => ({ value: { applied: false, at: null }, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        guidance: () => ({
          snapshot: () => ({ value: [], error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        signals: fieldReports.signalsStore,
        pendingSos: () => ({
          snapshot: () => ({ value: null, error: false }),
          subscribe: () => () => {},
          update: async () => 'refused',
          clear: async () => 'refused'
        }),
        dispatch: {
          store: () => ({
            snapshot: () => ({ value: null, error: false }),
            subscribe: () => () => {},
            update: async () => 'failed',
            clear: async () => 'refused'
          })
        }
      },
      fieldReports,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    let signalsApi!: ReturnType<typeof useDrillSignals>;
    function Probe() {
      signalsApi = useDrillSignals('v1', [], false, 'u1');
      return null;
    }
    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));

    const record: GeometryRecord = {
      id: 'rec-q1',
      name: 'rec-q1',
      role: 'reference',
      visible: true,
      source: { name: 'Resident', format: 'coordinate', importedAt: '2026-12-28T00:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [104.04, 21.71] },
        properties: {
          dearObservation: {
            schema: 'field-observation/v1',
            kind: 'road-damage',
            note: 'n',
            observedAt: '2026-12-28T00:00:00Z',
            observer: 'u1',
            accuracyM: 5,
            status: 'unreviewed',
            updatedAt: '2026-12-28T00:00:00Z',
            photos: []
          },
          dearSubmission: {
            schema: 'field-submission/v1',
            authorId: 'u1',
            authorName: 'U1',
            role: 'resident',
            homeCommunityId: null,
            submittedAt: '2026-12-28T00:00:00Z',
            locationSource: 'device',
            review: { status: 'pending', note: '', reviewer: '', reviewedAt: '' }
          }
        }
      }
    };

    enqueueOutcome = 'queued';
    expect(await signalsApi.send(record)).toBe('queued');

    enqueueOutcome = 'failed';
    expect(await signalsApi.send({ ...record, id: 'rec-fail' })).toBe('failed');

    enqueueOutcome = 'refused';
    expect(await signalsApi.send({ ...record, id: 'rec-refuse' })).toBe('refused');
  });

  it('round-trips exact backend per-leg terrainMetrics schema through mapOrderV2ToCompat', () => {
    const backendOrder: DispatchOrderV2 = {
      id: 'ord-terrain-rt',
      incidentId: 'inc-1',
      teamId: 'team-ch05',
      teamCode: 'CH-05',
      revisionId: 'rev-1',
      networkVersion: 'v1',
      version: 1,
      baseId: 'base-1',
      targetRef: 'ridge-target',
      mode: 'foot',
      phase: 'pending',
      phaseAt: '2026-12-29T00:00:00Z',
      status: 'active',
      hazardRevision: 1,
      routeLabel: ['Ridge', 'Ridge'],
      chosenOptionId: null,
      gapM: 0,
      dispatchedAt: '2026-12-29T00:00:00Z',
      recalledAt: null,
      options: [
        {
          id: 'opt-rt-1',
          baseId: 'base-1',
          mode: 'foot',
          isPrimary: true,
          direction: 'outbound',
          routeGeom: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.74],
              [104.043, 21.74],
              [104.0433, 21.74]
            ]
          },
          checkedHazardRevision: 1,
          legs: [
            { sequenceNo: 0, kind: 'road', roadId: 'road-main', fromIndex: 0, toIndex: 1, terrainMetrics: {} },
            {
              sequenceNo: 1,
              kind: 'terrain',
              roadId: null,
              fromIndex: 1,
              toIndex: 2,
              terrainMetrics: {
                lengthM: 36.0,
                ascentM: 3.6,
                descentM: 3.6,
                maxGrade: 0.2,
                hazardLengthM: 0.0,
                maxSlopeDeg: 11.31
              }
            }
          ]
        }
      ]
    };

    const compat = mapOrderV2ToCompat(backendOrder, 'EPSG:32648');
    expect(compat.roadIds).toEqual(['road-main']);
    expect(compat.terrainLegs).toEqual([
      {
        from: 1,
        to: 2,
        lengthM: 36.0,
        ascentM: 3.6,
        descentM: 3.6,
        maxGrade: 0.2,
        hazardLengthM: 0.0,
        maxSlopeDeg: 11.31
      }
    ]);
  });

  it('apiSubmitStatusMessage reports failure honestly without claiming local save', () => {
    for (const outcome of ['refused', 'failed'] as const) {
      const en = apiSubmitStatusMessage(outcome, 'en');
      const vi = apiSubmitStatusMessage(outcome, 'vi');
      expect(en).not.toMatch(/saved on this device/i);
      expect(en).toMatch(/nothing was saved/i);
      expect(vi).not.toMatch(/đã lưu trên máy/i);
      expect(vi).toMatch(/chưa lưu dữ liệu/i);
    }
    expect(apiSubmitStatusMessage('queued', 'en')).toMatch(/awaiting server confirmation/i);
    expect(apiSubmitStatusMessage('saved', 'en')).toMatch(/submitted to server/i);
    // Drill mode copy remains intact.
    expect(drillSubmitStatusMessage('failed', 'en')).toMatch(/saved on this device/i);
  });

  it('opsRepo.work().update() refuses in-place edits and deletions without issuing POSTs', async () => {
    const postCalls: Array<{ url: string; body: unknown }> = [];
    const initialRow = {
      id: 'we-1',
      incidentId: 'inc-1',
      taskKey: 'check-road-1',
      status: 'open' as const,
      note: 'Initial note',
      ownerId: 'usr-coord',
      createdAt: '2026-12-29T00:00:00Z'
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postCalls.push({ url: String(input), body: JSON.parse(String(init.body ?? '{}')) });
        return new Response(JSON.stringify({ ...initialRow, id: 'we-2' }), { status: 201 });
      }
      return new Response(JSON.stringify({ items: [initialRow] }), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const store = ops.work('v1', (text) => JSON.parse(text));
    const unsub = store.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 15));
    expect(store.snapshot().value).toHaveLength(1);

    // Mutate existing entry in place -> refused, zero POSTs
    const editResult = await store.update((rows) =>
      rows.map((entry) => (entry.id === 'we-1' ? { ...entry, status: 'done' as const, note: 'Changed' } : entry))
    );
    expect(editResult).toBe('refused');
    expect(postCalls).toHaveLength(0);

    // Delete existing entry -> refused, zero POSTs
    const deleteResult = await store.update((rows) => rows.filter((entry) => entry.id !== 'we-1'));
    expect(deleteResult).toBe('refused');
    expect(postCalls).toHaveLength(0);

    // Append new entry while keeping existing entry verbatim -> saved, 1 POST
    const appendResult = await store.update((rows) => [
      ...rows,
      {
        id: 'we-local-new',
        taskId: 'check-road-2',
        signature: 'check-road-2',
        title: ['check-road-2', 'check-road-2'],
        objectId: 'check-road-2',
        status: 'active',
        note: 'Added note',
        owner: 'usr-coord',
        at: '2026-12-29T00:01:00Z'
      }
    ]);
    expect(appendResult).toBe('saved');
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].body).toMatchObject({ taskKey: 'check-road-2', status: 'in-progress', note: 'Added note' });
    unsub();
  });

  it('keeps api mode on config load failure when VITE_DEAR_API_BASE is set', () => {
    expect(resolveBootFallback('https://api.example.test')).toEqual({
      mode: 'api',
      apiBaseUrl: 'https://api.example.test'
    });
    expect(resolveBootFallback('   ')).toEqual({ mode: 'local', apiBaseUrl: '' });
    expect(resolveRepositoryMode('?drill=1', { dataSource: 'api' })).toBe('api');
    expect(resolveRepositoryMode('?drill=1', { dataSource: 'prepared' })).toBe('drill');
  });

  it('skips GET /gis-layers for resident and rescue_team in api mode while coordinator fetches normally', async () => {
    const gisGetUrls: string[] = [];
    let loginRole = 'resident';
    let gisWriteStatus = 403;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { email: string };
        loginRole = body.email.split('@')[0];
        return new Response(
          JSON.stringify({
            accessToken: `tok-${loginRole}`,
            expiresAt: '2026-12-29T00:00:00Z',
            user: {
              id: `usr-${loginRole}`,
              email: body.email,
              fullName: loginRole,
              isAdmin: false,
              memberships: [{ incidentId: 'inc-1', incidentCode: 'CT-01', role: loginRole }],
              teamIds: []
            }
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents') {
        return new Response(
          JSON.stringify([
            {
              id: 'inc-1',
              code: 'CT-01',
              title: 'Che Tao',
              defaultCrs: 'EPSG:32648',
              hazardRevision: 1,
              roles: [loginRole],
              latestDatasetVersion: 'v1'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/events?')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                /* Already closed. */
              }
            });
          }
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.includes('/gis-layers')) {
        if ((init?.method ?? 'GET') === 'GET') {
          gisGetUrls.push(`${loginRole}:${url}`);
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'layer-1',
                  incidentId: 'inc-1',
                  ownerId: 'usr-coordinator',
                  layerKind: 'geojson',
                  name: 'Zone 1',
                  visible: true,
                  geom: { type: 'Point', coordinates: [104.04, 21.74] },
                  properties: {},
                  version: 3,
                  updatedAt: '2026-12-29T00:00:00Z'
                }
              ]
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ detail: 'Forbidden' }), { status: gisWriteStatus });
      }
      if (url.includes('/gis-publications')) {
        return new Response(JSON.stringify({ detail: 'Forbidden' }), { status: gisWriteStatus });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const repos = createApiRepositories({
      baseUrl: '',
      authStorage: null,
      fetchImpl: fetchMock as typeof fetch
    });

    // resident -> skips GET /gis-layers, returns empty snapshot
    await repos.auth.login('resident@example.test', 'pw123456');
    const resSnap = await repos.gis!.read();
    expect(resSnap).toEqual({
      schema: 'dear-gis/v2',
      version: 0,
      records: [],
      scenarios: {},
      installedSources: []
    });
    expect(gisGetUrls).toHaveLength(0);

    // Write still fails closed on 403
    expect(
      await repos.gis!.publishDraft({
        datasetVersion: 'v1',
        records: [],
        baseRecords: [],
        edits: [],
        baseEdits: []
      })
    ).toBe('refused');

    // rescue_team -> skips GET /gis-layers
    await repos.auth.login('rescue_team@example.test', 'pw123456');
    const teamSnap = await repos.gis!.read();
    expect(teamSnap.records).toEqual([]);
    expect(teamSnap.version).toBe(0);
    expect(gisGetUrls).toHaveLength(0);

    // coordinator -> fetches GET /gis-layers normally
    gisWriteStatus = 200;
    await repos.auth.login('coordinator@example.test', 'pw123456');
    const coordSnap = await repos.gis!.read();
    expect(gisGetUrls).toEqual(['coordinator:/api/v1/incidents/inc-1/gis-layers']);
    expect(coordSnap.version).toBe(3);
    expect(coordSnap.records).toHaveLength(1);
    expect(coordSnap.records[0].id).toBe('layer-1');
    repos.eventStream.stop();
  });

  it('FE-01 & FE-03: opsRepo.work preserves evidence signature and normalizes DESC server history into chronological order', async () => {
    const task: ResponseWork = {
      id: 'hazard:H1',
      signature: 'hazard:H1:blocked:evidence-v1',
      title: ['Kiểm tra H1', 'Verify H1'],
      action: ['Khảo sát', 'Survey'],
      subject: ['Điểm sạt H1', 'Hazard H1'],
      completion: ['Đã xác minh', 'Verified'],
      reason: ['Sạt lở', 'Landslide'],
      objectId: 'hazard:H1',
      priority: 1,
      kind: 'access'
    };

    const postedBodies: Array<Record<string, unknown>> = [];
    // Simulate a server returning rows in DESC (newest first) order to prove FE-03 adapter normalization too.
    const serverRows: Array<Record<string, unknown>> = [
      {
        id: 'we-3',
        incidentId: 'inc-1',
        taskKey: 'hazard:H1',
        status: 'done',
        note: 'Verified clear',
        ownerId: 'usr-coord',
        ownerName: 'Coord A',
        signature: task.signature,
        objectId: task.objectId,
        title: task.title,
        createdAt: '2026-09-12T08:30:00Z'
      },
      {
        id: 'we-2',
        incidentId: 'inc-1',
        taskKey: 'hazard:H1',
        status: 'in-progress',
        note: 'Team moving',
        ownerId: 'usr-coord',
        ownerName: 'Coord A',
        signature: task.signature,
        objectId: task.objectId,
        title: task.title,
        createdAt: '2026-09-12T08:15:00Z'
      },
      {
        id: 'we-1',
        incidentId: 'inc-1',
        taskKey: 'hazard:H1',
        status: 'open',
        note: 'Opened',
        ownerId: 'usr-coord',
        ownerName: 'Coord A',
        signature: task.signature,
        objectId: task.objectId,
        title: task.title,
        createdAt: '2026-09-12T08:00:00Z'
      }
    ];

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postedBodies.push(body);
        serverRows.unshift({
          id: 'we-4',
          incidentId: 'inc-1',
          taskKey: body.taskKey,
          status: body.status,
          note: body.note ?? null,
          ownerId: 'usr-coord',
          ownerName: body.ownerName ?? 'Coord A',
          signature: body.signature ?? null,
          objectId: body.objectId ?? null,
          title: body.title ?? null,
          createdAt: '2026-09-12T08:45:00Z'
        });
        return new Response(JSON.stringify(serverRows[0]), { status: 201 });
      }
      return new Response(JSON.stringify({ items: serverRows, total: serverRows.length }), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const store = ops.work('v1', (text) => restoreWork(JSON.parse(text)));

    const unsub = store.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 15));

    // FE-03: workState must pick the 08:30 'done' entry, NOT 08:00 'pending'
    const state1 = workState(task, store.snapshot().value);
    expect(state1.status).toBe('done');
    expect(state1.changed).toBe(false);
    expect(state1.note).toBe('Verified clear');

    // FE-01: posting a new work entry sends signature/objectId/title/ownerName and stays valid after reload
    const nextEntry: WorkEntry = {
      id: 'local-4',
      taskId: task.id,
      signature: task.signature,
      title: task.title,
      objectId: task.objectId,
      status: 'blocked',
      note: 'Aftershock blocked road',
      owner: 'Coord B',
      at: '2026-09-12T08:45:00Z'
    };
    const saveRes = await store.update((curr) => [...curr, nextEntry]);
    expect(saveRes).toBe('saved');
    expect(postedBodies[0]).toMatchObject({
      taskKey: task.id,
      signature: task.signature,
      objectId: task.objectId,
      title: task.title,
      ownerName: 'Coord B'
    });
    const state2 = workState(task, store.snapshot().value);
    expect(state2.status).toBe('blocked');
    expect(state2.changed).toBe(false);
    expect(state2.owner).toBe('Coord B');
    unsub();
  });

  it('FE-02: useResponseWork appends 501st event in API mode without slicing off existing history and surfaces save failures', async () => {
    const task: ResponseWork = {
      id: 'task:501',
      signature: 'sig:501',
      title: ['Nhiệm vụ 501', 'Task 501'],
      action: ['Xử lý', 'Handle'],
      subject: ['Điểm 501', 'Target 501'],
      completion: ['Hoàn thành', 'Done'],
      reason: ['Lý do', 'Reason'],
      objectId: 'task:501',
      priority: 1,
      kind: 'access'
    };

    const existing500: Array<Record<string, unknown>> = Array.from({ length: 500 }, (_, i) => ({
      id: `we-${i}`,
      incidentId: 'inc-1',
      taskKey: `t-${i}`,
      status: 'done',
      note: `note-${i}`,
      ownerId: 'u1',
      ownerName: 'Coord',
      signature: `sig-${i}`,
      objectId: `t-${i}`,
      title: ['T', 'T'],
      createdAt: `2026-09-12T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`
    }));

    let failNextPost = false;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (failNextPost) {
          return new Response(JSON.stringify({ detail: 'Forbidden' }), { status: 403 });
        }
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const row = {
          id: `we-${existing500.length}`,
          incidentId: 'inc-1',
          taskKey: body.taskKey,
          status: body.status,
          note: body.note ?? null,
          ownerId: 'u1',
          ownerName: body.ownerName ?? 'Coord',
          signature: body.signature ?? null,
          objectId: body.objectId ?? null,
          title: body.title ?? null,
          createdAt: '2026-09-12T10:00:00Z'
        };
        existing500.push(row);
        return new Response(JSON.stringify(row), { status: 201 });
      }
      // Return newest 500 in chronological order
      return new Response(JSON.stringify({ items: existing500.slice(-500), total: existing500.length }), {
        status: 200
      });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc-1',
        subscribe: () => () => {}
      },
      ops,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };

    // Hydrate the 500 existing items into the ops work store first
    const workStore = ops.work('v1', (t) => restoreWork(JSON.parse(t)));
    const unsub = workStore.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(workStore.snapshot().value).toHaveLength(500);

    // Override ops.work to return the hydrated store instance inside useResponseWork
    const hydratedRepos: WorkspaceRepositories = {
      ...repos,
      ops: { ...ops, work: () => workStore }
    };

    let hook!: ReturnType<typeof useResponseWork>;
    function Probe() {
      hook = useResponseWork('v1');
      return null;
    }

    renderToStaticMarkup(
      createElement(RepositoryProvider, { repositories: hydratedRepos, children: createElement(Probe) })
    );

    // 501st write must succeed (NOT refused due to slice(-500) dropping item 0!)
    const res501 = await hook.record(task, 'done', 'Completed 501st event', 'Coord');
    expect(res501).toBe('saved');
    expect(workStore.snapshot().value).toHaveLength(500);
    expect(workState(task, workStore.snapshot().value).status).toBe('done');

    // Failed/refused write returns 'refused' (never silently dropped)
    failNextPost = true;
    const resFail = await hook.record(task, 'blocked', 'Denied write', 'Coord');
    expect(resFail).toBe('refused');
    unsub();
  });

  it('FE-04: gisRepo subscribes to gis.published SSE events and cleans up listeners without leaks', () => {
    const eventListeners = new Set<(event: RealtimeEvent) => void>();
    const streamStub: ApiEventStream = {
      status: () => 'online',
      cursor: () => 0,
      lastSyncedAt: () => Date.now(),
      start: () => {},
      stop: () => {},
      reset: () => {},
      restart: () => {},
      subscribeStatus: () => () => {},
      subscribeEvents: (fn) => {
        eventListeners.add(fn);
        return () => {
          eventListeners.delete(fn);
        };
      }
    };

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })) as typeof fetch,
      getToken: () => 'tok'
    });
    const gis = createApiGisRepo(client, () => 'inc-1', { eventStream: streamStub });

    let countA = 0;
    let countB = 0;
    const unsubA = gis.subscribe(() => {
      countA += 1;
    });
    const unsubB = gis.subscribe(() => {
      countB += 1;
    });
    expect(eventListeners.size).toBe(1);

    // Unrelated event does not trigger reload
    for (const fn of eventListeners) {
      fn({ id: '1', cursor: 1, type: 'work.created', data: {}, receivedAt: Date.now() });
    }
    expect(countA).toBe(0);
    expect(countB).toBe(0);

    // gis.published notifies all subscribed coordinator sessions
    for (const fn of eventListeners) {
      fn({ id: '2', cursor: 2, type: 'gis.published', data: {}, receivedAt: Date.now() });
    }
    expect(countA).toBe(1);
    expect(countB).toBe(1);

    // A-then-B unmount leaves 0 leaked SSE listeners
    unsubA();
    expect(eventListeners.size).toBe(1);
    unsubB();
    expect(eventListeners.size).toBe(0);
  });

  it('FE-05: transient media upload failure reports failed for backoff retry and self-heals when upload recovers', async () => {
    const db = createMemoryDearDatabase();
    let presignAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/presign')) {
        presignAttempts += 1;
        if (presignAttempts === 1) {
          return new Response(JSON.stringify({ detail: 'Service Unavailable' }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            mediaId: 'srv-med-1',
            uploadUrl: '/api/v1/media/upload/tok-1',
            expiresAt: '2026-12-30T00:00:00Z'
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/v1/media/upload/tok-1') && init?.method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/api/v1/media/srv-med-1/complete')) {
        return new Response(
          JSON.stringify({
            mediaId: 'srv-med-1',
            verificationStatus: 'verified',
            byteLength: 4,
            sha256: 'a'.repeat(64)
          }),
          { status: 200 }
        );
      }
      if (url.includes('/submissions') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'srv-sub-1', version: 1 }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    const fieldRepo = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo });

    await mediaRepo.putBlob(
      {
        id: 'local-photo-1',
        incidentVersion: 'v1',
        ownerId: 'u1',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: 4,
        originalSha256: 'a'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
    );

    const enq = await fieldRepo.enqueueReport({
      id: 'rep-photo-1',
      idempotencyKey: 'idem-photo-1',
      incidentVersion: 'v1',
      ownerId: 'u1',
      sessionId: 'u1:inc-1',
      createdAt: '2026-09-12T08:00:00Z',
      mediaIds: ['local-photo-1'],
      record: {
        id: 'rep-photo-1',
        name: 'Landslide photo',
        role: 'reference',
        visible: true,
        source: { name: 'App', format: 'GeoJSON', importedAt: '2026-09-12T08:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.04, 21.74] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'suspected-landslide',
              observedAt: '2026-09-12T08:00:00Z',
              note: 'Crack on slope',
              photos: []
            },
            dearSubmission: {
              schema: 'field-submission/v1',
              authorId: 'u1',
              authorName: 'Resident',
              role: 'resident',
              locationSource: 'device',
              submittedAt: '2026-09-12T08:00:00Z'
            }
          }
        }
      }
    });
    expect(enq).toBe('queued');

    // Attempt 1: 503 on media presign must mark rep-photo-1 as failed (triggering retry backoff), NOT stalled in deferred!
    const first = await fieldRepo.flushOutbox('v1', 'u1', 'u1:inc-1');
    expect(first.synced).toEqual([]);
    expect(first.failed).toContain('rep-photo-1');
    expect(first.deferred).not.toContain('rep-photo-1');
    expect(computeOutboxRetryDelayMs(first, Date.now(), 0)).toBe(3000);
    expect(computeOutboxRetryDelayMs(first, Date.now(), 1)).toBe(6000);
    expect(computeOutboxRetryDelayMs(first, Date.now(), 5)).toBe(30_000);

    // Attempt 2: server recovers -> photo uploads and report syncs cleanly
    const second = await fieldRepo.flushOutbox('v1', 'u1', 'u1:inc-1');
    expect(second.synced).toEqual(['rep-photo-1']);
    expect(second.failed).toEqual([]);

    // Also verify permanent 422 rejection stays deferred (no infinite backoff loop)
    const dbPerm = createMemoryDearDatabase();
    const fetch422 = vi.fn(async () => new Response(JSON.stringify({ detail: 'Invalid MIME' }), { status: 422 }));
    const client422 = createApiClient({ baseUrl: '', fetchImpl: fetch422 as typeof fetch, getToken: () => 'tok' });
    const media422 = createApiMediaRepo(client422, () => 'inc-1', dbPerm);
    const field422 = createApiFieldReportRepo(client422, () => 'inc-1', { db: dbPerm, mediaRepo: media422 });
    await media422.putBlob(
      {
        id: 'bad-media-1',
        incidentVersion: 'v1',
        ownerId: 'u1',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: 4,
        originalSha256: 'a'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
    );
    expect(
      await field422.enqueueReport({
        id: 'rep-bad-1',
        idempotencyKey: 'idem-bad-1',
        incidentVersion: 'v1',
        ownerId: 'u1',
        sessionId: 'u1:inc-1',
        createdAt: '2026-09-12T08:00:00Z',
        mediaIds: ['bad-media-1'],
        record: {
          id: 'rep-bad-1',
          name: 'Bad photo',
          role: 'reference',
          visible: true,
          source: { name: 'App', format: 'GeoJSON', importedAt: '2026-09-12T08:00:00Z' },
          feature: {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [104.04, 21.74] },
            properties: {
              dearObservation: {
                schema: 'field-observation/v1',
                kind: 'road-damage',
                observedAt: '2026-09-12T08:00:00Z',
                note: 'Bad photo',
                photos: []
              },
              dearSubmission: {
                schema: 'field-submission/v1',
                authorId: 'u1',
                authorName: 'Resident',
                role: 'resident',
                locationSource: 'device',
                submittedAt: '2026-09-12T08:00:00Z'
              }
            }
          }
        }
      })
    ).toBe('queued');
    const permRes = await field422.flushOutbox('v1', 'u1', 'u1:inc-1');
    expect(permRes.failed).toEqual([]);
    expect(permRes.deferred).toContain('rep-bad-1');
    expect(computeOutboxRetryDelayMs(permRes)).toBeNull();
  });

  it('BE-02 & BE-03: opsRepo.work clamps legacy >1000-char notes and preserves older task completion via /work-events/latest when total > 500', async () => {
    const oldTask: ResponseWork = {
      id: 'task:old-done',
      signature: 'sig:old-done',
      title: ['Nhiệm vụ cũ', 'Old task'],
      action: ['Kiểm tra', 'Check'],
      subject: ['Điểm cũ', 'Old site'],
      completion: ['Xong', 'Done'],
      reason: ['Cũ', 'Old'],
      objectId: 'task:old-done',
      priority: 1,
      kind: 'access'
    };
    const recent500 = Array.from({ length: 500 }, (_, i) => ({
      id: `we-recent-${i}`,
      incidentId: 'inc-1',
      taskKey: `other:${i % 20}`,
      status: 'done',
      note: i === 0 ? 'n'.repeat(1500) : `note-${i}`,
      ownerId: 'u1',
      ownerName: i === 0 ? 'o'.repeat(140) : 'Coord',
      signature: `sig:${i % 20}`,
      objectId: `other:${i % 20}`,
      title: ['T', 'T'],
      createdAt: `2026-09-12T01:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`
    }));
    const oldDoneRow = {
      id: 'we-old-1',
      incidentId: 'inc-1',
      taskKey: oldTask.id,
      status: 'done',
      note: 'Completed long ago',
      ownerId: 'u1',
      ownerName: 'Coord Old',
      signature: oldTask.signature,
      objectId: oldTask.objectId,
      title: oldTask.title,
      createdAt: '2026-09-12T00:00:01Z'
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/work-events/latest')) {
        return new Response(JSON.stringify({ items: [oldDoneRow, recent500[499]], totalTasks: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: recent500, total: 505, limit: 500, offset: 0 }), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');
    const store = ops.work('v1', (t) => restoreWork(JSON.parse(t)));
    const unsub = store.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 25));

    // Legacy 1500-char note & 140-char owner did not crash restoreWork (error === false)
    expect(store.snapshot().error).toBe(false);
    expect(store.snapshot().value.length).toBeLessThanOrEqual(500);
    // Older completed task evicted from latest-500 window is preserved via /work-events/latest merge!
    const st = workState(oldTask, store.snapshot().value);
    expect(st.status).toBe('done');
    expect(st.changed).toBe(false);
    expect(st.owner).toBe('Coord Old');
    unsub();
  });

  it('R-02: mergeLatestIntoWindow preserves all 500 distinct tasks when remainingSlots === 0 (no .slice(-0) eviction)', () => {
    const all501 = Array.from({ length: 501 }, (_, i) => {
      const taskIdx = i === 500 ? 0 : i; // 500 distinct tasks (0..499), task 0 updated again at index 500
      return {
        id: `we-${i}`,
        incidentId: 'inc-1',
        taskKey: `task-${taskIdx}`,
        status: 'done' as const,
        note: `done-${i}`,
        ownerId: 'u1',
        createdAt: `2026-09-12T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`
      };
    });
    const recent500 = all501.slice(-500);
    // Latest per distinct task: task-1..task-499 from indices 1..499 plus task-0 from index 500 = 500 rows
    const latest500 = all501.slice(1);
    const merged = mergeLatestIntoWindow(recent500, latest500, 500);
    expect(merged).toHaveLength(500);
    const uniqueTasks = new Set(merged.map((r) => r.taskKey));
    expect(uniqueTasks.size).toBe(500);
    expect(uniqueTasks.has('task-0')).toBe(true);
    expect(uniqueTasks.has('task-1')).toBe(true);
    expect(uniqueTasks.has('task-499')).toBe(true);
  });

  it('R-03: opsRepo.work().reload() does not emit stale Incident A rows when /latest is aborted on incident switch', async () => {
    let activeIncident: string | null = 'inc-A';
    let rejectLatest!: (err: unknown) => void;
    let resolveLatestStart!: () => void;
    const latestStarted = new Promise<void>((resolve) => {
      resolveLatestStart = resolve;
    });

    const rowsA = Array.from({ length: 500 }, (_, i) => ({
      id: `we-a-${i}`,
      incidentId: 'inc-A',
      taskKey: `task-a-${i}`,
      status: 'done',
      note: 'Incident A',
      ownerId: 'u1',
      createdAt: `2026-09-12T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`
    }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/inc-A/work-events/latest')) {
        resolveLatestStart();
        return await new Promise<Response>((_resolve, reject) => {
          rejectLatest = reject;
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      if (url.includes('/inc-A/work-events')) {
        return new Response(JSON.stringify({ items: rowsA, total: 505, limit: 500, offset: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [], total: 0, limit: 500, offset: 0 }), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => activeIncident);
    const store = ops.work('v1', (t) => restoreWork(JSON.parse(t)));
    const unsub = store.subscribe(() => {});

    await latestStarted;
    // Switch incident and reset while /inc-A/work-events/latest is in flight (aborting it)
    activeIncident = 'inc-B';
    ops.reset?.();
    rejectLatest(new DOMException('Aborted', 'AbortError'));
    await new Promise((r) => setTimeout(r, 20));

    // Store MUST remain empty (reset state), NEVER populated with Incident A rows!
    expect(store.snapshot().value).toEqual([]);
    expect(store.snapshot().error).toBe(false);
    unsub();
  });

  it('R-05: mergeLatestIntoWindow preserves microsecond order and backend seq tie-breaker within the same millisecond', () => {
    const row0 = {
      id: 'we-micro-0',
      incidentId: 'inc-1',
      taskKey: 'task-micro',
      status: 'in-progress' as const,
      note: 'Started',
      ownerId: 'u1',
      createdAt: '2026-12-29T00:00:00.000001Z'
    };
    const row1 = {
      id: 'we-micro-1',
      incidentId: 'inc-1',
      taskKey: 'task-micro',
      status: 'done' as const,
      note: 'Finished',
      ownerId: 'u1',
      createdAt: '2026-12-29T00:00:00.000002Z'
    };

    // Merging recent=[row0, row1] with latest=[row1] previously put pinned row1 BEFORE extra row0!
    const merged = mergeLatestIntoWindow([row0, row1], [row1], 500);
    expect(merged.map((r) => r.id)).toEqual(['we-micro-0', 'we-micro-1']);

    // Even when server/fixture returns rows newest-first in the exact same millisecond
    const mergedFromDesc = mergeLatestIntoWindow([row1, row0], [row1], 500);
    expect(mergedFromDesc.map((r) => r.id)).toEqual(['we-micro-0', 'we-micro-1']);

    // Identical timestamps broken by monotonic backend seq
    const sameTs0 = { ...row0, id: 'we-seq-0', createdAt: '2026-12-29T00:00:00.000000Z', seq: 10 };
    const sameTs1 = { ...row1, id: 'we-seq-1', createdAt: '2026-12-29T00:00:00.000000Z', seq: 11 };
    const mergedBySeq = mergeLatestIntoWindow([sameTs1, sameTs0], [sameTs1], 500);
    expect(mergedBySeq.map((r) => r.id)).toEqual(['we-seq-0', 'we-seq-1']);
  });

  it('R-04: opsRepo separates unbounded workLatest per task from the 500-event recent history window (501+ distinct tasks)', async () => {
    const all501 = Array.from({ length: 501 }, (_, i) => ({
      id: `we-d-${i}`,
      incidentId: 'inc-1',
      taskKey: `road:R-${i}`,
      status: 'done' as const,
      note: `Verified road ${i}`,
      ownerId: 'u1',
      ownerName: 'Coord',
      signature: `sha256:${String(i).padStart(64, '0')}`,
      objectId: `road:R-${i}`,
      title: [`Đường ${i}`, `Road ${i}`] as [string, string],
      createdAt: `2026-09-12T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
      seq: i + 1
    }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/work-events/latest')) {
        return new Response(JSON.stringify({ items: all501, totalTasks: 501 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: all501.slice(-500), total: 501, limit: 500, offset: 0 }), {
        status: 200
      });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const ops = createApiOpsRepo(client, () => 'inc-1');

    // Separate latest-by-task store MUST exist on API opsRepo and keep ALL 501 distinct tasks
    expect(typeof ops.workLatest).toBe('function');
    const historyStore = ops.work('v1', (t) => restoreWork(JSON.parse(t)));
    const latestStore = ops.workLatest!('v1');
    const unsub1 = historyStore.subscribe(() => {});
    const unsub2 = latestStore.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 25));

    expect(historyStore.snapshot().error).toBe(false);
    expect(historyStore.snapshot().value).toHaveLength(500);
    const latestMap = latestStore.snapshot().value;
    expect(Object.keys(latestMap)).toHaveLength(501);
    expect(latestMap['road:R-0']?.status).toBe('done');
    expect(latestMap['road:R-500']?.status).toBe('done');

    const firstTask: ResponseWork = {
      id: 'road:R-0',
      signature: all501[0].signature,
      title: all501[0].title,
      action: ['Xác minh', 'Verify'],
      subject: ['Đường 0', 'Road 0'],
      completion: ['Xong', 'Done'],
      reason: ['Lý do', 'Reason'],
      objectId: 'road:R-0',
      priority: 1,
      kind: 'access'
    };
    expect(workState(firstTask, historyStore.snapshot().value, latestMap)).toMatchObject({
      status: 'done',
      changed: false,
      note: 'Verified road 0'
    });

    // useResponseWork exposes unbounded latestByTask in API mode alongside the 500-event history
    const repos: WorkspaceRepositories = {
      connection: {
        mode: 'api',
        status: () => 'online',
        sessionId: () => 'u1:inc-1',
        subscribe: () => () => {}
      },
      ops,
      publicAlerts: {
        snapshot: () => ({ summary: null, online: true }),
        subscribe: () => () => {},
        refresh: async () => null
      }
    };
    let hook!: ReturnType<typeof useResponseWork>;
    function Probe() {
      hook = useResponseWork('v1');
      return null;
    }
    renderToStaticMarkup(createElement(RepositoryProvider, { repositories: repos, children: createElement(Probe) }));
    expect(Object.keys(hook.latestByTask)).toHaveLength(501);
    expect(workState(firstTask, hook.entries, hook.latestByTask).status).toBe('done');

    // ops.reset() clears both historyStore and latestStore cleanly
    ops.reset?.();
    expect(historyStore.snapshot().value).toEqual([]);
    expect(latestStore.snapshot().value).toEqual({});

    unsub1();
    unsub2();
  });

  it('R-06: gisRepo.read forwards AbortSignal so superseded GIS loads can be cancelled cleanly', async () => {
    let seenSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const repo = createApiGisRepo(client, () => 'inc-1');
    const controller = new AbortController();
    await (repo.read as (signal?: AbortSignal) => Promise<unknown>)(controller.signal);
    expect(seenSignal).toBe(controller.signal);
  });

  it('BE-04-02: outbox persists local->server mediaId mapping across page reloads so SOS retry reuses original server mediaId without 409 idempotency_mismatch', async () => {
    const db = createMemoryDearDatabase();
    const photoBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' });

    let uploadCalls = 0;
    let savedPayloadKey: string | null = null;
    let savedMediaIds: string[] | null = null;
    let dropFirstPostResponse = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/presign')) {
        uploadCalls += 1;
        return new Response(
          JSON.stringify({
            mediaId: `med-srv-${uploadCalls}`,
            uploadUrl: `/api/v1/media/upload/tok-${uploadCalls}`,
            expiresAt: '2026-09-12T09:00:00Z'
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/v1/media/upload/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/complete')) {
        const mediaId = url.split('/media/')[1].split('/complete')[0];
        return new Response(
          JSON.stringify({
            mediaId,
            verificationStatus: 'verified',
            byteLength: photoBlob.size,
            sha256: 'a'.repeat(64)
          }),
          { status: 200 }
        );
      }
      if (url.includes('/submissions') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { idempotencyKey: string; mediaIds: string[] };
        if (savedPayloadKey === null) {
          savedPayloadKey = body.idempotencyKey;
          savedMediaIds = body.mediaIds;
          if (dropFirstPostResponse) {
            dropFirstPostResponse = false;
            throw new TypeError('Network dropped after server committed');
          }
          return new Response(JSON.stringify({ id: 'sub-1' }), { status: 201 });
        }
        if (
          body.idempotencyKey === savedPayloadKey &&
          JSON.stringify(body.mediaIds) === JSON.stringify(savedMediaIds)
        ) {
          return new Response(JSON.stringify({ id: 'sub-1' }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 'idempotency_mismatch', detail: 'Mismatch' }), { status: 409 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo1 = createApiMediaRepo(client, () => 'inc-1', db);
    await mediaRepo1.putBlob(
      {
        id: 'local-photo-1',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: photoBlob.size,
        originalSha256: 'a'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      photoBlob
    );
    const reports1 = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo: mediaRepo1 });

    const sosRecord: GeometryRecord = {
      id: 'sos-1',
      name: 'SOS',
      role: 'reference',
      visible: true,
      source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [104.04, 21.74] },
        properties: {
          dearObservation: {
            schema: 'field-observation/v1',
            kind: 'help',
            note: 'Need help',
            observedAt: '2026-09-12T08:00:00Z'
          },
          dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
        }
      }
    };

    expect(
      await reports1.enqueueReport({
        id: 'out-sos-1',
        idempotencyKey: 'idem-sos-reload-1',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        sessionId: 'sess-1',
        createdAt: '2026-09-12T08:00:00Z',
        record: sosRecord,
        mediaIds: ['local-photo-1']
      })
    ).toBe('queued');

    // Attempt 1: uploads photo -> med-srv-1, POST commits on server, network drops response
    const first = await reports1.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(first.failed).toEqual(['out-sos-1']);
    expect(uploadCalls).toBe(1);

    // Simulate full page reload: brand-new repo instances sharing only IndexedDB (`db`)
    const mediaRepo2 = createApiMediaRepo(client, () => 'inc-1', db);
    const reports2 = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo: mediaRepo2 });

    // Attempt 2 after reload: MUST reuse persisted med-srv-1 without re-uploading and get 200 idempotent sync!
    const second = await reports2.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(uploadCalls).toBe(1);
    expect(second.synced).toEqual(['out-sos-1']);
    expect(second.failed).toEqual([]);
  });

  it('BE-04-01 & BE-04-03: signalsStore refreshes on submission.updated SSE and permanent 422 media rejection surfaces as failed', async () => {
    const eventListeners = new Set<(event: RealtimeEvent) => void>();
    const streamStub: ApiEventStream = {
      status: () => 'online',
      cursor: () => 0,
      lastSyncedAt: () => Date.now(),
      start: () => {},
      stop: () => {},
      reset: () => {},
      restart: () => {},
      subscribeStatus: () => () => {},
      subscribeEvents: (fn) => {
        eventListeners.add(fn);
        return () => {
          eventListeners.delete(fn);
        };
      }
    };

    let fetchCount = 0;
    const db = createMemoryDearDatabase();
    const badBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/flac' });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/media/presign')) {
        return new Response(JSON.stringify({ detail: 'Unsupported MIME' }), { status: 422 });
      }
      if (url.includes('/submissions')) {
        fetchCount += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    await mediaRepo.putBlob(
      {
        id: 'bad-audio-1',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'voice',
        mime: 'audio/flac',
        byteLength: badBlob.size,
        originalSha256: 'b'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      badBlob
    );
    const reports = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo, eventStream: streamStub });

    const signals = reports.signalsStore('v1', (t) => JSON.parse(t));
    const unsub = signals.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCount).toBe(1);

    // Emit submission.updated SSE -> must trigger refresh!
    for (const fn of eventListeners) {
      fn({
        id: '2',
        cursor: 2,
        type: 'submission.updated',
        data: { submissionId: 'sub-1', version: 2 },
        receivedAt: Date.now()
      });
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCount).toBe(2);

    // Unsupported MIME (audio/flac) is refused BEFORE entering the outbox!
    const badMimeEnqueue = await reports.enqueueReport({
      id: 'out-bad-audio',
      idempotencyKey: 'idem-bad-audio',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:00Z',
      record: {
        id: 'rep-bad-audio',
        name: 'Voice note',
        role: 'reference',
        visible: true,
        source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.04, 21.74] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'survey',
              note: 'Audio',
              observedAt: '2026-09-12T08:00:00Z'
            },
            dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
          }
        }
      },
      mediaIds: ['bad-audio-1']
    });
    expect(badMimeEnqueue).toBe('refused');

    // Supported WAV MIME enters outbox; if backend still rejects 422, surfaces in rejected & marks outbox failed without infinite retry
    const wavBlob = new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'audio/wav' });
    await mediaRepo.putBlob(
      {
        id: 'wav-audio-1',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'voice',
        mime: 'audio/wav',
        byteLength: wavBlob.size,
        originalSha256: 'c'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      wavBlob
    );
    expect(
      await reports.enqueueReport({
        id: 'out-wav-audio',
        idempotencyKey: 'idem-wav-audio',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        sessionId: 'sess-1',
        createdAt: '2026-09-12T08:00:00Z',
        record: {
          id: 'rep-wav-audio',
          name: 'WAV note',
          role: 'reference',
          visible: true,
          source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
          feature: {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [104.04, 21.74] },
            properties: {
              dearObservation: {
                schema: 'field-observation/v1',
                kind: 'survey',
                note: 'WAV',
                observedAt: '2026-09-12T08:00:00Z'
              },
              dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
            }
          }
        },
        mediaIds: ['wav-audio-1']
      })
    ).toBe('queued');
    const res = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(res.rejected).toContain('out-wav-audio');
    expect(res.failed).toEqual([]);
    expect(computeOutboxRetryDelayMs(res)).toBeNull();
    const listed = await reports.listOutbox('v1', 'usr-res');
    expect(listed.find((i) => i.id === 'out-wav-audio')?.lastError).toBe('media-rejected');
    unsub();
  });

  it('R2-06: minimal SOS with transient 503 media failure schedules backoff retry and attaches photo upon recovery; 422 surfaces rejected without retry', async () => {
    const db = createMemoryDearDatabase();
    const photoBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' });
    let mediaStatus = 503;
    const attachedServerIds: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/presign')) {
        if (mediaStatus !== 201) {
          return new Response(JSON.stringify({ detail: 'Transient outage' }), { status: mediaStatus });
        }
        return new Response(
          JSON.stringify({
            mediaId: 'med-rec-1',
            uploadUrl: '/api/v1/media/upload/tok-rec',
            expiresAt: '2026-09-12T09:00:00Z'
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/v1/media/upload/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/complete')) {
        return new Response(
          JSON.stringify({
            mediaId: 'med-rec-1',
            verificationStatus: 'verified',
            byteLength: photoBlob.size,
            sha256: 'a'.repeat(64)
          }),
          { status: 200 }
        );
      }
      if (url.includes('/submissions/sub-sos-1/media') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { mediaId: string };
        attachedServerIds.push(body.mediaId);
        return new Response(
          JSON.stringify({ submissionId: 'sub-sos-1', mediaId: body.mediaId, attached: true, version: 2 }),
          { status: 201 }
        );
      }
      if (url.includes('/submissions') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'sub-sos-1' }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    await mediaRepo.putBlob(
      {
        id: 'sos-photo-503',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: photoBlob.size,
        originalSha256: 'a'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      photoBlob
    );
    const reports = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo });
    await reports.enqueueReport({
      id: 'out-sos-503',
      idempotencyKey: 'idem-sos-503',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:00Z',
      record: {
        id: 'sos-503',
        name: 'SOS',
        role: 'reference',
        visible: true,
        source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.04, 21.74] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'help',
              note: 'Urgent',
              observedAt: '2026-09-12T08:00:00Z'
            },
            dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
          }
        }
      },
      mediaIds: ['sos-photo-503']
    });

    // Attempt 1: SOS submits minimally (synced), photo gets 503 -> MUST schedule retry backoff (NOT null)!
    const first = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(first.synced).toContain('out-sos-503');
    expect(computeOutboxRetryDelayMs(first)).not.toBeNull();

    // Recovery: media returns 201 -> flush attaches photo cleanly and drains outbox
    mediaStatus = 201;
    const second = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(second.synced).toContain('out-sos-503');
    expect(attachedServerIds).toEqual(['med-rec-1']);
    expect(await reports.listOutbox('v1', 'usr-res')).toEqual([]);
  });

  it('R2-07 & R2-08: serverMediaIds is first-writer-wins across tabs and permanently rejected 422 media is never re-uploaded', async () => {
    const db = createMemoryDearDatabase();
    const outbox = createLocalOutbox({ db });
    const record: GeometryRecord = {
      id: 'rep-r207',
      name: 'Report',
      role: 'reference',
      visible: true,
      source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [104.04, 21.74] },
        properties: {
          dearObservation: {
            schema: 'field-observation/v1',
            kind: 'survey',
            note: 'Slide',
            observedAt: '2026-09-12T08:00:00Z'
          },
          dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
        }
      }
    };
    await outbox.enqueue({
      id: 'out-r207',
      idempotencyKey: 'idem-r207',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:00Z',
      record,
      mediaIds: ['p-1']
    });
    await outbox.recordServerMediaId('out-r207', 'p-1', 'med-first');
    await outbox.recordServerMediaId('out-r207', 'p-1', 'med-second-overwrite');
    const items = await outbox.list('v1', 'usr-res');
    expect(items[0]?.serverMediaIds?.['p-1']).toBe('med-first');

    // R2-08: 422 rejected media must NOT be re-uploaded on a second flushOutbox() call
    const db2 = createMemoryDearDatabase();
    let presignCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/media/presign')) {
        presignCalls += 1;
        return new Response(JSON.stringify({ detail: 'Invalid media' }), { status: 422 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db2);
    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    await mediaRepo.putBlob(
      {
        id: 'p-422',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: pngBlob.size,
        originalSha256: 'd'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      pngBlob
    );
    const reports = createApiFieldReportRepo(client, () => 'inc-1', { db: db2, mediaRepo });
    await reports.enqueueReport({
      id: 'out-422-once',
      idempotencyKey: 'idem-422-once',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:00Z',
      record,
      mediaIds: ['p-422']
    });

    const f1 = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(f1.rejected).toContain('out-422-once');
    expect(presignCalls).toBe(1);

    // Second flush MUST skip the permanently rejected media (0 extra uploads!)
    const f2 = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(presignCalls).toBe(1);
    expect(f2.rejected).toContain('out-422-once');
  });

  it('R2-review: multi-photo SOS (503 + 422) does not re-POST or wipe attachedMediaIds after terminal rejection, and prepareMedia throw releases lease', async () => {
    const db = createMemoryDearDatabase();
    let photoAStatus = 503;
    let postSubmissionsCalls = 0;
    let attachCalls = 0;
    let photoBPresignCalls = 0;
    const pngBlobA = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    const pngBlobB = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
      type: 'image/png'
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/media/presign')) {
        const body = JSON.parse(String(init?.body)) as { byteLength?: number };
        if (body.byteLength === pngBlobB.size) {
          photoBPresignCalls += 1;
          return new Response(JSON.stringify({ detail: 'Invalid media B' }), { status: 422 });
        }
        if (photoAStatus === 503) {
          return new Response(JSON.stringify({ detail: 'Temp outage' }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            mediaId: 'med-A-1',
            uploadUrl: '/api/v1/media/upload/tok-A',
            expiresAt: '2026-09-12T09:00:00Z'
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/v1/media/upload/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/complete')) {
        return new Response(
          JSON.stringify({
            mediaId: 'med-A-1',
            verificationStatus: 'verified',
            byteLength: pngBlobA.size,
            sha256: 'a'.repeat(64)
          }),
          { status: 200 }
        );
      }
      if (url.includes('/submissions/sub-multi-1/media') && init?.method === 'POST') {
        attachCalls += 1;
        return new Response(
          JSON.stringify({ submissionId: 'sub-multi-1', mediaId: 'med-A-1', attached: true, version: 2 }),
          { status: 201 }
        );
      }
      if (url.includes('/submissions') && init?.method === 'POST') {
        postSubmissionsCalls += 1;
        return new Response(JSON.stringify({ id: 'sub-multi-1' }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const client = createApiClient({ baseUrl: '', fetchImpl: fetchMock as typeof fetch, getToken: () => 'tok' });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    await mediaRepo.putBlob(
      {
        id: 'photo-A',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: pngBlobA.size,
        originalSha256: 'a'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      pngBlobA
    );
    await mediaRepo.putBlob(
      {
        id: 'photo-B',
        incidentVersion: 'v1',
        ownerId: 'usr-res',
        mediaType: 'photo',
        mime: 'image/png',
        byteLength: pngBlobB.size,
        originalSha256: 'b'.repeat(64),
        verificationStatus: 'pending',
        createdAt: '2026-09-12T08:00:00Z'
      },
      pngBlobB
    );

    const reports = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo });
    await reports.enqueueReport({
      id: 'out-multi-sos',
      idempotencyKey: 'idem-multi-sos',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:00Z',
      record: {
        id: 'sos-multi',
        name: 'SOS',
        role: 'reference',
        visible: true,
        source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.04, 21.74] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'help',
              note: 'Urgent',
              observedAt: '2026-09-12T08:00:00Z'
            },
            dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
          }
        }
      },
      mediaIds: ['photo-A', 'photo-B']
    });

    // Flush 1: SOS text succeeds (1 POST), photo-A 503 (mediaRetryPending), photo-B 422 (rejected)
    const f1 = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(postSubmissionsCalls).toBe(1);
    expect(f1.synced).toContain('out-multi-sos');
    expect(f1.mediaRetryPending).toContain('out-multi-sos');
    expect(f1.rejected).toContain('out-multi-sos');

    // Flush 2: photo-A recovers (201 -> attached), photo-B skipped -> terminal failed / media-rejected
    photoAStatus = 201;
    const f2 = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(postSubmissionsCalls).toBe(1);
    expect(attachCalls).toBe(1);
    expect(photoBPresignCalls).toBe(1);
    expect(f2.rejected).toContain('out-multi-sos');

    // Flush 3: MUST NOT re-POST, MUST NOT re-attach photo-A, MUST NOT wipe attachedMediaIds!
    const f3 = await reports.flushOutbox('v1', 'usr-res', 'sess-1');
    expect(postSubmissionsCalls).toBe(1);
    expect(attachCalls).toBe(1);
    expect(photoBPresignCalls).toBe(1);
    expect(f3.rejected).toContain('out-multi-sos');
    const remaining = await reports.listOutbox('v1', 'usr-res');
    expect(remaining[0]?.status).toBe('failed');
    expect(remaining[0]?.attachedMediaIds).toEqual(['photo-A']);

    // prepareMedia throw must release lease cleanly and allow subsequent items to flush
    const db2 = createMemoryDearDatabase();
    const outbox2 = createLocalOutbox({ db: db2 });
    const makeRec = (id: string): GeometryRecord => ({
      id,
      name: id,
      role: 'reference',
      visible: true,
      source: { name: 'Resident', format: 'coordinate', importedAt: '2026-09-12T08:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [104.04, 21.74] },
        properties: {
          dearObservation: {
            schema: 'field-observation/v1',
            kind: 'survey',
            note: 'N',
            observedAt: '2026-09-12T08:00:00Z'
          },
          dearSubmission: { authorId: 'usr-res', locationSource: 'device' }
        }
      }
    });
    await outbox2.enqueue({
      id: 'item-1',
      idempotencyKey: 'k-1',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:01Z',
      record: makeRec('item-1'),
      mediaIds: ['m-1']
    });
    await outbox2.enqueue({
      id: 'item-2',
      idempotencyKey: 'k-2',
      incidentVersion: 'v1',
      ownerId: 'usr-res',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T08:00:02Z',
      record: makeRec('item-2')
    });
    const res2 = await outbox2.flush(
      'v1',
      'usr-res',
      'sess-1',
      { send: async () => ({ status: 'saved', serverId: 's-2' }) },
      {
        prepareMedia: async (item) => {
          if (item.id === 'item-1') throw new Error('IDB boom');
          return {
            verifiedLocalIds: new Set(),
            transientFailedLocalIds: new Set(),
            permanentRejectedLocalIds: new Set()
          };
        }
      }
    );
    expect(res2.failed).toContain('item-1');
    expect(res2.synced).toContain('item-2');
    const afterThrow = await outbox2.list('v1', 'usr-res');
    expect(afterThrow[0]?.status).toBe('queued');
  });
});
