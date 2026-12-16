'use strict';

/* Every kind of value that can be given as a parameter or returned by a function */

const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);

const values = {
  zero: 0, minusZero: -0, one: 1, int32Max: 2147483647, int32Over: 2147483648, int32Min: -2147483648, int32Under: -2147483649, uint32Over: 4294967296,
  safeMax: Number.MAX_SAFE_INTEGER, safeOver: Number.MAX_SAFE_INTEGER + 1, safeMin: Number.MIN_SAFE_INTEGER, safeUnder: Number.MIN_SAFE_INTEGER - 1,
  int64: 2 ** 63, int64Min: -(2 ** 63), half: 0.5, large: 1e300, tiny: 5e-324, nan: NaN, infinity: Infinity, minusInfinity: -Infinity,
  bigZero: 0n, bigOne: 1n, bigSafeOver: 2n ** 53n + 1n, bigMax: 2n ** 63n - 1n, bigOver: 2n ** 63n, bigMin: -(2n ** 63n), bigUnder: -(2n ** 63n) - 1n,
  big64: 2n ** 64n - 1n, big65: 2n ** 64n, big100: 2n ** 100n + 5n,
  empty: '', ascii: 'plain', latin1: 'Größe ÿ', wide: '東京 Ā', astral: '🦊 𝄞', nul: 'a\0b', onlyNul: '\0', loneHigh: 'x\ud83e', loneLow: '\udd8ax', number: '12', spaced: ' 12 ', long: 'ab€'.repeat(2000),
  true: true, false: false, null: null, undefined: undefined,
  bytes, emptyBytes: new Uint8Array(0), part: bytes.subarray(2, 5), buffer: Buffer.from(Uint8Array.of(98, 117, 102).buffer), clamped: new Uint8ClampedArray([1, 300]), int8: new Int8Array([-1]), uint16: new Uint16Array([1, 65535]),
  int32: new Int32Array([-2]), float32: new Float32Array([1.5]), float64: new Float64Array([1.5, NaN]), bigint64: new BigInt64Array([-1n]), dataView: new DataView(bytes.buffer, 1, 3),
  arrayBuffer: bytes.buffer, shared: new SharedArrayBuffer(3), bytes64: new Uint8Array(64).fill(7), bytes65: new Uint8Array(65).fill(7), bytes1000: new Uint8Array(1000).fill(9),
  date: new Date(0), symbol: Symbol('s'), function: function named() {}, regexp: /x/, error: new Error('e'), map: new Map([[1, 2]]), set: new Set([1]), promise: Promise.resolve(1), weakMap: new WeakMap(),
  stringObject: new String('s'), numberObject: new Number(1), booleanObject: new Boolean(true), bigintObject: Object(1n), symbolObject: Object(Symbol('o')),
  object: {}, instance: new (class Thing { constructor() { this.x = 1; } })(), nullPrototype: Object.create(null), list: [], nested: [[1]], generator: (function* () {})(), arrayIterator: [1][Symbol.iterator](),
  mapIterator: new Map([[1, 2]]).entries(), proxy: new Proxy({}, {}), namespace: Math,
};

/* Bytes that are not UTF-8 where it says so, and what is close to them */
const texts = [
  '80', 'c0', 'c080', 'c1bf', 'c2', 'c241', 'e0', 'e080', 'e08080', 'e0a0', 'e0a041', 'ed9fbf', 'eda080', 'edb080', 'eda080edb080', 'ee8080', 'efbfbd', 'efbfbe', 'efbbbf41', 'f0', 'f08080', 'f0808080', 'f090', 'f09080',
  'f0908041', 'f09080c2', 'f48fbfbf', 'f4908080', 'f5808080', 'f8808080', 'fe', 'ff', 'fffe', '4180', '418041', 'c3a9c3', 'c3a9ff', '00', '410041', 'e282ac', 'e282', 'e2828282ac', 'f09f8da3f09f8d',
].map((hex) => Uint8Array.from(Buffer.from(hex, 'hex')));

module.exports = { values, texts };
