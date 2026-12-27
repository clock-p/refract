const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ts = require("typescript");
const { Rng } = require("@clock-p/platform-math/rng");
const { Vec3 } = require("@clock-p/platform-math/vec3");
const transform = require("../transform.cjs");
const { rewriteSource, getMathOperation } = transform;
const viteMath = require("../vite.cjs");

test("Web Rng 同种可复现、高位种子区分、无参流互不撞种且 clone 独立同步", () => {
    assert.deepEqual(Object.keys(Rng).sort(), "clone create nextInteger nextNumber nextUnitVector shuffle".split(" ").sort());

    const a = Rng.create(170926);
    const b = Rng.create(170926);
    const frac = Rng.create(170926.9);
    const high = Rng.create(170926 + 0x100000000);
    assert.notEqual(a, b);

    const seqA = Array.from({ length: 16 }, () => Rng.nextInteger(a, -100, 100));
    const seqB = Array.from({ length: 16 }, () => Rng.nextInteger(b, -100, 100));
    const seqFrac = Array.from({ length: 16 }, () => Rng.nextInteger(frac, -100, 100));
    const seqHigh = Array.from({ length: 16 }, () => Rng.nextInteger(high, -100, 100));
    assert.deepEqual(seqA, seqB);
    assert.deepEqual(seqA, seqFrac);
    assert.notDeepEqual(seqA, seqHigh);

    const forked = Rng.clone(a);
    assert.notEqual(forked, a);
    for (let i = 0; i < 16; i++) {
        assert.equal(Rng.nextNumber(a), Rng.nextNumber(forked));
    }

    // 连续无参创建走自增派生，不撞同流
    const u1 = Rng.create();
    const u2 = Rng.create();
    const s1 = Array.from({ length: 8 }, () => Rng.nextInteger(u1, 0, 1000000));
    const s2 = Array.from({ length: 8 }, () => Rng.nextInteger(u2, 0, 1000000));
    assert.notDeepEqual(s1, s2);

    // 特殊种子（0、负数、NaN）不产生全零或 NaN 死态
    for (const seed of [0, -1, -2147483648, Number.NaN]) {
        const r = Rng.create(seed);
        const v = Rng.nextNumber(r);
        assert.ok(Number.isFinite(v) && v >= 0 && v < 1);
    }
});

test("nextInteger、nextNumber、nextUnitVector 与 shuffle 满足区间、单位球面与置换合同", () => {
    const r = Rng.create(42);
    assert.equal(Rng.nextInteger(r, 7, 7), 7);
    assert.equal(Rng.nextNumber(r, -3.75, -3.75), -3.75);
    const seen = new Set();
    for (let i = 0; i < 400; i++) {
        const n = Rng.nextInteger(r, -3, 3);
        assert.ok(Number.isInteger(n) && n >= -3 && n <= 3);
        seen.add(n);
    }
    assert.equal(seen.size, 7);

    // 全 int32 范围不溢出
    for (let i = 0; i < 200; i++) {
        const n = Rng.nextInteger(r, -2147483648, 2147483647);
        assert.ok(Number.isInteger(n) && n >= -2147483648 && n <= 2147483647);
    }

    for (let i = 0; i < 400; i++) {
        const unit = Rng.nextNumber(r);
        assert.ok(unit >= 0 && unit < 1);
        const ranged = Rng.nextNumber(r, -2.5, 4.5);
        assert.ok(ranged >= -2.5 && ranged < 4.5);
    }

    // 单位向量：长度≈1，覆盖全部 8 个卦限
    let octants = 0;
    for (let i = 0; i < 400; i++) {
        const v = Rng.nextUnitVector(r);
        assert.ok(Math.abs(Vec3.magnitude(v) - 1) < 1e-12);
        const bit = (Vec3.x(v) >= 0 ? 1 : 0) | (Vec3.y(v) >= 0 ? 2 : 0) | (Vec3.z(v) >= 0 ? 4 : 0);
        octants |= 1 << bit;
    }
    assert.equal(octants, 0xff);

    const empty = [];
    Rng.shuffle(r, empty);
    assert.deepEqual(empty, []);
    const one = ["only"];
    Rng.shuffle(r, one);
    assert.deepEqual(one, ["only"]);
    const deck = Array.from({ length: 24 }, (_, i) => i);
    Rng.shuffle(r, deck);
    assert.notDeepEqual(deck, Array.from({ length: 24 }, (_, i) => i));
    assert.deepEqual([...deck].sort((a, b) => a - b), Array.from({ length: 24 }, (_, i) => i));
});

