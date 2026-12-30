import { describe, expect, test } from 'bun:test';
import { mergeAccessRecords } from '../src/core/accessIndex';

describe('centralized access index', () => {
  test('keeps renamed links, ignores deleted source paths, and uses latest known time', () => {
    const resolve = (ref: string): string | null => ({
      '[[Renamed]]': 'Notes/Renamed.md',
      'Notes/Renamed.md': 'Notes/Renamed.md',
      '[[Notes/Renamed.md]]': 'Notes/Renamed.md',
    }[ref] ?? null);
    const source = {
      'Notes/Old.md': { lastReadAt: '2026-12-05 12:00:00' },
      'Notes/Renamed.md': { lastReadAt: '2026-12-04 12:00:00' },
    };
    const result = mergeAccessRecords([{ note: '[[Renamed]]', accessTime: '2026-12-03 12:00:00' }], source, resolve);
    expect(result).toEqual([{ note: '[[Notes/Renamed.md]]', accessTime: '2026-12-04 12:00:00' }]);
    expect(mergeAccessRecords(result, source, resolve)).toEqual(result);
  });
  test('does not overwrite newer mirror data with older history', () => {
    expect(mergeAccessRecords([{ note: '[[A.md]]', accessTime: '2026-12-05 12:00:00' }],
      { 'A.md': { lastReadAt: '2026-12-04 12:00:00' } }, () => 'A.md')[0].accessTime).toBe('2026-12-05 12:00:00');
  });
  test('fails on malformed mirror instead of replacing it', () => {
    expect(() => mergeAccessRecords([{ note: 'A', accessTime: 'yesterday' }], {}, () => null)).toThrow();
    expect(() => mergeAccessRecords({}, {}, () => null)).toThrow();
  });
});
