import type { IncidentPacket } from '../../data/incidentPacket';
import type { StrictMutationResult } from './types';

export interface IncidentRepo {
  load(signal?: AbortSignal): Promise<IncidentPacket>;
  publishRevision?(expectedHazardRevision: number): Promise<StrictMutationResult>;
}

export type PublicWarning = {
  kind: 'suspected-landslide' | 'road-damage' | 'water';
  latitude: number;
  longitude: number;
};

export type PublicAlertsSummary = {
  requests: number;
  warnings: PublicWarning[];
};

export type PublicAlertsSnapshot = {
  summary: PublicAlertsSummary | null;
  online: boolean;
};

/** Read-only PII-free public alerts repository (replaces direct `/api/drill/public` fetch). */
export interface PublicAlertsRepo {
  snapshot(): PublicAlertsSnapshot;
  subscribe(listener: () => void): () => void;
  refresh(signal?: AbortSignal): Promise<PublicAlertsSummary | null>;
}
