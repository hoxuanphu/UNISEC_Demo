/** Preserve the resource and HTTP status for actionable startup diagnostics. */
export class DataRequestError extends Error {
  constructor(
    public readonly url: string,
    public readonly status?: number,
    cause?: unknown
  ) {
    super(
      status
        ? `Data request failed (${status}): ${url}`
        : `Data request failed: ${url}${cause instanceof Error ? ` (${cause.message})` : ''}`,
      { cause }
    );
    this.name = 'DataRequestError';
  }
}

/** Bound both the connection and body read, and cancel work when its owner closes. */
export async function readResponse(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 10000,
  headers?: HeadersInit
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => controller.abort(new Error('Data request timed out')), timeoutMs);
  try {
    controller.signal.throwIfAborted();
    const init: RequestInit = headers ? { signal: controller.signal, headers } : { signal: controller.signal };
    const response = await fetch(url, init);
    if (!response.ok) throw new DataRequestError(url, response.status);
    const bytes = await response.arrayBuffer();
    controller.signal.throwIfAborted();
    return new Response(bytes, { status: response.status, headers: response.headers });
  } catch (error) {
    if (signal?.aborted || error instanceof DataRequestError) throw error;
    throw new DataRequestError(url, undefined, error);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Download a large binary (elevation grids). Slow links may take longer than any fixed budget,
 * so the request is cancelled only when the transfer stalls.
 */
export async function readBinary(
  url: string,
  { signal, idleMs = 20000, headers }: { signal?: AbortSignal; idleMs?: number; headers?: HeadersInit } = {}
): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('Data request stalled')), idleMs);
  };
  try {
    controller.signal.throwIfAborted();
    arm();
    // Map symbols, roads and imagery go first on a shared connection.
    const init: RequestInit = headers
      ? { signal: controller.signal, priority: 'low', headers }
      : { signal: controller.signal, priority: 'low' };
    const response = await fetch(url, init);
    if (!response.ok) throw new DataRequestError(url, response.status);
    if (!response.body) return await response.arrayBuffer();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      arm();
    }
    controller.signal.throwIfAborted();
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
