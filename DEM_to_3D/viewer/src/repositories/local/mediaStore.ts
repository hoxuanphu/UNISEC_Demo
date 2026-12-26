import type {
  MediaRepo,
  MediaVerificationStatus,
  QueuedMutationResult,
  SaveResult,
  StoredMediaRecord
} from '../contracts';
import { getDefaultDearDatabase, type DearLocalDatabase } from './database';

export type StoredMediaBlobRow = StoredMediaRecord & {
  blob?: Blob;
  uploadAttempts?: number;
  lastError?: string;
};

export interface MediaUploadTransport {
  presign(meta: StoredMediaRecord): Promise<{ mediaId: string; uploadUrl: string }>;
  put(uploadUrl: string, blob: Blob, meta: StoredMediaRecord): Promise<void>;
  complete(mediaId: string, meta: StoredMediaRecord): Promise<'verified' | 'rejected'>;
}

export type MediaUploadSummary = {
  uploadedIds: string[];
  interruptedIds: string[];
  rejectedIds: string[];
  previewOnlyIds: string[];
};

export async function sha256Hex(input: Uint8Array | ArrayBuffer | Blob | string): Promise<string> {
  let bytes: Uint8Array;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    bytes = new Uint8Array(await input.arrayBuffer());
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
}

export function decodeBase64DataUrl(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Invalid data URL');
  const b64 = dataUrl.slice(comma + 1);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function stripBlob(row: StoredMediaBlobRow): StoredMediaRecord {
  const { blob: _blob, uploadAttempts: _attempts, lastError: _err, ...meta } = row;
  void _blob;
  void _attempts;
  void _err;
  return meta;
}

/** Local IndexedDB-backed Blob media repository (`mediaBlobs` store). */
export function createLocalMediaRepo(db: DearLocalDatabase = getDefaultDearDatabase()): MediaRepo {
  return {
    async putBlob(meta: StoredMediaRecord, blob: Blob): Promise<QueuedMutationResult> {
      try {
        const row: StoredMediaBlobRow = meta.verificationStatus === 'preview_only' ? { ...meta } : { ...meta, blob };
        await db.transaction(['mediaBlobs'], 'readwrite', (tx) =>
          tx.store('mediaBlobs').put(row as unknown as Record<string, unknown>)
        );
        return 'queued';
      } catch {
        return 'failed';
      }
    },
    async getBlob(id: string): Promise<Blob | null> {
      const row = await db.transaction(['mediaBlobs'], 'readonly', (tx) =>
        tx.store('mediaBlobs').get<StoredMediaBlobRow>(id)
      );
      if (!row || row.verificationStatus === 'preview_only') return null;
      return row.blob ?? null;
    },
    async getMeta(id: string): Promise<StoredMediaRecord | null> {
      const row = await db.transaction(['mediaBlobs'], 'readonly', (tx) =>
        tx.store('mediaBlobs').get<StoredMediaBlobRow>(id)
      );
      return row ? stripBlob(row) : null;
    },
    async remove(id: string): Promise<SaveResult> {
      try {
        await db.transaction(['mediaBlobs'], 'readwrite', (tx) => tx.store('mediaBlobs').delete(id));
        return 'saved';
      } catch {
        return 'failed';
      }
    }
  };
}

/**
 * Record a legacy JPEG-preview-only photo in `mediaBlobs` with distinct `originalSha256`
 * and `previewSha256`, marked `preview_only`. Never fabricates original file bytes.
 */
export async function registerLegacyPreviewOnly(
  db: DearLocalDatabase,
  input: {
    id: string;
    incidentVersion: string;
    ownerId: string;
    mime: string;
    byteLength: number;
    originalSha256: string;
    previewDataUrl: string;
    createdAt: string;
  }
): Promise<StoredMediaRecord> {
  const previewSha256 = await sha256Hex(decodeBase64DataUrl(input.previewDataUrl));
  const record: StoredMediaRecord = {
    id: input.id,
    incidentVersion: input.incidentVersion,
    ownerId: input.ownerId,
    mediaType: 'photo',
    mime: input.mime,
    byteLength: input.byteLength,
    originalSha256: input.originalSha256,
    previewSha256,
    verificationStatus: 'preview_only',
    createdAt: input.createdAt
  };
  await db.transaction(['mediaBlobs'], 'readwrite', (tx) =>
    tx.store('mediaBlobs').put(record as unknown as Record<string, unknown>)
  );
  return record;
}

/**
 * Upload pending media Blobs for a single `(incidentVersion, ownerId)` scope.
 * Keeps Blobs intact on network interruption so subsequent calls resume only pending files.
 */
export async function uploadPendingMedia(
  db: DearLocalDatabase,
  transport: MediaUploadTransport,
  scope: { incidentVersion: string; ownerId: string; mediaIds?: readonly string[] }
): Promise<MediaUploadSummary> {
  const all = await db.transaction(['mediaBlobs'], 'readonly', (tx) =>
    tx.store('mediaBlobs').getAll<StoredMediaBlobRow>()
  );
  const filterSet = scope.mediaIds ? new Set(scope.mediaIds) : null;
  const scoped = all.filter(
    (row) =>
      row.incidentVersion === scope.incidentVersion &&
      row.ownerId === scope.ownerId &&
      (!filterSet || filterSet.has(row.id))
  );

  const summary: MediaUploadSummary = {
    uploadedIds: [],
    interruptedIds: [],
    rejectedIds: [],
    previewOnlyIds: []
  };

  for (const row of scoped) {
    if (row.verificationStatus === 'verified') continue;
    if (row.verificationStatus === 'preview_only') {
      summary.previewOnlyIds.push(row.id);
      continue;
    }
    if (!row.blob) {
      summary.interruptedIds.push(row.id);
      continue;
    }
    const meta = stripBlob(row);
    try {
      const presigned = await transport.presign(meta);
      await transport.put(presigned.uploadUrl, row.blob, meta);
      const status: MediaVerificationStatus = await transport.complete(presigned.mediaId, meta);
      await db.transaction(['mediaBlobs'], 'readwrite', (tx) =>
        tx.store('mediaBlobs').put({
          ...row,
          verificationStatus: status,
          uploadAttempts: (row.uploadAttempts ?? 0) + 1,
          lastError: status === 'verified' ? undefined : 'Verification rejected'
        } as unknown as Record<string, unknown>)
      );
      if (status === 'verified') summary.uploadedIds.push(row.id);
      else summary.rejectedIds.push(row.id);
    } catch (error) {
      await db.transaction(['mediaBlobs'], 'readwrite', (tx) =>
        tx.store('mediaBlobs').put({
          ...row,
          verificationStatus: 'pending',
          uploadAttempts: (row.uploadAttempts ?? 0) + 1,
          lastError: error instanceof Error ? error.message : 'Upload interrupted'
        } as unknown as Record<string, unknown>)
      );
      summary.interruptedIds.push(row.id);
    }
  }

  return summary;
}

/** Simulated presign/PUT/complete media transport used until the platform API lands in T13. */
export function createSimulatedMediaUploadTransport(
  options: {
    failPutForId?: (id: string) => Error | null;
    rejectCompleteForId?: (id: string) => boolean;
  } = {}
): MediaUploadTransport & {
  uploadCalls: number;
  completedIds: string[];
  storedBlobs: Map<string, Blob>;
} {
  const storedBlobs = new Map<string, Blob>();
  const completedIds: string[] = [];
  let uploadCalls = 0;

  return {
    get uploadCalls() {
      return uploadCalls;
    },
    completedIds,
    storedBlobs,
    async presign(meta) {
      return { mediaId: meta.id, uploadUrl: `simulated://private-media/${meta.incidentVersion}/${meta.id}` };
    },
    async put(_uploadUrl, blob, meta) {
      uploadCalls += 1;
      const err = options.failPutForId?.(meta.id);
      if (err) throw err;
      storedBlobs.set(meta.id, blob);
    },
    async complete(mediaId, meta) {
      if (options.rejectCompleteForId?.(mediaId)) return 'rejected';
      const uploaded = storedBlobs.get(mediaId);
      if (!uploaded) return 'rejected';
      const actualSha = await sha256Hex(uploaded);
      if (actualSha !== meta.originalSha256) return 'rejected';
      completedIds.push(mediaId);
      return 'verified';
    }
  };
}
