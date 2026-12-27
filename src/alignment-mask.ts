// The Alignment Mask: which parts of the map image auto-align may match. It affects
// auto-align only; the image shown, stored and exported is never changed.
//
// Shapes are kept as fractions of the original image (0–1, y down), so the mask
// survives any working size. The usable area is the crop minus the exclusions.
// Auto-align cuts its working copy to the usable area's bounding box (so a matcher's
// resolution goes to the map, not the legend), and each provider gets the mask
// rasterized at that working size.

import type { Affine } from './affine';
import { blur, gray, maskedFill, type Gray } from './gray';
import type { Correspondence } from './matching';
import { clamp } from './math';

export interface MaskRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AlignmentMask {
  /** Only this part of the image is matched. */
  crop: MaskRect;
  /** Areas inside the crop that are never matched (legends, logos, insets…). */
  exclude: MaskRect[];
}

const WHOLE: MaskRect = { x: 0, y: 0, w: 1, h: 1 };

export function defaultMask(): AlignmentMask {
  return { crop: { ...WHOLE }, exclude: [] };
}

/** A stored mask, or the default if it's missing or malformed. */
export function sanitizeMask(m: unknown): AlignmentMask {
  const rect = (r: unknown): MaskRect | undefined => {
    if (!r || typeof r !== 'object') return undefined;
    const { x, y, w, h } = r as MaskRect;
    if (![x, y, w, h].every(Number.isFinite)) return undefined;
    const x0 = clamp(x, 0, 1);
    const y0 = clamp(y, 0, 1);
    const x1 = clamp(x + w, 0, 1);
    const y1 = clamp(y + h, 0, 1);
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : undefined;
  };
  const crop = rect((m as AlignmentMask | undefined)?.crop);
  if (!crop) return defaultMask();
  const list = (m as AlignmentMask).exclude;
  const exclude = Array.isArray(list) ? list.map(rect).filter((r): r is MaskRect => !!r) : [];
  return { crop, exclude };
}

export function isDefaultMask(m: AlignmentMask) {
  return m.exclude.length === 0 && sameRect(m.crop, WHOLE);
}

export function sameMask(a: AlignmentMask, b: AlignmentMask) {
  return sameRect(a.crop, b.crop) && a.exclude.length === b.exclude.length && a.exclude.every((r, i) => sameRect(r, b.exclude[i]));
}

/** Uncovered strips thinner than this share of the crop's side don't count. */
const MIN_USABLE = 1 / 512;

/**
 * Bounding box of the usable area (crop minus exclusions), in fractions of the
 * image, or undefined if nothing usable is left.
 */
export function usableBounds(m: AlignmentMask): MaskRect | undefined {
  const { crop } = m;
  const inside = m.exclude.map((r) => intersect(r, crop)).filter((r): r is MaskRect => !!r);
  if (inside.length === 0) return { ...crop };
  // The rectangles' edges cut the crop into cells that are each wholly covered or not.
  const edges = (lo: number, hi: number, starts: number[], ends: number[]) =>
    [...new Set([lo, hi, ...starts, ...ends])].sort((a, b) => a - b);
  const xs = edges(crop.x, crop.x + crop.w, inside.map((r) => r.x), inside.map((r) => r.x + r.w));
  const ys = edges(crop.y, crop.y + crop.h, inside.map((r) => r.y), inside.map((r) => r.y + r.h));
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let j = 0; j + 1 < ys.length; j++) {
    if (ys[j + 1] - ys[j] < MIN_USABLE * crop.h) continue;
    const cy = (ys[j] + ys[j + 1]) / 2;
    for (let i = 0; i + 1 < xs.length; i++) {
      if (xs[i + 1] - xs[i] < MIN_USABLE * crop.w) continue;
      const cx = (xs[i] + xs[i + 1]) / 2;
      if (inside.some((r) => cx >= r.x && cx < r.x + r.w && cy >= r.y && cy < r.y + r.h)) continue;
      x0 = Math.min(x0, xs[i]);
      x1 = Math.max(x1, xs[i + 1]);
      y0 = Math.min(y0, ys[j]);
      y1 = Math.max(y1, ys[j + 1]);
    }
  }
  return x1 > x0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : undefined;
}

