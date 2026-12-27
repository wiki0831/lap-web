// On-map handles for moving, scaling, stretching and rotating the overlay.
// Interaction happens in screen space (the map is kept north-up), then is
// converted back to a Placement via map.unproject.

import type { Map as MLMap } from 'maplibre-gl';
import { lngLatCorners, normalizeDeg, type Placement } from './geo';

type Pt = { x: number; y: number };
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
const mul = (a: Pt, s: number): Pt => ({ x: a.x * s, y: a.y * s });
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const len = (a: Pt) => Math.hypot(a.x, a.y);
const unit = (a: Pt): Pt => {
  const l = len(a) || 1;
  return { x: a.x / l, y: a.y / l };
};
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
/** Midpoints of the sides top, right, bottom, left, from corners tl, tr, br, bl. */
const sideMids = (c: Pt[]): Pt[] => [mid(c[0], c[1]), mid(c[1], c[2]), mid(c[2], c[3]), mid(c[3], c[0])];
const rotate = (a: Pt, rad: number): Pt => ({
  x: a.x * Math.cos(rad) - a.y * Math.sin(rad),
  y: a.x * Math.sin(rad) + a.y * Math.cos(rad),
});

const SVG_NS = 'http://www.w3.org/2000/svg';
const ROTATE_OFFSET = 44;
const MIN_SCALE = 0.02;

type Kind = 'move' | 'corner' | 'side' | 'rotate';

interface DragState {
  kind: Kind;
  index: number;
  start: Placement;
  corners: Pt[]; // tl, tr, br, bl
  center: Pt;
  pointer: Pt;
}

interface PinchState {
  start: Placement;
  center: Pt;
  mid: Pt;
  dist: number;
  angle: number;
}

export interface EditorOptions {
  /** Called continuously during interaction; `gesture` is unique per drag/pinch. */
  onChange: (p: Placement, gesture: string) => void;
  /** Whether corner drags keep the image's aspect ratio. */
  keepAspect: () => boolean;
}

export class OverlayEditor {
  private svg: SVGSVGElement;
  private body: SVGPolygonElement;
  private connector: SVGLineElement;
  private corners: SVGGElement[] = [];
  private sides: SVGGElement[] = [];
  private rotator: SVGGElement;
  private placement?: Placement;
  private hidden = false;
  private drag?: DragState;
  private pointers = new Map<number, Pt>();
  private pinch?: PinchState;
  private gestureCount = 0;

  constructor(private map: MLMap, private opts: EditorOptions) {
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.classList.add('editor');
    this.body = this.el('polygon', { class: 'editor-body' }) as SVGPolygonElement;
    this.connector = this.el('line', { class: 'editor-connector' }) as SVGLineElement;
    this.svg.append(this.body, this.connector);
    for (let i = 0; i < 4; i++) this.sides.push(this.handle('side', i));
    for (let i = 0; i < 4; i++) this.corners.push(this.handle('corner', i));
    this.rotator = this.handle('rotate', 0);

    this.bind(this.body, 'move', 0);
    // Nothing to edit yet: hidden until set() gives a placement.
    this.svg.style.display = 'none';
    map.getCanvasContainer().appendChild(this.svg);
    map.on('move', () => this.render());
    map.on('resize', () => this.render());
  }

  set(p: Placement | undefined) {
    this.placement = p;
    this.render();
  }

  /** Hide the handles (pan mode or locked), so drags pan the map instead. */
  setHidden(hidden: boolean) {
    this.hidden = hidden;
    this.render();
  }

  // ---- DOM ----

  private el(tag: string, attrs: Record<string, string> = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  }

  private handle(kind: Kind, index: number): SVGGElement {
    const g = this.el('g', { class: `editor-handle editor-${kind}` }) as SVGGElement;
    const hit = this.el('circle', { r: '20', class: 'editor-hit' });
    const dotEl =
      kind === 'side'
        ? this.el('rect', { x: '-6', y: '-6', width: '12', height: '12', rx: '3', class: 'editor-dot' })
        : this.el('circle', { r: kind === 'rotate' ? '9' : '8', class: 'editor-dot' });
    g.append(hit, dotEl);
    if (kind === 'rotate') {
      const icon = this.el('path', {
        d: 'M -4 -1.5 A 4.2 4.2 0 1 1 -1 3.8',
        class: 'editor-rotate-icon',
      });
      g.append(icon);
    }
    this.svg.append(g);
    this.bind(g, kind, index);
    return g;
  }

