import type { DataAdapter } from '../adapter';
/** 资源地址的主机与查询串会变化，只使用稳定的库路径 / Resource hosts and cache-busting queries are transient; the vault pathname is stable. */
export function localDatabaseNamespace(resource:string,database:string):string {
  const clean=resource.split(/[?#]/,1)[0];
  const path=clean.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i,'');
  return 'v1:'+path.replace(/\/+$/,'')+'|'+database;
}
/** 已完成事务才算保存成功；不可用时不退回公共数据库写入 / A transaction must commit; failures never fall back to overwriting the shared database. */
export class LocalKeyValue {
  private db: Promise<IDBDatabase> | null=null;
  constructor(private readonly namespace:string){}
  private open():Promise<IDBDatabase>{
    return this.db??=new Promise((resolve,reject)=>{const request=indexedDB.open('activity-tracker-local',1);request.onupgradeneeded=()=>request.result.createObjectStore('values');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error??new Error('本机存储无法打开'));request.onblocked=()=>reject(new Error('本机存储被旧窗口阻塞'));});
  }
  async get<T>(key:string):Promise<T|undefined>{const db=await this.open();return new Promise((resolve,reject)=>{const request=db.transaction('values').objectStore('values').get(this.namespace+':'+key);request.onsuccess=()=>resolve(request.result as T|undefined);request.onerror=()=>reject(request.error ?? new Error('本机读取失败'));});}
  /** 单事务批量读取，避免启动时按分片数量开启上千个事务 / Batch reads in one transaction to avoid N+1 startup IDB transactions. */
  async getMany<T>(keys:readonly string[]):Promise<Array<T|undefined>> {
    if (!keys.length) return [];
    const db = await this.open();
    return new Promise((resolve,reject) => {
      const tx = db.transaction('values','readonly');
      const store = tx.objectStore('values');
      const out = new Array<T|undefined>(keys.length);
      tx.oncomplete = () => resolve(out);
      tx.onabort = () => reject(tx.error ?? new Error('本机读取被中止'));
      tx.onerror = () => reject(tx.error ?? new Error('本机读取失败'));
      try {
        for (let i = 0; i < keys.length; i++) {
          const index = i;
          const request = store.get(this.namespace+':'+keys[i]);
          request.onsuccess = () => { out[index] = request.result as T|undefined; };
        }
      } catch (error) {
        tx.abort();
        reject(error instanceof Error ? error : new Error('本机存储事务失败'));
      }
    });
  }
  set(key:string,value:unknown):Promise<void>{return this.setMany([[key,value]]);}
  async setMany(entries:ReadonlyArray<readonly [string,unknown]>):Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve,reject) => {
      const tx = db.transaction('values','readwrite');
      const store = tx.objectStore('values');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('本机保存被中止'));
      try {
        for (const [key,value] of entries) store.put(value,this.namespace+':'+key);
      } catch (error) {
        tx.abort();
        reject(error instanceof Error ? error : new Error('本机存储事务失败'));
      }
    });
  }
}
/** 公共 SQLite 仅作为首次迁移的只读来源 / The old shared SQLite is a read-only migration source. */
export class LocalDatabaseAdapter implements DataAdapter {
  readonly localOnly=true;
  get pluginDir(): string | undefined { return this.source.pluginDir; }
  loadedLocalDatabase=false;
  constructor(private readonly source:DataAdapter,private readonly path:string,private readonly local:LocalKeyValue){}
  read(path:string):Promise<string>{return this.source.read(path);}
  write(path:string,data:string):Promise<void>{return this.source.write(path,data);}
  async readBinary(path:string):Promise<ArrayBuffer>{if(path===this.path){const data=await this.local.get<ArrayBuffer>('sqlite');if(data){this.loadedLocalDatabase=true;return data;}}return this.source.readBinary(path);}
  async writeBinary(path:string,data:ArrayBuffer):Promise<void>{if(path===this.path)await this.local.set('sqlite',data);else await this.source.writeBinary(path,data);}
  async exists(path:string):Promise<boolean>{return path===this.path&&await this.local.get<ArrayBuffer>('sqlite')!==undefined?true:this.source.exists(path);}
  readPluginBinary(name:string):Promise<ArrayBuffer>{return this.source.readPluginBinary(name);}
  loadData():Promise<unknown>{return this.source.loadData();}
  saveData(data:unknown):Promise<void>{return this.source.saveData(data);}
}
