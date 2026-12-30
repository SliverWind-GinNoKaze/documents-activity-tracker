import type { CountdownSession, ManualSession, RecordEntry, TimelineEvent } from './types';
import { parseSessionStartTime } from './time';
import { parseRecordEdit, type RecordEdit } from './recordEditing';
import type { LedgerOperation } from './syncLedger';

export interface SyncHistoryState {
  events: TimelineEvent[];
  records: Record<string, RecordEntry>;
  manual: ManualSession[];
  countdown: CountdownSession[];
  edits: RecordEdit[];
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export function readHistoryRows(
  operations: Iterable<Pick<LedgerOperation, 'id' | 'entity' | 'table' | 'action' | 'value'>>,
): SyncHistoryState {
  const state: SyncHistoryState = {
    events: [],
    records: Object.create(null) as Record<string, RecordEntry>,
    manual: [],
    countdown: [],
    edits: [],
  };
  for (const op of operations) {
    if (op.action === 'delete') continue;
    if (op.table === 'editArchive') {
      parseRecordEdit(JSON.stringify(op.value));
      continue;
    }
    const value = op.value;
    if (!object(value)) throw new Error('同步记录缺少对象：' + op.id);
    if (op.table === 'event') {
      if (
        typeof value.time !== 'string' ||
        !parseSessionStartTime(value.time) ||
        typeof value.type !== 'string' ||
        ![
          'activity',
          'start',
          'pause',
          'resume',
          'save',
          'auto-save',
          'blur',
          'focus',
          'idle',
          'idle-end',
          'discard',
          'switch',
        ].includes(value.type) ||
        (value.type === 'switch'
          ? typeof value.from !== 'string' || typeof value.to !== 'string'
          : typeof value.file !== 'string')
      )
        throw new Error('事件记录无效：' + op.id);
      // 排序与去重依赖这些可选字段 / Sorting and deduplication depend on these optional fields.
      if (
        (value.syncDevice !== undefined && typeof value.syncDevice !== 'string') ||
        (value.syncId !== undefined && typeof value.syncId !== 'string') ||
        (value.syncSequence !== undefined && !Number.isSafeInteger(value.syncSequence)) ||
        (value.activityTitle !== undefined && typeof value.activityTitle !== 'string')
      ) {
        throw new Error('事件元数据无效：' + op.id);
      }
      state.events.push(value as unknown as TimelineEvent);
    } else if (op.table === 'record') {
      if (
        typeof value.fileName !== 'string' ||
        typeof value.totalReadTime !== 'number' ||
        typeof value.lastReadAt !== 'string'
      )
        throw new Error('文档汇总记录无效');
      state.records[op.entity] = value as unknown as RecordEntry;
    } else if (op.table === 'edit') state.edits.push(parseRecordEdit(JSON.stringify(value)));
    else {
      if (
        typeof value.id !== 'string' ||
        typeof value.startTime !== 'string' ||
        typeof value.endTime !== 'string' ||
        typeof value.durationSeconds !== 'number' ||
        !Number.isFinite(value.durationSeconds) ||
        !Array.isArray(value.flags) ||
        !Array.isArray(value.pauses) ||
        typeof value.note !== 'string'
      )
        throw new Error('计时记录无效：' + op.id);
      if (
        !parseSessionStartTime(value.startTime) ||
        !parseSessionStartTime(value.endTime) ||
        value.endTime < value.startTime ||
        value.durationSeconds < 0
      )
        throw new Error('计时日期或时长无效');
      const parsed = parseRecordEdit(
        JSON.stringify({
          editId: 'validate',
          recordKey: op.table + ':' + op.entity,
          version: 1,
          updatedAt: '2000-01-01',
          kind: op.table,
          session: value,
        }),
      );
      if (parsed.kind === 'manual') state.manual.push(parsed.session);
      else if (parsed.kind === 'countdown') state.countdown.push(parsed.session);
      else throw new Error('计时记录类型无效');
    }
  }
  return state;
}
