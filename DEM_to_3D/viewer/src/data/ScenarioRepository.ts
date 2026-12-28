import { validateIncidentPacket, type IncidentPacket } from './incidentPacket';
import type { ScenarioAsset } from './scenarioManifest';
import { readResponse as request } from '../shared/http/readResponse';
import { workspaceConfiguration } from './workspaceConfiguration';
export { workspaceConfiguration } from './workspaceConfiguration';

export interface ScenarioRepository {
  load(signal?: AbortSignal): Promise<IncidentPacket>;
}

export async function workspaceDataSource(): Promise<'prepared' | 'api'> {
  return (await workspaceConfiguration()).dataSource;
}

export async function verifiedAssetBytes(
  asset: ScenarioAsset,
  signal?: AbortSignal,
  headers?: HeadersInit
): Promise<ArrayBuffer> {
  const response = headers ? await request(asset.url, signal, undefined, headers) : await request(asset.url, signal);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== asset.byteLength) throw new Error('Dataset asset size mismatch');
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  if (digest !== asset.sha256) throw new Error('Dataset asset checksum mismatch');
  return bytes;
}
export function preparedRepository(asset: ScenarioAsset, headers?: HeadersInit): ScenarioRepository {
  return {
    async load(signal) {
      return validateIncidentPacket(
        JSON.parse(new TextDecoder().decode(await verifiedAssetBytes(asset, signal, headers)))
      );
    }
  };
}

/** API mode is explicit. Errors never silently substitute simulated data. */
export function apiRepository(baseUrl: string, incidentId: string, headers?: HeadersInit): ScenarioRepository {
  return {
    async load(signal) {
      const url = `${baseUrl.replace(/\/$/, '')}/api/v1/incidents/${encodeURIComponent(incidentId)}/workspace`;
      const response = headers ? await request(url, signal, undefined, headers) : await request(url, signal);
      return validateIncidentPacket(await response.json());
    }
  };
}
