// Desktop keyboard shortcuts. Arrows nudge the overlay (or pan when drag & move is off).

import type { Map as MLMap } from 'maplibre-gl';
import { STEPS, type Actions } from './actions';
import { store } from './state';
import { isTyping } from './ui';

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

    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    // Redo: ⇧⌘Z (Mac) or Ctrl+Y (Windows/Linux); undo: ⌘Z / Ctrl+Z.
    if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) {
      e.preventDefault();
      store.redo();
      return;
    }
    if (mod && key === 'z') {
      e.preventDefault();
      store.undo();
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
    case 'KeyF':
      actions.fitToOverlay();
      return true;
    default:
      return false;
  }
}
