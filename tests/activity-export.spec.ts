import { expect, test } from 'bun:test';
import { activityBase, activityFrontmatter, activityMarkdown, type ActivityExportRow } from '../src/core/activityExport';
import { phaseCaptionWidths } from '../src/core/phaseCaptionLayout';
const row:ActivityExportRow={id:'x',kind:'countdown',title:'标题: "测试"\n---',start:'2026-12-11 10:00:00',end:'2026-12-11 10:01:00',seconds:60,source:'a.md',note:'a\nb',details:{flags:[{label:'特殊:字符'}]}};
test('export frontmatter quotes multiline text and retains structured data',()=>{
 const yaml=activityFrontmatter(row).split('\n---\n')[0].slice(4);
 expect(yaml).toContain('duration_seconds: 60');
 expect(yaml).toContain('\\n---');
 expect(activityMarkdown([row])).not.toContain('\n---');
 const config=activityBase('Exports/"测试"');expect(config).toContain('duration_seconds');expect(config).toContain('file.inFolder');
});
test('card sizes preserve duration ordering independent of wrapped row or reorder',()=>{
 const durations=[4200,1800,60,1500,60];
 const widths=phaseCaptionWidths(durations,320,durations.map(()=>false));
 expect(widths[0]).toBeGreaterThan(widths[1]);expect(widths[1]).toBeGreaterThan(widths[3]);expect(widths[2]).toBe(widths[4]);
 const moved=[60,4200,1500,60,1800],after=phaseCaptionWidths(moved,320,moved.map(()=>false));
 expect(after[1]).toBe(widths[0]);expect(after[4]).toBe(widths[1]);expect(after[0]).toBe(widths[2]);
 expect(after.every(value=>value>=100&&value<=320)).toBe(true);
});
