const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ts = require("typescript");
const { DeterministicRng: D } = require("@clock-p/platform-math/rng");
const transform = require("../transform.cjs");

test("开局与续用整数状态分开，完整周期边界和大整数不丢位", () => {
    const max = 2147483646n;
    for (const seed of [0, 1, 2147483645, 2147483646, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
        for (const offset of [0, 1597, Number.MAX_SAFE_INTEGER]) {
            const expected = Number((BigInt(seed) + BigInt(offset)) % max + 1n);
            assert.equal(D.initialState(seed, offset), expected);
            assert.equal(D.getState(D.create(seed, offset)), expected);
            assert.equal(D.nextState(expected), Number(BigInt(expected) * 16807n % (max + 1n)));
        }
    }
    const r = D.create(3, 1597);
    assert.equal(D.getState(r), 1601);
    assert.equal(D.nextNumber(r), 26908007 / 2147483647);
    const restored = D.fromState(26908007);
    const clone = D.clone(r);
    assert.equal(D.nextNumber(restored), 1271307779 / 2147483647);
    assert.equal(D.getState(r), 26908007);
    assert.equal(D.getState(clone), 26908007);
    assert.equal(D.nextNumber(clone), D.nextNumber(r));
    assert.equal(D.getState(clone), D.getState(restored));
});

test("整数闭区间、拒绝尾部和洗牌使用固定序列", () => {
    const r = D.create(3, 1597);
    assert.equal(D.nextInteger(r, 1, 6), 6);
    const items = [1, 2, 3, 4, 5, 6];
    D.shuffle(r, items);
    assert.deepEqual(items, [2, 4, 3, 5, 1, 6]);
    assert.equal(D.getState(r), 1188970022);
    assert.equal(D.nextInteger(r, -5, -5), -5);
    assert.throws(() => D.nextInteger(r, 1, 0));
    assert.throws(() => D.nextInteger(r, 0, D.MAX_STATE));
    const tail = D.fromState(26908007);
    // 前两次 1271307779 和 1555037650 超出整组上限，取第三次。
    assert.equal(D.nextInteger(tail, 0, 1100000000), 641799560);
});

test("混合导入只降级宿主流，保留共享类、类型和别名", () => {
    const header = 'import { Rng as H, DeterministicRng as D } from "@clock-p/platform-math/rng";';
    const source = header + '\nconst h: H = H.create(); const d: D = D.create(H.nextInteger(h, 1, D.MAX_STATE));';
    const file = path.resolve(__dirname, "mixed.ts");
    const options = { noLib: true, types: [], module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...args) => name === file
        ? ts.createSourceFile(file, source, options.target, true) : read(name, ...args);
    const program = ts.createProgram([file], options, host);
    for (const target of ["roblox", "web"]) {
        const rewritten = transform.rewriteSource(source, file, target, true).toString();
        const result = ts.transform(program.getSourceFile(file), [transform(program, { target })]);
        const emitted = ts.createPrinter().printFile(result.transformed[0]);
        result.dispose();
        for (const text of [rewritten, emitted]) {
            assert.match(text, /DeterministicRng as D/);
            assert.match(text, /D\.create\(/);
            assert.doesNotMatch(text, /H\.create/);
            assert.match(text, target === "roblox" ? /h\.NextInteger/ : /__platformRng\.nextInteger/);
        }
    }
    const js = transform.rewriteSource(header + ' D.create(H.nextInteger(H.create(),1,10))', "mixed.mjs", "web").toString();
    assert.doesNotMatch(js, /Rng as H|import type/);
    assert.match(js, /DeterministicRng as D/);
});
