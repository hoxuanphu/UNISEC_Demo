import type { GeometryRecord } from '../../geo/vector/types';
import type { QueuedMutationResult, RecordStore, SaveResult, StrictMutationResult } from './types';

export type OutboxEntryStatus = 'queued' | 'syncing' | 'media-pending' | 'stale-session' | 'failed';

export type ReportOutboxItem = {
  id: string;
  idempotencyKey: string;
  incidentVersion: string;
  ownerId: string;
  sessionId: string;
  createdAt: string;
  attempts: number;
  status: OutboxEntryStatus;
  record: GeometryRecord;
  mediaIds?: string[];
  serverId?: string;
  attachedMediaIds?: string[];
  /** Durable local-media-id -> server-media-id mapping persisted in IndexedDB for idempotent retry across reloads. */
  serverMediaIds?: Record<string, string>;
  /** Frozen local mediaIds snapshot bound to idempotencyKey before the first POST /submissions attempt. */
  sentMediaIds?: string[];
  /** Local mediaIds permanently rejected by the server (e.g. HTTP 400/403/413/422) — never auto-re-uploaded. */
  rejectedMediaIds?: string[];
  /** Non-retryable error reason persisted when server permanently rejects an attachment or payload. */
  lastError?: string;
};

export type OutboxFlushSummary = {
  synced: string[];
  deferred: string[];
  failed: string[];
  /** Items whose SOS text synced but still have transiently failed media attachments needing backoff retry. */
  mediaRetryPending?: string[];
  /** Items permanently rejected by the server (e.g. HTTP 400/413/422) that must not be auto-retried. */
  rejected?: string[];
  /** Earliest expiry timestamp (ms since epoch) of an item skipped due to an active lease in another tab/attempt. */
  nextLeaseExpiryMs?: number;
};

export interface FieldReportRepo {
  signalsStore(datasetVersion: string, decode: (text: string) => GeometryRecord[]): RecordStore<GeometryRecord[]>;
  enqueueReport(item: Omit<ReportOutboxItem, 'status' | 'attempts'>): Promise<QueuedMutationResult>;
  listOutbox(incidentVersion: string, ownerId: string): Promise<ReportOutboxItem[]>;
  discardOutbox(id: string): Promise<SaveResult>;
  flushOutbox(incidentVersion: string, ownerId: string, activeSessionId: string): Promise<OutboxFlushSummary>;
  reviewReport?(id: string, status: string, note: string, ifVersion: number): Promise<StrictMutationResult>;
}

export type MediaVerificationStatus = 'pending' | 'verified' | 'rejected' | 'preview_only';

export type StoredMediaRecord = {
  id: string;
  incidentVersion: string;
  ownerId: string;
  mediaType: 'photo' | 'voice';
  mime: string;
  byteLength: number;
  originalSha256: string;
  previewSha256?: string;
  verificationStatus: MediaVerificationStatus;
  createdAt: string;
};

export interface MediaRepo {
  putBlob(meta: StoredMediaRecord, blob: Blob): Promise<QueuedMutationResult>;
  getBlob(id: string): Promise<Blob | null>;
  getMeta(id: string): Promise<StoredMediaRecord | null>;
  remove(id: string): Promise<SaveResult>;
}
