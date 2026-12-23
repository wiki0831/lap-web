// Auto-align: register a trail map that is drawn over aerial imagery against
// Esri World Imagery. Pure computation on grayscale grids (no DOM), so it runs
// in a worker and can be tested in Node. Imagery is fetched by the caller.
//
// 1. Coarse: masked normalized cross-correlation (FFT) of the whole map over
//    imagery: all sizes at ~55 m/px, then the best few at ~28 m/px, assuming north-up and (if the
//    photo has GPS) that the photo was taken inside the mapped area.
// 2. Refine: the map is warped by the current fit, split into patches, and each
//    patch is matched locally. RANSAC (3-point affine) picks the consistent
//    matches, then a fit of the app's own model — move, rotate, and separate
//    width/height scale — is solved on them; repeated at ~8 m/px, then ~4 m/px.
//    Separate scales matter: a poster photographed at a slight angle comes out
//    ~10% stretched, and a uniform scale then fits no part of the map well.
//
// Coordinates: "W15" = global Web Mercator pixels at zoom 15. Map pixels and
// level pixels use index coordinates (pixel i is centered at i).

import { fft2, nextPow2 } from './fft';
import { EARTH_RADIUS, fromMercator, mercatorScale, signedDeg, toMercator } from './geo';

export interface Gray {
  w: number;
  h: number;
  data: Float32Array;
}

/** x = a·u + b·v + tx,  y = c·u + d·v + ty. */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

/** A satellite mosaic: pixel (0,0) is world pixel (ox, oy) at zoom z. */
export interface Mosaic {
  gray: Gray;
  z: number;
  ox: number;
  oy: number;
}

export interface AlignQuality {
  /** Patch matches that agree with the fit. */
  inliers: number;
  matches: number;
  /** Median disagreement of inlier patches, ground meters. */
  medianErrorM: number;
  /** Share of the map's width/height covered by inlier patches (0–1). */
  spread: number;
  confident: boolean;
  /** 0–1: grows with agreeing patches, their share of all matches and their spread. */
  score: number;
}

export interface AlignResult {
  /** Map working pixels → W15. */
  transform: Affine;
  quality: AlignQuality;
}

export interface AlignInput {
  /** Map grayscale (0–255) and weights (1 = imagery, 0 = drawn lines/labels). */
  map: Gray;
  mask: Gray;
  /** Search center and optional "photo taken inside the map" point, W15. */
  center: [number, number];
  inside?: [number, number];
  radiusM: number;
  /**
   * Expected rotation, degrees clockwise (e.g. the overlay's current one). Tried
   * first; if that gives no confident fit, ±ROTATION_STEPS around it are searched.
   */
  rotationDeg?: number;
  /**
   * The current placement as map px → W15 (the user's own alignment, however rough).
   * Refined first; the blind search only runs if that gives no confident fit.
   */
  guess?: Affine;
  fetchMosaic: (z: number, minW15: [number, number], maxW15: [number, number]) => Promise<Mosaic>;
  onProgress?: (stage: string, fraction: number) => void;
  /** Cancellation check, called between steps. */
  aborted?: () => boolean;
  /** Diagnostics (timings, match counts). */
  log?: (message: string) => void;
}

const W15_SIZE = 256 * 2 ** 15;
/** Web Mercator meters per W15 pixel. */
const MERCATOR_PER_W15 = (2 * Math.PI * EARTH_RADIUS) / W15_SIZE;
const COARSE_ZOOM = 14;
const FINE_ZOOM = 15;
const COARSE_GRID = 512; // FFT size
/** Scale step of the half-resolution search over all sizes. */
const ROUGH_SCALE_STEP = 1.06;
/** Half-res candidates re-checked at full resolution. */
const ROUGH_CANDIDATES = 5;
/** Position slack of that re-check, full-res px. */
const LOCAL_SHIFT = 4;
const MIN_TEMPLATE_PX = 32;
const CANDIDATES = 3;
/** Full-res window around the doubled half-res patch offset. */
const FINE_WINDOW = 3;
/**
 * Extra rotations searched when the expected one fails, degrees from it. Refinement
 * corrects up to ~6° on its own, so 10° steps leave no gaps; ±30° in all.
 */
const ROTATION_STEPS = [-10, 10, -20, 20, -30, 30];
/** Pooled candidates refined after the rotation search (a miss costs ~0.1 s). */
const POOLED_CANDIDATES = 8;

// ---------- public entry ----------

