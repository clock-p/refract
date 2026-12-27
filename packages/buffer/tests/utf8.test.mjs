import test from "node:test";
import assert from "node:assert/strict";
import { Utf8 } from "../utf8.mjs";
import { encodeIntoBytes } from "../utf8-web.mjs";
import * as bufferWeb from "../web.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { rewriteSource } = require("../transform.cjs");

test("Utf8 覆盖空串、ASCII、多字节中文、代理对 emoji、NUL 与 BOM 往返，且短长路径一致", () => {
    const samples = [
        "",
        "hello_world_123",
        "你好世界",
        "café naïve résumé",
        "😀🎉🚀🐉",
        "a\u0000b\u007fc\u0080d\u07ffe\u0800f\uffffg😀",
        "\ufeffBOM_prefix_中文",
        "short_ascii".repeat(20),
        "长文本混合_中文_😀_café_".repeat(30),
    ];
    const refEncoder = new TextEncoder();
    const refDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

    for (const s of samples) {
        const expectedBytes = refEncoder.encode(s);
        assert.equal(Utf8.byteLength(s), expectedBytes.byteLength);

        const encoded = Utf8.encode(s);
        assert.equal(encoded.byteLength, expectedBytes.byteLength);
        assert.deepEqual([...new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength)], [...expectedBytes]);
        assert.equal(Utf8.decode(encoded), s);

        // 带前导偏移的切片视图写入与解码
        const backing = new Uint8Array(expectedBytes.byteLength + 17).fill(0xcc);
        const view = new DataView(backing.buffer, 5, expectedBytes.byteLength + 6);
        Utf8.writeBuffer(view, 3, s);
        assert.deepEqual([...backing.subarray(8, 8 + expectedBytes.byteLength)], [...expectedBytes]);
        assert.equal(backing[7], 0xcc);
        assert.equal(backing[8 + expectedBytes.byteLength], 0xcc);
        assert.equal(Utf8.decode(view, 3, expectedBytes.byteLength), s);
        assert.equal(refDecoder.decode(backing.subarray(8, 8 + expectedBytes.byteLength)), s);
    }

    // 验证空切片 decode 返回空串
    const b = Utf8.encode("abc");
    assert.equal(Utf8.decode(b, 2, 0), "");
});

test("Utf8 合法性检查、码点计数与 fromCodePoint 覆盖孤立代理项与补充平面", () => {
    assert.equal(Utf8.isValid(""), true);
    assert.equal(Utf8.isValid("你好😀"), true);
    assert.equal(Utf8.codePointCount(""), 0);
    assert.equal(Utf8.codePointCount("abc"), 3);
    assert.equal(Utf8.codePointCount("你好"), 2);
    assert.equal(Utf8.codePointCount("😀🎉"), 2);
    assert.equal(Utf8.codePointCount("a你😀b"), 4);

    // 孤立高/低代理项
    for (const bad of ["\ud800", "\udfff", "a\ud800b", "\udc00\ud800", "😀\ud83d"]) {
        assert.equal(Utf8.isValid(bad), false);
        assert.equal(Utf8.codePointCount(bad), undefined);
        // 与 TextEncoder 对齐：孤立代理项编为 U+FFFD（3 字节 EF BF BD）
        const expected = new TextEncoder().encode(bad);
        assert.equal(Utf8.byteLength(bad), expected.byteLength);
        const encoded = Utf8.encode(bad);
        assert.deepEqual([...new Uint8Array(encoded.buffer)], [...expected]);
        // 长路径下同样对齐
        const longBad = "x".repeat(140) + bad;
        const expectedLong = new TextEncoder().encode(longBad);
        assert.equal(Utf8.byteLength(longBad), expectedLong.byteLength);
        const encodedLong = Utf8.encode(longBad);
        assert.deepEqual([...new Uint8Array(encodedLong.buffer)], [...expectedLong]);
    }

    assert.equal(Utf8.fromCodePoint(), "");
    assert.equal(Utf8.fromCodePoint(65, 0x4f60, 0x1f600), "A你😀");
});

test("短 UTF-8 按切片终点解码，交替复用槽时不带出上一次的码元", () => {
    const ref = new TextDecoder("utf-8", { ignoreBOM: true });
    const encoder = new TextEncoder();
    const storage = new Uint8Array(140).fill(0x80);
    const view = new DataView(storage.buffer, 5, 130);
    for (const text of ["A".repeat(128), "中😀" + "b".repeat(9), "c".repeat(121) + "中😀", "d".repeat(16), "e".repeat(128)]) {
        const encoded = encoder.encode(text);
        storage.set(encoded, 7);
        assert.equal(Utf8.decode(view, 2, encoded.length), text);
    }
    for (const [bytes, count] of [
        [[0x61, 0xc2, 0xa2], 2], [[0xe4, 0xb8, 0xad], 2], [[0xf0, 0x9f, 0x98, 0x80], 3],
        [[0x80, 0xff], 2], [[0xc1, 0xa1], 2], [[0xe4, 0x61, 0xad], 3], [[0xf5, 0x80, 0x80, 0x80], 4],
    ]) {
        storage.set(bytes, 7);
        assert.equal(Utf8.decode(view, 2, count), ref.decode(storage.subarray(7, 7 + count)));
    }
});

