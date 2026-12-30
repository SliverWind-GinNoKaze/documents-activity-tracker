import './helpers/browser-timers';
import { expect,test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { App } from 'obsidian';
import { SqliteStore } from '../src/data/SqliteStore';
import { LocalDatabaseAdapter,LocalKeyValue } from '../src/data/sync/LocalDatabaseAdapter';
import { SyncCoordinator } from '../src/data/sync/SyncCoordinator';
import { SyncHistoryStore } from '../src/data/sync/SyncHistoryStore';
import { createLiveSyncPriority } from '../src/data/sync/liveSyncPriority';
import { MemoryAdapter } from './helpers/memory-adapter';
import { silentLogger } from '../src/core/logger';
import { buildVisits } from '../src/core/activityVisits';
import { activityExportRows } from '../src/core/activityExport';
import { activityStateFromProperties } from '../src/core/activityImport';
import { createInitialState } from '../src/core/reducer';
import { ManualTimerService } from '../src/services/ManualTimerService';
import { CountdownTimerService } from '../src/services/CountdownTimerService';
import { TimerStore } from '../src/services/TimerStore';
import { FakeClock,testDeps } from './helpers/fake-clock';
class Local extends LocalKeyValue {
  values=new Map<string,unknown>();writes:string[]=[];reads=0;batchReads=0;fail=false;onSet?: (key:string,value:unknown)=>void;
  constructor(){super('test');}
  override async get<T>(key:string):Promise<T|undefined>{this.reads++;return structuredClone(this.values.get(key)) as T|undefined;}
  override async getMany<T>(keys:readonly string[]):Promise<Array<T|undefined>>{this.batchReads++;return keys.map(key=>structuredClone(this.values.get(key)) as T|undefined);}
  override async setMany(entries:ReadonlyArray<readonly [string,unknown]>):Promise<void> {
    if (this.fail) throw new Error('local full');
    const transaction = structuredClone(entries);
    for (const [key,value] of transaction) this.values.set(key,value);
    for (const [key,value] of transaction) { this.writes.push(key); this.onSet?.(key,value); }
  }
}
class Vault {
  text=new Map<string,string>();binary=new Map<string,ArrayBuffer>();folders=new Set<string>();fail=false;writes=0;reads:string[]=[];binaryReads=0;
  adapter={exists:async(path:string)=>this.text.has(path)||this.binary.has(path),read:async(path:string)=>{const text=this.text.get(path);if(text===undefined)throw new Error('missing');return text;},write:async(path:string,value:string)=>{this.text.set(path,value);this.writes++;},readBinary:async(path:string)=>{this.binaryReads++;return this.binary.get(path)!;},writeBinary:async(path:string,value:ArrayBuffer)=>{this.binary.set(path,value);this.writes++;}};
  getFolderByPath(path:string) {
    const prefix = path+'/';
    const paths = [...this.text.keys()].filter(key=>key.startsWith(prefix));
    if (!paths.length && !this.folders.has(path)) return null;
    const names = new Set(paths.map(key=>key.slice(prefix.length).split('/')[0]));
    return {path,children:[...names].map(name=>({path:prefix+name}))};
  }
  getFiles(){return [...this.text.keys()].map(path=>({path,extension:path.split('.').pop(),stat:{size:this.text.get(path)!.length,mtime:1,ctime:1}}));}
  getFileByPath(path:string){return this.getFiles().find(file=>file.path===path)??null;}
  getAbstractFileByPath(path:string){return this.text.has(path)||this.folders.has(path)?{path}:null;}
  async createFolder(path:string){this.folders.add(path);}
  async create(path:string,value:string){if(this.fail)throw new Error('sync offline');if(this.text.has(path))throw new Error('exists');this.text.set(path,value);this.writes++;return this.getFiles().find(file=>file.path===path);}
  async read(file:{path:string}){this.reads.push(file.path);return this.text.get(file.path)!;}
  onProcess?:()=>void;
  async process(file:{path:string},transform:(value:string)=>string) {
    if(this.fail) throw new Error('offline');
    this.onProcess?.();
    const content=transform(this.text.get(file.path)!);
    this.text.set(file.path,content);this.writes++;
    return content;
  }
  async delete(file:{path:string}){this.text.delete(file.path);}
}
const bytes=()=>{const b=readFileSync(new URL('../node_modules/sql.js/dist/sql-wasm.wasm',import.meta.url).pathname);return b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength) as ArrayBuffer;};
async function device(vault:Vault,local=new Local(),outputs=false,publication?:ConstructorParameters<typeof SyncCoordinator>[6],mode: "batches" | "daily" | "local" = "batches"){
 const adapter=new MemoryAdapter({'sql-wasm.wasm':bytes()}),sqlite=new SqliteStore(new LocalDatabaseAdapter(adapter,'shared.sqlite',local),'shared.sqlite',silentLogger);await sqlite.init();
 const options={mode,folder:'ActivityTracker',historyEnabled:true,historyLimit:100,markdownEnabled:outputs,sqliteEnabled:outputs};
 const sync=new SyncCoordinator({vault,fileManager:{trashFile:vault.delete.bind(vault)}} as unknown as App,sqlite,local,()=>options,()=>{},()=>{},publication);await sync.init();return {sync,sqlite,history:new SyncHistoryStore(sqlite,sync),local,adapter,options};
}
function readSegment(history:SyncHistoryStore,from:string,to:string){history.appendEvents([{type:'start',time:from,file:'a.md',state:'tracking'},{type:'save',time:to,file:'a.md',state:'saved'}]);}
test('real SQLite merges independent device events without truncating either session; replay and restart stay idempotent',async()=>{
 const vault=new Vault(),a=await device(vault),b=await device(vault);
 readSegment(a.history,'2026-12-11 10:00:00','2026-12-11 10:00:30');
 readSegment(b.history,'2026-12-11 10:00:10','2026-12-11 10:00:50');
 await a.sync.flush();await b.sync.flush();await a.sync.flush();await b.sync.flush();
 expect(a.history.getEvents()).toHaveLength(4);expect(b.history.getRecord('a.md')?.totalReadTime).toBe(70);
 expect(buildVisits(a.history.getEvents(),'2026-12-11 00:00:00','2026-12-12 00:00:00')).toHaveLength(2);
 const count=a.sync.status.operations;await a.sync.flush();expect(a.sync.status.operations).toBe(count);
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
 expect(a.sync.status.operations).toBe(0);expect(b.sync.status.operations).toBe(0);
 const restarted=await device(vault,a.local);await restarted.sync.flush();expect(restarted.history.getRecord('a.md')?.totalReadTime).toBe(70);expect(restarted.history.getEvents()).toHaveLength(4);
 expect(restarted.adapter.writes.filter(path=>path==='shared.sqlite')).toHaveLength(0);
 await restarted.sync.stop();await restarted.sqlite.close();
});
test('offline outbox persists locally, retries unchanged batch IDs, and stale cache does not resurrect deletions',async()=>{
 const vault=new Vault(),a=await device(vault),b=await device(vault);
 const session={id:'one',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:00:30',durationSeconds:30,note:'n',flags:[],pauses:[]};
 vault.fail=true;a.history.appendManualSession(session);await a.sync.flush();expect(a.sync.status.queued).toBeGreaterThan(0);
 const pending=JSON.stringify(a.local.values.get('journal-index'));await a.sync.flush();expect(JSON.stringify(a.local.values.get('journal-index'))).toBe(pending);
 vault.fail=false;await a.sync.flush();await b.sync.flush();expect(b.history.getManualSessions()).toHaveLength(1);
 const stale=b.sqlite.exportBinary();
 b.history.deleteManualSession('one');await b.sync.flush();await a.sync.flush();expect(a.history.getManualSessions()).toHaveLength(0);
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
 const old=new Local();old.values.set('sqlite',stale);
 const c=await device(vault,old);await c.sync.flush();expect(c.history.getManualSessions()).toHaveLength(0);await c.sync.stop();await c.sqlite.close();
});
test('Markdown and SQLite conversion preserves original rows; projections do not write when unchanged',async()=>{
 const vault=new Vault(),a=await device(vault,new Local(),true);
 a.history.appendManualSession({id:'x',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'hello',flags:[],pauses:[]});
 await a.sync.flush();const writes=vault.writes;await a.sync.flush();expect(vault.writes).toBe(writes);
 const row=activityExportRows(a.history,'2026-12-12 00:00:00')[0]!;
 const restored=activityStateFromProperties({activity_type:row.kind,details:row.details,note:'changed',duration_seconds:60});
 await a.sync.mergeState(restored);expect(a.history.getManualSessions()[0]?.note).toBe('changed');
 const b=await device(new Vault());await b.sync.importSqlite(a.sync.exportSqlite());expect(b.history.getManualSessions()[0]?.note).toBe('changed');
 a.history.deleteManualSession('x');await a.sync.flush();expect([...vault.text.keys()].filter(path=>path.endsWith('.md'))).toHaveLength(0);
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
});
test('failed local persistence never falls back to overwriting shared SQLite',async()=>{
 const vault=new Vault(),a=await device(vault);a.local.fail=true;
 a.history.appendManualSession({id:'x',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'',flags:[],pauses:[]});
 let failure='';try{await a.sync.flush();}catch(error){failure=error instanceof Error?error.message:'';}expect(failure).toBe('local full');expect(a.adapter.writes).toHaveLength(0);
 a.local.fail=false;await a.sync.flush();await a.sync.stop();await a.sqlite.close();
});
test('history restores by appending a causal version and its switch does not discard deletion metadata',async()=>{
 const vault=new Vault(),a=await device(vault);
 a.history.appendManualSession({id:'x',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'before',flags:[],pauses:[]});await a.sync.flush();
 const original=a.sync.versions().find(op=>op.table==='manual'&&op.action==='put')!;
 a.options.historyEnabled=false;a.history.deleteManualSession('x');await a.sync.flush();expect(a.history.getManualSessions()).toHaveLength(0);
 const operations=a.sync.status.operations;expect(a.sync.ledger.project().get('manual:x')?.action).toBe('delete');
 a.options.historyEnabled=true;await a.sync.restore(original.id);expect(a.history.getManualSessions()[0]?.note).toBe('before');expect(a.sync.status.operations).toBeGreaterThan(operations);
 await a.sync.stop();await a.sqlite.close();
});
test('external modification of generated Markdown is preserved and reported',async()=>{
 const vault=new Vault(),a=await device(vault,new Local(),true);
 a.history.appendManualSession({id:'x',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'before',flags:[],pauses:[]});await a.sync.flush();
 const path=[...vault.text.keys()].find(path=>path.endsWith('.md'))!;vault.text.set(path,vault.text.get(path)+'manual edit');
 a.history.updateManualSessionNote('x','after');await a.sync.flush();expect(vault.text.get(path)?.endsWith('manual edit')).toBe(true);expect(a.sync.status.error).toContain('保留手动修改');expect(a.sqlite.decodeSnapshot([...vault.binary.values()][0]!).manual[0]?.note).toBe('after');
 await a.sync.stop();await a.sqlite.close();
});
test('local namespace ignores transient resource host and cache-busting timestamp',async()=>{
 const { localDatabaseNamespace:key }=await import('../src/data/sync/LocalDatabaseAdapter');
 expect(key('app://session-one/home/vault?111','data.sqlite')).toBe(key('app://session-two/home/vault?222','data.sqlite'));
 expect(key('app://x/home/another?111','data.sqlite')).not.toBe(key('app://x/home/vault?111','data.sqlite'));
});
test('a damaged journal batch does not block unrelated valid device records',async()=>{
 const vault=new Vault(),a=await device(vault);vault.text.set('ActivityTracker/changes/other/bad.json','{broken');
 a.history.appendManualSession({id:'valid',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'',flags:[],pauses:[]});await a.sync.flush();
 const b=await device(vault);expect(b.history.getManualSessions()[0]?.id).toBe('valid');expect(b.sync.status.error).toContain('异常批次');
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
});
test('SQLite merge carries corrected sessions without letting an import tombstone erase the correction',async()=>{
 const vault=new Vault(),a=await device(vault);const raw={id:'x',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'original',flags:[],pauses:[]};
 a.history.appendManualSession(raw);await a.sync.flush();
 await a.sync.mergeState({events:[],records:{},manual:[raw],countdown:[],edits:[{editId:'correction',recordKey:'manual:x',version:1,updatedAt:'2026-12-11 11:00:00',kind:'manual',session:{...raw,note:'corrected'}}]});
 expect(a.history.getManualSessions()[0]?.note).toBe('corrected');
 const b=await device(new Vault());await b.sync.importSqlite(a.sync.exportSqlite());expect(b.history.getManualSessions()[0]?.note).toBe('corrected');expect(b.history.getRecordEdits()).toHaveLength(1);
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
});
test('a timer finishing during asynchronous import is captured before materializing the merged SQLite',async()=>{
 const a=await device(new Vault()),session=(id:string)=>({id,startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'',flags:[],pauses:[]});
 a.local.onSet=(key,value)=>{if(key.startsWith('segment:local:')&&JSON.stringify(value).includes('incoming')){a.local.onSet=undefined;a.history.appendManualSession(session('during-import'));}};
 await a.sync.mergeState({events:[],records:{},manual:[session('incoming')],countdown:[],edits:[]});
 expect(a.history.getManualSessions().map(s=>s.id).sort()).toEqual(['during-import','incoming']);
 await a.sync.stop();await a.sqlite.close();
});
test('another device does not extend an unfinished remote stream into fabricated stored hours',async()=>{
 const vault=new Vault(),a=await device(vault),b=await device(vault);
 a.history.appendEvents([{type:'start',file:'unfinished.md',time:'2026-12-11 08:00:00',state:'tracking'}]);await a.sync.flush();
 readSegment(b.history,'2026-12-11 11:00:00','2026-12-11 11:00:40');await b.sync.flush();
 expect(b.history.getRecord('unfinished.md')?.totalReadTime).toBe(0);expect(b.history.getRecord('a.md')?.totalReadTime).toBe(40);
 await a.sync.stop();await b.sync.stop();await a.sqlite.close();await b.sqlite.close();
});
test('each output format is independently selectable, including body-only and all combinations',async()=>{
 for(let mask=1;mask<8;mask++){
  const vault=new Vault(),a=await device(vault);a.options.markdownEnabled=!!(mask&2);a.options.sqliteEnabled=!!(mask&4);
  const options=a.options as typeof a.options&{bodyMarkdownEnabled?:boolean};options.bodyMarkdownEnabled=!!(mask&1);
  a.history.appendManualSession({id:'selected',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'正文测试',flags:[],pauses:[]});await a.sync.flush();
  expect([...vault.text.keys()].some(path=>path.includes('/markdown/'))).toBe(!!(mask&1));
  expect([...vault.text.keys()].some(path=>path.includes('/records/')&&path.endsWith('.md'))).toBe(!!(mask&2));
  expect(vault.binary.size>0).toBe(!!(mask&4));
  if(mask&1){const body=[...vault.text].find(([path])=>path.includes('/markdown/'))![1];expect(body).toContain('🕒');expect(body.startsWith('---')).toBe(false);}
  await a.sync.stop();await a.sqlite.close();
 }
});
test('body Markdown groups by day, updates independently, and removes an empty generated day',async()=>{
 const vault=new Vault(),a=await device(vault);const options=a.options as typeof a.options&{bodyMarkdownEnabled?:boolean};options.bodyMarkdownEnabled=true;
 for(const [id,day] of [['a','11'],['b','11'],['c','12']])a.history.appendManualSession({id,startTime:`2026-12-${day} 10:00:00`,endTime:`2026-12-${day} 10:01:00`,durationSeconds:60,note:id,flags:[],pauses:[]});
 await a.sync.flush();let files=[...vault.text.keys()].filter(path=>path.includes('/markdown/'));expect(files).toHaveLength(2);
 const {activityBodyProperties}=await import('../src/core/activityImport');expect(activityBodyProperties(vault.text.get(files.find(path=>path.endsWith('11.md'))!)!)).toHaveLength(2);
 a.history.deleteManualSession('c');await a.sync.flush();files=[...vault.text.keys()].filter(path=>path.includes('/markdown/'));expect(files).toHaveLength(1);
 await a.sync.stop();await a.sqlite.close();
});

test('12 MiB legacy batch is read once across idle scans and restart; idle path performs no storage writes',async()=>{
 const vault=new Vault(), source=await device(vault);
 source.history.appendManualSession({id:'long-history',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'legacy',flags:[],pauses:[]});
 await source.sync.flush(false,false);
 const path=[...vault.text.keys()].find(path=>path.includes('/changes/'))!;
 vault.text.set(path,vault.text.get(path)!+' '.repeat(12*1024*1024));
 const target=await device(vault,new Local(),true);
 await target.sync.flush();
 const writes=vault.writes, localWrites=target.local.writes.length;
 let exports=0;
 const exportBinary=target.sqlite.exportBinary.bind(target.sqlite);
 target.sqlite.exportBinary=()=>{ exports++; return exportBinary(); };
 for(let i=0;i<20;i++) await target.sync.flush(i%2===0,true);
 expect(vault.reads.filter(read=>read===path)).toHaveLength(1);
 expect(vault.binaryReads).toBe(0);
 expect(vault.writes).toBe(writes);
 expect(target.local.writes).toHaveLength(localWrites);
 expect(exports).toBe(0);
 await target.sync.stop();await target.sqlite.close();
 const reopened=await device(vault,target.local,true);
 expect(reopened.history.getManualSessions()[0]?.id).toBe('long-history');
 expect(vault.reads.filter(read=>read===path)).toHaveLength(1);
 await reopened.sync.stop();await reopened.sqlite.close();await source.sync.stop();await source.sqlite.close();
});

test('local capture persists bounded batches and survives a restart before SQLite checkpoint',async()=>{
 const vault=new Vault(),a=await device(vault,new Local(),true);
 const exports=a.sqlite.exportBinary.bind(a.sqlite);
 let count=0;
 a.sqlite.exportBinary=()=>{count++;return exports();};
 for(let i=0;i<30;i++)a.history.appendManualSession({id:'local-'+i,startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'文'.repeat(12000),flags:[],pauses:[]});
 await Promise.all([a.sync.flush(false,false),a.sync.flush(false,false),a.sync.flush(false,false)]);
 expect(count).toBe(0);
 expect(vault.binary.size).toBe(0);
 const batches=[...vault.text.entries()].filter(([path])=>path.includes('/changes/')).map(([,content])=>new TextEncoder().encode(content).byteLength);
 expect(batches.length).toBeGreaterThan(1);
 expect(batches.every(size=>size<=512*1024)).toBe(true);
 const restarted=await device(vault,a.local,true);
 expect(restarted.history.getManualSessions()).toHaveLength(30);
 await a.sync.stop();await a.sqlite.close();await restarted.sync.stop();await restarted.sqlite.close();
});

test('a changed immutable file is quarantined once for its new metadata, without losing accepted rows',async()=>{
 const vault=new Vault(),a=await device(vault);
 a.history.appendManualSession({id:'kept',startTime:'2026-12-11 10:00:00',endTime:'2026-12-11 10:01:00',durationSeconds:60,note:'',flags:[],pauses:[]});
 await a.sync.flush(false,false);
 const b=await device(vault);
 const path=[...vault.text.keys()].find(path=>path.includes('/changes/'))!;
 vault.text.set(path,vault.text.get(path)!+' ');
 b.sync.journalChanged(path);
 await b.sync.flush(false,false);await b.sync.flush(false,true);
 expect(vault.reads.filter(read=>read===path)).toHaveLength(2);
 expect(b.history.getManualSessions()).toHaveLength(1);
 expect(b.sync.status.error).toContain('不可变变更文件被改写');
 await a.sync.stop();await a.sqlite.close();await b.sync.stop();await b.sqlite.close();
});

test('document switches append only changed rows even when an existing journal is large',async()=>{
 const a=await device(new Vault(),new Local(),true);
 const snapshots=a.sqlite.snapshotState.bind(a.sqlite);
 let snapshotCount=0;
 a.sqlite.snapshotState=()=>{snapshotCount++;return snapshots();};
 a.history.getEvents();
 for (let i=0;i<10;i++){
  a.history.appendEvents([{type:'start',time:'2026-12-11 09:00:00',file:'a.md',state:'tracking'},{type:'save',time:'2026-12-11 09:00:02',file:'a.md',state:'saved'}]);
  a.history.applySessionSave('a.md',{activeSeconds:2,unfocusedSeconds:0,lastReadAt:'2026-12-11'});
  await a.history.flushNow({trigger:'session-end'});
 }
 expect(snapshotCount).toBe(0);
 expect(a.history.getEvents()).toHaveLength(20);
 expect(a.sqlite.getRawRecord('a.md')?.totalReadTime).toBe(20);
 expect(a.sync.status.queued).toBe(0);
 await a.sync.stop();await a.sqlite.close();
});

test('an unreadable incoming batch retries without another vault event or idle rescans after success', async () => {
  const vault = new Vault();
  const source = await device(vault);
  const target = await device(vault);
  readSegment(source.history, '2026-12-11 10:00:00', '2026-12-11 10:00:30');
  await source.sync.flush(false, false);
  const path = [...vault.text.keys()][0]!;
  const read = vault.read.bind(vault);
  let attempts = 0;
  vault.read = file => ++attempts === 1 ? Promise.reject(new Error('temporarily busy')) : read(file);
  const realNow = Date.now;
  const timestamp = realNow();
  let now = timestamp;
  Date.now = () => now;
  try {
    target.sync.journalChanged('ActivityTracker/changes');
    await target.sync.flush(false, false);
    expect(target.sync.status.error).toContain(path);
    expect(target.history.getEvents()).toHaveLength(0);
    await target.sync.flush(false, false);
    expect(attempts).toBe(1);
    now = timestamp + 60_001;
    await target.sync.flush(false, false);
    expect(target.history.getEvents()).toHaveLength(2);
    expect(target.sync.status.error).toBe('');
    now = timestamp + 120_002;
    await target.sync.flush(false, false);
    expect(attempts).toBe(2);
  } finally {
    Date.now = realNow;
    await source.sync.stop(); await source.sqlite.close();
    await target.sync.stop(); await target.sqlite.close();
  }
});

test('reversed incoming batches keep the order of equal-second events from a restarted device', async () => {
  const sourceVault = new Vault();
  const source = await device(sourceVault);
  readSegment(source.history, '2026-12-11 10:00:00', '2026-12-11 10:00:10');
  await source.sync.stop(); await source.sqlite.close();
  const reopened = await device(sourceVault, source.local);
  readSegment(reopened.history, '2026-12-11 10:00:10', '2026-12-11 10:00:30');
  await reopened.sync.flush(false, false);
  const [earlier, later] = [...sourceVault.text.entries()];
  const targetVault = new Vault();
  targetVault.text.set(...later!);
  const target = await device(targetVault);
  targetVault.text.set(...earlier!);
  await target.sync.flush(false, true);
  expect(target.history.getEvents().map(event => event.type)).toEqual(['start', 'save', 'start', 'save']);
  expect(target.history.getEvents().map(event => event.syncSequence)).toEqual([1, 2, 3, 4]);
  expect(target.history.getRecord('a.md')?.totalReadTime).toBe(30);
  await reopened.sync.stop(); await reopened.sqlite.close();
  await target.sync.stop(); await target.sqlite.close();
});

test('a failed local commit keeps both timer runs recoverable and retry reuses their original IDs', async () => {
  const target = await device(new Vault());
  const clock = new FakeClock('2026-12-11T10:00:00');
  const { deps } = testDeps(clock);
  const store = new TimerStore(deps, createInitialState(deps));
  const services = { store, clock, history: target.history, log: silentLogger };
  const manual = new ManualTimerService({ ...services, newId: () => 'recover-manual' });
  const countdown = new CountdownTimerService({ ...services, newId: () => 'recover-countdown' });
  manual.start();
  countdown.start({ mode: 'down', phases: [{ kind: 'focus', seconds: 30 }] });
  clock.advanceSeconds(10);
  target.local.fail = true;
  const manualStop = manual.stop('count-up');
  expect(manual.stop('second click')).toBe(manualStop);
  expect(await manualStop).toBeNull();
  expect(await countdown.stop('countdown')).toBeNull();
  expect(store.getState().manual.status).toBe('paused');
  expect(store.getState().countdown.status).toBe('paused');
  expect(target.local.values.get('journal-index')).toEqual({ segments: [], pending: [], receipts: [] });
  expect([...target.local.values.keys()].some(key => key.startsWith('segment:'))).toBe(false);
  clock.advanceSeconds(10);
  target.local.fail = false;
  const manualSession = await manual.stop('count-up');
  const countdownSession = await countdown.stop('countdown');
  expect([manualSession?.id, manualSession?.durationSeconds]).toEqual(['recover-manual', 10]);
  expect([countdownSession?.id, countdownSession?.durationSeconds]).toEqual(['recover-countdown', 10]);
  expect(target.history.getManualSessions()).toHaveLength(1);
  expect(target.history.getCountdownSessions()).toHaveLength(1);
  expect(store.getState().manual.status).toBe('idle');
  expect(store.getState().countdown.status).toBe('idle');
  await target.sync.stop(); await target.sqlite.close();
});

test('startup and a lagging LiveSync cursor keep batches local, then retry a single sealed batch', async () => {
  const vault = new Vault();
  const counter = () => ({value:0});
  let targetAllowed = true;
  const status = {syncStatus:'CONNECTED',maxPushSeq:100,lastSyncPushSeq:90,couchDB:{phase:'continuous',push:{checking:false,lastSeq:90}}};
  const services = {
    setting:{currentSettings:()=>({isConfigured:true,liveSync:true,remoteType:''})},
    vault:{isTargetFile:async()=>targetAllowed},
    replicator:{replicationStatics:{value:status},finiteReplicationActivityCount:counter()},
    database:{_localDatabase:{localDatabase:{info:async()=>({update_seq:101})}}},
    fileProcessing:{totalQueued:counter(),processing:counter(),batched:counter()},
    replication:{databaseQueueCount:counter(),storageApplyingCount:counter(),replicationResultCount:counter()},
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const priority = createLiveSyncPriority({plugins:{plugins:{'obsidian-livesync':{core:{services}}}}} as unknown as App);
  const publication = {intervalMs:30_000,canPublish:priority.canPublish};
  const source = await device(vault,new Local(),true,publication);
  let restarted:Awaited<ReturnType<typeof device>>|undefined;
  try {
    readSegment(source.history,'2026-12-11 10:00:00','2026-12-11 10:00:10');
    await source.history.flushNow({trigger:'session-end'});
    readSegment(source.history,'2026-12-11 10:00:10','2026-12-11 10:00:20');
    await source.history.flushNow({trigger:'quit'});
    expect(source.sync.status.queued).toBe(1);
    expect(source.local.values.has('sqlite')).toBe(true);
    expect(vault.writes).toBe(0);
    await source.sync.stop();
    await source.sqlite.close();
    restarted = await device(vault,source.local,true,publication);
    expect(restarted.history.getEvents()).toHaveLength(4);
    expect(vault.writes).toBe(0);

    status.couchDB.push.lastSeq = 101;
    now += 30_001;
    await restarted.sync.flush(false,false);
    expect(vault.writes).toBe(0);
    now += 180_000;
    status.couchDB.push.lastSeq = 100;
    await restarted.sync.flush(false,false);
    expect(vault.writes).toBe(0);
    status.couchDB.push.lastSeq = 101;
    now += 30_001;
    priority.noteChanged();
    await restarted.sync.flush(false,false);
    expect(vault.writes).toBe(0);

    now += 30_001;
    targetAllowed = false;
    await restarted.sync.flush(false,false);
    expect(vault.writes).toBe(0);
    expect(restarted.sync.status.queued).toBe(1);
    targetAllowed = true;
    now += 30_001;
    vault.fail = true;
    await restarted.sync.flush(false,false);
    const sealed = JSON.stringify(restarted.local.values.get('journal-index'));
    expect(sealed).not.toContain('openBatch');
    readSegment(restarted.history,'2026-12-11 10:00:20','2026-12-11 10:00:30');
    await restarted.sync.flush(false,false);
    expect(restarted.sync.status.queued).toBe(2);
    vault.fail = false;
    now += 30_001;
    await restarted.sync.flush(false,false);
    const batches = [...vault.text.values()];
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0]!).operations).toHaveLength(4);
    expect(restarted.sync.status.queued).toBe(1);
    expect(vault.binary.size).toBe(0);

    const peerVault = new Vault();
    const peer = await device(peerVault,new Local(),false,publication);
    try {
      const [path,contents] = [...vault.text.entries()][0]!;
      peerVault.text.set(path,contents);
      peer.sync.journalChanged(path);
      await peer.sync.flush(false,false);
      expect(peerVault.reads).toHaveLength(0);
      now += 30_001;
      await peer.sync.flush(false,false);
      expect(peerVault.reads).toEqual([path]);
      expect(peer.history.getEvents()).toHaveLength(4);
    } finally { await peer.sync.stop(); await peer.sqlite.close(); }
  } finally {
    Date.now = realNow;
    if (restarted) { await restarted.sync.stop(); await restarted.sqlite.close(); }
    else if (source.sqlite.isReady()) { await source.sync.stop(); await source.sqlite.close(); }
  }
});

