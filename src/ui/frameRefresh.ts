// 状态变化与时钟共享一帧，刷新后再安排兜底时钟。 / Share one frame and restart the fallback clock after painting.
export function frameRefresh(element: HTMLElement, paint: () => void, period: () => number) {
  let pending: { win: Window; id: number } | null = null;
  let timer: { win: Window; id: number } | null = null;
  let visible = true;
  let stopped = false;
  function clear(): void {
    if (timer) timer.win.clearTimeout(timer.id);
    if (pending) pending.win.cancelAnimationFrame(pending.id);
    timer = pending = null;
  }
  function schedule(): void {
    const win = element.ownerDocument.defaultView;
    if (!win || stopped || !visible || pending || timer) return;
    timer = { win, id: win.setTimeout(request, period()) };
  }
  function request(): void {
    const win = element.ownerDocument.defaultView;
    if (!win || stopped || !visible || pending?.win === win) return;
    clear();
    pending = { win, id: win.requestAnimationFrame(() => {
      pending = null;
      try { paint(); } finally { schedule(); }
    }) };
  }
  function setVisible(next: boolean): void {
    if (visible === next) return;
    visible = next;
    if (visible) request();
    else clear();
  }
  function cancel(): void {
    stopped = true;
    clear();
  }
  schedule();
  return { request, cancel, setVisible };
}
