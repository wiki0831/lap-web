// Auto-align: register a trail map that is drawn over aerial imagery against that
// imagery (USGS). Pure computation on grayscale grids (no DOM), so it runs
// in a worker. Imagery is fetched by the caller.
//
// 1. Coarse: masked normalized cross-correlation (FFT) of the whole map over
//    imagery: all sizes at ~55 m/px, then the best few at ~28 m/px, assuming north-up and (if the
//    photo has GPS) that the photo was taken inside the mapped area.
// 2. Refine: the map is warped by the current fit, split into patches, and each
//    patch is matched locally. RANSAC (3-point affine) picks the consistent
//    matches, then a fit of the app's own model — move, rotate, and separate
//    width/height scale — is solved on them (estimate.ts); repeated at ~8 m/px,
//    then ~4 m/px.
//    Separate scales matter: a poster photographed at a slight angle comes out
//    ~10% stretched, and a uniform scale then fits no part of the map well.
//
// Coordinates: "W15" = global Web Mercator pixels at zoom 15 (w15.ts). Map pixels and
// level pixels use index coordinates (pixel i is centered at i).

import { applyT, compose, IDENTITY, invertT, rotScale, type Affine } from './affine';
import { fitMatches, isConfident, qualityOf, type Fit, type FitQuality, type Match } from './estimate';
import { fft2, nextPow2 } from './fft';
import { signedDeg } from './geo';
import { bilinear, dilate, gray, halve, lcn, maskedFill, resample, type Gray } from './gray';
import { dist } from './math';
import { groundMetersPerW15, w15ToLngLat } from './w15';

/** A satellite mosaic: pixel (0,0) is world pixel (ox, oy) at zoom z. */
export interface Mosaic {
  gray: Gray;
  z: number;
  ox: number;
  oy: number;
}

