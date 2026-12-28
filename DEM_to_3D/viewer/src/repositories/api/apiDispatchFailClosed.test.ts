import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRepositoryMode } from '../../app/RepositoryProvider';
import { resolveWorkspaceSurface } from '../../app/shells/resolveWorkspaceSurface';
import { ApiSignIn } from '../../features/access/ApiSignIn';
import type { AuthRepo, AuthSnapshot } from '../contracts';
import type { IssueDispatchV2Input } from '../contracts/ops';
import { createApiClient } from './apiClient';
import { createApiEventStream, type RealtimeEvent } from './eventStream';
import { createApiOpsRepo } from './opsRepo';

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
});