export async function align(input: AlignInput): Promise<AlignResult | undefined> {
  const { map, mask, onProgress } = input;
  const check = () => {
    if (input.aborted?.()) throw new DOMException('Aborted', 'AbortError');
  };
  const lat = w15ToLngLat(input.center[0], input.center[1]).lat;
  const groundPerW15 = groundMetersPerW15(lat);
  let t0 = performance.now();
  const lap = (what: string) => {
    input.log?.(`${what}: ${Math.round(performance.now() - t0)} ms`);
    t0 = performance.now();
  };
  const filled = fillMasked(map, mask, 6);
  lap('fill masked');

  // ---- coarse ----
  onProgress?.('Loading imagery…', 0);
  const r = input.radiusM / groundPerW15;
  const [cx, cy] = input.center;
  const coarseMosaic = await input.fetchMosaic(COARSE_ZOOM, [cx - r, cy - r], [cx + r, cy + r]);
  check();
  lap('coarse imagery');
  const f = Math.min(1, COARSE_GRID / Math.max(coarseMosaic.gray.w, coarseMosaic.gray.h));
  const coarse = levelFrom(coarseMosaic, f);
  lap('coarse resample');
  const coarseMpp = coarse.w15PerPx * groundPerW15;
  const inside = input.inside && coarse.fromW15(input.inside[0], input.inside[1]);
  const mid = levelFrom(coarseMosaic, 1);
  const midF = lcn(mid.gray, 8);
  lap(`mid lcn ${mid.gray.w}x${mid.gray.h}`);

  /** Coarse candidates with the map pre-rotated by `deg`, as map px → coarse level px. */
  const searchAt = (deg: number, progress: (p: number) => void) => {
    const turned = rotateMap(filled, mask, deg);
    const found = coarseSearch(coarse.gray, turned.map, turned.mask, {
      sigma: 128 / coarseMpp,
      inside,
      onProgress: progress,
      aborted: input.aborted,
    });
    check();
    lap(`coarse at ${deg.toFixed(0)}° ${coarse.gray.w}x${coarse.gray.h} @${coarseMpp.toFixed(1)} m/px`);
    for (const c of found) input.log?.(`  candidate z=${c.score.toFixed(1)} ncc=${c.ncc.toFixed(3)} size=${c.w}x${c.h} at ${c.x},${c.y}`);
    return found.map((c) => ({ ...c, T: compose(c.T, turned.T) }));
  };

  /** Refine candidates at ~8 m/px, strongest first; keep the fit most patches agree with. */
  const refineAll = (found: Candidate[], from: number, to: number) => {
    let best: { T: Affine; q: Fit } | undefined;
    for (const [i, c] of found.entries()) {
      onProgress?.('Refining…', from + ((to - from) * i) / found.length);
      let T = mid.toLevel(coarse.toW15T(c.T));
      let fit: Fit | undefined;
      for (const radius of [16, 6]) {
        fit = refineLevel(midF, filled, mask, T, { radius, patch: 64, step: 40, threshold: 2.5 });
        check();
        lap(`  mid R=${radius}: ${fit ? `${fit.inliers}/${fit.matches} spread=${fit.spread.toFixed(2)} err=${fit.medianErrorPx.toFixed(2)}px` : 'none'}`);
        if (!fit) break;
        T = fit.T;
      }
      if (fit && (!best || fit.inliers > best.q.inliers)) best = { T: mid.toW15T(fit.T), q: fit };
      // A confident fit needn't be second-guessed.
      if (best && isConfident(best.q)) break;
    }
    return best;
  };

  // 0. The user's placement, if it's close (within ~100 m and ~5°): just refine it.
  let best: { T: Affine; q: Fit } | undefined;
  if (input.guess) {
    onProgress?.('Refining…', 0.15);
    input.log?.('from current placement:');
    best = refineAll([{ x: 0, y: 0, w: 0, h: 0, score: Infinity, ncc: 0, T: coarse.toLevel(input.guess) }], 0.15, 0.2);
    if (best && !isConfident(best.q)) best = undefined;
  }

  // 1. The expected rotation (north-up unless the overlay was turned): as fast as before.
  const prior = signedDeg(input.rotationDeg ?? 0);
  const first = best ? [] : searchAt(prior, (p) => onProgress?.('Searching…', 0.2 + 0.25 * p));
  if (!best) best = refineAll(first, 0.45, 0.55);

  // 2. Not found: try other rotations, pool their candidates, refine the strongest.
  if (!best || !isConfident(best.q)) {
    const pooled = [...first];
    for (const [i, step] of ROTATION_STEPS.entries()) {
      const f0 = 0.55 + (0.15 * i) / ROTATION_STEPS.length;
      pooled.push(...searchAt(prior + step, (p) => onProgress?.('Trying other rotations…', f0 + (0.15 / ROTATION_STEPS.length) * p)));
    }
    pooled.sort((p, q) => q.score - p.score);
    const others = refineAll(pickDistinct(pooled, POOLED_CANDIDATES), 0.7, 0.75);
    if (others && (!best || others.q.inliers > best.q.inliers)) best = others;
  }
  if (!best) return undefined;
  let result = { T: best.T, q: best.q, mpp: mid.w15PerPx * groundPerW15 };

  // ---- final pass at ~4 m/px over the footprint ----
  const [lo, hi] = footprint(best.T, map.w, map.h, 300 / groundPerW15);
  const finePx = (hi[0] - lo[0]) * 2 ** (FINE_ZOOM - 15) * (hi[1] - lo[1]) * 2 ** (FINE_ZOOM - 15);
  if (finePx < 3500 * 3500) {
    onProgress?.('Loading detail imagery…', 0.75);
    lap('before fine imagery');
    const fine = levelFrom(await input.fetchMosaic(FINE_ZOOM, lo, hi), 1);
    check();
    lap('fine imagery');
    onProgress?.('Refining…', 0.9);
    const fineF = lcn(fine.gray, 8);
    let T = fine.toLevel(best.T);
    let fit: Fit | undefined;
    for (let pass = 0; pass < 2; pass++) {
      const next = refineLevel(fineF, filled, mask, T, { radius: 6, patch: 64, step: 48, threshold: 2 });
      check();
      lap(`  fine: ${next ? `${next.inliers}/${next.matches} spread=${next.spread.toFixed(2)} err=${next.medianErrorPx.toFixed(2)}px` : 'none'}`);
      if (!next) break;
      const settled = cornerShift(T, next.T, map.w, map.h) < 0.5;
      fit = next;
      T = next.T;
      if (settled) break;
    }
    if (fit && isConfident(fit)) result = { T: fine.toW15T(fit.T), q: fit, mpp: fine.w15PerPx * groundPerW15 };
  }

  onProgress?.('Done', 1);
  const q = result.q;
  return {
    transform: result.T,
    quality: {
      inliers: q.inliers,
      matches: q.matches,
      medianErrorM: q.medianErrorPx * result.mpp,
      spread: q.spread,
      confident: isConfident(q),
      score: confidenceScore(q),
    },
  };
}

// ---------- geometry ----------

// W15 is Web Mercator (geo.ts) shifted to a top-left origin, y down, in zoom-15 pixels.
export function lngLatToW15(lng: number, lat: number): [number, number] {
  const [x, y] = toMercator(lng, lat);
  return [W15_SIZE / 2 + x / MERCATOR_PER_W15, W15_SIZE / 2 - y / MERCATOR_PER_W15];
}

export function w15ToLngLat(x: number, y: number) {
  return fromMercator((x - W15_SIZE / 2) * MERCATOR_PER_W15, (W15_SIZE / 2 - y) * MERCATOR_PER_W15);
}

export function groundMetersPerW15(lat: number) {
  return MERCATOR_PER_W15 / mercatorScale(lat);
}

export function applyT(T: Affine, u: number, v: number): [number, number] {
  return [T.a * u + T.b * v + T.tx, T.c * u + T.d * v + T.ty];
}

export function invertT(T: Affine): Affine {
  const det = T.a * T.d - T.b * T.c;
  const a = T.d / det;
  const b = -T.b / det;
  const c = -T.c / det;
  const d = T.a / det;
  return { a, b, c, d, tx: -(a * T.tx + b * T.ty), ty: -(c * T.tx + d * T.ty) };
}

/**
 * The app's placement (center, ground size, clockwise rotation) as an affine from a
 * w×h map's pixels to W15: the inverse of what the worker does with a result.
 */
