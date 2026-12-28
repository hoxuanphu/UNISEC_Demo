import { afterEach, describe, expect, it, vi } from 'vitest';
import manifestJson from '../../../public/scenarios/che-tao/v0.3/manifest.json';
import packetJson from '../../../public/scenarios/che-tao/v0.3/incident.json';
import { validateScenarioManifest } from '../../data/scenarioManifest';
import { validateWorkspaceConfiguration } from '../../data/workspaceConfiguration';
import type { GisDraftPublication, StoredMediaRecord } from '../contracts';
import { createMemoryDearDatabase } from '../local/database';
import { sha256Hex } from '../local/mediaStore';
import { createApiClient } from './apiClient';
import { createApiAuthRepo } from './authRepo';
import { createApiFieldReportRepo } from './fieldReportRepo';
import { createApiGisRepo } from './gisRepo';
import { createApiIncidentRepo } from './incidentRepo';
import { createApiLandslideRepo } from './landslideRepo';
import { createApiMediaRepo } from './mediaRepo';
import { createApiPublicAlertsRepo } from './publicAlertsRepo';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function spyLocalStorageSetItem() {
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

const apiManifestFixture = {
  ...structuredClone(manifestJson),
  terrain: {
    glb: { ...manifestJson.terrain.glb, url: '/api/v1/incidents/inc-1/assets/terrain/che_tao.glb' },
    grid: { ...manifestJson.terrain.grid, url: '/api/v1/incidents/inc-1/assets/terrain/che_tao.grid.bin' },
    metadata: { ...manifestJson.terrain.metadata, url: '/api/v1/incidents/inc-1/assets/terrain/che_tao.terrain.json' },
    image: { ...manifestJson.terrain.image, url: '/api/v1/incidents/inc-1/assets/terrain/che_tao.image.png' }
  },
  workspace: { ...manifestJson.workspace, url: '/api/v1/incidents/inc-1/assets/incident.json' },
  fieldData: { ...manifestJson.fieldData, url: '/api/v1/incidents/inc-1/assets/field/scars.kml' },
  analysisImagery: { ...manifestJson.analysisImagery, url: '/api/v1/incidents/inc-1/assets/imagery.json' },
  fieldPhotos: { ...manifestJson.fieldPhotos, url: '/api/v1/incidents/inc-1/assets/photos.json' },
  roadNetwork: { ...manifestJson.roadNetwork, url: '/api/v1/incidents/inc-1/assets/local-network.json' },
  terrainContext: [
    {
      glb: { ...manifestJson.terrainContext[0].glb, url: '/api/v1/incidents/inc-1/assets/terrain/ctx.glb' },
      grid: { ...manifestJson.terrainContext[0].grid, url: '/api/v1/incidents/inc-1/assets/terrain/ctx.grid.bin' },
      metadata: {
        ...manifestJson.terrainContext[0].metadata,
        url: '/api/v1/incidents/inc-1/assets/terrain/ctx.terrain.json'
      },
      image: { ...manifestJson.terrainContext[0].image, url: '/api/v1/incidents/inc-1/assets/terrain/ctx.image.png' }
    }
  ]
};

const metaFixture: StoredMediaRecord = {
  id: 'local-med-1',
  incidentVersion: 'che-tao-2026-09-12-v0.3',
  ownerId: 'usr-1',
  mediaType: 'photo',
  mime: 'image/png',
  byteLength: 3,
  originalSha256: '0'.repeat(64),
  verificationStatus: 'pending',
  createdAt: '2026-12-28T00:00:00Z'
};

const draftFixture: GisDraftPublication = {
  datasetVersion: 'che-tao-2026-09-12-v0.3',
  baseRecords: [],
  baseEdits: [],
  records: [
    {
      id: 'lyr-1',
      name: 'AOI',
      role: 'aoi',
      visible: true,
      source: { name: 'Field', format: 'GeoJSON', importedAt: '2026-12-28T00:00:00Z' },
      feature: {
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [104.04, 21.71],
              [104.05, 21.71],
              [104.05, 21.72],
              [104.04, 21.71]
            ]
          ]
        },
        properties: { name: 'AOI' }
      }
    }
  ],
  edits: []
};

