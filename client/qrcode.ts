/**
 * Dependency-free QR Code encoder for the pairing QR code (settings page).
 *
 * Scope: alphanumeric mode (whole payload fits the QR alphanumeric charset) or
 * byte mode (UTF-8), QR versions 1..10, error correction level M, automatic
 * mask selection (penalty rules N1..N4 from ISO/IEC 18004) or a forced mask.
 * That covers every pairing payload the Host produces (<= 213 UTF-8 bytes);
 * larger inputs throw a RangeError instead of silently truncating.
 *
 * No DOM / Node APIs are used: the module is pure TypeScript so the same code
 * runs in the browser bundle and in `node --test` (type stripping).
 *
 * Algorithm and tables follow Project Nayuki's QR Code generator
 * (https://www.nayuki.io/page/qr-code-generator-library), MIT License:
 *
 *   Copyright (c) Project Nayuki. (MIT License)
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the "Software"),
 *   to deal in the Software without restriction, including without limitation
 *   the rights to use, copy, modify, merge, publish, distribute, sublicense,
 *   and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *   The above copyright notice and this permission notice shall be included
 *   in all copies or substantial portions of the Software.
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 *   THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR
 *   OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
 *   ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
 *   OTHER DEALINGS IN THE SOFTWARE.
 */

export type QrMode = 'alphanumeric' | 'byte';

export interface QrEncodeOptions {
  /** Force one of the 8 mask patterns (0..7); omitted = choose the lowest penalty. */
  readonly mask?: number;
}

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  /** Mask pattern actually applied (0..7). */
  readonly mask: number;
  readonly mode: QrMode;
  readonly ecc: 'M';
  readonly text: string;
  /** UTF-8 byte length of `text` (the payload size checked against capacity). */
  readonly byteLength: number;
  /** Number of data codewords (before ECC). */
  readonly dataCodewords: number;
  /** Total number of codewords placed in the symbol (data + ECC). */
  readonly totalCodewords: number;
  /** `modules[y][x] === true` means a dark module. */
  readonly modules: readonly (readonly boolean[])[];
}

/** Highest QR version this encoder supports. */
export const QR_MAX_VERSION = 10;
/** Error correction level implemented by this encoder. */
export const QR_ECC_LEVEL = 'M' as const;
/** Error correction level indicator bits for format information (M = 00). */
const ECC_FORMAT_BITS_M = 0b00;
/**
 * Byte-mode character capacities per version (index 0 = version 1) at ECC M,
 * including the 4 mode bits and the 8-bit (v1..9) / 16-bit (v10) count field.
 */
export const QR_BYTE_CAPACITY_M: readonly number[] = Object.freeze([14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);

const ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/** Total codewords (data + ECC) per version 1..10. */
const TOTAL_CODEWORDS: readonly number[] = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
/** ECC codewords per block for level M, versions 1..10. */
const ECC_CODEWORDS_PER_BLOCK_M: readonly number[] = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
/** Number of error correction blocks for level M, versions 1..10. */
const NUM_BLOCKS_M: readonly number[] = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
/** Alignment pattern center coordinates per version 1..10. */
const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

/* -------------------------------------------------------------------------- */
/* Bit buffer + UTF-8                                                         */
/* -------------------------------------------------------------------------- */

class BitBuffer {
  readonly bits: number[] = [];

  append(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
}

/** Encode JS text as UTF-8 bytes (lone surrogates become U+FFFD). Pure, no TextEncoder. */
export function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Data codewords                                                             */
/* -------------------------------------------------------------------------- */

function isAlphanumericText(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    if (ALPHANUMERIC_CHARSET.indexOf(text.charAt(i)) < 0) return false;
  }
  return true;
}

export function chooseMode(text: string): QrMode {
  return isAlphanumericText(text) ? 'alphanumeric' : 'byte';
}

function charCountBits(mode: QrMode, version: number): number {
  if (mode === 'alphanumeric') return version <= 9 ? 9 : 11;
  return version <= 9 ? 8 : 16;
}

function dataCodewordCount(version: number): number {
  return (TOTAL_CODEWORDS[version - 1] as number)
    - (ECC_CODEWORDS_PER_BLOCK_M[version - 1] as number) * (NUM_BLOCKS_M[version - 1] as number);
}

function dataBitsNeeded(mode: QrMode, text: string, byteLength: number, version: number): number {
  const countBits = charCountBits(mode, version);
  if (mode === 'alphanumeric') {
    return 4 + countBits + Math.floor(text.length / 2) * 11 + (text.length % 2) * 6;
  }
  return 4 + countBits + byteLength * 8;
}

/** Smallest supported version whose data capacity fits, or null when none does. */
export function qrVersionForText(text: string): number | null {
  const mode = chooseMode(text);
  const byteLength = utf8Bytes(text).length;
  for (let version = 1; version <= QR_MAX_VERSION; version++) {
    if (dataBitsNeeded(mode, text, byteLength, version) <= dataCodewordCount(version) * 8) return version;
  }
  return null;
}

function encodeDataCodewords(mode: QrMode, text: string, version: number): number[] {
  const buffer = new BitBuffer();
  buffer.append(mode === 'alphanumeric' ? 0b0010 : 0b0100, 4);
  if (mode === 'alphanumeric') {
    buffer.append(text.length, charCountBits(mode, version));
    for (let i = 0; i < text.length; i += 2) {
      const first = ALPHANUMERIC_CHARSET.indexOf(text.charAt(i));
      if (i + 1 < text.length) {
        const second = ALPHANUMERIC_CHARSET.indexOf(text.charAt(i + 1));
        buffer.append(first * 45 + second, 11);
      } else {
        buffer.append(first, 6);
      }
    }
  } else {
    const bytes = utf8Bytes(text);
    buffer.append(bytes.length, charCountBits(mode, version));
    for (const byte of bytes) buffer.append(byte, 8);
  }
  const capacityBits = dataCodewordCount(version) * 8;
  if (buffer.bits.length > capacityBits) throw new RangeError('QR data exceeds version capacity');
  // Terminator: up to four zero bits, then zero-pad to a byte boundary.
  buffer.append(0, Math.min(4, capacityBits - buffer.bits.length));
  while (buffer.bits.length % 8 !== 0) buffer.bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < buffer.bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j++) value = (value << 1) | (buffer.bits[i + j] as number);
    codewords.push(value);
  }
  // Alternating pad codewords 0xEC / 0x11.
  for (let pad = 0; codewords.length < dataCodewordCount(version); pad++) {
    codewords.push(pad % 2 === 0 ? 0xec : 0x11);
  }
  return codewords;
}

