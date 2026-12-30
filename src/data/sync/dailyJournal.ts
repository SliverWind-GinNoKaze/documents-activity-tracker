import type { Vault } from 'obsidian';
import { parseLedgerOperation, type LedgerOperation } from '../../core/syncLedger';
import { digest, validateHistoryOperations } from './historyState';

export interface Batch { schema:1; id:string; operations:LedgerOperation[]; checksum:string; day?:string; }
export interface Receipt { stamp?:string; hash?:string; error?:string; count?:number; checksum?:string; }
export const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

export async function readBatch(content:string):Promise<Batch> {
  const raw:unknown = JSON.parse(content);
  if (!raw || typeof raw !== 'object' || !('schema' in raw) || raw.schema !== 1 ||
      !('id' in raw) || typeof raw.id !== 'string' || !('operations' in raw) || !Array.isArray(raw.operations) ||
      !('checksum' in raw) || typeof raw.checksum !== 'string') throw new Error('同步批次无效');
  const operations = raw.operations.map(parseLedgerOperation);
  if (await digest(JSON.stringify(operations)) !== raw.checksum) throw new Error('同步批次校验失败');
  return { schema:1, id:raw.id, operations, checksum:raw.checksum };
}

// 只接受在已确认前缀后追加的版本，拒绝截断或同名覆盖。 / A daily file must extend the accepted prefix.
export async function dailyDelta(batch:Batch, path:string, previous?:Receipt):Promise<LedgerOperation[]> {
  const parts = path.split('/');
  const owner = parts[parts.length-2];
  if (!dayPattern.test(batch.id) || parts.pop() !== batch.id+'.json' ||
      batch.operations.some(op=>op.device!==owner && op.device!=='legacy-import')) throw new Error('每日记录的设备或日期不匹配');
  const count = previous?.count ?? 0;
  if (count && (batch.operations.length < count ||
      await digest(JSON.stringify(batch.operations.slice(0,count))) !== previous?.checksum)) throw new Error('每日记录被截断或改写，保留原始数据');
  return batch.operations.slice(count);
}

// 写后回执失败时按操作 ID 重试。读写间的外部变更必须留给下次合并。 / Retry by operation ID and guard against concurrent replacement.
export async function appendDaily(vault:Vault,path:string,batch:Batch,previous:Receipt|undefined, hasUnknown:(rows:LedgerOperation[])=>boolean):Promise<Receipt> {
  const existing = vault.getFileByPath(path);
  if (!existing && (previous?.count || await vault.adapter.exists(path))) throw new Error('每日记录缺失或尚未就绪，保留待发队列');
  const before = existing ? await vault.read(existing) : '';
  const current = existing ? await readBatch(before) : undefined;
  if (current) {
    const delta = await dailyDelta(current,path,previous);
    validateHistoryOperations(delta);
    if (hasUnknown(delta)) throw new Error('每日记录含未读取的变更，先合并再发布');
  }
  const operations = current?.operations ?? [];
  const known = new Map(operations.map(op=>[op.id,op]));
  const length = operations.length;
  for (const op of batch.operations) {
    const old = known.get(op.id);
    if (old && JSON.stringify(old)!==JSON.stringify(op)) throw new Error('每日记录操作冲突：'+op.id);
    if (!old) { operations.push(op); known.set(op.id,op); }
  }
  const checksum = await digest(JSON.stringify(operations));
  const content = JSON.stringify({schema:1,id:batch.day,operations,checksum});
  if (!existing) await vault.create(path,content);
  else if (length !== operations.length) {
    await vault.process(existing, value=>{
      if (value !== before) throw new Error('每日记录已变化，稍后重新合并');
      return content;
    });
  }
  const finalContent = length === operations.length ? before : content;
  const file = vault.getFileByPath(path);
  if (!file || await vault.read(file) !== finalContent) throw new Error('每日记录写入后校验失败，保留待发队列');
  const stat = file.stat;
  return {count:operations.length,checksum,hash:await digest(finalContent),stamp:[stat.size,stat.mtime,stat.ctime].join(':')};
}
