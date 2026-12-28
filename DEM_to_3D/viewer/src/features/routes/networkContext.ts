import pointOnFeature from '@turf/point-on-feature';
import { useEffect, useMemo, useState } from 'react';
import type { MapContextGeometry } from '../map/contextGeometry';
import { createProjector } from '../../geo/projection/projector';
import { validateLocalNetwork, type LocalNetwork } from '../../data/localNetwork';
import { withLocalRoadConditions } from '../../domain/roads/localRoadConditions';
import { readResponse } from '../../shared/http/readResponse';
import { apiAssetHeaders, useRepositories } from '../../repositories/RepositoryContext';
import type { GeometryRecord } from '../../geo/vector/types';

export function networkContext(network: LocalNetwork): MapContextGeometry {
  const projector = createProjector(network.crs);
  return {
    areas: network.areas.map((area, index) => {
      const points = area.coordinates.map(([lon, lat]) => projector.toProjected(lat, lon));
      const [longitude, latitude] = pointOnFeature({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [area.coordinates] },
        properties: {}
      }).geometry.coordinates;
      const center = projector.toProjected(latitude, longitude);
      const number = String(network.areas.slice(0, index + 1).filter((a) => a.kind === area.kind).length).padStart(
        2,
        '0'
      );
      return {
        id: area.id,
        name:
          area.kind === 'water'
            ? (['Vùng nước', 'Water extent'] as [string, string])
            : ([`Vùng sạt ${number}`, `Landslide area ${number}`] as [string, string]),
        kind: area.kind,
        coordinates: area.coordinates,
        center,
        radius: Math.max(...points.map((p) => Math.hypot(p.x - center.x, p.y - center.y))),
        source: 'demo'
      };
    }),
    closures: network.closures.map(({ id, longitude, latitude }) => ({
      id,
      point: projector.toProjected(latitude, longitude)
    }))
  };
}

/** Optional read-only context cannot make the incident dataset fail to open. */
export function useLocalNetwork(url: string | undefined, mappedRecords?: GeometryRecord[], expectedCrs?: string) {
  const { auth } = useRepositories();
  const [sourceNetwork, setNetwork] = useState<LocalNetwork | null>(null);
  const [error, setError] = useState(false),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!url) {
      setNetwork(null);
      return;
    }
    const controller = new AbortController();
    const headers = apiAssetHeaders(auth, url);
    setError(false);
    void (headers ? readResponse(url, controller.signal, undefined, headers) : readResponse(url, controller.signal))
      .then(async (response) => validateLocalNetwork(await response.json(), expectedCrs))
      .then(setNetwork)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [url, expectedCrs, attempt, auth]);
  const network = useMemo(
    () => (sourceNetwork ? withLocalRoadConditions(sourceNetwork, mappedRecords) : null),
    [sourceNetwork, mappedRecords]
  );
  const context = useMemo(() => (network ? networkContext(network) : undefined), [network]);
  return { network, context, error, retry: () => setAttempt((value) => value + 1) };
}
