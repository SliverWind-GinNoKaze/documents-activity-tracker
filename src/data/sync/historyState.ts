import { readHistoryRows, type SyncHistoryState } from '../../core/historyRows';
export type { SyncHistoryState } from '../../core/historyRows';
import { parseSessionStartTime } from '../../core/time';
import { eventHistory,latestRecordEdits } from '../../core/recordEditing';
import { buildFileRecords } from '../../core/timeline';
import type { LedgerOperation,LedgerTable } from '../../core/syncLedger';
export async function digest(value:string):Promise<string>{return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))).map(v=>v.toString(16).padStart(2,'0')).join('');}
export interface LedgerEntity {table:LedgerTable;entity:string;value:unknown;}
export async function stateEntities(state:SyncHistoryState):Promise<LedgerEntity[]>{
  const duplicate=new Map<string,number>(),events:LedgerEntity[]=[];
  for(const event of state.events){const identified=event;let id=identified.syncId;
    if(!id){const hash=await digest(JSON.stringify(event)),ordinal=duplicate.get(hash)??0;duplicate.set(hash,ordinal+1);id='legacy-'+hash+'-'+ordinal;}
    events.push({table:'event',entity:id,value:{...event,syncId:id}});
  }
  return [...events,...Object.entries(state.records).map(([entity,value]):LedgerEntity=>({table:'record',entity,value})),...state.manual.map(value=>({table:'manual' as const,entity:value.id,value})),...state.countdown.map(value=>({table:'countdown' as const,entity:value.id,value})),...state.edits.map(value=>({table:'editArchive' as const,entity:value.editId,value})),...latestRecordEdits(state.edits).map(value=>({table:'edit' as const,entity:value.recordKey,value}))];
}
/** 校验新增行，不重复遍历整库 / Validate incoming rows without rebuilding the whole history. */
export function validateHistoryOperations(operations:readonly LedgerOperation[]):void {
  readHistoryRows(operations);
}
export function projectHistory(operations:Map<string,LedgerOperation>):SyncHistoryState {
  const state=readHistoryRows(operations.values());
  // 同一设备的同秒事件按采集顺序重放；旧事件保留原有顺序 / Replay equal-second events in source order, preserving legacy order.
  state.events.sort((a,b)=>a.time.localeCompare(b.time) || (a.syncDevice??'').localeCompare(b.syncDevice??'')
    || (a.syncSequence??0)-(b.syncSequence??0));
  // 汇总从合并后的事件重算，不能对两份累计值简单取大或相加 / Recompute totals from merged events, never MAX or SUM snapshot counters.
  const records=buildFileRecords(eventHistory(state.events,state.edits),state.events.reduce((latest,event)=>Math.max(latest,parseSessionStartTime(event.time)?.getTime()??0),0),undefined,{limitToObserved:true});
  for(const [key,value] of Object.entries(records))if(operations.get('record:'+key)?.action!=='delete')state.records[key]={fileName:value.fileName,totalReadTime:value.totalReadTime,unfocusedReadTime:value.unfocusedReadTime,lastReadAt:value.lastReadAt};
  return state;
}