export function placementTransform(
  center: [number, number],
  widthM: number,
  heightM: number,
  rotationDeg: number,
  w: number,
  h: number,
): Affine {
  const g = groundMetersPerW15(w15ToLngLat(center[0], center[1]).lat);
  const R = rotScale((rotationDeg * Math.PI) / 180, widthM / w / g, heightM / h / g, 0, 0);
  const [cx, cy] = applyT(R, (w - 1) / 2, (h - 1) / 2);
  return { ...R, tx: center[0] - cx, ty: center[1] - cy };
}

/** A ∘ B: apply B, then A. */
function compose(A: Affine, B: Affine): Affine {
  return {
    a: A.a * B.a + A.b * B.c,
    b: A.a * B.b + A.b * B.d,
    c: A.c * B.a + A.d * B.c,
    d: A.c * B.b + A.d * B.d,
    tx: A.a * B.tx + A.b * B.ty + A.tx,
    ty: A.c * B.tx + A.d * B.ty + A.ty,
  };
}

/**
 * The map (and its weights) turned `deg` clockwise onto a canvas that fits it,
 * with T: original map px → turned px. The new corners get weight 0.
 */
function rotateMap(map: Gray, mask: Gray, deg: number): { map: Gray; mask: Gray; T: Affine } {
  if (Math.abs(deg) < 1e-9) return { map, mask, T: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } };
  const th = (deg * Math.PI) / 180;
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  const w = Math.ceil(Math.abs(map.w * cos) + Math.abs(map.h * sin));
  const h = Math.ceil(Math.abs(map.w * sin) + Math.abs(map.h * cos));
  // Rotate about the centers: turned = R·(u − c) + c'.
  const R = rotScale(th, 1, 1, 0, 0);
  const T = { ...R, tx: (w - 1) / 2 - (R.a * (map.w - 1)) / 2 - (R.b * (map.h - 1)) / 2, ty: (h - 1) / 2 - (R.c * (map.w - 1)) / 2 - (R.d * (map.h - 1)) / 2 };
  const Ti = invertT(T);
  const outMap = gray(w, h);
  const outMask = gray(w, h);
  let mean = 0;
  for (let i = 0; i < map.data.length; i++) mean += map.data[i];
  mean /= map.data.length;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [u, v] = applyT(Ti, x, y);
      const i = y * w + x;
      if (u < 0 || v < 0 || u > map.w - 1 || v > map.h - 1) {
        outMap.data[i] = mean;
        continue;
      }
      outMap.data[i] = bilinear(map, u, v);
      outMask.data[i] = bilinear(mask, u, v);
    }
  return { map: outMap, mask: outMask, T };
}

/** Compose with an axis-aligned map x' = s·x + ox, y' = s·y + oy. */
function scaleT(T: Affine, s: number, ox: number, oy: number): Affine {
  return { a: T.a * s, b: T.b * s, c: T.c * s, d: T.d * s, tx: T.tx * s + ox, ty: T.ty * s + oy };
}

/** Rotation θ (clockwise, y down) × scale (sx along image x, sy along image y) + shift. */
function rotScale(theta: number, sx: number, sy: number, tx: number, ty: number): Affine {
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return { a: cos * sx, b: -sin * sy, c: sin * sx, d: cos * sy, tx, ty };
}

/** Read rotation and per-axis scale back out of a rotScale transform. */
export function decompose(T: Affine) {
  const tx = Math.atan2(T.c, T.a);
  const ty = Math.atan2(-T.b, T.d);
  // Circular mean of the two axis angles (equal for a pure rotScale).
  const theta = Math.atan2(Math.sin(tx) + Math.sin(ty), Math.cos(tx) + Math.cos(ty));
  return { theta, sx: Math.hypot(T.a, T.c), sy: Math.hypot(T.b, T.d) };
}

/** Largest move of the map's corners between two fits, in output px. */
function cornerShift(A: Affine, B: Affine, w: number, h: number) {
  return Math.max(
    ...[[0, 0], [w, 0], [w, h], [0, h]].map(([u, v]) => Math.hypot(...sub(applyT(A, u, v), applyT(B, u, v)))),
  );
}

function footprint(T: Affine, w: number, h: number, margin: number): [[number, number], [number, number]] {
  const pts = [applyT(T, 0, 0), applyT(T, w, 0), applyT(T, w, h), applyT(T, 0, h)];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [
    [Math.min(...xs) - margin, Math.min(...ys) - margin],
    [Math.max(...xs) + margin, Math.max(...ys) + margin],
  ];
}

interface Level {
  gray: Gray;
  w15PerPx: number;
  fromW15(x: number, y: number): [number, number];
  /** Level-pixel transform → W15 transform, and back. */
  toW15T(T: Affine): Affine;
  toLevel(T: Affine): Affine;
}

/** A mosaic resampled by factor f (level px X ↔ W15 = ((X + 0.5)/f + ox)·m). */
function levelFrom(mosaic: Mosaic, f: number): Level {
  const { gray, z, ox, oy } = mosaic;
  const m = 2 ** (15 - z);
  const g = f === 1 ? gray : resample(gray, Math.max(1, Math.round(gray.w * f)), Math.max(1, Math.round(gray.h * f)));
  const fx = g.w / gray.w;
  const fy = g.h / gray.h;
  const s = m / fx; // treat as square; fx ≈ fy
  const offX = (0.5 / fx + ox) * m;
  const offY = (0.5 / fy + oy) * m;
  return {
    gray: g,
    w15PerPx: s,
    fromW15: (x, y) => [(x - offX) / s, (y - offY) / s],
    toW15T: (T) => scaleT(T, s, offX, offY),
    toLevel: (T) => scaleT(T, 1 / s, -offX / s, -offY / s),
  };
}

// ---------- image helpers ----------

export function gray(w: number, h: number): Gray {
  return { w, h, data: new Float32Array(w * h) };
}

/** Area-average resize (for shrinking; enlarging degrades to nearest). */
export function resample(src: Gray, dw: number, dh: number): Gray {
  const tmp = new Float32Array(dw * src.h);
  const xs = spans(src.w, dw);
  for (let y = 0; y < src.h; y++) {
    const row = y * src.w;
    for (let x = 0; x < dw; x++) {
      const { start, weights } = xs[x];
      let sum = 0;
      for (let k = 0; k < weights.length; k++) sum += src.data[row + start + k] * weights[k];
      tmp[y * dw + x] = sum;
    }
  }
  const out = gray(dw, dh);
  const ys = spans(src.h, dh);
  for (let y = 0; y < dh; y++) {
    const { start, weights } = ys[y];
    for (let x = 0; x < dw; x++) {
      let sum = 0;
      for (let k = 0; k < weights.length; k++) sum += tmp[(start + k) * dw + x] * weights[k];
      out.data[y * dw + x] = sum;
    }
  }
  return out;
}

