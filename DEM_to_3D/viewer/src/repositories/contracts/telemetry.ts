export type TelemetrySample = {
  deviceId: string;
  role: 'resident' | 'rescue';
  recordedAt: number;
  longitude: number;
  latitude: number;
  accuracyM?: number;
  missionId?: string;
};

export interface TelemetryRepo {
  latest(incidentId: string): readonly TelemetrySample[];
  subscribe(incidentId: string, listener: () => void): () => void;
  publish?(incidentId: string, sample: TelemetrySample): Promise<'saved' | 'refused' | 'failed'>;
}

export type EoCatalogQuery = {
  incidentId: string;
  bbox?: [number, number, number, number];
};

export interface EoCatalogRepo<TEntry = unknown> {
  list(query: EoCatalogQuery, signal?: AbortSignal): Promise<TEntry[]>;
}
