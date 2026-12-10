/** 指针与键盘共用的阶段排序 / Shared pointer and keyboard phase ordering. */
export function bindPhaseReorder(container: HTMLElement, item: HTMLElement, handle: HTMLElement, index: number, axis: 'x' | 'y', move: (from: number, to: number) => void): void {
  let pointer: number | null = null;
  let target = index;
  const clear = (): void => {
    pointer = null;
    container.removeClass('is-reordering');
    item.removeClass('is-dragging');
    container.querySelectorAll('.is-drop-target').forEach(el => el.removeClass('is-drop-target'));
  };
  handle.setAttribute('aria-label', '拖动排序；Alt + 方向键移动 / Drag to reorder; Alt + arrow keys');
  handle.addClass('rtt-phase-drag');
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer !== null) return;
    pointer = event.pointerId;
    target = index;
    handle.setPointerCapture(pointer);
    container.addClass('is-reordering');
    item.addClass('is-dragging');
  });
  handle.addEventListener('pointermove', event => {
    if (event.pointerId !== pointer) return;
    const children = Array.from(container.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute('data-reorder-index'));
    let nearest = Infinity;
    for (const child of children) {
      const rect = child.getBoundingClientRect();
      const distance = Math.abs((axis === 'x' ? event.clientX : event.clientY) - (axis === 'x' ? rect.left + rect.width / 2 : rect.top + rect.height / 2));
      if (distance < nearest) { nearest = distance; target = Number(child.dataset.reorderIndex); }
    }
    for (const child of children) child.toggleClass('is-drop-target', target !== index && Number(child.dataset.reorderIndex) === target);
  });
  handle.addEventListener('pointerup', event => {
    if (event.pointerId !== pointer) return;
    const destination = target;
    clear();
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    if (destination !== index) move(index, destination);
  });
  handle.addEventListener('pointercancel', clear);
  handle.addEventListener('lostpointercapture', clear);
  handle.addEventListener('keydown', event => {
    if (event.key === 'Escape') { clear(); return; }
    if (!event.altKey) return;
    const delta = event.key === (axis === 'x' ? 'ArrowLeft' : 'ArrowUp') ? -1 : event.key === (axis === 'x' ? 'ArrowRight' : 'ArrowDown') ? 1 : 0;
    const count = container.querySelectorAll('[data-reorder-index]').length;
    if (delta && index + delta >= 0 && index + delta < count) { event.preventDefault(); move(index, index + delta); }
  });
}
