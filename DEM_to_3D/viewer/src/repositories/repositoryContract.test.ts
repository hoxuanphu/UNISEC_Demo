import { describe, expect, it, vi } from 'vitest';
import {
  createMemoryRecordStore,
  type FieldReportRepo,
  type QueuedMutationResult,
  type RecordStore,
  type StrictMutationResult
} from './contracts';

function createChannelStore<T>(
  shared: Map<string, string>,
  events: EventTarget,
  key: string,
  empty: T,
  decode: (text: string) => T
): RecordStore<T> {
  return createMemoryRecordStore({
    key,
    empty,
    decode,
    storage: () => ({
      getItem: (k) => shared.get(k) ?? null,
      setItem: (k, v) => {
        shared.set(k, v);
      },
      removeItem: (k) => {
        shared.delete(k);
      }
    }),
    events: () => events
  });
}

describe('repository contracts', () => {
  it('maintains stable snapshot identity until data changes and propagates cross-tab updates', async () => {
    const shared = new Map<string, string>([['k', '["first"]']]);
    const events = new EventTarget();
    const decode = (text: string) => {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('Expected array');
      return parsed as string[];
    };
    const tabA = createChannelStore<string[]>(shared, events, 'k', [], decode);
    const tabB = createChannelStore<string[]>(shared, events, 'k', [], decode);

    const snap1 = tabA.snapshot();
    expect(tabA.snapshot()).toBe(snap1);
    expect(snap1).toEqual({ value: ['first'], error: false });

    const onTabB = vi.fn();
    const unsub = tabB.subscribe(onTabB);
    const result: StrictMutationResult = await tabA.update((items) => [...items, 'second']);
    expect(result).toBe('saved');
    expect(onTabB).toHaveBeenCalledTimes(1);
    expect(tabB.snapshot()).toEqual({ value: ['first', 'second'], error: false });

    // External storage event from another browser tab
    shared.set('k', '["first","second","third"]');
    events.dispatchEvent(Object.assign(new Event('storage'), { key: 'k' }));
    expect(onTabB).toHaveBeenCalledTimes(2);
    expect(tabB.snapshot().value).toEqual(['first', 'second', 'third']);
    unsub();
  });

  it('surfaces decode errors without overwriting unreadable records and honors write refusals', async () => {
    const shared = new Map<string, string>([['corrupt', '{"schema":99}']]);
    const events = new EventTarget();
    const store = createChannelStore<string[]>(shared, events, 'corrupt', [], (text) => {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('Corrupt payload');
      return parsed;
    });

    expect(store.snapshot()).toEqual({ value: [], error: true });
    expect(await store.update(() => ['overwrite'])).toBe('failed');
    expect(shared.get('corrupt')).toBe('{"schema":99}');

    const clean = createChannelStore<number>(shared, events, 'counter', 0, (text) => Number(JSON.parse(text)));
    expect(await clean.update(() => 5)).toBe('saved');
    expect(await clean.update(() => null)).toBe('refused');
    expect(clean.snapshot().value).toBe(5);
    expect(await clean.clear()).toBe('saved');
    expect(clean.snapshot().value).toBe(0);
  });

  it('distinguishes queued outbox mutations from server-saved acknowledgements in FieldReportRepo', async () => {
    const queued: string[] = [];
    const repo: Pick<FieldReportRepo, 'enqueueReport' | 'reviewReport'> = {
      async enqueueReport(item) {
        queued.push(item.idempotencyKey);
        return 'queued';
      },
      async reviewReport() {
        return 'saved';
      }
    };
    const submitOutcome: QueuedMutationResult = await repo.enqueueReport({
      id: 'rep-1',
      idempotencyKey: 'idem-1',
      incidentVersion: 'che-tao-2026-09-12-v0.3',
      ownerId: 'resident-1',
      sessionId: 'sess-1',
      createdAt: '2026-09-12T12:00:00+07:00',
      record: {
        id: 'rep-1',
        name: 'SOS',
        feature: { type: 'Feature', geometry: { type: 'Point', coordinates: [104.04, 21.71] }, properties: {} },
        role: 'reference',
        visible: true,
        source: { name: 'resident', format: 'coordinate', importedAt: '2026-09-12T12:00:00+07:00' }
      }
    });
    expect(submitOutcome).toBe('queued');
    expect(submitOutcome).not.toBe('saved');
    expect(queued).toEqual(['idem-1']);

    const reviewOutcome: StrictMutationResult = await repo.reviewReport!('rep-1', 'checked', 'ok', 1);
    expect(reviewOutcome).toBe('saved');
  });
});
