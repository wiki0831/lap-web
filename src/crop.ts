// Full-screen crop dialog: drag the box's edges and corners (or move it) to
// keep only the map itself. Resolves to the crop in image pixels, or null.

import { $ } from './ui';

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';

/** Smallest crop, as a fraction of the image side. */
const MIN_FRACTION = 0.05;

export function openCrop(previewUrl: string, width: number, height: number, note: string): Promise<CropRect | null> {
  const dialog = $('crop');
  const stage = $('crop-stage');
  const img = $<HTMLImageElement>('crop-img');
  const box = $('crop-box');
  $('crop-note').textContent = note;

  // Crop in image fractions [0, 1].
  let r = { x: 0, y: 0, w: 1, h: 1 };

  const layout = () => {
    const b = img.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    box.style.left = `${b.left - s.left + r.x * b.width}px`;
    box.style.top = `${b.top - s.top + r.y * b.height}px`;
    box.style.width = `${r.w * b.width}px`;
    box.style.height = `${r.h * b.height}px`;
  };

  let drag: { handle: Handle; start: typeof r; px: number; py: number } | undefined;

  const down = (e: PointerEvent) => {
    const target = e.target as HTMLElement;
    const handle = (target.dataset.h as Handle | undefined) ?? (target === box ? 'move' : undefined);
    if (!handle) return;
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    drag = { handle, start: { ...r }, px: e.clientX, py: e.clientY };
  };

  const move = (e: PointerEvent) => {
    if (!drag) return;
    const b = img.getBoundingClientRect();
    const dx = (e.clientX - drag.px) / b.width;
    const dy = (e.clientY - drag.py) / b.height;
    const s = drag.start;
    let { x, y, w, h } = s;
    const hd = drag.handle;
    if (hd === 'move') {
      x = clamp(s.x + dx, 0, 1 - s.w);
      y = clamp(s.y + dy, 0, 1 - s.h);
    } else {
      if (hd.includes('w')) {
        x = clamp(s.x + dx, 0, s.x + s.w - MIN_FRACTION);
        w = s.x + s.w - x;
      }
      if (hd.includes('e')) w = clamp(s.w + dx, MIN_FRACTION, 1 - s.x);
      if (hd.includes('n')) {
        y = clamp(s.y + dy, 0, s.y + s.h - MIN_FRACTION);
        h = s.y + s.h - y;
      }
      if (hd.includes('s')) h = clamp(s.h + dy, MIN_FRACTION, 1 - s.y);
    }
    r = { x, y, w, h };
    layout();
  };

  const up = () => (drag = undefined);

  return new Promise((resolve) => {
    const finish = (result: CropRect | null) => {
      dialog.hidden = true;
      box.removeEventListener('pointerdown', down);
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.removeEventListener('pointercancel', up);
      window.removeEventListener('resize', layout);
      window.removeEventListener('keydown', key);
      $('crop-ok').onclick = $('crop-cancel').onclick = $('crop-reset').onclick = null;
      img.onload = null;
      resolve(result);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish(null);
      if (e.key === 'Enter') ok();
    };
    const ok = () => {
      const x = Math.round(r.x * width);
      const y = Math.round(r.y * height);
      finish({ x, y, w: Math.max(1, Math.round((r.x + r.w) * width) - x), h: Math.max(1, Math.round((r.y + r.h) * height) - y) });
    };

    box.addEventListener('pointerdown', down);
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
    window.addEventListener('resize', layout);
    window.addEventListener('keydown', key);
    $('crop-ok').onclick = ok;
    $('crop-cancel').onclick = () => finish(null);
    $('crop-reset').onclick = () => {
      r = { x: 0, y: 0, w: 1, h: 1 };
      layout();
    };

    dialog.hidden = false;
    img.onload = layout;
    if (img.src === previewUrl && img.complete) layout();
    else img.src = previewUrl;
  });
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
