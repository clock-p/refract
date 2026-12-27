const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const ts = require("typescript");
const primitives = require("@clock-p/primitives/transform");
const rewriteSource = require("@clock-p/primitives/rewrite");
const platformPrimitives = require("@clock-p/primitives/vite");
const packages = ["platform-math", "buffer", "skeleton", "runtime"];
const leaves = packages.map(name => require("@clock-p/" + name + "/transform"));
const options = { profiler: false, stripInfo: true };
const directives = "//!native\n//!optimize 2\n";
const mixed = directives + [
    'import { Math } from "@clock-p/platform-math";',
    'import { Buffer } from "@clock-p/buffer";',
    'import { Bone } from "@clock-p/skeleton";',
    'import { Clock } from "@clock-p/runtime/clock";',
    'import { Log } from "@clock-p/runtime/log";',
    'import { Profiler } from "@clock-p/runtime/profiler";',
    'function __platformMath_modf(x:number) { return x; }',
    'function __platformMath_frexp(x:number) { return x; }',
    'export function sample(b:Bone, bytes:Buffer, x:number){',
    '    Log.info(Bone.getParent(b), Math.modf(x), Math.clamp(x, 0, 1), Buffer.readBits(bytes, 0, 5), __platformMath_frexp(x));',
    '    Profiler.begin(Bone.getName(b)); Profiler.end();',
    '    return __platformMath_modf(x) * Clock.nowMs();',
    '}',
].join("\n");
const live = directives + [
    'import { Math } from "@clock-p/platform-math";',
    'import { Bone } from "@clock-p/skeleton";',
    'import { Log } from "@clock-p/runtime/log";',
    'export function sample(b:Bone, x:number){',
    '    Log.info(Bone.getParent(b), Math.frexp(x));',
    '    const parent = Bone.getParent(b); const parts = Math.frexp(x); return parent === undefined ? 0 : parts[0];',
    '}',
].join("\n");
const deadWeb = /@clock-p\/(?:buffer|platform-math|skeleton)\/web\b|profiler-web/;
const deadRoblox = /__platformMath_modf_+|__platformSkeleton_getParent|debug\.profile|buffer\.readbits|math\.clamp/;
const simple = {
    march: directives + 'import { Math } from "@clock-p/platform-math";\nexport function step(x:number){return Math.floor(x)}',
    crowd: directives + ['import {Buffer} from "@clock-p/buffer";', 'import {Math} from "@clock-p/platform-math";',
        'export function step(b:Buffer){return Math.floor(Buffer.readF32(b, 0))}'].join("\n"),
    buffer: directives + 'import {Buffer} from "@clock-p/buffer";\nexport function size(b:Buffer){return Buffer.len(b)}',
    skeleton: directives + 'import {Bone} from "@clock-p/skeleton";\nexport function name(b:Bone){return Bone.getName(b)}',
    clock: directives + 'import {Clock} from "@clock-p/runtime/clock";\nexport function seconds(){return Clock.nowSeconds()}',
};
function project(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clockp-primitives-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "src"));
    const scope = path.join(dir, "node_modules/@clock-p");
    fs.mkdirSync(scope, { recursive: true });
    for (const name of [...packages, "primitives"]) {
        const mod = path.dirname(require.resolve("@clock-p/" + name + "/transform"));
        fs.symlinkSync(mod, path.join(scope, name), "junction");
    }
    fs.symlinkSync(path.resolve(__dirname, "../node_modules/@rbxts"), path.join(dir, "node_modules/@rbxts"), "junction");
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"primitives-acceptance","private":true}');
    return dir;
}
function printFiles(program, files, config, factories) {
    const result = ts.transform(files, factories.map(create => create(program, config, { ts })));
    const printer = ts.createPrinter();
    try { return result.transformed.map(file => printer.printFile(file)); }
    finally { result.dispose(); }
}
function rbxtsc(dir, plugins) {
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            noLib: true, strict: true, skipLibCheck: true, target: "ESNext", module: "commonjs", moduleResolution: "Node",
            moduleDetection: "force", allowSyntheticDefaultImports: true, rootDir: "src", outDir: "out",
            typeRoots: ["node_modules/@rbxts"], types: ["types", "compiler-types"], plugins,
        }, include: ["src", ...["buffer", "platform-math", "skeleton"].map(name => "node_modules/@clock-p/" + name + "/roblox.d.ts")],
        rbxts: { luau: true },
    }));
    const run = spawnSync(process.execPath, [require.resolve("roblox-ts/out/CLI/cli.js"), "-p", dir, "--type", "package"],
        { cwd: dir, encoding: "utf8" });
    if (run.error) throw run.error;
    return { status: run.status, log: run.stdout + run.stderr };
}
const aggregate = [{ transform: "@clock-p/primitives/transform", type: "program", ...options }];