/* -------------------------------------------------------------------------- */
/* Reed-Solomon over GF(2^8), primitive polynomial 0x11D                      */
/* -------------------------------------------------------------------------- */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255] as number;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] as number) + (GF_LOG[b] as number)] as number;
}

/** Generator polynomial of the given degree, highest-degree coefficient first. */
function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j] as number, root);
      if (j + 1 < degree) result[j] = (result[j] as number) ^ (result[j + 1] as number);
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

/** Systematic Reed-Solomon remainder (the ECC codewords) for one block. */
function rsRemainder(data: readonly number[], divisor: Uint8Array): number[] {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ (result[0] as number);
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] = (result[i] as number) ^ gfMul(divisor[i] as number, factor);
    }
  }
  return Array.from(result);
}

/** Split into RS blocks, append ECC to each, then interleave as the standard requires. */
function addEccAndInterleave(data: readonly number[], version: number): number[] {
  const numBlocks = NUM_BLOCKS_M[version - 1] as number;
  const eccLen = ECC_CODEWORDS_PER_BLOCK_M[version - 1] as number;
  const rawCodewords = TOTAL_CODEWORDS[version - 1] as number;
  if (data.length !== rawCodewords - eccLen * numBlocks) throw new Error('QR internal error: data length mismatch');
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(eccLen);
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const dataLen = shortBlockLen - eccLen + (i < numShortBlocks ? 0 : 1);
    const block = data.slice(offset, offset + dataLen);
    offset += dataLen;
    dataBlocks.push(block);
    eccBlocks.push(rsRemainder(block, divisor));
  }
  const result: number[] = [];
  const maxDataLen = shortBlockLen - eccLen + 1;
  for (let i = 0; i < maxDataLen; i++) {
    for (let block = 0; block < numBlocks; block++) {
      const current = dataBlocks[block] as number[];
      if (i < current.length) result.push(current[i] as number);
    }
  }
  for (let i = 0; i < eccLen; i++) {
    for (let block = 0; block < numBlocks; block++) result.push((eccBlocks[block] as number[])[i] as number);
  }
  if (result.length !== rawCodewords) throw new Error('QR internal error: codeword length mismatch');
  return result;
}

/* -------------------------------------------------------------------------- */
/* Matrix construction                                                        */
/* -------------------------------------------------------------------------- */

function getBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: throw new RangeError('QR mask must be in 0..7');
  }
}

/**
 * Encode `text` as a QR symbol (alphanumeric or byte mode, versions 1..10,
 * ECC M). Throws RangeError when the text does not fit in version 10-M.
 */
