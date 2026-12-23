/**
 * Decoder for the pcodec (pco) standalone format, and the zarrita codec
 * that exposes it as `numcodecs.pcodec`.
 *
 * @remarks
 * The TESSERA v2 Icechunk store compresses its `scales` arrays with pcodec,
 * which has no published JavaScript decoder. This implements the parts of the
 * [format](https://github.com/pcodec/pcodec/blob/main/docs/format.md) that
 * 32-bit numbers can use: every mode, and every delta encoding except Conv1,
 * which the reference compressor only emits when explicitly asked to.
 *
 * Numbers are carried as "latents": unsigned integers ordered like the
 * values they stand for. A page is decoded into whole-page latent arrays
 * first, then delta decoding and the mode's join run over those.
 */
import * as zarr from 'zarrita';

const BATCH = 256;
const MID = 0x80000000;

/** Standalone format's number type bytes, for the 32-bit types. */
const TYPE_BYTES: Record<string, number> = { uint32: 1, int32: 3, float32: 5 };

export type PcoDataType = 'uint32' | 'int32' | 'float32';

type PcoArray = Uint32Array | Int32Array | Float32Array;

class BitReader {
  private readonly words: Uint32Array;
  private readonly endBit: number;
  bit = 0;

  constructor(bytes: Uint8Array) {
    // Copied to align it, with slack so a read near the end stays in bounds.
    const padded = new Uint8Array((bytes.length + 11) & ~3);
    padded.set(bytes);
    this.words = new Uint32Array(padded.buffer);
    this.endBit = bytes.length * 8;
  }

  /** Read `n` bits, 0 to 32, as an unsigned integer. */
  read(n: number): number {
    if (n === 0) return 0;
    const w = this.bit >>> 5;
    const s = this.bit & 31;
    this.bit += n;
    let v = this.words[w] >>> s;
    if (s + n > 32) v |= this.words[w + 1] << (32 - s);
    return n === 32 ? v >>> 0 : (v & ((1 << n) - 1)) >>> 0;
  }

  align(): void {
    this.bit = (this.bit + 7) & ~7;
  }

  /** Throw if more has been read than there was. */
  check(): void {
    if (this.bit > this.endBit) throw new Error('pcodec: truncated data');
  }
}

/** One latent variable's bins, expanded into its tANS decoding table. */
interface LatentVar {
  sizeLog: number;
  nBins: number;
  /** Per state: the bin's lower bound, offset width, and the next state. */
  lowers: Uint32Array;
  offsetBits: Uint8Array;
  nextBase: Uint16Array;
  bitsToRead: Uint8Array;
}

function readLatentVar(r: BitReader): LatentVar {
  const sizeLog = r.read(4);
  const nBins = r.read(15);
  const size = 1 << sizeLog;
  if (sizeLog > 14 || nBins > size) throw new Error('pcodec: corrupt bin table');

  const weights = new Uint32Array(Math.max(1, nBins)).fill(1);
  const binLowers = new Uint32Array(weights.length);
  const binOffsetBits = new Uint8Array(weights.length);
  let total = nBins === 0 ? 1 : 0;
  for (let i = 0; i < nBins; i++) {
    weights[i] = r.read(sizeLog) + 1;
    binLowers[i] = r.read(32);
    binOffsetBits[i] = r.read(6);
    if (binOffsetBits[i] > 32) throw new Error('pcodec: corrupt bin table');
    total += weights[i];
  }
  r.check();
  if (total !== size) throw new Error('pcodec: bin weights do not fill the table');

  // Spread each bin's states around the table, as the encoder did.
  const symbols = new Uint16Array(size);
  let stride = Math.floor((3 * size) / 5);
  if (stride % 2 === 0) stride++;
  let step = 0;
  for (let b = 0; b < weights.length; b++) {
    for (let k = 0; k < weights[b]; k++) symbols[(stride * step++) & (size - 1)] = b;
  }

  const lowers = new Uint32Array(size);
  const offsetBits = new Uint8Array(size);
  const nextBase = new Uint16Array(size);
  const bitsToRead = new Uint8Array(size);
  for (let s = 0; s < size; s++) {
    const b = symbols[s];
    const x = weights[b]++;
    const bits = Math.clz32(x) - Math.clz32(size);
    bitsToRead[s] = bits;
    nextBase[s] = (x << bits) - size;
    lowers[s] = binLowers[b];
    offsetBits[s] = binOffsetBits[b];
  }
  return { sizeLog, nBins, lowers, offsetBits, nextBase, bitsToRead };
}

