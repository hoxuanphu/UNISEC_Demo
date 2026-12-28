import type {
  AuthIncidentSummary,
  AuthRepo,
  AuthSession,
  AuthSnapshot,
  AuthUser,
  JoinInviteResult,
  RegisterInput
} from '../contracts';
import { createApiClient, type ApiClient } from './apiClient';

const STORAGE_KEY = 'dear.api-auth-session.v1';

type TokenResponse = {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt: string;
  user: AuthUser;
};

export type ApiAuthRepoOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Optional storage (e.g., `sessionStorage`) for tab reload resilience; defaults to pure in-memory. */
  storage?: Storage | null;
};

export interface ApiAuthRepo extends AuthRepo {
  readonly client: ApiClient;
  getAccessToken(): string | null;
  refreshAccessToken(): Promise<string | null>;
  authHeaders(): HeadersInit | undefined;
}

function loadStoredSession(storage: Storage | null | undefined): AuthSession | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthSession>;
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.user || typeof parsed.expiresAt !== 'string') {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
      tokenType: typeof parsed.tokenType === 'string' ? parsed.tokenType : undefined,
      expiresAt: parsed.expiresAt,
      user: parsed.user,
      activeIncidentId: typeof parsed.activeIncidentId === 'string' ? parsed.activeIncidentId : null,
      incidents: Array.isArray(parsed.incidents) ? parsed.incidents : []
    };
  } catch {
    return null;
  }
}

function persistSession(storage: Storage | null | undefined, session: AuthSession | null): void {
  if (!storage) return;
  try {
    if (!session) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    /* Storage persistence is optional; in-memory state remains authoritative. */
  }
}

/**
 * Auth repository storing JWT/refresh tokens in memory (or optional `sessionStorage`),
 * wired to a single-flight `ApiClient` for transparent 401 token rotation.
 */
