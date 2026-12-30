import { expect, it } from 'bun:test';
import { accountHistory, countdownHistory, manualHistory } from '../src/ui/accountHistory';
import { buildFileRecords } from '../src/core/timeline';
import { eventHistory, type RecordEdit } from '../src/core/recordEditing';
import { dayAccount, weekAccount } from '../src/core/account';
import { parseSessionStartTime } from '../src/core/time';
import type { TimelineEvent } from '../src/core/types';

const day = '2026-11-01';
const at = (minute: number) => day + ' 10:' + String(minute).padStart(2, '0') + ':00';
const now = new Date(day + 'T11:00:00').getTime();
const start = (file: string, minute: number, syncDevice?: string) =>
  ({ type: 'start', file, time: at(minute), syncDevice, state: 'tracking' } as const);
const initial: TimelineEvent[] = [start('a', 0), { type: 'save', time: at(1), file: 'a' }, start('b', 2)];

function fixture() {
  let revision = 0;
  let events = eventHistory(initial, []);
  const source = {getRevision: () => revision, getEvents: () => events, getManualSessions: () => [], getCountdownSessions: () => []};
  function read(date = day) {
    const history = accountHistory(source, now, date);
    const records = buildFileRecords(events, now, date);
    expect(history.records).toEqual(records);
    const input = { ...history, nowMs: now, day: date, policy: {away:'paused', idle:'paused', pluginViews:true} as const };
    expect(dayAccount(input)).toEqual(dayAccount({...input, records}));
    return history.records;
  }
  function set(next: TimelineEvent[], edits: RecordEdit[] = []) {
    revision++;
    events = eventHistory(next, edits);
    return read();
  }
  return { read, set, append: (...tail: TimelineEvent[]) => set([...events, ...tail]) };
}

it('复用已结算目标且与完整重放相同 / reuse unchanged records across switches and devices', () => {
  const f = fixture();
  const before = f.read();
  const after = f.append(start('c', 4));
  expect(after.a).toBe(before.a);
  expect(after.b).not.toBe(before.b);
  f.append({type:'discard',file:'c',time:at(5)});
  f.append(start('d',6,'mobile'),start('d',7));
  f.append({type:'switch',from:'d',to:'b',time:at(8)});
  f.append({type:'save',file:'d',syncDevice:'mobile',time:at(9)});
  f.append({...start('b',10),parallel:true},{...start('c',11),parallel:true});
  f.append(start('e',12));
  expect(f.read('2026-11-02').a.readTimeToday).toBe(0);
});

it('更正、撤销和历史替换后不复用过期统计 / corrections, reversions and replacements', () => {
  const f = fixture();
  f.read();
  const edit: RecordEdit = {kind:'document',editId:'1',recordKey:'a',version:1,updatedAt:at(30),
    visit:{kind:'document',target:'a',spanId:'one',baseRevision:0,originalFrom:at(0),originalTo:at(1),
      startTime:at(0),endTime:at(1),disposition:'paused',note:''}};
  expect(f.set(initial, [edit]).a.totalReadTime).toBe(0);
  expect(f.set(initial).a.totalReadTime).toBe(60);
  f.set([start('e',0),...initial.slice(1)]);
  f.set([]);
});

it('按日分桶窗口查询覆盖跨日、多日与时间戳直解析 / day-bucketed dayAccount/weekAccount and fast timestamp parser', () => {
  const overnight: TimelineEvent[] = [
    { type: 'start', file: 'old.md', time: '2026-09-01 10:00:00', state: 'tracking' },
    { type: 'save', file: 'old.md', time: '2026-09-01 10:30:00', state: 'saved' },
    { type: 'start', file: 'night.md', time: '2026-11-01 23:50:00', state: 'tracking' },
    { type: 'save', file: 'night.md', time: '2026-11-02 00:20:00', state: 'saved' },
    { type: 'start', file: 'live.md', time: '2026-11-02 09:00:00', state: 'tracking' },
  ];
  const now2 = new Date('2026-11-02T09:10:00').getTime();
  let manualReads = 0, countdownReads = 0;
  const source = {
    getRevision: () => 1,
    getEvents: () => eventHistory(overnight, []),
    getManualSessions: () => { manualReads++; return []; },
    getCountdownSessions: () => { countdownReads++; return []; },
  };
  expect(manualHistory(source)).toEqual([]);
  expect(manualHistory(source)).toEqual([]);
  expect(countdownHistory(source)).toEqual([]);
  expect(countdownHistory(source)).toEqual([]);
  expect(manualReads).toBe(1);
  expect(countdownReads).toBe(1);

  const hist = accountHistory(source, now2, '2026-11-02');
  const policy = { away: 'paused', idle: 'paused', pluginViews: true } as const;
  const nov1 = dayAccount({ ...hist, day: '2026-11-01', nowMs: now2, policy });
  const nov2 = dayAccount({ ...hist, day: '2026-11-02', nowMs: now2, policy, live: { filePath: 'live.md', state: 'tracking' } });
  const wkNov2 = weekAccount({ ...hist, day: '2026-11-02', nowMs: now2, policy, live: { filePath: 'live.md', state: 'tracking' } });
  expect(nov1.focus).toBe(600);
  expect(nov2.focus).toBe(1800);
  expect(wkNov2.focus).toBe(1800);

  expect(parseSessionStartTime('2026-11-02 09:10:05')?.getTime()).toBe(new Date(2026, 10, 2, 9, 10, 5).getTime());
  expect(parseSessionStartTime('2026-11-02 09:10')?.getTime()).toBe(new Date(2026, 10, 2, 9, 10, 0).getTime());
  expect(parseSessionStartTime('2026-11-02T09:10:05.000Z')?.toISOString()).toBe('2026-11-02T09:10:05.000Z');
  expect(parseSessionStartTime('invalid')).toBeNull();
});