function spans(n: number, m: number) {
  const scale = n / m;
  return Array.from({ length: m }, (_, i) => {
    const x0 = i * scale;
    const x1 = Math.min(n, x0 + Math.max(scale, 1e-6));
    const start = Math.min(n - 1, Math.floor(x0));
    const end = Math.max(start + 1, Math.ceil(x1));
    const weights = new Float32Array(end - start);
    let total = 0;
    for (let k = start; k < end; k++) {
      const wgt = Math.max(0, Math.min(k + 1, x1) - Math.max(k, x0));
      weights[k - start] = wgt;
      total += wgt;
    }
    if (total <= 0) weights[0] = total = 1;
    for (let k = 0; k < weights.length; k++) weights[k] /= total;
    return { start, weights };
  });
}

/** Gaussian blur approximated by three box blurs (clamped edges). */
export function blur(src: Gray, sigma: number): Gray {
  const r = Math.max(0, Math.round((Math.sqrt((12 * sigma * sigma) / 3 + 1) - 1) / 2));
  let a = src.data.slice();
  let b = new Float32Array(a.length);
  for (let pass = 0; pass < 3; pass++) {
    boxH(a, b, src.w, src.h, r);
    boxV(b, a, src.w, src.h, r);
  }
  return { w: src.w, h: src.h, data: a };
}

function boxH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[row + Math.min(w - 1, Math.max(0, k))];
    for (let x = 0; x < w; x++) {
      dst[row + x] = sum * inv;
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
}

function boxV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const inv = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[Math.min(h - 1, Math.max(0, k)) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum * inv;
      sum += src[Math.min(h - 1, y + r + 1) * w + x] - src[Math.max(0, y - r) * w + x];
    }
  }
}

/**
 * Local contrast normalization: (g − local mean) / local std. Makes the printed,
 * photographed map comparable with the imagery despite color and exposure.
 */
export function lcn(src: Gray, sigma: number): Gray {
  const mu = blur(src, sigma);
  const d = gray(src.w, src.h);
  for (let i = 0; i < d.data.length; i++) d.data[i] = src.data[i] - mu.data[i];
  const sq = gray(src.w, src.h);
  for (let i = 0; i < sq.data.length; i++) sq.data[i] = d.data[i] * d.data[i];
  const v = blur(sq, sigma);
  for (let i = 0; i < d.data.length; i++) d.data[i] /= Math.sqrt(v.data[i]) + 4;
  return d;
}

/**
 * Weights from an RGBA map image: 0 on drawn lines and labels (saturated colors,
 * near-black, bright white), widened by `grow` px; 1 on the imagery beneath.
 */
export function overlayMask(rgba: Uint8ClampedArray, w: number, h: number, grow = 2): Gray {
  const drawn = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const v = Math.max(r, g, b);
    const s = v === 0 ? 0 : ((v - Math.min(r, g, b)) / v) * 255;
    drawn[i] = (s > 110 && v > 70) || v < 25 || (s < 30 && v > 225) ? 1 : 0;
  }
  // Dilate (separable max).
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, x - grow); k <= Math.min(w - 1, x + grow) && !m; k++) m = drawn[y * w + k];
      tmp[y * w + x] = m;
    }
  const out = gray(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, y - grow); k <= Math.min(h - 1, y + grow) && !m; k++) m = tmp[k * w + x];
      out.data[y * w + x] = m ? 0 : 1;
    }
  return out;
}