test("共享位运算在 Vite、两种门禁、双端 rewrite 与 rbxtsc 上报告同一操作符位置", async t => {
    const dir = project(t);
    const file = path.join(dir, "src/bits.ts");
    const compiler = require.resolve("roblox-ts/package.json");
    const container = require.resolve("@clock-p/compiler/containers");
    const { checkShared } = require("../check-shared");
    const { build } = await import("vite");
    const vite = shared => build({ root: dir, configFile: false, logLevel: "silent", plugins: platformPrimitives({ shared }),
        build: { write: false, lib: { entry: file, formats: ["es"] } } });
    for (const [expr, column, hint] of [
        ["return ~x", 10, "(x ^ 0xffffffff) >>> 0"],
        ["return x >> 1", 12, ">>>"],
        ["x >>= 1", 5, ">>>="],
    ]) {
        const source = "export function sample(x: number) {\n  " + expr + ";\n}";
        fs.writeFileSync(file, source);
        const location = file + ":2:" + column;
        const matches = error => error.message.includes(location) && error.message.includes(hint);
        await assert.rejects(vite(id => id === file), matches);
        for (const target of ["web", "roblox"]) {
            assert.throws(() => rewriteSource(source, file, target, { enforce: true }), matches);
            assert.doesNotThrow(() => rewriteSource(source, file, target));
        }
        for (const mode of ["basic", "full"]) {
            assert.throws(() => checkShared({cwd: dir, files: [file], compiler, mode,
                containerTransform: mode === "full" ? container : undefined}), matches);
        }
        const compiled = rbxtsc(dir, [{ ...aggregate[0], enforce: true }]);
        assert.notEqual(compiled.status, 0, compiled.log);
        assert.ok(matches(new Error(compiled.log)), compiled.log);
    }
    await vite(() => false);
    const host = rbxtsc(dir, aggregate);
    assert.equal(host.status, 0, host.log);
});

test("u32 第 31 位、掩码和位移在 Node 与 Lune 完全一致", async t => {
    const dir = project(t), file = path.join(dir, "src/bits.ts");
    fs.writeFileSync(file, [
        "export function sample() {",
        "  let mask = 1; mask <<= 31;",
        "  const high = mask >>> 0;",
        "  mask |= 0xf0; mask &= 0x800000fc; mask ^= 0x0c; mask >>>= 0;",
        "  return [high, high >>> 31, high >>> 0, (1 << 0) >>> 0, (high | 3) >>> 0,",
        "    (high & 0xff) >>> 0, (high ^ 0xffffffff) >>> 0, mask, mask >>> 31];",
        "}",
    ].join("\n"));
    const { build } = await import("vite");
    await build({ root: dir, configFile: false, logLevel: "silent", plugins: platformPrimitives({shared: id => id === file}),
        build: { outDir: "web", lib: { entry: file, formats: ["es"], fileName: () => "bits.mjs" } } });
    const values = (await import(require("node:url").pathToFileURL(path.join(dir, "web/bits.mjs")).href)).sample();
    const expected = [2147483648, 1, 2147483648, 1, 2147483651, 0, 2147483647, 2147483900, 1];
    assert.deepEqual(values, expected);
    const compiled = rbxtsc(dir, [{ ...aggregate[0], enforce: true }]);
    assert.equal(compiled.status, 0, compiled.log);
    fs.writeFileSync(path.join(dir, "verify.luau"), 'print(table.concat(require("./out/bits").sample(), ","))');
    const lune = spawnSync("lune", ["run", "verify.luau"], {cwd: dir, encoding: "utf8"});
    assert.equal(lune.status, 0, lune.stderr);
    assert.deepEqual(lune.stdout.trim().split(",").map(Number), values);
});
const independent = packages.map(name => ({ transform: require.resolve("@clock-p/" + name + "/transform"), type: "program", ...options }));
function once(text, mark) { assert.equal(text.split(mark).length, 2, text); }

