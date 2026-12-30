import type { HistoryStore } from '../data/historyStore';
import { buildVisits } from './activityVisits';

/** 导出统一数据契约 / Shared export row contract. */
export interface ActivityExportRow {
  id: string; kind: 'document' | 'manual' | 'countdown'; title: string;
  start: string; end: string; seconds: number; source: string; note: string; details: unknown;
}
export function activityExportRows(history: HistoryStore, until: string): ActivityExportRow[] {
  const events=history.getEvents(),edits=history.getRecordEdits();
  const byTarget=new Map<string,typeof events>();
  for(const event of events)for(const target of event.type==='switch'?new Set([event.from,event.to]):[event.file]){
    const key=JSON.stringify([event.syncDevice,target]);const group=byTarget.get(key);if(group)group.push(event);else byTarget.set(key,[event]);
  }
  for(const group of byTarget.values())group.sort((a,b)=>a.time.localeCompare(b.time));
  const within=(device:string|undefined,target:string,from:string,to:string):typeof events=>{
    const group=byTarget.get(JSON.stringify([device,target]))??[];let low=0,high=group.length;
    while(low<high){const middle=(low+high)>>>1;if(group[middle].time<from)low=middle+1;else high=middle;}
    const result:typeof events=[];for(let i=low;i<group.length&&group[i].time<=to;i++)result.push(group[i]);return result;
  };
  const documents = buildVisits(events, '1970-01-01 00:00:00', until, true, false)
    .filter(visit => !visit.isOpen).map((visit): ActivityExportRow => ({
      id: `document:${visit.sourceDevice || 'legacy'}:${visit.target}:${visit.from}:${visit.to}`, kind: 'document', title: visit.title || visit.target,
      start: visit.from, end: visit.to, seconds: visit.activeSeconds + visit.unfocusedSeconds,
      source: visit.target, note: visit.note || '', details: { visit,
        events: within(visit.sourceDevice,visit.target,visit.originalFrom??visit.from,visit.originalTo??visit.to),
        edits: edits.filter(edit => (edit.kind === 'document' || edit.kind === 'view') && edit.visit.target === visit.target && edit.visit.sourceDevice === visit.sourceDevice),
      },
    }));
  const sessions = (kind: 'manual' | 'countdown'): ActivityExportRow[] =>
    (kind === 'manual' ? history.getManualSessions() : history.getCountdownSessions()).map(session => ({
      id: kind + ':' + session.id, kind, title: session.note || (kind === 'manual' ? '正计时' : '倒计时'),
      start: session.startTime, end: session.endTime, seconds: (session.durationMs ?? session.durationSeconds * 1000) / 1000,
      source: '', note: session.note, details: session,
    }));
  return [...documents, ...sessions('manual'), ...sessions('countdown')].sort((a,b) => a.start.localeCompare(b.start));
}
const text = (value: string): string => value.replace(/[\\`*_[\]<>#|]/g, '\\$&').replace(/\r?\n/g, ' ');
export function activityMarkdown(rows: readonly ActivityExportRow[]): string {
  return '# 活动记录\n\n' + rows.map(row => `- **${text(row.title)}** (${row.kind})\n  - 开始：${text(row.start)}\n  - 结束：${text(row.end)}\n  - 时长：${row.seconds} 秒\n  - 来源：${text(row.source || '—')}\n  - 备注：${text(row.note || '—')}\n`).join('\n');
}
export function activityFrontmatter(row: ActivityExportRow): string {
  const fields = { activity_id: row.id, activity_type: row.kind, title: row.title, started_at: row.start,
    ended_at: row.end, duration_seconds: row.seconds, source: row.source, note: row.note, details: row.details };
  return '---\n' + Object.entries(fields).map(([key,value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n---\n\n' + activityMarkdown([row]);
}
export function activityBase(folder: string): string {
  return `filters:\n  and:\n    - ${JSON.stringify('file.inFolder(' + JSON.stringify(folder) + ')')}\n    - 'file.ext == "md"'\n    - 'activity_id != null'\nviews:\n  - type: table\n    name: 活动记录\n    order:\n      - file.name\n      - activity_type\n      - title\n      - started_at\n      - ended_at\n      - duration_seconds\n      - source\n      - note\n    sort:\n      - property: started_at\n        direction: ASC\n`;
}

/** 正文列表使用标准行内字段，查询字段不受任意标题中的分隔符干扰 / Standard inline fields, with arbitrary prose kept outside field delimiters. */
export function activityBodyMarkdown(rows:readonly ActivityExportRow[],heading='活动记录'):string {
  return '# '+text(heading)+'\n\n'+rows.map(row=>{
    const icon={document:'📄',manual:'⏱️',countdown:'⏳'}[row.kind];
    const fields={activity_schema:1,activity_id:row.id,activity_type:row.kind,title:row.title,started_at:row.start,ended_at:row.end,duration_seconds:row.seconds,source:row.source,note:row.note,details:row.details};
    // 注释中的原始结构用于记录回转；转义分隔符以防正文或伪字段注入 / Escape comment and field delimiters while retaining round-trip data.
    const payload=JSON.stringify(fields).replace(/"(?:\\.|[^"\\])*"/g,token=>token.replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/\[/g,'\\u005b').replace(/\]/g,'\\u005d').replace(/--/g,'\\u002d\\u002d'));
    const start=row.start.replace(' ','T'),end=row.end.replace(' ','T');
    return `- ${icon} **${text(row.title)}** · 🕒 [started_at:: ${start}] · 🏁 [ended_at:: ${end}] · ⏱️ [duration_seconds:: ${row.seconds}] 秒 · [activity_type:: ${row.kind}] [activity_key:: ${encodeURIComponent(row.id)}]\n`+
      (row.source?`  来源：${text(row.source)}\n`:'')+(row.note?`  📝 ${text(row.note)}\n`:'')+`\n<!-- activity-record-v1 ${payload} -->\n`;
  }).join('\n');
}
