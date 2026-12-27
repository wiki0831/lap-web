// The side panel / bottom sheet: fine controls for the open map.

import { STEPS, type Actions } from './actions';
import { store } from './state';
import { $, holdRepeat, perFrame } from './ui';

const OPACITY_STEP = 0.05;
const speed = (e: PointerEvent) => (e.shiftKey ? 'fast' : 'slow');

const input = (id: string) => $<HTMLInputElement>(id);

export function bindPanel(actions: Actions) {
  const panel = $('panel');

  // ---- view: keep the panel in sync with the store ----

  const sync = () => {
    const doc = store.doc;
    panel.hidden = !doc;
    $('empty').hidden = !!doc;
    if (!doc) return;
    const p = doc.placement;
    setValue('name', doc.name);
    setValue('opacity', doc.opacity);
    setValue('opacity-num', Math.round(doc.opacity * 100));
    setValue('rotation', round(p.rotation, 1));
    setValue('rotation-range', round(p.rotation, 1));
    setValue('width', meters(p.widthM));
    setValue('height', meters(p.heightM));
    setValue('width-range', Math.log10(p.widthM));
    setValue('height-range', Math.log10(p.heightM));
    setValue('lat', round(p.lat, 6));
    setValue('lng', round(p.lng, 6));
    $<HTMLButtonElement>('undo').disabled = !store.canUndo;
    $<HTMLButtonElement>('redo').disabled = !store.canRedo;
    // Lock freezes the placement: every editing control is disabled.
    const lock = $('lock');
    lock.setAttribute('aria-pressed', String(store.locked));
    lock.title = store.locked ? 'Unlock to edit the map (L)' : 'Lock the map in place (L)';
    $<HTMLFieldSetElement>('edit-controls').disabled = store.locked;
    $<HTMLButtonElement>('auto-align').disabled = store.locked;
    $<HTMLButtonElement>('bring').disabled = store.locked;
    // Pan mode: on-map handles off, so dragging pans the map; the panel still edits.
    const pan = $<HTMLButtonElement>('pan');
    pan.disabled = store.locked;
    pan.setAttribute('aria-pressed', String(store.panMode && !store.locked));
    pan.title = store.panMode ? 'Drag to move the map on the map (H)' : 'Pan only: drag moves the view, not the map (H)';
  };

  // Drags and animations change the placement every frame or faster: show it once per frame.
  const syncSoon = perFrame(sync);
  store.subscribe((change) => {
    // A GeoTIFF opens as a viewer: controls folded away (the grip shows them).
    if (change === 'open') panel.classList.toggle('collapsed', !!store.doc?.georeferenced);
    // Showing or hiding the panel changes the layout others wait on: do it at once.
    if (change === 'open' || change === 'close') sync();
    else syncSoon();
  });

  // ---- controls ----

  input('opacity').addEventListener('input', () => store.setOpacity(Number(input('opacity').value)));
  input('rotation-range').addEventListener('input', () =>
    store.updatePlacement({ rotation: Number(input('rotation-range').value) }, 'rotate'),
  );
  for (const axis of ['width', 'height'] as const) {
    input(`${axis}-range`).addEventListener('input', () => {
      const doc = store.doc;
      if (!doc) return;
      const target = 10 ** Number(input(`${axis}-range`).value);
      resizeAxis(axis, target / doc.placement[axis === 'width' ? 'widthM' : 'heightM']);
    });
  }
  input('name').addEventListener('change', () => store.setName(input('name').value));

  onNumber('opacity-num', (percent) => store.setOpacity(percent / 100));
  onNumber('rotation', (rotation) => store.updatePlacement({ rotation }));
  onNumber('lat', (lat) => store.updatePlacement({ lat }));
  onNumber('lng', (lng) => store.updatePlacement({ lng }));
  onNumber('width', (widthM) => widthM > 0 && resizeAxis('width', widthM / store.doc!.placement.widthM));
  onNumber('height', (heightM) => heightM > 0 && resizeAxis('height', heightM / store.doc!.placement.heightM));

  const syncAspect = () => {
    const linked = (store.keepAspect = input('aspect').checked);
    // Linked: the width slider and −/+ scale both sides; the height ones are hidden.
    $('size').classList.toggle('linked', linked);
    input('width-range').setAttribute('aria-label', linked ? 'Size (log scale)' : 'Width (log scale)');
    const [smaller, larger] = buttons('[data-axis="width"]');
    smaller.setAttribute('aria-label', linked ? 'Smaller' : 'Narrower');
    larger.setAttribute('aria-label', linked ? 'Larger' : 'Wider');
  };
  input('aspect').addEventListener('change', syncAspect);
  syncAspect();
  $('reset-aspect').addEventListener('click', restoreImageRatio);

  for (const button of buttons('[data-opacity]')) {
    const dir = Number(button.dataset.opacity);
    holdRepeat(button, () => store.doc && store.setOpacity(snap(store.doc.opacity + dir * OPACITY_STEP, OPACITY_STEP)));
  }
  for (const button of buttons('[data-rotate]')) {
    const dir = Number(button.dataset.rotate);
    holdRepeat(button, (e) => actions.rotateBy(dir * STEPS.rotateDeg[speed(e)]));
  }
  for (const button of buttons('[data-scale]')) {
    const dir = Number(button.dataset.scale);
    const axis = button.dataset.axis as 'width' | 'height';
    holdRepeat(button, (e) => resizeAxis(axis, 1 + dir * STEPS.scale[speed(e)]));
  }
  for (const button of buttons('[data-nudge]')) {
    const [east, north] = button.dataset.nudge!.split(',').map(Number);
    holdRepeat(button, (e) => actions.nudge(east, north, STEPS.nudgePx[speed(e)]));
  }

  $('bring').addEventListener('click', actions.bringToCenter);
  $('fit').addEventListener('click', () => actions.fitToOverlay());
  $('lock').addEventListener('click', () => store.setLocked(!store.locked));
  $('pan').addEventListener('click', () => store.setPanMode(!store.panMode));
  $('undo').addEventListener('click', () => store.undo());
  $('redo').addEventListener('click', () => store.redo());
  $('panel-toggle').addEventListener('click', async () => {
    await setPanelCollapsed(!panel.classList.contains('collapsed'));
    void actions.fitToOverlayAfterLayout();
  });
  // Toasts on phones sit above the bottom sheet (style.css), so publish its height.
  new ResizeObserver(() =>
    document.documentElement.style.setProperty('--sheet-height', `${panel.offsetHeight}px`),
  ).observe(panel);

  /** Number fields apply on Enter or blur; invalid input reverts. */
  function onNumber(id: string, apply: (value: number) => void) {
    const el = input(id);
    const commit = () => {
      const value = Number(el.value);
      if (el.value.trim() !== '' && Number.isFinite(value)) apply(value);
      sync();
    };
    el.addEventListener('change', commit);
    el.addEventListener('focus', () => el.select()); // typing replaces the value
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') el.blur();
    });
  }

  /** Scale one side, or both when the ratio is locked. */
  function resizeAxis(axis: 'width' | 'height', factor: number) {
    const doc = store.doc;
    if (!doc || !(factor > 0)) return;
    if (store.keepAspect) return actions.scaleBy(factor);
    const key = axis === 'width' ? 'widthM' : 'heightM';
    store.updatePlacement({ [key]: doc.placement[key] * factor }, `scale-${axis}`);
  }
}

/** Fold the bottom sheet's controls away (or back); style.css slides it. Resolves once
 *  the slide ends, so callers can frame the map against the final padding. */
export async function setPanelCollapsed(collapsed: boolean) {
  const panel = $('panel');
  panel.classList.toggle('collapsed', collapsed);
  await Promise.allSettled(panel.getAnimations().map((a) => a.finished));
}

/** Undo any stretching: match the image's pixel aspect, keeping its area. */
function restoreImageRatio() {
  const doc = store.doc;
  if (!doc) return;
  const area = doc.placement.widthM * doc.placement.heightM;
  const ratio = doc.width / doc.height;
  store.updatePlacement({ widthM: Math.sqrt(area * ratio), heightM: Math.sqrt(area / ratio) });
}

/** Don't overwrite a field the user is typing in. */
function setValue(id: string, value: number | string) {
  const el = input(id);
  if (document.activeElement !== el) el.value = String(value);
}

function buttons(selector: string) {
  return document.querySelectorAll<HTMLButtonElement>(selector);
}

function snap(n: number, step: number) {
  return Math.round(n / step) * step;
}

function round(n: number, digits: number) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function meters(m: number) {
  return round(m, m < 100 ? 1 : 0);
}
