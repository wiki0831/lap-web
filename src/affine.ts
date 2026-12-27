// 2D affine transforms, as used throughout auto-align: x = a·u + b·v + tx, y = c·u + d·v + ty.
// The app's own placement model is the rotScale subset (rotation, separate
// width/height scale, shift); see geo.ts for how that maps to a Placement.

/** x = a·u + b·v + tx,  y = c·u + d·v + ty. */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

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

/** A ∘ B: apply B, then A. */
export function compose(A: Affine, B: Affine): Affine {
  return {
    a: A.a * B.a + A.b * B.c,
    b: A.a * B.b + A.b * B.d,
    c: A.c * B.a + A.d * B.c,
    d: A.c * B.b + A.d * B.d,
    tx: A.a * B.tx + A.b * B.ty + A.tx,
    ty: A.c * B.tx + A.d * B.ty + A.ty,
  };
}

/** Rotation θ (clockwise, y down) × scale (sx along image x, sy along image y) + shift. */
export function rotScale(theta: number, sx: number, sy: number, tx: number, ty: number): Affine {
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
