import { storageKeys } from '../../shared/storage/storageKeys';
import type { RescueBase } from './rescueBase';
import { useEffect, useMemo, useState } from 'react';
import type { LocalNetwork } from '../../data/localNetwork';
import { createResidentLocation, type GuidedLocation } from './residentLocation';
import { sharedScenarioEpoch } from './scenarioClock';
const noBases: readonly RescueBase[] = [];
/** A shared scenario clock survives role changes/reloads and is identical in same-origin windows. */
export function useResidentLocation(
  network: LocalNetwork | null,
  bases: readonly RescueBase[] = noBases,
  guidance?: GuidedLocation & { loading?: boolean }
) {
  const key = network ? storageKeys.residentLocation(network.source.sha256) : null;
  const [revision, setRevision] = useState(0);
  const feed = useMemo(
    () =>
      // Wait for the shared instruction before publishing a simulated position.
      network && key && !guidance?.loading
        ? createResidentLocation(
            network.roads,
            network.conditions?.areaLinks ?? [],
            sharedScenarioEpoch(key),
            Date.now(),
            bases,
            guidance,
            key ? key + ':progress' : ''
          )
        : null,
    [network, key, revision, bases, guidance?.loading, guidance?.entry, guidance?.route]
  );
  useEffect(() => {
    if (!feed || !key) return;
    const timer = window.setInterval(() => feed.update(Date.now()), 33);
    const sync = (event: StorageEvent) => {
      if (event.key === key) setRevision((value) => value + 1);
    };
    window.addEventListener('storage', sync);
    return () => {
      clearInterval(timer);
      window.removeEventListener('storage', sync);
    };
  }, [feed, key]);
  return feed;
}
