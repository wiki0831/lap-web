// Grayscale float grids and the image operations auto-align is built from:
// resizing, blurring, contrast normalization, dilation and masked fills.
// Pure computation (no DOM), so it runs in workers.

export interface Gray {
  w: number;
  h: number;
  data: Float32Array;
}

export function gray(w: number, h: number): Gray {
  return { w, h, data: new Float32Array(w * h) };
}

export function rgbaToGray(rgba: Uint8ClampedArray, w: number, h: number): Gray {
  const out = gray(w, h);
  for (let i = 0; i < w * h; i++) out.data[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  return out;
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

export function bilinear(g: Gray, u: number, v: number) {
  const x0 = Math.min(g.w - 2, Math.max(0, Math.floor(u)));
  const y0 = Math.min(g.h - 2, Math.max(0, Math.floor(v)));
  const fx = u - x0;
  const fy = v - y0;
  const i = y0 * g.w + x0;
  const d = g.data;
  return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + g.w] * (1 - fx) + d[i + g.w + 1] * fx) * fy;
}

/** Gaussian blur approximated by three box blurs (clamped edges). */
export function blur(src: Gray, sigma: number): Gray {
  const r = Math.max(0, Math.round((Math.sqrt((12 * sigma * sigma) / 3 + 1) - 1) / 2));
  const a = src.data.slice();
  const b = new Float32Array(a.length);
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

/** A 0/1 grid grown by r px in every direction (separable max). */
export function dilate(bits: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r) && !m; k++) m = bits[y * w + k];
      tmp[y * w + x] = m;
    }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r) && !m; k++) m = tmp[k * w + x];
      out[y * w + x] = m;
    }
  return out;
}

/**
 * What masked-out pixels of `values` (one value per pixel) should be: the weighted
 * blur of the usable ones around them, or their overall mean far from any.
 * `den` is blur(mask, sigma), passed in when the same mask fills several channels.
 */
export function maskedFill(values: ArrayLike<number>, mask: Gray, sigma: number, den = blur(mask, sigma)): Float32Array {
  const src = gray(mask.w, mask.h);
  let sum = 0;
  let n = 0;
  for (let i = 0; i < src.data.length; i++) {
    src.data[i] = values[i] * mask.data[i];
    sum += src.data[i];
    n += mask.data[i];
  }
  const mean = n ? sum / n : 128;
  const num = blur(src, sigma);
  const out = num.data;
  for (let i = 0; i < out.length; i++) out[i] = den.data[i] > 0.02 ? out[i] / den.data[i] : mean;
  return out;
}
