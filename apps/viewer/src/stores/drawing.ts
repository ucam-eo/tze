import { writable, derived, get } from 'svelte/store';
import { sourceManager, displayManager, metadata } from './zarr';
import { simEmbeddingTileCount, simRefEmbedding, simSelectedPixel } from './similarity';
import { loadDepth, loadedDepth, fullDepth, upgradeState, estimateBytes, formatBytes } from './depth';
import { labels } from './classifier';
import { segmentPolygons } from './segmentation';

export type DrawMode = 'polygon' | 'rectangle';
export type RoiRegion = {
  id: string;
  feature: GeoJSON.Feature;
  chunkKeys: string[]; // "zoneId:ci_cj" keys loaded for this region
  /** Embedding dimensions this region was loaded at. */
  depth?: number;
};

/** Whether terra-draw is currently active for drawing. */
export const roiDrawing = writable(false);

/** Active terra-draw mode (polygon or rectangle). */
export const drawMode = writable<DrawMode>('rectangle');

/** All drawn ROI regions. */
export const roiRegions = writable<RoiRegion[]>([]);

/** Loading progress: null when idle. */
export const roiLoading = writable<{ loaded: number; total: number } | null>(null);

/** Total number of embedding tiles loaded across all regions. */
export const roiTileCount = derived(roiRegions, ($regions) => {
  const keys = new Set<string>();
  for (const r of $regions) {
    for (const k of r.chunkKeys) keys.add(k);
  }
  return keys.size;
});

let nextId = 0;

/** Warn above this much decoded embedding data read for one region. */
const LARGE_REGION_BYTES = 64 * 1024 * 1024;

let _confirmLargeRegion: ((count: number) => Promise<boolean>) | null = null;

/** Register a callback that confirms large region loads. Returns true to proceed. */
export function setConfirmLargeRegion(fn: (count: number) => Promise<boolean>) {
  _confirmLargeRegion = fn;
}

/**
 * Load managed chunks zone by zone, animating and reporting progress.
 *
 * @param depth - Embedding dimensions to load, or undefined for full depth.
 *
 * @remarks
 * Shared by drawing a region and upgrading one, so both animate, report and
 * batch identically.
 */
async function loadManagedChunks(
  managedChunks: { zoneId: string; ci: number; cj: number }[],
  geometry: GeoJSON.Polygon,
  depth: number | undefined,
): Promise<void> {
  const dm = get(displayManager);

  const byZone = new Map<string, { ci: number; cj: number }[]>();
  for (const { zoneId, ci, cj } of managedChunks) {
    let arr = byZone.get(zoneId);
    if (!arr) { arr = []; byZone.set(zoneId, arr); }
    arr.push({ ci, cj });
  }

  // Resolve the display sources first: startRegionAnimation is a silent no-op
  // for a zone whose display source has not been created yet, which is how an
  // upgrade — or a first draw in a fresh zone — could run with no animation.
  const displaySources = new Map<string, Awaited<ReturnType<NonNullable<typeof dm>['getDisplaySource']>> | null>();
  for (const zoneId of byZone.keys()) {
    displaySources.set(zoneId, dm ? await dm.getDisplaySource(zoneId) : null);
  }

  if (dm) {
    for (const [zoneId, chunks] of byZone) {
      dm.startRegionAnimation(zoneId, geometry, chunks, depth);
    }
  }

  const total = managedChunks.length;
  roiLoading.set({ loaded: 0, total });
  let globalLoaded = 0;
  let rafId = 0;

  for (const [zoneId, chunks] of byZone) {
    const displaySrc = displaySources.get(zoneId) ?? null;
    const baseLoaded = globalLoaded;
    if (displaySrc) {
      await displaySrc.loadChunkBatch(chunks, (loaded, _t, ci, cj) => {
        globalLoaded = baseLoaded + loaded;
        if (dm) dm.updateRegionAnimation(zoneId, loaded, chunks.length, ci, cj);
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            roiLoading.set({ loaded: globalLoaded, total });
          });
        }
      }, { depth });
    }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    roiLoading.set({ loaded: globalLoaded, total });
  }

  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }

  if (dm) {
    dm.stopRegionAnimation();
    dm.recolorAllChunks();
  }

  loadedDepth.set(get(sourceManager)?.regionDepth ?? 0);
}