test('启动迁移只取一次快照且只查日志子树 / one bootstrap snapshot and no vault-wide scan',async()=>{
  const vault = new Vault();
  const origin = await device(vault);
  readSegment(origin.history,'2026-12-11 10:00:00','2026-12-11 10:00:30');
  await origin.sync.flush();
  await origin.sync.stop();
  await origin.sqlite.close();
  vault.text.set('outside/invalid.json','invalid');
  const files = vault.getFiles();
  vault.getFileByPath=path=>files.find(item=>item.path===path)??null;
  vault.getFiles=()=>{throw Error('unexpected vault-wide scan');};
  const local = new Local();
  const adapter = new MemoryAdapter({'sql-wasm.wasm':bytes()});
  const sqlite = new SqliteStore(new LocalDatabaseAdapter(adapter,'shared.sqlite',local),'shared.sqlite',silentLogger);
  await sqlite.init();
  sqlite.appendEvents([{type:'start',time:'2026-12-12 10:00:00',file:'local.md',state:'tracking'}]);
  let snapshots=0;
  const snapshot = sqlite.snapshotState.bind(sqlite);
  sqlite.snapshotState=()=>{snapshots++;return snapshot();};
  const sync = new SyncCoordinator({vault} as unknown as App,sqlite,local,
    ()=>({folder:'ActivityTracker',historyEnabled:true,historyLimit:100,markdownEnabled:false,sqliteEnabled:false}),
    ()=>{},()=>{},{intervalMs:30000,canPublish:async()=>false});
  await sync.init();
  expect(snapshots).toBe(1);
  expect(sqlite.getEvents().map(event=>event.type)).toEqual(['start','save','start']);
  expect(sqlite.getEvents().every(event=>!!event.syncId)).toBe(true);
  expect(vault.reads).not.toContain('outside/invalid.json');
  await sync.stop();
  await sqlite.close();
});

