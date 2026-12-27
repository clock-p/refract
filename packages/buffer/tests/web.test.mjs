import test from "node:test";
import assert from "node:assert/strict";
import * as ops from "../web.mjs";

test("位读写覆盖每种起始余数、0 至 32 位和第五个字节，保留窗口外的位", () => {
    for (let start = 0; start < 8; start++) {
        for (let count = 0; count <= 32; count++) {
            const bytes = new Uint8Array([0xaa, 0x55, 0xcc, 0xb1, 0xe7]);
            const view = new DataView(bytes.buffer);
            const initial = 0xe7b1cc55aan;
            const value = 0xfedcba98;
            const mask = (1n << BigInt(count)) - 1n;
            assert.equal(ops.readBits(view, start, count), Number((initial >> BigInt(start)) & mask));
            ops.writeBits(view, start, count, value);
            const expected = (initial & ~(mask << BigInt(start))) | ((BigInt(value) & mask) << BigInt(start));
            for (let i = 0; i < bytes.length; i++)
                assert.equal(bytes[i], Number((expected >> BigInt(i * 8)) & 255n));
        }
    }
    const empty = new DataView(new ArrayBuffer(0));
    assert.equal(ops.readBits(empty, 0, 0), 0);
    ops.writeBits(empty, 0, 0, -1);
    assert.throws(() => ops.readBits(empty, 1, 0), RangeError);
});

test("批量操作支持有偏移的视图和双向重叠，越界写入保持原字节", () => {
    const backing = Uint8Array.from({ length: 12 }, (_, i) => i);
    const view = Object.freeze(new DataView(backing.buffer, 2, 7)), tail = new DataView(backing.buffer, 4, 6);
    ops.copy(tail, 0, view, 1, 5);
    assert.deepEqual([...backing], [0,1,2,3,3,4,5,6,7,9,10,11]);
    ops.copy(view, 0, tail, 0, 5);
    assert.deepEqual([...backing], [0,1,3,4,5,6,7,6,7,9,10,11]);
    const other = ops.fromString("ABCDEFGH");
    ops.copy(tail, 1, other, 5);
    ops.fill(tail, 4, 255);
    assert.deepEqual([...backing], [0,1,3,4,5,70,71,72,255,255,10,11]);
    ops.copy(tail, 6, view, 7, 0);
    ops.fill(tail, 6, 5, 0);
    const before = backing.slice();
    for (const invalid of [
        () => ops.copy(tail, 0, other, 7, 2), () => ops.copy(tail, 5, other, 0, 2),
        () => ops.fill(tail, 5, 0, 2), () => ops.writeBits(tail, 30, 32, 1),
        () => ops.writeBits(tail, 0, 33, 1), () => ops.writeString(tail, 0, "A", 2),
        () => ops.writeString(tail, 0, "a中"), () => ops.writeVectorF32x3(tail, 0, { X: 1, Y: 2, Z: 3 }),
    ]) {
        assert.throws(invalid, RangeError);
        assert.deepEqual(backing, before);
    }
});

test("字节串保留所有 256 个字节与分块边界", () => {
    const bytes = String.fromCharCode(...Array.from({ length: 256 }, (_, i) => i)).repeat(80);
    const b = ops.fromString(bytes);
    assert.equal(ops.toString(b), bytes);
    assert.equal(ops.readString(b, 53, 16600), bytes.slice(53, 16653));
    assert.equal(ops.readString(b, b.byteLength, 0), "");
    ops.writeString(b, 4, "xy\u0100", 2);
    assert.equal(ops.readString(b, 4, 2), "xy");
    assert.throws(() => ops.fromString("中文"), RangeError);
});