type Delta =
  | { kind: 'none' }
  | { kind: 'consecutive'; order: number }
  | { kind: 'lookback'; stateN: number; windowN: number };

const NO_DELTA: Delta = { kind: 'none' };

function stateSize(d: Delta): number {
  if (d.kind === 'consecutive') return d.order;
  return d.kind === 'lookback' ? d.stateN : 0;
}

/** Decoding state for one latent variable across a page. */
class PageVar {
  private readonly ans = new Uint16Array(4);
  private readonly offsetBits = new Uint8Array(BATCH);
  readonly state: Uint32Array;
  readonly stateN: number;
  /** The page's latents; deltas sit after the stored state until undone. */
  readonly out: Uint32Array;
  private pos: number;

  constructor(
    private readonly r: BitReader,
    private readonly v: LatentVar,
    readonly delta: Delta,
    private readonly n: number,
    /** Latents the page body omits because another variable's state covers them. */
    private readonly omitted = stateSize(delta),
  ) {
    this.stateN = stateSize(delta);
    this.state = new Uint32Array(this.stateN);
    for (let i = 0; i < this.stateN; i++) this.state[i] = r.read(32);
    for (let i = 0; i < 4; i++) this.ans[i] = r.read(v.sizeLog);
    if (v.nBins === 0 && n > omitted) throw new Error('pcodec: latents without bins');
    this.out = new Uint32Array(Math.max(n, this.stateN));
    this.pos = this.omitted;
  }

  /** Read this variable's share of the next batch. */
  readBatch(): void {
    const { r, v, ans, offsetBits, out, pos } = this;
    const k = Math.min(BATCH, this.n - pos);
    if (k <= 0) return;
    if (v.nBins > 1) {
      for (let i = 0; i < k; i++) {
        const s = ans[i & 3];
        out[pos + i] = v.lowers[s];
        offsetBits[i] = v.offsetBits[s];
        ans[i & 3] = v.nextBase[s] + r.read(v.bitsToRead[s]);
      }
    } else {
      out.fill(v.lowers[0], pos, pos + k);
      offsetBits.fill(v.offsetBits[0], 0, k);
    }
    for (let i = 0; i < k; i++) out[pos + i] += r.read(offsetBits[i]);
    r.check();
    this.pos = pos + k;
  }

  /** Undo delta encoding in place. `lookbacks` is needed only for lookback. */
  undoDelta(lookbacks?: Uint32Array): Uint32Array {
    const { out, delta, state, stateN, n } = this;
    if (delta.kind === 'none') return out;

    for (let i = stateN; i < n; i++) out[i] ^= MID;
    if (delta.kind === 'consecutive') {
      // Each pass restores one order, its first value coming from the state.
      for (let o = stateN - 1; o >= 0; o--) {
        out[o] = state[o];
        for (let i = o + 1; i < n; i++) out[i] += out[i - 1];
      }
      return out;
    }

    out.set(state);
    for (let i = stateN; i < n; i++) {
      const back = lookbacks![i];
      if (back === 0 || back > delta.windowN) throw new Error('pcodec: lookback outside window');
      // Before the page start the window reads as zero.
      if (back <= i) out[i] += out[i - back];
    }
    return out;
  }
}

type Mode =
  | { kind: 'classic' }
  | { kind: 'intMult'; base: number }
  | { kind: 'floatMult'; base: number }
  | { kind: 'floatQuant'; k: number }
  | { kind: 'dict'; dict: Uint32Array };

function readMode(r: BitReader): Mode {
  const variant = r.read(4);
  switch (variant) {
    case 0: return { kind: 'classic' };
    case 1: return { kind: 'intMult', base: r.read(32) };
    case 2: return { kind: 'floatMult', base: r.read(32) };
    case 3: {
      const k = r.read(8);
      if (k === 0 || k > 23) throw new Error('pcodec: corrupt quantisation');
      return { kind: 'floatQuant', k };
    }
    case 4: {
      const n = r.read(25);
      r.align();
      const start = r.bit;
      r.bit += n * 32;
      r.check(); // before allocating
      r.bit = start;
      const dict = new Uint32Array(n);
      for (let i = 0; i < n; i++) dict[i] = r.read(32);
      return { kind: 'dict', dict };
    }
    default: throw new Error(`pcodec: unknown mode ${variant}`);
  }
}

