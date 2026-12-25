import type { GeometryRecord } from '../../geo/vector/types';
import { validateGeometry } from '../../geo/vector/validateGeometry';
import type { Locale } from '../../types/dear';
import { accessMessages } from './locales';
import { observationLabel } from '../observations/labels';
import { annotateRecord, type FieldObservation, type ObservationKind } from '../observations/model';
import { observationCode } from '../observations/recordIdentity';
import type { DemoIdentity } from './demoSession';
import { newSubmission, submissionKey, type Submission } from './submissions';

/** Who sends a report, from which phone. `deviceId` is known only while its position is shared. */
export type ReportSender = { identity: DemoIdentity; deviceId?: string; locale: Locale };
export type ReportPosition = { longitude: number; latitude: number; accuracy?: number | null };

function record(
  { identity, deviceId, locale }: ReportSender,
  id: string,
  name: string,
  at: ReportPosition,
  submission: Pick<Submission, 'locationSource' | 'locationCommunityId'>,
  observation: FieldObservation,
  properties: Record<string, unknown> = {}
): GeometryRecord {
  const { locationSource, ...place } = submission;
  return annotateRecord(
    {
      id,
      name,
      role: 'reference',
      visible: true,
      source: {
        name: accessMessages[locale].residentReport,
        format: 'coordinate',
        importedAt: new Date().toISOString()
      },
      feature: {
        type: 'Feature',
        properties: {
          observer: identity.name,
          [submissionKey]: { ...newSubmission(identity, locationSource, deviceId), ...place },
          ...properties
        },
        geometry: validateGeometry({ type: 'Point', coordinates: [at.longitude, at.latitude] })
      }
    },
    observation
  );
}

function observation(sender: ReportSender, kind: ObservationKind, note: string, accuracyM: number | null) {
  const now = new Date().toISOString();
  return {
    schema: 'field-observation/v1',
    kind,
    note,
    observer: sender.identity.name,
    observedAt: now,
    accuracyM,
    status: 'unreviewed',
    updatedAt: now,
    photos: []
  } satisfies FieldObservation;
}

/** One tap asks for rescue where the resident is. */
export function helpRequest(sender: ReportSender, at: ReportPosition, id: string = crypto.randomUUID()) {
  return record(
    sender,
    id,
    `${observationLabel('help', sender.locale)} ${observationCode(id)}`,
    at,
    { locationSource: 'device' },
    observation(sender, 'help', '', at.accuracy ?? null)
  );
}

export type ProposedRoute = { name: [string, string]; roadIds: string[]; end?: { x: number; y: number } };
/** Another way out, for the coordinators to approve. */
export function routeProposal(
  sender: ReportSender,
  at: ReportPosition,
  route: ProposedRoute,
  id: string = crypto.randomUUID()
) {
  const vi = sender.locale === 'vi';
  return record(
    sender,
    id,
    vi ? 'Đề xuất tuyến' : 'Route proposal',
    at,
    { locationSource: 'device' },
    observation(sender, 'other', vi ? `Đề xuất: ${route.name[0]}` : `Proposed destination: ${route.name[1]}`, null),
    { dearRouteProposal: { schema: 1, ...route } }
  );
}

/** What the resident filled in, at the place they chose. */
export function fieldReport(
  sender: ReportSender,
  id: string,
  at: ReportPosition,
  place: Pick<Submission, 'locationSource' | 'locationCommunityId'>,
  value: FieldObservation
) {
  return record(sender, id, `${observationLabel(value.kind, sender.locale)} ${observationCode(id)}`, at, place, value);
}
