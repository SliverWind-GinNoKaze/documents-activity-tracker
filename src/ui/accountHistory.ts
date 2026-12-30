import type { HistoryStore } from '../data/historyStore';
import { editsOf } from '../core/recordEditing';
import { buildFileRecords } from '../core/timeline';
import type { ManualSession, CountdownSession, FileRecord } from '../core/types';

type Source = Pick<HistoryStore, 'getRevision' | 'getEvents' | 'getManualSessions' | 'getCountdownSessions'>;
interface Snapshot {
  revision: number;
  manual?: ManualSession[];
  countdown?: CountdownSession[];
  documents?: Documents;
}

// 每个存储只保留当前版本，不持有原始事件。 / One revision per store, without retaining raw events.
const snapshots = new WeakMap<Source, Snapshot>();
function current(source: Source): Snapshot {
  const revision = source.getRevision();
  const previous = snapshots.get(source);
  if (previous?.revision === revision) return previous;
  const next = { revision, documents: previous?.documents };
  snapshots.set(source, next);
  return next;
}

export function invalidateAccountHistory(source: Source): void {
  snapshots.delete(source);
}

export function manualHistory(source: Source): readonly ManualSession[] {
  return current(source).manual ??= source.getManualSessions();
}

export function countdownHistory(source: Source): readonly CountdownSession[] {
  return current(source).countdown ??= source.getCountdownSessions();
}

interface Documents {
  revision: number;
  day: string;
  events?: WeakRef<ReturnType<Source['getEvents']>>;
  open: Set<string>;
  records: Record<string, FileRecord>;
}

// 只有前缀逐项相同才复用；不延长 SQLite 事件缓存寿命。 / Only reuse identical prefixes, without pinning SQLite rows.
function documents(source: Source, snapshot: Snapshot, nowMs: number, day: string): Documents {
  const previous = snapshot.documents;
  if (previous?.revision === snapshot.revision && previous.day === day) return previous;

  const events = source.getEvents();
  const prefix = previous?.events?.deref();
  const open = new Set<string>();
  let targets: Set<string> | undefined;
  if (previous && previous.day === day && prefix && prefix !== events && prefix.length <= events.length
      && prefix.every((event, index) => events[index] === event)) {
    // 每次重算未结算和更正过的目标，包括撤销的更正。 / Replay live and edited targets, including reverted edits.
    targets = new Set(previous.open);
    for (const edit of editsOf(prefix)) targets.add(edit.visit.target);
    for (const edit of editsOf(events)) targets.add(edit.visit.target);
    for (let i = prefix.length; i < events.length; i++) {
      const event = events[i];
      targets.add(event.type === 'switch' ? event.from : event.file);
    }
  }
  const updated = buildFileRecords(events, nowMs, day, {}, { targets, open });
  let records = updated;
  if (targets && previous) {
    records = { ...previous.records };
    for (const target of targets) if (!Object.hasOwnProperty.call(updated, target)) delete records[target];
    Object.assign(records, updated);
  }
  return snapshot.documents = { revision: snapshot.revision, day, events: typeof WeakRef === 'function' ? new WeakRef(events) : undefined, open, records };
}

// 账本只用时间线，日期、口径和实时尾段由调用方计算。 / Only timelines are shared. Windows, policy and live tails stay dynamic.
export function accountHistory(source: Source, nowMs: number, day: string) {
  const snapshot = current(source);
  return {
    records: documents(source, snapshot, nowMs, day).records,
    manual: snapshot.manual ??= source.getManualSessions(),
    countdown: snapshot.countdown ??= source.getCountdownSessions(),
  };
}
