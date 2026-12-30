import { expect, it } from 'bun:test';
import { Script } from 'node:vm';
import { DEFAULT_SETTINGS } from '../src/core/defaults';
import { TimerService } from '../src/services/TimerService';
import { TimerStore } from '../src/services/TimerStore';
import { FakeClock, CapturingLogger, testDeps } from './helpers/fake-clock';
import { MemoryHistory } from './helpers/memory-history';
import type { StatusBarMetrics } from '../src/ui/StatusBar';

const bundle = await Bun.build({entrypoints:['src/ui/StatusBar.ts'],target:'node',format:'cjs',external:['obsidian'],write:false});
const script = new Script(await bundle.outputs[0]!.text());

// 用可控的动画帧验证真实切换链路。 / Drive actual file switches with a deterministic frame queue.
function fixture(icons: boolean) {
  const frames = new Set<() => void>();
  const win = {
    requestAnimationFrame(fn: () => void) { frames.add(fn); return fn; },
    cancelAnimationFrame(fn: () => void) { frames.delete(fn); },
    setTimeout() { return 1; }, clearTimeout() {},
  };
  const spans: string[] = [];
  const listeners = new Map<string, () => void>();
  let interested = false;
  const item = {
    dataset: {}, ownerDocument: { defaultView: win },
    addClass() {}, empty() {}, setAttribute() {}, setCssProps() {},
    createDiv: () => item, createSpan: (options: { cls: string }) => { spans.push(options.cls); return item; },
    querySelectorAll: () => [item], querySelector: () => null,
    matches: () => interested,
    addEventListener(name: string, fn: () => void) { listeners.set(name, fn); },
  };
  const module = { exports: {} as { StatusBarMetrics: typeof StatusBarMetrics } };
  script.runInNewContext({module, exports:module.exports, window:win, createDiv:()=>item,
    require:()=>({Platform:{isMobile:false},setIcon(){},setTooltip(){}})});
  const clock = new FakeClock('2026-09-15T10:00:00');
  const log = new CapturingLogger();
  const store = new TimerStore(testDeps(clock, log).deps);
  const history = new MemoryHistory();
  let reads = 0;
  const events = history.getEvents.bind(history);
  history.getEvents = () => { reads++; return events(); };
  const settings = () => ({...DEFAULT_SETTINGS, singleThreadTracking:true, parallelTracking:true,
    autoStartMode:'always' as const, minReadSeconds:5, statusBarIconsOnly:icons, statusBarMetrics:['todayTotal']});
  let path = 'a.md';
  const service = new TimerService({clock, log, store, settings, history, getActivePath:()=>path,
    getOpenPaths:()=>[path],getSplitTargets:()=>[path]});
  const bar = new module.exports.StatusBarMetrics({el:item as unknown as HTMLElement,store,history,clock,settings,
    log:{...log,info(){},warn(...args:unknown[]){throw Error(String(args));}},openPanel(){}});
  function paint() {
    expect(frames.size).toBe(1);
    for (const fn of [...frames]) { frames.delete(fn); fn(); }
  }
  return {bar, spans, frames, paint, reads:()=>reads,
    focus(value:boolean) { interested=value; listeners.get(value?'focus':'blur')!(); },
    async switchFile() {
      await service.onActivePathChange();
      for (let i=0;i<10;i++) { clock.advanceSeconds(1); await service.tick(); }
      paint();
      reads=0;
      path='b.md';
      await service.onActivePathChange();
      expect(events().slice(-3).map(event=>event.type)).toEqual(['auto-save','switch','start']);
    }};
}

for (const icons of [true,false]) {
  it('切换只刷新一次并按需读取统计 / coalesced status refresh, icons='+icons, async () => {
    const f=fixture(icons);
    f.bar.start();
    expect(f.spans).toContain("rtt-statusbar-type");
    expect(f.spans).not.toContain("rtt-statusbar-label");
    await f.switchFile();
    expect(f.reads()).toBe(0);
    f.paint();
    expect(f.reads()).toBe(icons?0:1);
    if (icons) {
      f.focus(true);
      expect(f.reads()).toBe(1);
      f.focus(false);
    }
    f.bar.stop();
  });
}
it('关闭时取消待刷新帧 / cancels on teardown',async()=>{
  const f=fixture(false);
  f.bar.start();
  await f.switchFile();
  f.bar.stop();
  expect(f.frames.size).toBe(0);
});