export function rgbaToGray(rgba: Uint8ClampedArray, w: number, h: number): Gray {
  const out = gray(w, h);
  for (let i = 0; i < w * h; i++) out.data[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  return out;
}

/** Replace masked pixels with nearby unmasked ones so shrinking doesn't smear lines in. */
function fillMasked(src: Gray, mask: Gray, sigma: number): Gray {
  const gm = gray(src.w, src.h);
  let sum = 0;
  let n = 0;
  for (let i = 0; i < gm.data.length; i++) {
    gm.data[i] = src.data[i] * mask.data[i];
    sum += gm.data[i];
    n += mask.data[i];
  }
  const mean = n ? sum / n : 128;
  const num = blur(gm, sigma);
  const den = blur(mask, sigma);
  const out = gray(src.w, src.h);
  for (let i = 0; i < out.data.length; i++) {
    out.data[i] = mask.data[i] > 0.5 ? src.data[i] : den.data[i] > 0.02 ? num.data[i] / den.data[i] : mean;
  }
  return out;
}

// ---------- coarse search ----------

interface Candidate {
  /** Significance: Fisher z of the correlation × √(weighted pixels), comparable across sizes. */
  score: number;
  ncc: number;
  /** Map working px → level px. */
  T: Affine;
  w: number;
  h: number;
  x: number;
  y: number;
}

/**
 * Find where (and how big) the map is in the imagery, north-up. Two stages:
 * every scale at half resolution via FFT, then the best few at full resolution,
 * over nearby scales and positions only. Returns up to CANDIDATES distinct fits.
 */
function coarseSearch(
  sat: Gray,
  map: Gray,
  mask: Gray,
  o: { sigma: number; inside?: [number, number]; onProgress?: (p: number) => void; aborted?: () => boolean },
): Candidate[] {
  // Half-res px i covers full-res px 2i and 2i+1, so full = 2·half + 0.5.
  const half = halve(sat);
  const rough = fftSearch(half, map, mask, {
    sigma: o.sigma / 2,
    inside: o.inside && [(o.inside[0] - 0.5) / 2, (o.inside[1] - 0.5) / 2],
    step: ROUGH_SCALE_STEP,
    minPx: MIN_TEMPLATE_PX / 2,
    onProgress: o.onProgress,
    aborted: o.aborted,
  });
  if (o.aborted?.()) return [];
  const satF = lcn(sat, o.sigma);
  const refined = pickDistinct(rough, ROUGH_CANDIDATES)
    .map((c) => localSearch(satF, map, mask, c, o.sigma, o.inside))
    .filter((c): c is Candidate => !!c)
    .sort((p, q) => q.score - p.score);
  return pickDistinct(refined, CANDIDATES);
}

function pickDistinct(sorted: Candidate[], n: number): Candidate[] {
  const picked: Candidate[] = [];
  for (const c of sorted) {
    const distinct = picked.every((p) => {
      const ratio = Math.max(c.w / p.w, p.w / c.w);
      const d = Math.hypot(c.x + c.w / 2 - (p.x + p.w / 2), c.y + c.h / 2 - (p.y + p.h / 2));
      return ratio > 1.15 || d > 0.25 * Math.max(p.w, p.h);
    });
    if (distinct) picked.push(c);
    if (picked.length === n) break;
  }
  return picked;
}

/** A template ready for masked NCC: LCN-filtered map at size tw×th, with weights. */
function scaledTemplate(map: Gray, mask: Gray, k: number, sigma: number) {
  const tw = Math.max(1, Math.round(map.w * k));
  const th = Math.max(1, Math.round(map.h * k));
  // Shrink from the smallest pyramid level still ≥ 2× the target (same result, far less work).
  const t = lcn(resample(fromPyramid(map, tw), tw, th), sigma);
  const m = resample(fromPyramid(mask, tw), tw, th);
  const w = new Float32Array(tw * th);
  let SM = 0;
  let SMT = 0;
  let SMT2 = 0;
  for (let i = 0; i < tw * th; i++) {
    w[i] = Math.min(1, Math.max(0, (m.data[i] - 0.5) * 2));
    const v = t.data[i];
    SM += w[i];
    SMT += w[i] * v;
    SMT2 += w[i] * v * v;
  }
  const varT = SMT2 - (SMT * SMT) / SM;
  // Mostly masked after shrinking? Judged against the input's own usable share, which
  // rotation (empty corners) and dense trail lines can make small.
  const usable = SM >= 0.5 * usableShare(mask) * tw * th && varT > 0;
  return { tw, th, t: t.data, w, SM, SMT, varT, usable };
}

/** Small windows correlate well by chance; rank by significance instead of raw NCC. */
const significance = (r: number, SM: number) => Math.atanh(Math.min(0.999, r)) * Math.sqrt(SM);

/** Masked normalized cross-correlation (Padfield 2012) for every position, per scale, via FFT. */
function fftSearch(
  sat: Gray,
  map: Gray,
  mask: Gray,
  o: {
    sigma: number;
    inside?: [number, number];
    step: number;
    minPx: number;
    onProgress?: (p: number) => void;
    aborted?: () => boolean;
  },
): Candidate[] {
  const n = nextPow2(Math.max(sat.w, sat.h));
  const nn = n * n;
  const satF = lcn(sat, o.sigma);
  const Sr = new Float64Array(nn);
  const Si = new Float64Array(nn);
  const S2r = new Float64Array(nn);
  const S2i = new Float64Array(nn);
  for (let y = 0; y < sat.h; y++)
    for (let x = 0; x < sat.w; x++) {
      const v = satF.data[y * sat.w + x];
      Sr[y * n + x] = v;
      S2r[y * n + x] = v * v;
    }
  fft2(Sr, Si, n);
  fft2(S2r, S2i, n);

  const kMin = o.minPx / Math.max(map.w, map.h);
  const kMax = 0.98 * Math.min(sat.w / map.w, sat.h / map.h);
  const scales: number[] = [];
  for (let k = kMin; k <= kMax; k *= o.step) scales.push(k);

  const Zr = new Float64Array(nn);
  const Zi = new Float64Array(nn);
  const G1r = new Float64Array(nn);
  const G1i = new Float64Array(nn);
  const G2r = new Float64Array(nn);
  const G2i = new Float64Array(nn);
  const perScale: Candidate[] = [];

  for (const [si, k] of scales.entries()) {
    if (o.aborted?.()) return [];
    o.onProgress?.(si / scales.length);
    const tp = scaledTemplate(map, mask, k, o.sigma);
    const { tw, th, SM, SMT, varT } = tp;
    if (tw > sat.w || th > sat.h || !tp.usable) continue;
    Zr.fill(0);
    Zi.fill(0);
    for (let y = 0; y < th; y++)
      for (let x = 0; x < tw; x++) {
        Zr[y * n + x] = tp.w[y * tw + x] * tp.t[y * tw + x];
        Zi[y * n + x] = tp.w[y * tw + x];
      }
    fft2(Zr, Zi, n);
    // Unpack the two real transforms F1 (weighted template), F2 (weights) from Z = F1 + i·F2,
    // then G1 = conj(F1)·S + i·conj(F2)·S and G2 = conj(F2)·S².
    for (let ky = 0; ky < n; ky++)
      for (let kx = 0; kx < n; kx++) {
        const i = ky * n + kx;
        const j = ((n - ky) % n) * n + ((n - kx) % n);
        const f1r = (Zr[i] + Zr[j]) / 2;
        const f1i = (Zi[i] - Zi[j]) / 2;
        const f2r = (Zi[i] + Zi[j]) / 2;
        const f2i = -(Zr[i] - Zr[j]) / 2;
        const sr = Sr[i];
        const sI = Si[i];
        G1r[i] = f1r * sr + f1i * sI - (f2r * sI - f2i * sr);
        G1i[i] = f1r * sI - f1i * sr + (f2r * sr + f2i * sI);
        G2r[i] = f2r * S2r[i] + f2i * S2i[i];
        G2i[i] = f2r * S2i[i] - f2i * S2r[i];
      }
    fft2(G1r, G1i, n, true); // re: Σ w·t·I, im: Σ w·I
    fft2(G2r, G2i, n, true); // re: Σ w·I²

    let best: Candidate | undefined;
    const [gx, gy] = o.inside ?? [NaN, NaN];
    for (let y = 0; y + th <= sat.h; y++) {
      if (o.inside && (gy < y || gy > y + th)) continue;
      for (let x = 0; x + tw <= sat.w; x++) {
        if (o.inside && (gx < x || gx > x + tw)) continue;
        const i = y * n + x;
        const B = G1i[i];
        const varI = G2r[i] - (B * B) / SM;
        if (varI <= 1e-6 * SM) continue;
        const ncc = (G1r[i] - (SMT * B) / SM) / Math.sqrt(varT * varI);
        if (!best || ncc > best.ncc) best = candidate(ncc, SM, k, tw, th, x, y);
      }
    }
    if (best) perScale.push(best);
  }
  return perScale.sort((p, q) => q.score - p.score);
}

function candidate(ncc: number, SM: number, k: number, w: number, h: number, x: number, y: number): Candidate {
  // Map px u ↔ template px (u + 0.5)·k − 0.5.
  const T = { a: k, b: 0, c: 0, d: k, tx: x + 0.5 * k - 0.5, ty: y + 0.5 * k - 0.5 };
  return { score: significance(ncc, SM), ncc, T, w, h, x, y };
}

/**
 * Re-check a half-resolution candidate at full resolution: scales within ±6%,
 * positions within ±LOCAL_SHIFT px of where it predicts, by direct masked NCC.
 */
function localSearch(
  satF: Gray,
  map: Gray,
  mask: Gray,
  rough: Candidate,
  sigma: number,
  inside?: [number, number],
): Candidate | undefined {
  const k0 = rough.T.a * 2;
  const cx = 2 * (rough.x + rough.w / 2);
  const cy = 2 * (rough.y + rough.h / 2);
  let best: Candidate | undefined;
  for (let f = 0.94; f <= 1.061; f *= 1.02) {
    const k = k0 * f;
    const tp = scaledTemplate(map, mask, k, sigma);
    const { tw, th, SM, SMT, varT } = tp;
    if (!tp.usable || tw > satF.w || th > satF.h) continue;
    const x0 = Math.round(cx - tw / 2);
    const y0 = Math.round(cy - th / 2);
    const score = (x: number, y: number) => {
      if (x < 0 || y < 0 || x > satF.w - tw || y > satF.h - th) return -Infinity;
      if (inside && (inside[0] < x || inside[0] > x + tw || inside[1] < y || inside[1] > y + th)) return -Infinity;
      let sWTI = 0;
      let sWI = 0;
      let sWI2 = 0;
      for (let ty = 0; ty < th; ty++) {
        const row = (y + ty) * satF.w + x;
        const trow = ty * tw;
        for (let tx = 0; tx < tw; tx++) {
          const w = tp.w[trow + tx];
          if (!w) continue;
          const I = satF.data[row + tx];
          const wI = w * I;
          sWTI += wI * tp.t[trow + tx];
          sWI += wI;
          sWI2 += wI * I;
        }
      }
      const varI = sWI2 - (sWI * sWI) / SM;
      return varI <= 1e-6 * SM ? -Infinity : (sWTI - (SMT * sWI) / SM) / Math.sqrt(varT * varI);
    };
    // Every other position first, then the neighbors of the best one.
    let bx = x0;
    let by = y0;
    let bs = -Infinity;
    const consider = (x: number, y: number) => {
      const v = score(x, y);
      if (v > bs) [bs, bx, by] = [v, x, y];
    };
    for (let dy = -LOCAL_SHIFT; dy <= LOCAL_SHIFT; dy += 2)
      for (let dx = -LOCAL_SHIFT; dx <= LOCAL_SHIFT; dx += 2) consider(x0 + dx, y0 + dy);
    const [gx, gy] = [bx, by];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) consider(gx + dx, gy + dy);
    if (bs > -Infinity && (!best || bs > best.ncc)) best = candidate(bs, SM, k, tw, th, bx, by);
  }
  return best;
}

