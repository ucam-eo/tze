/**
 * Custom MapLibre tile protocol that serves Zarr v3 multiscale RGB stores
 * as standard raster tiles. Fixes 3D perspective rendering (unlike
 * @carbonplan/zarr-layer's CustomLayerInterface which doesn't handle pitch).
 *
 * Usage:
 *   registerZarrProtocol(maplibregl);
 *   map.addSource('preview', {
 *     type: 'raster',
 *     tiles: ['zarr://https://example.com/store.zarr/rgb/{z}/{x}/{y}'],
 *     tileSize: 256,
 *   });
 */
import * as zarr from 'zarrita';
import { withRangeCoalescing, withRequestCoalescing, withRetry } from '@ucam-eo/tessera';
import { ContrastField, STATS, contrastAtZoom, stretchPixel, type RgbaWindow } from './local-contrast.js';

function abortError(): DOMException {
  return new DOMException('Tile request aborted', 'AbortError');
}

interface PyramidLevel {
  arr: zarr.Array<zarr.DataType>;
  shape: [number, number, number]; // [lat, lon, band]
  key: string; // unique to this array, for caching its chunks
}

interface CachedPyramid {
  levels: PyramidLevel[];
}

// Cache: storeUrl/variable → opened pyramid
const pyramidCache = new Map<string, Promise<CachedPyramid>>();

async function openPyramid(storeUrl: string, variable: string): Promise<CachedPyramid> {
  // No abort signal here: the pyramid is opened once and shared by every tile,
  // so binding it to one tile's signal would let that tile's cancellation
  // poison the cached handle. Per-tile signals go to `zarr.get` instead.
  const store = await zarr.extendStore(
    new zarr.FetchStore(storeUrl),
    withRetry,
    withRequestCoalescing,
    withRangeCoalescing,
  );
  const rootLoc = zarr.root(store);
  const group = await zarr.open.v3(rootLoc, { kind: 'group' });
  const attrs = group.attrs as Record<string, unknown>;

  const ms = attrs.multiscales as { layout: { asset: string }[] } | undefined;
  if (!ms?.layout) {
    throw new Error('No multiscales metadata in store');
  }

  const levels: PyramidLevel[] = [];
  for (const entry of ms.layout) {
    const path = `${entry.asset}/${variable}`;
    const arr = await zarr.open.v3(rootLoc.resolve(path), { kind: 'array' });
    levels.push({ arr, shape: arr.shape as [number, number, number], key: `${storeUrl}/${path}` });
  }
  return { levels };
}

function getOrOpenPyramid(storeUrl: string, variable: string): Promise<CachedPyramid> {
  const key = `${storeUrl}/${variable}`;
  let p = pyramidCache.get(key);
  if (!p) {
    // Evict on failure: a cached rejection would break every later tile for
    // the lifetime of the page, turning one transient error into a dead layer.
    p = openPyramid(storeUrl, variable).catch((err) => {
      if (pyramidCache.get(key) === p) pyramidCache.delete(key);
      throw err;
    });
    pyramidCache.set(key, p);
  }
  return p;
}

/** Convert web-mercator tile {z,x,y} to WGS84 lat/lon bounds. */
function tileBounds(z: number, x: number, y: number) {
  const n = Math.PI - (2 * Math.PI * y) / (1 << z);
  const s = Math.PI - (2 * Math.PI * (y + 1)) / (1 << z);
  return {
    west: (x / (1 << z)) * 360 - 180,
    east: ((x + 1) / (1 << z)) * 360 - 180,
    north: (180 / Math.PI) * Math.atan(Math.sinh(n)),
    south: (180 / Math.PI) * Math.atan(Math.sinh(s)),
  };
}

/**
 * Index of the coarsest pyramid level with at least `pxPerTile` pixels across a
 * tile at zoom `z`, or the finest if none has.
 */
function selectLevel(levels: PyramidLevel[], z: number, pxPerTile: number): number {
  // Levels are ordered finest (0) to coarsest (N).
  for (let i = levels.length - 1; i >= 0; i--) {
    if (levels[i].shape[1] / (1 << z) >= pxPerTile) return i;
  }
  return 0;
}

/**
 * Decoded chunks, most recently used last.
 *
 * @remarks
 * A chunk spans several tiles, and the coarse ones behind the contrast
 * statistics span many. Only finished reads are kept, so that a cancelled tile
 * cannot fail another; concurrent reads are merged by the store.
 */
const chunkCache = new Map<string, Uint8Array>();
/** At 1 MB for a chunk of 512×512×4. */
const MAX_CHUNKS = 64;

