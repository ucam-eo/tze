import type { EmbeddingRegion } from '@ucam-eo/tessera';

/** Value range mapped to black and full brightness, for one channel. */
export type Stretch = [min: number, max: number];

/**
 * Colour ranges for the leading bands of TESSERA v2.
 *
 * @remarks
 * Preview chunks arrive one at a time, and stretching each to its own range
 * would leave a seam at every edge. The model normalises its output, so these
 * bands keep to much the same range everywhere: these cover the 2nd to 98th
 * percentiles of most of eight sampled scenes, from rainforest to desert.
 */
const V2_STRETCH: Stretch[] = [[-2.7, 2.7], [-2.8, 1.6], [-0.3, 3.5], [-3.5, 3]];

/** Fixed colour ranges for three bands, or `null` if none are known. */
export function fixedStretch(
  model: string | undefined,
  bands: [number, number, number],
): [Stretch, Stretch, Stretch] | null {
  if (!model || !/TESSERA-V-2\.0/i.test(model)) return null;
  const ranges = bands.map(b => V2_STRETCH[b]);
  return ranges.every(Boolean) ? ranges as [Stretch, Stretch, Stretch] : null;
}

/** Each band's range over the valid pixels, or `null` if there are none. */
function measureStretch(
  emb: Float32Array, nBands: number, bands: [number, number, number],
): [Stretch, Stretch, Stretch] | null {
  const out = bands.map((): Stretch => [Infinity, -Infinity]);
  for (let off = 0; off < emb.length; off += nBands) {
    if (isNaN(emb[off])) continue;
    for (let c = 0; c < 3; c++) {
      const v = emb[off + bands[c]];
      if (v < out[c][0]) out[c][0] = v;
      if (v > out[c][1]) out[c][1] = v;
    }
  }
  return isFinite(out[0][0]) ? out as [Stretch, Stretch, Stretch] : null;
}

/**
 * Render a window of dequantised embeddings to a canvas.
 *
 * @param emb - Pixel-major values, NaN where a pixel has no data.
 * @param stretch - Colour ranges; measured from the window if `null`.
 * @returns The canvas, or `null` if no pixel is valid.
 */
export function renderWindowCanvas(
  emb: Float32Array, w: number, h: number, nBands: number,
  bands: [number, number, number],
  stretch: [Stretch, Stretch, Stretch] | null,
): HTMLCanvasElement | null {
  const measured = measureStretch(emb, nBands, bands);
  if (!measured) return null;
  const ranges = stretch ?? measured;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const off = p * nBands;
    if (isNaN(emb[off])) continue;
    for (let c = 0; c < 3; c++) {
      const [min, max] = ranges[c];
      rgba[p * 4 + c] = ((emb[off + bands[c]] - min) / (max - min || 1)) * 255;
    }
    rgba[p * 4 + 3] = 255;
  }
  return rgbaToCanvas(rgba.buffer, w, h);
}

/** Create an RGBA canvas from a raw buffer. */
export function rgbaToCanvas(rgba: ArrayBuffer, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(w, h);
  img.data.set(new Uint8Array(rgba));
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Render embedding bands from a region to a single canvas.
 * Uses global min/max normalization across all loaded tiles, unless given
 * fixed colour ranges.
 *
 * @returns The rendered canvas, or null if no valid pixels.
 */
export function renderRegionCanvas(
  region: EmbeddingRegion,
  bands: [number, number, number],
  stretch: [Stretch, Stretch, Stretch] | null = null,
): HTMLCanvasElement | null {
  const [bR, bG, bB] = bands;
  const { nBands, tileW, tileH, emb, loaded, gridCols, gridRows } = region;
  const tilePixels = tileW * tileH;

  // First pass: global min/max across all loaded tiles
  let gMinR = Infinity, gMaxR = -Infinity;
  let gMinG = Infinity, gMaxG = -Infinity;
  let gMinB = Infinity, gMaxB = -Infinity;
  const nTiles = loaded.length;
  for (let t = 0; t < nTiles; t++) {
    if (!loaded[t]) continue;
    const base = t * tilePixels * nBands;
    for (let i = 0; i < tilePixels; i++) {
      const off = base + i * nBands;
      if (isNaN(emb[off])) continue;
      const vr = emb[off + bR], vg = emb[off + bG], vb = emb[off + bB];
      if (vr < gMinR) gMinR = vr; if (vr > gMaxR) gMaxR = vr;
      if (vg < gMinG) gMinG = vg; if (vg > gMaxG) gMaxG = vg;
      if (vb < gMinB) gMinB = vb; if (vb > gMaxB) gMaxB = vb;
    }
  }

  if (!isFinite(gMinR)) return null;
  if (stretch) [[gMinR, gMaxR], [gMinG, gMaxG], [gMinB, gMaxB]] = stretch;
  const rangeR = gMaxR - gMinR || 1, rangeG = gMaxG - gMinG || 1, rangeB = gMaxB - gMinB || 1;

  // Second pass: render all tiles into a single region-wide canvas
  const W = gridCols * tileW;
  const H = gridRows * tileH;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const imgData = ctx.createImageData(W, H);
  const rgba = imgData.data;

  for (let t = 0; t < nTiles; t++) {
    if (!loaded[t]) continue;
    const tileRow = Math.floor(t / gridCols);
    const tileCol = t % gridCols;
    const base = t * tilePixels * nBands;
    const pixelY0 = tileRow * tileH;
    const pixelX0 = tileCol * tileW;

    for (let py = 0; py < tileH; py++) {
      for (let px = 0; px < tileW; px++) {
        const i = py * tileW + px;
        const off = base + i * nBands;
        if (isNaN(emb[off])) continue;
        const outIdx = ((pixelY0 + py) * W + (pixelX0 + px)) * 4;
        rgba[outIdx]     = Math.max(0, Math.min(255, ((emb[off + bR] - gMinR) / rangeR) * 255));
        rgba[outIdx + 1] = Math.max(0, Math.min(255, ((emb[off + bG] - gMinG) / rangeG) * 255));
        rgba[outIdx + 2] = Math.max(0, Math.min(255, ((emb[off + bB] - gMinB) / rangeB) * 255));
        rgba[outIdx + 3] = 255;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return canvas;
}
