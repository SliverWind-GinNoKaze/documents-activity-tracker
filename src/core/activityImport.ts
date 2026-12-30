import { readHistoryRows, type SyncHistoryState } from './historyRows';
/** 导出属性中的结构化原始记录用于无损回转 / Structured original rows enable lossless round trips. */
export function activityStateFromProperties(raw: unknown): SyncHistoryState {
  if (!raw || typeof raw !== 'object') throw new Error('Markdown 属性无效');
  const p = raw as Record<string, unknown>;
  if (p.activity_type === 'document') {
    if (!p.details || typeof p.details !== 'object') throw new Error('缺少文档原始事件');
    const details = p.details as Record<string, unknown>;
    if (!Array.isArray(details.events) || !Array.isArray(details.edits))
      throw new Error('此文件只有汇总信息，无法无损转为文档追踪记录');
    // 与同步共用逐行校验，整份拒绝损坏的输入 / Validate the entire import before applying any row.
    const events: unknown[] = details.events;
    const edits: unknown[] = details.edits;
    return readHistoryRows([
      ...events.map((value, index) => ({
        table: 'event' as const,
        action: 'put' as const,
        id: String(index),
        entity: '',
        value,
      })),
      ...edits.map((value, index) => ({
        table: 'edit' as const,
        action: 'put' as const,
        id: String(index),
        entity: '',
        value,
      })),
    ]);
  }
  if (p.activity_type !== 'manual' && p.activity_type !== 'countdown') throw new Error('未知活动类型');
  if (!p.details || typeof p.details !== 'object') throw new Error('缺少原始计时数据');
  const value = { ...(p.details as Record<string, unknown>) };
  if (typeof p.note === 'string') value.note = p.note;
  // 顶层查询属性可编辑；其它结构（暂停、标记、周期）仍原样保留 / Editable query fields retain structured pauses, flags and phases.
  if (typeof p.started_at === 'string') value.startTime = p.started_at;
  if (typeof p.ended_at === 'string') value.endTime = p.ended_at;
  if (typeof p.duration_seconds === 'number') {
    value.durationSeconds = p.duration_seconds;
    value.durationMs = p.duration_seconds * 1000;
  }
  if (typeof value.id !== 'string' || !value.id) throw new Error('缺少计时记录 ID');
  return readHistoryRows([{ table: p.activity_type, action: 'put', id: value.id, entity: value.id, value }]);
}

/** 正文保存保留的记录详情，无需 YAML 也可回转 / Body-only files retain structured rows without YAML. */
export function activityBodyProperties(content: string): unknown[] {
  const rows: unknown[] = [];
  for (const match of content.matchAll(/<!-- activity-record-v1 ([^\r\n]*?) -->/g)) {
    const value: unknown = JSON.parse(match[1]);
    if (
      !value ||
      typeof value !== 'object' ||
      !('activity_schema' in value) ||
      value.activity_schema !== 1 ||
      !('activity_id' in value) ||
      typeof value.activity_id !== 'string'
    )
      throw new Error('Markdown 正文记录数据无效');
    rows.push(value);
  }
  return rows;
}
