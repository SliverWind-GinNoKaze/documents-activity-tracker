import { expect,test } from 'bun:test';
import { mergeSettings } from '../src/core/settings';
import { normalizeStorageFormats,STORAGE_FORMATS } from '../src/core/storageFormats';
import { activityBodyMarkdown,type ActivityExportRow } from '../src/core/activityExport';
import { activityBodyProperties,activityStateFromProperties } from '../src/core/activityImport';
test('storage selections preserve each single format and all seven nonempty combinations',()=>{
 for(let mask=1;mask<8;mask++){
  const selected=STORAGE_FORMATS.filter((_,index)=>!!(mask&(1<<index))),settings=mergeSettings({storageFormats:selected});
  expect(settings.storageFormats).toEqual(selected);expect(settings.saveMarkdown).toBe(selected.includes('markdown-yaml'));expect(settings.saveSqlite).toBe(selected.includes('sqlite'));
  expect(mergeSettings(JSON.parse(JSON.stringify(settings))).storageFormats).toEqual(selected);
 }
});
test('legacy YAML settings migrate without silently enabling body Markdown',()=>{
 expect(mergeSettings({saveMarkdown:true,saveSqlite:false}).storageFormats).toEqual(['markdown-yaml']);
 expect(mergeSettings({saveMarkdown:false,saveSqlite:true}).storageFormats).toEqual(['sqlite']);
 expect(mergeSettings({storageFormats:['markdown'],saveMarkdown:true,saveSqlite:true}).storageFormats).toEqual(['markdown']);
 expect(normalizeStorageFormats(['unknown','markdown','markdown'])).toEqual(['markdown']);
 expect(normalizeStorageFormats([])).toEqual(['sqlite']);
});
test('emoji body is queryable Markdown without YAML and retains exact record details safely',()=>{
 const session={id:'round',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'备注 --> [fake:: 9]\n<script>',flags:[{atTime:'2026-12-11 10:00:01',atSeconds:1,label:'标记'}],pauses:[]};
 const row:ActivityExportRow={id:'manual:round',kind:'manual',title:'记录 [activity_type:: forged]',start:session.startTime,end:session.endTime,seconds:60,source:'',note:session.note,details:session};
 const body=activityBodyMarkdown([row]);expect(body.startsWith('---')).toBe(false);expect(body).toContain('⏱️');expect(body).toContain('[duration_seconds:: 60]');expect(body).toContain('[started_at:: 2026-12-11T10:00:00]');
 expect(body).not.toContain('<!-- activity-record-v1 {"activity_schema":1}\n');
 const records=activityBodyProperties(body);expect(records).toHaveLength(1);const restored=activityStateFromProperties(records[0]);expect(restored.manual[0]).toEqual({...session,durationMs:60000});
 expect(body).not.toContain('<script>');expect(activityBodyProperties('ordinary markdown')).toHaveLength(0);
});
test('body generation reads a long event history once and keeps each document visit bounded',async()=>{
 const {VolatileHistoryStore}=await import('../src/data/VolatileHistoryStore');
 class CountingHistory extends VolatileHistoryStore {reads=0;override getEvents(){this.reads++;return super.getEvents();}}
 const history=new CountingHistory();
 for(let index=0;index<1000;index++){const hour=String(Math.floor(index/60)).padStart(2,'0'),minute=String(index%60).padStart(2,'0');history.appendEvents([{type:'start',file:'Same.md',time:`2026-12-11 ${hour}:${minute}:00`,state:'tracking'},{type:'save',file:'Same.md',time:`2026-12-11 ${hour}:${minute}:30`,state:'saved'}]);}
 const {activityExportRows}=await import('../src/core/activityExport');const rows=activityExportRows(history,'2026-12-12 00:00:00');expect(rows).toHaveLength(1000);expect(history.reads).toBe(1);expect((rows[0]!.details as {events:unknown[]}).events).toHaveLength(2);
});
