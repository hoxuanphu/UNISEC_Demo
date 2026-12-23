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
  it('returns the same snapshot until the record changes', () => {
    const { open } = browser({ log: '["a"]' }),
      store = open();
    const before = store.snapshot();
    expect(store.snapshot()).toBe(before);
    expect(store.update((entries) => [...entries, 'b'])).toBe(true);
    expect(store.snapshot()).toEqual({ value: ['a', 'b'], error: false });
  });
  it('adds to entries saved by another window instead of replacing them', () => {
    const { items, open, elsewhere } = browser({ log: '["a"]' }),
      store = open(),
      changed = vi.fn();
    store.snapshot();
    const stop = store.subscribe(changed);
    elsewhere('["a","other"]');
    expect(changed).toHaveBeenCalledTimes(1);
    items.set('log', '["a","other","unannounced"]');
    store.update((entries) => [...entries, 'mine']);
    expect(JSON.parse(items.get('log')!)).toEqual(['a', 'other', 'unannounced', 'mine']);
    stop();
    elsewhere('[]');
    expect(changed).toHaveBeenCalledTimes(2);
  });
  it('tells other stores of the same record in this window', () => {
    const { open } = browser(),
      first = open(),
      second = open(),
      changed = vi.fn();
    second.subscribe(changed);
    first.update(() => ['a']);
    expect(changed).toHaveBeenCalledOnce();
    expect(second.snapshot().value).toEqual(['a']);
  });
  it('never overwrites content it cannot restore', () => {
    const { items, open } = browser({ log: '{"newer":true}' });
    const strict = open(),
      session = open(true);
    expect(strict.snapshot()).toEqual({ value: [], error: true });
    expect(strict.update(() => ['a'])).toBe(false);
    expect(session.update(() => ['a'])).toBe(false);
    expect(session.snapshot()).toEqual({ value: ['a'], error: true });
    expect(items.get('log')).toBe('{"newer":true}');
    expect(session.clear()).toBe(true);
    expect(session.snapshot()).toEqual({ value: [], error: false });
  });
  it('keeps an unsaved change in this window and saves it with the next one', () => {
    const { items, flags, open } = browser(),
      store = open(true),
      changed = vi.fn();
    store.subscribe(changed);
    flags.writable = false;
    expect(store.update(() => ['a'])).toBe(false);
    expect(store.snapshot()).toEqual({ value: ['a'], error: true });
    expect(changed).toHaveBeenCalledOnce();
    flags.writable = true;
    expect(store.update((entries) => [...entries, 'b'])).toBe(true);
    expect(JSON.parse(items.get('log')!)).toEqual(['a', 'b']);
  });
  it('works for the session when storage is denied', () => {
    const { flags, open } = browser();
    flags.readable = flags.writable = false;
    const store = open(true);
    expect(store.snapshot()).toEqual({ value: [], error: true });
    store.update(() => ['a']);
    expect(store.snapshot().value).toEqual(['a']);
  });
  it('refuses or leaves a record without writing', () => {
    const { items, open } = browser({ log: '["a"]' }),
      store = open();
    expect(store.update(() => null)).toBe(false);
    expect(store.update((entries) => entries)).toBe(true);
    expect(items.get('log')).toBe('["a"]');
  });
});
