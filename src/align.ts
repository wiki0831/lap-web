// Auto-align: register a trail map that is drawn over aerial imagery against
// Esri World Imagery. Pure computation on grayscale grids (no DOM), so it runs
// in a worker and can be tested in Node. Imagery is fetched by the caller.
//
// 1. Coarse: masked normalized cross-correlation (FFT) of the whole map over
//    imagery at ~25 m/px, across ~60 scales, assuming north-up and (if the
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
  fetchMosaic: (z: number, minW15: [number, number], maxW15: [number, number]) => Promise<Mosaic>;
  onProgress?: (stage: string, fraction: number) => void;
  /** Cancellation check, called between steps. */
  aborted?: () => boolean;
  /** Diagnostics (timings, match counts). */
  log?: (message: string) => void;
}

const W15_SIZE = 256 * 2 ** 15;
const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6_378_137;
const COARSE_ZOOM = 14;
const FINE_ZOOM = 15;
const COARSE_GRID = 512; // FFT size
const SCALE_STEP = 1.05;
const MIN_TEMPLATE_PX = 32;
const CANDIDATES = 3;

// ---------- public entry ----------

export async function align(input: AlignInput): Promise<AlignResult | undefined> {
  const { map, mask, onProgress } = input;
  const check = () => {
    if (input.aborted?.()) throw new DOMException('Aborted', 'AbortError');
  };
  const lat = w15ToLngLat(input.center[0], input.center[1]).lat;
  const groundPerW15 = groundMetersPerW15(lat);
  const filled = fillMasked(map, mask, 6);

  // ---- coarse ----
  onProgress?.('Loading imagery…', 0);
  const r = input.radiusM / groundPerW15;
  const [cx, cy] = input.center;
  const coarseMosaic = await input.fetchMosaic(COARSE_ZOOM, [cx - r, cy - r], [cx + r, cy + r]);
  check();
  const f = Math.min(1, COARSE_GRID / Math.max(coarseMosaic.gray.w, coarseMosaic.gray.h));
  const coarse = levelFrom(coarseMosaic, f);
  const coarseMpp = coarse.w15PerPx * groundPerW15;
  onProgress?.('Searching…', 0.15);
  const inside = input.inside && coarse.fromW15(input.inside[0], input.inside[1]);
  let t0 = performance.now();
  const lap = (what: string) => {
    input.log?.(`${what}: ${Math.round(performance.now() - t0)} ms`);
    t0 = performance.now();
  };
  const found = coarseSearch(coarse.gray, filled, mask, {
    sigma: 128 / coarseMpp,
    inside,
    onProgress: (p) => onProgress?.('Searching…', 0.15 + 0.35 * p),
    aborted: input.aborted,
  });
  check();
  lap(`coarse ${coarse.gray.w}x${coarse.gray.h} @${coarseMpp.toFixed(1)} m/px`);
  for (const c of found) input.log?.(`  candidate z=${c.score.toFixed(1)} ncc=${c.ncc.toFixed(3)} size=${c.w}x${c.h} at ${c.x},${c.y}`);
  if (!found.length) return undefined;

  // ---- refine each candidate at ~8 m/px; keep the one most patches agree with ----
  const mid = levelFrom(coarseMosaic, 1);
  const midF = lcn(mid.gray, 8);
  let best: { T: Affine; q: Fit } | undefined;
  for (const [i, c] of found.entries()) {
    onProgress?.('Refining…', 0.5 + (0.25 * i) / found.length);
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
    // Candidates come strongest first; a confident fit needn't be second-guessed.
    if (best && isConfident(best.q)) break;
  }
  if (!best) return undefined;
  let result = { T: best.T, q: best.q, mpp: mid.w15PerPx * groundPerW15 };

  // ---- final pass at ~4 m/px over the footprint ----
  const [lo, hi] = footprint(best.T, map.w, map.h, 300 / groundPerW15);
  const finePx = ((hi[0] - lo[0]) * 2 ** (FINE_ZOOM - 15) * (hi[1] - lo[1])) * 2 ** (FINE_ZOOM - 15);
  if (finePx < 3500 * 3500) {
    onProgress?.('Loading detail imagery…', 0.75);
    const fine = levelFrom(await input.fetchMosaic(FINE_ZOOM, lo, hi), 1);
    check();
    onProgress?.('Refining…', 0.9);
    const fineF = lcn(fine.gray, 8);
    let T = fine.toLevel(best.T);
    let fit: Fit | undefined;
    for (let pass = 0; pass < 2; pass++) {
      const next = refineLevel(fineF, filled, mask, T, { radius: 6, patch: 64, step: 48, threshold: 2 });
      check();
      lap(`  fine: ${next ? `${next.inliers}/${next.matches} spread=${next.spread.toFixed(2)} err=${next.medianErrorPx.toFixed(2)}px` : 'none'}`);
      if (!next) break;
      fit = next;
      T = next.T;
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
    },
  };
}