const dailyPolicy = {intervalMs:30000,canPublish:async()=>true};
async function closeDevice(d:Awaited<ReturnType<typeof device>>) {await d.sync.stop();await d.sqlite.close();}
test('按设备按日合并，重放只采集新操作 / daily files coexist with legacy batches and replay only new rows',async()=>{
  const vault=new Vault(),old=await device(vault);
  readSegment(old.history,'2026-12-10 09:00:00','2026-12-10 09:00:05');
  await old.sync.flush();await closeDevice(old);
  const a=await device(vault,new Local(),false,dailyPolicy,'daily');
  readSegment(a.history,'2026-12-11 09:00:00','2026-12-11 09:00:05');
  await a.sync.flush();
  const b=await device(vault,new Local(),false,dailyPolicy,'daily');
  expect(b.history.getEvents()).toHaveLength(4);
  const daily=()=>[...vault.text.keys()].filter(key=>key.includes('/daily/'));
  expect(daily()).toHaveLength(1);
  const first=vault.text.get(daily()[0]!)!;
  readSegment(a.history,'2026-12-11 09:01:00','2026-12-11 09:01:05');
  await a.sync.flush();await b.sync.flush();
  expect(daily()).toHaveLength(1);
  expect(b.history.getEvents()).toHaveLength(6);
  expect([...b.local.values].filter(([key])=>key.startsWith('segment:remote:')).map(([,v])=>(v as {operations:unknown[]}).operations.length)).toEqual([2,2,2]);
  readSegment(b.history,'2026-12-11 09:02:00','2026-12-11 09:02:05');
  await b.sync.flush();await a.sync.flush();
  expect(daily()).toHaveLength(2);
  expect(a.history.getEvents()).toHaveLength(8);
  vault.text.set(daily()[0]!,first);
  await b.sync.flush();
  expect(b.sync.status.error).toContain('截断');
  expect(b.history.getEvents()).toHaveLength(8);
  await closeDevice(a);await closeDevice(b);
  const reopened=await device(vault,b.local,false,dailyPolicy,'daily');
  expect(reopened.history.getEvents()).toHaveLength(8);
  await closeDevice(reopened);
});
test('五分钟发布和跨日离线重试 / five-minute publication, sealed retries and day rollover',async()=>{
  const real=Date.now; let now=new Date(2026,11,12,23,50).getTime(); Date.now=()=>now;
  const vault=new Vault();
  try{
    let a=await device(vault,new Local(),false,dailyPolicy,'daily');
    readSegment(a.history,'2026-12-12 23:49:00','2026-12-12 23:49:05');
    await a.sync.flush(false,false);
    now+=299999;await a.sync.flush(false,false);expect(vault.writes).toBe(0);
    now+=1;await a.sync.flush(false,false);expect(vault.writes).toBe(1);
    readSegment(a.history,'2026-12-12 23:56:00','2026-12-12 23:56:05');
    vault.fail=true;await a.sync.flush();expect(a.sync.status.queued).toBe(1);
    await closeDevice(a);now+=600000;vault.fail=false;
    a=await device(vault,a.local,false,dailyPolicy,'daily');
    readSegment(a.history,'2026-12-13 00:00:00','2026-12-13 00:00:05');
    await a.sync.flush();
    expect([...vault.text.keys()].map(k=>k.split('/').pop())).toEqual(['2026-12-12.json','2026-12-13.json']);
    expect([...vault.text.values()].map(v=>JSON.parse(v).operations.length)).toEqual([4,2]);
    await closeDevice(a);
  } finally {Date.now=real;}
});
test('本机暂停、恢复与并发写入保护 / local pause, resume and compare-before-write',async()=>{
  const vault=new Vault(),a=await device(vault,new Local(),true,dailyPolicy,'local');
  readSegment(a.history,'2026-12-11 10:00:00','2026-12-11 10:00:10');
  await a.sync.flush();expect(vault.writes).toBe(0);expect(a.local.values.has('sqlite')).toBe(true);
  await closeDevice(a);
  const b=await device(vault,a.local,false,dailyPolicy,'local');
  expect(b.history.getEvents()).toHaveLength(2);
  b.options.mode='daily';b.sync.modeChanged();await b.sync.flush();
  const [path,first]=[...vault.text][0]!;
  readSegment(b.history,'2026-12-11 10:01:00','2026-12-11 10:01:10');
  vault.onProcess=()=>vault.text.set(path,'concurrent');
  await b.sync.flush();expect(b.sync.status.queued).toBe(1);expect(vault.text.get(path)).toBe('concurrent');
  vault.onProcess=undefined;vault.text.set(path,first);await b.sync.flush();
  expect(b.sync.status.queued).toBe(0);expect(JSON.parse(vault.text.get(path)!).operations).toHaveLength(4);
  await closeDevice(b);
});

