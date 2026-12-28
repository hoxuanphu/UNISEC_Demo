import type { AuthRepo } from './auth';
import type { FieldReportRepo, MediaRepo } from './fieldReports';
import type { GisLayerRepo, LandslideRepo } from './gis';
import type { IncidentRepo, PublicAlertsRepo } from './incident';
import type { OpsRepo } from './ops';
import type { EoCatalogRepo, TelemetryRepo } from './telemetry';
import type { RepositoryConnection } from './types';

export * from './auth';
export * from './types';
export * from './incident';
export * from './fieldReports';
export * from './gis';
export * from './ops';
export * from './telemetry';

export interface WorkspaceRepositories {
  readonly connection: RepositoryConnection;
  readonly ops: OpsRepo;
  readonly publicAlerts: PublicAlertsRepo;
  readonly auth?: AuthRepo;
  readonly incidents?: IncidentRepo;
  readonly fieldReports?: FieldReportRepo;
  readonly media?: MediaRepo;
  readonly gis?: GisLayerRepo;
  readonly landslides?: LandslideRepo;
  readonly telemetry?: TelemetryRepo;
  readonly eoCatalog?: EoCatalogRepo;
}