/** 2×2 average: pixel i covers source pixels 2i and 2i+1. */
export function halve(src: Gray): Gray {
  const w = Math.max(1, src.w >> 1);
  const h = Math.max(1, src.h >> 1);
  const out = gray(w, h);
  const d = src.data;
  for (let y = 0; y < h; y++) {
    const r0 = 2 * y * src.w;
    const r1 = Math.min(2 * y + 1, src.h - 1) * src.w;
    for (let x = 0; x < w; x++) {
      const c0 = 2 * x;
      const c1 = Math.min(2 * x + 1, src.w - 1);
      out.data[y * w + x] = (d[r0 + c0] + d[r0 + c1] + d[r1 + c0] + d[r1 + c1]) / 4;
    }
  }
  return out;
}

// ---------- refinement ----------

interface Fit {
  T: Affine;
  inliers: number;
  matches: number;
  medianErrorPx: number;
  spread: number;
}

interface Match {
  u: number;
  v: number;
  x: number;
  y: number;
}

/**
 * Warp the map into the level by T, match a grid of patches within ±radius px,
 * and fit the app's model (rotation, width/height scale, shift) to them with RANSAC.
 */
function refineLevel(
  satF: Gray,
  map: Gray,
  mask: Gray,
  T: Affine,
  o: { radius: number; patch: number; step: number; threshold: number },
): Fit | undefined {
  const [lo, hi] = footprint(T, map.w - 1, map.h - 1, 0);
  // Even origin, so the half-resolution grids line up with the level's.
  const bx = Math.max(0, Math.floor(lo[0] / 2) * 2);
  const by = Math.max(0, Math.floor(lo[1] / 2) * 2);
  const bw = Math.min(satF.w, Math.ceil(hi[0]) + 1) - bx;
  const bh = Math.min(satF.h, Math.ceil(hi[1]) + 1) - by;
  if (bw < o.patch || bh < o.patch) return undefined;

  // Warp map gray + weights into the level's footprint box.
  const Ti = invertT(T);
  const warped = gray(bw, bh);
  const wgt = gray(bw, bh);
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      const [u, v] = applyT(Ti, x + bx, y + by);
      const i = y * bw + x;
      if (u < 0 || v < 0 || u > map.w - 1 || v > map.h - 1) {
        warped.data[i] = 128;
        continue;
      }
      warped.data[i] = bilinear(map, u, v);
      wgt.data[i] = Math.min(1, Math.max(0, (bilinear(mask, u, v) - 0.5) * 2));
    }
  const wf = lcn(warped, 8);
  // Half resolution for the wide search (box origin is even, so halves line up).
  const wf2 = halve(wf);
  const wgt2 = halve(wgt);
  const satF2 = halved(satF);

  const P = o.patch;
  const R2 = Math.ceil(o.radius / 2);
  const matches: Match[] = [];
  for (let py = 0; py + P <= bh; py += o.step)
    for (let px = 0; px + P <= bw; px += o.step) {
      const sx0 = bx + px;
      const sy0 = by + py;
      // 1. Wide search at half resolution: a clear peak, away from the window edge.
      const t2 = patchTemplate(wf2, wgt2, px / 2, py / 2, P / 2);
      if (!t2) continue;
      const coarse = scanPatch(satF2, t2, sx0 / 2, sy0 / 2, 0, 0, R2);
      if (!coarse || coarse.best < 0.3 || Math.abs(coarse.dx) === R2 || Math.abs(coarse.dy) === R2) continue;
      if (coarse.secondBest(1) > 0.9 * coarse.best) continue;
      // 2. Exact offset at full resolution, around twice the half-res one.
      const t = patchTemplate(wf, wgt, px, py, P);
      if (!t) continue;
      const fine = scanPatch(satF, t, sx0, sy0, 2 * coarse.dx, 2 * coarse.dy, FINE_WINDOW);
      if (!fine || fine.best < 0.3) continue;
      if (Math.abs(fine.dx - 2 * coarse.dx) === FINE_WINDOW || Math.abs(fine.dy - 2 * coarse.dy) === FINE_WINDOW) continue;
      const subX = parabola(fine.at(fine.dx - 1, fine.dy), fine.best, fine.at(fine.dx + 1, fine.dy));
      const subY = parabola(fine.at(fine.dx, fine.dy - 1), fine.best, fine.at(fine.dx, fine.dy + 1));
      const cx = sx0 + (P - 1) / 2;
      const cy = sy0 + (P - 1) / 2;
      const [u, v] = applyT(Ti, cx, cy);
      matches.push({ u, v, x: cx + fine.dx + subX, y: cy + fine.dy + subY });
    }

  if (matches.length < 3) return undefined;
  const fit = ransacFit(matches, o.threshold);
  if (!fit) return undefined;
  const inl = matches.filter((_, i) => fit.inliers[i]);
  const errors = inl.map((m) => Math.hypot(...sub(applyT(fit.T, m.u, m.v), [m.x, m.y]))).sort((p, q) => p - q);
  const us = inl.map((m) => m.u);
  const vs = inl.map((m) => m.v);
  const spread = Math.min(
    (Math.max(...us) - Math.min(...us)) / map.w,
    (Math.max(...vs) - Math.min(...vs)) / map.h,
  );
  return {
    T: fit.T,
    inliers: inl.length,
    matches: matches.length,
    medianErrorPx: errors[Math.floor(errors.length / 2)],
    spread,
  };
}

