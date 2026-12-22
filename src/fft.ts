// In-place radix-2 complex FFT, 1D and 2D (square, power-of-two size).
// Used by auto-align for fast cross-correlation; small and dependency-free.

const twiddles = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();

function tables(n: number) {
  let t = twiddles.get(n);
  if (t) return t;
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  t = { cos, sin, rev };
  twiddles.set(n, t);
  return t;
}

/** FFT of n values at re/im[offset + k*stride]; inverse is unnormalized. */
function fft1(re: Float64Array, im: Float64Array, n: number, offset: number, stride: number, inverse: boolean) {
  const { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      const a = offset + i * stride;
      const b = offset + j * stride;
      let t = re[a]; re[a] = re[b]; re[b] = t;
      t = im[a]; im[a] = im[b]; im[b] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sign * sin[k * step];
        const a = offset + (start + k) * stride;
        const b = a + half * stride;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

/**
 * 2D FFT of an n×n complex grid (row-major), done as row passes around a
 * transpose (column passes with stride n are several times slower).
 *
 * The forward result is left TRANSPOSED (spectrum[kx][ky]); the inverse
 * expects that layout and returns the grid in normal layout, divided by n².
 * Elementwise spectrum math, including pairing k with −k, is unaffected.
 */
export function fft2(re: Float64Array, im: Float64Array, n: number, inverse = false) {
  rows(re, im, n, inverse);
  transpose(re, n);
  transpose(im, n);
  rows(re, im, n, inverse);
  // Forward: rows → transpose → rows gives the transposed spectrum. Inverse runs the
  // same sequence on it, which lands back in normal layout.
  if (inverse) {
    const s = 1 / (n * n);
    for (let i = 0; i < n * n; i++) {
      re[i] *= s;
      im[i] *= s;
    }
  }
}

function rows(re: Float64Array, im: Float64Array, n: number, inverse: boolean) {
  for (let y = 0; y < n; y++) fft1(re, im, n, y * n, 1, inverse);
}

function transpose(a: Float64Array, n: number) {
  for (let y = 0; y < n; y++)
    for (let x = y + 1; x < n; x++) {
      const i = y * n + x;
      const j = x * n + y;
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
}

export function nextPow2(n: number) {
  return 2 ** Math.ceil(Math.log2(Math.max(1, n)));
}
