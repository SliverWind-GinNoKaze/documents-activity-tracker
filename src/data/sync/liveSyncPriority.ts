import type { App } from 'obsidian';

const ID = 'obsidian-livesync';
const NOTE_QUIET_MS = 15_000;
const STARTUP_QUIET_MS = 3*60_000;
const READ_TIMEOUT_MS = 1_000;

interface Counter { value:number; }
interface Direction { checking?:boolean; lastSeq?:number; }
interface ReplicationStatus {
  syncStatus?:string;
  maxPushSeq?:number;
  lastSyncPushSeq?:number;
  couchDB?:{ phase?:string; push?:Direction; pull?:Direction };
}
interface LiveSyncServices {
  setting?:{ currentSettings?:()=>{ isConfigured?:boolean; liveSync?:boolean; remoteType?:string } };
  replicator?:{ replicationStatics?:{ value?:ReplicationStatus }; finiteReplicationActivityCount?:Counter };
  database?:{ _localDatabase?:{ localDatabase?:{ info:()=>Promise<{update_seq?:number}> }; isTargetFile?:(path:string)=>boolean } };
  vault?:{ isTargetFile?:(path:string)=>Promise<boolean> };
  fileProcessing?:{ totalQueued?:Counter; processing?:Counter; batched?:Counter };
  replication?:{ databaseQueueCount?:Counter; storageApplyingCount?:Counter; replicationResultCount?:Counter };
}
type PluginRegistry = {
  enabledPlugins?:Set<string>;
  plugins?:Record<string,{core?:{services?:LiveSyncServices}}>;
};

/** 等普通文件入库并等本地变更已上传 / Wait for ordinary files to enter LiveSync and for its push cursor to catch up. */
export function createLiveSyncPriority(app:App) {
  let quietAfter = Date.now()+STARTUP_QUIET_MS;
  const registry = (app as App & { plugins?:PluginRegistry }).plugins;
  return {
    noteChanged():void { quietAfter = Math.max(quietAfter,Date.now()+NOTE_QUIET_MS); },
    async canPublish(path:string):Promise<boolean> {
      if (Date.now() < quietAfter) return false;
      const plugin = registry?.plugins?.[ID];
      if (!plugin) return !registry?.enabledPlugins?.has(ID);
      let timeout:number|undefined;
      try {
        const services = plugin.core?.services;
        const settings = services?.setting?.currentSettings?.();
        if (settings?.isConfigured === false) return true;
        const database = services?.database?._localDatabase;
        if (database?.isTargetFile?.(path) === false) return false;
        const replicator = services?.replicator;
        const queues = services?.fileProcessing;
        const incoming = services?.replication;
        const ready = ():boolean => !!replicator && [
          replicator.finiteReplicationActivityCount, queues?.totalQueued, queues?.processing, queues?.batched,
          incoming?.databaseQueueCount, incoming?.storageApplyingCount, incoming?.replicationResultCount,
        ].every(counter => counter?.value === 0);
        if (!settings || !ready()) return false;
        const stats = replicator?.replicationStatics;
        const waitForFilter = services?.vault?.isTargetFile?.(path) ?? Promise.resolve(true);
        const deadline = new Promise<undefined>(resolve=>{timeout=window.setTimeout(resolve,READ_TIMEOUT_MS);});
        // 手动同步模式没有持续游标；同步运行时仍等待 / Manual mode has no continuous cursor; still wait during an active run.
        if (settings.liveSync === false) {
          return await Promise.race([waitForFilter,deadline]) === true &&
            Date.now() >= quietAfter && ready() &&
            ['NOT_CONNECTED','CLOSED','COMPLETED'].includes(stats?.value?.syncStatus ?? '');
        }
        const db = database?.localDatabase;
        const result = await Promise.race([
          Promise.all([waitForFilter,db?.info()]),
          deadline,
        ]);
        if (settings.remoteType !== '' || !stats || result?.[0] !== true) return false;
        const seq = result[1]?.update_seq;
        const current = stats.value;
        const push = current?.couchDB?.push;
        const cursor = Math.max(push?.lastSeq ?? -1,current?.lastSyncPushSeq ?? -1);
        return Date.now() >= quietAfter && ready() &&
          ['CONNECTED','PAUSED'].includes(current?.syncStatus ?? '') &&
          current?.couchDB?.phase === 'continuous' && push?.checking === false &&
          typeof seq === 'number' && cursor >= Math.max(seq,current.maxPushSeq ?? seq);
      } catch {
        // 接口不可读时保留本机队列 / Keep the outbox local when the status cannot be read.
        return false;
      } finally {
        if (timeout !== undefined) window.clearTimeout(timeout);
      }
    },
  };
}
