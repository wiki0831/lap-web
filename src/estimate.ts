// Transformation estimation from point correspondences, independent of how they
// were found: RANSAC over 3-point affines for consensus, then a least-squares fit of
// the app's placement model (rotation, separate width/height scale, shift) on the
// inliers, and the checks that decide whether a fit can be trusted.

import { applyT, decompose, rotScale, type Affine } from './affine';
import { dist } from './math';

/** One correspondence: source image point (u, v) → target point (x, y). */
export interface Match {
  u: number;
  v: number;
  x: number;
  y: number;
}

/** A fit and the evidence for it. Errors are in target units (level px, or W15). */
export interface Fit {
  T: Affine;
  inliers: number;
  matches: number;
  medianErrorPx: number;
  /** Inlier spread: the smaller of their width and height shares of the source image. */
  spread: number;
}

/** What the UI reports about a fit. */
export interface FitQuality {
  /** Matches that agree with the fit. */
  inliers: number;
  /**
   * Median residual of the inliers after the fit, ground meters: how well the matches
   * agree with the fit, not the map's absolute accuracy on the ground.
   */
  medianErrorM: number;
  confident: boolean;
  /** 0–1: grows with agreeing matches, their share of all matches and their spread. */
  score: number;
}

/**
 * Fit the app's model to matches from a w×h source image, rejecting outliers
 * farther than `threshold` (target units) from the consensus.
 */
export function fitMatches(matches: Match[], threshold: number, w: number, h: number): Fit | undefined {
  if (matches.length < 3) return undefined;
  const fit = ransacFit(matches, threshold);
  if (!fit) return undefined;
  const inl = matches.filter((_, i) => fit.inliers[i]);
  const errors = inl.map((m) => dist(applyT(fit.T, m.u, m.v), [m.x, m.y])).sort((p, q) => p - q);
  const us = inl.map((m) => m.u);
  const vs = inl.map((m) => m.v);
  const spread = Math.min(
    (Math.max(...us) - Math.min(...us)) / w,
    (Math.max(...vs) - Math.min(...vs)) / h,
  );
  return {
    T: fit.T,
    inliers: inl.length,
    matches: matches.length,
    medianErrorPx: errors[Math.floor(errors.length / 2)],
    spread,
  };
}

function confidenceScore(f: Fit) {
  const count = 1 - Math.exp(-f.inliers / 25);
  const agreement = Math.min(1, f.inliers / f.matches / 0.4);
  const coverage = Math.min(1, f.spread / 0.6);
  return count * agreement * coverage;
}

export function isConfident(f: Fit) {
  return f.inliers >= 8 && f.inliers >= 0.2 * f.matches && f.spread >= 0.35;
}

/** A plain-words grade for a 0–1 score, for display instead of a percentage. */
export function qualityLabel(score: number): 'Excellent' | 'Good' | 'Fair' | 'Weak' {
  return score >= 0.85 ? 'Excellent' : score >= 0.6 ? 'Good' : score >= 0.35 ? 'Fair' : 'Weak';
}

/** A fit's quality for display; `metersPerUnit` converts target units to ground meters. */
export function qualityOf(f: Fit, metersPerUnit: number): FitQuality {
  return {
    inliers: f.inliers,
    medianErrorM: f.medianErrorPx * metersPerUnit,
    confident: isConfident(f),
    score: confidenceScore(f),
  };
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
