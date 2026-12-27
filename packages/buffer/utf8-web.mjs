import { backingBytes } from "./web.mjs";

const encoder = new TextEncoder();
// 显式保留 UTF-8 BOM（EF BB BF），避免与 Roblox 的 buffer.readstring 往返不一致。
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const decodeSlots = new Array(129);

function codesOfLength(length) {
    let codes = decodeSlots[length];
    if (codes === undefined) {
        codes = [];
        for (let i = 0; i < length; i++) codes.push(0);
        decodeSlots[length] = codes;
    }
    return codes;
}

export function byteLength(text) {
    const len = text.length;
    let bytes = 0;
    for (let i = 0; i < len; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80) {
            bytes += 1;
        } else if (c < 0x800) {
            bytes += 2;
        } else if ((c & 0xfc00) === 0xd800 && i + 1 < len && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
            bytes += 4;
            i++;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function writeInto(out, pos, text) {
    const len = text.length;
    if (len > 128) {
        encoder.encodeInto(text, out.subarray(pos));
        return;
    }
    for (let i = 0; i < len; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80) {
            out[pos++] = c;
        } else if (c < 0x800) {
            out[pos++] = 0xc0 | (c >> 6);
            out[pos++] = 0x80 | (c & 0x3f);
        } else if ((c & 0xfc00) === 0xd800) {
            if (i + 1 < len) {
                const low = text.charCodeAt(i + 1);
                if ((low & 0xfc00) === 0xdc00) {
                    const cp = 0x10000 + ((c & 0x3ff) << 10) + (low & 0x3ff);
                    out[pos++] = 0xf0 | (cp >> 18);
                    out[pos++] = 0x80 | ((cp >> 12) & 0x3f);
                    out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
                    out[pos++] = 0x80 | (cp & 0x3f);
                    i++;
                    continue;
                }
            }
            out[pos++] = 0xef;
            out[pos++] = 0xbf;
            out[pos++] = 0xbd;
        } else if ((c & 0xfc00) === 0xdc00) {
            out[pos++] = 0xef;
            out[pos++] = 0xbf;
            out[pos++] = 0xbd;
        } else {
            out[pos++] = 0xe0 | (c >> 12);
            out[pos++] = 0x80 | ((c >> 6) & 0x3f);
            out[pos++] = 0x80 | (c & 0x3f);
        }
    }
    return pos;
}

export function encodeIntoBytes(out, offset, maxBytes, text) {
    const end = offset + maxBytes;
    if (text.length > 128) {
        const target = offset === 0 && maxBytes === out.length ? out : out.subarray(offset, end);
        const { read, written } = encoder.encodeInto(text, target);
        return read === text.length ? written : -1;
    }
    if (3 * text.length <= maxBytes) return writeInto(out, offset, text) - offset;
    // 只有调用方所给区间小于编码上界时，才逐码点检查能否完整写入。
    let pos = offset;
    for (let i = 0; i < text.length; i++) {
        let cp = text.codePointAt(i);
        if (cp < 0x80) {
            if (pos === end) return -1;
            out[pos++] = cp;
        } else {
            const width = cp < 0x800 ? 2 : cp <= 0xffff ? 3 : 4;
            if (pos + width > end) return -1;
            if (width === 3 && (cp & 0xf800) === 0xd800) cp = 0xfffd;
            for (let j = width - 1; j > 0; j--) {
                out[pos + j] = 0x80 | (cp & 0x3f);
                cp >>= 6;
            }
            out[pos] = (width === 2 ? 0xc0 : width === 3 ? 0xe0 : 0xf0) | cp;
            pos += width;
            if (width === 4) i++;
        }
    }
    return pos - offset;
}

export function encode(text) {
    const len = byteLength(text);
    const view = new DataView(new ArrayBuffer(len));
    if (len > 0) writeInto(backingBytes(view), 0, text);
    return view;
}

export function writeBuffer(b, offset, text) {
    if (text.length === 0) return;
    writeInto(backingBytes(b), b.byteOffset + offset, text);
}

export function decode(b, offset, count) {
    if (offset === undefined) {
        offset = 0;
        count = b.byteLength;
    }
    if (count === 0) return "";
    const bytes = backingBytes(b);
    const start = b.byteOffset + offset;
    const end = start + count;
    short: if (count <= 128) {
        const codes = codesOfLength(count);
        let pos = start;
        let used = 0;
        while (pos < end) {
            const lead = bytes[pos++];
            if (lead < 0x80) {
                codes[used++] = lead;
            } else if (lead < 0xc2 || lead > 0xf4) {
                break short;
            } else if (lead < 0xe0 && pos < end) {
                const a = bytes[pos++] ^ 0x80;
                if (a > 0x3f) break short;
                codes[used++] = ((lead & 0x1f) << 6) | a;
            } else if (lead >= 0xe0 && lead < 0xf0 && pos + 2 <= end) {
                const a = bytes[pos++] ^ 0x80, b = bytes[pos++] ^ 0x80;
                if ((a | b) > 0x3f) break short;
                codes[used++] = ((lead & 0xf) << 12) | (a << 6) | b;
            } else if (lead >= 0xf0 && pos + 3 <= end) {
                const a = bytes[pos++] ^ 0x80, b = bytes[pos++] ^ 0x80, c = bytes[pos++] ^ 0x80;
                if ((a | b | c) > 0x3f) break short;
                const pair = (((lead & 7) << 18) | (a << 12) | (b << 6) | c) - 0x10000;
                codes[used++] = 0xd800 | (pair >> 10);
                codes[used++] = 0xdc00 | (pair & 0x3ff);
            } else {
                break short;
            }
        }
        if (used === count) return String.fromCharCode.apply(null, codes);
        const result = codesOfLength(used);
        for (let i = 0; i < used; i++) result[i] = codes[i];
        return String.fromCharCode.apply(null, result);
    }
    return decoder.decode(bytes.subarray(start, end));
}

export function isValid(text) {
    return text.isWellFormed();
}

export function codePointCount(text) {
    const len = text.length;
    let count = 0;
    for (let i = 0; i < len; i++) {
        const c = text.charCodeAt(i);
        if ((c & 0xf800) === 0xd800) {
            if (c >= 0xdc00 || i + 1 >= len || (text.charCodeAt(i + 1) & 0xfc00) !== 0xdc00) {
                return undefined;
            }
            i++;
        }
        count++;
    }
    return count;
}

export const fromCodePoint = String.fromCodePoint;
