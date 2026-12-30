import type { Receipt } from './dailyJournal';
import type { LocalKeyValue } from './LocalDatabaseAdapter';

export interface JournalIndex {
  segments:string[];
  pending:string[];
  receipts:Array<[string,Receipt]>;
  openBatch?:string;
  pages?:number;
  receiptPages?:number;
}
const PAGE = 128;

// 只重写尾页和变动回执所在页。旧索引在首次写入时原子迁移。 / Migrate on first write and update only dirty pages.
export class JournalCatalog {
  private keys = new Set<string>();
  private names:string[] = [];
  private paths:string[] = [];
  private positions = new Map<string,number>();
  readonly receipts = new Map<string,Receipt>();
  private changed = new Set<number>();
  private written = 0;

  async load(local:LocalKeyValue,index:JournalIndex):Promise<readonly string[]> {
    const keyPages = index.pages ?? 0;
    const receiptPages = index.receiptPages ?? 0;
    if (keyPages || receiptPages) {
      const requests:string[] = [];
      for (let i = 0; i < keyPages; i++) requests.push('journal-keys:'+i);
      for (let i = 0; i < receiptPages; i++) requests.push('journal-receipts:'+i);
      const loaded = await local.getMany<unknown>(requests);
      for (let i = 0; i < keyPages; i++) {
        const page = loaded[i] as string[] | undefined;
        if (!page) throw new Error('本机日志索引缺失');
        for (const key of page) if (!this.keys.has(key)) { this.keys.add(key); this.names.push(key); }
      }
      this.written = this.names.length;
      for (let i = 0; i < receiptPages; i++) {
        const page = loaded[keyPages+i] as Array<[string,Receipt]> | undefined;
        if (!page) throw new Error('本机回执索引缺失');
        for (const [path,receipt] of page) this.set(path,receipt);
      }
    }
    for (const key of index.segments) if (!this.keys.has(key)) { this.keys.add(key); this.names.push(key); }
    this.changed.clear();
    for (const [path,receipt] of index.receipts) this.set(path,receipt);
    return this.names;
  }
  set(path:string,receipt:Receipt):void {
    const position = this.positions.get(path) ?? this.paths.length;
    if (position === this.paths.length) {
      this.paths.push(path);
      this.positions.set(path,position);
    }
    this.receipts.set(path,receipt);
    this.changed.add(Math.floor(position/PAGE));
  }
  stage(keys:Iterable<string>,index:JournalIndex,entries:Array<[string,unknown]>):void {
    for (const key of keys) if (!this.keys.has(key)) { this.keys.add(key); this.names.push(key); }
    if (this.written < this.names.length) {
      for (let i=Math.floor(this.written/PAGE);i*PAGE<this.names.length;i++)
        entries.push(['journal-keys:'+i,this.names.slice(i*PAGE,(i+1)*PAGE)]);
    }
    if (this.names.length) index.pages = Math.ceil(this.names.length/PAGE);
    if (this.paths.length) index.receiptPages = Math.ceil(this.paths.length/PAGE);
    for (const i of this.changed) entries.push(['journal-receipts:'+i,
      this.paths.slice(i*PAGE,(i+1)*PAGE).map(path=>[path,this.receipts.get(path)])]);
  }
  committed():void {
    this.written = this.names.length;
    this.changed.clear();
  }
}
