import { newRecordId } from '../../services/recordId';
import type { HistoryStore } from '../historyStore';
import type { SqliteStore } from '../SqliteStore';
import type { SyncCoordinator } from './SyncCoordinator';
import type { CountdownSession,ManualSession,RecordEntry,TimelineEvent } from '../../core/types';
import type { RecordEdit,EventHistory } from '../../core/recordEditing';
/** 所有写入共用同一落盘链路，手动保存不结束计时 / A single durable write path; manual save never stops a timer. */
export class SyncHistoryStore implements HistoryStore {
  constructor(private readonly inner:SqliteStore,private readonly sync:SyncCoordinator){}
  private change<T>(operation:()=>T):T{const result=operation();this.sync.schedule();return result;}
  isReady():boolean{return this.inner.isReady();}
  getRevision():number{return this.inner.getRevision();}
  getEvents():EventHistory{return this.inner.getEvents();}
  getRecordEdits():RecordEdit[]{return this.inner.getRecordEdits();}
  async commitRecordEdit(edit:RecordEdit):Promise<void>{await this.sync.flush(false);await this.inner.commitRecordEdit(edit);await this.sync.flush(false,false);}
  appendEvents(events:readonly TimelineEvent[]):void {
    const before = this.inner.getMutationVersion();
    const rows = events.map(event=>({...event,syncId:newRecordId('sync'),syncDevice:this.sync.deviceId,syncSequence:this.sync.nextEventSequence()}));
    this.inner.appendEvents(rows);
    this.sync.noteLocalRows(before,rows.map(value=>({table:'event',entity:value.syncId,value})));
  }
  replaceEvents(events:readonly TimelineEvent[]):void{this.change(()=>this.inner.replaceEvents(events));}
  deleteFileEvents(path:string):number{return this.change(()=>this.inner.deleteFileEvents(path));}
  getRecords():Record<string,RecordEntry>{return this.inner.getRecords();}
  getRecord(path:string):RecordEntry|null{return this.inner.getRecord(path);}
  applySessionSave(path:string,data:{activeSeconds:number;unfocusedSeconds:number;lastReadAt:string}):void {
    const before = this.inner.getMutationVersion();
    this.inner.applySessionSave(path,data);
    const value = this.inner.getRawRecord(path);
    if (value) this.sync.noteLocalRows(before,[{table:'record',entity:path,value}]);
    else this.sync.schedule();
  }
  upsertRecord(path:string,data:Partial<RecordEntry>):void{this.change(()=>this.inner.upsertRecord(path,data));}
  deleteRecord(path:string):void{this.change(()=>this.inner.deleteRecord(path));}
  getManualSessions():ManualSession[]{return this.inner.getManualSessions();}
  getManualSessionsInRange(from:string,to:string):ManualSession[]{return this.inner.getManualSessionsInRange(from,to);}
  appendManualSession(session:ManualSession):void{this.change(()=>this.inner.appendManualSession(session));}
  deleteManualSession(id:string):void{this.change(()=>this.inner.deleteManualSession(id));}
  updateManualSessionNote(id:string,note:string):boolean{return this.change(()=>this.inner.updateManualSessionNote(id,note));}
  getCountdownSessions():CountdownSession[]{return this.inner.getCountdownSessions();}
  getCountdownSessionsInRange(from:string,to:string):CountdownSession[]{return this.inner.getCountdownSessionsInRange(from,to);}
  appendCountdownSession(session:CountdownSession):void{this.change(()=>this.inner.appendCountdownSession(session));}
  deleteCountdownSession(id:string):void{this.change(()=>this.inner.deleteCountdownSession(id));}
  clearAll():void{this.change(()=>this.inner.clearAll());}
  async flushNow(options?:Parameters<HistoryStore['flushNow']>[0]):Promise<void>{
    if (options?.coalesce && !options.force && options.trigger !== 'quit') {
      this.sync.schedule();
      return;
    }
    await this.sync.flush(options?.force===true||options?.trigger==='quit',false,false);
  }
}
