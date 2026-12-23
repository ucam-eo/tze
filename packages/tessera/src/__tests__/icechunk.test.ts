import { describe, it, expect, vi, beforeAll } from 'vitest';
import { Repository, Storage } from '@earthmover/icechunk';
import { adaptIcechunkStore, parseIcechunkUrl, readIcechunkCatalog } from '../icechunk.js';
import { TesseraSource } from '../tessera-source.js';
import { decodeYears } from '../years.js';

const fixture = vi.hoisted(() => ({ storage: null as unknown }));
vi.mock('@earthmover/icechunk/fetch-storage', () => ({ createFetchStorage: () => fixture.storage }));

const REPO = 'https://example.com/v2/test.icechunk';
const SIZE = 512, CHUNK = 256, BANDS = 8;

/** Stored value of a band at a pixel, distinct enough to catch misplaced reads. */
const value = (t: number, b: number, r: number, c: number) =>
  ((t * 50 + b * 31 + r * 7 + c * 3) % 200) - 100;

/** A repository laid out like TESSERA v2, but smaller and uncompressed. */
beforeAll(async () => {
  fixture.storage = await Storage.newInMemory();
  const repo = await Repository.create(fixture.storage as Storage);
  const session = await repo.writableSession('main');
  const put = (key: string, data: ArrayBufferView | object) => session.store.set(key,
    ArrayBuffer.isView(data)
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(JSON.stringify(data)));
  const group = (attributes: object) => ({ zarr_format: 3, node_type: 'group', attributes });
  const array = (
    shape: number[], chunk_shape: number[], data_type: string,
    fill_value: unknown, dimension_names: string[], attributes = {},
  ) => ({
    zarr_format: 3, node_type: 'array', shape, data_type, fill_value, dimension_names, attributes,
    chunk_grid: { name: 'regular', configuration: { chunk_shape } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
  });

  await put('zarr.json', group({
    'geoemb:type': 'pixel', 'geoemb:dimensions': BANDS, 'geoemb:data_type': 'int8',
    'geoemb:model': 'https://huggingface.co/geotessera/TESSERA-V-2.0-2B-L',
    embedding_prefixes: [4, 8],
  }));
  // Not a zone, and not even a group.
  await put('landmask/zarr.json', array([4], [4], 'int8', 0, ['x']));
  await put('utm31/zarr.json', group({
    'proj:code': 'EPSG:32631', 'spatial:transform': [10, 0, 300000, 0, -10, 5800000],
    'spatial:shape': [SIZE, SIZE], years_complete: [2024],
    multiscales: { layout: [{ asset: '0' }] },
  }));
  await put('utm31/0/zarr.json', group({}));
  await put('utm31/0/embeddings/zarr.json', array(
    [2, BANDS, SIZE, SIZE], [1, 4, CHUNK, CHUNK], 'int8', 0, ['time', 'band', 'y', 'x']));
  await put('utm31/0/scales/zarr.json', array(
    [2, SIZE, SIZE], [1, CHUNK, CHUNK], 'float32', 'NaN', ['time', 'y', 'x']));
  await put('utm31/0/time/zarr.json', array(
    [2], [2], 'int64', 0, ['time'], { units: 'nanoseconds since 1970-01-01' }));
  await put('utm31/0/time/c/0', new BigInt64Array(
    [2024, 2025].map(y => BigInt(Date.UTC(y, 0, 1)) * 1_000_000n)));

  // Only the first year has data.
  for (let ci = 0; ci < 2; ci++) for (let cj = 0; cj < 2; cj++) {
    const scales = new Float32Array(CHUNK * CHUNK).fill(0.5);
    if (ci === 0 && cj === 0) scales[0] = NaN;
    await put(`utm31/0/scales/c/0/${ci}/${cj}`, scales);
    for (let cb = 0; cb < 2; cb++) {
      const emb = new Int8Array(4 * CHUNK * CHUNK);
      let i = 0;
      for (let b = 0; b < 4; b++) for (let r = 0; r < CHUNK; r++) for (let c = 0; c < CHUNK; c++) {
        emb[i++] = value(0, cb * 4 + b, ci * CHUNK + r, cj * CHUNK + c);
      }
      await put(`utm31/0/embeddings/c/0/${cb}/${ci}/${cj}`, emb);
    }
  }
  await session.commit('test data');
});

describe('Icechunk stores', () => {
  it('lists zones with their attributes', async () => {
    const { attributes, groups } = await readIcechunkCatalog(REPO);
    expect(attributes['geoemb:type']).toBe('pixel');
    expect(groups.map(g => g.name)).toEqual(['utm31']);
    expect(groups[0].attributes.years_complete).toEqual([2024]);
  });

  it('opens a zone, finding its arrays, years, depths and tiles', async () => {
    const src = new TesseraSource({ url: `${REPO}/utm31`, year: 2024 });
    const meta = await src.open();
    expect(meta).toMatchObject({
      version: 'v2', epsg: 32631, nBands: BANDS, years: [2024, 2025], timeIndex: 0,
      chunkShape: [64, 64, 4], storageChunk: [CHUNK, CHUNK, 4],
      geoemb_modelName: 'TESSERA-V-2.0-2B-L',
    });
    expect(src.depths).toEqual([4, 8]);
    expect(src.previewDepth).toBe(4);
    expect(src.browseDepth).toBe(8);
  });

  it.each([4, 8])('loads tiles across chunk boundaries at depth %i', async depth => {
    const src = new TesseraSource({ url: `${REPO}/utm31`, year: 2024 });
    await src.open();
    // Tiles 3 and 4 fall either side of the boundary at pixel 256.
    const tiles = [3, 4].flatMap(ci => [3, 4].map(cj => ({ ci, cj })));
    const region = await src.loadChunks([{ ci: 0, cj: 0 }, ...tiles], { depth });
    expect(region.nBands).toBe(depth);
    for (const { ci, cj } of tiles) {
      const t = (ci - region.ciMin) * region.gridCols + (cj - region.cjMin);
      expect(region.loaded[t]).toBe(1);
      for (const [row, col] of [[0, 0], [5, 63], [63, 17]]) {
        const at = (t * 64 * 64 + row * 64 + col) * depth;
        expect([...region.emb.slice(at, at + depth)]).toEqual(
          Array.from({ length: depth }, (_, b) => value(0, b, ci * 64 + row, cj * 64 + col) * 0.5));
      }
    }
    expect(region.emb[0]).toBeNaN();
    expect(region.emb[depth]).not.toBeNaN();
  });

  it('refuses to open for a year the zone does not have', async () => {
    const src = new TesseraSource({ url: `${REPO}/utm31`, year: 2019 });
    await expect(src.open()).rejects.toThrow('2019');
    expect(src.metadata).toBeNull();
  });

  it('reads a year without data as empty', async () => {
    const src = new TesseraSource({ url: `${REPO}/utm31` });
    await src.open(); // latest
    const w = await src.fetchDepthWindow({ depth: 4, r0: 0, c0: 0, height: 2, width: 2 });
    expect([...w!.emb].every(Number.isNaN)).toBe(true);
    expect([...await src.probeYearData(1, 1)].sort()).toEqual([[2024, true], [2025, false]]);
  });
});

describe('adaptIcechunkStore', () => {
  it('shares identical reads, and releases an aborted caller alone', async () => {
    let finish!: (b: Uint8Array) => void;
    const getRange = vi.fn(() => new Promise<Uint8Array>(r => { finish = r; }));
    const store = adaptIcechunkStore({ get: vi.fn(), getRange, listDir: vi.fn() });
    const ctrl = new AbortController();
    const range = { offset: 0, length: 1 };
    const a = store.getRange('/x', range, { signal: ctrl.signal });
    const b = store.getRange('/x', range);
    ctrl.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    finish(new Uint8Array([7]));
    expect(await b).toEqual(new Uint8Array([7]));
    expect(getRange).toHaveBeenCalledTimes(1);
  });

  it('reports missing keys and transient failures as zarrita stores do', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('JS getObjectRange failed: GenericFailure, HTTP 503: https://x'))
      .mockRejectedValueOnce(new Error('JS getObjectRange failed: GenericFailure, Failed to fetch'));
    const store = adaptIcechunkStore({ get, getRange: vi.fn(), listDir: vi.fn() });
    expect(await store.get('/x')).toBeUndefined();
    await expect(store.get('/x')).rejects.toThrow('Unexpected response status 503');
    await expect(store.get('/x')).rejects.toBeInstanceOf(TypeError);
  });
});

describe('parseIcechunkUrl', () => {
  it('splits repository from path', () => {
    expect(parseIcechunkUrl(REPO)).toEqual({ repoUrl: REPO, path: '' });
    expect(parseIcechunkUrl(`${REPO}/utm31/0/`)).toEqual({ repoUrl: REPO, path: 'utm31/0' });
    expect(parseIcechunkUrl('https://example.com/store.zarr/utm31')).toBeNull();
    expect(parseIcechunkUrl('https://example.com/a.icechunked/b')).toBeNull();
  });
});

describe('decodeYears', () => {
  it('reads CF times, and plain years', () => {
    expect(decodeYears([1483228800000000000n], 'nanoseconds since 1970-01-01')).toEqual([2017]);
    expect(decodeYears([366], 'days since 2016-01-01')).toEqual([2017]);
    expect(decodeYears([2023, 2024])).toEqual([2023, 2024]);
  });
});
