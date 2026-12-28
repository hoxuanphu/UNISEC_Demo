export type AuthRole = 'resident' | 'rescue_team' | 'coordinator' | 'rs_reviewer' | 'admin';

export type AuthIncidentMembership = {
  incidentId: string;
  incidentCode: string;
  role: AuthRole;
};

export type AuthUser = {
  id: string;
  email: string;
  fullName: string;
  isAdmin: boolean;
  memberships: AuthIncidentMembership[];
  teamIds: string[];
};

export type AuthIncidentSummary = {
  id: string;
  code: string;
  title: [string, string] | string;
  defaultCrs: string;
  hazardRevision: number;
  roles: AuthRole[];
  latestDatasetVersion: string | null;
  latestRevisionId?: string | null;
};

export type AuthSession = {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt: string;
  user: AuthUser;
  activeIncidentId: string | null;
  incidents: AuthIncidentSummary[];
};

export type AuthSnapshot = {
  status: 'anonymous' | 'authenticating' | 'authenticated' | 'error';
  session: AuthSession | null;
  error?: string;
};

export type RegisterInput = {
  email: string;
  password: string;
  fullName: string;
  homeCommunityId?: string;
};

export type JoinInviteResult = {
  incidentId: string;
  role: AuthRole;
  alreadyMember?: boolean;
};

export interface AuthRepo {
  readonly apiBaseUrl?: string;
  snapshot(): AuthSnapshot;
  subscribe(listener: () => void): () => void;
  login(email: string, password: string): Promise<AuthSession>;
  register(input: RegisterInput): Promise<AuthSession>;
  joinInvite(code: string): Promise<JoinInviteResult>;
  listIncidents(): Promise<AuthIncidentSummary[]>;
  selectIncident(incidentId: string): void;
  refresh(): Promise<AuthSession | null>;
  logout(): Promise<void>;
}
