import { describe, expect, it } from 'vitest';
import type { GeometryRecord } from '../../geo/vector/types';
import { observationKey } from '../observations/model';
import {
  computeOutboxRetryDelayMs,
  drillSubmitStatusMessage,
  mergeDrillSignals,
  selectStaleDiscardIds,
  stripMediaForDrill
} from './useDrillSignals';

function makePhotoReport(id: string, authorId: string): GeometryRecord {
  return {
    id,
    name: `Report ${id}`,
    role: 'reference',
    visible: true,
    source: { name: 'Resident', format: 'coordinate', importedAt: '2026-10-15T01:00:00Z' },
    feature: {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [104.041, 21.715] },
      properties: {
        [observationKey]: {
          schema: 'field-observation/v1',
          kind: 'suspected-landslide',
          note: 'Mudslide on road',
          observedAt: '2026-10-15T01:00:00Z',
          observer: authorId,
          accuracyM: 12,
          status: 'unreviewed',
          updatedAt: '2026-10-15T01:00:00Z',
          photos: [
            {
              id: 'p-1',
              name: 'slide.jpg',
              mime: 'image/jpeg',
              bytes: 12345,
              width: 800,
              height: 600,
              preview: 'data:image/jpeg;base64,/9j/4AAQ',
              sha256: 'b'.repeat(64),
              addedAt: '2026-10-15T01:00:00Z',
              exif: {}
            }
          ],
          voice: {
            id: 'v-1',
            mime: 'audio/webm',
            bytes: 4,
            data: 'data:audio/webm;base64,GkXfoQ==',
            sha256: 'c'.repeat(64),
            addedAt: '2026-10-15T01:00:00Z',
            duration: 1.5
          }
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

describe('field-reports useDrillSignals helpers (T09)', () => {
  it('strips photo previews and voice recordings before sending to localhost Drill while keeping local record intact', () => {
    const full = makePhotoReport('rep-1', 'resident-a');
    const brief = stripMediaForDrill(full);
    expect(brief).not.toBeNull();
    const briefObs = brief!.feature.properties[observationKey] as { photos: unknown[]; voice?: unknown };
    expect(briefObs.photos).toEqual([]);
    expect(briefObs.voice).toBeUndefined();
    // Original local record still holds its photos and voice on device.
    const fullObs = full.feature.properties[observationKey] as { photos: unknown[]; voice?: unknown };
    expect(fullObs.photos).toHaveLength(1);
    expect(fullObs.voice).toBeDefined();
  });

  it('merges Drill signals by ID preferring the full local record without duplicating stripped briefs', () => {
    const full = makePhotoReport('rep-1', 'resident-a');
    const briefSameId = stripMediaForDrill(full)!;
    const otherHazard = stripMediaForDrill(makePhotoReport('rep-2', 'resident-b'))!;

    const merged = mergeDrillSignals([full], [briefSameId, otherHazard], false, 'resident-a');
    expect(merged).toHaveLength(2);
    const localOne = merged.find((r) => r.id === 'rep-1')!;
    const localObs = localOne.feature.properties[observationKey] as { photos: unknown[]; voice?: unknown };
    expect(localObs.photos).toHaveLength(1);
    expect(localObs.voice).toBeDefined();
  });

  it('FE-F04: schedules retry for active lease expiry, never discards current-session SOS, and reports queue failures truthfully', () => {
    // 1. Lease retry scheduling
    expect(computeOutboxRetryDelayMs({ synced: [], deferred: [], failed: [] }, 10_000)).toBeNull();
    expect(computeOutboxRetryDelayMs({ synced: [], deferred: [], failed: ['a'] }, 10_000)).toBe(3000);
    expect(computeOutboxRetryDelayMs({ synced: [], deferred: [], failed: [], nextLeaseExpiryMs: 15_000 }, 10_000)).toBe(
      5200
    );

    // 2. Discard-stale never deletes active current-session SOS even when staleItems is empty (e.g. queueError=true)
    const activeItem = { id: 'sos-now', sessionId: 'sess-current' };
    const staleItem = { id: 'sos-old', sessionId: 'sess-prev' };
    expect(selectStaleDiscardIds([activeItem], 'sess-current')).toEqual([]);
    expect(selectStaleDiscardIds([activeItem, staleItem], 'sess-current')).toEqual(['sos-old']);
    expect(selectStaleDiscardIds([activeItem], '')).toEqual([]);

    // 3. Citizen submit status distinguishes queued from refused/failed
    const queuedMsg = drillSubmitStatusMessage('queued', 'vi');
    const failedMsg = drillSubmitStatusMessage('failed', 'vi');
    const refusedMsg = drillSubmitStatusMessage('refused', 'vi');
    expect(queuedMsg).toContain('xếp hàng');
    expect(failedMsg).not.toContain('xếp hàng chờ đồng bộ');
    expect(refusedMsg).not.toContain('xếp hàng chờ đồng bộ');
  });
});