export function createApiAuthRepo(options: ApiAuthRepoOptions = {}): ApiAuthRepo {
  const storage = options.storage ?? null;
  const initialSession = loadStoredSession(storage);
  let state: AuthSnapshot = initialSession
    ? { status: 'authenticated', session: initialSession }
    : { status: 'anonymous', session: null };
  const listeners = new Set<() => void>();
  let inflightRefresh: Promise<AuthSession | null> | null = null;
  let authEpoch = 0;

  const emit = (next: AuthSnapshot) => {
    state = next;
    persistSession(storage, next.session);
    for (const listener of listeners) listener();
  };

  const clearSession = () => {
    authEpoch += 1;
    inflightRefresh = null;
    emit({ status: 'anonymous', session: null });
  };

  const refreshImpl = async (): Promise<AuthSession | null> => {
    const currentRefreshToken = state.session?.refreshToken;
    if (!currentRefreshToken) {
      clearSession();
      return null;
    }
    if (!inflightRefresh) {
      const epoch = authEpoch;
      const promise = client
        .json<TokenResponse>('/api/v1/auth/refresh', {
          method: 'POST',
          auth: false,
          retryOn401: false,
          json: { refreshToken: currentRefreshToken }
        })
        .then((tokens) => {
          if (epoch !== authEpoch) return null;
          const prev = state.session;
          const nextSession: AuthSession = {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken ?? currentRefreshToken,
            tokenType: tokens.tokenType,
            expiresAt: tokens.expiresAt,
            user: tokens.user,
            activeIncidentId: prev?.activeIncidentId ?? null,
            incidents: prev?.incidents ?? []
          };
          emit({ status: 'authenticated', session: nextSession });
          return nextSession;
        })
        .catch(() => {
          if (epoch === authEpoch) clearSession();
          return null;
        })
        .finally(() => {
          if (inflightRefresh === promise) inflightRefresh = null;
        });
      inflightRefresh = promise;
    }
    return inflightRefresh;
  };

  const client = createApiClient({
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
    getToken: () => state.session?.accessToken ?? null,
    refreshToken: async () => (await refreshImpl())?.accessToken ?? null
  });

  const listIncidents = async (): Promise<AuthIncidentSummary[]> => {
    const epoch = authEpoch;
    const incidents = await client.json<AuthIncidentSummary[]>('/api/v1/incidents');
    const normalized = Array.isArray(incidents) ? incidents : [];
    if (epoch === authEpoch && state.session) {
      const currentActive = state.session.activeIncidentId;
      const activeIncidentId = currentActive ?? normalized[0]?.id ?? null;
      emit({
        status: 'authenticated',
        session: {
          ...state.session,
          incidents: normalized,
          activeIncidentId
        }
      });
    }
    return normalized;
  };

  const establishSession = async (tokens: TokenResponse, epoch: number): Promise<AuthSession> => {
    const baseSession: AuthSession = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: tokens.tokenType,
      expiresAt: tokens.expiresAt,
      user: tokens.user,
      activeIncidentId: null,
      incidents: []
    };
    if (epoch !== authEpoch) return baseSession;
    emit({ status: 'authenticated', session: baseSession });
    try {
      await listIncidents();
      return epoch === authEpoch && state.session ? state.session : baseSession;
    } catch {
      return epoch === authEpoch && state.session ? state.session : baseSession;
    }
  };

  return {
    client,
    apiBaseUrl: client.baseUrl,
    snapshot: () => state,
    getAccessToken: () => state.session?.accessToken ?? null,
    refreshAccessToken: async () => (await refreshImpl())?.accessToken ?? null,
    authHeaders: () => client.authHeaders(),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async login(email: string, password: string): Promise<AuthSession> {
      const epoch = ++authEpoch;
      inflightRefresh = null;
      emit({ status: 'authenticating', session: state.session });
      try {
        const tokens = await client.json<TokenResponse>('/api/v1/auth/login', {
          method: 'POST',
          auth: false,
          retryOn401: false,
          json: { email, password }
        });
        return await establishSession(tokens, epoch);
      } catch (error) {
        if (epoch === authEpoch) {
          emit({
            status: 'error',
            session: null,
            error: error instanceof Error ? error.message : 'Login failed'
          });
        }
        throw error;
      }
    },
    async register(input: RegisterInput): Promise<AuthSession> {
      const epoch = ++authEpoch;
      inflightRefresh = null;
      emit({ status: 'authenticating', session: state.session });
      try {
        const tokens = await client.json<TokenResponse>('/api/v1/auth/register', {
          method: 'POST',
          auth: false,
          retryOn401: false,
          json: {
            email: input.email,
            password: input.password,
            fullName: input.fullName,
            ...(input.homeCommunityId ? { homeCommunityId: input.homeCommunityId } : {})
          }
        });
        return await establishSession(tokens, epoch);
      } catch (error) {
        if (epoch === authEpoch) {
          emit({
            status: 'error',
            session: null,
            error: error instanceof Error ? error.message : 'Registration failed'
          });
        }
        throw error;
      }
    },
    async joinInvite(code: string): Promise<JoinInviteResult> {
      const epoch = authEpoch;
      const joined = await client.json<JoinInviteResult>('/api/v1/incidents/join', {
        method: 'POST',
        json: { code }
      });
      await listIncidents().catch(() => undefined);
      if (epoch === authEpoch && state.session && !state.session.activeIncidentId) {
        emit({
          status: 'authenticated',
          session: { ...state.session, activeIncidentId: joined.incidentId }
        });
      }
      return joined;
    },
    listIncidents,
    selectIncident(incidentId: string): void {
      if (!state.session) return;
      if (state.session.activeIncidentId === incidentId) return;
      emit({
        status: 'authenticated',
        session: { ...state.session, activeIncidentId: incidentId }
      });
    },
    refresh: refreshImpl,
    async logout(): Promise<void> {
      const refreshToken = state.session?.refreshToken;
      const accessToken = state.session?.accessToken;
      clearSession();
      if (refreshToken || accessToken) {
        await client
          .request('/api/v1/auth/logout', {
            method: 'POST',
            auth: false,
            retryOn401: false,
            headers: !refreshToken && accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
            json: refreshToken ? { refreshToken } : {}
          })
          .catch(() => undefined);
      }
    }
  };
}