interface PatchTemplate {
  /** Weighted, zero-mean template values. */
  t: Float32Array;
  w: Float32Array;
  P: number;
  sumW: number;
  varT: number;
}

/** A P×P patch of the warped map, or undefined if mostly masked or featureless. */
function patchTemplate(wf: Gray, wgt: Gray, px: number, py: number, P: number): PatchTemplate | undefined {
  const t = new Float32Array(P * P);
  const w = new Float32Array(P * P);
  let sumW = 0;
  let sumWT = 0;
  for (let y = 0; y < P; y++)
    for (let x = 0; x < P; x++) {
      const i = (py + y) * wf.w + px + x;
      w[y * P + x] = wgt.data[i];
      t[y * P + x] = wf.data[i];
      sumW += wgt.data[i];
      sumWT += wgt.data[i] * wf.data[i];
    }
  if (sumW < 0.6 * P * P) return undefined;
  const mean = sumWT / sumW;
  let varT = 0;
  for (let i = 0; i < P * P; i++) {
    const d = t[i] - mean;
    varT += w[i] * d * d;
    t[i] = d * w[i];
  }
  if (varT / sumW < 0.1) return undefined;
  return { t, w, P, sumW, varT };
}

/** Masked NCC of a patch over offsets (cx ± R, cy ± R) from (sx0, sy0) in the imagery. */
function scanPatch(sat: Gray, tp: PatchTemplate, sx0: number, sy0: number, cx: number, cy: number, R: number) {
  const { t, w, P, sumW, varT } = tp;
  const side = 2 * R + 1;
  const scores = new Float32Array(side * side).fill(-Infinity);
  let best = -Infinity;
  let bdx = 0;
  let bdy = 0;
  for (let dy = cy - R; dy <= cy + R; dy++) {
    const sy = sy0 + dy;
    if (sy < 0 || sy + P > sat.h) continue;
    for (let dx = cx - R; dx <= cx + R; dx++) {
      const sx = sx0 + dx;
      if (sx < 0 || sx + P > sat.w) continue;
      let sTI = 0;
      let sI = 0;
      let sI2 = 0;
      for (let y = 0; y < P; y++) {
        const row = (sy + y) * sat.w + sx;
        const trow = y * P;
        for (let x = 0; x < P; x++) {
          const I = sat.data[row + x];
          const wI = w[trow + x] * I;
          sTI += t[trow + x] * I;
          sI += wI;
          sI2 += wI * I;
        }
      }
      const varI = sI2 - (sI * sI) / sumW;
      if (varI <= 1e-6) continue;
      const s = sTI / Math.sqrt(varT * varI);
      scores[(dy - cy + R) * side + dx - cx + R] = s;
      if (s > best) {
        best = s;
        bdx = dx;
        bdy = dy;
      }
    }
  }
  if (best === -Infinity) return undefined;
  const at = (dx: number, dy: number) =>
    Math.abs(dx - cx) > R || Math.abs(dy - cy) > R ? -Infinity : scores[(dy - cy + R) * side + dx - cx + R];
  /** Best score farther than `gap` px from the peak (to reject ambiguous matches). */
  const secondBest = (gap: number) => {
    let second = -Infinity;
    for (let dy = cy - R; dy <= cy + R; dy++)
      for (let dx = cx - R; dx <= cx + R; dx++)
        if (Math.max(Math.abs(dx - bdx), Math.abs(dy - bdy)) > gap) second = Math.max(second, at(dx, dy));
    return second;
  };
  return { best, dx: bdx, dy: bdy, at, secondBest };
}

const shares = new WeakMap<Gray, number>();
/** Mean weight of a mask. */
function usableShare(mask: Gray) {
  let v = shares.get(mask);
  if (v === undefined) {
    v = 0;
    for (let i = 0; i < mask.data.length; i++) v += mask.data[i];
    shares.set(mask, (v /= mask.data.length));
  }
  return v;
}

const pyramids = new WeakMap<Gray, Gray[]>();
function fromPyramid(g: Gray, targetW: number): Gray {
  let levels = pyramids.get(g);
  if (!levels) {
    levels = [g];
    while (levels[levels.length - 1].w >= 64) levels.push(halve(levels[levels.length - 1]));
    pyramids.set(g, levels);
  }
  let pick = g;
  for (const level of levels) if (level.w >= 2 * targetW) pick = level;
  return pick;
}

const halfCache = new WeakMap<Gray, Gray>();
function halved(g: Gray) {
  let h = halfCache.get(g);
  if (!h) halfCache.set(g, (h = halve(g)));
  return h;
}

