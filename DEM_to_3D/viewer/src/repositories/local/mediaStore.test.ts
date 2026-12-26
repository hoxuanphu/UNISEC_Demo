import { describe, expect, it } from 'vitest';
import { createMemoryDearDatabase } from './database';
import {
  createLocalMediaRepo,
  createSimulatedMediaUploadTransport,
  registerLegacyPreviewOnly,
  sha256Hex,
  uploadPendingMedia
} from './mediaStore';

describe('local mediaStore (T09)', () => {
  it('stores original Blob in IndexedDB with separate originalSha256 and previewSha256', async () => {
    const db = createMemoryDearDatabase();
    const repo = createLocalMediaRepo(db);
    const originalBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
    const previewBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const originalSha256 = await sha256Hex(originalBytes);
    const previewSha256 = await sha256Hex(previewBytes);
    expect(originalSha256).not.toBe(previewSha256);

    const blob = new Blob([originalBytes], { type: 'image/jpeg' });
    const result = await repo.putBlob(
      {
        id: 'media-1',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        mediaType: 'photo',
        mime: 'image/jpeg',
        byteLength: originalBytes.byteLength,
        originalSha256,
        previewSha256,
        verificationStatus: 'pending',
        createdAt: '2026-10-15T01:00:00Z'
      },
      blob
    );
    expect(result).toBe('queued');

    const loadedMeta = await repo.getMeta('media-1');
    expect(loadedMeta?.originalSha256).toBe(originalSha256);
    expect(loadedMeta?.previewSha256).toBe(previewSha256);
    expect(loadedMeta?.verificationStatus).toBe('pending');

    const loadedBlob = await repo.getBlob('media-1');
    expect(loadedBlob).not.toBeNull();
    expect(new Uint8Array(await loadedBlob!.arrayBuffer())).toEqual(originalBytes);
  });

  it('marks legacy preview-only photos as preview_only without fabricating original bytes', async () => {
    const db = createMemoryDearDatabase();
    const repo = createLocalMediaRepo(db);
    const originalSha = 'a'.repeat(64);
    const previewDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

    const meta = await registerLegacyPreviewOnly(db, {
      id: 'legacy-photo-1',
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a',
      mime: 'image/jpeg',
      byteLength: 420_000,
      originalSha256: originalSha,
      previewDataUrl,
      createdAt: '2026-10-14T00:00:00Z'
    });

    expect(meta.verificationStatus).toBe('preview_only');
    expect(meta.originalSha256).toBe(originalSha);
    expect(meta.previewSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(meta.previewSha256).not.toBe(originalSha);
    expect(await repo.getBlob('legacy-photo-1')).toBeNull();

    const transport = createSimulatedMediaUploadTransport();
    const summary = await uploadPendingMedia(db, transport, {
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a'
    });
    expect(summary.uploadedIds).toEqual([]);
    expect(summary.previewOnlyIds).toEqual(['legacy-photo-1']);
    expect(transport.uploadCalls).toBe(0);
  });

  it('keeps Blob intact on interrupted upload and resumes only pending files on retry', async () => {
    const db = createMemoryDearDatabase();
    const repo = createLocalMediaRepo(db);
    const bytes1 = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
    const bytes2 = new Uint8Array([0xff, 0xd8, 0xff, 4, 5, 6]);
    const sha1 = await sha256Hex(bytes1);
    const sha2 = await sha256Hex(bytes2);

    await repo.putBlob(
      {
        id: 'photo-1',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        mediaType: 'photo',
        mime: 'image/jpeg',
        byteLength: bytes1.byteLength,
        originalSha256: sha1,
        verificationStatus: 'pending',
        createdAt: '2026-10-15T01:00:00Z'
      },
      new Blob([bytes1], { type: 'image/jpeg' })
    );
    await repo.putBlob(
      {
        id: 'photo-2',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        mediaType: 'photo',
        mime: 'image/jpeg',
        byteLength: bytes2.byteLength,
        originalSha256: sha2,
        verificationStatus: 'pending',
        createdAt: '2026-10-15T01:00:05Z'
      },
      new Blob([bytes2], { type: 'image/jpeg' })
    );

    let failSecond = true;
    const transport = createSimulatedMediaUploadTransport({
      failPutForId: (id) => (id === 'photo-2' && failSecond ? new Error('Network interrupted') : null)
    });

    const first = await uploadPendingMedia(db, transport, {
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a'
    });
    expect(first.uploadedIds).toEqual(['photo-1']);
    expect(first.interruptedIds).toEqual(['photo-2']);
    expect((await repo.getMeta('photo-1'))?.verificationStatus).toBe('verified');
    expect((await repo.getMeta('photo-2'))?.verificationStatus).toBe('pending');
    expect(await repo.getBlob('photo-2')).not.toBeNull();

    failSecond = false;
    const second = await uploadPendingMedia(db, transport, {
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-a'
    });
    expect(second.uploadedIds).toEqual(['photo-2']);
    expect(second.interruptedIds).toEqual([]);
    expect((await repo.getMeta('photo-2'))?.verificationStatus).toBe('verified');
    // photo-1 was already verified so only 2 total uploads succeeded (+ 1 failed attempt on photo-2).
    expect(transport.completedIds).toEqual(['photo-1', 'photo-2']);
  });

  it('isolates pending media uploads strictly by incidentVersion and ownerId', async () => {
    const db = createMemoryDearDatabase();
    const repo = createLocalMediaRepo(db);
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]);
    const sha = await sha256Hex(bytes);

    await repo.putBlob(
      {
        id: 'voice-a',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-a',
        mediaType: 'voice',
        mime: 'audio/webm',
        byteLength: bytes.byteLength,
        originalSha256: sha,
        verificationStatus: 'pending',
        createdAt: '2026-10-15T01:00:00Z'
      },
      new Blob([bytes], { type: 'audio/webm' })
    );
    await repo.putBlob(
      {
        id: 'voice-b',
        incidentVersion: 'che-tao-v0.3',
        ownerId: 'resident-b',
        mediaType: 'voice',
        mime: 'audio/webm',
        byteLength: bytes.byteLength,
        originalSha256: sha,
        verificationStatus: 'pending',
        createdAt: '2026-10-15T01:00:00Z'
      },
      new Blob([bytes], { type: 'audio/webm' })
    );

    const transport = createSimulatedMediaUploadTransport();
    const result = await uploadPendingMedia(db, transport, {
      incidentVersion: 'che-tao-v0.3',
      ownerId: 'resident-b'
    });
    expect(result.uploadedIds).toEqual(['voice-b']);
    expect((await repo.getMeta('voice-a'))?.verificationStatus).toBe('pending');
    expect((await repo.getMeta('voice-b'))?.verificationStatus).toBe('verified');
  });
});
