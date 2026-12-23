/**
 * Local decorrelation stretch for the RGB preview.
 *
 * Preview colours are stretched once for the whole globe, so any one landscape
 * uses a sliver of the range and its three channels move together. This spreads
 * them out again relative to their surroundings: each pixel is centred on the
 * local mean, multiplied by the inverse square root of the local covariance (so
 * the channels become independent), and scaled to a common spread.
 *
 * The statistics are taken at the nodes of a grid fixed to the globe and
 * interpolated between them. A pixel's colour therefore does not depend on
 * which tile it is drawn in, and there are no seams.
 */

/** A rectangle of RGBA pixels at `(row, col)` in a pyramid level. */
export interface RgbaWindow {
  data: Uint8Array;
  row: number;
  col: number;
  height: number;
  width: number;
}

/** Spread, in 8-bit levels, that each decorrelated channel is scaled to. */
const TARGET_SD = 50;
/** Spread below which variation is treated as noise; limits the gain. */
const NOISE_SD = 9;
/** How far varied ground is moved from its own mean colour towards mid-grey. */
const RECENTRE = 0.7;
/** Statistics per grid node: mean (3), transform `xx xy xz yy yz zz` (6), new mean (3). */
export const STATS = 12;
/** Those, and the node's weight. */
const NODE = STATS + 1;

/** Zooms over which the stretch fades in: none at the first, full at the last. */
const FADE_IN: [number, number] = [5, 11];

/** How much of the requested contrast to apply at tile zoom `z`. */
export function contrastAtZoom(contrast: number, z: number): number {
  const t = (z - FADE_IN[0]) / (FADE_IN[1] - FADE_IN[0]);
  return Math.max(0, Math.min(1, contrast)) * Math.max(0, Math.min(1, t));
}

/**
 * `TARGET_SD * (C + NOISE_SD² I)^(-1/2)` for a symmetric 3×3 matrix, both given
 * as `xx xy xz yy yz zz`.
 *
 * @remarks
 * The symmetric root, unlike a projection onto principal components, varies
 * smoothly with `C` and keeps each channel closest to its original hue.
 */
export function whiten(c: ArrayLike<number>): number[] {
  const a = [[c[0], c[1], c[2]], [c[1], c[3], c[4]], [c[2], c[4], c[5]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  // Cyclic Jacobi; a 3×3 converges in a few sweeps.
  for (let sweep = 0; sweep < 8; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-9) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.hypot(theta, 1));
      const cos = 1 / Math.hypot(t, 1), sin = t * cos;
      for (let k = 0; k < 3; k++) {
        const x = a[k][p], y = a[k][q];
        a[k][p] = cos * x - sin * y; a[k][q] = sin * x + cos * y;
      }
      for (let k = 0; k < 3; k++) {
        const x = a[p][k], y = a[q][k];
        a[p][k] = cos * x - sin * y; a[q][k] = sin * x + cos * y;
      }
      for (let k = 0; k < 3; k++) {
        const x = v[k][p], y = v[k][q];
        v[k][p] = cos * x - sin * y; v[k][q] = sin * x + cos * y;
      }
    }
  }
  const gain = [0, 1, 2].map(i =>
    TARGET_SD / Math.sqrt(Math.max(0, a[i][i]) + NOISE_SD * NOISE_SD));
  const at = (i: number, j: number) =>
    gain[0] * v[i][0] * v[j][0] + gain[1] * v[i][1] * v[j][1] + gain[2] * v[i][2] * v[j][2];
  return [at(0, 0), at(0, 1), at(0, 2), at(1, 1), at(1, 2), at(2, 2)];
}

/** Local colour statistics at the nodes of a globally anchored grid. */
export class ContrastField {
  private readonly nodes: Float64Array;

