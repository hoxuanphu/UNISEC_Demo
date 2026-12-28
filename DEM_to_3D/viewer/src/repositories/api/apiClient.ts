export class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code?: string,
    public readonly body?: unknown,
    message?: string
  ) {
    super(message ?? `API request failed (${status}${code ? `: ${code}` : ''})`);
    this.name = 'ApiHttpError';
  }
}

export type ApiRequestOptions = {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  json?: unknown;
  signal?: AbortSignal;
  auth?: boolean;
  retryOn401?: boolean;
};

export type ApiClientOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getToken?: () => string | null;
  refreshToken?: () => Promise<string | null>;
};

export interface ApiClient {
  readonly baseUrl: string;
  request(path: string, options?: ApiRequestOptions): Promise<Response>;
  json<T = unknown>(path: string, options?: ApiRequestOptions): Promise<T>;
  authHeaders(): HeadersInit | undefined;
}

function isAbsoluteUrl(path: string): boolean {
  return path.startsWith('http://') || path.startsWith('https://');
}

export function resolveApiUrl(baseUrl: string, path: string): string {
  if (isAbsoluteUrl(path)) return path;
  const trimmedBase = baseUrl.replace(/\/$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

async function parseErrorBody(response: Response): Promise<{ code?: string; detail?: string; body: unknown }> {
  const text = await response.text().catch(() => '');
  if (!text) return { body: undefined };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return {
        code: typeof record.code === 'string' ? record.code : undefined,
        detail: typeof record.detail === 'string' ? record.detail : undefined,
        body: parsed
      };
    }
    return { body: parsed };
  } catch {
    return { body: text };
  }
}

/**
 * Fail-closed REST API client with Bearer injection, single-flight 401 refresh,
 * and typed `ApiHttpError` propagation. Never falls back to local storage.
 */
export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const getToken = options.getToken ?? (() => null);
  const refreshToken = options.refreshToken;

  let activeRefresh: Promise<string | null> | null = null;

  const runRefreshSingleFlight = async (): Promise<string | null> => {
    if (!refreshToken) return null;
    if (!activeRefresh) {
      activeRefresh = Promise.resolve()
        .then(() => refreshToken())
        .catch(() => null)
        .finally(() => {
          activeRefresh = null;
        });
    }
    return activeRefresh;
  };

  const authHeaders = (): HeadersInit | undefined => {
    const token = getToken();
    return token ? { Authorization: `Bearer ${token}` } : undefined;
  };

  const execute = async (
    path: string,
    reqOptions: ApiRequestOptions = {},
    tokenOverride?: string
  ): Promise<Response> => {
    const useAuth = reqOptions.auth !== false;
    const headers = new Headers(reqOptions.headers);
    const explicitAuth = headers.has('Authorization');
    const token = tokenOverride ?? (useAuth ? getToken() : null);
    if (useAuth && token) {
      headers.set('Authorization', `Bearer ${token}`);
    } else if (!useAuth && !explicitAuth) {
      headers.delete('Authorization');
    }

    let body = reqOptions.body;
    if (reqOptions.json !== undefined) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      body = JSON.stringify(reqOptions.json);
    }

    const url = resolveApiUrl(baseUrl, path);
    const response = await fetchImpl(url, {
      method: reqOptions.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(reqOptions.signal ? { signal: reqOptions.signal } : {})
    });

    if (response.status === 401 && useAuth && reqOptions.retryOn401 !== false && refreshToken) {
      const freshToken = await runRefreshSingleFlight();
      if (freshToken) {
        return execute(path, { ...reqOptions, retryOn401: false }, freshToken);
      }
    }

    if (!response.ok) {
      const parsed = await parseErrorBody(response);
      throw new ApiHttpError(response.status, parsed.code, parsed.body, parsed.detail);
    }

    return response;
  };

  return {
    baseUrl,
    authHeaders,
    request: (path, reqOptions) => execute(path, reqOptions),
    async json<T = unknown>(path: string, reqOptions?: ApiRequestOptions): Promise<T> {
      const response = await execute(path, reqOptions);
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    }
  };
}
