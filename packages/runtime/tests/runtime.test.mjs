import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { createRequire } from "node:module";
import ts from "typescript";
import { Profiler } from "@clock-p/runtime/profiler";
import * as hooks from "@clock-p/runtime/profiler-web";
import { Json } from "@clock-p/runtime/json";
import { Clock } from "@clock-p/runtime/clock";
import { Log } from "@clock-p/runtime/log";

const require = createRequire(import.meta.url);
const transform = require("@clock-p/runtime/transform");
const file = path.resolve("sample.ts");
const header = [
    'import { Profiler as P } from "@clock-p/runtime/profiler";',
    'import { Json as J } from "@clock-p/runtime/json";',
    'import { Log as L } from "@clock-p/runtime/log";',
].join("\n") + "\n";
function rewrite(source, target, options) {
    return transform.rewriteSource(source, file, target, options).toString();
}
function ast(source, target, options, factories = [transform]) {
    const settings = { noLib: !source.includes("..."), types: [], target: ts.ScriptTarget.ESNext, strict: true };
    const host = ts.createCompilerHost(settings), read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...args) => name === file ? ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) : read(name, ...args);
    const program = ts.createProgram([file], settings, host);
    const result = ts.transform(program.getSourceFile(file), factories.map(factory => factory(program, { target, ...options }, { ts })));
    try { return ts.createPrinter().printFile(result.transformed[0]); }
    finally { result.dispose(); }
}
const compilers = [rewrite, ast];

test("直接导入 Clock 按宿主毫秒与秒读数，每次调用只读取一次", t => {
    let reads = 0;
    t.mock.method(performance, "now", () => { reads++; return 1250; });
    assert.ok(Object.isFrozen(Clock));
    assert.equal(Clock.nowMs(), 1250);
    assert.equal(Clock.nowSeconds(), 1.25);
    assert.equal(reads, 2);
});

