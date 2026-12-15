import { ChevronLeft, Compass, createIcons, Radar, RefreshCw, RotateCcw, Settings2, SlidersHorizontal, X } from 'lucide';

export function initControlDrawer() {
  createIcons({ icons: { ChevronLeft, Compass, Radar, RefreshCw, RotateCcw, Settings2, SlidersHorizontal, X } });

  const drawer = document.getElementById('drawer')!;
  const handle = document.getElementById('drawer-handle')!;
  const panel = document.getElementById('control-panel')!;
  const placeholder = document.getElementById('stream-placeholder')!;
  const settings = document.getElementById('connection-settings') as HTMLDetailsElement;

  function setOpen(open: boolean) {
    drawer.classList.toggle('open', open);
    panel.inert = !open;
    placeholder.inert = open;
    handle.setAttribute('aria-expanded', String(open));
    handle.title = open ? '收起控制栏' : '展开控制栏';
    handle.setAttribute('aria-label', handle.title);
    if (!open) handle.focus({ preventScroll: true });
  }

  document.getElementById('open-settings')!.addEventListener('click', () => {
    setOpen(true);
    settings.open = true;
    panel.scrollTop = 0;
    settings.querySelector('summary')!.focus({ preventScroll: true });
  });
  document.getElementById('drawer-close')!.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !panel.inert) setOpen(false);
  });

  // 只在拉手上捕获指针，视频上的单指和双指操作继续由 stream-frame 处理。
  let drag: { id: number; x: number; width: number } | undefined;
  let moved = false;
  handle.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || drag) return;
    handle.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, width: drawer.offsetWidth };
    moved = false;
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    if (!moved && Math.abs(dx) < 6) return;
    moved = true;
    const offset = (panel.inert ? drag.width : 0) + dx;
    drawer.style.transition = 'none';
    drawer.style.transform = `translateX(${Math.max(0, Math.min(drag.width, offset))}px)`;
  });

  function finishDrag(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    drawer.style.removeProperty('transition');
    drawer.style.removeProperty('transform');
    if (event.type === 'pointerup' && moved && Math.abs(dx) >= 40) setOpen(dx < 0);
    drag = undefined;
  }
  handle.addEventListener('pointerup', finishDrag);
  handle.addEventListener('pointercancel', finishDrag);
  handle.addEventListener('lostpointercapture', finishDrag);
  handle.addEventListener('click', (event) => {
    // 拖动结束也可能产生 click；键盘触发的 click 仍需响应。
    if (!moved || event.detail === 0) setOpen(panel.inert);
  });
}
