import { describe, expect, it } from 'vitest';
import { ContrastField, STATS, contrastAtZoom, stretchPixel, whiten, type RgbaWindow } from '../local-contrast.js';

/** Muted, strongly correlated colours, as the global stretch leaves them. */
function scene(row: number, col: number, height: number, width: number): RgbaWindow {
  const data = new Uint8Array(height * width * 4);
  for (let i = 0; i < height; i++) {
    for (let j = 0; j < width; j++) {
      const y = i + row, x = j + col, o = (i * width + j) * 4;
      const shared = 18 * Math.sin(x / 5) * Math.cos(y / 7), own = 6 * Math.sin((x + 2 * y) / 3);
      data.set([40 + shared, 200 + shared + own, 190 + shared - own, 255], o);
    }
  }
  return { data, row, col, height, width };
}

describe('contrastAtZoom', () => {
  it('fades in with zoom and clamps', () => {
    expect(contrastAtZoom(1, 3)).toBe(0);
    expect(contrastAtZoom(1, 8)).toBeCloseTo(0.5);
    expect(contrastAtZoom(0.6, 14)).toBeCloseTo(0.6);
    expect(contrastAtZoom(5, 14)).toBe(1);
  });
});

describe('whiten', () => {
  it('is the scaled inverse square root of the regularised covariance', () => {
    const c = [400, 300, 100, 500, 50, 200];
    const m = whiten(c);
    const full = (s: number[]) => [[s[0], s[1], s[2]], [s[1], s[3], s[4]], [s[2], s[4], s[5]]];
    const mul = (a: number[][], b: number[][]) =>
      a.map(r => [0, 1, 2].map(j => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));
    const reg = full(c); for (let i = 0; i < 3; i++) reg[i][i] += 81;
    const id = mul(mul(full(m), reg), full(m));
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) expect(id[i][j]).toBeCloseTo(i === j ? 2500 : 0, 5);
  });

  it('bounds the gain on flat ground', () => {
    expect(whiten([0, 0, 0, 0, 0, 0])[0]).toBeCloseTo(50 / 9);
  });
});

describe('ContrastField', () => {
  it('spreads and decorrelates muted colours', () => {
    const win = scene(0, 0, 192, 192);
    const field = new ContrastField(win, 64, 1, 1, 2, 2);
    const stats = new Float64Array(STATS), px = new Uint8ClampedArray(4);
    const seen: number[][] = [];
    for (let r = 64; r < 128; r++) for (let c = 64; c < 128; c++) {
      px.set(win.data.subarray((r * 192 + c) * 4, (r * 192 + c) * 4 + 4));
      field.sample(r, c, stats);
      stretchPixel(px, 0, stats, 1);
      seen.push([...px]);
    }
    const mean = [0, 1, 2].map(k => seen.reduce((a, p) => a + p[k], 0) / seen.length);
    const cov = (a: number, b: number) =>
      seen.reduce((s, p) => s + (p[a] - mean[a]) * (p[b] - mean[b]), 0) / seen.length;
    // Moved towards mid-grey, from means of about 40, 200 and 190.
    expect(mean[0]).toBeGreaterThan(55);
    expect(mean[1]).toBeLessThan(185);
    expect(Math.sqrt(cov(0, 0))).toBeGreaterThan(20);
    expect(seen.every(p => p[3] === 255)).toBe(true);
  });

  it('gives neighbouring tiles the same statistics along their shared edge', () => {
    const left = new ContrastField(scene(0, 0, 192, 192), 64, 1, 1, 2, 2);
    const right = new ContrastField(scene(0, 64, 192, 192), 64, 1, 2, 2, 2);
    const a = new Float64Array(STATS), b = new Float64Array(STATS);
    for (const row of [64, 80.5, 127]) {
      left.sample(row, 128, a); right.sample(row, 128, b);
      a.forEach((v, k) => expect(v).toBeCloseTo(b[k], 8));
    }
  });

  it('leaves flat ground its own colour', () => {
    const win = scene(0, 0, 192, 192);
    for (let i = 0; i < win.data.length; i += 4) win.data.set([10, 20, 60, 255], i);
    const stats = new Float64Array(STATS), px = new Uint8ClampedArray([10, 20, 60, 255]);
    new ContrastField(win, 64, 1, 1, 2, 2).sample(90, 90, stats);
    stretchPixel(px, 0, stats, 1);
    expect([...px]).toEqual([10, 20, 60, 255]);
  });

  it('ignores transparent pixels and reports having no data', () => {
    const win = scene(0, 0, 192, 192);
    for (let i = 3; i < win.data.length; i += 4) win.data[i] = 0;
    expect(new ContrastField(win, 64, 1, 1, 2, 2).sample(90, 90, new Float64Array(STATS))).toBe(false);
  });
});
