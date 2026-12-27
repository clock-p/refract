// 对纯数值 buffer 只分配 DataView。首次批量操作才建立整个存储的字节视图；后续复用。
const byteView = Symbol("buffer bytes");
function storage(b) {
    const cached = b[byteView];
    if (cached) return cached;
    const bytes = new Uint8Array(b.buffer);
    if (Object.isExtensible(b)) b[byteView] = bytes;
    return bytes;
}
// Web 传输边界使用底层存储的绝对偏移；调用方负责限制在 DataView 有效范围内。
export { storage as backingBytes };
function range(length, offset, count) {
    if (offset < 0 || count < 0 || offset + count > length) throw new RangeError("buffer access out of bounds");
}
function checkBytes(s, count) {
    if (count === s.length) {
        if (!/[^\x00-\xff]/.test(s)) return;
    } else {
        let i = 0;
        while (i < count && s.charCodeAt(i) <= 255) i++;
        if (i === count) return;
    }
    throw new RangeError("expected a byte string (0..255)");
}
function create(size) { return new DataView(new ArrayBuffer(size)); }
export function fill(b, offset, value, count = b.byteLength - offset) {
    range(b.byteLength, offset, count);
    const start = b.byteOffset + offset;
    storage(b).fill(value, start, start + count);
}
export function copy(target, targetOffset, source, sourceOffset = 0, count = source.byteLength - sourceOffset) {
    range(target.byteLength, targetOffset, count);
    range(source.byteLength, sourceOffset, count);
    if (count === 0) return;
    const dst = target.byteOffset + targetOffset, src = source.byteOffset + sourceOffset;
    const out = storage(target);
    if (target.buffer === source.buffer) {
        out.copyWithin(dst, src, src + count);
    } else {
        const bytes = storage(source);
        out.set(src === 0 && bytes.length === count ? bytes : bytes.subarray(src, src + count), dst);
    }
}
export function fromString(s) {
    const b = create(s.length);
    for (let i = 0; i < s.length; i++) {
        const byte = s.charCodeAt(i);
        if (byte > 255) throw new RangeError("expected a byte string (0..255)");
        b.setUint8(i, byte);
    }
    return b;
}
export function writeString(b, offset, s, count = s.length) {
    range(s.length, 0, count);
    range(b.byteLength, offset, count);
    checkBytes(s, count);
    for (let i = 0; i < count; i++) b.setUint8(offset + i, s.charCodeAt(i));
}
export function readString(b, offset, count) {
    range(b.byteLength, offset, count);
    if (count === 0) return "";
    let result = "";
    const bytes = storage(b), start = b.byteOffset + offset, end = start + count;
    for (let i = start; i < end; i += 8192) {
        result += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, end)));
    }
    return result;
}
export function toString(b) { return readString(b, 0, b.byteLength); }
function checkBits(b, offset, count) {
    if (count > 32) throw new RangeError("bit count exceeds 32");
    range(b.byteLength * 8, offset, count);
}
export function readBits(b, offset, count) {
    if (offset % 8 === 0) {
        if (count === 32) return b.getUint32(offset / 8, true);
        if (count === 16) return b.getUint16(offset / 8, true);
        if (count === 8) return b.getUint8(offset / 8);
    }
    checkBits(b, offset, count);
    let result = 0, shift = 0;
    while (shift < count) {
        const bit = offset % 8, width = Math.min(8 - bit, count - shift);
        const part = (b.getUint8(Math.floor(offset / 8)) >>> bit) & ((1 << width) - 1);
        result |= part << shift;
        shift += width;
        offset += width;
    }
    return result >>> 0;
}
export function writeBits(b, offset, count, value) {
    if (offset % 8 === 0) {
        if (count === 32) return b.setUint32(offset / 8, value, true);
        if (count === 16) return b.setUint16(offset / 8, value, true);
        if (count === 8) return b.setUint8(offset / 8, value);
    }
    checkBits(b, offset, count);
    for (let remaining = count; remaining > 0;) {
        const bit = offset % 8, width = Math.min(8 - bit, remaining);
        const index = Math.floor(offset / 8), mask = ((1 << width) - 1) << bit;
        b.setUint8(index, (b.getUint8(index) & ~mask) | ((value << bit) & mask));
        value >>>= width;
        offset += width;
        remaining -= width;
    }
}
export function readVectorF32x2(b, offset) {
    return { X: b.getFloat32(offset, true), Y: b.getFloat32(offset + 4, true), Z: 0 };
}
export function readVectorF32x3(b, offset) {
    return {
        X: b.getFloat32(offset, true),
        Y: b.getFloat32(offset + 4, true),
        Z: b.getFloat32(offset + 8, true),
    };
}
export function writeVectorF32x2(b, offset, v) {
    range(b.byteLength, offset, 8);
    b.setFloat32(offset, v.X, true);
    b.setFloat32(offset + 4, v.Y, true);
}
export function writeVectorF32x3(b, offset, v) {
    range(b.byteLength, offset, 12);
    b.setFloat32(offset, v.X, true);
    b.setFloat32(offset + 4, v.Y, true);
    b.setFloat32(offset + 8, v.Z, true);
}
