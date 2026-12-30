import type { App } from 'obsidian';
import { activityBase,activityExportRows,activityFrontmatter,activityBodyMarkdown } from '../../core/activityExport';
import type { SqliteStore } from '../SqliteStore';
import { digest } from './historyState';
/** 各设备拥有自己的可查询投影，旧设备不会覆盖其它设备文件 / Device-owned projections never overwrite another device's files. */
export class StorageProjection {
  constructor(private readonly app:App,private readonly sqlite:SqliteStore,private readonly folder:()=>string,private readonly device:()=>string){}
  private async directory(path:string):Promise<void>{let current='';for(const part of path.split('/')){current=current?current+'/'+part:part;if(!this.app.vault.getAbstractFileByPath(current))await this.app.vault.createFolder(current);}}
  private async text(path:string,content:string):Promise<void>{
    const old=await this.app.vault.adapter.exists(path)?await this.app.vault.adapter.read(path):null;
    const suffix=path.endsWith('.base')?'\n# activity-projection:':'\n<!-- activity-projection:',end=path.endsWith('.base')?'\n':' -->\n';
    if(old !== null){const index=old.lastIndexOf(suffix);if(index<0||!old.endsWith(end)||await digest(old.slice(0,index))!==old.slice(index+suffix.length,-end.length))throw new Error('保留手动修改的文件，请先导入：'+path);}
    const next=content+suffix+await digest(content)+end;if(old!==next)await this.app.vault.adapter.write(path,next);
  }
  async saveText(markdown:boolean,bodyMarkdown:boolean):Promise<void>{
    const root=this.folder()+'/projections/'+this.device();
    if(!markdown&&!bodyMarkdown)return;
    await this.directory(root);
    const jobs:Promise<void>[]=[];
    if(markdown)jobs.push(this.saveMarkdown(root));
    if(bodyMarkdown)jobs.push(this.saveBodyMarkdown(root));
    const results=await Promise.allSettled(jobs),errors=results.flatMap(result=>result.status==='rejected'?[result.reason instanceof Error?result.reason.message:'投影保存失败']:[]);
    if(errors.length)throw new Error(errors.join('；'));
  }
  private async saveMarkdown(root:string):Promise<void>{
      const records=root+'/records';await this.directory(records);
      const paths=new Set<string>();
      for(const row of activityExportRows(this.sqlite,new Date().getFullYear()+100+'-01-01 00:00:00')){
        const path=records+'/auto-'+await digest(row.id)+'.md';paths.add(path);await this.text(path,activityFrontmatter(row));
      }
      // 已删除记录的派生文件只在内容仍为自动生成时移除 / Remove only unchanged generated projections of deleted rows.
      for(const file of this.app.vault.getFiles().filter(file=>file.path.startsWith(records+'/auto-')&&file.extension==='md'&&!paths.has(file.path))){
        const content=await this.app.vault.read(file),index=content.lastIndexOf('\n<!-- activity-projection:');
        if(index>=0&&content.endsWith(' -->\n')&&await digest(content.slice(0,index))===content.slice(index+'\n<!-- activity-projection:'.length,-' -->\n'.length))await this.app.fileManager.trashFile(file);
      }
      await this.text(root+'/活动记录.base',activityBase(records));
  }
  private async saveBodyMarkdown(root:string):Promise<void>{
    const folder=root+'/markdown';await this.directory(folder);
    const days=new Map<string,ReturnType<typeof activityExportRows>>();
    for(const row of activityExportRows(this.sqlite,new Date().getFullYear()+100+'-01-01 00:00:00')){
      const date=/^\d{4}-\d{2}-\d{2}$/.test(row.start.slice(0,10))?row.start.slice(0,10):'undated';
      const rows=days.get(date)??[];rows.push(row);days.set(date,rows);
    }
    const paths=new Set<string>();
    for(const [day,rows] of days){const path=folder+'/auto-'+day+'.md';paths.add(path);await this.text(path,activityBodyMarkdown(rows,'活动记录 · '+day));}
    for(const file of this.app.vault.getFiles().filter(file=>file.path.startsWith(folder+'/auto-')&&file.extension==='md'&&!paths.has(file.path))){
      const content=await this.app.vault.read(file),suffix='\n<!-- activity-projection:',end=' -->\n',index=content.lastIndexOf(suffix);
      if(index>=0&&content.endsWith(end)&&await digest(content.slice(0,index))===content.slice(index+suffix.length,-end.length))await this.app.fileManager.trashFile(file);
    }
  }
  async writeSqlite(bytes:ArrayBuffer):Promise<void>{
    const root = this.folder()+'/projections/'+this.device();
    await this.directory(root);
    await this.app.vault.adapter.writeBinary(root+'/records.sqlite',bytes);
  }
}
