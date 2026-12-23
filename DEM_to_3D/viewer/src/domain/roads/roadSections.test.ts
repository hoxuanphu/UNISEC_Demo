import { describe, expect, it } from 'vitest';
import type { RoadSegment } from '../../types/dear';
import { cutSectionId, journeyRoadIds, uncutRoadId } from './roadSections';

const road = (id: string, sourceRoadId?: string) => ({ id, sourceRoadId }) as RoadSegment;

describe('journey sections', () => {
  it('names the road of the given network, not its upstream source', () => {
    const roads = [road('local-7-1', 'kmz-7'), road('local-7-1:condition:2', 'kmz-7'), road('local-9', 'kmz-9')];
    const sections = [
      road('local-7-1:condition:2:part:1', 'kmz-7'),
      road('local-9', 'kmz-9'),
      road('local-9:part:0', 'kmz-9')
    ];
    expect(journeyRoadIds(roads, sections)).toEqual(['local-7-1:condition:2', 'local-9']);
  });
  it('keeps an ID that the network does not contain', () => {
    expect(journeyRoadIds([road('a')], [road('b:part:0')])).toEqual(['b:part:0']);
  });
  it('restores the road ID of a cut section', () => {
    expect(uncutRoadId(cutSectionId('a:condition:1', 3))).toBe('a:condition:1');
    expect(uncutRoadId('a')).toBe('a');
  });
});