test('启动批量读取分片并在水印一致时跳过全量物化 / batched startup reads and watermark skip-materialize', async () => {
  const vault = new Vault(), local = new Local();
  const a = await device(vault, local, false, dailyPolicy, 'daily');
  for (let i = 0; i < 6; i++) {
    readSegment(a.history, `2026-12-11 09:0${i}:00`, `2026-12-11 09:0${i}:05`);
    await a.sync.flush(false, false);
  }
  await closeDevice(a);
  expect(typeof local.values.get('sqlite-watermark')).toBe('string');

  const adapter = new MemoryAdapter({'sql-wasm.wasm': bytes()});
  const sqlite = new SqliteStore(new LocalDatabaseAdapter(adapter, 'shared.sqlite', local), 'shared.sqlite', silentLogger);
  await sqlite.init();
  local.reads = 0; local.batchReads = 0;
  const sync = new SyncCoordinator({vault} as unknown as App, sqlite, local,
    () => ({mode:'daily',folder:'ActivityTracker',historyEnabled:true,historyLimit:100,markdownEnabled:false,sqliteEnabled:false}),
    () => {}, () => {}, dailyPolicy);
  let projections = 0;
  const origProject = sync.ledger.project.bind(sync.ledger);
  sync.ledger.project = () => { projections++; return origProject(); };
  await sync.init();
  expect(projections).toBe(0);
  expect(local.batchReads).toBeGreaterThan(0);
  expect(local.reads).toBe(0);
  expect(sqlite.getEvents()).toHaveLength(12);

  // 启动跳过物化后，增量直采通道仍保持可用 / Direct capture stays active after skipped startup materialization.
  let snapshots = 0;
  const origSnapshot = sqlite.snapshotState.bind(sqlite);
  sqlite.snapshotState = () => { snapshots++; return origSnapshot(); };
  const history = new SyncHistoryStore(sqlite, sync);
  readSegment(history, '2026-12-11 09:20:00', '2026-12-11 09:20:05');
  await sync.flush(false, false);
  expect(snapshots).toBe(0);

  // 未落盘检查点就重启时，水印不一致必须触发物化并找回记录 / Uncheckpointed crash mismatches watermark and materializes.
  const sqlite2 = new SqliteStore(new LocalDatabaseAdapter(new MemoryAdapter({'sql-wasm.wasm': bytes()}), 'shared.sqlite', local), 'shared.sqlite', silentLogger);
  await sqlite2.init();
  const sync2 = new SyncCoordinator({vault} as unknown as App, sqlite2, local,
    () => ({mode:'daily',folder:'ActivityTracker',historyEnabled:true,historyLimit:100,markdownEnabled:false,sqliteEnabled:false}),
    () => {}, () => {}, dailyPolicy);
  let crashProjections = 0;
  const origProject2 = sync2.ledger.project.bind(sync2.ledger);
  sync2.ledger.project = () => { crashProjections++; return origProject2(); };
  await sync2.init();
  expect(crashProjections).toBe(1);
  expect(sqlite2.getEvents()).toHaveLength(14);
  await sync.stop(); await sqlite.close();
  await sync2.stop(); await sqlite2.close();
});