test("Rng.create 重载与 Roblox 一致，直编、源码同步和 inline 拒绝同一展开实参或多余参数", () => {
    const header = 'import { Rng as R } from "@clock-p/platform-math/rng";\n';
    const fileName = path.join(__dirname, "rng-calls.ts");
    const options = { strict: true, noLib: true, types: [], baseUrl: path.join(__dirname, ".."),
        paths: { "@clock-p/platform-math/*": ["*.d.ts"] } };
    function compile(body) {
        const source = header + body;
        const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
        const host = ts.createCompilerHost(options);
        const read = host.getSourceFile.bind(host);
        host.getSourceFile = (name, ...args) => name === fileName ? file : read(name, ...args);
        return { source, file, program: ts.createProgram([fileName], options, host) };
    }
    const typed = compile("function f(seed?: number) { R.create(); R.create(0); R.create(seed); }");
    const diagnostics = typed.program.getSemanticDiagnostics(typed.file);
    assert.deepEqual(diagnostics.map(d => [d.code, typed.source.slice(d.start, d.start + d.length)]), [[2345, "seed"]]);

    for (const [body, message] of [
        ["R.create(1, 2)", /Rng\.create 只接受 0 或 1 个实参/],
        ["R.create(...seeds)", /Rng\.create 不支持展开实参/],
        ["R.nextInteger(...args)", /Rng\.nextInteger 不支持展开实参/],
        ["R.nextNumber(r, ...bounds)", /Rng\.nextNumber 不支持展开实参/],
    ]) {
        const { source, file, program } = compile(body);
        for (const target of ["web", "roblox"]) {
            assert.throws(() => ts.transform(file, [transform(program, { target })]), message);
            assert.throws(() => rewriteSource(source, fileName, target), message);
        }
        const call = file.statements[1].expression;
        assert.throws(() => getMathOperation(ts, program.getTypeChecker(), call), message);
    }
});

test("Roblox 按实际发出的类型、值与 Enum 判定局部遮蔽", () => {
    const imports = 'import { Rng as R } from "@clock-p/platform-math/rng"; '
        + 'import { Vec2 as V } from "@clock-p/platform-math/vec2"; '
        + 'import { CFrame as F } from "@clock-p/platform-math/cframe";\n';
    const lower = body => rewriteSource(imports + body, "/names.ts", "roblox", true).toString();
    assert.match(lower("function f(Random: number, r: R) { return R.nextInteger(r, 1, 6); }"), /r: Random.*r\.NextInteger/);
    assert.match(lower("function f<Random>() { return R.create(); }"), /new Random\(\)/);
    assert.throws(() => lower("function f(Random: number) { return R.create(7); }"), /遮蔽.*Random/);
    assert.throws(() => lower("function f<Random>(r: R) { return R.clone(r); }"), /遮蔽.*Random/);
    assert.match(lower("function f(Vector2: number, a: V, b: V) { return V.fuzzyEq(a, b); }"), /as Vector2/);
    assert.throws(() => lower("function f<Vector2>(a: any, b: any) { return V.fuzzyEq(a, b); }"), /遮蔽.*Vector2/);
    assert.match(lower("function f(Enum: number) { return F.fromEulerAngles(0, 0, 0); }"), /CFrame\.fromEulerAngles\(0, 0, 0\)/);
    assert.throws(() => lower("function f(Enum: number) { return F.fromEulerAngles(0, 0, 0, 'XYZ'); }"), /遮蔽.*Enum/);
});

