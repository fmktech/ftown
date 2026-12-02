// Runs in the sandbox. Only gestures that start inside the preview adjust its document.
export const previewZoomMarkup = `<style>html { touch-action: pan-x pan-y; }</style>
<script>(() => {
  const root = document.documentElement;
  const options = { passive: false, capture: true };
  let scale = 1, baseZoom = 1, originalZoom, originalPriority;
  let pinch = null, safariGesture = null;

  function zoom(next, from, to) {
    next = Math.min(4, Math.max(1, next));
    if (next === scale && from.x === to.x && from.y === to.y) return;
    const ratio = next / scale;
    const left = (window.scrollX + from.x) * ratio - to.x;
    const top = (window.scrollY + from.y) * ratio - to.y;
    if (scale === 1 && next !== 1) {
      originalZoom = root.style.getPropertyValue('zoom');
      originalPriority = root.style.getPropertyPriority('zoom');
      baseZoom = parseFloat(getComputedStyle(root).zoom) || 1;
    }
    if (next !== scale) {
      if (next === 1) root.style.setProperty('zoom', originalZoom, originalPriority);
      else root.style.setProperty('zoom', String(baseZoom * next), 'important');
    }
    scale = next;
    window.scrollTo({ left, top, behavior: 'instant' });
  }

  function fingers(touches) {
    const a = touches[0], b = touches[1];
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
      span: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) };
  }
  function touch(event) {
    if (event.touches.length !== 2) { pinch = null; return; }
    event.preventDefault();
    const current = fingers(event.touches);
    if (pinch) zoom(scale * current.span / pinch.span, pinch, current);
    pinch = current;
  }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    window.addEventListener(type, touch, options);
  }

  window.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    if (safariGesture || pinch) return;
    const center = { x: event.clientX, y: event.clientY };
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1);
    zoom(scale * Math.exp(-pixels / 250), center, center);
  }, options);

  // Safari trackpad pinches use gesture events. On a touchscreen the two touches own the scale.
  function gestureCenter(event) {
    return { x: Number.isFinite(event.clientX) ? event.clientX : innerWidth / 2,
      y: Number.isFinite(event.clientY) ? event.clientY : innerHeight / 2 };
  }
  window.addEventListener('gesturestart', event => {
    event.preventDefault();
    safariGesture = { scale, center: gestureCenter(event) };
  }, options);
  window.addEventListener('gesturechange', event => {
    event.preventDefault();
    if (pinch || !safariGesture || !Number.isFinite(event.scale) || event.scale <= 0) return;
    const center = gestureCenter(event);
    zoom(safariGesture.scale * event.scale, safariGesture.center, center);
    safariGesture.center = center;
  }, options);
  window.addEventListener('gestureend', event => { event.preventDefault(); safariGesture = null; }, options);
})();</script>`;
