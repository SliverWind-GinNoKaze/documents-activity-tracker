/** 不可变操作集合：按因果关系合并，绝不按文件时间取整库 / Immutable, causally merged operations, never whole-file mtime replacement. */
export type LedgerTable = 'event' | 'record' | 'manual' | 'countdown' | 'edit' | 'editArchive';
export interface LedgerOperation {
  schema: 1; id: string; device: string; entity: string; table: LedgerTable;
  parents: string[]; logical: number; at: string; action: 'put' | 'delete'; value?: unknown;
  checkpoint?: boolean;
}
export function parseLedgerOperation(raw: unknown): LedgerOperation {
  if(!raw||typeof raw!=='object')throw new Error('变更不是对象');
  const value=raw as Record<string,unknown>;
  if(value.schema!==1||typeof value.id!=='string'||!value.id||typeof value.device!=='string'||typeof value.entity!=='string'||
    !['event','record','manual','countdown','edit','editArchive'].includes(typeof value.table==='string'?value.table:'')||
    !Array.isArray(value.parents)||!value.parents.every(parent=>typeof parent==='string')||
    typeof value.logical!=='number'||!Number.isSafeInteger(value.logical)||value.logical<1||typeof value.at!=='string'||
    (value.action!=='put'&&value.action!=='delete')||(value.action==='put'&&!('value' in value)))throw new Error('变更格式无效');
  return value as unknown as LedgerOperation;
}
function hashOpId(value: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export class SyncLedger {
  private operations=new Map<string,LedgerOperation>();
  private entities=new Map<string,Map<string,LedgerOperation>>();
  private idHashA = 0;
  private idHashB = 0;
  constructor(operations:readonly LedgerOperation[]=[]){this.merge(operations);}
  private readonly awaitingParent = new Map<string,Set<LedgerOperation>>();
  // 仅释放已落盘的内存索引 / Release in-memory indexes after durable shutdown.
  release(): void {
    this.operations.clear();
    this.entities.clear();
    this.awaitingParent.clear();
    this.idHashA = 0;
    this.idHashB = 0;
  }

  /** 与合入顺序无关的账本指纹，用于校验本机 SQLite 是否已追平 / Order-independent ledger fingerprint for SQLite watermark checks. */
  fingerprint(): string {
    return `${this.operations.size}:${this.idHashA.toString(16)}:${this.idHashB.toString(16)}`;
  }

  merge(operations:readonly LedgerOperation[]):number {
    const staged = new Map<string,LedgerOperation>();
    for (const raw of operations) {
      const op = parseLedgerOperation(raw);
      const existing = this.operations.get(op.id) ?? staged.get(op.id);
      if (!existing) staged.set(op.id,op);
      else if (existing !== op && JSON.stringify(existing) !== JSON.stringify(op)) throw new Error('同一变更ID对应不同内容，拒绝覆盖：'+op.id);
    }
    // 乱序到达时验证迟到父节点，同时保证一个坏批次不会被部分合并 / Check late parents before atomically admitting a batch.
    for (const op of staged.values()) {
      for (const id of op.parents) {
        const parent = staged.get(id) ?? this.operations.get(id);
        if (parent) this.validateParent(op,parent);
      }
      for (const child of this.awaitingParent.get(op.id) ?? []) this.validateParent(child,op);
    }
    for (const op of staged.values()) {
      this.operations.set(op.id,op);
      this.idHashA = (this.idHashA ^ hashOpId(op.id, 0x811c9dc5)) >>> 0;
      this.idHashB = (this.idHashB ^ hashOpId(op.id, 0x9e3779b9)) >>> 0;
      this.awaitingParent.delete(op.id);
      for (const id of op.parents) {
        if (this.operations.has(id) || staged.has(id)) continue;
        const children = this.awaitingParent.get(id) ?? new Set<LedgerOperation>();
        children.add(op);
        this.awaitingParent.set(id,children);
      }
      const key = op.table+':'+op.entity;
      const group = this.entities.get(key) ?? new Map<string,LedgerOperation>();
      group.set(op.id,op);
      this.entities.set(key,group);
    }
    return staged.size;
  }
  private validateParent(child:LedgerOperation,parent:LedgerOperation):void {
    if (parent.table !== child.table || parent.entity !== child.entity || parent.logical >= child.logical) throw new Error('变更因果关系无效');
  }

  get size():number { return this.operations.size; }
  hasNewOperations(operations:readonly LedgerOperation[]):boolean {
    let added = false;
    for (const op of operations) {
      const existing = this.operations.get(op.id);
      if (!existing) added = true;
      else if (JSON.stringify(existing) !== JSON.stringify(op)) throw new Error('同一变更ID对应不同内容，拒绝覆盖：'+op.id);
    }
    return added;
  }
  all():LedgerOperation[]{return [...this.operations.values()];}
  private headsForGroup(group:Map<string,LedgerOperation>|undefined):LedgerOperation[]{
    if (!group || group.size === 0) return [];
    if (group.size === 1) return [group.values().next().value!];
    const superseded = new Set<string>();
    for (const op of group.values()) {
      for (const parent of op.parents) superseded.add(parent);
    }
    const heads:LedgerOperation[] = [];
    for (const op of group.values()) {
      if (!superseded.has(op.id)) heads.push(op);
    }
    if (heads.length > 1) heads.sort((a,b)=>a.logical-b.logical||a.id.localeCompare(b.id));
    return heads;
  }
  heads(table:LedgerTable,entity:string):LedgerOperation[]{
    return this.headsForGroup(this.entities.get(table+':'+entity));
  }
  project():Map<string,LedgerOperation>{
    const result=new Map<string,LedgerOperation>();
    for(const [key,group] of this.entities){
      if (group.size === 1) {
        result.set(key, group.values().next().value!);
        continue;
      }
      const heads=this.headsForGroup(group);
      // 并发删除不被旧更新复活，所有并发版本仍保留可恢复 / A concurrent tombstone wins, with all competing versions retained.
      const deletes=heads.filter(op=>op.action==='delete'),winners=deletes.length?deletes:heads,winner=winners[winners.length-1];
      if(winner)result.set(key,winner);
    }return result;
  }
  conflicts():LedgerOperation[][]{
    return [...this.project().values()].map(op=>this.heads(op.table,op.entity)).filter(heads=>heads.length>1&&new Set(heads.map(op=>JSON.stringify([op.action,op.value]))).size>1);
  }
  create(table:LedgerTable,entity:string,value:unknown,device:string,id:string,at:string,checkpoint=false,parents?:string[]):LedgerOperation{
    const heads=this.heads(table,entity),parentIds=parents??heads.map(op=>op.id);
    const logical=1+Math.max(0,...parentIds.map(parent=>this.operations.get(parent)?.logical??0));
    return {schema:1,id,device,entity,table,parents:parentIds,logical,at,action:value===undefined?'delete':'put',...(value===undefined?{}:{value}),...(checkpoint?{checkpoint:true}:{})};
  }
}
