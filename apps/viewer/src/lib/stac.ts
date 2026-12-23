import { parseIcechunkUrl, readIcechunkCatalog } from '@ucam-eo/tessera';

export interface ZoneDescriptor {
  id: string;                // e.g. "utm30_2025"
  utmZone: number;           // e.g. 30
  epsg: number;              // e.g. 32630
  bbox: [number, number, number, number]; // [w, s, e, n] WGS84
  geometry: GeoJSON.Polygon;
  zarrUrl: string;           // resolved absolute URL
  title?: string;
}

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`Failed to fetch ${url}: ${resp.status}`);
  return resp.json();
}

export interface CatalogResult {
  zones: ZoneDescriptor[];
  availableYears: string[];               // e.g. ["2024", "2025"]
  globalPreviewUrls: Record<string, string>;  // year → preview zarr URL
  globalPreviewUrl: string | null;         // keep for back-compat (latest year)
  /** Union of all zone bounding boxes [west, south, east, north] */
  globalBounds: [number, number, number, number] | null;
}

/** Throw unless a store's root attributes name a TESSERA model. */
function requireTesseraModel(rootAttrs: Record<string, unknown>): void {
  const model = (rootAttrs['geoemb:model'] as string) ?? '';
  // Either hosted at geotessera.org, or by huggingface.co/geotessera.
  if (!model.includes('geotessera')) {
    throw new Error(`Expected a tessera store (geoemb:model containing "geotessera"), got "${model}"`);
  }
}

/** Describe a UTM zone from its group's attributes; `null` if it is not one. */
function describeZone(
  rootUrl: string, name: string, attrs: Record<string, unknown>,
): ZoneDescriptor | null {
  const m = /^utm(\d{2})$/.exec(name);
  if (!m) return null;

  const projCode = attrs['proj:code'] as string;
  if (!projCode) return null;
  // Derive UTM zone from EPSG code
  const epsg = parseInt(projCode.split(':')[1], 10);
  const utmZone = epsg > 32600 && epsg <= 32660 ? epsg - 32600
                 : epsg > 32700 && epsg <= 32760 ? epsg - 32700
                 : parseInt(m[1], 10);  // fallback: parse from group name

  const transform = attrs['spatial:transform'] as number[];
  const shape = attrs['spatial:shape'] as number[];
  if (!transform || !shape) return null;

  const originN = transform[5];
  const pixelSize = transform[0];
  const westLon = (utmZone - 1) * 6 - 180;
  const eastLon = utmZone * 6 - 180;
  // Approximate lat bounds from northing
  const approxLatN = Math.min(84, originN / 111320);
  const approxLatS = Math.max(-80, (originN - shape[0] * pixelSize) / 111320);

  return {
    id: name,
    utmZone,
    epsg,
    bbox: [westLon, approxLatS, eastLon, approxLatN],
    geometry: {
      type: 'Polygon',
      coordinates: [[
        [westLon, approxLatS],
        [eastLon, approxLatS],
        [eastLon, approxLatN],
        [westLon, approxLatN],
        [westLon, approxLatS],
      ]],
    },
    zarrUrl: `${rootUrl}${name}`,
  };
}

/** Bounding box of all zones, or `null` if there are none. */
function unionBounds(zones: ZoneDescriptor[]): [number, number, number, number] | null {
  if (zones.length === 0) return null;
  return [
    Math.min(...zones.map(z => z.bbox[0])),
    Math.min(...zones.map(z => z.bbox[1])),
    Math.max(...zones.map(z => z.bbox[2])),
    Math.max(...zones.map(z => z.bbox[3])),
  ];
}

/** Whether a preview pyramid can be read; one that cannot is done without. */
async function previewExists(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    return (await fetch(`${url}/zarr.json`, { signal })).ok;
  } catch { return false; }
}

/**
 * Load a tessera store published as an Icechunk repository.
 *
 * @remarks
 * These carry no global preview of their own. Without a `previewUrl` that can
 * be read, the map draws one from the embeddings.
 */