test('按日自写回声不触发重读或脏索引，且多批重试成功后清除过期错误 / daily self-write echo suppression and stale publish error reset', async () => {
  const real = Date.now;
  let now = new Date(2026, 11, 12, 23, 50).getTime();
  Date.now = () => now;
  const vault = new Vault();
  try {
    const a = await device(vault, new Local(), false, dailyPolicy, 'daily');
    readSegment(a.history, '2026-12-12 23:49:00', '2026-12-12 23:49:05');
    await a.sync.flush();
    const dailyPath = [...vault.text.keys()].find(k => k.includes('/daily/'))!;
    const readsAfterPublish = vault.reads.filter(p => p === dailyPath).length;
    const writesAfterPublish = a.local.writes.length;

    // 模拟 Obsidian 文件监听回声，30 秒后不应重读也不应重写本机索引 / Self-write echo schedules no rescan or local write.
    a.sync.journalChanged(dailyPath);
    now += 35_000;
    await a.sync.flush(false, false);
    expect(vault.reads.filter(p => p === dailyPath)).toHaveLength(readsAfterPublish);
    expect(a.local.writes).toHaveLength(writesAfterPublish);

    // 跨日排队两批，先失败再单批恢复，第一批成功即应清除过期发布错误 / Multi-batch retry clears stale publish error after first batch succeeds.
    vault.fail = true;
    readSegment(a.history, '2026-12-12 23:55:00', '2026-12-12 23:55:05');
    await a.sync.flush(false, false);
    now += 300_000;
    await a.sync.flush(false, false);
    expect(a.sync.status.error).toContain('offline');
    now += 600_000; // rolls over to 2026-12-13
    readSegment(a.history, '2026-12-13 00:01:00', '2026-12-13 00:01:05');
    await a.sync.flush(false, false);
    expect(a.sync.status.queued).toBe(2);

    vault.fail = false;
    now += 300_000;
    await a.sync.flush(false, false);
    expect(a.sync.status.queued).toBe(1);
    expect(a.sync.status.error).toBe('');
    await closeDevice(a);
  } finally {
    Date.now = real;
  }
});

test('a manually emptied Markdown projection is preserved on the next save', async () => {
  const vault = new Vault();
  const a = await device(vault, new Local(), true);
  try {
    readSegment(a.history, '2026-12-11 10:00:00', '2026-12-11 10:01:00');
    await a.sync.flush();
    const path = [...vault.text.keys()].find(name => name.endsWith('.md'));
    if (!path) throw new Error('missing test projection');
    vault.text.set(path, '');
    readSegment(a.history, '2026-12-11 11:00:00', '2026-12-11 11:01:00');
    await a.sync.flush();
    expect(vault.text.get(path)).toBe('');
    expect(a.sync.status.error).toContain('保留手动修改');
  } finally {
    await a.sync.stop();
    await a.sqlite.close();
  }
});