export function encodeQr(text: string, options: QrEncodeOptions = {}): QrMatrix {
  if (typeof text !== 'string') throw new TypeError('QR text must be a string');
  const forcedMask = options.mask;
  if (forcedMask !== undefined && (!Number.isInteger(forcedMask) || forcedMask < 0 || forcedMask > 7)) {
    throw new RangeError('QR mask must be an integer in 0..7');
  }
  const mode = chooseMode(text);
  const byteLength = utf8Bytes(text).length;
  const version = qrVersionForText(text);
  if (version === null) {
    throw new RangeError(
      `QR payload too long: ${byteLength} UTF-8 bytes does not fit in version ${QR_MAX_VERSION}-M (byte capacity ${QR_BYTE_CAPACITY_M[QR_MAX_VERSION - 1]} bytes)`,
    );
  }
  const data = encodeDataCodewords(mode, text, version);
  const allCodewords = addEccAndInterleave(data, version);
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  const setFunctionModule = (x: number, y: number, isDark: boolean): void => {
    modules[y]![x] = isDark;
    isFunction[y]![x] = true;
  };

  const drawFormatBits = (mask: number): void => {
    // Format info: 5 data bits (2 ECC level bits + 3 mask bits) + 10 BCH bits, XOR 0x5412.
    const formatData = (ECC_FORMAT_BITS_M << 3) | mask;
    let rem = formatData;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((formatData << 10) | rem) ^ 0x5412;
    // First copy around the top-left finder.
    for (let i = 0; i <= 5; i++) setFunctionModule(8, i, getBit(bits, i));
    setFunctionModule(8, 7, getBit(bits, 6));
    setFunctionModule(8, 8, getBit(bits, 7));
    setFunctionModule(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) setFunctionModule(14 - i, 8, getBit(bits, i));
    // Second copy split between bottom-left and top-right.
    for (let i = 0; i < 8; i++) setFunctionModule(size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) setFunctionModule(8, size - 15 + i, getBit(bits, i));
    // Fixed dark module.
    setFunctionModule(8, size - 8, true);
  };

  const drawVersion = (): void => {
    if (version < 7) return;
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(a, b, bit);
      setFunctionModule(b, a, bit);
    }
  };

  // Reserve format/version areas as function modules first.
  drawFormatBits(0);
  drawVersion();

  // Finder patterns (7x7) with their light separators (9x9 region around the center).
  const drawFinderPattern = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunctionModule(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinderPattern(3, 3);
  drawFinderPattern(size - 4, 3);
  drawFinderPattern(3, size - 4);

  // Timing patterns (row 6 and column 6), only on non-function modules.
  for (let i = 0; i < size; i++) {
    if (!(isFunction[6] as boolean[])[i]) setFunctionModule(i, 6, i % 2 === 0);
    if (!(isFunction[i] as boolean[])[6]) setFunctionModule(6, i, i % 2 === 0);
  }

  // Alignment patterns (5x5), skipping the three that would overlap finder patterns.
  const positions = ALIGNMENT_POSITIONS[version - 1] as readonly number[];
  for (const cy of positions) {
    for (const cx of positions) {
      const overlapsFinder = (cx - 2 <= 7 && cy - 2 <= 7)
        || (cx + 2 >= size - 8 && cy - 2 <= 7)
        || (cx - 2 <= 7 && cy + 2 >= size - 8);
      if (overlapsFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunctionModule(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Place the data bits in the upward/downward zig-zag, right to left, skipping column 6.
  let bitIndex = 0;
  const totalBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!(isFunction[y] as boolean[])[x] && bitIndex < totalBits) {
          const codeword = allCodewords[bitIndex >>> 3] as number;
          modules[y]![x] = getBit(codeword, 7 - (bitIndex & 7));
          bitIndex++;
        }
      }
    }
  }

  const applyMask = (mask: number): void => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!(isFunction[y] as boolean[])[x] && maskBit(mask, x, y)) modules[y]![x] = !modules[y]![x];
      }
    }
  };

  const finderPenaltyAddHistory = (runLength: number, runHistory: number[]): void => {
    let length = runLength;
    if (runHistory[0] === 0) length += size; // Light border before the first run.
    runHistory.pop();
    runHistory.unshift(length);
  };

  const finderPenaltyCountPatterns = (runHistory: readonly number[]): number => {
    const n = runHistory[1] as number;
    const core = n > 0
      && runHistory[2] === n
      && runHistory[3] === n * 3
      && runHistory[4] === n
      && runHistory[5] === n;
    if (!core) return 0;
    let count = 0;
    if ((runHistory[0] as number) >= n * 4 && (runHistory[6] as number) >= n) count++;
    if ((runHistory[6] as number) >= n * 4 && (runHistory[0] as number) >= n) count++;
    return count;
  };

  const finderPenaltyTerminateAndCount = (currentRunColor: boolean, currentRunLength: number, runHistory: number[]): number => {
    let length = currentRunLength;
    if (currentRunColor) {
      finderPenaltyAddHistory(length, runHistory);
      length = 0;
    }
    length += size; // Light border after the final run.
    finderPenaltyAddHistory(length, runHistory);
    return finderPenaltyCountPatterns(runHistory);
  };

  const penaltyScore = (): number => {
    let result = 0;
    // N1: runs of five or more same-colour modules in a row, plus N3 finder-like patterns.
    for (let y = 0; y < size; y++) {
      let runColor = false;
      let runX = 0;
      const runHistory = [0, 0, 0, 0, 0, 0, 0];
      for (let x = 0; x < size; x++) {
        if ((modules[y] as boolean[])[x] === runColor) {
          runX++;
          if (runX === 5) result += PENALTY_N1;
          else if (runX > 5) result++;
        } else {
          finderPenaltyAddHistory(runX, runHistory);
          if (!runColor) result += finderPenaltyCountPatterns(runHistory) * PENALTY_N3;
          runColor = (modules[y] as boolean[])[x] as boolean;
          runX = 1;
        }
      }
      result += finderPenaltyTerminateAndCount(runColor, runX, runHistory) * PENALTY_N3;
    }
    for (let x = 0; x < size; x++) {
      let runColor = false;
      let runY = 0;
      const runHistory = [0, 0, 0, 0, 0, 0, 0];
      for (let y = 0; y < size; y++) {
        if ((modules[y] as boolean[])[x] === runColor) {
          runY++;
          if (runY === 5) result += PENALTY_N1;
          else if (runY > 5) result++;
        } else {
          finderPenaltyAddHistory(runY, runHistory);
          if (!runColor) result += finderPenaltyCountPatterns(runHistory) * PENALTY_N3;
          runColor = (modules[y] as boolean[])[x] as boolean;
          runY = 1;
        }
      }
      result += finderPenaltyTerminateAndCount(runColor, runY, runHistory) * PENALTY_N3;
    }
    // N2: 2x2 blocks of the same colour.
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = (modules[y] as boolean[])[x];
        if (color === (modules[y] as boolean[])[x + 1]
          && color === (modules[y + 1] as boolean[])[x]
          && color === (modules[y + 1] as boolean[])[x + 1]) {
          result += PENALTY_N2;
        }
      }
    }
    // N4: balance of dark and light modules (size is odd, so the ratio never equals 1/2 exactly).
    let dark = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) if ((modules[y] as boolean[])[x]) dark++;
    }
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += Math.max(0, k) * PENALTY_N4;
    return result;
  };

  // Pick the mask with the lowest total penalty (or use the forced mask).
  let chosenMask = forcedMask;
  if (chosenMask === undefined) {
    let minPenalty = Number.POSITIVE_INFINITY;
    chosenMask = 0;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(mask);
      drawFormatBits(mask);
      const penalty = penaltyScore();
      if (penalty < minPenalty) {
        minPenalty = penalty;
        chosenMask = mask;
      }
      applyMask(mask); // Undo (XOR is its own inverse).
    }
  }
  applyMask(chosenMask);
  drawFormatBits(chosenMask);

  return {
    version,
    size,
    mask: chosenMask,
    mode,
    ecc: QR_ECC_LEVEL,
    text,
    byteLength,
    dataCodewords: data.length,
    totalCodewords: allCodewords.length,
    modules,
  };
}