describe('FE-T13 API repositories', () => {
  it('allows /api/v1/incidents/*/assets/* only when allowApiAssets is true and blocks traversal', () => {
    expect(() => validateScenarioManifest(apiManifestFixture)).toThrow();
    expect(validateScenarioManifest(apiManifestFixture, { allowApiAssets: true }).incidentId).toBe('INC-2026-0412');

    const traversal = structuredClone(apiManifestFixture);
    traversal.workspace.url = '/api/v1/incidents/inc-1/assets/../secret.json';
    expect(() => validateScenarioManifest(traversal, { allowApiAssets: true })).toThrow('workspace.url');

    const doubleSlash = structuredClone(apiManifestFixture);
    doubleSlash.workspace.url = '/api/v1/incidents/inc-1/assets//incident.json';
    expect(() => validateScenarioManifest(doubleSlash, { allowApiAssets: true })).toThrow('workspace.url');
  });

  it('validates API manifestUrl and optional apiBaseUrl only when dataSource is api', () => {
    expect(() =>
      validateWorkspaceConfiguration({
        dataSource: 'prepared',
        manifestUrl: '/api/v1/incidents/inc-1/manifest'
      })
    ).toThrow('manifest URL');

    expect(
      validateWorkspaceConfiguration({
        dataSource: 'api',
        apiBaseUrl: 'https://api.dear.example',
        manifestUrl: '/api/v1/incidents/inc-1/manifest'
      })
    ).toEqual({
      dataSource: 'api',
      offline: false,
      apiBaseUrl: 'https://api.dear.example',
      manifestUrl: '/api/v1/incidents/inc-1/manifest'
    });

    expect(() =>
      validateWorkspaceConfiguration({
        dataSource: 'api',
        apiBaseUrl: 'https://api.dear.example/../../bad',
        manifestUrl: '/api/v1/incidents/inc-1/manifest'
      })
    ).toThrow('apiBaseUrl');
  });

  it('executes single-flight refresh on concurrent 401 responses and injects Bearer token', async () => {
    let token = 'expired-tok';
    const seenAuth: Array<string | null> = [];
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization');
      seenAuth.push(auth);
      if (auth === 'Bearer expired-tok') {
        return new Response(JSON.stringify({ detail: 'expired' }), { status: 401 });
      }
      return new Response(JSON.stringify({ path: String(input) }), { status: 200 });
    });

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => token,
      refreshToken: async () => {
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        token = 'fresh-tok';
        return token;
      }
    });

    const [a, b] = await Promise.all([
      client.json<{ path: string }>('/api/v1/incidents/inc-1/landslides'),
      client.json<{ path: string }>('/api/v1/incidents/inc-1/gis-layers')
    ]);

    expect(refreshCalls).toBe(1);
    expect(a.path).toBe('/api/v1/incidents/inc-1/landslides');
    expect(b.path).toBe('/api/v1/incidents/inc-1/gis-layers');
    expect(seenAuth).toEqual(['Bearer expired-tok', 'Bearer expired-tok', 'Bearer fresh-tok', 'Bearer fresh-tok']);
  });

  it('manages auth login, register, joinInvite, selectIncident and logout cleanly', async () => {
    const authUser = {
      id: 'usr-1',
      email: 'coord@dear.local',
      fullName: 'Coordinator',
      isAdmin: false,
      memberships: [{ incidentId: 'inc-1', incidentCode: 'INC-1', role: 'coordinator' as const }],
      teamIds: []
    };
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/v1/auth/login') {
        return new Response(
          JSON.stringify({
            accessToken: 'acc-1',
            refreshToken: 'ref-1',
            tokenType: 'bearer',
            expiresAt: '2026-12-28T13:00:00Z',
            user: authUser
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/auth/register') {
        return new Response(
          JSON.stringify({
            accessToken: 'acc-2',
            refreshToken: 'ref-2',
            tokenType: 'bearer',
            expiresAt: '2026-12-28T13:00:00Z',
            user: { ...authUser, memberships: [] }
          }),
          { status: 201 }
        );
      }
      if (url === '/api/v1/incidents') {
        return new Response(
          JSON.stringify([
            {
              id: 'inc-1',
              code: 'INC-1',
              title: ['Su co 1', 'Incident 1'],
              defaultCrs: 'EPSG:32648',
              hazardRevision: 3,
              roles: ['coordinator'],
              latestDatasetVersion: 'v1'
            }
          ]),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents/join') {
        return new Response(JSON.stringify({ incidentId: 'inc-2', role: 'resident', alreadyMember: false }), {
          status: 200
        });
      }
      if (url === '/api/v1/auth/logout') {
        return new Response(JSON.stringify({ revoked: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
    });

    const auth = createApiAuthRepo({ baseUrl: '', fetchImpl: fetchMock as unknown as typeof fetch });
    const session = await auth.login('coord@dear.local', 'secret123');
    expect(session.activeIncidentId).toBe('inc-1');
    expect(auth.getAccessToken()).toBe('acc-1');
    expect(auth.snapshot().status).toBe('authenticated');

    auth.selectIncident('inc-9');
    expect(auth.snapshot().session?.activeIncidentId).toBe('inc-9');

    const joined = await auth.joinInvite('INVITE-XYZ');
    expect(joined).toEqual({ incidentId: 'inc-2', role: 'resident', alreadyMember: false });

    await auth.register({ email: 'new@dear.local', password: 'password123', fullName: 'Resident' });
    expect(auth.getAccessToken()).toBe('acc-2');

    await auth.logout();
    expect(auth.getAccessToken()).toBeNull();
    expect(auth.snapshot()).toEqual({ status: 'anonymous', session: null });
    expect(calls).toContain('POST /api/v1/auth/logout');
  });

  it('loads workspace packet, lists revisions and publishes revisions fail-closed', async () => {
    let publishStatus = 201;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/incidents/inc-1/workspace') {
        return new Response(JSON.stringify(packetJson), { status: 200 });
      }
      if (url === '/api/v1/incidents/inc-1/revisions') {
        return new Response(
          JSON.stringify([
            {
              id: 'rev-1',
              incidentId: 'inc-1',
              versionNo: 1,
              datasetVersion: 'v1',
              reviewStatus: 'published',
              snapshotAt: '2026-09-12T14:02:00+07:00',
              manifestHash: 'a'.repeat(64),
              manifestObjectKey: 'inc-1/manifest.json',
              hazardRevision: 2,
              publishedBy: 'usr-1',
              publishedAt: '2026-09-12T14:02:00Z'
            }
          ]),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents/inc-1/revisions/publish' && init?.method === 'POST') {
        return new Response(
          JSON.stringify(publishStatus === 201 ? { versionNo: 2 } : { code: 'stale_hazard_revision' }),
          { status: publishStatus }
        );
      }
      return new Response('', { status: 404 });
    });

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const repo = createApiIncidentRepo(client, () => 'inc-1');
    expect((await repo.load()).incident.id).toBe(packetJson.incident.id);
    expect(await repo.listRevisions()).toHaveLength(1);
    expect(await repo.publishRevision!(2)).toBe('saved');
    publishStatus = 409;
    expect(await repo.publishRevision!(1)).toBe('refused');
  });

  it('executes 3-step media presign -> PUT -> complete with SHA-256 and refuses unverified URL', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const expectedSha = await sha256Hex(blob);
    let presignBody: Record<string, unknown> | null = null;
    let putAuth: string | null = 'unset';
    let urlStatus = 409;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/media/presign' && init?.method === 'POST') {
        presignBody = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            mediaId: 'med-srv-1',
            uploadUrl: '/api/v1/media/upload/tok-abc',
            expiresAt: '2026-12-28T13:00:00Z'
          }),
          { status: 201 }
        );
      }
      if (url === '/api/v1/media/upload/tok-abc' && init?.method === 'PUT') {
        putAuth = new Headers(init.headers).get('Authorization');
        return new Response(JSON.stringify({ mediaId: 'med-srv-1', byteLength: 3, sha256: expectedSha }), {
          status: 200
        });
      }
      if (url === '/api/v1/media/med-srv-1/complete' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            mediaId: 'med-srv-1',
            verificationStatus: 'verified',
            byteLength: 3,
            sha256: expectedSha
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/media/med-srv-1/url') {
        return new Response(
          JSON.stringify(
            urlStatus === 409
              ? { code: 'media_not_verified', detail: 'pending' }
              : {
                  mediaId: 'med-srv-1',
                  url: '/api/v1/media/download/dl-tok',
                  expiresAt: '2026-12-28T13:00:00Z',
                  mime: 'image/png',
                  byteLength: 3
                }
          ),
          { status: urlStatus }
        );
      }
      return new Response('', { status: 404 });
    });

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const media = createApiMediaRepo(client, () => 'inc-1');
    const result = await media.uploadVerified(metaFixture, blob);
    expect(result).toEqual({ mediaId: 'med-srv-1', status: 'verified', byteLength: 3, sha256: expectedSha });
    expect(presignBody).toEqual({
      incidentId: 'inc-1',
      mediaType: 'photo',
      mime: 'image/png',
      byteLength: 3,
      sha256: expectedSha
    });
    expect(putAuth).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(media.getSignedDownloadUrl('med-srv-1')).rejects.toMatchObject({
      status: 409,
      code: 'media_not_verified'
    });
    urlStatus = 200;
    expect((await media.getSignedDownloadUrl('med-srv-1')).url).toBe('/api/v1/media/download/dl-tok');
  });

  it('queues idempotent field reports locally, flushes with server submission, and fails closed on 409 review', async () => {
    const db = createMemoryDearDatabase();
    const setItemSpy = spyLocalStorageSetItem();
    const submittedBodies: Array<Record<string, unknown>> = [];
    let reviewStatus = 409;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/incidents/inc-1/submissions' && init?.method === 'POST') {
        submittedBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 'sub-srv-1' }), { status: 201 });
      }
      if (url === '/api/v1/submissions/sub-srv-1/review' && init?.method === 'PATCH') {
        return new Response(
          JSON.stringify(reviewStatus === 409 ? { code: 'version_conflict' } : { id: 'sub-srv-1', version: 2 }),
          { status: reviewStatus }
        );
      }
      return new Response('', { status: 404 });
    });

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const repo = createApiFieldReportRepo(client, () => 'inc-1', { db });

    const queued = await repo.enqueueReport({
      id: 'rep-1',
      idempotencyKey: 'idem-rep-1',
      incidentVersion: 'che-tao-v1',
      ownerId: 'usr-1',
      sessionId: 'sess-1',
      createdAt: '2026-12-28T00:00:00Z',
      record: {
        id: 'rep-1',
        name: 'Road slip',
        role: 'reference',
        visible: true,
        source: { name: 'Field', format: 'coordinate', importedAt: '2026-12-28T00:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.041, 21.715] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'road-damage',
              note: 'Cracks across lane',
              observedAt: '2026-12-28T00:00:00Z',
              observer: 'usr-1',
              accuracyM: 8,
              status: 'unreviewed',
              updatedAt: '2026-12-28T00:00:00Z',
              photos: []
            },
            dearSubmission: {
              schema: 'field-submission/v1',
              authorId: 'usr-1',
              authorName: 'Resident',
              deviceId: 'dev-1',
              role: 'resident',
              homeCommunityId: 'CT',
              submittedAt: '2026-12-28T00:00:00Z',
              locationSource: 'device',
              review: { status: 'pending', note: '', reviewer: '', reviewedAt: '' }
            }
          }
        }
      }
    });
    expect(queued).toBe('queued');

    const summary = await repo.flushOutbox('che-tao-v1', 'usr-1', 'sess-1');
    expect(summary).toEqual({ synced: ['rep-1'], deferred: [], failed: [] });
    expect(submittedBodies[0]).toMatchObject({
      idempotencyKey: 'idem-rep-1',
      deviceId: 'dev-1',
      kind: 'road-damage',
      locationSource: 'device',
      accuracyM: 8,
      note: 'Cracks across lane',
      geom: { type: 'Point', coordinates: [104.041, 21.715] }
    });

    expect(await repo.reviewReport!('sub-srv-1', 'checked', 'confirmed', 0)).toBe('refused');
    expect(await repo.reviewReport!('sub-srv-1', 'checked', 'confirmed', 1)).toBe('refused');
    reviewStatus = 200;
    expect(await repo.reviewReport!('sub-srv-1', 'checked', 'confirmed', 1)).toBe('saved');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('returns conflict on 409 GIS publish and never writes to localStorage', async () => {
    const setItemSpy = spyLocalStorageSetItem();
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ code: 'version_conflict' }), { status: 409 })),
      getToken: () => 'tok'
    });
    const gis = createApiGisRepo(client, () => 'inc-1');
    expect(await gis.publishDraft(draftFixture)).toBe('conflict');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('enforces ifVersion on landslide remove, maps 409 conflict to refused, and never writes to localStorage', async () => {
    const setItemSpy = spyLocalStorageSetItem();
    const calls: Array<{ url: string; method: string }> = [];
    let deleteStatus = 409;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify(deleteStatus === 409 ? { code: 'version_conflict' } : { deleted: true }), {
          status: deleteStatus
        });
      }
      return new Response(JSON.stringify({ code: 'version_conflict' }), { status: 409 });
    });

    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const landslides = createApiLandslideRepo(client, () => 'inc-1');

    // Missing ifVersion must refuse without hitting the network.
    expect(await landslides.remove('v1', 'ls-1')).toBe('refused');
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await landslides.remove('v1', 'ls-1', 2)).toBe('refused');
    expect(calls[0]).toEqual({ url: '/api/v1/landslides/ls-1?ifVersion=2', method: 'DELETE' });

    deleteStatus = 200;
    expect(await landslides.remove('v1', 'ls-1', 3)).toBe('saved');
    expect(calls[1]).toEqual({ url: '/api/v1/landslides/ls-1?ifVersion=3', method: 'DELETE' });

    expect(
      await landslides.save(
        'v1',
        {
          id: 'ls-1',
          name: 'Slide A',
          role: 'reference',
          visible: true,
          source: { name: 'Field', format: 'drawing', importedAt: '2026-12-28T00:00:00Z' },
          feature: {
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [
                [
                  [104.04, 21.71],
                  [104.05, 21.71],
                  [104.05, 21.72],
                  [104.04, 21.71]
                ]
              ]
            },
            properties: {
              dearLandslideArea: {
                schema: 'landslide-area/v1',
                state: 'occurred',
                part: 'source',
                review: 'unreviewed',
                reviewer: '',
                reviewedAt: '',
                sources: ['field'],
                basis: 'Surveyed',
                observedAt: '',
                imageReference: '',
                imageResolutionM: null,
                boundaryAccuracyM: null,
                observationIds: [],
                networkVersion: 'v1',
                roadLinks: [],
                mappedAt: '2026-12-28T00:00:00Z',
                updatedAt: '2026-12-28T00:00:00Z'
              }
            }
          }
        },
        2
      )
    ).toBe('refused');
    expect(calls[2]).toEqual({ url: '/api/v1/landslides/ls-1', method: 'PATCH' });
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('reads PII-free public summary without auth token', async () => {
    let authHeader: string | null = 'unset';
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        authHeader = new Headers(init?.headers).get('Authorization');
        return new Response(
          JSON.stringify({
            incidentId: 'inc-1',
            code: 'INC-1',
            requests: 2,
            warnings: [{ kind: 'road-damage', latitude: 21.746, longitude: 104.041, reviewStatus: 'checked' }]
          }),
          { status: 200 }
        );
      }) as unknown as typeof fetch,
      getToken: () => 'should-not-be-sent'
    });
    const pub = createApiPublicAlertsRepo(client, () => 'inc-1');
    const summary = await pub.refresh();
    expect(authHeader).toBeNull();
    expect(summary).toEqual({
      requests: 2,
      warnings: [{ kind: 'road-damage', latitude: 21.746, longitude: 104.041 }]
    });
  });

  it('refuses GIS publishDraft when a base record is deleted without writing to localStorage', async () => {
    const setItemSpy = spyLocalStorageSetItem();
    const fetchMock = vi.fn();
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const gis = createApiGisRepo(client, () => 'inc-1');
    const result = await gis.publishDraft({
      ...draftFixture,
      baseRecords: draftFixture.records,
      records: []
    });
    expect(result).toBe('refused');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('refuses landslide save when any roadLink lacks valid finite chainage', async () => {
    const fetchMock = vi.fn();
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const landslides = createApiLandslideRepo(client, () => 'inc-1');
    const makeRecord = (roadLinks: Array<{ roadId: string; relation: 'affected'; fromM?: number; toM?: number }>) => ({
      id: 'ls-bad',
      name: 'Slide Bad',
      role: 'reference' as const,
      visible: true,
      source: { name: 'Field', format: 'drawing' as const, importedAt: '2026-12-28T00:00:00Z' },
      feature: {
        type: 'Feature' as const,
        geometry: {
          type: 'Polygon' as const,
          coordinates: [
            [
              [104.04, 21.71],
              [104.05, 21.71],
              [104.05, 21.72],
              [104.04, 21.71]
            ]
          ]
        },
        properties: {
          dearLandslideArea: {
            schema: 'landslide-area/v1',
            state: 'occurred',
            part: 'source',
            review: 'unreviewed',
            reviewer: '',
            reviewedAt: '',
            sources: ['field'],
            basis: 'Surveyed',
            observedAt: '',
            imageReference: '',
            imageResolutionM: null,
            boundaryAccuracyM: null,
            observationIds: [],
            networkVersion: 'v1',
            roadLinks,
            mappedAt: '2026-12-28T00:00:00Z',
            updatedAt: '2026-12-28T00:00:00Z'
          }
        }
      }
    });

    expect(await landslides.save('v1', makeRecord([{ roadId: 'E8', relation: 'affected' }]))).toBe('refused');
    expect(
      await landslides.save('v1', makeRecord([{ roadId: 'E8', relation: 'affected', fromM: 200, toM: 100 }]))
    ).toBe('refused');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('omits Authorization on logout when refreshToken is present and blocks stale refresh race', async () => {
    let resolveRefresh!: (res: Response) => void;
    let logoutAuthHeader: string | null = 'unset';
    let logoutBody: unknown = null;
    const authUser = {
      id: 'usr-1',
      email: 'coord@dear.local',
      fullName: 'Coordinator',
      isAdmin: false,
      memberships: [],
      teamIds: []
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/auth/login') {
        return new Response(
          JSON.stringify({
            accessToken: 'acc-old',
            refreshToken: 'ref-old',
            tokenType: 'bearer',
            expiresAt: '2026-12-28T13:00:00Z',
            user: authUser
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url === '/api/v1/auth/refresh') {
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      if (url === '/api/v1/auth/logout') {
        logoutAuthHeader = new Headers(init?.headers).get('Authorization');
        logoutBody = init?.body ? JSON.parse(String(init.body)) : null;
        return new Response(JSON.stringify({ revoked: true }), { status: 200 });
      }
      return new Response('', { status: 404 });
    });

    const auth = createApiAuthRepo({ baseUrl: '', fetchImpl: fetchMock as unknown as typeof fetch });
    await auth.login('coord@dear.local', 'secret123');

    const refreshPromise = auth.refresh();
    await auth.logout();
    expect(logoutAuthHeader).toBeNull();
    expect(logoutBody).toEqual({ refreshToken: 'ref-old' });
    expect(auth.snapshot()).toEqual({ status: 'anonymous', session: null });

    resolveRefresh(
      new Response(
        JSON.stringify({
          accessToken: 'acc-stale',
          refreshToken: 'ref-stale',
          tokenType: 'bearer',
          expiresAt: '2026-12-28T14:00:00Z',
          user: authUser
        }),
        { status: 200 }
      )
    );
    expect(await refreshPromise).toBeNull();
    expect(auth.getAccessToken()).toBeNull();
    expect(auth.snapshot()).toEqual({ status: 'anonymous', session: null });
  });

  it('posts only unseen edits on repeat gisRepo.saveEdits calls', async () => {
    const sentEditIds: string[][] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { scenarioEdits: Array<{ id: string }> };
      sentEditIds.push(body.scenarioEdits.map((e) => e.id));
      return new Response(JSON.stringify({ scenarioEdits: body.scenarioEdits }), { status: 201 });
    });
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const gis = createApiGisRepo(client, () => 'inc-1');
    const makeEdit = (id: string) => ({
      id,
      at: '2026-12-28T00:00:00Z',
      author: { id: 'usr-1', name: 'Coordinator' },
      target: { type: 'road' as const, id: 'E8', name: 'E8' },
      change: { kind: 'status' as const, from: 'open' as const, to: 'blocked' as const },
      note: id
    });
    const edit1 = makeEdit('edit-1');
    const edit2 = makeEdit('edit-2');

    await gis.saveEdits('v1', [edit1]);
    await gis.saveEdits('v1', [edit1, edit2]);
    await gis.saveEdits('v1', [edit1, edit2]);

    expect(sentEditIds).toEqual([['edit-1'], ['edit-2']]);
  });

  it('round-trips community submission locationCommunityId, extra props, and mutually exclusive observedLocalTime', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postedBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 'sub-comm-1' }), { status: 201 });
      }
      return new Response(
        JSON.stringify([
          {
            id: 'sub-comm-1',
            incidentId: 'inc-1',
            role: 'resident',
            kind: 'road-damage',
            locationSource: 'community',
            accuracyM: null,
            observedAt: '2026-12-28T01:00:00Z',
            observedLocalTime: '2026-12-28T08:00',
            submittedAt: '2026-12-28T01:05:00Z',
            note: 'x'.repeat(2100),
            geom: { type: 'Point', coordinates: [104.041, 21.715] },
            reviewStatus: 'pending',
            version: 1,
            authorId: 'usr-1',
            extra: {
              locationCommunityId: 'CT',
              dearRouteProposal: { roadId: 'E8', status: 'blocked' }
            }
          }
        ]),
        { status: 200 }
      );
    });

    const db = createMemoryDearDatabase();
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const repo = createApiFieldReportRepo(client, () => 'inc-1', { db });
    await repo.enqueueReport({
      id: 'rep-comm',
      idempotencyKey: 'idem-comm',
      incidentVersion: 'v1',
      ownerId: 'usr-1',
      sessionId: 'sess-1',
      createdAt: '2026-12-28T01:00:00Z',
      record: {
        id: 'rep-comm',
        name: 'Community slip',
        role: 'reference',
        visible: true,
        source: { name: 'Resident', format: 'coordinate', importedAt: '2026-12-28T01:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.041, 21.715] },
          properties: {
            dearRouteProposal: { roadId: 'E8', status: 'blocked' },
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'road-damage',
              note: 'Slip near village',
              observedAt: '',
              observedLocalTime: '2026-12-28T08:00',
              observer: 'usr-1',
              accuracyM: null,
              status: 'unreviewed',
              updatedAt: '2026-12-28T01:00:00Z',
              photos: []
            },
            dearSubmission: {
              schema: 'field-submission/v1',
              authorId: 'usr-1',
              authorName: 'Resident',
              role: 'resident',
              homeCommunityId: 'CT',
              submittedAt: '2026-12-28T01:00:00Z',
              locationSource: 'community',
              locationCommunityId: 'CT',
              review: { status: 'pending', note: '', reviewer: '', reviewedAt: '' }
            }
          }
        }
      }
    });
    await repo.flushOutbox('v1', 'usr-1', 'sess-1');
    expect(postedBodies[0]).toMatchObject({
      locationSource: 'community',
      observedAt: null,
      observedLocalTime: '2026-12-28T08:00',
      extra: {
        locationCommunityId: 'CT',
        dearRouteProposal: { roadId: 'E8', status: 'blocked' }
      }
    });

    const store = repo.signalsStore('v1', (text) => JSON.parse(text));
    const records = await new Promise<Array<{ feature: { properties: Record<string, unknown> } }>>((resolve) => {
      const unsub = store.subscribe(() => {
        const snap = store.snapshot();
        if (!snap.loading) {
          unsub();
          resolve(snap.value);
        }
      });
    });
    const obs = records[0].feature.properties.dearObservation as Record<string, unknown>;
    const sub = records[0].feature.properties.dearSubmission as Record<string, unknown>;
    expect(obs.observedAt).toBe('');
    expect(obs.observedLocalTime).toBe('2026-12-28T08:00');
    expect((obs.note as string).length).toBe(2000);
    expect(sub.locationCommunityId).toBe('CT');
    expect(records[0].feature.properties.dearRouteProposal).toEqual({ roadId: 'E8', status: 'blocked' });
  });

  it('uploads pending media once when submission flush fails and retries', async () => {
    const db = createMemoryDearDatabase();
    let submissionAttempt = 0;
    const sentMediaIds: string[][] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      submissionAttempt += 1;
      const body = JSON.parse(String(init?.body)) as { mediaIds: string[] };
      sentMediaIds.push(body.mediaIds);
      if (submissionAttempt === 1) return new Response(JSON.stringify({ detail: 'boom' }), { status: 503 });
      return new Response(JSON.stringify({ id: 'sub-retry-1' }), { status: 201 });
    });
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    const blob = new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' });
    await mediaRepo.putBlob(metaFixture, blob);
    const uploadSpy = vi.spyOn(mediaRepo, 'uploadVerified').mockResolvedValue({
      mediaId: 'med-srv-once',
      status: 'verified',
      byteLength: 3,
      sha256: await sha256Hex(blob)
    });

    const repo = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo });
    await repo.enqueueReport({
      id: 'rep-media',
      idempotencyKey: 'idem-media',
      incidentVersion: 'v1',
      ownerId: 'usr-1',
      sessionId: 'sess-1',
      createdAt: '2026-12-28T00:00:00Z',
      mediaIds: ['local-med-1'],
      record: {
        id: 'rep-media',
        name: 'Photo report',
        role: 'reference',
        visible: true,
        source: { name: 'Field', format: 'coordinate', importedAt: '2026-12-28T00:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.041, 21.715] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'road-damage',
              note: 'With photo',
              observedAt: '2026-12-28T00:00:00Z',
              observer: 'usr-1',
              accuracyM: 5,
              status: 'unreviewed',
              updatedAt: '2026-12-28T00:00:00Z',
              photos: []
            }
          }
        }
      }
    });

    expect((await repo.flushOutbox('v1', 'usr-1', 'sess-1')).failed).toEqual(['rep-media']);
    expect((await repo.flushOutbox('v1', 'usr-1', 'sess-1')).synced).toEqual(['rep-media']);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(sentMediaIds).toEqual([['med-srv-once'], ['med-srv-once']]);
  });

  it('resolves relative signed media download URLs against cross-origin baseUrl', async () => {
    const client = createApiClient({
      baseUrl: 'https://api.dear.example',
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              mediaId: 'med-srv-1',
              url: '/api/v1/media/download/dl-tok',
              expiresAt: '2026-12-28T13:00:00Z',
              mime: 'image/png',
              byteLength: 3
            }),
            { status: 200 }
          )
      ) as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const media = createApiMediaRepo(client, () => 'inc-1');
    expect((await media.getSignedDownloadUrl('med-srv-1')).url).toBe(
      'https://api.dear.example/api/v1/media/download/dl-tok'
    );
  });

  it('sends captured Bearer token on logout when refreshToken is absent while clearing session immediately', async () => {
    let seenAuth: string | null = null;
    let seenBody: unknown = null;
    let statusDuringLogout: string | null = null;
    const authUser = {
      id: 'usr-1',
      email: 'coord@dear.local',
      fullName: 'Coordinator',
      isAdmin: false,
      memberships: [],
      teamIds: []
    };
    const authBox: { current?: ReturnType<typeof createApiAuthRepo> } = {};
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/auth/login') {
        return new Response(
          JSON.stringify({
            accessToken: 'acc-only',
            tokenType: 'bearer',
            expiresAt: '2026-12-28T13:00:00Z',
            user: authUser
          }),
          { status: 200 }
        );
      }
      if (url === '/api/v1/incidents') return new Response(JSON.stringify([]), { status: 200 });
      if (url === '/api/v1/auth/logout') {
        statusDuringLogout = authBox.current!.snapshot().status;
        seenAuth = new Headers(init?.headers).get('Authorization');
        seenBody = init?.body ? JSON.parse(String(init.body)) : null;
        return new Response(JSON.stringify({ revoked: true }), { status: 200 });
      }
      return new Response('', { status: 404 });
    });

    const auth = createApiAuthRepo({ baseUrl: '', fetchImpl: fetchMock as unknown as typeof fetch });
    authBox.current = auth;
    await auth.login('coord@dear.local', 'secret123');
    await auth.logout();

    expect(statusDuringLogout).toBe('anonymous');
    expect(seenAuth).toBe('Bearer acc-only');
    expect(seenBody).toEqual({});
    expect(auth.snapshot()).toEqual({ status: 'anonymous', session: null });
  });

  it('skips stale-session items without calling media presign or submissions during flushOutbox', async () => {
    const db = createMemoryDearDatabase();
    const fetchMock = vi.fn();
    const client = createApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getToken: () => 'tok'
    });
    const mediaRepo = createApiMediaRepo(client, () => 'inc-1', db);
    const blob = new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' });
    await mediaRepo.putBlob(metaFixture, blob);
    const uploadSpy = vi.spyOn(mediaRepo, 'uploadVerified');

    const repo = createApiFieldReportRepo(client, () => 'inc-1', { db, mediaRepo });
    await repo.enqueueReport({
      id: 'rep-stale',
      idempotencyKey: 'idem-stale',
      incidentVersion: 'v1',
      ownerId: 'usr-1',
      sessionId: 'sess-old',
      createdAt: '2026-12-28T00:00:00Z',
      mediaIds: ['local-med-1'],
      record: {
        id: 'rep-stale',
        name: 'Stale report',
        role: 'reference',
        visible: true,
        source: { name: 'Field', format: 'coordinate', importedAt: '2026-12-28T00:00:00Z' },
        feature: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [104.041, 21.715] },
          properties: {
            dearObservation: {
              schema: 'field-observation/v1',
              kind: 'road-damage',
              note: 'Old session photo',
              observedAt: '2026-12-28T00:00:00Z',
              observer: 'usr-1',
              accuracyM: 5,
              status: 'unreviewed',
              updatedAt: '2026-12-28T00:00:00Z',
              photos: []
            }
          }
        }
      }
    });

    const summary = await repo.flushOutbox('v1', 'usr-1', 'sess-current');
    expect(summary).toEqual({ synced: [], deferred: ['rep-stale'], failed: [] });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
