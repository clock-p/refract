const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Math: M } = require("@clock-p/platform-math");
const { rewriteSource } = require("../transform.cjs");
const header = 'import { Math as M } from "@clock-p/platform-math";\n';

test("Web 数值边界、随机重载、噪声与多返回值", () => {
    for (const value of [Number.MIN_VALUE, -Number.MIN_VALUE, Number.MAX_VALUE, 2 ** -1022, -0, -1.5, Infinity]) {
        const [mantissa, exponent] = M.frexp(value);
        assert.ok(Object.is(M.ldexp(mantissa, exponent), value));
    }
    assert.deepEqual(M.modf(-2.75), [-2, -.75]);
    for (const member of ["pow", "min", "max", "sign"]) assert.equal(M[member], Math[member]);
    assert.ok(Number.isNaN(M.clamp(NaN, 0, 2)));
    assert.throws(() => M.random(0));
    assert.throws(() => M.random(1, -1));
    assert.throws(() => M.random(-2147483648, 2147483647));
    assert.ok(M.abs(M.noise(.123) - .10765571147203445) < 1e-6);
    assert.ok(M.abs(M.noise(-1.5, 2.125) - (-.4385032653808594)) < 1e-6);
    assert.equal(M.lerp(Infinity, 1, 1), 1);
});

test("按 import binding 降低，拒绝共享代码的原生入口并保留参数次序", () => {
    const file = path.resolve("example.ts");
    const code = header + "function local(M: {sin(n:number):number}) { return M.sin(1); }\nconst v = M.clamp(f(), g(), h());";
    for (const target of ["roblox", "web"]) {
        const output = rewriteSource(code, file, target, true).toString();
        assert.ok(output.includes("return M.sin(1)"));
        assert.match(output, /\.clamp\(f\(\), g\(\), h\(\)\)/);
        for (const bypass of ["math.floor(1)", "Math.floor(1)", "globalThis.Math.floor(1)", 'globalThis["Math"].floor(1)', 'const {Math: Native} = globalThis; Native.floor(1)']) {
            assert.throws(() => rewriteSource(bypass, file, target, true), /共享源码/);
        }
        for (const expr of [header + "M.round(1)", "Math.round(1)", "math.round(1)", 'globalThis["Math"].round(1)']) {
            assert.throws(() => rewriteSource(expr, file, target, true), /round.*Math\.floor\(x \+ 0\.5\).*Math\.ceil.*Math\.trunc/);
        }
        assert.doesNotThrow(() => rewriteSource("function local(Math: {round(): number}) { return Math.round(); }", file, target, true));
    }
    assert.throws(() => rewriteSource(header+"export const bad = M;",file,"web"), /静态成员名/);
    assert.throws(() => rewriteSource(header+"export { M as Forwarded };",file,"web"), /调用点/);
    assert.throws(() => rewriteSource('const m = require("@clock-p/platform-math");',file,"roblox"), /显式导入/);
});