  /**
   * @param win - Pixels of a coarse level, reaching `spacing` beyond the nodes.
   * @param spacing - Distance between nodes, in pixels of that level.
   * @param row0 - First node row; node `n` is at pixel `n * spacing`.
   * @param col0 - First node column.
   * @param rows - Number of node rows.
   * @param cols - Number of node columns.
   */
  constructor(
    win: RgbaWindow, readonly spacing: number,
    readonly row0: number, readonly col0: number,
    readonly rows: number, readonly cols: number,
  ) {
    this.nodes = new Float64Array(rows * cols * NODE);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        this.nodes.set(this.measure(win, r + row0, c + col0), (r * cols + c) * NODE);
      }
    }
  }

  /** Statistics around one node, weighted by a tent `spacing` in radius. */
  private measure(win: RgbaWindow, r: number, c: number): number[] {
    const { data, height, width } = win;
    const s = this.spacing;
    const cy = r * s - win.row, cx = c * s - win.col;
    let n = 0, x = 0, y = 0, z = 0, xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
    const y1 = Math.min(height - 1, Math.floor(cy + s)), x1 = Math.min(width - 1, Math.floor(cx + s));
    for (let i = Math.max(0, Math.ceil(cy - s)); i <= y1; i++) {
      const wy = 1 - Math.abs(i + 0.5 - cy) / s;
      if (wy <= 0) continue;
      for (let j = Math.max(0, Math.ceil(cx - s)); j <= x1; j++) {
        const o = (i * width + j) * 4;
        const w = wy * (1 - Math.abs(j + 0.5 - cx) / s) * data[o + 3] / 255;
        if (w <= 0) continue;
        const R = data[o], G = data[o + 1], B = data[o + 2];
        n += w; x += w * R; y += w * G; z += w * B;
        xx += w * R * R; xy += w * R * G; xz += w * R * B;
        yy += w * G * G; yz += w * G * B; zz += w * B * B;
      }
    }
    if (n < 1e-6) return new Array(NODE).fill(0);
    x /= n; y /= n; z /= n;
    const cov = [
      xx / n - x * x, xy / n - x * y, xz / n - x * z,
      yy / n - y * y, yz / n - y * z, zz / n - z * z,
    ];
    // Recentring makes room for the wider spread. Flat ground, such as open
    // sea, has none to make room for and keeps its colour.
    const variance = Math.max(0, cov[0] + cov[3] + cov[5]) / 3;
    const shift = RECENTRE * variance / (variance + NOISE_SD * NOISE_SD);
    const recentre = (v: number) => v + (128 - v) * shift;
    // Nodes with little data near them give way to their neighbours.
    return [x, y, z, ...whiten(cov), recentre(x), recentre(y), recentre(z), n / (s * s)];
  }

  /** Interpolate the statistics at a pixel; returns `false` if there are none. */
  sample(row: number, col: number, out: Float64Array): boolean {
    const clamp = (v: number, hi: number) => Math.max(0, Math.min(hi, v));
    const fr = clamp(row / this.spacing - this.row0, this.rows - 1);
    const fc = clamp(col / this.spacing - this.col0, this.cols - 1);
    const r = Math.min(Math.floor(fr), Math.max(0, this.rows - 2));
    const c = Math.min(Math.floor(fc), Math.max(0, this.cols - 2));
    out.fill(0);
    let total = 0;
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 2; j++) {
        const w0 = (i ? fr - r : 1 - fr + r) * (j ? fc - c : 1 - fc + c);
        if (w0 <= 0) continue;
        const o = ((r + i) * this.cols + c + j) * NODE;
        const w = w0 * this.nodes[o + STATS];
        total += w;
        for (let k = 0; k < STATS; k++) out[k] += w * this.nodes[o + k];
      }
    }
    if (total <= 0) return false;
    for (let k = 0; k < STATS; k++) out[k] /= total;
    return true;
  }
}

/**
 * Stretch one RGBA pixel in place.
 *
 * @param stats - As filled in by {@link ContrastField.sample}.
 * @param strength - 0 leaves the colour alone, 1 replaces it.
 */
export function stretchPixel(
  px: Uint8ClampedArray, o: number, stats: Float64Array, strength: number,
): void {
  const x = px[o] - stats[0], y = px[o + 1] - stats[1], z = px[o + 2] - stats[2];
  const mix = (from: number, to: number) => from + (to - from) * strength;
  px[o] = mix(px[o], stats[9] + stats[3] * x + stats[4] * y + stats[5] * z);
  px[o + 1] = mix(px[o + 1], stats[10] + stats[4] * x + stats[6] * y + stats[7] * z);
  px[o + 2] = mix(px[o + 2], stats[11] + stats[5] * x + stats[7] * y + stats[8] * z);
}