function confidenceScore(f: Fit) {
  const count = 1 - Math.exp(-f.inliers / 25);
  const agreement = Math.min(1, f.inliers / f.matches / 0.4);
  const coverage = Math.min(1, f.spread / 0.6);
  return count * agreement * coverage;
}

function isConfident(f: Fit) {
  return f.inliers >= 8 && f.inliers >= 0.2 * f.matches && f.spread >= 0.35;
}

const sub = (p: [number, number], q: [number, number]): [number, number] => [p[0] - q[0], p[1] - q[1]];

function parabola(l: number, c: number, r: number) {
  if (!Number.isFinite(l) || !Number.isFinite(r)) return 0;
  const d = l - 2 * c + r;
  return d < 0 ? Math.max(-0.5, Math.min(0.5, (l - r) / (2 * d))) : 0;
}

function bilinear(g: Gray, u: number, v: number) {
  const x0 = Math.min(g.w - 2, Math.max(0, Math.floor(u)));
  const y0 = Math.min(g.h - 2, Math.max(0, Math.floor(v)));
  const fx = u - x0;
  const fy = v - y0;
  const i = y0 * g.w + x0;
  const d = g.data;
  return (
    (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + g.w] * (1 - fx) + d[i + g.w + 1] * fx) * fy
  );
}

/** Exact affine through three matches. */
function affine3(p: Match, q: Match, r: Match): Affine | undefined {
  const det = (q.u - p.u) * (r.v - p.v) - (r.u - p.u) * (q.v - p.v);
  if (Math.abs(det) < 1e-6) return undefined;
  // Solve [x] = [a b tx]·[u v 1] for each output axis via Cramer's rule on differences.
  const du1 = q.u - p.u, dv1 = q.v - p.v, du2 = r.u - p.u, dv2 = r.v - p.v;
  const solve = (d1: number, d2: number) => [(d1 * dv2 - d2 * dv1) / det, (du1 * d2 - du2 * d1) / det];
  const [a, b] = solve(q.x - p.x, r.x - p.x);
  const [c, d] = solve(q.y - p.y, r.y - p.y);
  return { a, b, c, d, tx: p.x - a * p.u - b * p.v, ty: p.y - c * p.u - d * p.v };
}

/**
 * Least-squares fit of the app's model (rotation, width/height scale, shift).
 * Linear for a fixed angle, so the angle is found by golden-section search.
 */
function fitRotScale(ms: Match[], theta0: number): Affine | undefined {
  if (ms.length < 3) return undefined;
  const solveAt = (theta: number) => {
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    // Unknowns p = [sx, sy, tx, ty]; rows: x = cos·u·sx − sin·v·sy + tx, y = sin·u·sx + cos·v·sy + ty.
    const N = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const rhs = [0, 0, 0, 0];
    const add = (row: number[], val: number) => {
      for (let i = 0; i < 4; i++) {
        rhs[i] += row[i] * val;
        for (let j = 0; j < 4; j++) N[i * 4 + j] += row[i] * row[j];
      }
    };
    for (const m of ms) {
      add([cos * m.u, -sin * m.v, 1, 0], m.x);
      add([sin * m.u, cos * m.v, 0, 1], m.y);
    }
    const p = solve4(N, rhs);
    if (!p) return undefined;
    const T = rotScale(theta, p[0], p[1], p[2], p[3]);
    let sse = 0;
    for (const m of ms) {
      const [x, y] = applyT(T, m.u, m.v);
      sse += (x - m.x) ** 2 + (y - m.y) ** 2;
    }
    return { T, sse };
  };
  const span = (5 * Math.PI) / 180;
  let lo = theta0 - span;
  let hi = theta0 + span;
  const g = (Math.sqrt(5) - 1) / 2;
  const cost = (t: number) => solveAt(t)?.sse ?? Infinity;
  let x1 = hi - g * (hi - lo);
  let x2 = lo + g * (hi - lo);
  let f1 = cost(x1);
  let f2 = cost(x2);
  for (let i = 0; i < 40; i++) {
    if (f1 < f2) {
      hi = x2; x2 = x1; f2 = f1; x1 = hi - g * (hi - lo); f1 = cost(x1);
    } else {
      lo = x1; x1 = x2; f1 = f2; x2 = lo + g * (hi - lo); f2 = cost(x2);
    }
  }
  return solveAt((lo + hi) / 2)?.T;
}

/** Gaussian elimination with partial pivoting for a 4×4 system. */
function solve4(N: number[], b: number[]): number[] | undefined {
  const A = [0, 1, 2, 3].map((i) => [...N.slice(i * 4, i * 4 + 4), b[i]]);
  for (let col = 0; col < 4; col++) {
    let piv = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return undefined;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let k = col; k < 5; k++) A[r][k] -= f * A[col][k];
    }
  }
  return A.map((row, i) => row[4] / row[i]);
}

/** RANSAC over 3-point affines for consensus, then the rotScale fit on the inliers. */
function ransacFit(ms: Match[], threshold: number) {
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  const pick = () => ms[Math.floor(rand() * ms.length)];
  const t2 = threshold * threshold;
  const fits = (T: Affine, m: Match) => {
    const dx = T.a * m.u + T.b * m.v + T.tx - m.x;
    const dy = T.c * m.u + T.d * m.v + T.ty - m.y;
    return dx * dx + dy * dy < t2;
  };
  // Hot loop (thousands of samples): count without allocating.
  const countInliers = (T: Affine) => {
    let n = 0;
    for (const m of ms) if (fits(T, m)) n++;
    return n;
  };
  const inliersOf = (T: Affine) => ms.map((m) => fits(T, m));
  let bestCount = 0;
  let bestT: Affine | undefined;
  for (let it = 0; it < 4000; it++) {
    const T = affine3(pick(), pick(), pick());
    if (!T) continue;
    // Reject wildly sheared or flipped samples early.
    const { sx, sy } = decompose(T);
    if (T.a * T.d - T.b * T.c <= 0 || sx / sy > 1.5 || sy / sx > 1.5) continue;
    const count = countInliers(T);
    if (count > bestCount) {
      bestCount = count;
      bestT = T;
    }
  }
  if (!bestT || bestCount < 4) return undefined;
  let T = bestT;
  let inliers = inliersOf(T);
  for (let k = 0; k < 3; k++) {
    const next = fitRotScale(ms.filter((_, i) => inliers[i]), decompose(T).theta);
    if (!next) break;
    T = next;
    inliers = inliersOf(T);
  }
  return inliers.filter(Boolean).length >= 4 ? { T, inliers } : undefined;
}