  private bind(target: SVGElement, kind: Kind, index: number) {
    // Keep MapLibre from panning when a gesture starts on the overlay
    // (wheel events still bubble, so scrolling zooms the map as usual).
    for (const type of ['mousedown', 'touchstart', 'dblclick']) {
      target.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    }
    target.addEventListener('pointerdown', (e) => this.down(e, kind, index));
    target.addEventListener('pointermove', (e) => this.move(e));
    // Captured in down(), so this fires on release or cancel wherever the finger ends up.
    target.addEventListener('lostpointercapture', (e) => this.up(e));
  }

  // ---- Geometry ----

  private screenCorners(p: Placement): Pt[] {
    return lngLatCorners(p).map(([lng, lat]) => {
      const s = this.map.project([lng, lat]);
      return { x: s.x, y: s.y };
    });
  }

  private project(p: Placement): Pt {
    const s = this.map.project([p.lng, p.lat]);
    return { x: s.x, y: s.y };
  }

  private local(e: PointerEvent): Pt {
    const r = this.svg.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private withCenter(p: Placement, center: Pt, extra: Partial<Placement>): Placement {
    const ll = this.map.unproject([center.x, center.y]);
    return { ...p, ...extra, lng: ll.lng, lat: ll.lat };
  }

  // ---- Rendering ----

  render() {
    const p = this.placement;
    this.svg.style.display = p && !this.hidden ? '' : 'none';
    if (!p || this.hidden) return;
    const c = this.screenCorners(p);
    this.body.setAttribute('points', c.map((q) => `${q.x},${q.y}`).join(' '));

    const center = this.project(p);
    c.forEach((q, i) => {
      this.corners[i].setAttribute('transform', `translate(${q.x} ${q.y})`);
      this.corners[i].style.cursor = cursorFor(sub(q, center));
    });
    const mids = sideMids(c);
    mids.forEach((q, i) => {
      this.sides[i].setAttribute('transform', `translate(${q.x} ${q.y}) rotate(${p.rotation})`);
      this.sides[i].style.cursor = cursorFor(sub(q, center));
    });

    const top = mids[0];
    const out = unit(sub(top, center));
    const r = add(top, mul(out, ROTATE_OFFSET));
    this.rotator.setAttribute('transform', `translate(${r.x} ${r.y})`);
    this.connector.setAttribute('x1', String(top.x));
    this.connector.setAttribute('y1', String(top.y));
    this.connector.setAttribute('x2', String(r.x));
    this.connector.setAttribute('y2', String(r.y));
  }

  // ---- Interaction ----

  private down(e: PointerEvent, kind: Kind, index: number) {
    if (!this.placement || this.hidden) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    this.map.dragPan.disable();
    if (!this.drag && !this.pinch) this.gestureCount++;
    const point = this.local(e);

    if (kind === 'move') {
      this.pointers.set(e.pointerId, point);
      if (this.pointers.size === 2) {
        this.drag = undefined;
        this.beginPinch();
        return;
      }
      if (this.pointers.size > 2) return;
    }

    this.startDrag(this.placement, kind, index, point);
    this.svg.classList.add('dragging');
  }

  private startDrag(p: Placement, kind: Kind, index: number, pointer: Pt) {
    this.drag = { kind, index, start: { ...p }, corners: this.screenCorners(p), center: this.project(p), pointer };
  }

  private beginPinch() {
    const [a, b] = [...this.pointers.values()];
    this.pinch = {
      start: { ...this.placement! },
      center: this.project(this.placement!),
      mid: mid(a, b),
      dist: Math.max(len(sub(b, a)), 1),
      angle: Math.atan2(b.y - a.y, b.x - a.x),
    };
  }

  private move(e: PointerEvent) {
    const point = this.local(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, point);

    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const s = Math.max(len(sub(b, a)) / this.pinch.dist, MIN_SCALE);
      const da = Math.atan2(b.y - a.y, b.x - a.x) - this.pinch.angle;
      const m = mid(a, b);
      const center = add(m, rotate(mul(sub(this.pinch.center, this.pinch.mid), s), da));
      const st = this.pinch.start;
      this.emit(
        this.withCenter(st, center, {
          widthM: st.widthM * s,
          heightM: st.heightM * s,
          rotation: normalizeDeg(st.rotation + (da * 180) / Math.PI),
        }),
      );
      return;
    }

    const d = this.drag;
    if (!d) return;
    const st = d.start;
    const [tl, tr, , bl] = d.corners;
    const u = unit(sub(tr, tl)); // width axis on screen
    const v = unit(sub(bl, tl)); // height axis on screen

    switch (d.kind) {
      case 'move': {
        this.emit(this.withCenter(st, add(d.center, sub(point, d.pointer)), {}));
        break;
      }
      case 'corner': {
        const A = d.corners[(d.index + 2) % 4];
        const D = sub(d.corners[d.index], A);
        const P = sub(point, A);
        const free = e.shiftKey !== !this.opts.keepAspect();
        if (free) {
          const du = dot(D, u);
          const dv = dot(D, v);
          const sw = Math.max(dot(P, u) / du, MIN_SCALE);
          const sh = Math.max(dot(P, v) / dv, MIN_SCALE);
          const center = add(A, mul(add(mul(u, du * sw), mul(v, dv * sh)), 0.5));
          this.emit(this.withCenter(st, center, { widthM: st.widthM * sw, heightM: st.heightM * sh }));
        } else {
          const s = Math.max(dot(P, D) / dot(D, D), MIN_SCALE);
          const center = add(A, mul(D, s / 2));
          this.emit(this.withCenter(st, center, { widthM: st.widthM * s, heightM: st.heightM * s }));
        }
        break;
      }
      case 'side': {
        const mids = sideMids(d.corners);
        const A = mids[(d.index + 2) % 4];
        const D = sub(mids[d.index], A);
        const s = Math.max(dot(sub(point, A), D) / dot(D, D), MIN_SCALE);
        const center = add(A, mul(D, s / 2));
        const vertical = d.index % 2 === 0; // top/bottom handles change height
        this.emit(
          this.withCenter(st, center, vertical ? { heightM: st.heightM * s } : { widthM: st.widthM * s }),
        );
        break;
      }
      case 'rotate': {
        const a0 = Math.atan2(d.pointer.y - d.center.y, d.pointer.x - d.center.x);
        const a1 = Math.atan2(point.y - d.center.y, point.x - d.center.x);
        let r = normalizeDeg(st.rotation + ((a1 - a0) * 180) / Math.PI);
        if (e.shiftKey) r = normalizeDeg(Math.round(r / 15) * 15);
        this.emit({ ...st, rotation: r });
        break;
      }
    }
  }

  private up(e: PointerEvent) {
    this.pointers.delete(e.pointerId);
    if (this.pinch && this.pointers.size < 2) {
      this.pinch = undefined;
      // Continue as a one-finger move with the remaining pointer.
      const [rest] = [...this.pointers.values()];
      if (rest && this.placement) {
        this.startDrag(this.placement, 'move', 0, rest);
        return;
      }
    }
    if (this.pointers.size === 0 || this.drag?.kind !== 'move') {
      this.drag = undefined;
      this.svg.classList.remove('dragging');
      this.map.dragPan.enable();
    }
  }

  private emit(p: Placement) {
    this.placement = p;
    this.render();
    this.opts.onChange(p, `gesture-${this.gestureCount}`);
  }
}

function cursorFor(dir: Pt) {
  const a = ((Math.atan2(dir.y, dir.x) * 180) / Math.PI + 360) % 180;
  if (a < 22.5 || a >= 157.5) return 'ew-resize';
  if (a < 67.5) return 'nwse-resize';
  if (a < 112.5) return 'ns-resize';
  return 'nesw-resize';
}
