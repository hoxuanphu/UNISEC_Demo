import { readResponse } from '../shared/http/readResponse';

/** Compatibility default for older launchers that only supplied dataSource. */
export const defaultManifestUrl = '/scenarios/che-tao/v0.3/manifest.json';
export type WorkspaceConfiguration = {
  dataSource: 'prepared' | 'api';
  offline: boolean;
  manifestUrl: string;
  apiBaseUrl?: string;
  localMap?: string;
};

const preparedManifestPattern = /^\/scenarios\/[a-zA-Z0-9._/-]+\/manifest\.json$/;
const apiManifestPattern = /^\/api\/v1\/incidents\/[a-zA-Z0-9._-]+\/manifest$/;

function isValidApiBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (/\s/.test(value) || value.includes('\\') || value.includes('..') || value.includes('?') || value.includes('#')) {
    return false;
  }
  if (value.startsWith('/')) {
    return !value.startsWith('//') && !value.includes('//');
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.pathname.includes('..')
    );
  } catch {
    return false;
  }
}

export function validateWorkspaceConfiguration(value: unknown): WorkspaceConfiguration {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('dataSource' in value) ||
    (value.dataSource !== 'prepared' && value.dataSource !== 'api')
  )
    throw new Error('Invalid workspace configuration');
  const manifestUrl = 'manifestUrl' in value ? value.manifestUrl : defaultManifestUrl;
  const validManifest =
    typeof manifestUrl === 'string' &&
    !manifestUrl.includes('..') &&
    !manifestUrl.includes('//') &&
    (preparedManifestPattern.test(manifestUrl) || (value.dataSource === 'api' && apiManifestPattern.test(manifestUrl)));
  if (!validManifest) throw new Error('Invalid workspace manifest URL');
  if ('apiBaseUrl' in value && value.apiBaseUrl !== undefined && !isValidApiBaseUrl(value.apiBaseUrl)) {
    throw new Error('Invalid workspace apiBaseUrl');
  }
  if ('offline' in value && typeof value.offline !== 'boolean') throw new Error('Invalid workspace offline setting');
  if (
    'localMap' in value &&
    (typeof value.localMap !== 'string' ||
      !/^\/offline-map\/[a-zA-Z0-9._/-]+\.json$/.test(value.localMap) ||
      value.localMap.includes('..') ||
      value.localMap.includes('//'))
  )
    throw new Error('Invalid local map URL');
  return {
    dataSource: value.dataSource,
    manifestUrl,
    offline: 'offline' in value && value.offline === true,
    ...('apiBaseUrl' in value && value.apiBaseUrl !== undefined ? { apiBaseUrl: value.apiBaseUrl as string } : {}),
    ...('localMap' in value ? { localMap: value.localMap as string } : {})
  };
}

export async function workspaceConfiguration(signal?: AbortSignal): Promise<WorkspaceConfiguration> {
  return validateWorkspaceConfiguration(await (await readResponse('/workspace-config.json', signal)).json());
}
