import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodePcodec, type PcoDataType } from '../pcodec.js';

// Written by the reference implementation (the `pcodec` Python package), one
// case per mode and delta encoding, plus NaN payloads and short inputs.
const cases: { name: string; type: PcoDataType; raw: string; pco: string }[] =
  JSON.parse(readFileSync(new URL('./fixtures/pcodec.json', import.meta.url), 'utf8'));

const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));

describe('decodePcodec', () => {
  it.each(cases)('decodes $name bit for bit', ({ type, raw, pco }) => {
    const want = bytes(raw);
    const got = decodePcodec(bytes(pco), type, want.length / 4);
    expect(Buffer.compare(Buffer.from(got.buffer), Buffer.from(want))).toBe(0);
  });

  const { pco, raw } = cases.find(c => c.name === 'classic')!;
  const n = bytes(raw).length / 4;

  it('rejects truncated data', () => {
    const b = bytes(pco);
    for (const len of [0, 5, 40, b.length >> 1, b.length - 1]) {
      expect(() => decodePcodec(b.slice(0, len), 'float32', n)).toThrow(/pcodec/);
    }
  });

  it('rejects the wrong type or length', () => {
    expect(() => decodePcodec(bytes(pco), 'int32', n)).toThrow('not int32');
    expect(() => decodePcodec(bytes(pco), 'float32', n - 1)).toThrow('more than');
    expect(() => decodePcodec(bytes(pco), 'float32', n + 1)).toThrow('expected');
  });
});
