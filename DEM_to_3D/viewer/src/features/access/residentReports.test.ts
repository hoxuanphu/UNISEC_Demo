import { describe, expect, it } from 'vitest';
import { observationOf } from '../observations/model';
import { latestOperationalReports } from '../observations/operationalReports';
import type { DemoIdentity } from './demoSession';
import { fieldReport, helpRequest, routeProposal } from './residentReports';
import { submissionOf } from './submissions';

const identity: DemoIdentity = { id: 'r-1', role: 'resident', name: 'A Phủ', communityId: 'KM' };
const sender = { identity, deviceId: 'ND-01', locale: 'vi' } as const;
const at = { longitude: 104.05, latitude: 21.7, accuracy: 12 };

describe('resident reports', () => {
  it('asks for help at the phone position, waiting for review', () => {
    const sent = helpRequest(sender, at, 'abcdef12-0');
    expect(sent.feature.geometry).toEqual({ type: 'Point', coordinates: [104.05, 21.7] });
    expect(sent.name).toContain('GN-ABCDEF12');
    expect(submissionOf(sent)).toMatchObject({
      authorId: 'r-1',
      deviceId: 'ND-01',
      locationSource: 'device',
      review: { status: 'pending' }
    });
    expect(observationOf(sent)).toMatchObject({ kind: 'help', accuracyM: 12, photos: [] });
    expect(latestOperationalReports([sent])).toHaveLength(1);
  });
  it('keeps the proposed roads and destination', () => {
    const route = { name: ['Bản B', 'Village B'] as [string, string], roadIds: ['a', 'b'], end: { x: 1, y: 2 } };
    const sent = routeProposal({ ...sender, locale: 'en' }, at, route);
    expect(sent.feature.properties.dearRouteProposal).toEqual({ schema: 1, ...route });
    expect(observationOf(sent)?.note).toBe('Proposed destination: Village B');
  });
  it('records a village location as approximate and refuses invalid coordinates', () => {
    const value = observationOf(helpRequest(sender, at))!;
    const place = { locationSource: 'community', locationCommunityId: 'KM' } as const;
    const { deviceId: _phone, ...noPhone } = sender;
    const sent = submissionOf(fieldReport(noPhone, 'id-1', at, place, { ...value, kind: 'water' }))!;
    expect(sent).toMatchObject(place);
    expect(sent.deviceId).toBeUndefined();
    expect(() => fieldReport(sender, 'id-1', { longitude: 200, latitude: 21 }, place, value)).toThrow();
  });
});