// ---------- geometry ----------

export function lngLatToW15(lng: number, lat: number): [number, number] {
  const s = Math.sin((lat * Math.PI) / 180);
  return [((lng + 180) / 360) * W15_SIZE, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W15_SIZE];
}

export function w15ToLngLat(x: number, y: number) {
  return {
    lng: (x / W15_SIZE) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / W15_SIZE))) * 180) / Math.PI,
  };
}

export function groundMetersPerW15(lat: number) {
  return (EARTH_CIRCUMFERENCE * Math.cos((lat * Math.PI) / 180)) / W15_SIZE;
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
 * Masked normalized cross-correlation (Padfield 2012) of the map over the
 * imagery for each scale, via FFT. Returns up to CANDIDATES distinct peaks.
 */
function coarseSearch(
  sat: Gray,
  map: Gray,
  mask: Gray,
  o: { sigma: number; inside?: [number, number]; onProgress?: (p: number) => void; aborted?: () => boolean },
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

  const kMin = MIN_TEMPLATE_PX / Math.max(map.w, map.h);
  const kMax = 0.98 * Math.min(sat.w / map.w, sat.h / map.h);
  const scales: number[] = [];
  for (let k = kMin; k <= kMax; k *= SCALE_STEP) scales.push(k);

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
    const tw = Math.max(1, Math.round(map.w * k));
    const th = Math.max(1, Math.round(map.h * k));
    if (tw > sat.w || th > sat.h) continue;
    const t = lcn(resample(map, tw, th), o.sigma);
    const m = resample(mask, tw, th);
    Zr.fill(0);
    Zi.fill(0);
    let SM = 0;
    let SMT = 0;
    let SMT2 = 0;
    for (let y = 0; y < th; y++)
      for (let x = 0; x < tw; x++) {
        const wgt = Math.min(1, Math.max(0, (m.data[y * tw + x] - 0.5) * 2));
        const v = t.data[y * tw + x];
        Zr[y * n + x] = wgt * v;
        Zi[y * n + x] = wgt;
        SM += wgt;
        SMT += wgt * v;
        SMT2 += wgt * v * v;
      }
    if (SM < 0.3 * tw * th) continue;
    const varT = SMT2 - (SMT * SMT) / SM;
    if (varT <= 0) continue;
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
    // Small windows correlate well by chance; rank by significance instead of raw NCC.
    const significance = (r: number) => Math.atanh(Math.min(0.999, r)) * Math.sqrt(SM);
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
        if (!best || ncc > best.ncc) {
          // Map px u ↔ template px (u + 0.5)·k − 0.5.
          const T = { a: k, b: 0, c: 0, d: k, tx: x + 0.5 * k - 0.5, ty: y + 0.5 * k - 0.5 };
          best = { score: significance(ncc), ncc, T, w: tw, h: th, x, y };
        }
      }
    }
    if (best) perScale.push(best);
  }

  perScale.sort((p, q) => q.score - p.score);
  const picked: Candidate[] = [];
  for (const c of perScale) {
    const distinct = picked.every((p) => {
      const ratio = Math.max(c.w / p.w, p.w / c.w);
      const d = Math.hypot(c.x + c.w / 2 - (p.x + p.w / 2), c.y + c.h / 2 - (p.y + p.h / 2));
      return ratio > 1.15 || d > 0.25 * Math.max(p.w, p.h);
    });
    if (distinct) picked.push(c);
    if (picked.length === CANDIDATES) break;
  }
  return picked;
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
 * and fit a similarity to the matches with RANSAC.
 */
