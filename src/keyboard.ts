// Desktop keyboard shortcuts. Arrows nudge the overlay, also in pan mode (or pan the map when locked).

import type { Map as MLMap } from 'maplibre-gl';
import { STEPS, type Actions } from './actions';
import { store } from './state';
import { isTyping, undoKey } from './ui';

const ARROWS: Record<string, [east: number, north: number]> = {
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};
const PAN_PX = 80;

export function bindKeyboard(map: MLMap, actions: Actions) {
  window.addEventListener('keydown', (e) => {
    if (isTyping(e.target)) return;

    const history = undoKey(e);
    if (history) {
      e.preventDefault();
      store[history]();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const speed = e.shiftKey ? 'fast' : 'slow';
    const arrow = ARROWS[e.key];
    if (arrow) {
      e.preventDefault();
      const [east, north] = arrow;
      const step = STEPS.nudgePx[speed];
      if (store.doc && !store.locked) actions.nudge(east, north, step);
      else map.panBy([east * PAN_PX * step, -north * PAN_PX * step], { duration: 150 });
      return;
    }

    if (!store.doc) return;
    const handled = shortcut(e.code, speed, actions);
    if (handled) e.preventDefault();
  });
}

/** Uses physical key codes so Shift doesn't change which key matched. */
function shortcut(code: string, speed: 'slow' | 'fast', actions: Actions): boolean {
  const rotate = STEPS.rotateDeg[speed];
  const scale = STEPS.scale[speed];
  switch (code) {
    case 'BracketLeft':
      actions.rotateBy(-rotate);
      return true;
    case 'BracketRight':
      actions.rotateBy(rotate);
      return true;
    case 'Minus':
      actions.scaleBy(1 - scale);
      return true;
    case 'Equal':
      actions.scaleBy(1 + scale);
      return true;
    case 'KeyL':
      store.setLocked(!store.locked);
      return true;
    case 'KeyH':
      if (!store.locked) store.setPanMode(!store.panMode);
      return true;
    case 'KeyF':
      actions.fitToOverlay();
      return true;
    default:
      return false;
  }
}