test("Rng 两端编译降低、句柄 === 合法，且拦截原生 Random / utf8 / TextEncoder / TextDecoder", () => {
    const imports = 'import { Rng as R } from "@clock-p/platform-math/rng"; import { Vec3 } from "@clock-p/platform-math/vec3";\n';
    const valid = imports + [
        "export function sample(items: number[]) {",
        "  const a: R = R.create(7);",
        "  const b = R.clone(a);",
        "  const same = a === b;",
        "  const n = R.nextInteger(a, 1, 6);",
        "  const f0 = R.nextNumber(a);",
        "  const f1 = R.nextNumber(a, -1, 1);",
        "  const dir: Vec3 = R.nextUnitVector(a);",
        "  R.shuffle(a, items);",
        "  return [same, n, f0, f1, Vec3.x(dir)];",
        "}",
    ].join("\n");

    const rbx = rewriteSource(valid, "/shared.ts", "roblox", true).toString();
    assert.doesNotMatch(rbx, /@clock-p\/platform-math/);
    assert.match(rbx, /const a: Random = new Random\(7\)/);
    assert.match(rbx, /a\.Clone\(\)/);
    assert.match(rbx, /a === b/);
    assert.match(rbx, /a\.NextInteger\(1, 6\)/);
    assert.match(rbx, /a\.NextNumber\(\)/);
    assert.match(rbx, /a\.NextNumber\(-1, 1\)/);
    assert.match(rbx, /a\.NextUnitVector\(\)/);
    assert.match(rbx, /a\.Shuffle\(items\)/);

    const web = rewriteSource(valid, "/shared.ts", "web", true).toString();
    assert.match(web, /import \* as __platformRng from "@clock-p\/platform-math\/rng-web"/);
    assert.match(web, /__platformRng\.create\(7\)/);
    assert.match(web, /__platformRng\.clone\(a\)/);
    assert.match(web, /__platformRng\.nextInteger\(a, 1, 6\)/);
    assert.match(web, /__platformRng\.nextUnitVector\(a\)/);
    assert.match(web, /__platformRng\.shuffle\(a, items\)/);

    for (const target of ["web", "roblox"]) {
        for (const [snippet, expected] of [
            ["new Random(1)", "Rng"],
            ["let r: Random", "Rng"],
            ['import "@clock-p/platform-math/rng-web"', "Rng"],
            [imports + "const r = R.create(1); r.NextInteger(1, 2);", "Rng"],
            [imports + "const r = R.create(1); const { a } = r;", "Rng"],
            [imports + 'type T = R["NextInteger"];', "Rng"],
            [imports + "const r = R.create(1); R.equals(r, r);", "未知 Rng 成员"],
            ['utf8.len("a")', "Utf8"],
            ["new TextEncoder()", "Utf8"],
            ["new TextDecoder()", "Utf8"],
            ['import { TextEncoder } from "node:util"', "Utf8"],
            ['import "@clock-p/buffer/utf8-web"', "Utf8"],
            ['import { Utf8 } from "@clock-p/buffer/utf8"; const b = Utf8.encode("a"); b.byteLength;', "Buffer"],
        ]) {
            assert.throws(
                () => rewriteSource(snippet, "/shared.ts", target, true),
                new RegExp(expected),
                `${target}: ${snippet}`,
            );
        }
    }

    const file = "/game/node_modules/shared-game/src/rng.ts";
    assert.throws(() => viteMath({ shared: name => name === file }).transform.handler("new Random()", file), /Rng/);
    assert.throws(() => viteMath({ shared: name => name === file }).transform.handler("new TextEncoder()", file), /Utf8/);
});