test("后端有界编码只写完整码点，遵守非零起点和上限", () => {
    assert.equal(Object.hasOwn(Utf8, "encodeIntoBytes"), false);
    const encoder = new TextEncoder();
    for (const text of ["", "a¢中😀", "x\ud800", "a".repeat(128), "b".repeat(129) + "中😀"]) {
        const encoded = encoder.encode(text);
        const limits = new Set([0, 1, 2, 3, 4, encoded.length, Math.max(0, encoded.length - 1), encoded.length + 1]);
        for (const limit of limits) {
            const storage = new Uint8Array(limit + 8).fill(0xcc);
            const expected = storage.slice();
            const { read, written } = encoder.encodeInto(text, expected.subarray(5, 5 + limit));
            const out = storage.subarray(2);
            assert.equal(encodeIntoBytes(out, 3, limit, text), read === text.length ? written : -1);
            assert.deepEqual(storage, expected);
        }
    }
});

test("Utf8 编译降低：Roblox 零包装直降原生，Web 直降 utf8-web 与 String.fromCodePoint", () => {
    const src = [
        'import { Buffer as B } from "@clock-p/buffer";',
        'import { Utf8 as U } from "@clock-p/buffer/utf8";',
        'export function run(s: string, cps: number[]) {',
        '  const n = U.byteLength(s);',
        '  const n2 = U.byteLength(s + "!");',
        '  const b = U.encode(s);',
        '  U.writeBuffer(b, 0, s);',
        '  const a = U.decode(b);',
        '  const c = U.decode(b, 0, n);',
        '  const ok = U.isValid(s);',
        '  const cnt = U.codePointCount(s);',
        '  const built = U.fromCodePoint(65, ...cps);',
        '  return [n, n2, B.len(b), a, c, ok, cnt, built];',
        '}',
    ].join("\n");

    const rbx = rewriteSource(src, "/check/utf8.ts", "roblox").toString();
    assert.doesNotMatch(rbx, /@clock-p\/buffer/);
    assert.match(rbx, /s\.size\(\)/);
    assert.match(rbx, /\(s \+ "!"\)\.size\(\)/);
    assert.match(rbx, /buffer\.fromstring\(s\)/);
    assert.match(rbx, /buffer\.writestring\(b, 0, s\)/);
    assert.match(rbx, /buffer\.tostring\(b\)/);
    assert.match(rbx, /buffer\.readstring\(b, 0, n\)/);
    assert.match(rbx, /utf8\.len\(s\)\[0\] as number \| undefined !== undefined/);
    assert.match(rbx, /utf8\.len\(s\)\[0\] as number \| undefined/);
    assert.match(rbx, /utf8\.char\(65, \.\.\.cps\)/);

    const web = rewriteSource(src, "/check/utf8.ts", "web").toString();
    assert.match(web, /import \* as __utf8Web from "@clock-p\/buffer\/utf8-web"/);
    assert.doesNotMatch(web, /@clock-p\/buffer\/web"/);
    assert.match(web, /__utf8Web\.byteLength\(s\)/);
    assert.match(web, /__utf8Web\.encode\(s\)/);
    assert.match(web, /__utf8Web\.writeBuffer\(b, 0, s\)/);
    assert.match(web, /__utf8Web\.decode\(b\)/);
    assert.match(web, /__utf8Web\.decode\(b, 0, n\)/);
    assert.match(web, /globalThis\.String\.fromCodePoint\(65, \.\.\.cps\)/);

    // 仅用 fromCodePoint 时 Web 不引入 utf8-web
    const onlyCp = 'import { Utf8 } from "@clock-p/buffer/utf8"; export const s = Utf8.fromCodePoint(65);';
    const webCp = rewriteSource(onlyCp, "/check/cp.ts", "web").toString();
    assert.doesNotMatch(webCp, /utf8-web/);
    assert.match(webCp, /globalThis\.String\.fromCodePoint\(65\)/);

    // 非法用法与遮蔽报错
    const header = 'import { Utf8 as U } from "@clock-p/buffer/utf8";\n';
    for (const target of ["web", "roblox"]) {
        for (const bad of [
            "const f = U.encode;",
            "U.decode(b, 0);",
            "U.byteLength(...args);",
            "export { U };",
            "type T = U;",
        ]) assert.throws(() => rewriteSource(header + bad, "/check/bad.ts", target), /Utf8/);
    }
    assert.throws(() => rewriteSource(header + "function f(utf8: number) { return U.isValid('a'); }", "/check/s.ts", "roblox"), /遮蔽/);
    assert.throws(() => rewriteSource(header + "function f(buffer: number) { return U.encode('a'); }", "/check/s.ts", "roblox"), /遮蔽/);

    // 确认 backingBytes 复用路径正常
    const raw = bufferWeb.fromString("abc");
    assert.equal(Utf8.decode(raw), "abc");
});
