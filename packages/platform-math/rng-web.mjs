// xoshiro128++：4 个有符号 int32 状态字段，纯 32 位位运算，零 BigInt / 零 TypedArray 分配。
const INV_2_32 = 2.3283064365386963e-10;
const TAU = Math.PI * 2;

// 模块加载时仅取一次初始熵，避免每次无参 create() 触发系统调用与临时数组分配。
let autoSeed = initEntropy();
function initEntropy() {
    const g = globalThis.crypto;
    if (g && typeof g.getRandomValues === "function") {
        const buf = new Uint32Array(1);
        g.getRandomValues(buf);
        return buf[0] | 0;
    }
    return ((Math.random() * 0x100000000) ^ Date.now()) | 0;
}

function splitMix32(x) {
    x = (x + 0x9e3779b9) | 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) | 0;
}

function seedState(lo, hi) {
    let x = lo | 0;
    const a = splitMix32(x); x = (x + 0x9e3779b9) | 0;
    const b = splitMix32(x ^ hi); x = (x + 0x9e3779b9) | 0;
    const c = splitMix32(x); x = (x + 0x9e3779b9) | 0;
    const d = splitMix32(x ^ hi);
    return (a | b | c | d) === 0
        ? { a: 0x9e3779b9 | 0, b: 0x243f6a88, c: 0xb7e15162 | 0, d: 0x6a09e667 }
        : { a, b, c, d };
}

export function create(seed) {
    if (seed === undefined) {
        autoSeed = (autoSeed + 0x9e3779b9) | 0;
        return seedState(autoSeed, splitMix32(autoSeed));
    }
    const truncated = Math.trunc(seed);
    const lo = truncated | 0;
    const hi = Math.floor(truncated / 0x100000000) | 0;
    return seedState(lo, hi);
}

function nextU32(r) {
    const a = r.a, b = r.b, c = r.c, d = r.d;
    const sum = (a + d) | 0;
    const result = (((sum << 7) | (sum >>> 25)) + a) | 0;
    const t = b << 9;
    let nc = c ^ a;
    let nd = d ^ b;
    const nb = b ^ nc;
    const na = a ^ nd;
    nc ^= t;
    nd = (nd << 11) | (nd >>> 21);
    r.a = na;
    r.b = nb;
    r.c = nc;
    r.d = nd;
    return result >>> 0;
}

export function nextNumber(r, min, max) {
    const u = nextU32(r) * INV_2_32;
    return min === undefined ? u : min + u * (max - min);
}

export function nextInteger(r, min, max) {
    return min + Math.floor(nextU32(r) * INV_2_32 * (max - min + 1));
}

export function nextUnitVector(r) {
    const z = nextU32(r) * INV_2_32 * 2 - 1;
    const theta = nextU32(r) * INV_2_32 * TAU;
    const radius = Math.sqrt(1 - z * z);
    return { X: radius * Math.cos(theta), Y: radius * Math.sin(theta), Z: z };
}

export function shuffle(r, items) {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(nextU32(r) * INV_2_32 * (i + 1));
        const tmp = items[i];
        items[i] = items[j];
        items[j] = tmp;
    }
}

export function clone(r) {
    return { a: r.a, b: r.b, c: r.c, d: r.d };
}
