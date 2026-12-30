import { editsOf } from '../core/recordEditing';
import { buildRecordDayRows, type RecordHourRow } from '../core/recordsTimeline';
import { getTodaySeconds } from '../core/timeline';
import type { TimelineEvent, TimerFileState, SessionStateMap } from '../core/types';

// 只缓存不可变的侧栏快照，不截断跨日会话。 / Cache immutable sidebar snapshots without dropping overnight spans.
const rowsByTimeline = new WeakMap<readonly SessionStateMap[], { day: string; rows: RecordHourRow[] }>();
export function documentRows(timeline: readonly SessionStateMap[], day: string): RecordHourRow[] {
  const cached = rowsByTimeline.get(timeline);
  if (cached?.day === day) return cached.rows;
  const rows = buildRecordDayRows(timeline, day).filter(row => row.segments.length > 0);
  rowsByTimeline.set(timeline, { day, rows });
  return rows;
}

// 进行中的读数单独累加；更正记录沿用原有去重规则。 / Only memoize settled seconds; edited sessions retain their live-tail rules.
const settled = new WeakMap<readonly TimelineEvent[], { day: string; path: string; away: boolean; views: boolean; seconds: number }>();
export function fileDaySeconds(events: readonly TimelineEvent[], file: TimerFileState | undefined, path: string,
  day: string, away: boolean, views: boolean): number {
  if (editsOf(events).some(edit => edit.visit.target === path)) return getTodaySeconds(events, file, path, day, away, views);
  let cached = settled.get(events);
  if (!cached || cached.day !== day || cached.path !== path || cached.away !== away || cached.views !== views) {
    cached = { day, path, away, views, seconds: getTodaySeconds(events, null, path, day, away, views) };
    settled.set(events, cached);
  }
  return cached.seconds + getTodaySeconds([], file, path, day, away, views);
}
