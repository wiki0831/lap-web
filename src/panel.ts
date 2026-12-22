// The side panel / bottom sheet: fine controls for the open map.

import type { Actions } from './actions';
import { store } from './state';
import { $, holdRepeat } from './ui';

const ROTATE_STEP = 0.2;
const ROTATE_STEP_FAST = 5;
const SCALE_STEP = 0.005;
const SCALE_STEP_FAST = 0.05;
const FAST_NUDGE_PX = 10;
const OPACITY_STEP = 0.05;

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
    // Pressed = the on-map handles are off; the panel controls still work.
    const lock = $('lock');
    lock.setAttribute('aria-pressed', String(store.locked));
    lock.title = store.locked ? 'Enable drag & move on the map (L)' : 'Disable drag & move on the map (L)';
  };

  store.subscribe((change) => {
    if (change === 'open') panel.classList.remove('collapsed');
    sync();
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

  input('aspect').addEventListener('change', () => (store.keepAspect = input('aspect').checked));
  $('reset-aspect').addEventListener('click', restoreImageRatio);

  for (const button of buttons('[data-opacity]')) {
    const dir = Number(button.dataset.opacity);
    holdRepeat(button, () => store.doc && store.setOpacity(snap(store.doc.opacity + dir * OPACITY_STEP, OPACITY_STEP)));
  }
  for (const button of buttons('[data-rotate]')) {
    const dir = Number(button.dataset.rotate);
    holdRepeat(button, (e) => actions.rotateBy(dir * (e.shiftKey ? ROTATE_STEP_FAST : ROTATE_STEP)));
  }
  for (const button of buttons('[data-scale]')) {
    const dir = Number(button.dataset.scale);
    const axis = button.dataset.axis as 'width' | 'height';
    holdRepeat(button, (e) => resizeAxis(axis, 1 + dir * (e.shiftKey ? SCALE_STEP_FAST : SCALE_STEP)));
  }
  for (const button of buttons('[data-nudge]')) {
    const [east, north] = button.dataset.nudge!.split(',').map(Number);
    holdRepeat(button, (e) => actions.nudge(east, north, e.shiftKey ? FAST_NUDGE_PX : 1));
  }

  $('bring').addEventListener('click', actions.bringToCenter);
  $('fit').addEventListener('click', () => actions.fitToOverlay());
  $('lock').addEventListener('click', () => store.setLocked(!store.locked));
  $('undo').addEventListener('click', () => store.undo());
  $('redo').addEventListener('click', () => store.redo());
  $('panel-toggle').addEventListener('click', () => panel.classList.toggle('collapsed'));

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