async function loadIcechunkStore(
  repoUrl: string, previewUrl?: string, signal?: AbortSignal,
): Promise<CatalogResult> {
  const [{ attributes, groups }, hasPreview] = await Promise.all([
    readIcechunkCatalog(repoUrl),
    previewUrl ? previewExists(previewUrl, signal) : false,
  ]);
  requireTesseraModel(attributes);

  const zones: ZoneDescriptor[] = [];
  // The time axis also has years not yet, or never, filled in.
  const years = new Set<number>();
  for (const { name, attributes: attrs } of groups) {
    const zone = describeZone(`${repoUrl}/`, name, attrs);
    if (!zone) continue;
    zones.push(zone);
    for (const y of (attrs['years_complete'] as number[] | undefined) ?? []) years.add(y);
  }
  if (zones.length === 0) throw new Error('No UTM zones found in this Icechunk repository');
  zones.sort((a, b) => a.utmZone - b.utmZone);

  const availableYears = [...years].sort((a, b) => a - b).map(String);
  const globalPreviewUrl = hasPreview && previewUrl ? previewUrl : null;
  return {
    zones,
    availableYears,
    // The pyramid has no time axis, so every year shares it.
    globalPreviewUrls: globalPreviewUrl
      ? Object.fromEntries(availableYears.map(y => [y, globalPreviewUrl]))
      : {},
    globalPreviewUrl,
    globalBounds: globalPreviewUrl ? [-180, -90, 180, 90] : unionBounds(zones),
  };
}

/**
 * Load a tessera store directly from a URL.
 * Discovers zones from consolidated metadata in the root zarr.json, or from
 * the groups of an Icechunk repository.
 *
 * @param previewUrl - `global_rgb` pyramid kept outside the store, used for
 *   Icechunk repositories.
 */
export async function loadStore(
  storeUrl: string, previewUrl?: string, signal?: AbortSignal,
): Promise<CatalogResult> {
  const resolvedUrl = new URL(storeUrl, window.location.href).href;
  const icechunk = parseIcechunkUrl(resolvedUrl);
  if (icechunk) return loadIcechunkStore(icechunk.repoUrl, previewUrl, signal);

  const rootUrl = resolvedUrl.endsWith('/') ? resolvedUrl : resolvedUrl + '/';

  // Fetch root zarr.json (includes consolidated metadata)
  const rootMeta = await fetchJson(`${rootUrl}zarr.json`, signal) as Record<string, unknown>;
  const rootAttrs = (rootMeta.attributes ?? {}) as Record<string, unknown>;

  // Detect tessera store from geoemb:model URL
  requireTesseraModel(rootAttrs);

  // Derive years from the first zone's time coordinate array (via consolidated metadata)
  let years: number[] = [];

  // Extract zones from consolidated metadata
  const consolidated = (rootMeta as Record<string, unknown>).consolidated_metadata as {
    metadata?: Record<string, Record<string, unknown>>
  } | undefined;

  const zones: ZoneDescriptor[] = [];
  for (const [name, groupMeta] of Object.entries(consolidated?.metadata ?? {})) {
    const zone = describeZone(rootUrl, name, (groupMeta.attributes ?? {}) as Record<string, unknown>);
    if (zone) zones.push(zone);
  }

  zones.sort((a, b) => a.utmZone - b.utmZone);

  // Derive years from the time array of the first zone
  if (years.length === 0 && consolidated?.metadata && zones.length > 0) {
    const firstZone = zones[0].id;
    const timeKey = `${firstZone}/time`;
    const timeMeta = consolidated.metadata[timeKey] as Record<string, unknown> | undefined;
    if (timeMeta) {
      // The time array shape tells us how many years; actual values need a fetch
      const shape = timeMeta.shape as number[] | undefined;
      if (shape && shape[0] > 0) {
        // Fetch the actual time values from the zarr
        try {
          const timeUrl = `${rootUrl}${firstZone}/time/c/0`;
          const resp = await fetch(timeUrl, { signal });
          if (resp.ok) {
            const buf = await resp.arrayBuffer();
            const int32s = new Int32Array(buf);
            years = Array.from(int32s).filter(v => v >= 1970 && v <= 2100);
          }
        } catch { /* fall back to empty years */ }
      }
    }
  }

  // Check for global preview
  let globalPreviewUrl: string | null = null;
  const globalPreviewUrls: Record<string, string> = {};
  let globalBounds: [number, number, number, number] | null = null;

  try {
    const gpUrl = `${rootUrl}global_rgb`;
    const resp = await fetch(`${gpUrl}/zarr.json`, { signal });
    if (resp.ok) {
      globalPreviewUrl = gpUrl;
      // `global_rgb` is a store-level array with lat/lon dimensions only — it has
      // no time axis, so the same preview applies to every year.
      for (const year of years) globalPreviewUrls[String(year)] = gpUrl;
      globalBounds = [-180, -90, 180, 90];
    }
  } catch { /* no global preview */ }

  globalBounds ??= unionBounds(zones);

  return {
    zones,
    availableYears: years.map(String),
    globalPreviewUrls,
    globalPreviewUrl,
    globalBounds,
  };
}

/** Simple point-in-bbox test (WGS84). */
export function pointInBbox(lng: number, lat: number, bbox: [number, number, number, number]): boolean {
  const [w, s, e, n] = bbox;
  return lng >= w && lng <= e && lat >= s && lat <= n;
}
