import { expect, it } from 'bun:test';
import { frameRefresh } from '../src/ui/frameRefresh';
import { documentRows, fileDaySeconds } from '../src/ui/documentDay';
import { buildDocumentDayRows } from '../src/core/recordsTimeline';
import type { SessionStateMap, TimelineEvent } from '../src/core/types';

it('隐藏时停止绘制，恢复时读取最后状态 / suspend, resume and cancel shared refresh', () => {
  const timers = new Map<number, () => void>();
  const frames = new Map<number, () => void>();
  let id = 0, paints = 0;
  const win = {
    setTimeout(cb: () => void) { timers.set(++id, cb); return id; },
    clearTimeout(key: number) { timers.delete(key); },
    requestAnimationFrame(cb: () => void) { frames.set(++id, cb); return id; },
    cancelAnimationFrame(key: number) { frames.delete(key); },
  };
  const el = {ownerDocument:{defaultView:win}} as unknown as HTMLElement;
  const task = frameRefresh(el, () => paints++, () => 1000);
  expect(timers.size).toBe(1);
  task.request();
  task.request();
  expect([frames.size,timers.size]).toEqual([1,0]);
  task.setVisible(false);
  task.request();
  expect([frames.size,timers.size]).toEqual([0,0]);
  task.setVisible(true);
  const paint = frames.get(id)!;
  frames.delete(id);
  paint();
  expect([paints,timers.size]).toEqual([1,1]);
  task.cancel();
  task.request();
  expect([frames.size,timers.size]).toEqual([0,0]);
});

it('热力图按日切换且跨日片段不丢失 / overnight heatmap rows', () => {
  const timeline: SessionStateMap[] = [{'2026-11-01 23:58:00':'tracking','2026-11-02 00:03:00':'saved'}];
  for (const day of ['2026-11-01','2026-11-02']) {
    const rows = documentRows(timeline, day);
    expect(rows.length).toBe(1);
    expect(documentRows(timeline, day)).toBe(rows);
    expect(buildDocumentDayRows([timeline], day, documentRows)).toEqual(buildDocumentDayRows([timeline],day));
  }
});

it('结算读数隔离日期、口径和文件 / settled totals respect day, policy and path', () => {
  const day = '2026-11-01';
  const events: TimelineEvent[] = [{type:'save',state:'saved',file:'a',time:day+' 10:00:00',activeSeconds:9,unfocusedSeconds:4}];
  expect(fileDaySeconds(events,undefined,'a',day,true,true)).toBe(13);
  expect(fileDaySeconds(events,undefined,'a',day,false,true)).toBe(9);
  expect(fileDaySeconds(events,undefined,'b',day,false,true)).toBe(0);
  expect(fileDaySeconds(events,undefined,'a','2026-11-02',true,true)).toBe(0);
});