/* -------------------------------------------------------------------------- */
/* SVG geometry (for the settings page)                                       */
/* -------------------------------------------------------------------------- */

export interface QrSvgGeometry {
  /** SVG viewBox covering the symbol plus its quiet zone. */
  readonly viewBox: string;
  /** SVG path data; dark modules only. Pair with a white background rectangle. */
  readonly path: string;
  /** Modules along one side including the quiet zone. */
  readonly dimension: number;
  readonly size: number;
  readonly border: number;
}

/** Convert a QR matrix into one SVG path (horizontal runs) with a `border`-module quiet zone. */
export function qrSvgGeometry(matrix: Pick<QrMatrix, 'size' | 'modules'>, border = 4): QrSvgGeometry {
  if (!Number.isInteger(border) || border < 0 || border > 16) throw new RangeError('QR quiet-zone border must be an integer in 0..16');
  const size = matrix.size;
  const dimension = size + border * 2;
  let path = '';
  for (let y = 0; y < size; y++) {
    const row = matrix.modules[y] as readonly boolean[];
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x++;
        continue;
      }
      let run = 1;
      while (x + run < size && row[x + run]) run++;
      path += `M${x + border} ${y + border}h${run}v1h-${run}z`;
      x += run;
    }
  }
  return { viewBox: `0 0 ${dimension} ${dimension}`, path, dimension, size, border };
}

/** Encode + convert to SVG geometry in one call. */
export function encodeQrSvg(text: string, options: QrEncodeOptions & { readonly border?: number } = {}): QrSvgGeometry {
  const { border, ...encodeOptions } = options;
  return qrSvgGeometry(encodeQr(text, encodeOptions), border ?? 4);
}
