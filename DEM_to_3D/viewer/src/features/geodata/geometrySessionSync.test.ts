import { describe, expect, it } from 'vitest';
import { createGisReadCoordinator } from './geometrySession';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('R-06: createGisReadCoordinator prevents out-of-order GIS snapshot overwrites', () => {
  it('drops a slow initial read that resolves after a newer SSE-triggered reload completes', async () => {
    const coordinator = createGisReadCoordinator();
    const initialReq = deferred<string>();
    const sseReq = deferred<string>();
    const applied: string[] = [];
    const errors: unknown[] = [];
    let initialSignal: AbortSignal | undefined;
    let sseSignal: AbortSignal | undefined;
    let readyCount = 0;

    const p1 = coordinator.run(
      (signal) => {
        initialSignal = signal;
        return initialReq.promise;
      },
      {
        onSuccess: (v) => applied.push(v),
        onError: (e) => errors.push(e),
        onSettled: () => {
          readyCount += 1;
        }
      }
    );

    const p2 = coordinator.run(
      (signal) => {
        sseSignal = signal;
        return sseReq.promise;
      },
      {
        onSuccess: (v) => applied.push(v),
        onError: (e) => errors.push(e),
        onSettled: () => {
          readyCount += 1;
        }
      }
    );

    // Starting the SSE reload must immediately abort the superseded initial read
    expect(initialSignal?.aborted).toBe(true);
    expect(sseSignal?.aborted).toBe(false);

    // Newer SSE reload resolves first with V2
    sseReq.resolve('snapshot-v2');
    await p2;
    expect(applied).toEqual(['snapshot-v2']);
    expect(readyCount).toBe(1);

    // Slow initial read resolves AFTER SSE reload with stale V1 (even ignoring AbortSignal)
    initialReq.resolve('snapshot-v1-stale');
    await p1;

    // Stale V1 MUST NOT overwrite V2 or fire errors
    expect(applied).toEqual(['snapshot-v2']);
    expect(errors).toEqual([]);
    expect(readyCount).toBe(1);
  });

  it('ignores stale read rejections and invalidates in-flight reads when a local write commits', async () => {
    const coordinator = createGisReadCoordinator();
    const readReq = deferred<string>();
    const applied: string[] = [];
    const errors: unknown[] = [];
    let seenSignal: AbortSignal | undefined;

    const p1 = coordinator.run(
      (signal) => {
        seenSignal = signal;
        return readReq.promise;
      },
      {
        onSuccess: (v) => applied.push(v),
        onError: (e) => errors.push(e)
      }
    );

    // Local write invalidates any in-flight read started before commit
    coordinator.invalidate();
    expect(seenSignal?.aborted).toBe(true);

    readReq.reject(new Error('stale network failure'));
    await p1;
    expect(applied).toEqual([]);
    expect(errors).toEqual([]);

    // Subsequent reload after local write succeeds normally
    await coordinator.run(async () => 'snapshot-v3', {
      onSuccess: (v) => applied.push(v),
      onError: (e) => errors.push(e)
    });
    expect(applied).toEqual(['snapshot-v3']);

    // Dispose blocks any later read or resolution
    const lateReq = deferred<string>();
    const pLate = coordinator.run(() => lateReq.promise, {
      onSuccess: (v) => applied.push(v)
    });
    coordinator.dispose();
    lateReq.resolve('after-unmount');
    await pLate;
    expect(applied).toEqual(['snapshot-v3']);
  });
});
