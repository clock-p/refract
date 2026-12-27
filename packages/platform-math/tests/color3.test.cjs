const test = require("node:test");
const assert = require("node:assert/strict");
const { Color3: C } = require("@clock-p/platform-math/color3");
const { rewriteSource } = require("../transform.cjs");
const viteMath = require("../vite.cjs");

test("Web Color3 保留原通道精度，插值和相等比较逐通道计算", () => {
    assert.deepEqual(Object.keys(C).sort(), "b create equals fromHSV fromHex fromRGB g lerp r toHSV toHex".split(" ").sort());
    assert.deepEqual(C.create(), { R: 0, G: 0, B: 0 });
    const color = C.create(-2, undefined, Infinity);
    assert.deepEqual([C.r(color), C.g(color), C.b(color)], [-2, 0, Infinity]);
    assert.deepEqual(C.fromRGB(-255, undefined, 510), C.create(-1, 0, 2));
    assert.equal(C.equals(C.create(0.1), C.create(0.1 + 1e-10)), false);
    assert.equal(C.r(C.create(0.1)), 0.1);
    assert.ok(C.equals(C.create(-0, Infinity, -Infinity), C.create(0, Infinity, -Infinity)));
    assert.equal(C.equals(C.create(NaN), C.create(NaN)), false);
    assert.deepEqual(C.lerp(C.create(), C.create(1, 2, 3), 0.5), C.create(0.5, 1, 1.5));
    assert.deepEqual(C.lerp(C.create(2), C.create(-2), 1.5), C.create(-4));
});

test("hex 接受三或六位，钳位后输出六位小写十六进制", () => {
    for (const hex of ["aBc", "#aBc", "aabbcc", "#AABBCC"]) {
        assert.deepEqual(C.fromHex(hex), C.fromRGB(170, 187, 204));
    }
    for (const hex of [null, 123, "", "#", " abc", "abc ", "ab\n", "abc\n", "0x123", "##abc", "1234", "12345678", "xyz"]) {
        assert.throws(() => C.fromHex(hex), { message: "Unable to convert characters to hex value" });
    }
    assert.equal(C.toHex(C.create(0, 1, 0)), "00ff00");
    assert.equal(C.toHex(C.fromRGB(171, 205, 239)), "abcdef");
    assert.equal(C.toHex(C.create(Infinity, -Infinity, 2)), "ff00ff");
    assert.throws(() => C.toHex(C.create(0, NaN, 0)), { message: "Unable to convert color to valid hex code" });
    assert.equal(C.toHex(C.create(.5, 128.5 / 255, 0)), "808100");
});

test("HSV 覆盖六个扇区，Web 以零表示纯红色相", () => {
    for (const [h, expected] of [
        [0, [1, 0, 0]], [1 / 6, [1, 1, 0]],
        [2 / 6, [0, 1, 0]], [3 / 6, [0, 1, 1]], [4 / 6, [0, 0, 1]], [5 / 6, [1, 0, 1]],
        [1, [1, 0, 0]],
    ]) assert.deepEqual(C.fromHSV(h, 1, 1), C.create(...expected));
    assert.deepEqual(C.toHSV(C.create(NaN, 0, 1)), [NaN, NaN, NaN]);
    assert.deepEqual(C.toHSV(C.create(Infinity, -Infinity, 0)), [0, 1, 1]);
    assert.deepEqual(C.toHSV(C.create(1, 0.2, 0.2)), [0, 0.8, 1]);
    assert.deepEqual(C.toHSV(C.create(0.5, 0.5, 0.5)), [0, 0, 0.5]);
    assert.deepEqual(C.toHSV({ R: .1, G: .1, B: .1 }), [0, 0, .1]);
    assert.deepEqual(C.toHSV(C.create(0, 2, 0)), [1 / 3, 1, 1]);
    assert.deepEqual(C.toHSV(C.create(0, 0, 2)), [2 / 3, 1, 1]);
    assert.deepEqual(C.toHSV(C.create(1, 0, 1)), [5 / 6, 1, 1]);
});

test("两端检查推断出的平台值，保留宿主赋值和 undefined 比较", () => {
    const imports = 'import { Color3 as C } from "@clock-p/platform-math/color3"; import { Vec3 } from "@clock-p/platform-math/vec3";';
    const code = imports + 'const c = C.create(); circle.BackgroundColor3 = c; const missing = c === undefined; const r = C.r(c); const [h,s,v] = C.toHSV(c); function hsv() { return C.toHSV(c); }';
    for (const target of ["web", "roblox"]) {
        const output = rewriteSource(code, "/shared.ts", target, true).toString();
        assert.match(output, /c\.R/);
        if (target === "roblox") {
            assert.match(output, /\[h,s,v\] = c\.ToHSV\(\)/);
            assert.match(output, /return \(\[\.\.\.c\.ToHSV\(\)\] as \[\s*number,\s*number,\s*number\s*\]\)/);
        }
        for (const bad of [
            'let c: Color3', 'THREE.Color', 'import { Color } from "three"', 'import "three/src/math/Color.js"',
            'import "@clock-p/platform-math/color3-web"', 'const c = C.create(); c.R',
            'declare const other: unknown; const c = C.create(); other !== c',
            'const c = C.create(); c === { R: 0, G: 0, B: 0 }',
            'const c = C.create(); const other = c; c !== other', 'const v = Vec3.create(); v === Vec3.zero',
        ]) assert.throws(() => rewriteSource(imports + bad, "/shared.ts", target, true), /共享源码|空间值比较/);
    }
    const file = "/game/node_modules/shared-game/src/color.ts";
    assert.throws(() => viteMath({ shared: name => name === file }).transform.handler("new Color3()", file), /Color3/);
    assert.equal(viteMath().transform.handler("new Color3()", file), undefined);
});
