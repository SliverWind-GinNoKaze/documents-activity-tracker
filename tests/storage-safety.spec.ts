import { expect, it } from 'bun:test';
import { DEFAULT_SETTINGS } from '../src/core/defaults';
import { activityStateFromProperties } from '../src/core/activityImport';
import { vaultStorage } from '../src/data/snapshot';
import { readLiveSnapshot, writeLiveSnapshot, LIVE_SNAPSHOT_VERSION } from '../src/data/liveTimerSnapshot';
import { ReadTimeStore } from '../src/data/ReadTimeStore';
import { MemoryAdapter } from './helpers/memory-adapter';

it('snapshots are isolated by vault and clear only the current vault', () => {
  function vault() {
    const values = new Map<string, unknown>();
    return vaultStorage({
      loadLocalStorage: key => values.get(key),
      saveLocalStorage: (key, value) => { if (value === null) values.delete(key); else values.set(key, value); },
    });
  }
  const first = vault(), second = vault();
  const manual = { startedAt: '2026-12-01 08:00:00', elapsedMs: 10, pausedMs: 0, pauses: [], flags: [], running: true };
  writeLiveSnapshot({ version: LIVE_SNAPSHOT_VERSION, savedAt: 1, manual }, first);
  expect(readLiveSnapshot(second)).toBeNull();
  writeLiveSnapshot(null, second);
  expect(readLiveSnapshot(first)?.manual).toEqual(manual);
  writeLiveSnapshot(null, first);
  expect(readLiveSnapshot(first)).toBeNull();
});

it('rejects broken event, edit, and session payloads before merging', () => {
  const valid = { type: 'start', time: '2026-12-01 08:00:00', file: 'test.md' };
  const doc = (events: unknown[], edits: unknown[]) => activityStateFromProperties({ activity_type: 'document', details: { events, edits } });
  expect(doc([valid], []).events).toEqual([valid]);
  expect(() => doc([valid, null], [])).toThrow();
  expect(() => doc([{ ...valid, syncDevice: 1 }], [])).toThrow();
  expect(() => doc([valid], [{}])).toThrow();
  expect(() => activityStateFromProperties({ activity_type: 'manual', details: { id: 'x' } })).toThrow();
});

it('uses the actual plugin folder for migration backups', async () => {
  const adapter = Object.assign(new MemoryAdapter(), { pluginDir: 'private-config/plugins/tracker' });
  await adapter.saveData({ version: 2, records: {}, timeline: [] });
  const store = new ReadTimeStore(adapter, { ...DEFAULT_SETTINGS, dataFilePath: '' });
  const { backupPath } = await store.load();
  expect(backupPath?.startsWith(adapter.pluginDir + '/data.json.backup-v2-')).toBe(true);
  expect(JSON.parse(await adapter.read(backupPath!)).version).toBe(2);
});

it('does not overwrite malformed files or migrate without a successful backup', async () => {
  const adapter = new MemoryAdapter();
  const path = 'records.json';
  const store = new ReadTimeStore(adapter, { ...DEFAULT_SETTINGS, dataFilePath: path });
  adapter.seedText(path, '{');
  expect(await store.load().catch((error: unknown) => error instanceof SyntaxError)).toBe(true);
  await store.save();
  expect(await adapter.read(path)).toBe('{');
  const old = JSON.stringify({ version: 2, records: {}, timeline: [] });
  adapter.seedText(path, old);
  adapter.write = async () => { throw new Error('backup failed'); };
  expect(await store.load().catch((error: unknown) => error instanceof Error && error.message)).toBe('backup failed');
  expect(await adapter.read(path)).toBe(old);
});

it('aborted pending writes reject and release the connection', async () => {
  const { PendingBuffer } = await import('../src/data/pendingBuffer');
  const { silentLogger } = await import('../src/core/logger');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  let closed = 0;
  const db = {
    close() { closed++; },
    transaction() {
      const tx = { objectStore: () => ({ put() {} }), onabort: () => {} };
      queueMicrotask(() => tx.onabort());
      return tx;
    },
  };
  const idb = {
    open() {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: idb });
  try {
    const pending = new PendingBuffer(silentLogger, 'test.sqlite');
    expect(await pending.write(new ArrayBuffer(4)).catch((error: unknown) => error instanceof Error)).toBe(true);
    expect(closed).toBe(1);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});