/**
 * Where the working image sits in the original: it is the original's pixels
 * (x, y, w, h) out of imageWidth × imageHeight, resized to the working size.
 */
export interface WorkingFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  imageWidth: number;
  imageHeight: number;
}

/**
 * A fit of the w × h working image (working px → target) as a fit of the whole
 * image at working scale, with that image's size there. Working pixel u is whole-image
 * pixel u + ox, where (ox, oy) is the frame's corner at working scale.
 */
export function toWholeImage(T: Affine, frame: WorkingFrame, w: number, h: number) {
  const kx = w / frame.w;
  const ky = h / frame.h;
  const ox = frame.x * kx;
  const oy = frame.y * ky;
  return {
    transform: { ...T, tx: T.tx - T.a * ox - T.b * oy, ty: T.ty - T.c * ox - T.d * oy } as Affine,
    width: frame.imageWidth * kx,
    height: frame.imageHeight * ky,
  };
}

/**
 * The mask's weights over a working image of size w × h cut from `frame`:
 * 1 where matching may look, 0 in exclusions (anti-aliased at their edges).
 * Undefined when nothing inside the frame is excluded.
 */
export function rasterizeMask(m: AlignmentMask, frame: WorkingFrame, w: number, h: number): Gray | undefined {
  const fr: MaskRect = {
    x: frame.x / frame.imageWidth,
    y: frame.y / frame.imageHeight,
    w: frame.w / frame.imageWidth,
    h: frame.h / frame.imageHeight,
  };
  const hits = m.exclude.filter((r) => intersect(r, fr));
  if (hits.length === 0) return undefined;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  // Image fractions → working pixels.
  ctx.setTransform(w / fr.w, 0, 0, h / fr.h, (-fr.x * w) / fr.w, (-fr.y * h) / fr.h);
  ctx.fillStyle = '#000';
  for (const r of hits) ctx.fillRect(r.x, r.y, r.w, r.h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const out = gray(w, h);
  for (let i = 0; i < w * h; i++) out.data[i] = rgba[i * 4] / 255;
  return out;
}

/** Elementwise product of two weight masks (either may be absent: all ones). */
export function combineMasks(a: Gray, b: Gray | undefined): Gray {
  if (!b) return a;
  const out = gray(a.w, a.h);
  for (let i = 0; i < out.data.length; i++) out.data[i] = a.data[i] * b.data[i];
  return out;
}

/**
 * The image with excluded pixels replaced by a smooth blend of the nearby usable
 * ones (flat far from them), so matchers see no artificial edges or fill color.
 */
export function fillExcluded(rgba: Uint8ClampedArray, mask: Gray, sigma = 8): Uint8ClampedArray {
  const n = mask.w * mask.h;
  const den = blur(mask, sigma);
  const out = new Uint8ClampedArray(rgba);
  const channel = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < n; i++) channel[i] = rgba[i * 4 + c];
    const fill = maskedFill(channel, mask, sigma, den);
    for (let i = 0; i < n; i++) {
      const m = mask.data[i];
      if (m < 1) out[i * 4 + c] = rgba[i * 4 + c] * m + fill[i] * (1 - m);
    }
  }
  return out;
}

/**
 * Drop correspondences whose source point lies in an exclusion or within `margin`
 * working px of one: matchers see the fill there, and its edge can pass for a feature.
 */
export function dropNearExcluded(matches: Correspondence[], mask: Gray, margin: number): Correspondence[] {
  const { w, h, data } = mask;
  const r = Math.max(0, Math.ceil(margin));
  // Only the square around each match is looked at: matches are few, pixels many.
  return matches.filter(({ source: [u, v] }) => {
    const x = Math.round(u);
    const y = Math.round(v);
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++)
      for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) if (data[j * w + i] < 0.5) return false;
    return true;
  });
}

function intersect(a: MaskRect, b: MaskRect): MaskRect | undefined {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : undefined;
}

const EPS = 1e-6;
function sameRect(a: MaskRect, b: MaskRect) {
  return Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS && Math.abs(a.w - b.w) < EPS && Math.abs(a.h - b.h) < EPS;
}
