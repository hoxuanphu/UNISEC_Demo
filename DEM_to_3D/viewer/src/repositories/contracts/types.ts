import {
  createMemoryRecordStore,
  type MemoryRecordStoreOptions,
  type RecordStore,
  type SaveResult,
  type StorageLike,
  type Stored
} from '../../shared/storage/recordStore';

export {
  createMemoryRecordStore,
  type MemoryRecordStoreOptions,
  type RecordStore,
  type SaveResult,
  type StorageLike,
  type Stored
};

export type StrictMutationResult = SaveResult;

/**
 * Outbox-capable write outcome for field reports, SOS and media.
 * `queued` explicitly indicates local outbox persistence awaiting server sync — never conflated with `saved`.
 */
export type QueuedMutationResult = 'queued' | 'saved' | 'refused' | 'failed';

export type RepositoryMode = 'local' | 'drill' | 'api';
export type ConnectionState = 'online' | 'offline' | 'connecting';

export interface RepositoryConnection {
  readonly mode: RepositoryMode;
  status(): ConnectionState;
  sessionId(): string;
  lastSyncedAt?(): number | null;
  subscribe(listener: () => void): () => void;
}
