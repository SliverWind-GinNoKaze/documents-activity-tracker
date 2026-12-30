// 仅模拟存储调度所需的窗口计时器 / Provide window timers for Bun storage tests.
if (typeof window === 'undefined') {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
}
