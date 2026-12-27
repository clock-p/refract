// JS 没有同语义原语的成员。编译产物仅导入实际使用的成员。
const native = globalThis.Math;
export const phi = (1 + native.sqrt(5)) / 2;
export const tau = native.PI * 2;

export function clamp(value, low, high) {
    return value < low ? low : value > high ? high : value;
}

export function isinf(value) {
    return value === Infinity || value === -Infinity;
}

export function deg(value) { return value * (180 / native.PI); }
export function rad(value) { return value * (native.PI / 180); }
export function fmod(value, divisor) { return value % divisor; }

export function lerp(start, end, t) {
    return t === 1 ? end : start + (end - start) * t;
}

export function map(value, inMin, inMax, outMin, outMax) {
    return outMin + (value - inMin) * (outMax - outMin) / (inMax - inMin);
}

export function log(value, base) {
    if (base === undefined) return native.log(value);
    if (base === 2) return native.log2(value);
    if (base === 10) return native.log10(value);
    return native.log(value) / native.log(base);
}

export function modf(value) {
    const integer = native.trunc(value);
    return [integer, value === integer ? 0 : value - integer];
}

const exponentBits = new DataView(new ArrayBuffer(8));
export function frexp(value) {
    if (value === 0 || !Number.isFinite(value)) return [value, 0];
    exponentBits.setFloat64(0, value);
    let bits = exponentBits.getUint32(0);
    let exponent = (bits >>> 20) & 0x7ff;
    if (exponent === 0) {
        exponentBits.setFloat64(0, value * 2 ** 54);
        bits = exponentBits.getUint32(0);
        exponent = ((bits >>> 20) & 0x7ff) - 54;
    }
    exponentBits.setUint32(0, (bits & 0x800fffff) | 0x3fe00000);
    return [exponentBits.getFloat64(0), exponent - 1022];
}

export function ldexp(value, exponent) {
    if (value === 0 || !Number.isFinite(value)) return value;
    const [fraction, current] = frexp(value);
    const power = current + native.trunc(exponent);
    if (power === 1024) return (fraction * 2) * 2 ** 1023;
    if (power < -1022) return (fraction * 2 ** (power + 1022)) * 2 ** -1022;
    return fraction * 2 ** power;
}

// Mulberry32。seed 属于当前 JS module instance；只有显式设种后才切换到可复现序列。
let state;
export function randomseed(seed) { state = seed >>> 0; }

function unitRandom() {
    if (state === undefined) return native.random();
    state = (state + 0x6d2b79f5) >>> 0;
    let value = native.imul(state ^ (state >>> 15), state | 1);
    value ^= value + native.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
}

export function random(low, high) {
    if (arguments.length === 0) return unitRandom();
    if (arguments.length === 1) { high = low; low = 1; }
    low = native.trunc(low);
    high = native.trunc(high);
    if (!(low >= -0x80000000 && low <= high && high <= 0x7fffffff && high - low < 0xffffffff)) {
        throw new RangeError("invalid random interval");
    }
    return low + native.floor(unitRandom() * (high - low + 1));
}

export { noise } from "./noise.mjs";
