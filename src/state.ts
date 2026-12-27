// Single source of truth for the open map. UI pieces (map layer, on-map
// editor, panel, storage) subscribe to changes instead of calling each other.

import type { AlignmentMask } from './alignment-mask';
import { clampLat, normalizeDeg, wrapLng, type Placement } from './geo';

export interface MapImage {
  blob: Blob;
  name: string;
  width: number;
  height: number;
  /** Where the photo was taken (EXIF GPS), kept for auto-align. */
  gps?: { lat: number; lng: number };
  /** Opened from a GeoTIFF: shown as a viewer, locked with the controls folded away. */
  georeferenced?: boolean;
}

export interface Doc extends MapImage {
  placement: Placement;
  opacity: number;
  /** What auto-align may match (alignment-mask.ts); the whole image when absent. */
  alignmentMask?: AlignmentMask;
}

/** 'mode': lock or pan mode toggled. */
type Change = 'open' | 'close' | 'placement' | 'opacity' | 'name' | 'mode' | 'mask';
type Listener = (change: Change) => void;

/** Repeats of the same action closer together than this share one undo step. */
const UNDO_GROUP_MS = 700;
const UNDO_LIMIT = 100;
const MIN_SIZE_M = 0.01;
/** Name used when a file has none, or the user clears it. */
export const DEFAULT_NAME = 'trail-map';

class Store {
  doc?: Doc;
  /** Placement is frozen: handles, panel controls, shortcuts and undo/redo all refuse it. */
  locked = false;
  /** On-map handles are off, so dragging pans the map; the panel still edits. */
  panMode = false;
  /** Corner drags keep the image's aspect ratio unless Shift is held. */
  keepAspect = true;

  private undoStack: Placement[] = [];
  private redoStack: Placement[] = [];
  private lastEdit = 0;
  private lastGroup?: string;
  private listeners = new Set<Listener>();

  subscribe(listener: Listener) {
    this.listeners.add(listener);
  }

  get canUndo() {
    return !this.locked && this.undoStack.length > 0;
  }

  get canRedo() {
    return !this.locked && this.redoStack.length > 0;
  }

  /** Open a map; `modes` restores lock and pan mode from the last visit. */
  open(doc: Doc, modes?: { locked: boolean; panMode: boolean }) {
    this.doc = doc;
    this.clearHistory();
    // Emitted with 'open', so the editor and panel see it at once (also on restore).
    this.locked = modes?.locked ?? !!doc.georeferenced;
    this.panMode = modes?.panMode ?? false;
    this.emit('open');
  }

  close() {
    this.doc = undefined;
    this.clearHistory();
    this.emit('close');
  }

  /**
   * Replace the placement. `undoGroup` names the action (e.g. one drag
   * gesture, or "nudge"); consecutive edits in the same group within
   * UNDO_GROUP_MS collapse into a single undo step. Pass null to skip undo.
   */
  setPlacement(placement: Placement, undoGroup: string | null = 'edit') {
    if (!this.doc || this.locked) return;
    if (undoGroup !== null) {
      this.recordUndo(undoGroup);
      this.redoStack = []; // a new edit forks history
    }
    this.doc.placement = sanitize(placement);
    this.emit('placement');
  }

  updatePlacement(patch: Partial<Placement>, undoGroup?: string) {
    if (this.doc) this.setPlacement({ ...this.doc.placement, ...patch }, undoGroup);
  }

  undo() {
    this.step(this.undoStack, this.redoStack);
  }

  redo() {
    this.step(this.redoStack, this.undoStack);
  }

  private step(from: Placement[], to: Placement[]) {
    if (this.locked) return;
    const target = from.pop();
    this.lastGroup = undefined;
    if (!target || !this.doc) return;
    to.push(this.doc.placement);
    this.setPlacement(target, null);
  }

  private clearHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this.lastGroup = undefined;
  }

  setOpacity(opacity: number) {
    if (!this.doc) return;
    this.doc.opacity = Math.min(1, Math.max(0, opacity));
    this.emit('opacity');
  }

  /** Not an undo step: it changes nothing on the map (the mask editor has its own undo). */
  setAlignmentMask(mask: AlignmentMask | undefined) {
    if (!this.doc) return;
    this.doc.alignmentMask = mask;
    this.emit('mask');
  }

  setName(name: string) {
    if (!this.doc) return;
    this.doc.name = name.trim() || DEFAULT_NAME;
    this.emit('name');
  }

  setLocked(locked: boolean) {
    if (locked === this.locked) return;
    this.locked = locked;
    this.emit('mode');
  }

  setPanMode(panMode: boolean) {
    if (panMode === this.panMode) return;
    this.panMode = panMode;
    this.emit('mode');
  }

  private recordUndo(group: string) {
    const now = performance.now();
    const continues = group === this.lastGroup && now - this.lastEdit < UNDO_GROUP_MS;
    this.lastGroup = group;
    this.lastEdit = now;
    if (continues || !this.doc) return;
    this.undoStack.push(this.doc.placement);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
  }

  private emit(change: Change) {
    for (const listener of this.listeners) listener(change);
  }
}

function sanitize(p: Placement): Placement {
  return {
    lng: wrapLng(p.lng),
    lat: clampLat(p.lat),
    widthM: Math.max(p.widthM, MIN_SIZE_M),
    heightM: Math.max(p.heightM, MIN_SIZE_M),
    rotation: normalizeDeg(p.rotation),
  };
}

export const store = new Store();
