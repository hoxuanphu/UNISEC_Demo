import type {
  MediaRepo,
  MediaVerificationStatus,
  QueuedMutationResult,
  SaveResult,
  StoredMediaRecord
} from '../contracts';
import type { DearLocalDatabase } from '../local/database';
import { createLocalMediaRepo, sha256Hex } from '../local/mediaStore';
import { ApiHttpError, resolveApiUrl, type ApiClient } from './apiClient';

export type VerifiedUploadResult = {
  mediaId: string;
  status: MediaVerificationStatus;
  byteLength: number;
  sha256: string;
};

export type SignedMediaDownload = {
  mediaId: string;
  url: string;
  expiresAt: string;
  mime: string;
  byteLength: number;
};

export interface ApiMediaRepo extends MediaRepo {
  uploadVerified(meta: StoredMediaRecord, blob: Blob, signal?: AbortSignal): Promise<VerifiedUploadResult>;
  getSignedDownloadUrl(mediaId: string, signal?: AbortSignal): Promise<SignedMediaDownload>;
}

type PresignResponse = {
  mediaId: string;
  uploadUrl: string;
  expiresAt: string;
};

type CompleteResponse = {
  mediaId: string;
  verificationStatus: MediaVerificationStatus;
  byteLength: number;
  sha256: string;
};

/**
 * Private media repository executing the 3-step verified upload pipeline:
 * 1) `POST /api/v1/media/presign`
 * 2) `PUT {uploadUrl}` (token-authorized raw bytes, no Bearer header)
 * 3) `POST /api/v1/media/{mediaId}/complete`
 *
 * Also retains a lazy local IndexedDB staging store for offline capture before sync.
 */
export function createApiMediaRepo(
  client: ApiClient,
  getIncidentId: () => string | null,
  localDb?: DearLocalDatabase
): ApiMediaRepo {
  let localRepo: MediaRepo | null = null;
  const local = (): MediaRepo => {
    if (!localRepo) localRepo = createLocalMediaRepo(localDb);
    return localRepo;
  };

  return {
    putBlob: (meta: StoredMediaRecord, blob: Blob): Promise<QueuedMutationResult> => local().putBlob(meta, blob),
    getBlob: (id: string): Promise<Blob | null> => local().getBlob(id),
    getMeta: (id: string): Promise<StoredMediaRecord | null> => local().getMeta(id),
    remove: (id: string): Promise<SaveResult> => local().remove(id),

    async uploadVerified(meta: StoredMediaRecord, blob: Blob, signal?: AbortSignal): Promise<VerifiedUploadResult> {
      const incidentId = getIncidentId();
      if (!incidentId) throw new Error('No active incident selected');
      const buffer = await blob.arrayBuffer();
      const byteLength = buffer.byteLength;
      const sha256 = await sha256Hex(buffer);
      const mime = meta.mime || blob.type || 'application/octet-stream';

      const presigned = await client.json<PresignResponse>('/api/v1/media/presign', {
        method: 'POST',
        signal,
        json: {
          incidentId,
          mediaType: meta.mediaType,
          mime,
          byteLength,
          sha256
        }
      });

      await client.request(presigned.uploadUrl, {
        method: 'PUT',
        auth: false,
        retryOn401: false,
        signal,
        headers: { 'Content-Type': mime },
        body: blob
      });

      const completed = await client.json<CompleteResponse>(
        `/api/v1/media/${encodeURIComponent(presigned.mediaId)}/complete`,
        { method: 'POST', signal }
      );

      return {
        mediaId: completed.mediaId,
        status: completed.verificationStatus,
        byteLength: completed.byteLength,
        sha256: completed.sha256
      };
    },

    async getSignedDownloadUrl(mediaId: string, signal?: AbortSignal): Promise<SignedMediaDownload> {
      const result = await client.json<SignedMediaDownload & { verificationStatus?: MediaVerificationStatus }>(
        `/api/v1/media/${encodeURIComponent(mediaId)}/url`,
        { signal }
      );
      if (result.verificationStatus && result.verificationStatus !== 'verified') {
        throw new ApiHttpError(409, 'media_not_verified', result, `Media ${mediaId} is not verified`);
      }
      if (!result.url) {
        throw new ApiHttpError(409, 'media_not_verified', result, `Signed download URL missing for ${mediaId}`);
      }
      return {
        mediaId: result.mediaId,
        url: resolveApiUrl(client.baseUrl, result.url),
        expiresAt: result.expiresAt,
        mime: result.mime,
        byteLength: result.byteLength
      };
    }
  };
}