/** Read the delta encoding, as it applies to the primary and secondary latents. */
function readDelta(r: BitReader, major: number): { primary: Delta; secondary: Delta } {
  // Before format version 3 there was only an order, 0 meaning none.
  const variant = major >= 3 ? r.read(4) : 1;
  let primary: Delta;
  if (variant === 0) {
    return { primary: NO_DELTA, secondary: NO_DELTA };
  } else if (variant === 1) {
    const order = r.read(3);
    if (order === 0) {
      if (major >= 3) throw new Error('pcodec: corrupt delta order');
      return { primary: NO_DELTA, secondary: NO_DELTA };
    }
    primary = { kind: 'consecutive', order };
    if (major < 3) return { primary, secondary: NO_DELTA };
  } else if (variant === 2) {
    const windowLog = r.read(5) + 1;
    const stateLog = r.read(4);
    if (windowLog > 24 || stateLog > windowLog) throw new Error('pcodec: corrupt lookback window');
    primary = { kind: 'lookback', stateN: 1 << stateLog, windowN: 1 << windowLog };
  } else {
    throw new Error(`pcodec: unsupported delta encoding ${variant}`);
  }
  return { primary, secondary: r.read(1) ? primary : NO_DELTA };
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

/** Bits of the float a latent stands for. */
function latentToFloatBits(l: number): number {
  return l >= MID ? l ^ MID : ~l;
}

/** Turn joined latents into the number type's own bits, in place. */
function latentsToBits(latents: Uint32Array, n: number, type: PcoDataType): void {
  if (type === 'float32') {
    for (let i = 0; i < n; i++) latents[i] = latentToFloatBits(latents[i]);
  } else if (type === 'int32') {
    for (let i = 0; i < n; i++) latents[i] ^= MID;
  }
}

/** Combine the mode's latents into one ordered latent per number, in place. */
function join(mode: Mode, a: Uint32Array, b: Uint32Array | null, n: number): void {
  switch (mode.kind) {
    case 'classic':
      return;
    case 'dict':
      for (let i = 0; i < n; i++) {
        if (a[i] >= mode.dict.length) throw new Error('pcodec: index outside dictionary');
        a[i] = mode.dict[a[i]];
      }
      return;
    case 'intMult':
      for (let i = 0; i < n; i++) a[i] = Math.imul(a[i], mode.base) + b![i];
      return;
    case 'floatQuant': {
      const { k } = mode;
      const cutoff = MID >>> k;
      const low = (1 << k) - 1;
      for (let i = 0; i < n; i++) {
        a[i] = (a[i] << k) + (a[i] >= cutoff ? b![i] : low - b![i]);
      }
      return;
    }
    case 'floatMult': {
      scratchU32[0] = latentToFloatBits(mode.base);
      const base = scratchF32[0];
      const GPI = 1 << 24; // integers up to here are exact in a float32
      const GPI_BITS = 0x4b800000;
      for (let i = 0; i < n; i++) {
        const positive = a[i] >= MID;
        const abs = positive ? a[i] - MID : MID - 1 - a[i];
        let bits: number;
        const absBits = abs - GPI + GPI_BITS;
        if (abs >= GPI && absBits > 0x7f800000) {
          // A NaN keeps its payload through the multiplication on real
          // hardware, and the adjustment is relative to that. JavaScript may
          // canonicalise NaNs, so do it on the bits.
          bits = (absBits | 0x400000 | (positive ? 0 : MID)) >>> 0;
        } else {
          if (abs < GPI) {
            scratchF32[0] = abs;
          } else {
            scratchU32[0] = absBits;
          }
          scratchF32[0] = (positive ? scratchF32[0] : -scratchF32[0]) * base;
          bits = scratchU32[0];
        }
        const ordered = bits >= MID ? ~bits : bits ^ MID;
        a[i] = (ordered + b![i]) ^ MID;
      }
    }
  }
}

/**
 * Decompress a standalone pcodec file of 32-bit numbers.
 *
 * @param bytes - The compressed file.
 * @param type - Number type it holds.
 * @param expected - How many numbers it holds.
 * @throws If the data is corrupt, of another type or length, or uses the
 *   opt-in Conv1 delta encoding.
 */
export function decodePcodec(bytes: Uint8Array, type: PcoDataType, expected: number): PcoArray {
  const r = new BitReader(bytes);
  if (r.read(32) !== 0x216f6370) throw new Error('pcodec: bad magic number'); // "pco!"
  const standalone = r.read(8);
  if (standalone < 2 || standalone > 3) {
    throw new Error(`pcodec: unsupported standalone version ${standalone}`);
  }
  if (standalone >= 3) r.read(8); // uniform number type, repeated on each chunk
  const hintBits = r.read(6) + 1;
  r.bit += hintBits; // length hint, unused
  r.align();
  const major = r.read(8);
  if (major < 1 || major > 4) throw new Error(`pcodec: unsupported format version ${major}`);
  if (major >= 4) r.read(8); // minor version
  r.check();

  const bits = new Uint32Array(expected);
  let done = 0;
  for (;;) {
    const typeByte = r.read(8);
    r.check();
    if (typeByte === 0) break;
    if (typeByte !== TYPE_BYTES[type]) throw new Error(`pcodec: data is not ${type}`);
    const n = r.read(24) + 1;
    if (done + n > expected) throw new Error(`pcodec: more than ${expected} numbers`);
    const latents = decodeChunk(r, n, major, type);
    bits.set(latents, done);
    done += n;
  }
  if (done !== expected) throw new Error(`pcodec: expected ${expected} numbers, found ${done}`);

  if (type === 'float32') return new Float32Array(bits.buffer);
  return type === 'int32' ? new Int32Array(bits.buffer) : bits;
}

function decodeChunk(r: BitReader, n: number, major: number, type: PcoDataType): Uint32Array {
  const mode = readMode(r);
  const isFloatMode = mode.kind === 'floatMult' || mode.kind === 'floatQuant';
  if (type === 'float32' ? mode.kind === 'intMult' : isFloatMode) {
    throw new Error(`pcodec: mode ${mode.kind} does not apply to ${type}`);
  }
  const delta = readDelta(r, major);
  const hasSecondary = mode.kind === 'intMult' || isFloatMode;

  const lookbackMeta = delta.primary.kind === 'lookback' ? readLatentVar(r) : null;
  const primaryMeta = readLatentVar(r);
  const secondaryMeta = hasSecondary ? readLatentVar(r) : null;
  r.align();

  // Lookbacks are not themselves delta encoded, but there are none for the
  // latents held in the primary's state.
  const lookbacks = lookbackMeta
    ? new PageVar(r, lookbackMeta, NO_DELTA, n, stateSize(delta.primary))
    : null;
  const primary = new PageVar(r, primaryMeta, delta.primary, n);
  const secondary = secondaryMeta ? new PageVar(r, secondaryMeta, delta.secondary, n) : null;
  r.align();
  r.check();

  for (let i = 0; i < n; i += BATCH) {
    lookbacks?.readBatch();
    primary.readBatch();
    secondary?.readBatch();
  }
  r.align();

  const a = primary.undoDelta(lookbacks?.out);
  const b = secondary ? secondary.undoDelta(lookbacks?.out) : null;
  join(mode, a, b, n);
  latentsToBits(a, n, type);
  return a.length === n ? a : a.subarray(0, n);
}

/** Array-to-bytes codec, decode only. */
class PcodecCodec {
  readonly kind = 'array_to_bytes';
  private readonly stride: number[];

  private constructor(private readonly type: PcoDataType, private readonly shape: number[]) {
    this.stride = new Array(shape.length);
    let step = 1;
    for (let i = shape.length - 1; i >= 0; i--) {
      this.stride[i] = step;
      step *= shape[i];
    }
  }

  static fromConfig(_config: unknown, meta: { dataType: string; shape: number[] }): PcodecCodec {
    if (!(meta.dataType in TYPE_BYTES)) {
      throw new Error(`pcodec: ${meta.dataType} arrays are not supported`);
    }
    return new PcodecCodec(meta.dataType as PcoDataType, meta.shape);
  }

  encode(): never {
    throw new Error('pcodec: encoding is not supported');
  }

  decode(bytes: Uint8Array) {
    const size = this.shape.reduce((a, b) => a * b, 1);
    return { data: decodePcodec(bytes, this.type, size), shape: this.shape, stride: this.stride };
  }
}

/** Teach zarrita to read pcodec arrays. Safe to call more than once. */
export function registerPcodec(): void {
  zarr.registry.set('numcodecs.pcodec', (() => PcodecCodec) as never);
}