async function readChunk(
  level: PyramidLevel, ci: number, cj: number, signal: AbortSignal,
): Promise<Uint8Array> {
  const key = `${level.key}/${ci}/${cj}`;
  let data = chunkCache.get(key);
  if (data) chunkCache.delete(key);
  else data = (await level.arr.getChunk([ci, cj, 0], { signal })).data as Uint8Array;
  chunkCache.set(key, data);
  if (chunkCache.size > MAX_CHUNKS) chunkCache.delete(chunkCache.keys().next().value!);
  return data;
}

/** Read rows `[r0, r1)` and columns `[c0, c1)`, clipped to the level, as RGBA. */
async function readWindow(
  level: PyramidLevel, r0: number, r1: number, c0: number, c1: number, signal: AbortSignal,
): Promise<RgbaWindow> {
  const [H, W, bands] = level.shape;
  const [ch, cw] = level.arr.chunks;
  const row = Math.max(0, r0), col = Math.max(0, c0);
  const height = Math.max(0, Math.min(H, r1) - row), width = Math.max(0, Math.min(W, c1) - col);
  const data = new Uint8Array(height * width * 4);
  if (data.length === 0) return { data, row, col, height, width };

  const reads: Promise<void>[] = [];
  for (let ci = Math.floor(row / ch); ci * ch < row + height; ci++) {
    for (let cj = Math.floor(col / cw); cj * cw < col + width; cj++) {
      reads.push(readChunk(level, ci, cj, signal).then(src => {
        const y1 = Math.min(row + height, (ci + 1) * ch), x0 = Math.max(col, cj * cw);
        const x1 = Math.min(col + width, (cj + 1) * cw);
        for (let y = Math.max(row, ci * ch); y < y1; y++) {
          let s = ((y - ci * ch) * cw + x0 - cj * cw) * bands;
          let d = ((y - row) * width + x0 - col) * 4;
          for (let x = x0; x < x1; x++, s += bands, d += 4) {
            data[d] = src[s]; data[d + 1] = src[s + 1]; data[d + 2] = src[s + 2];
            data[d + 3] = bands >= 4 ? src[s + 3] : 255;
          }
        }
      }));
    }
  }
  await Promise.all(reads);
  return { data, row, col, height, width };
}

/**
 * Sample a window at a fractional pixel position, bilinearly. Colours are
 * weighted by alpha so that empty pixels do not darken the edges of the data.
 */
function sampleBilinear(win: RgbaWindow, y: number, x: number, out: Uint8ClampedArray, o: number): void {
  const { data, height, width } = win;
  const fy = y - 0.5 - win.row, fx = x - 0.5 - win.col;
  const y0 = Math.floor(fy), x0 = Math.floor(fx);
  let r = 0, g = 0, b = 0, a = 0;
  for (let i = 0; i < 2; i++) {
    const wy = i ? fy - y0 : 1 - fy + y0;
    const yy = Math.max(0, Math.min(height - 1, y0 + i));
    for (let j = 0; j < 2; j++) {
      const xx = Math.max(0, Math.min(width - 1, x0 + j));
      const s = (yy * width + xx) * 4;
      const w = wy * (j ? fx - x0 : 1 - fx + x0) * data[s + 3];
      r += w * data[s]; g += w * data[s + 1]; b += w * data[s + 2]; a += w;
    }
  }
  if (a <= 0) return;
  out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; out[o + 3] = a;
}

const TILE_SIZE = 256;

/** Least detail to take contrast statistics from, in pixels across a tile. */
const STATS_PX = 48;

/**
 * Register the `zarr://` tile protocol with MapLibre.
 *
 * Tile URL format: `zarr://STORE_URL/VARIABLE/{z}/{x}/{y}`
 * e.g. `zarr://https://example.com/global_rgb.zarr/rgb/{z}/{x}/{y}`
 *
 * Append `?contrast=C`, with C from 0 to 1, to stretch the colours against
 * their surroundings as the map is zoomed in. See `local-contrast.ts`.
 */
