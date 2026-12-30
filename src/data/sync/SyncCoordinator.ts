import { JournalCatalog, type JournalIndex } from './journalIndex';
import { appendDaily, dailyDelta, readBatch, dayPattern, type Batch, type Receipt } from './dailyJournal';
import { formatLocalFull } from '../../core/time';
import type { PluginSettings } from '../../core/types';
import { newRecordId } from '../../services/recordId';
import { StorageProjection } from './StorageProjection';
import type { App, TFile } from 'obsidian';
import { SyncLedger, type LedgerOperation, type LedgerTable } from '../../core/syncLedger';
import { digest, stateEntities, projectHistory, validateHistoryOperations, type SyncHistoryState, type LedgerEntity } from './historyState';
import type { SqliteStore } from '../SqliteStore';
import type { LocalKeyValue } from './LocalDatabaseAdapter';

export interface SyncOptions { mode?:PluginSettings["journalMode"]; folder:string; historyEnabled:boolean; markdownEnabled:boolean; bodyMarkdownEnabled?:boolean; sqliteEnabled:boolean; historyLimit:number; }
interface LocalState { operations:LedgerOperation[]; pending:Batch[]; }
interface PublicationPolicy { intervalMs:number; canPublish:(path:string)=>Promise<boolean>; }
const COALESCE_MS = 15_000;
const SQLITE_CHECKPOINT_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const BATCH_BYTES = 512 * 1024;

/** 不可变日志先持久化；SQLite 和 Markdown 都是可重建的投影 / Persist the journal first; both projections are rebuildable. */
export class SyncCoordinator {
  readonly ledger = new SyncLedger();
  private pending:Batch[] = [];
  private catalog = new JournalCatalog();
  private unstored = new Map<string,Batch>();
  private indexDirty = false;
  private baseline = new Map<string,LedgerEntity>();
  private capturedVersion = -1;
  private directFrom = -1;
  private directThrough = -1;
  private directRows = new Map<string,LedgerEntity>();
  private needsMaterialize = false;
  private scanRequested = false;
  private scanAfter = Infinity;
  private readonly changedJournalPaths = new Set<string>();
  private readonly selfWrittenStamps = new Map<string,string>();
  private publishingPath:string|null = null;
  private chain:Promise<void> = Promise.resolve();
  private running:Promise<void>|null = null;
  private reschedule = false;
  private scheduledAt = 0;
  private timer:number|null = null;
  private checkpointTimer:number|null = null;
  private publicationTimer:number|null = null;
  private publishAfter = 0;
  private openBatch?:string;
  private projectTextSignature = '';
  private projectSqliteSignature = '';
  private lastCheckpoint = 0;
  private device = '';
  private eventSequence = 0;
  private stopped = false;
  private failure = '';
  private scanFailure = '';
  private readonly scanIssues = new Map<string,string>();
  private initialized = false;
  private readonly projection:StorageProjection;

  constructor(private readonly app:App,private readonly sqlite:SqliteStore,private readonly local:LocalKeyValue,private readonly options:()=>SyncOptions,private readonly changed:()=>void,private readonly error:(message:string)=>void,private readonly publication?:PublicationPolicy) {
    this.projection = new StorageProjection(app, sqlite, () => this.root, () => this.device);
  }

