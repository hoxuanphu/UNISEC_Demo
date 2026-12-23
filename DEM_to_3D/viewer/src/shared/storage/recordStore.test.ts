import { describe, expect, it, vi } from 'vitest';
import { browserRecordStore } from './recordStore';

function browser(saved: Record<string, string> = {}) {
  const items = new Map(Object.entries(saved)),
    events = new EventTarget();
  const flags = { readable: true, writable: true };
  const storage = {
    getItem: (key: string) => {
      if (!flags.readable) throw new Error('Denied');
      return items.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (!flags.writable) throw new Error('Quota');
      items.set(key, value);
    },
    removeItem: (key: string) => {
      if (!flags.writable) throw new Error('Denied');
      items.delete(key);
    }
  };
  const open = (keepUnsaved = false) =>
    browserRecordStore<string[]>({
      key: 'log',
      empty: [],
      keepUnsaved,
      storage: () => storage,
      events: () => events,
      decode: (text) => {
        const raw = JSON.parse(text);
        if (!Array.isArray(raw)) throw new Error('Invalid');
        return raw;
      }
    });
  /** A write from another window arrives with a storage event. */
  const elsewhere = (value: string) => {
    items.set('log', value);
    events.dispatchEvent(Object.assign(new Event('storage'), { key: 'log' }));
  };
  return { items, flags, open, elsewhere };
}

describe('browser record store', () => {
  it('returns the same snapshot until the record changes', async () => {
    const { open } = browser({ log: '["a"]' }),
      store = open();
    const before = store.snapshot();
    expect(store.snapshot()).toBe(before);
    expect(await store.update((entries) => [...entries, 'b'])).toBe('saved');
    expect(store.snapshot()).toEqual({ value: ['a', 'b'], error: false });
  });
  it('adds to entries saved by another window instead of replacing them', async () => {
    const { items, open, elsewhere } = browser({ log: '["a"]' }),
      store = open(),
      changed = vi.fn();
    store.snapshot();
    const stop = store.subscribe(changed);
    elsewhere('["a","other"]');
    expect(changed).toHaveBeenCalledTimes(1);
    items.set('log', '["a","other","unannounced"]');
    await store.update((entries) => [...entries, 'mine']);
    expect(JSON.parse(items.get('log')!)).toEqual(['a', 'other', 'unannounced', 'mine']);
    stop();
    elsewhere('[]');
    expect(changed).toHaveBeenCalledTimes(2);
  });
  it('tells other stores of the same record in this window', async () => {
    const { open } = browser(),
      first = open(),
      second = open(),
      changed = vi.fn();
    second.subscribe(changed);
    await first.update(() => ['a']);
    expect(changed).toHaveBeenCalledOnce();
    expect(second.snapshot().value).toEqual(['a']);
  });
  it('never overwrites content it cannot restore', async () => {
    const { items, open } = browser({ log: '{"newer":true}' });
    const strict = open(),
      session = open(true);
    expect(strict.snapshot()).toEqual({ value: [], error: true });
    expect(await strict.update(() => ['a'])).toBe('failed');
    expect(await session.update(() => ['a'])).toBe('failed');
    expect(session.snapshot()).toEqual({ value: ['a'], error: true });
    expect(items.get('log')).toBe('{"newer":true}');
    expect(await session.clear()).toBe('saved');
    expect(session.snapshot()).toEqual({ value: [], error: false });
  });
  it('keeps an unsaved change in this window and saves it with the next one', async () => {
    const { items, flags, open } = browser(),
      store = open(true),
      changed = vi.fn();
    store.subscribe(changed);
    flags.writable = false;
    expect(await store.update(() => ['a'])).toBe('failed');
    expect(store.snapshot()).toEqual({ value: ['a'], error: true });
    expect(changed).toHaveBeenCalledOnce();
    flags.writable = true;
    expect(await store.update((entries) => [...entries, 'b'])).toBe('saved');
    expect(JSON.parse(items.get('log')!)).toEqual(['a', 'b']);
  });
  it('works for the session when storage is denied', async () => {
    const { flags, open } = browser();
    flags.readable = flags.writable = false;
    const store = open(true);
    expect(store.snapshot()).toEqual({ value: [], error: true });
    await store.update(() => ['a']);
    expect(store.snapshot().value).toEqual(['a']);
  });
  it('refuses or leaves a record without writing', async () => {
    const { items, open } = browser({ log: '["a"]' }),
      store = open();
    expect(await store.update(() => null)).toBe('refused');
    expect(await store.update((entries) => entries)).toBe('saved');
    expect(items.get('log')).toBe('["a"]');
  });
});
