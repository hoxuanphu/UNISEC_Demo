import { useEffect, useState } from 'react';
import { verifiedAssetBytes } from '../../data/ScenarioRepository';
import type { ScenarioAsset } from '../../data/scenarioManifest';
import { createProjector, type ProjectedPoint } from '../../geo/projection/projector';

/** People the resident app last located at one group of field huts. Simulated for the demo. */
export type PresenceCluster = {
  id: string;
  name: [vi: string, en: string];
  longitude: number;
  latitude: number;
  households: number;
  people: number;
  /** Phones with the resident app that reported from the huts. */
  devices: number;
  lastSeenAt: string;
  need?: [vi: string, en: string];
  /** Slides the residents reported on their way out, with the app's location. */
  reportedCuts?: Array<{ longitude: number; latitude: number; reportedAt: string }>;
  /** Who answered when the commune called the huts, and on which phone. */
  contact?: { name: string; phone: string };
  /** A team has already brought these people out: when, and where to. */
  rescued?: { at: string; to: [vi: string, en: string] };
};
export type ResidentPresence = {
  schemaVersion: 1;
  dataKind: 'simulated';
  source: [vi: string, en: string];
  clusters: PresenceCluster[];
};

export type PresenceAoiBounds = {
  crs: string;
  aoiPoints: readonly ProjectedPoint[];
  /** Catchment margin around the incident AOI in projected metres (default 5 km). */
  marginM?: number;
};

const DEFAULT_AOI_MARGIN_M = 5000;
const text = (value: unknown, max = 200) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const pair = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every((item) => text(item));
const count = (value: unknown, max: number) =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;

function makeLocationCheck(bounds?: PresenceAoiBounds): (latitude: number, longitude: number) => boolean {
  const validGeo = (latitude: number, longitude: number) =>
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180;
  if (!bounds || !bounds.aoiPoints.length) return validGeo;
  const projector = createProjector(bounds.crs);
  const margin = bounds.marginM ?? DEFAULT_AOI_MARGIN_M;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const p of bounds.aoiPoints) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return (latitude: number, longitude: number) => {
    if (!validGeo(latitude, longitude)) return false;
    const projected = projector.toProjected(latitude, longitude);
    return (
      projected.x >= minX - margin &&
      projected.x <= maxX + margin &&
      projected.y >= minY - margin &&
      projected.y <= maxY + margin
    );
  };
}

export function validateResidentPresence(value: unknown, bounds?: PresenceAoiBounds): ResidentPresence {
  const d = value as ResidentPresence;
  const inBounds = makeLocationCheck(bounds);
  if (
    !d ||
    d.schemaVersion !== 1 ||
    d.dataKind !== 'simulated' ||
    !pair(d.source) ||
    !Array.isArray(d.clusters) ||
    d.clusters.length > 200 ||
    new Set(d.clusters.map((cluster) => cluster.id)).size !== d.clusters.length ||
    !d.clusters.every(
      (c) =>
        text(c.id, 64) &&
        pair(c.name) &&
        (c.need === undefined || pair(c.need)) &&
        inBounds(c.latitude, c.longitude) &&
        count(c.households, 500) &&
        count(c.people, 5000) &&
        count(c.devices, 5000) &&
        c.households <= c.people &&
        Number.isFinite(Date.parse(c.lastSeenAt)) &&
        (c.rescued === undefined || (Number.isFinite(Date.parse(c.rescued.at)) && pair(c.rescued.to))) &&
        (c.contact === undefined ||
          (text(c.contact.name, 80) &&
            typeof c.contact.phone === 'string' &&
            /^[0-9 +]{6,20}$/.test(c.contact.phone))) &&
        (c.reportedCuts === undefined ||
          (Array.isArray(c.reportedCuts) &&
            c.reportedCuts.length <= 20 &&
            c.reportedCuts.every(
              (r) => inBounds(r.latitude, r.longitude) && Number.isFinite(Date.parse(r.reportedAt))
            )))
    )
  )
    throw new Error('Invalid resident presence');
  return d;
}

import { apiAssetHeaders, useRepositories } from '../../repositories/RepositoryContext';

/** Optional: without it the workspace simply shows no household alerts. */
export function useResidentPresence(asset?: ScenarioAsset, bounds?: PresenceAoiBounds): ResidentPresence | null {
  const { auth } = useRepositories();
  const [presence, setPresence] = useState<ResidentPresence | null>(null);
  const crs = bounds?.crs;
  const aoiPoints = bounds?.aoiPoints;
  const marginM = bounds?.marginM;
  useEffect(() => {
    setPresence(null);
    if (!asset) return;
    const controller = new AbortController();
    const aoiBounds = crs && aoiPoints ? { crs, aoiPoints, marginM } : undefined;
    const headers = apiAssetHeaders(auth, asset.url);
    void verifiedAssetBytes(asset, controller.signal, headers)
      .then((bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      .then((value) => {
        if (!controller.signal.aborted) setPresence(validateResidentPresence(value, aoiBounds));
      })
      .catch(() => {
        if (!controller.signal.aborted) setPresence(null);
      });
    return () => controller.abort();
  }, [asset, crs, aoiPoints, marginM, auth]);
  return presence;
}
