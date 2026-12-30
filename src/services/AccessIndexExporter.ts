import { TFile, parseYaml, stringifyYaml, type App } from 'obsidian';
import { mergeAccessRecords, type AccessSource } from '../core/accessIndex';

/** 文件存在才启用；其它库不自动建文件 / Opt in by creating this file; other vaults stay untouched. */
export const ACCESS_INDEX_PATH = '71-AppData/AccessIndex/访问记录.md';

export class AccessIndexExporter {
  private pending: Promise<void> = Promise.resolve();
  private stopped = false;
  private lastExport: { file: TFile; stamp: string; revision: number } | null = null;

  constructor(
    private readonly app: App,
    private readonly read: () => Record<string, AccessSource>,
    private readonly revision: () => number,
  ) {}

  stop(): void { this.stopped = true; }

  invalidate(): void { this.lastExport = null; }

  export(force = false): Promise<void> {
    this.pending = this.pending.catch(() => undefined).then(() => this.write(force));
    return this.pending;
  }

  private async write(force: boolean): Promise<void> {
    if (this.stopped) return;
    const file = this.app.vault.getAbstractFileByPath(ACCESS_INDEX_PATH);
    if (!(file instanceof TFile)) {
      this.lastExport = null;
      return;
    }
    const stamp = (): string => [file.stat.mtime,file.stat.ctime,file.stat.size].join(':');
    const revision = this.revision();
    if (!force && this.lastExport?.file === file && this.lastExport.revision === revision && this.lastExport.stamp === stamp()) return;
    const source = this.read();
    // 单文件原子处理；正文和原笔记不写入 / Process one file; leave its body and original notes alone.
    await this.app.vault.process(file, text => {
      if (this.stopped) return text;
      const match = /^(\uFEFF?---\r?\n)([\s\S]*?)^---[ \t]*(\r?\n|$)/m.exec(text);
      if (!match || match.index !== 0) throw new Error('访问记录缺少 Frontmatter / Access index has no frontmatter');
      const parsed: unknown = parseYaml(match[2]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('访问记录属性无效 / Invalid access index metadata');
      const metadata = parsed as Record<string, unknown>;
      const records = mergeAccessRecords(metadata.records, source, reference => {
        const isLink = reference.startsWith('[[');
        const link = isLink ? reference.slice(2, -2).split('|')[0] : reference;
        const direct = this.app.vault.getAbstractFileByPath(link);
        const target = direct instanceof TFile ? direct : isLink ? this.app.metadataCache.getFirstLinkpathDest(link, file.path) : null;
        return target?.extension === 'md' && target.path !== file.path ? target.path : null;
      });
      if (JSON.stringify(records) === JSON.stringify(metadata.records)) return text;
      const eol = match[1].includes('\r\n') ? '\r\n' : '\n';
      const yaml = stringifyYaml({ ...metadata, records }).replace(/\r?\n/g, eol);
      return match[1] + yaml + '---' + match[3] + text.slice(match[0].length);
    });
    if (!this.stopped) this.lastExport = {file, stamp:stamp(), revision};
  }
}