function refineLevel(
  satF: Gray,
  map: Gray,
  mask: Gray,
  T: Affine,
  o: { radius: number; patch: number; step: number; threshold: number },
): Fit | undefined {
  const [lo, hi] = footprint(T, map.w - 1, map.h - 1, 0);
  const bx = Math.max(0, Math.floor(lo[0]));
  const by = Math.max(0, Math.floor(lo[1]));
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

  const P = o.patch;
  const R = o.radius;
  const matches: Match[] = [];
  const tpl = new Float32Array(P * P);
  const wts = new Float32Array(P * P);
  const scores = new Float32Array((2 * R + 1) * (2 * R + 1));
  for (let py = 0; py + P <= bh; py += o.step)
    for (let px = 0; px + P <= bw; px += o.step) {
      let sumW = 0;
      let sumWT = 0;
      for (let y = 0; y < P; y++)
        for (let x = 0; x < P; x++) {
          const i = (py + y) * bw + px + x;
          wts[y * P + x] = wgt.data[i];
          tpl[y * P + x] = wf.data[i];
          sumW += wgt.data[i];
          sumWT += wgt.data[i] * wf.data[i];
        }
      if (sumW < 0.6 * P * P) continue;
      const meanT = sumWT / sumW;
      let varT = 0;
      for (let i = 0; i < P * P; i++) {
        tpl[i] = (tpl[i] - meanT) * wts[i]; // pre-weighted, zero-mean
        varT += tpl[i] * (tpl[i] / Math.max(wts[i], 1e-6)) * (wts[i] > 0 ? 1 : 0);
      }
      if (varT / sumW < 0.1) continue;

      const sx0 = bx + px;
      const sy0 = by + py;
      let best = -Infinity;
      let bdx = 0;
      let bdy = 0;
      scores.fill(-Infinity);
      for (let dy = -R; dy <= R; dy++) {
        const sy = sy0 + dy;
        if (sy < 0 || sy + P > satF.h) continue;
        for (let dx = -R; dx <= R; dx++) {
          const sx = sx0 + dx;
          if (sx < 0 || sx + P > satF.w) continue;
          let sTI = 0;
          let sI = 0;
          let sI2 = 0;
          for (let y = 0; y < P; y++) {
            const row = (sy + y) * satF.w + sx;
            const trow = y * P;
            for (let x = 0; x < P; x++) {
              const I = satF.data[row + x];
              const w = wts[trow + x];
              sTI += tpl[trow + x] * I;
              sI += w * I;
              sI2 += w * I * I;
            }
          }
          const varI = sI2 - (sI * sI) / sumW;
          if (varI <= 1e-6) continue;
          const s = sTI / Math.sqrt(varT * varI);
          scores[(dy + R) * (2 * R + 1) + dx + R] = s;
          if (s > best) {
            best = s;
            bdx = dx;
            bdy = dy;
          }
        }
      }
      // A clear, interior peak only.
      if (best < 0.3 || Math.abs(bdx) === R || Math.abs(bdy) === R) continue;
      let second = -Infinity;
      for (let dy = -R; dy <= R; dy++)
        for (let dx = -R; dx <= R; dx++)
          if (Math.max(Math.abs(dx - bdx), Math.abs(dy - bdy)) > 2)
            second = Math.max(second, scores[(dy + R) * (2 * R + 1) + dx + R]);
      if (second > 0.9 * best) continue;
      const at = (dx: number, dy: number) => scores[(dy + R) * (2 * R + 1) + dx + R];
      const subX = parabola(at(bdx - 1, bdy), best, at(bdx + 1, bdy));
      const subY = parabola(at(bdx, bdy - 1), best, at(bdx, bdy + 1));
      const cx = sx0 + (P - 1) / 2;
      const cy = sy0 + (P - 1) / 2;
      const [u, v] = applyT(Ti, cx, cy);
      matches.push({ u, v, x: cx + bdx + subX, y: cy + bdy + subY });
    }

  if (matches.length < 3) return undefined;
  const fit = ransacFit(matches, o.threshold, decompose(T).theta);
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
function ransacFit(ms: Match[], threshold: number, theta0: number) {
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  const pick = () => ms[Math.floor(rand() * ms.length)];
  const inliersOf = (T: Affine) =>
    ms.map((m) => {
      const [x, y] = applyT(T, m.u, m.v);
      return Math.hypot(x - m.x, y - m.y) < threshold;
    });
  let bestCount = 0;
  let bestT: Affine | undefined;
  for (let it = 0; it < 4000; it++) {
    const T = affine3(pick(), pick(), pick());
    if (!T) continue;
    // Reject wildly sheared or flipped samples early.
    const { sx, sy } = decompose(T);
    if (T.a * T.d - T.b * T.c <= 0 || sx / sy > 1.5 || sy / sx > 1.5) continue;
    const count = inliersOf(T).filter(Boolean).length;
    if (count > bestCount) {
      bestCount = count;
      bestT = T;
    }
  }
  if (!bestT || bestCount < 4) return undefined;
  let T: Affine | undefined = bestT;
  let inliers = inliersOf(T);
  for (let k = 0; k < 3; k++) {
    const next = fitRotScale(ms.filter((_, i) => inliers[i]), decompose(T).theta ?? theta0);
    if (!next) break;
    T = next;
    inliers = inliersOf(T);
  }
  return inliers.filter(Boolean).length >= 4 ? { T, inliers } : undefined;
}