  get deviceId():string { return this.device; }
  nextEventSequence():number { return ++this.eventSequence; }
  get root():string {
    const root = this.options().folder.replace(/\/+$/, '');
    if (!root || root.startsWith('/') || root.split('/').some(part => !part || part.startsWith('.'))) throw new Error('同步目录必须是库内可同步目录');
    return root;
  }
  get status():{queued:number;operations:number;conflicts:number;error:string} {
    return {queued:this.pending.length,operations:this.ledger.size,conflicts:this.ledger.conflicts().length,error:this.failure};
  }
  private stage(key:string,batch:Batch):void {
    this.unstored.set(key,batch);
    this.indexDirty = true;
  }
  private async persist():Promise<void> {
    if (!this.indexDirty) return;
    // 索引、分片和待发队列在同一事务提交 / Commit segments, receipts and outbox together.
    const index:JournalIndex = {segments:[],pending:this.pending.map(batch=>batch.id),receipts:[]};
    if (this.openBatch) index.openBatch = this.openBatch;
    const entries:Array<[string,unknown]> = [...this.unstored].map(([key,batch])=>['segment:'+key,batch]);
    this.catalog.stage(this.unstored.keys(),index,entries);
    entries.push(['journal-index',index]);
    await this.local.setMany(entries);
    this.catalog.committed();
    this.unstored.clear();
    this.indexDirty = false;
  }
  async init():Promise<void> {
    const [existingDevice, stored, index, sqliteWatermark] = await this.local.getMany<unknown>(['device', 'ledger', 'journal-index', 'sqlite-watermark']) as [
      string | undefined,
      LocalState | undefined,
      JournalIndex | undefined,
      string | null | undefined,
    ];
    this.device = existingDevice ?? newRecordId('sync');
    if(!/^[a-zA-Z0-9-]+$/.test(this.device)) throw new Error('本机设备标识无效');
    if (!existingDevice) await this.local.set('device',this.device);
    const pendingIds = new Set(index?.pending ?? stored?.pending.map(batch=>batch.id));
    const allHeld = new Map<string,Batch>();
    const operations = stored?.operations ?? [];
    for (const batch of stored?.pending ?? []) {
      allHeld.set(batch.id,batch);
      if (!index) for (const op of batch.operations) operations.push(op);
    }
    if (index) {
      const segments = await this.catalog.load(this.local,index);
      this.openBatch = index.openBatch;
      const batches = await this.local.getMany<Batch>(segments.map(key=>'segment:'+key));
      for (let i = 0; i < segments.length; i++) {
        const key = segments[i];
        const batch = batches[i];
        if (!batch) throw new Error('本机同步分片缺失，已保留原始数据');
        for (const op of batch.operations) operations.push(op);
        if (pendingIds.has(batch.id) && key === 'local:'+batch.id) allHeld.set(batch.id,batch);
      }
    }
    this.ledger.merge(operations);
    this.observeEventSequences(operations);
    for (const id of pendingIds) {
      const batch = allHeld.get(id);
      if (!batch || !/^[a-zA-Z0-9-]+$/.test(id) || await digest(JSON.stringify(batch.operations)) !== batch.checksum) throw new Error('本机待同步队列校验失败，保留原始数据');
      this.pending.push(batch);
    }
    const migrating = !index;
    const legacy = await this.loadBaseline(migrating);
    if (!this.localOnly) await this.scan();
    // 本机 SQLite 带有与当前账本一致的水印且无新变更时，跳过启动全量物化 / Skip startup materialization when local SQLite matches the ledger watermark.
    const sqliteSynced = !migrating && !legacy && !this.needsMaterialize
      && this.sqlite.loadedLocalDatabase() && typeof sqliteWatermark === 'string'
      && sqliteWatermark === this.ledger.fingerprint();
    if (sqliteSynced) {
      this.capturedVersion = this.sqlite.getMutationVersion();
      this.resetDirect(this.capturedVersion);
    } else {
      this.needsMaterialize = true;
      await this.materialize();
    }
    this.sqlite.useJournalCheckpoints();
    this.initialized = true;
    try { await this.publishWhenReady(); } catch (error) { this.report(error); this.schedule(RETRY_MS); }
    this.planScanRetry();
    this.planCheckpoint();
    this.planPublication();
  }
  private async loadBaseline(migrating:boolean):Promise<boolean> {
    // 启动期间尚无计时写入，迁移和基线共用一次快照。 / No writers before startup completes; reuse the migration snapshot.
    const current = this.sqlite.snapshotState();
    const legacy = current.events.some(event=>!event.syncId);
    const baseline = legacy && !migrating ? [] : await stateEntities(current);
    if (migrating) {
      await this.bootstrap(baseline);
      this.indexDirty = true;
      await this.persist();
    }
    if (!legacy) for (const entry of baseline) this.baseline.set(entry.table+':'+entry.entity,entry);
    return legacy;
  }
  private async bootstrap(entries:readonly LedgerEntity[]):Promise<void> {
    const known = new Map<string,Set<string>>();
    for (const op of this.ledger.all()) {
      const key = op.table+':'+op.entity;
      const values = known.get(key) ?? new Set<string>();
      values.add(JSON.stringify(op.value));
      known.set(key,values);
    }
    const fresh:LedgerOperation[] = [];
    for (const entry of entries) {
      if (known.get(entry.table+':'+entry.entity)?.has(JSON.stringify(entry.value))) continue;
      const id = 'bootstrap-'+await digest(JSON.stringify(entry));
      fresh.push({schema:1,id,device:'legacy-import',table:entry.table,entity:entry.entity,parents:[],logical:1,at:'1970-01-01T00:00:00.000Z',action:'put',value:entry.value});
    }
    await this.enqueue(fresh);
  }
  private report(error:unknown):void {
    const message = error instanceof Error ? error.message : '同步保存失败';
    if (message !== this.failure) this.error(message);
    this.failure = message;
  }
  /** 常规追加只采集被写入的行，版本断层走完整对账 / Capture ordinary writes by row; untracked mutations force reconciliation. */
  noteLocalRows(before:number,entries:readonly LedgerEntity[]):void {
    if (before === this.capturedVersion && before !== this.directThrough) this.resetDirect(before);
    if (before === this.directThrough) {
      for (const entry of entries) this.directRows.set(entry.table+':'+entry.entity,entry);
      this.directThrough = this.sqlite.getMutationVersion();
    }
    this.schedule();
  }
  private resetDirect(version:number):void {
    this.directRows = new Map();
    this.directFrom = version;
    this.directThrough = version;
  }
  private get localOnly():boolean { return this.options().mode === 'local'; }
  private get interval():number { return this.options().mode === 'daily' ? 300_000 : this.publication?.intervalMs ?? 30_000; }
  modeChanged():void {
    if (this.publicationTimer) window.clearTimeout(this.publicationTimer);
    this.publicationTimer = null;
    this.publishAfter = 0;
    this.scanRequested = !this.localOnly;
    this.planPublication();
    this.schedule(0);
  }
  journalChanged(path:string):void {
    if (this.localOnly) return;
    const directory = this.root+'/changes';
    if (path !== directory && !path.startsWith(directory+'/') && !path.startsWith(this.root+'/daily/')) return;
    if (!this.publication) {
      this.scanRequested = true;
      this.schedule();
      return;
    }
    const owned = directory+'/'+this.device+'/';
    if (this.device && path.startsWith(owned) && /^[-a-z0-9]+\.json$/i.test(path.slice(owned.length)) && this.pending.some(batch=>owned+batch.id+'.json'===path)) return;
    // 本设备刚写完每日文件触发的回声无需重扫 / Ignore self-write echoes on this device's daily file when metadata matches.
    if (this.publishingPath === path) return;
    const ownedDaily = this.root+'/daily/'+this.device+'/';
    if (this.device && path.startsWith(ownedDaily) && !this.scanIssues.has(path)) {
      const current = this.app.vault.getFileByPath(path);
      const stamp = current ? fileStamp(current.stat) : undefined;
      if (stamp && stamp === this.selfWrittenStamps.get(path)) return;
    }
    this.changedJournalPaths.add(path);
    this.scanAfter = Math.min(this.scanAfter,Date.now()+this.publication.intervalMs);
    this.planScanRetry();
  }
  private planScanRetry():void {
    if (Number.isFinite(this.scanAfter)) this.schedule(Math.max(0,this.scanAfter-Date.now()));
  }
  schedule(delay=COALESCE_MS):void {
    if (this.stopped) return;
    if (this.running) { this.reschedule = true; return; }
    const due = Date.now()+delay;
    if (this.timer) {
      if (this.scheduledAt <= due) return;
      window.clearTimeout(this.timer);
    }
    this.scheduledAt = due;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.flush(false,false).catch(error=>{this.report(error);this.schedule(RETRY_MS);});
    },delay);
  }
  private serial(operation:()=>Promise<void>):Promise<void> {
    const task = this.chain.then(operation);
    this.chain = task.catch(() => {});
    return task;
  }
  flush(checkpoint=true,scan=true,outputs=checkpoint):Promise<void> {
    if (scan) this.scanRequested = true;
    if (this.running && !checkpoint) {
      const next = ():Promise<void> => this.flush(false,false);
      return this.running.then(next,next);
    }
    const task = this.serial(()=>this.runFlush(checkpoint,outputs));
    this.running = task;
    const finish = ():void => {
      if (this.running !== task) return;
      this.running = null;
      if (this.reschedule) { this.reschedule = false; this.schedule(); }
      else if ((!this.localOnly && !this.publication && this.pending.length) || this.indexDirty || this.needsMaterialize) this.schedule(RETRY_MS);
      this.planScanRetry();
    };
    void task.then(finish,finish);
    return task;
  }
  async stop():Promise<void> {
    this.stopped = true;
    if (this.timer) window.clearTimeout(this.timer);
    if (this.checkpointTimer) window.clearTimeout(this.checkpointTimer);
    if (this.publicationTimer) window.clearTimeout(this.publicationTimer);
    await this.flush(true,false,false);
    // 关闭成功后释放历史，失败时保留重试数据。 / Keep retry state if the final flush fails.
    this.initialized = false;
    this.ledger.release();
    this.baseline.clear();
    this.directRows.clear();
    this.catalog = new JournalCatalog();
    this.changedJournalPaths.clear();
    this.selfWrittenStamps.clear();
    this.scanIssues.clear();
    this.unstored.clear();
    this.pending = [];
  }
  private async runFlush(checkpoint=false,outputs=false):Promise<void> {
    if (!this.initialized) return;
    const revision = this.sqlite.getRevision();
    await this.persist();
    await this.capture();
    if (this.scanRequested || Date.now() >= this.scanAfter) {
      const paths = this.scanRequested ? undefined : [...this.changedJournalPaths];
      this.scanRequested = false;
      this.changedJournalPaths.clear();
      this.scanAfter = Infinity;
      if (!this.localOnly) await this.scan(paths);
    }
    await this.materialize();
    try { await this.publishWhenReady(outputs); } catch(error) { this.report(error); }
    this.planPublication();
    if (this.sqlite.getRevision() !== revision) this.changed();
    const options = this.options();
    try {
      const version = this.sqlite.getMutationVersion();
      const sqliteSignature = JSON.stringify([options.folder,version]);
      const writeSqlite = !this.localOnly && outputs && options.sqliteEnabled && this.projectSqliteSignature !== sqliteSignature;
      // 自动检查点只存本机，并与账本水印同事务提交 / Automatic checkpoints stay local and commit atomically with the ledger watermark.
      if (writeSqlite || (checkpoint && this.sqlite.hasUncheckpointedChanges())) {
        const watermark = this.sqlite.getMutationVersion() === this.capturedVersion && !this.needsMaterialize ? this.ledger.fingerprint() : null;
        await this.sqlite.saveJournalCheckpoint(
          writeSqlite ? bytes=>this.projection.writeSqlite(bytes) : undefined,
          bytes=>this.local.setMany([['sqlite',bytes],['sqlite-watermark',watermark]]),
        );
        if (writeSqlite) this.projectSqliteSignature = sqliteSignature;
        this.lastCheckpoint = Date.now();
        if(this.checkpointTimer) window.clearTimeout(this.checkpointTimer);
        this.checkpointTimer = null;
      }
      const signature = this.textSignature(options);
      if (!this.localOnly && outputs && signature !== this.projectTextSignature) {
        await this.projection.saveText(options.markdownEnabled,options.bodyMarkdownEnabled===true);
        this.projectTextSignature = signature;
      }
      if (!this.pending.length && !this.scanFailure) this.failure = '';
    } catch (error) { this.report(error); }
    finally { this.planCheckpoint(); }
  }
  private textSignature(options:SyncOptions):string {
    return JSON.stringify([this.sqlite.getRevision(),options.folder,options.markdownEnabled,options.bodyMarkdownEnabled]);
  }
  private planCheckpoint():void {
    if (this.stopped || this.checkpointTimer || !this.sqlite.hasUncheckpointedChanges()) return;
    const delay = this.lastCheckpoint ? Math.max(RETRY_MS, SQLITE_CHECKPOINT_MS-(Date.now()-this.lastCheckpoint)) : SQLITE_CHECKPOINT_MS;
    this.checkpointTimer = window.setTimeout(() => {
      this.checkpointTimer = null;
      void this.flush(true,false,false).catch(error=>{this.report(error);this.planCheckpoint();});
    },delay);
  }
  private async enqueue(operations:LedgerOperation[],materialize=true):Promise<void> {
    if (!operations.length) return;
    validateHistoryOperations(operations);
    const encode = new TextEncoder();
    const batches:Batch[] = [];
    const tail = this.pending[this.pending.length-1];
    const day = this.options().mode === 'batches' || !this.options().mode ? undefined : formatLocalFull(new Date(Date.now())).slice(0,10);
    const open = this.publication && tail?.id === this.openBatch && tail?.day === day ? tail : undefined;
    let chunk = open ? [...open.operations] : [];
    let bytes = 256 + (open ? encode.encode(JSON.stringify(chunk)).byteLength - 1 : 0);
    let batchId = open?.id;
    const finish = async ():Promise<void> => {
      if (!chunk.length) return;
      batches.push({schema:1,...(day ? {day} : {}),id:batchId ?? newRecordId('sync'),operations:chunk,checksum:await digest(JSON.stringify(chunk))});
      batchId = undefined;
      chunk = [];
      bytes = 256;
    };
    for (const op of operations) {
      const length = encode.encode(JSON.stringify(op)).byteLength+1;
      if (bytes+length > BATCH_BYTES) await finish();
      chunk.push(op);
      bytes += length;
    }
    await finish();
    this.ledger.merge(operations);
    this.observeEventSequences(operations);
    this.needsMaterialize ||= materialize;
    if (open) this.pending.pop();
    for (const batch of batches) {
      this.pending.push(batch);
      this.stage('local:'+batch.id,batch);
    }
    if (this.publication) this.openBatch = batches[batches.length-1]?.id;
  }
  private observeEventSequences(operations:readonly LedgerOperation[]):void {
    for (const operation of operations) {
      if (operation.table !== 'event' || operation.action !== 'put') continue;
      const event = operation.value as {syncDevice?:string;syncSequence?:number};
      if (event?.syncDevice === this.device && typeof event.syncSequence === 'number' && Number.isSafeInteger(event.syncSequence)) {
        this.eventSequence = Math.max(this.eventSequence,event.syncSequence);
      }
    }
  }
  private async capture():Promise<void> {
    const version = this.sqlite.getMutationVersion();
    if (version === this.capturedVersion) return;
    const localRows = this.directFrom === this.capturedVersion && this.directThrough === version ? this.directRows : null;
    this.resetDirect(version);
    if (localRows) {
      const operations:LedgerOperation[] = [];
      for (const [key,entry] of localRows) {
        if (sameValue(this.baseline.get(key)?.value,entry.value)) continue;
        operations.push(this.ledger.create(entry.table,entry.entity,entry.value,this.device,newRecordId('sync'),new Date().toISOString(),this.options().historyEnabled));
      }
      await this.enqueue(operations,false);
      for (const [key,entry] of localRows) this.baseline.set(key,entry);
      this.capturedVersion = version;
      await this.persist();
      return;
    }
    const state = await stateEntities(this.sqlite.snapshotState());
    const current = new Map(state.map(entry=>[entry.table+':'+entry.entity,entry]));
    const ops:LedgerOperation[] = [];
    for (const [key,entry] of current) {
      if (sameValue(this.baseline.get(key)?.value,entry.value)) continue;
      ops.push(this.ledger.create(entry.table,entry.entity,entry.value,this.device,newRecordId('sync'),new Date().toISOString(),this.options().historyEnabled));
    }
    for (const [key,entry] of this.baseline) if (!current.has(key)) ops.push(this.ledger.create(entry.table,entry.entity,undefined,this.device,newRecordId('sync'),new Date().toISOString(),this.options().historyEnabled));
    await this.enqueue(ops);
    this.baseline = current;
    this.capturedVersion = version;
    await this.persist();
  }
  // 仅遍历同步日志目录，避免启动和布局就绪时枚举整个库。 / Scope discovery to the journal subtree.
  private journalFiles(directory:string):TFile[] {
    const vault = this.app.vault;
    const root = vault.getFolderByPath(directory);
    if (!root) return [];
    const folders = [root];
    const files:TFile[] = [];
    for (const folder of folders) {
      for (const child of folder.children) {
        const nested = vault.getFolderByPath(child.path);
        if (nested) folders.push(nested);
        else if (child.path.endsWith('.json')) {
          const file = vault.getFileByPath(child.path);
          if (file) files.push(file);
        }
      }
    }
    return files;
  }
  private async scan(paths?:readonly string[]):Promise<void> {
    const prefix = this.root+'/changes/';
    const fullScan = !paths || paths.some(path=>!path.endsWith('.json'));
    const daily = this.root+'/daily/';
    const files = fullScan ? [...this.journalFiles(this.root+'/changes'), ...this.journalFiles(this.root+'/daily')] : paths.map(path=>this.app.vault.getFileByPath(path)).filter(file=>file!==null);
    if (fullScan) this.scanIssues.clear();
    else for (const path of paths) this.scanIssues.delete(path);
    for (const file of files) {
      const isDaily = file.path.startsWith(daily);
      if ((!isDaily && !file.path.startsWith(prefix)) || file.extension !== 'json') continue;
      const path = file.path;
      const stamp = fileStamp(file.stat);
      const previous = this.catalog.receipts.get(path);
      if (stamp && previous?.stamp === stamp && !(isDaily && paths?.includes(path))) {
        if (previous.error) this.scanIssues.set(path,previous.error);
        continue;
      }
      let content:string;
      try { content = await this.app.vault.read(file); }
      catch (error) {
        this.changedJournalPaths.add(path);
        this.scanAfter = Math.min(this.scanAfter,Date.now()+RETRY_MS);
        this.scanIssues.set(path,path+'：'+errorMessage(error));
        continue;
      }
      const hash = await digest(content);
      // 文件可能仍在同步中。只给对应文件版本登记回执 / Only receipt the version actually read.
      if (file.path !== path || fileStamp(file.stat) !== stamp) {
        this.changedJournalPaths.add(file.path);
        this.scanAfter = Math.min(this.scanAfter,Date.now()+RETRY_MS);
        continue;
      }
      if (previous && !previous.error && previous.hash === hash && previous.stamp === stamp) continue;
      let receipt:Receipt;
      try {
        if (!isDaily && previous?.hash && previous.hash !== hash) throw new Error('不可变变更文件被改写');
        const raw = await readBatch(content);
        const operations = isDaily ? await dailyDelta(raw,path,previous) : raw.operations;
        if (this.ledger.hasNewOperations(operations)) {
          validateHistoryOperations(operations);
          this.ledger.merge(operations);
          this.observeEventSequences(operations);
          this.needsMaterialize = true;
          this.stage('remote:'+hash,{schema:1,id:raw.id,operations,checksum:isDaily ? await digest(JSON.stringify(operations)) : raw.checksum});
        }
        receipt = isDaily ? {stamp,hash,count:raw.operations.length,checksum:raw.checksum} : {stamp,hash};
      } catch (error) {
        const message = path+'：'+errorMessage(error);
        this.scanIssues.set(path,message);
        receipt = {...previous,stamp,error:message};
      }
      // 无文件统计的适配器不得用不可靠的标记跳过内容检查 / Only cache trustworthy file metadata.
      if (stamp || isDaily) { this.catalog.set(path,receipt); this.indexDirty = true; }
    }
    await this.persist();
    const issues = [...this.scanIssues.values()];
    this.scanFailure = issues.length ? '保留异常批次，继续合并有效数据。'+issues.join('；') : '';
    if (this.scanFailure) this.report(new Error(this.scanFailure));
  }
  private async materialize():Promise<void> {
    while (this.needsMaterialize) {
      if (this.initialized) await this.capture();
      const version = this.sqlite.getMutationVersion();
      if(this.initialized && version !== this.capturedVersion) continue;
      const state = projectHistory(this.ledger.project());
      const entries = await stateEntities(state);
      if (this.initialized && version !== this.sqlite.getMutationVersion()) continue;
      const next = new Map(entries.map(entry=>[entry.table+':'+entry.entity,entry]));
      const changedTables = new Set<LedgerTable>();
      for (const [key,entry] of next) {
        if (!sameValue(this.baseline.get(key)?.value,entry.value)) changedTables.add(entry.table);
      }
      for (const [key,entry] of this.baseline) {
        if (!next.has(key)) changedTables.add(entry.table);
      }
      if (changedTables.size) this.sqlite.applySynchronizedState(state,changedTables);
      this.baseline = next;
      this.capturedVersion = this.sqlite.getMutationVersion();
      this.resetDirect(this.capturedVersion);
      this.needsMaterialize = false;
    }
  }
  private planPublication():void {
    if (!this.publication || this.stopped) return;
    if (this.localOnly || !this.pending.length) {
      this.publishAfter = 0;
      if (this.publicationTimer) window.clearTimeout(this.publicationTimer);
      this.publicationTimer = null;
      return;
    }
    if (this.publicationTimer) return;
    this.publishAfter ||= Date.now()+this.interval;
    this.publicationTimer = window.setTimeout(() => {
      this.publicationTimer = null;
      void this.flush(false,false).catch(error=>{this.report(error);this.publishAfter=0;this.planPublication();});
    }, Math.max(0,this.publishAfter-Date.now()));
  }
  private pathFor(batch:Batch):string {
    if (batch.day !== undefined) {
      if (!dayPattern.test(batch.day)) throw new Error('本机待发日期无效');
      return this.root+'/daily/'+this.device+'/'+batch.day+'.json';
    }
    return this.root+'/changes/'+this.device+'/'+batch.id+'.json';
  }
  private async publishWhenReady(manual=false):Promise<void> {
    if (this.localOnly || !this.pending.length) return;
    if (this.publication) {
      if (this.stopped || (!manual && (!this.publishAfter || Date.now() < this.publishAfter))) return;
      if (this.publicationTimer) window.clearTimeout(this.publicationTimer);
      this.publicationTimer = null;
      this.publishAfter = Date.now()+this.interval;
    }
    try {
      while (this.pending.length && !this.localOnly) {
        const batch = this.pending[0];
        const path = this.pathFor(batch);
        if (this.publication && (!await this.publication.canPublish(path) || this.stopped || this.localOnly)) break;
        if (batch.id === this.openBatch) {
          // 首次写入之前冻结，重试时仍用同一 ID 和内容 / Seal before publication for idempotent retries.
          this.openBatch = undefined;
          this.indexDirty = true;
          await this.persist();
        }
        let directory = '';
        for (const segment of path.split('/').slice(0,-1)) {
          directory = directory ? directory+'/'+segment : segment;
          if (!this.app.vault.getAbstractFileByPath(directory)) await this.app.vault.createFolder(directory);
        }
        if (batch.day) {
          this.publishingPath = path;
          try {
            const receipt = await appendDaily(this.app.vault,path,batch,this.catalog.receipts.get(path),
              rows=>this.ledger.hasNewOperations(rows));
            if (receipt.stamp) this.selfWrittenStamps.set(path,receipt.stamp);
            this.catalog.set(path,receipt);
          } catch (error) {
            this.publishingPath = null;
            this.selfWrittenStamps.delete(path);
            this.journalChanged(path);
            throw error;
          } finally {
            this.publishingPath = null;
          }
        } else {
          const content = JSON.stringify(batch);
          const existing = this.app.vault.getAbstractFileByPath(path);
          if (existing && await this.app.vault.adapter.read(path) !== content) throw new Error('批次路径冲突，保留本机队列：'+path);
          const file = existing ?? await this.app.vault.create(path,content);
          if (file && 'stat' in file) this.catalog.set(path,{stamp:fileStamp(file.stat as {size:number;mtime:number;ctime?:number}),hash:await digest(content)});
        }
        this.pending.shift();
        this.indexDirty = true;
        if (!this.scanFailure) this.failure = '';
        if (this.publication && !manual) break;
      }
    } finally { await this.persist(); }
  }
  exportSqlite():ArrayBuffer{return this.sqlite.exportBinary();}
  importSqlite(bytes:ArrayBuffer):Promise<void>{return this.mergeState(this.sqlite.decodeSnapshot(bytes));}
  versions():LedgerOperation[]{return this.ledger.all().filter(op=>op.checkpoint||op.device==='legacy-import').sort((a,b)=>b.at.localeCompare(a.at)).slice(0,this.options().historyLimit);}
  restore(id:string):Promise<void>{return this.serial(async()=>{
    await this.runFlush();const original=this.ledger.all().find(op=>op.id===id);if(!original)throw new Error('历史版本不存在');
    let table=original.table,entity=original.entity,value=original.action==='delete'?undefined:original.value;
    if(table==='editArchive'&&value&&typeof value==='object'&&'recordKey'in value&&typeof value.recordKey==='string'){table='edit';entity=value.recordKey;}
    if(table==='edit'&&value&&typeof value==='object'&&'recordKey'in value){const current=this.ledger.project().get('edit:'+entity)?.value;const version=current&&typeof current==='object'&&'version'in current&&typeof current.version==='number'?current.version:0;value={...value,editId:newRecordId('sync'),version:version+1,updatedAt:new Date().toISOString()};}
    const operations=[this.ledger.create(table,entity,value,this.device,newRecordId('sync'),new Date().toISOString(),true)];
    if(table==='manual'||table==='countdown')operations.push(this.ledger.create('edit',table+':'+entity,undefined,this.device,newRecordId('sync'),new Date().toISOString(),true));
    await this.enqueue(operations);await this.persist();await this.runFlush(true);
  });}
  mergeState(state:SyncHistoryState):Promise<void>{return this.serial(async()=>{
    await this.runFlush();const entries=await stateEntities(state),ops:LedgerOperation[]=[],projected=this.ledger.project(),incomingEdits=new Set(entries.filter(entry=>entry.table==='edit').map(entry=>entry.entity));
    for(const entry of entries){const current=projected.get(entry.table+':'+entry.entity);if(current?.action==='put'&&JSON.stringify(current.value)===JSON.stringify(entry.value))continue;ops.push(this.ledger.create(entry.table,entry.entity,entry.value,this.device,newRecordId('sync'),new Date().toISOString(),this.options().historyEnabled));
      if((entry.table==='manual'||entry.table==='countdown')&&!incomingEdits.has(entry.table+':'+entry.entity))ops.push(this.ledger.create('edit',entry.table+':'+entry.entity,undefined,this.device,newRecordId('sync'),new Date().toISOString(),this.options().historyEnabled));
    }
    await this.enqueue(ops);await this.persist();await this.runFlush(true);
  });}

}

function errorMessage(error:unknown):string { return error instanceof Error ? error.message : '读取失败'; }
function fileStamp(stat?:{size:number;mtime:number;ctime?:number}):string|undefined {
  return stat ? [stat.size,stat.mtime,stat.ctime].join(':') : undefined;
}
function sameValue(a:unknown,b:unknown):boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a).filter(([,value])=>value!==undefined);
  const right = Object.entries(b).filter(([,value])=>value!==undefined);
  return left.length === right.length && left.every(([key,value])=>Object.hasOwnProperty.call(b,key) && sameValue(value,(b as Record<string,unknown>)[key]));
}
