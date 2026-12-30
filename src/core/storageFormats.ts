/** 用户可见的三种保存格式；本机缓存与同步队列不属于输出选项 / Three output formats, independent of the internal cache and sync queue. */
export const STORAGE_FORMATS = ['markdown','markdown-yaml','sqlite'] as const;
export type StorageFormat = typeof STORAGE_FORMATS[number];
export function normalizeStorageFormats(raw:unknown,legacy?:{saveMarkdown?:unknown;saveSqlite?:unknown}):StorageFormat[]{
  if(Array.isArray(raw)){
    const selected=STORAGE_FORMATS.filter(format=>raw.includes(format));
    return selected.length?selected:['sqlite'];
  }
  if(legacy&&(typeof legacy.saveMarkdown==='boolean'||typeof legacy.saveSqlite==='boolean')){
    const selected:StorageFormat[]=[];
    if(legacy.saveMarkdown===true)selected.push('markdown-yaml');
    if(legacy.saveSqlite!==false)selected.push('sqlite');
    return selected.length?selected:['sqlite'];
  }
  return ['sqlite'];
}
