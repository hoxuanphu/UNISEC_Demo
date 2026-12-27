import { useEffect, useState, type ReactNode } from 'react';
import type { FieldDataset } from '../landslides/fieldDataset';
import { loadGisBootstrap, type GisBootstrap } from './publishedGis';

/**
 * Mounts a workspace only after its GIS records are loaded from IndexedDB. Road closures, resident
 * guidance and `?gisPoint=` links are derived on first render, so an empty list would be taken as
 * "no landslides" and could even be saved as an instruction.
 */
export function GisReady({
  prepared,
  fallback,
  children
}: {
  prepared?: FieldDataset;
  fallback: ReactNode;
  children: (bootstrap: GisBootstrap) => ReactNode;
}): JSX.Element {
  const [bootstrap, setBootstrap] = useState<GisBootstrap | null>(null);
  useEffect(() => {
    let active = true;
    void loadGisBootstrap(prepared).then((loaded) => {
      // Later dataset changes are applied by the mounted session.
      if (active) setBootstrap((current) => current ?? loaded);
    });
    return () => {
      active = false;
    };
  }, [prepared]);
  return <>{bootstrap ? children(bootstrap) : fallback}</>;
}