test("两条 Clock 降低路径保留完整调用、乘法结合顺序与单次求值", () => {
    const clockImport = 'import {Clock as C} from "@clock-p/runtime/clock";\n';
    for (const compile of compilers) for (const target of ["roblox", "web"]) {
        const method = target === "web" ? "nowSeconds" : "nowMs";
        const raw = target === "web" ? "globalThis.performance.now()" : "os.clock()";
        const product = raw + (target === "web" ? " * 0.001" : " * 1000");
        const call = "C." + method + "( /* time */ )";
        for (const context of ["x * TIME", "x / TIME", "x % TIME", "TIME ** x", "x ** TIME", "-TIME",
            "!TIME", "typeof TIME", "TIME.valueOf()", "TIME[k]", "TIME()", "TIME`tag`"]) {
            const result = compile(clockImport + "const sample = " + context.replace("TIME", call) + ";", target);
            assert.ok(result.includes("(" + product + ")"), result);
            assert.equal(result.split(raw).length, 2, result);
        }
        for (const context of ["TIME", "TIME * x", "TIME / x", "x + TIME", "TIME < x", "f(TIME)"]) {
            const result = compile(clockImport + "const sample = " + context.replace("TIME", call) + ";", target);
            assert.ok(result.includes(context.replace("TIME", product)), result);
        }
        const bare = target === "web" ? "nowMs" : "nowSeconds";
        assert.match(compile(clockImport + "const direct = C." + bare + "();", target), /(?:performance\.now|os\.clock)\(\);/);
        for (const bad of ["C.nowMs(1)", "C.nowSeconds(...xs)", "C.nowMs", "C.unknown()"]) {
            assert.throws(() => compile(clockImport + "const x = " + bad + ";", target), /\[runtime\]/);
        }
        const shadow = target === "web" ? "globalThis" : "os";
        const source = clockImport + header + "function f(" + shadow + ":number){L.info(C.nowMs());}";
        assert.throws(() => compile(source, target), /遮蔽/);
        assert.doesNotMatch(compile(source, target, { stripInfo: true }), /\.clock\(|performance\.now\(/);
    }
});
const coreLog = header + 'import {Math} from "@clock-p/platform-math"; import {Buffer} from "@clock-p/buffer";\n'
    + 'const __platformMath = 8; export const authored = __platformMath;\n'
    + 'export function sample(b: Buffer, x: number) { L.info(Math.clamp(x, 0, 1), Buffer.readBits(b, 0, 5)); }';
const mathBackend = /@clock-p\/platform-math\/web/;
const bufferBackend = /@clock-p\/buffer\/web/;

test("Node facade 保持 live hooks、原始实参求值及 console 接收器", t => {
    t.after(() => hooks.setProfilerHooks(undefined));
    assert.ok([Profiler, Json, Log].every(Object.isFrozen));
    const observations = [];
    const host = { begin: label => observations.push(label), end: () => observations.push("end") };
    hooks.setProfilerHooks(host);
    assert.equal(hooks.begin, host.begin);
    Profiler.begin("A");
    Profiler.end();
    assert.throws(() => hooks.setProfilerHooks({ begin() { } }), TypeError);
    assert.equal(hooks.end, host.end);
    hooks.setProfilerHooks(undefined);
    let evaluated = 0;
    Profiler.begin(String(++evaluated));
    assert.equal(evaluated, 1);
    assert.deepEqual(observations, ["A", "end"]);
    const log = t.mock.method(console, "log", () => { });
    const warn = t.mock.method(console, "warn", () => { });
    Log.info(1, "ok"); Log.warn("w");
    assert.deepEqual(log.mock.calls[0].arguments, [1, "ok"]);
    assert.deepEqual(warn.mock.calls[0].arguments, ["w"]);
});

test("Node Json 单参回退与原生 JSON 输入合同", () => {
    const value = { text: "苹果🐳", list: [true, 0] };
    assert.deepEqual(Json.decode(Json.encode(value)), value);
    assert.equal(Json.encode({ n: 3 }, () => 2, 9), '{"n":3}');
    assert.equal(Json.decode("1", () => 2), 1);
    assert.equal(Json.encode(undefined), undefined);
    assert.throws(() => Json.decode("{"), SyntaxError);
});

test("两条编译路径按平台降低嵌套调用，保持一次求值与实际输出的宿主名", () => {
    const source = header + 'P.begin("frame"); L.info(J.decode(J.encode(value()))); L.warn(1); P.end();';
    for (const compile of compilers) {
        const web = compile(source, "web");
        assert.match(web, /globalThis\.console\.log\(globalThis\.JSON\.parse\(globalThis\.JSON\.stringify\(value\(\)\)\)\)/);
        assert.doesNotMatch(web, /profile|import|@clock-p/);
        const on = compile(source, "web", { profiler: true });
        assert.match(on, /import \{ begin as __runtimeProfileBegin, end as __runtimeProfileEnd \} from "@clock-p\/runtime\/profiler-web"/);
        assert.match(on, /__runtimeProfileBegin\("frame"\)/);
        assert.match(on, /__runtimeProfileEnd\(\)/);
        const roblox = compile(source, "roblox");
        assert.equal(roblox.match(/GetService\(/g)?.length, 1);
        assert.match(roblox, /print\(__runtimeHttpService\.JSONDecode\(__runtimeHttpService\.JSONEncode\(value\(\)\)\)\)/);
        assert.match(roblox, /debug\.profilebegin\("frame"\)/);
        assert.match(roblox, /debug\.profileend\(\)/);
        assert.match(roblox, /warn\(1\)/);
    }
});

test("开启采样的原生 ESM 读取最新的具名活绑定，直接调用两个独立回调", async t => {
    t.after(() => hooks.setProfilerHooks(undefined));
    const backend = new URL("../profiler-web.mjs", import.meta.url).href;
    for (const compile of compilers) {
        const out = compile(header + 'export function run(__runtimeProfileBegin) { P.begin(__runtimeProfileBegin); P.end(); }',
            "web", { profiler: true });
        assert.match(out, /begin as __runtimeProfileBegin_1/);
        const source = out.replace("@clock-p/runtime/profiler-web", backend);
        const { run } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
        const observed = [];
        hooks.setProfilerHooks({
            begin(label) { observed.push([this, label]); },
            end() { observed.push([this, "end"]); },
        });
        run("A");
        hooks.setProfilerHooks(undefined);
        run("B");
        assert.deepEqual(observed, [[undefined, "A"], [undefined, "end"]]);
    }
});

test("保留 Luau 指令、指令序言与前导 import，在后置 import 之前初始化模块缓存", () => {
    const head = '//!native\n//!optimize 2\n';
    for (const compile of compilers) for (const directive of ["", '"use strict";\n']) {
        const source = head + directive + header + 'import { first } from "./side";\n'
            + 'export const value = J.encode(first);\nimport { late } from "./late";\n'
            + 'export function f(game: number, \\u005f_runtimeHttpService: string) { return J.decode(__runtimeHttpService); }';
        const out = compile(source, "roblox");
        assert.ok(out.startsWith(head), out);
        for (const marker of ["//!native", "//!optimize 2"]) assert.equal(out.split(marker).length, 2);
        const idx = out.indexOf("const __runtimeHttpService_1 = game.GetService");
        assert.ok(out.indexOf('from "./side"') < idx && idx < out.indexOf("export const value"), out);
        assert.ok(out.indexOf("export const value") < out.indexOf('from "./late"'));
        assert.match(out, /__runtimeHttpService_1\.JSONDecode\(__runtimeHttpService\)/);
        if (directive) assert.ok(out.indexOf('"use strict";') < idx);
    }
});

test("先验证作者源码再裁剪整棵实参子树，宿主遮蔽只检查保留的操作", () => {
    const side = header + 'const game = 1, debug = 2, print = 3, warn = 4, globalThis = 5;'
        + 'P.begin(J.encode(effect())); L.info(L.warn(effect()));';
    for (const compile of compilers) for (const target of ["web", "roblox"]) {
        assert.doesNotMatch(compile(side, target, { profiler: false, stripInfo: true }), /effect\(|GetService|profiler-web/);
        for (const body of ["L.info(P.end());", "const v = P.begin('x');", "1 && P.end();", "const f = () => P.end();",
            "P.end(1);", "P.begin(...['x']);", "P.begin(42);", "J.encode();", "J.decode(...['x']);",
            "L.info(J.encode(1, 2));", "const p = P;", "const b = P.begin;", "const {warn} = L;",
            "export { J };", "J?.encode(1);", "P['end']();"]) {
            assert.throws(() => compile(header + body, target, { profiler: false, stripInfo: true }), /\[runtime\]/, body);
        }
        for (const source of [
            'import P from "@clock-p/runtime/profiler";', 'import * as J from "@clock-p/runtime/json";',
            'import { Other } from "@clock-p/runtime/log";', 'export {Log} from "@clock-p/runtime/log";',
            'export * from "@clock-p/runtime/json";', 'import P = require("@clock-p/runtime/profiler");',
            'void import("@clock-p/runtime/json");',
        ]) assert.throws(() => compile(source, target), /\[runtime\]/, source);
        assert.match(compile(header + 'function f(P: { end(): number }) { return P.end(); }', target), /return P.end\(\)/);
    }
});

test("晚导入时文件头只出现一次，首个函数继续持有自己的 JSDoc", () => {
    const source = '//!native\n//!optimize 2\n/** service caller */\nexport function run() { /* body */ return J.encode(1); }\n' + header;
    for (const compile of compilers) {
        const out = compile(source, "roblox");
        assert.equal(out.split("//!native").length, 2, out);
        assert.equal(out.split("//!optimize 2").length, 2, out);
        assert.ok(out.indexOf("game.GetService") < out.indexOf("/** service caller */"), out);
        assert.match(out, /\/\*\* service caller \*\/\s*export function run/);
        assert.match(out, /\/\* body \*\//);
    }
});

test("作者的声明文件即使不参与 emit 也不能重导出原语", () => {
    const declaration = path.resolve("authored.d.ts");
    const source = 'export { Log } from "@clock-p/runtime/log";';
    const settings = { noLib: true, noResolve: true, types: [] };
    const host = ts.createCompilerHost(settings);
    host.getSourceFile = name => name === declaration
        ? ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true) : undefined;
    const program = ts.createProgram([declaration], settings, host);
    for (const target of ["roblox", "web"]) {
        const factory = transform(program, { target }, { ts });
        assert.throws(() => ts.transform(program.getSourceFile(declaration), [factory]), /\[runtime\]/);
        assert.throws(() => transform.rewriteSource(source, declaration, target), /\[runtime\]/);
    }
});

test("宿主遮蔽按值空间和使用位置检查，为两个平台选择正确的表达式空值", () => {
    for (const compile of compilers) {
        for (const [target, body] of [
            ["web", "function f(globalThis:number){ L.warn(1) }"],
            ["roblox", "const game=1; J.encode(1);"], ["roblox", "function f(debug:number){ P.end() }"],
            ["roblox", "function f(print:number){ L.info(1) }"], ["roblox", "function f(warn:number){ L.warn(1) }"],
        ]) assert.throws(() => compile(header + body, target), /遮蔽/, body);
        assert.doesNotThrow(() => compile(header + "type game = number; function f(game:number){ return J.encode(game) }", "roblox"));
        assert.throws(() => compile(header + "function f(undefined:number){return L.info(1)}", "roblox", { stripInfo: true }), /undefined/);
        const source = header + 'const f = () => L.info(tick()); const b = (L.info(tick()), true); const c=L.info(tick()) ** 2;';
        assert.doesNotMatch(compile(source, "roblox", { stripInfo: true }), /void 0|tick/);
        const web = compile(source, "web", { stripInfo: true });
        assert.match(web, /\(void 0\) \*\* 2/);
        assert.doesNotMatch(web, /tick/);
        assert.doesNotThrow(() => new vm.Script(web));
        assert.match(compile(header + "const f = () => L.info(1);", "roblox", { stripInfo: true }), /=> undefined/);
        const access = compile(header + "L.info(1)?.x; L.info(1)();", "web", { stripInfo: true });
        assert.match(access, /\(void 0\)\?\.x/);
        assert.match(access, /\(void 0\)\(\)/);
    }
});

test("裁剪保持 ASI、use strict、无花括号控制流及控制条件的副作用", () => {
    for (const compile of compilers) {
        const source = header + 'const out=[]; function prior(){out.push("p");} function next(){out.push("n");}\n'
            + 'prior()\nP.end();\nL.info(1);\n(next)();\n'
            + 'function f(a=1){P.end(); "use strict"; return a;}\n'
            + 'if (out.push("cond")) P.end(); else next();\n'
            + 'while(false) P.end(); do P.end(); while(false); for(;false;) L.info(3); label: P.end();\n'
            + 'switch(0){case 0: P.end(); break; default: P.end();} out.push(f()); out;';
        const out = compile(source, "web", { stripInfo: true });
        assert.deepEqual(Array.from(vm.runInNewContext(out)), ["p", "n", "cond", 1]);
        for (const next of ["(b)()", "[b].length", "+b", "-b", "/x/.test(b)", String.fromCharCode(96) + "x" + String.fromCharCode(96)]) {
            const code = compile(header + "a()\nP.end();\n" + next + ";", "web");
            const unit = ts.createSourceFile("a.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
            assert.equal(unit.parseDiagnostics.length, 0, code);
            assert.ok(unit.statements.some(stmt => ts.isExpressionStatement(stmt) && stmt.expression.getText(unit) === next), code);
        }
    }
});

test("Roblox @inline Json 就地诊断，Web 与普通方法可编译", () => {
    for (const compile of compilers) for (const mark of ["/** @inline */", "@inline", "@inline()"]) {
        const source = header + '\nclass Foo {\n' + mark + '\nstatic encode(v: number) { return J.encode(v); } }';
        assert.throws(() => compile(source, "roblox"), /@inline.*HttpService/);
        assert.doesNotThrow(() => compile(source, "web"));
    }
    for (const compile of compilers) {
        const body = '\nclass Foo { @Markers.inline static encode(v: number) { return J.encode(v); } }';
        assert.throws(() => compile(header + 'import * as Markers from "@clock-p/runtime/inline";' + body, "roblox"), /@inline.*HttpService/);
        assert.doesNotThrow(() => compile(header + 'import * as Markers from "./business";' + body, "roblox"));
    }
});

test("Log 只接受末位数组或元组 spread，识别 readonly、类型别名及泛型约束", () => {
    for (const compile of compilers) {
        const source = header + 'type Items=readonly string[]; function f<T extends Items>(a:T, b:readonly [number, string]){ L.info(1,...a); L.warn(...b); }';
        assert.match(compile(source, "roblox"), /print\(1,\s*\.\.\.a\)/);
        for (const body of ["let a=[1]; L.warn(...a, 2);", "let a=[1]; L.warn(...a, ...a);",
            "L.warn(...new Set([1]));", "L.warn(...'abc');", "function f(x: Iterable<string>) {L.info(...x)}"]) {
            assert.throws(() => compile(header + body, "web", { stripInfo: true }), /末位数组或元组/, body);
        }
    }
});

test("源码同步从项目 tsconfig 解析展开参数的跨文件类型", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-spread-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "tsconfig.base.json"), JSON.stringify({
        compilerOptions: {
            baseUrl: ".", paths: { "@game/details": ["details.ts"] }, types: [],
        }
    }));
    fs.writeFileSync(path.join(dir, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
    fs.writeFileSync(path.join(dir, "details.ts"), "export type Details = readonly [string, number];");
    const source = header + 'import type {Details} from "@game/details"; export function log(d:Details){ L.warn(...d); }';
    assert.match(transform.rewriteSource(source, path.join(dir, "sample.ts"), "roblox").toString(), /warn\(\.\.\.d\)/);
});

test("只有具名 Log 调用的末位数组展开才读取项目配置", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-spread-config-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = path.join(dir, "tsconfig.json"), sourceFile = path.join(dir, "example.ts");
    fs.writeFileSync(config, '{"compilerOptions":{"types":[]}}');
    const read = ts.sys.readFile;
    const libraryDir = path.dirname(ts.getDefaultLibFilePath({}));
    let configReads = 0, libraryReads = 0;
    t.mock.method(ts.sys, "readFile", (name, ...args) => {
        if (name === config) configReads++;
        if (path.dirname(name) === libraryDir && path.basename(name).startsWith("lib.")) libraryReads++;
        return read(name, ...args);
    });
    const lower = source => transform.rewriteSource(source, sourceFile, "web");
    for (const body of [
        'L.info("loading...", x); // ...',
        'const copy = {...obj}; L.warn(copy);',
        'function f(...args: string[]) { L.info(args); }',
        'function f(L: {warn(...args: string[]): void}, xs: string[]) { L.warn(...xs); }',
        'other.warn(...items); L.warn("done");',
    ]) assert.doesNotThrow(() => lower(header + body), body);
    for (const body of ["P.begin(...labels);", "J.encode(...args);", "L.warn(...items, 1);", "L.warn(...items, ...items);"])
        assert.throws(() => lower(header + body), /spread/, body);
    assert.equal(configReads, 0);
    assert.equal(libraryReads, 0);
    assert.match(lower(header + 'function log(xs: readonly string[]) { L.warn(...xs); }').toString(), /console\.warn\(\.\.\.xs\)/);
    assert.ok(configReads > 0);
    assert.ok(libraryReads > 0);
});

test("两种 Vite 插件顺序只清理由擦除释放的合成 helper，保留作者导入及活引用", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-order-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const entry = path.join(dir, "source.ts");
    const math = require("../../platform-math/vite.cjs")(), buffer = require("../../buffer/vite.cjs")();
    const runtime = require("@clock-p/runtime/vite")({ stripInfo: true });
    function chain(source, plugins) {
        fs.writeFileSync(entry, source);
        for (const plugin of plugins) {
            const hook = plugin.transform.handler ?? plugin.transform;
            source = hook.call({}, source, entry)?.code ?? source;
        }
        return source;
    }
    const src = header + 'import {Utf8} from "@clock-p/buffer/utf8"; import {Vec3} from "@clock-p/platform-math/vec3";\n'
        + 'export function f(b: DataView){P.begin(Utf8.decode(b)); L.info(Vec3.create(1,2,3));}';
    for (const order of [[math, buffer, runtime], [math, runtime, buffer]]) {
        assert.doesNotMatch(chain(src, order), /utf8-web|vec3-web|profiler-web/);
        assert.match(chain(src + '\nexport const keep=Vec3.create(4,5,6);', order), /vec3-web/);
        const out = chain(coreLog, order);
        assert.doesNotMatch(out, mathBackend);
        assert.doesNotMatch(out, bufferBackend);
        assert.match(out, /authored = __platformMath/);
        const live = chain(coreLog + 'export function keep(x: number) { return Math.clamp(x, 1, 2); }', order);
        assert.match(live, mathBackend);
        assert.doesNotMatch(live, bufferBackend);
    }
    const author = header + 'import * as __utf8Web from "@clock-p/buffer/utf8-web"; P.begin(__utf8Web.decode(b));';
    assert.match(chain(author, [runtime]), /utf8-web/);
    assert.match(chain(header + 'import "@clock-p/buffer/utf8-web"; P.end();', [runtime]), /utf8-web/);
    assert.match(chain(header + 'import * as __bufferWeb from "@clock-p/buffer/web"; L.info(__bufferWeb.readBits(b, 0, 5));', [runtime]), bufferBackend);
});

test("两种 Web program 插件顺序只为保留的成员生成 helper", () => {
    const math = require("../../platform-math/transform.cjs"), buffer = require("../../buffer/transform.cjs");
    const source = header + 'import { Utf8 } from "@clock-p/buffer/utf8"; import { Vec3 } from "@clock-p/platform-math/vec3";'
        + 'export function label(b: DataView) { P.begin(Utf8.decode(b)); L.info(Vec3.create(1, 2, 3)); return Utf8.fromCodePoint(97); }';
    for (const order of [[math, buffer, transform], [math, transform, buffer]]) {
        const result = ast(source, "web", { stripInfo: true }, order);
        assert.doesNotMatch(result, /utf8-web|vec3-web|profiler-web/);
        assert.match(result, /globalThis\.String\.fromCodePoint\(97\)/);
        const live = ast(source + "export function text(b: DataView) { return Utf8.decode(b); }", "web", { stripInfo: true }, order);
        assert.match(live, /import \* as __utf8Web/);
        assert.doesNotMatch(live, /vec3-web/);
        const out = ast(coreLog, "web", { stripInfo: true }, order);
        assert.doesNotMatch(out, mathBackend);
        assert.doesNotMatch(out, bufferBackend);
        assert.match(out, /authored = __platformMath/);
        const liveCore = ast(coreLog + 'export function keep(b: Buffer) { return Buffer.readBits(b, 1, 2); }',
            "web", { stripInfo: true }, order);
        assert.match(liveCore, bufferBackend);
        assert.doesNotMatch(liveCore, mathBackend);
        const liveMath = ast(coreLog + 'export const n = Math.clamp(0, 1, 2);', "web", { stripInfo: true }, order);
        assert.match(liveMath, mathBackend);
        assert.doesNotMatch(liveMath, bufferBackend);
    }
});

test("QA 双端按绑定导入区间统计，保留局部重名和未启用时的原生路径", { timeout: 10000 }, () => {
    const options = { profiler: { module: "@clock-p/devtools/profiler" } };
    const source = header + 'const __runtimeProfileBegin = 1, __runtimeProfile = 2; P.begin("step"); P.end();';
    for (const compile of compilers) {
        for (const target of ["web", "roblox"]) {
            const out = compile(source, target, options);
            if (target === "web") {
                assert.match(out, /__runtimeProfile_1\.profileBegin\("step"\)/);
                assert.match(out, /__runtimeProfile_1\.profileEnd\(\)/);
            } else {
                assert.match(out, /profileBegin as __runtimeProfileBegin_1/);
                assert.match(out, /profileEnd as __runtimeProfileEnd/);
                assert.match(out, /__runtimeProfileBegin_1\("step"\)/);
            }
            assert.match(out, /from "@clock-p\/devtools\/profiler"/);
            assert.doesNotMatch(out, /profiler-web|debug\.profile/);
            assert.throws(() => compile(source, target, {profiler: {module: ""}}), /profiler/);
        }
        assert.match(compile(source, "roblox"), /debug\.profilebegin/);
        assert.doesNotMatch(compile(source, "web"), /"step"|profiler/);
    }
});

test("Web Program 编译到 CommonJS 后仍调用同一个 QA 后端", { timeout: 5000 }, () => {
    const settings = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, types: [], noLib: true };
    const host = ts.createCompilerHost(settings);
    const source = header + 'P.begin("step"); P.end();';
    host.getSourceFile = path => path === file ? ts.createSourceFile(file, source, settings.target, true) : undefined;
    const program = ts.createProgram([file], settings, host);
    const events = [];
    const config = { target: "web", profiler: { module: "@clock-p/devtools/profiler" } };
    const result = program.emit(undefined, (path, js) => {
        if (!path.endsWith(".js")) return;
        vm.runInNewContext(js, { exports: {}, require(name) {
            assert.equal(name, config.profiler.module);
            return { profileBegin: label => events.push(label), profileEnd: () => events.push("end") };
        } });
    }, undefined, false, { before: [transform(program, config, { ts })] });
    assert.equal(result.emitSkipped, false);
    assert.deepEqual(events, ["step", "end"]);
});