/** Called when terra-draw finishes a shape. Starts loading chunks for the region.
 *  Returns false if the user cancelled (e.g. large region confirmation).
 *  Pass skipConfirm=true to bypass the large-region modal (used by tutorials). */
export async function addRegion(feature: GeoJSON.Feature, { skipConfirm = false } = {}): Promise<boolean> {
  const sm = get(sourceManager);
  const dm = get(displayManager);
  if (!sm) return false;

  const geometry = feature.geometry as GeoJSON.Polygon;
  const managedChunks = await sm.getChunksInRegion(geometry);

  upgradeState.set({ kind: 'idle' });
  // Read the depth once: a mid-load change must not split a region across
  // two widths.
  const depth = get(loadDepth) || get(fullDepth) || undefined;
  const keys = managedChunks.map(c => `${c.zoneId}:${c.ci}_${c.cj}`);
  const bytes = estimateBytes(keys, get(metadata), depth ?? 0);

  if (!skipConfirm && bytes > LARGE_REGION_BYTES && _confirmLargeRegion) {
    const proceed = await _confirmLargeRegion(bytes);
    if (!proceed) return false;
  }

  const region: RoiRegion = {
    id: `roi-${nextId++}`,
    feature,
    chunkKeys: [],
    depth,
  };

  // Add region immediately (shows in UI with 0 tiles)
  roiRegions.update(rs => [...rs, region]);

  if (managedChunks.length === 0) return true;

  await loadManagedChunks(managedChunks, geometry, depth);

  // Record which chunks this region owns (zone-prefixed keys)
  const loadedKeys: string[] = [];
  for (const { zoneId, ci, cj } of managedChunks) {
    if (sm.regionHasTile(zoneId, ci, cj)) {
      loadedKeys.push(`${zoneId}:${ci}_${cj}`);
    }
  }
  roiRegions.update(rs =>
    rs.map(r => r.id === region.id ? { ...r, chunkKeys: loadedKeys } : r)
  );

  roiLoading.set(null);
  simEmbeddingTileCount.set(sm.totalTileCount());
  return true;
}

/**
 * The tiles a region owns, from the keys recorded when it loaded.
 *
 * @remarks
 * Not `getChunksInRegion`: that answers "what is still missing" and skips
 * tiles already in the region, so for a fully loaded region it returns
 * nothing. Reloading at a new depth needs the tiles the region *has*.
 */
function chunksOfRegion(region: RoiRegion): { zoneId: string; ci: number; cj: number }[] {
  const chunks: { zoneId: string; ci: number; cj: number }[] = [];
  for (const key of region.chunkKeys) {
    const sep = key.lastIndexOf(':');
    if (sep < 0) continue;
    const [ci, cj] = key.slice(sep + 1).split('_').map(Number);
    if (Number.isNaN(ci) || Number.isNaN(cj)) continue;
    chunks.push({ zoneId: key.slice(0, sep), ci, cj });
  }
  return chunks;
}

/**
 * Reload every region at the store's full depth and refresh what was derived
 * from the shallow one.
 *
 * @remarks
 * Not a top-up: an inner chunk of the full array carries every band, so
 * reading only the missing dimensions would cost the same as reading all of
 * them. Cached vectors — training labels and the similarity reference — were
 * captured at the old width and would not match the new region, so they are
 * re-extracted from their coordinates before anything reruns. Segment
 * polygons come from a model that only accepts full depth, so they are
 * cleared rather than migrated.
 */
