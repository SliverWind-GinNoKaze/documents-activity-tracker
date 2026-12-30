import { Modal,Notice,Setting,TFile,parseYaml,type App } from 'obsidian';
import type { SyncCoordinator } from '../data/sync/SyncCoordinator';
import type { PluginSettings } from '../core/types';
import { activityBodyProperties,activityStateFromProperties } from '../core/activityImport';
import type { SyncHistoryState } from '../data/sync/historyState';
/** 原生设置控件承载导入与恢复，操作显式提交 / Native controls with explicit import and restore actions. */
export class SyncToolsModal extends Modal {
  private busy=false;private path='';
  constructor(app:App,private readonly sync:SyncCoordinator,private readonly settings:()=>PluginSettings,private readonly save:(patch:Partial<PluginSettings>)=>Promise<void>,private readonly history=false){super(app);}
  override onOpen():void{this.titleEl.setText(this.history?'版本历史':'数据保存与转换');this.render();}
  override onClose():void{this.contentEl.empty();}
  private run(action:()=>Promise<void>):void{if(this.busy)return;this.busy=true;void action().then(()=>{if(this.contentEl.isConnected)this.render();}).catch((error:unknown)=>{new Notice(error instanceof Error?error.message:'操作失败');}).finally(()=>{this.busy=false;});}
  private render():void{
    const root=this.contentEl;root.empty();const status=this.sync.status;
    root.createEl('p',{text:`本机保存后待写入同步目录：${status.queued} 批；保留 ${status.operations} 条变更；并发冲突 ${status.conflicts} 组。同步目录写入成功不代表其它设备已经收到。`,attr:{role:'status'}});
    if(status.error)root.createEl('p',{text:status.error,attr:{role:'alert'}});
    if(this.history){
      new Setting(root).setName('版本历史').setDesc('关闭后停止增加恢复标记；用于防止删除记录复活的同步日志仍保留。').addToggle(toggle=>toggle.setValue(this.settings().versionHistoryEnabled).onChange(value=>{this.run(async()=>{await this.save({versionHistoryEnabled:value});});}));
      if(!this.settings().versionHistoryEnabled)return;
      root.createEl('p',{text:'恢复会追加一个新版本，原记录和并发版本仍然保留。'});
      for(const op of this.sync.versions())new Setting(root).setName(`${op.table} · ${op.entity}`).setDesc(`${op.at} · ${op.action==='delete'?'删除':'保存'} · ${op.device}`).addButton(button=>button.setButtonText('恢复此版本').onClick(()=>this.run(async()=>{await this.sync.restore(op.id);new Notice('已追加恢复版本');})));
      return;
    }
    new Setting(root).setName('手动保存').setDesc(this.settings().journalMode==='local'?'仅保存到本机，暂停同步和文件输出。':'保存本机记录并生成所选文件，笔记同步空闲时立即尝试发布。').addButton(button=>button.setButtonText('立即保存').onClick(()=>this.run(async()=>{await this.sync.flush();new Notice(this.sync.status.error?'已在本机保存，文件输出或发布有错误':this.settings().journalMode==='local'?'已保存到本机':'已保存本机记录和所选格式');})));
    new Setting(root).setName('导入来源').setDesc('输入库内 SQLite 文件、Markdown 文件或 Markdown 目录。按记录合并，不整库替换；不同版本保留在日志中。').addText(text=>text.setValue(this.path).setPlaceholder('Exports/Activity-…').onChange(value=>{this.path=value;}));
    new Setting(root).setName('合并导入').setDesc('支持本插件生成的 YAML 属性或正文列表及其记录详情。Markdown 的删除不等于删除历史数据。').addButton(button=>button.setButtonText('导入并合并').setCta().onClick(()=>this.run(()=>this.import())));
  }
  private async import():Promise<void>{
    const path=this.path.trim().replace(/\\/g,'/').replace(/\/+$/,'');
    if(!path||path.startsWith('/')||path.split('/').some(part=>part==='.'||part==='..'))throw new Error('请输入有效的库内路径');
    const file=this.app.vault.getAbstractFileByPath(path);
    if(file instanceof TFile&&/^(sqlite|db)$/i.test(file.extension)){await this.sync.importSqlite(await this.app.vault.readBinary(file));new Notice('SQLite 已逐条合并');return;}
    const files=file instanceof TFile?[file]:this.app.vault.getMarkdownFiles().filter(item=>item.path.startsWith(path+'/'));
    if(!files.length)throw new Error('没有找到可导入的 Markdown 文件');
    const combined:SyncHistoryState={events:[],records:{},manual:[],countdown:[],edits:[]};let count=0;
    for(const entry of files){if(entry.extension!=='md')continue;const text=await this.app.vault.read(entry),body=activityBodyProperties(text);
      for(const properties of body){const state=activityStateFromProperties(properties);combined.events.push(...state.events);combined.manual.push(...state.manual);combined.countdown.push(...state.countdown);combined.edits.push(...state.edits);count++;}
      const match=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);if(!match)continue;
      const properties:unknown=parseYaml(match[1]);if(!properties||typeof properties!=='object'||!('activity_id'in properties))continue;
      const state=activityStateFromProperties(properties);combined.events.push(...state.events);combined.manual.push(...state.manual);combined.countdown.push(...state.countdown);combined.edits.push(...state.edits);count++;
    }
    if(!count)throw new Error('没有找到本插件的结构化活动数据');
    await this.sync.mergeState(combined);new Notice(`已合并 ${count} 条 Markdown 活动记录`);
  }
}
