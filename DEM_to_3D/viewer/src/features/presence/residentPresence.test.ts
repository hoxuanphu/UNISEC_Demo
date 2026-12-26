import { describe, expect, it } from 'vitest';
import incidentJson from '../../../public/scenarios/che-tao/v0.3/incident.json';
import presenceJson from '../../../public/scenarios/che-tao/resident-presence.json';
import { createProjector } from '../../geo/projection/projector';
import { validateResidentPresence } from './residentPresence';

describe('resident presence validation against workspace AOI and CRS', () => {
  it('accepts the shipped Chế Tạo clusters within the incident AOI catchment in EPSG:32648', () => {
    const validated = validateResidentPresence(presenceJson, {
      crs: incidentJson.crs,
      aoiPoints: incidentJson.aoi.points
    });
    expect(validated.clusters).toHaveLength(presenceJson.clusters.length);
  });

  it('validates clusters in EPSG:32649 against an EPSG:32649 workspace AOI', () => {
    const utm49 = createProjector('EPSG:32649');
    const center = utm49.toProjected(16.0544, 108.2022);
    const aoiPoints = [
      { x: center.x - 1000, y: center.y - 1000 },
      { x: center.x + 1000, y: center.y - 1000 },
      { x: center.x + 1000, y: center.y + 1000 },
      { x: center.x - 1000, y: center.y + 1000 },
      { x: center.x - 1000, y: center.y - 1000 }
    ];
    const daNangPresence = {
      schemaVersion: 1,
      dataKind: 'simulated',
      source: ['Tín hiệu mô phỏng', 'Simulated signals'],
      clusters: [
        {
          id: 'DN-01',
          name: ['Cụm dân cư 1', 'Cluster 1'],
          latitude: 16.0544,
          longitude: 108.2022,
          households: 2,
          people: 6,
          devices: 1,
          lastSeenAt: '2026-09-12T12:00:00+07:00',
          reportedCuts: [{ latitude: 16.055, longitude: 108.203, reportedAt: '2026-09-12T11:50:00+07:00' }]
        }
      ]
    };
    expect(validateResidentPresence(daNangPresence, { crs: 'EPSG:32649', aoiPoints }).clusters[0].id).toBe('DN-01');

    // Rejects clusters outside the AOI catchment (e.g. Chế Tạo coords against Đà Nẵng AOI).
    expect(() => validateResidentPresence(presenceJson, { crs: 'EPSG:32649', aoiPoints })).toThrow(
      'Invalid resident presence'
    );
    // Rejects reported cut outside the AOI catchment.
    const badCut = structuredClone(daNangPresence);
    badCut.clusters[0].reportedCuts![0].latitude = 21.71;
    badCut.clusters[0].reportedCuts![0].longitude = 104.04;
    expect(() => validateResidentPresence(badCut, { crs: 'EPSG:32649', aoiPoints })).toThrow(
      'Invalid resident presence'
    );
  });
});