export async function upgradeRegions(): Promise<void> {
  const sm = get(sourceManager);
  const full = get(fullDepth);
  if (!sm || !full) {
    upgradeState.set({ kind: 'error', message: 'no store open' });
    return;
  }

  // Decide from the width actually in memory, never from RoiRegion.depth.
  // That field is bookkeeping and can drift: an upgrade that reloaded nothing
  // used to stamp every region as full anyway, so each later attempt skipped
  // the reload it was asked for and reported success.
  if (sm.regionDepth === full) {
    upgradeState.set({ kind: 'done', depth: full, tiles: 0 });
    loadedDepth.set(full);
    return;
  }

  upgradeState.set({ kind: 'running' });
  loadDepth.set(full);
  segmentPolygons.set({ type: 'FeatureCollection', features: [] });
  // The chunk lookup below can take a moment; show the load as started now.
  roiLoading.set({ loaded: 0, total: 0 });

  try {
    let reloaded = 0;
    const regions = get(roiRegions);
    for (const region of regions) {
      const geometry = region.feature.geometry as GeoJSON.Polygon;
      // Tiles the region already holds; fall back to a lookup for a region
      // that never finished loading.
      const managedChunks = region.chunkKeys.length > 0
        ? chunksOfRegion(region)
        : await sm.getChunksInRegion(geometry);
      if (managedChunks.length === 0) continue;
      await loadManagedChunks(managedChunks, geometry, full);
      reloaded += managedChunks.length;
    }

    // Record what the data actually is now, not what was intended.
    const after = sm.regionDepth ?? 0;
    roiRegions.update(rs => rs.map(r => ({ ...r, depth: after || undefined })));

    if (reloaded === 0) {
      upgradeState.set({
        kind: 'error',
        message: `nothing reloaded — ${regions.length} region(s) covered no chunks`,
      });
      return;
    }

    // Re-extract vectors captured at the old width.
    labels.update(ls => ls.map(l => {
      const emb = sm.getEmbeddingAt(l.lngLat[0], l.lngLat[1]);
      return emb ? { ...l, embedding: emb.embedding } : l;
    }));

    const px = get(simSelectedPixel);
    if (px) {
      const emb = sm.getEmbeddingAt(px.lng, px.lat);
      if (emb) simRefEmbedding.set(emb.embedding);
    }

    simEmbeddingTileCount.set(sm.totalTileCount());
    upgradeState.set({ kind: 'done', depth: after || full, tiles: reloaded });
  } catch (err) {
    // A rejection here used to vanish, leaving the button looking inert.
    upgradeState.set({ kind: 'error', message: (err as Error).message });
  } finally {
    roiLoading.set(null);
    loadedDepth.set(get(sourceManager)?.regionDepth ?? 0);
  }
}

/** Remove a single region. Evict its exclusive tiles from the embedding cache. */
export function removeRegion(regionId: string): void {
  const regions = get(roiRegions);
  const target = regions.find(r => r.id === regionId);
  if (!target) return;

  // Find keys owned exclusively by this region
  const otherKeys = new Set<string>();
  for (const r of regions) {
    if (r.id !== regionId) {
      for (const k of r.chunkKeys) otherKeys.add(k);
    }
  }
  const exclusiveKeys = target.chunkKeys.filter(k => !otherKeys.has(k));

  // Evict exclusive tiles from their zone's region buffer
  const sm = get(sourceManager);
  const dm = get(displayManager);
  if (sm) {
    for (const k of exclusiveKeys) {
      // Parse "zoneId:ci_cj"
      const colonIdx = k.indexOf(':');
      const zoneId = k.substring(0, colonIdx);
      const [ciStr, cjStr] = k.substring(colonIdx + 1).split('_');
      const ci = parseInt(ciStr), cj = parseInt(cjStr);

      const src = sm.getOpenSource(zoneId);
      if (!src) continue;

      src.evictTile(ci, cj);

      // If zone has no loaded tiles, clear its region entirely
      if (src.tileCount === 0) {
        src.clearRegion();
      }
    }

    if (dm) dm.clearClassificationOverlays();
    simEmbeddingTileCount.set(sm.totalTileCount());
  }

  roiRegions.update(rs => rs.filter(r => r.id !== regionId));
}

/** Clear all regions and the entire embedding cache. */
export function clearAllRegions(): void {
  const sm = get(sourceManager);
  const dm = get(displayManager);
  if (sm) {
    for (const src of sm.getActiveSources().values()) {
      src.clearRegion();
    }
    if (dm) dm.clearClassificationOverlays();
  }
  roiRegions.set([]);
  roiLoading.set(null);
}