test("单文件作者检查优先读取 consumer 的 Skeleton 声明，缺包时从同级包解析", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clockp-skeleton-types-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "shared.ts");
    const source = 'import type {Bone} from "@clock-p/skeleton"; export function name(b:Bone){return b.name}';
    const inspect = () => leaves[0].rewriteSource(source, file, "web", true);
    assert.throws(inspect, /共享源码.*Bone/);
    const installed = path.join(dir, "node_modules/@clock-p/skeleton");
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "package.json"), '{"exports":{"./transform":"./transform.cjs"}}');
    fs.writeFileSync(path.join(installed, "transform.cjs"), "");
    fs.writeFileSync(path.join(installed, "index.d.ts"), "export interface Bone { name: string }");
    assert.doesNotThrow(inspect);
});

test("源码同步保留作者函数、合法引用与 postprocess 调用合同", () => {
    const file = "/virtual/shared.ts";
    assert.equal(primitives.rewriteSource, rewriteSource);
    assert.throws(() => rewriteSource("os.clock()", file, "roblox", { shared: () => true }), /Clock/);
    let calls = 0;
    const custom = { postprocess: text => { calls++; return text.replace("before", "after"); } };
    assert.equal(rewriteSource('export const label = "before"', file, "roblox", custom), 'export const label = "after"');
    assert.equal(calls, 1);
    assert.equal(rewriteSource("export const x = 1", file, "web"), undefined);
    for (const target of ["roblox", "web"]) {
        const output = rewriteSource(mixed, file, target, options);
        assert.match(output, /function __platformMath_modf\(x/);
        assert.match(output, /function __platformMath_frexp\(x/);
        assert.doesNotMatch(output, target === "roblox" ? deadRoblox : deadWeb);
        if (target === "roblox") {
            const retained = rewriteSource(live, file, target, options);
            once(retained, "function __platformSkeleton_getParent(");
            once(retained, "function __platformMath_frexp(");
        }
    }
    // 后处理可新增同名形状的作者函数。只有叶子真正生成的函数属于本轮裁剪。
    const body = 'import {Log} from "@clock-p/runtime/log"; Log.info(__platformMath_modf(1));';
    const edited = rewriteSource(body, file, "roblox", { ...options, postprocess: s => 'function __platformMath_modf(n:number){return n}\n' + s });
    assert.match(edited, /function __platformMath_modf/);
});

test("多文件 TS Program 逐字节对比四个独立插件与聚合入口", t => {
    const dir = project(t), names = [];
    for (const [name, code] of Object.entries({ mixed, live, ...simple })) {
        const file = path.join(dir, "src", name + ".ts"); fs.writeFileSync(file, code); names.push(file);
    }
    const program = ts.createProgram(names, { target: ts.ScriptTarget.ESNext, strict: true, noLib: true, types: [] });
    const files = names.map(name => program.getSourceFile(name));
    for (const target of ["roblox", "web"]) {
        const config = { target, ...options };
        const combined = printFiles(program, files, config, [primitives]);
        const separate = printFiles(program, files, config, leaves);
        for (const [i, name] of names.entries()) {
            const result = combined[i];
            assert.equal(result, separate[i], name);
            if (name.endsWith("mixed.ts")) {
                const [runtimeFirst] = printFiles(program, [files[i]], config, [leaves[3], ...leaves.slice(0, 3)]);
                for (const output of [result, runtimeFirst]) {
                    assert.doesNotMatch(output, target === "roblox" ? deadRoblox : deadWeb);
                    assert.match(output, /function __platformMath_modf\(x/);
                    assert.match(output, /function __platformMath_frexp\(x/);
                }
            }
            if (target === "roblox") {
                once(result, "//!native"); once(result, "//!optimize 2");
                if (name.endsWith("live.ts")) {
                    once(result, "function __platformSkeleton_getParent(");
                    once(result, "function __platformMath_frexp(");
                }
            }
        }
    }
});

test("Vite 虚拟作者模块在摇树前清除三个合成 /web 后端", async t => {
    const dir = project(t), file = path.join(dir, "src/virtual.ts");
    const { build } = await import("vite");
    let observed, checked = false;
    const loader = { name: "source", resolveId: id => id === file ? file : undefined, load: id => id === file ? mixed : undefined };
    const observe = { name: "after-primitives", enforce: "pre", transform(code, id) { if (id === file) observed = code; } };
    const plugins = platformPrimitives({ ...options, shared: id => { if (id === file) checked = true; return id === file; } });
    const result = await build({ root: dir, configFile: false, logLevel: "silent", plugins: [loader, plugins, observe],
        build: { write: false, minify: false, lib: { entry: file, formats: ["es"] } } });
    const chunk = (Array.isArray(result) ? result[0] : result).output.find(o => o.type === "chunk");
    assert.ok(checked); assert.ok(observed);
    assert.doesNotMatch(observed, deadWeb);
    assert.doesNotMatch(Object.keys(chunk.modules).join("\n"), /(?:skeleton|buffer|platform-math)\/web\.mjs/);
    assert.match(chunk.code, /globalThis\.performance\.now\(\)/);
    t.diagnostic(chunk.code.split("\n").find(line => line.includes("globalThis.performance.now")).trim());
});

test("rbxtsc 通过无扩展名入口编译，与四插件逐字节相同，直编与同步各保留一份文件指令", t => {
    const dir = project(t);
    const sources = { mixed, live, ...simple };
    for (const [name, source] of Object.entries(sources)) {
        const file = path.join(dir, "src", name + ".ts");
        fs.writeFileSync(file, source);
        fs.writeFileSync(path.join(dir, "src", name + "Sync.ts"), rewriteSource(source, file, "roblox", options));
    }
    const run = rbxtsc(dir, aggregate); assert.equal(run.status, 0, run.log);
    const read = name => fs.readFileSync(path.join(dir, "out", name + ".luau"), "utf8");
    const outputs = new Map();
    for (const name of Object.keys(sources)) {
        const output = read(name); outputs.set(name, output);
        if (name === "mixed") t.diagnostic(output.split("\n").find(line => line.includes("return __platformMath_modf")).trim());
        for (const text of [output, read(name + "Sync")]) {
            assert.ok(text.startsWith("--!native\n--!optimize 2"), text);
            once(text, "--!native"); once(text, "--!optimize 2");
            if (name === "mixed") {
                assert.doesNotMatch(text, deadRoblox);
                assert.match(text, /return __platformMath_modf\(x\) \* \(os\.clock\(\) \* 1000\)/);
            }
            if (name === "live") {
                once(text, "function __platformSkeleton_getParent("); once(text, "function __platformMath_frexp(");
            }
        }
    }
    fs.rmSync(path.join(dir, "out"), { recursive: true });
    const separate = rbxtsc(dir, independent); assert.equal(separate.status, 0, separate.log);
    for (const [name, output] of outputs) assert.equal(read(name), output, name);
});

test("作者 .d.ts 中非法重导出使真实 rbxtsc 非零退出", t => {
    const dir = project(t);
    fs.writeFileSync(path.join(dir, "src/sample.ts"), "export const sample = 1;");
    for (const [i, [api, spec, diagnostic]] of [
        ["Math", "platform-math", /Platform Math|显式导入/], ["Buffer", "buffer", /Buffer/],
        ["Bone", "skeleton", /Skeleton/], ["Clock", "runtime/clock", /runtime/],
    ].entries()) {
        fs.writeFileSync(path.join(dir, "src/author.d.ts"), 'export {' + api + '} from "@clock-p/' + spec + '";');
        for (const plugins of [aggregate, [independent[i]]]) {
            const run = rbxtsc(dir, plugins);
            assert.notEqual(run.status, 0, run.log); assert.match(run.log, /author\.d\.ts/); assert.match(run.log, diagnostic);
            assert.doesNotMatch(run.log, /transformer.*not found/i);
            t.diagnostic(api + (plugins === aggregate ? " 聚合" : " 独立") + "编译的 rbxtsc 退出码 " + run.status);
        }
    }
});
