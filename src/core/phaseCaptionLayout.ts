/** 全局计算卡片宽度，换行不再重新摊分 / Compute widths globally, independent of wrapped rows. */
export function phaseCaptionWidths(seconds: readonly number[], width: number, hasStatus: readonly boolean[]): number[] {
  const minima=seconds.map((_,i)=>Math.min(width,hasStatus[i]?124:100));
  const gaps=Math.max(0,seconds.length-1)*8;
  const totalMin=minima.reduce((a,b)=>a+b,0),total=seconds.reduce((a,b)=>a+Math.max(1,b),0),max=Math.max(1,...seconds);
  return seconds.map((value,i)=>totalMin+gaps<=width
    ? (minima[i]??100)+(width-totalMin-gaps)*Math.max(1,value)/total
    : Math.min(width,Math.max(minima[i]??100,width*(.28+.72*Math.max(1,value)/max))));
}
