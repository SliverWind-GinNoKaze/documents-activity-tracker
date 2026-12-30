/** 集中访问记录的纯数据合并 / Pure merge for the centralized access index. */
export interface AccessRecord { note: string; accessTime: string }
export interface AccessSource { lastReadAt: string }

function timestamp(value: string): number | null {
  // 只接受完整时间，避免宽松日期猜测 / Require complete timestamps, not guessed dates.
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function mergeAccessRecords(
  existing: unknown,
  source: Record<string, AccessSource>,
  resolve: (reference: string) => string | null,
): AccessRecord[] {
  if (existing !== undefined && !Array.isArray(existing)) throw new Error('访问记录不是列表 / Access records must be a list');
  const rows = new Map<string, AccessRecord>();
  const accept = (reference: string, time: string): void => {
    const value = timestamp(time);
    if (value === null) throw new Error('访问时间无效 / Invalid access timestamp');
    const resolved = resolve(reference);
    const note = resolved ? `[[${resolved}]]` : reference;
    const previous = rows.get(note);
    if (!previous || value > (timestamp(previous.accessTime) ?? -Infinity)) rows.set(note, { note, accessTime: time });
  };
  const previousRows: readonly unknown[] = existing ?? [];
  for (const item of previousRows) {
    if (!item || typeof item !== 'object' || !('note' in item) || !('accessTime' in item)
      || typeof item.note !== 'string' || typeof item.accessTime !== 'string'
      || !/^\[\[.+\]\]$/.test(item.note)) throw new Error('访问记录结构无效 / Invalid access record');
    accept(item.note, item.accessTime);
  }
  for (const [filePath, record] of Object.entries(source)) {
    const resolved = resolve(filePath);
    // 已删除的历史路径不重新生成链接 / Do not recreate links for deleted historical paths.
    if (resolved && timestamp(record.lastReadAt) !== null) accept(`[[${resolved}]]`, record.lastReadAt);
  }
  return [...rows.values()].sort((a, b) => a.note.localeCompare(b.note));
}