export interface AlignResult {
  /** Map working pixels → W15. */
  transform: Affine;
  quality: FitQuality;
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
}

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
  const lat = w15ToLngLat(input.center[0], input.center[1]).lat;
  const groundPerW15 = groundMetersPerW15(lat);
  const filled = fillMasked(map, mask, 6);

  // ---- coarse ----
  onProgress?.('Loading imagery…', 0);
  const r = input.radiusM / groundPerW15;
  const [cx, cy] = input.center;
  const coarseMosaic = await input.fetchMosaic(COARSE_ZOOM, [cx - r, cy - r], [cx + r, cy + r]);
  const f = Math.min(1, COARSE_GRID / Math.max(coarseMosaic.gray.w, coarseMosaic.gray.h));
  const coarse = levelFrom(coarseMosaic, f);
  const coarseMpp = coarse.w15PerPx * groundPerW15;
  const inside = input.inside && coarse.fromW15(input.inside[0], input.inside[1]);
  const mid = levelFrom(coarseMosaic, 1);
  const midF = lcn(mid.gray, 8);

  /** Coarse candidates with the map pre-rotated by `deg`, as map px → coarse level px. */
  const searchAt = (deg: number, progress: (p: number) => void) => {
    const turned = rotateMap(filled, mask, deg);
    const found = coarseSearch(coarse.gray, turned.map, turned.mask, { sigma: 128 / coarseMpp, inside, onProgress: progress });
    return found.map((c) => ({ ...c, T: compose(c.T, turned.T) }));
  };

  /** Refine fits (map px → W15) at ~8 m/px, strongest first; keep the one most patches agree with. */
  const refineAll = (starts: Affine[], from: number, to: number) => {
    let best: { T: Affine; q: Fit } | undefined;
    for (const [i, start] of starts.entries()) {
      onProgress?.('Refining…', from + ((to - from) * i) / starts.length);
      let T = mid.toLevel(start);
      let fit: Fit | undefined;
      for (const radius of [16, 6]) {
        fit = refineLevel(midF, filled, mask, T, { radius, patch: 64, step: 40, threshold: 2.5 });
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
    best = refineAll([input.guess], 0.15, 0.2);
    if (best && !isConfident(best.q)) best = undefined;
  }

  // 1. The expected rotation (north-up unless the overlay was turned): as fast as before.
  const prior = signedDeg(input.rotationDeg ?? 0);
  const first = best ? [] : searchAt(prior, (p) => onProgress?.('Searching…', 0.2 + 0.25 * p));
  const toW15 = (found: Candidate[]) => found.map((c) => coarse.toW15T(c.T));
  if (!best) best = refineAll(toW15(first), 0.45, 0.55);

  // 2. Not found: try other rotations, pool their candidates, refine the strongest.
  if (!best || !isConfident(best.q)) {
    const pooled = [...first];
    for (const [i, step] of ROTATION_STEPS.entries()) {
      const f0 = 0.55 + (0.15 * i) / ROTATION_STEPS.length;
      pooled.push(...searchAt(prior + step, (p) => onProgress?.('Trying other rotations…', f0 + (0.15 / ROTATION_STEPS.length) * p)));
    }
    pooled.sort((p, q) => q.score - p.score);
    const others = refineAll(toW15(pickDistinct(pooled, POOLED_CANDIDATES)), 0.7, 0.75);
    if (others && (!best || others.q.inliers > best.q.inliers)) best = others;
  }
  if (!best) return undefined;
  let result = { T: best.T, q: best.q, level: mid };

  // ---- final pass at ~4 m/px over the footprint ----
  const [lo, hi] = footprint(best.T, map.w, map.h, 300 / groundPerW15);
  const finePx = (hi[0] - lo[0]) * 2 ** (FINE_ZOOM - 15) * (hi[1] - lo[1]) * 2 ** (FINE_ZOOM - 15);
  if (finePx < 3500 * 3500) {
    onProgress?.('Loading detail imagery…', 0.75);
    const fine = levelFrom(await input.fetchMosaic(FINE_ZOOM, lo, hi), 1);
    onProgress?.('Refining…', 0.9);
    const fineF = lcn(fine.gray, 8);
    let T = fine.toLevel(best.T);
    let fit: Fit | undefined;
    for (let pass = 0; pass < 2; pass++) {
      const next = refineLevel(fineF, filled, mask, T, { radius: 6, patch: 64, step: 48, threshold: 2 });
      if (!next) break;
      const settled = cornerShift(T, next.T, map.w, map.h) < 0.5;
      fit = next;
      T = next.T;
      if (settled) break;
    }
    if (fit && isConfident(fit)) result = { T: fine.toW15T(fit.T), q: fit, level: fine };
  }

  onProgress?.('Done', 1);
  return { transform: result.T, quality: qualityOf(result.q, result.level.w15PerPx * groundPerW15) };
}

// ---------- geometry ----------

/**
 * The map (and its weights) turned `deg` clockwise onto a canvas that fits it,
 * with T: original map px → turned px. The new corners get weight 0.
 */
function rotateMap(map: Gray, mask: Gray, deg: number): { map: Gray; mask: Gray; T: Affine } {
  if (Math.abs(deg) < 1e-9) return { map, mask, T: IDENTITY };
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

/** Largest move of the map's corners between two fits, in output px. */
function cornerShift(A: Affine, B: Affine, w: number, h: number) {
  return Math.max(
    ...[[0, 0], [w, 0], [w, h], [0, h]].map(([u, v]) => dist(applyT(A, u, v), applyT(B, u, v))),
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

/** Mask values (≥ 0.5 usable) as matching weights: 0 at 0.5 and below, 1 from 1. */
const toWeight = (m: number) => Math.min(1, Math.max(0, (m - 0.5) * 2));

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
  const grown = dilate(drawn, w, h, grow);
  const out = gray(w, h);
  for (let i = 0; i < w * h; i++) out.data[i] = grown[i] ? 0 : 1;
  return out;
}

/** Replace masked pixels with nearby unmasked ones so shrinking doesn't smear lines in. */
function fillMasked(src: Gray, mask: Gray, sigma: number): Gray {
  const fill = maskedFill(src.data, mask, sigma);
  const out = gray(src.w, src.h);
  for (let i = 0; i < out.data.length; i++) out.data[i] = mask.data[i] > 0.5 ? src.data[i] : fill[i];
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
  o: { sigma: number; inside?: [number, number]; onProgress?: (p: number) => void },
): Candidate[] {
  // Half-res px i covers full-res px 2i and 2i+1, so full = 2·half + 0.5.
  const half = halve(sat);
  const rough = fftSearch(half, map, mask, {
    sigma: o.sigma / 2,
    inside: o.inside && [(o.inside[0] - 0.5) / 2, (o.inside[1] - 0.5) / 2],
    step: ROUGH_SCALE_STEP,
    minPx: MIN_TEMPLATE_PX / 2,
    onProgress: o.onProgress,
  });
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
    w[i] = toWeight(m.data[i]);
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

// ---------- refinement ----------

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
      wgt.data[i] = toWeight(bilinear(mask, u, v));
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

  return fitMatches(matches, o.threshold, map.w, map.h);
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

function parabola(l: number, c: number, r: number) {
  if (!Number.isFinite(l) || !Number.isFinite(r)) return 0;
  const d = l - 2 * c + r;
  return d < 0 ? Math.max(-0.5, Math.min(0.5, (l - r) / (2 * d))) : 0;
}
