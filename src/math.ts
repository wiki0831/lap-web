// Tiny numeric helpers shared across modules.

export function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

/** Distance between two points. */
export function dist(p: readonly [number, number], q: readonly [number, number]) {
  return Math.hypot(p[0] - q[0], p[1] - q[1]);
}
