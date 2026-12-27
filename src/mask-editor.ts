// Full-screen Alignment Mask editor (alignment-mask.ts), shown before auto-align:
// a crop box to keep only the map itself, and rectangles over legends, logos and
// other parts that mustn't be matched. Only auto-align uses it; the image is kept whole.
// Resolves to the mask, or null if canceled.

import { defaultMask, sameMask, usableBounds, type AlignmentMask, type MaskRect } from './alignment-mask';
import { clamp } from './math';
import { $, undoKey } from './ui';

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';
type Tool = 'crop' | 'exclude';

/** Smallest crop, as a fraction of the image side. */
const MIN_CROP = 0.05;
/** Smallest exclusion; a drag shorter than this is a tap (it selects or deselects). */
const MIN_EXCLUDE = 0.01;
const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export function openMaskEditor(previewUrl: string, initial: AlignmentMask | undefined, note: string): Promise<AlignmentMask | null> {
  const dialog = $<HTMLDialogElement>('mask');
  const stage = $('mask-stage');
  const img = $<HTMLImageElement>('mask-img');
  const cropBox = $('mask-crop');
  const layer = $('mask-layer');
  const ok = $<HTMLButtonElement>('mask-ok');
  const undoButton = $<HTMLButtonElement>('mask-undo');
  const redoButton = $<HTMLButtonElement>('mask-redo');
  const deleteButton = $<HTMLButtonElement>('mask-delete');
  const toolButtons = { crop: $('mask-tool-crop'), exclude: $('mask-tool-exclude') };
  // The same undo / redo as on the map, keys (⌘Z / ⇧⌘Z) and icons alike.
  if (!undoButton.firstElementChild) undoButton.append($('undo').querySelector('svg')!.cloneNode(true));
  if (!redoButton.firstElementChild) redoButton.append($('redo').querySelector('svg')!.cloneNode(true));
  $('mask-note').textContent = note;

  let mask = clone(initial ?? defaultMask());
  let tool: Tool = 'crop';
  let selected = -1;
  const undoStack: AlignmentMask[] = [];
  const redoStack: AlignmentMask[] = [];

  // ---- drawing ----

  const place = (el: HTMLElement, r: MaskRect) => {
    const b = img.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    el.style.left = `${b.left - s.left + r.x * b.width}px`;
    el.style.top = `${b.top - s.top + r.y * b.height}px`;
    el.style.width = `${r.w * b.width}px`;
    el.style.height = `${r.h * b.height}px`;
  };

  const render = () => {
    place(cropBox, mask.crop);
    while (layer.children.length > mask.exclude.length) layer.lastElementChild!.remove();
    while (layer.children.length < mask.exclude.length) {
      const el = document.createElement('div');
      el.className = 'mask-ex';
      for (const h of HANDLES) {
        const span = document.createElement('span');
        span.dataset.h = h;
        el.append(span);
      }
      layer.append(el);
    }
    mask.exclude.forEach((r, i) => {
      const el = layer.children[i] as HTMLElement;
      el.dataset.i = String(i);
      el.classList.toggle('selected', i === selected);
      place(el, r);
    });
    stage.dataset.tool = tool;
    for (const t of ['crop', 'exclude'] as const) toolButtons[t].setAttribute('aria-pressed', String(t === tool));
    undoButton.disabled = undoStack.length === 0;
    redoButton.disabled = redoStack.length === 0;
    deleteButton.hidden = selected < 0;
  };

  /** After an edit: whether anything is left to match. */
  const validate = () => {
    ok.disabled = !usableBounds(mask);
    ok.title = ok.disabled ? 'Everything is excluded: uncover part of the map' : '';
  };

  const commit = (before: AlignmentMask) => {
    if (sameMask(before, mask)) return;
    undoStack.push(before);
    redoStack.length = 0;
    validate();
  };

  const step = (from: AlignmentMask[], to: AlignmentMask[]) => {
    const target = from.pop();
    if (!target) return;
    to.push(mask);
    mask = target;
    selected = -1;
    validate();
    render();
  };

  const setTool = (t: Tool) => {
    tool = t;
    if (t === 'crop') selected = -1;
    render();
  };

  const deleteSelected = () => {
    if (selected < 0) return;
    const before = clone(mask);
    mask.exclude.splice(selected, 1);
    selected = -1;
    commit(before);
    render();
  };

  // ---- pointer: move or resize a box, or draw a new one ----

  let drag:
    | { kind: 'edit'; target: 'crop' | number; handle: Handle; start: MaskRect; px: number; py: number; before: AlignmentMask }
    | { kind: 'draw'; target: 'crop' | number; anchor: [number, number]; before: AlignmentMask; moved: boolean; previous: number }
    | undefined;

  const fractionAt = (e: PointerEvent): [number, number] => {
    const b = img.getBoundingClientRect();
    return [clamp((e.clientX - b.left) / b.width, 0, 1), clamp((e.clientY - b.top) / b.height, 0, 1)];
  };

  const down = (e: PointerEvent) => {
    if (e.button !== 0 || drag) return;
    const el = e.target as HTMLElement;
    const handle = el.dataset.h as Handle | undefined;
    const before = clone(mask);
    if (tool === 'crop') {
      if (el === cropBox || el.parentElement === cropBox) {
        drag = { kind: 'edit', target: 'crop', handle: handle ?? 'move', start: { ...mask.crop }, px: e.clientX, py: e.clientY, before };
      } else {
        drag = { kind: 'draw', target: 'crop', anchor: fractionAt(e), before, moved: false, previous: -1 };
      }
    } else {
      const box = el.closest<HTMLElement>('.mask-ex');
      if (box) {
        const i = Number(box.dataset.i);
        selected = i;
        drag = { kind: 'edit', target: i, handle: handle ?? 'move', start: { ...mask.exclude[i] }, px: e.clientX, py: e.clientY, before };
      } else {
        const [x, y] = fractionAt(e);
        mask.exclude.push({ x, y, w: 0, h: 0 });
        drag = { kind: 'draw', target: mask.exclude.length - 1, anchor: [x, y], before, moved: false, previous: selected };
        selected = mask.exclude.length - 1;
      }
    }
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    render();
  };

  const move = (e: PointerEvent) => {
    if (!drag) return;
    const min = drag.target === 'crop' ? MIN_CROP : MIN_EXCLUDE;
    let r: MaskRect;
    if (drag.kind === 'edit') {
      const b = img.getBoundingClientRect();
      r = editRect(drag.start, drag.handle, (e.clientX - drag.px) / b.width, (e.clientY - drag.py) / b.height, min);
    } else {
      const [x, y] = fractionAt(e);
      const [ax, ay] = drag.anchor;
      r = { x: Math.min(ax, x), y: Math.min(ay, y), w: Math.abs(x - ax), h: Math.abs(y - ay) };
      if (r.w < min && r.h < min && !drag.moved) return; // still a tap
      drag.moved = true;
      // A drawn crop keeps its minimum size; a thin exclusion is fine while drawing.
      if (drag.target === 'crop') r = editRect({ ...r, w: Math.max(r.w, min), h: Math.max(r.h, min) }, 'move', 0, 0, min);
    }
    if (drag.target === 'crop') mask.crop = r;
    else mask.exclude[drag.target] = r;
    render();
  };

  const up = () => {
    const d = drag;
    if (!d) return;
    drag = undefined;
    if (d.kind === 'draw' && typeof d.target === 'number') {
      const r = mask.exclude[d.target];
      if (!d.moved || r.w < MIN_EXCLUDE || r.h < MIN_EXCLUDE) {
        // A tap on empty space (or a sliver): no new box; it deselects.
        mask.exclude.splice(d.target, 1);
        selected = d.moved ? d.previous : -1;
      }
    }
    commit(d.before);
    render();
  };

  // ---- keys: kept from the map's shortcuts behind the dialog ----

  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return; // the dialog's own cancel
    e.stopPropagation();
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    const history = undoKey(e);
    if (history) {
      e.preventDefault();
      if (history === 'undo') step(undoStack, redoStack);
      else step(redoStack, undoStack);
    } else if (!mod && (e.key === 'Delete' || e.key === 'Backspace') && selected >= 0) {
      e.preventDefault();
      deleteSelected();
    } else if (!mod && k === 'c') setTool('crop');
    else if (!mod && k === 'x') setTool('exclude');
  };

  return new Promise((resolve) => {
    const finish = (result: AlignmentMask | null) => {
      dialog.close();
      stage.removeEventListener('pointerdown', down);
      stage.removeEventListener('pointermove', move);
      stage.removeEventListener('lostpointercapture', up);
      dialog.removeEventListener('keydown', key);
      window.removeEventListener('resize', render);
      dialog.oncancel = null;
      for (const id of ['mask-ok', 'mask-cancel', 'mask-reset', 'mask-undo', 'mask-redo', 'mask-delete', 'mask-tool-crop', 'mask-tool-exclude']) {
        $(id).onclick = null;
      }
      img.onload = null;
      resolve(result);
    };

    stage.addEventListener('pointerdown', down);
    stage.addEventListener('pointermove', move);
    stage.addEventListener('lostpointercapture', up);
    dialog.addEventListener('keydown', key);
    window.addEventListener('resize', render);
    dialog.oncancel = (e) => {
      e.preventDefault();
      finish(null);
    };
    ok.onclick = () => usableBounds(mask) && finish(mask);
    $('mask-cancel').onclick = () => finish(null);
    $('mask-reset').onclick = () => {
      const before = clone(mask);
      mask = defaultMask();
      selected = -1;
      commit(before);
      render();
    };
    undoButton.onclick = () => step(undoStack, redoStack);
    redoButton.onclick = () => step(redoStack, undoStack);
    deleteButton.onclick = deleteSelected;
    toolButtons.crop.onclick = () => setTool('crop');
    toolButtons.exclude.onclick = () => setTool('exclude');

    validate();
    dialog.showModal();
    img.onload = render;
    if (img.src === previewUrl && img.complete) render();
    else img.src = previewUrl;
  });
}

/** A rectangle moved (handle 'move') or resized by (dx, dy), kept inside the image. */
function editRect(s: MaskRect, handle: Handle, dx: number, dy: number, min: number): MaskRect {
  let { x, y, w, h } = s;
  if (handle === 'move') {
    x = clamp(s.x + dx, 0, 1 - s.w);
    y = clamp(s.y + dy, 0, 1 - s.h);
    return { x, y, w, h };
  }
  if (handle.includes('w')) {
    x = clamp(s.x + dx, 0, s.x + s.w - min);
    w = s.x + s.w - x;
  }
  if (handle.includes('e')) w = clamp(s.w + dx, min, 1 - s.x);
  if (handle.includes('n')) {
    y = clamp(s.y + dy, 0, s.y + s.h - min);
    h = s.y + s.h - y;
  }
  if (handle.includes('s')) h = clamp(s.h + dy, min, 1 - s.y);
  return { x, y, w, h };
}

function clone(m: AlignmentMask): AlignmentMask {
  return { crop: { ...m.crop }, exclude: m.exclude.map((r) => ({ ...r })) };
}