export function registerZarrProtocol(maplibregl: { addProtocol: (name: string, handler: (params: { url: string }, abortController: AbortController) => Promise<{ data: ArrayBuffer }>) => void }): void {
  maplibregl.addProtocol('zarr', async (params: { url: string }, abortController: AbortController) => {
    const signal = abortController.signal;
    try {
    if (signal.aborted) throw abortError();

    // Parse: zarr://STORE_URL/VARIABLE/{z}/{x}/{y}
    const [raw, query] = params.url.replace('zarr://', '').split('?');
    const contrast = Number(new URLSearchParams(query).get('contrast')) || 0;
    const parts = raw.split('/');
    const y = parseInt(parts.pop()!);
    const x = parseInt(parts.pop()!);
    const z = parseInt(parts.pop()!);
    const variable = parts.pop()!; // e.g. "rgb" or "pca_rgb"
    const storeUrl = parts.join('/');

    const pyramid = await getOrOpenPyramid(storeUrl, variable);
    if (signal.aborted) throw abortError();

    const level = pyramid.levels[selectLevel(pyramid.levels, z, TILE_SIZE / 2)];
    const bounds = tileBounds(z, x, y);

    // Map lat/lon → pixel coordinates in this pyramid level (equirectangular)
    // Longitude: [-180, 180] → [0, shape[1]]
    // Latitude: [90, -90] → [0, shape[0]]  (north at row 0, descending)
    const lonToPx = (lon: number) => ((lon + 180) / 360) * level.shape[1];
    const latToPx = (lat: number) => ((90 - lat) / 180) * level.shape[0];

    // One pixel wider than the tile, for interpolating across its edges.
    const winPromise = readWindow(
      level,
      Math.floor(latToPx(bounds.north)) - 1, Math.ceil(latToPx(bounds.south)) + 1,
      Math.floor(lonToPx(bounds.west)) - 1, Math.ceil(lonToPx(bounds.east)) + 1,
      signal,
    );

    // Local colour statistics come from a coarser level, at the nodes of a grid
    // one tile wide that is anchored to the globe.
    const strength = contrastAtZoom(contrast, z);
    const coarse = pyramid.levels[selectLevel(pyramid.levels, z, STATS_PX)];
    const toCoarse = [coarse.shape[0] / level.shape[0], coarse.shape[1] / level.shape[1]];
    const spacing = coarse.shape[1] / (1 << z);
    const fieldPromise = strength <= 0 ? null : (async () => {
      const r0 = Math.floor(latToPx(bounds.north) * toCoarse[0] / spacing);
      const r1 = Math.ceil(latToPx(bounds.south) * toCoarse[0] / spacing);
      const stats = await readWindow(
        coarse,
        Math.floor((r0 - 1) * spacing), Math.ceil((r1 + 1) * spacing),
        Math.floor((x - 1) * spacing), Math.ceil((x + 2) * spacing),
        signal,
      );
      return new ContrastField(stats, spacing, r0, x, r1 - r0 + 1, 2);
    })().catch(err => {
      // The tile can still be drawn as published.
      if (!signal.aborted) console.warn('[zarr-protocol] No contrast statistics:', params.url, err);
      return null;
    });

    // The signal reaches the store's fetch() calls, so cancelled tiles truly
    // release the connection (critical for Safari's strict connection limits).
    const [win, field] = await Promise.all([winPromise, fieldPromise]);
    if (signal.aborted) throw abortError();
    if (win.data.length === 0) return { data: new ArrayBuffer(0) };

    // Render to RGBA tile via canvas and encode as PNG.
    // MapLibre tiles are in Web Mercator but our source data is equirectangular
    // (plate carrée). For each output pixel we compute the actual latitude via
    // the Mercator inverse, then look up the correct row in the source array.
    // This prevents the "floating tiles" distortion visible at low zoom levels.
    const canvas = document.createElement('canvas');
    canvas.width = TILE_SIZE;
    canvas.height = TILE_SIZE;
    const ctx = canvas.getContext('2d')!;
    const imgData = ctx.createImageData(TILE_SIZE, TILE_SIZE);
    const out = imgData.data;
    const nTiles = 1 << z;
    const stats = new Float64Array(STATS);

    for (let ty = 0; ty < TILE_SIZE; ty++) {
      // Mercator Y → latitude for this pixel row
      const mercY = y + (ty + 0.5) / TILE_SIZE;
      const latRad = Math.PI - (2 * Math.PI * mercY) / nTiles;
      const srcRow = latToPx((180 / Math.PI) * Math.atan(Math.sinh(latRad)));

      for (let tx = 0; tx < TILE_SIZE; tx++) {
        // Longitude is linear in both projections
        const srcCol = lonToPx(bounds.west + (tx + 0.5) / TILE_SIZE * (bounds.east - bounds.west));
        const o = (ty * TILE_SIZE + tx) * 4;
        sampleBilinear(win, srcRow, srcCol, out, o);
        if (field && out[o + 3] > 0 && field.sample(srcRow * toCoarse[0], srcCol * toCoarse[1], stats)) {
          stretchPixel(out, o, stats, strength);
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    // Use toDataURL + base64 decode (more compatible than toBlob across browsers)
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1];
    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    return { data: bytes.buffer };
    } catch (err) {
      // Silently re-throw abort errors (from our checks or from fetch() itself)
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      if (signal.aborted) throw abortError();
      console.error('[zarr-protocol] Tile load failed:', params.url, err);
      throw err;
    }
  });
}

/** Clear the pyramid cache (e.g. when switching preview variable). */
export function clearZarrProtocolCache(): void {
  pyramidCache.clear();
  chunkCache.clear();
}
