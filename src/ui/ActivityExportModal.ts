import { ButtonComponent, Modal, Notice, Setting, normalizePath, type App } from 'obsidian';
import type { HistoryStore } from '../data/historyStore';
import { activityBodyMarkdown, activityBase, activityExportRows, activityFrontmatter, type ActivityExportRow } from '../core/activityExport';

/** 按日期、来源与逐条选择导出；只创建新文件 / Export selected records into new files only. */
export class ActivityExportModal extends Modal {
  private rows: ActivityExportRow[];
  private selected = new Set<string>();
  private kinds = new Set(['document','manual','countdown']);
  private from = ''; private to = ''; private folder = 'Exports';
  private format = 'yaml'; private base = true; private page = 0; private busy = false;
  constructor(app: App, history: HistoryStore, until: string) { super(app); this.rows = activityExportRows(history, until); }
  override onOpen(): void { this.titleEl.setText('导出活动记录'); this.render(); }
  override onClose(): void { this.contentEl.empty(); }
  private filtered(): ActivityExportRow[] {
    return this.rows.filter(row => this.kinds.has(row.kind) && (!this.from || row.end.slice(0,10) >= this.from) && (!this.to || row.start.slice(0,10) <= this.to));
  }
  private render(): void {
    const root = this.contentEl; root.empty();
    for (const [kind,name] of [['document','文档追踪'],['manual','正计时'],['countdown','倒计时']]) {
      new Setting(root).setName(name).addToggle(toggle => toggle.setValue(this.kinds.has(kind)).onChange(value => { if(value)this.kinds.add(kind);else this.kinds.delete(kind);this.page=0;this.render(); }));
    }
    new Setting(root).setName('开始日期').addText(text => { text.inputEl.type='date';text.setValue(this.from).onChange(value=>{this.from=value;this.page=0;this.render();}); });
    new Setting(root).setName('结束日期').addText(text => { text.inputEl.type='date';text.setValue(this.to).onChange(value=>{this.to=value;this.page=0;this.render();}); });
    new Setting(root).setName('导出格式').addDropdown(dropdown=>dropdown.addOptions({yaml:'Markdown + YAML 属性（可由 Bases 查询）',markdown:'Markdown 正文列表（Dataview / Datacore）'}).setValue(this.format).onChange(value=>{this.format=value;this.render();}));
    if(this.format==='yaml')new Setting(root).setName('同时生成 Bases 视图').addToggle(toggle=>toggle.setValue(this.base).onChange(value=>{this.base=value;}));
    new Setting(root).setName('目标目录').setDesc('每次生成独立目录，不覆盖原文件。').addText(text=>text.setValue(this.folder).onChange(value=>{this.folder=value;}));
    const filtered=this.filtered(), chosen=()=>filtered.filter(row=>this.selected.has(row.id));
    const summary=root.createEl('p',{text:`匹配 ${filtered.length} 条，已选 ${chosen().length} 条`});
    const actions=root.createDiv();
    new ButtonComponent(actions).setButtonText('全选筛选结果').onClick(()=>{filtered.forEach(row=>this.selected.add(row.id));this.render();});
    new ButtonComponent(actions).setButtonText('清除选择').onClick(()=>{this.selected.clear();this.render();});
    const list=root.createDiv({cls:'rtt-export-records'});
    for(const row of filtered.slice(this.page*50,(this.page+1)*50)) {
      new Setting(list).setName(row.title).setDesc(`${row.start} → ${row.end} · ${row.seconds} 秒 · ${row.kind}`).addToggle(toggle=>toggle.setValue(this.selected.has(row.id)).onChange(value=>{if(value)this.selected.add(row.id);else this.selected.delete(row.id);summary.setText(`匹配 ${filtered.length} 条，已选 ${chosen().length} 条`);}));
    }
    const nav=root.createDiv();
    new ButtonComponent(nav).setButtonText('上一页').setDisabled(this.page===0).onClick(()=>{this.page--;this.render();});
    new ButtonComponent(nav).setButtonText('下一页').setDisabled((this.page+1)*50>=filtered.length).onClick(()=>{this.page++;this.render();});
    new ButtonComponent(root).setButtonText('导出所选数据').setCta().onClick(()=>{if(!this.busy)void this.export(chosen());});
  }
  private async export(rows: ActivityExportRow[]): Promise<void> {
    if(!rows.length){new Notice('请先选择记录');return;}
    if(this.from&&this.to&&this.from>this.to){new Notice('开始日期不能晚于结束日期');return;}
    const raw=this.folder.trim().replace(/\\/g,'/');
    if(raw.split('/').some(part=>part==='..'||part==='.')||raw.startsWith('/')){new Notice('请输入库内有效目录');return;}
    const parent=normalizePath(raw),format=this.format,includeBase=this.base;
    if(!parent||parent.split('/').some(part=>part==='..'||part==='.')||parent.startsWith('/')){new Notice('请输入库内有效目录');return;}
    this.busy=true;
    let destination='';
    try {
      let path='';for(const segment of parent.split('/')){path=path?path+'/'+segment:segment;if(!this.app.vault.getAbstractFileByPath(path))await this.app.vault.createFolder(path);}
      destination=parent+'/Activity-'+Date.now()+'-'+Math.random().toString(36).slice(2,7);
      await this.app.vault.createFolder(destination);
      if(format==='markdown') await this.app.vault.create(destination+'/活动记录.md',activityBodyMarkdown(rows));
      else {
        for(const [index,row] of rows.entries())await this.app.vault.create(destination+'/'+String(index+1).padStart(5,'0')+'.md',activityFrontmatter(row));
        if(includeBase)await this.app.vault.create(destination+'/活动记录.base',activityBase(destination));
      }
      new Notice(`已导出 ${rows.length} 条：${destination}`);this.close();
    } catch(error: unknown){new Notice(`导出失败，已生成文件保留在 ${destination||parent}：${error instanceof Error?error.message:'未知错误'}`);}
    finally{this.busy=false;}
  }
}
