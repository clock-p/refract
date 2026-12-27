"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const ts = require("typescript");
const { runtimeRoot, syncRuntime } = require("../runtime-source");
const preset = require("../preset");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bloxweb-consumer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"));
  fs.symlinkSync(path.resolve(__dirname, "../node_modules"), path.join(root, "node_modules"), "junction");
  return root;
}

const options = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  target: ts.ScriptTarget.ES2022,
  experimentalDecorators: true,
  types: [],
  strict: true,
  skipLibCheck: true,
};

test("编辑器只取一次语言服务的原始诊断，容器和可选链同时生效", t => {
  const root = fixture(t);
  const file = path.join(root, "src/test.ts");
  fs.writeFileSync(file, "const a: string = 1; new Map().size; declare let x: { a?: string } | undefined; delete x?.a;");
  const program = ts.createProgram([file], options);
  let calls = 0;
  const languageService = {
    getProgram: () => program,
    getSemanticDiagnostics(name) {
      calls++;
      return program.getSemanticDiagnostics(program.getSourceFile(name));
    },
  };
  const plugin = require("..")({ typescript: ts });
  const proxy = plugin.create({ languageService, config: {}, project: { getCurrentDirectory: () => root } });
  assert.deepEqual(proxy.getSemanticDiagnostics(file).map(d => d.code), [2322, 92002, 91001]);
  assert.equal(calls, 1);
});

test("Node10 与 Bundler 使用同一份作者源码，CJS 与 ESM 共享计数实例", async t => {
  const root = fixture(t);
  const file = path.join(root, "src/main.ts");
  for (const name of ["flatten-class", "inline", "counted-runtime"]) {
    const target = "@clock-p/runtime/" + name;
    const resolve = moduleResolution => ts.resolveModuleName(target, file, { ...options, moduleResolution }, ts.sys).resolvedModule.resolvedFileName;
    const source = resolve(ts.ModuleResolutionKind.Node10);
    assert.equal(resolve(ts.ModuleResolutionKind.Bundler), source);
    assert.equal(path.basename(source), name + ".ts");
  }
  const writer = require("@clock-p/runtime/counted-runtime");
  const reader = await import("@clock-p/runtime/counted-runtime");
  const map = writer.createCountedMap();
  writer.countedMapSet(map, "x", 5);
  assert.equal(reader.getCountedMapSize(map), 1);
  const set = reader.createCountedSet();
  reader.countedSetAdd(set, "x");
  assert.equal(writer.getCountedSetSize(set), 1);
  assert.equal(reader.countedMapSizes, writer.countedMapSizes);
});

test("同一 Program 拒绝重复计数库与仅声明的作者入口", t => {
  const root = fixture(t);
  const files = ["a", "b"].map(name => {
    const dir = path.join(root, name);
    syncRuntime(dir);
    return path.join(dir, "counted-runtime.ts");
  });
  assert.throws(() => runtimeRoot(ts.createProgram(files, options)), /Multiple/);
  const decl = path.join(root, "a/inline.d.ts");
  fs.writeFileSync(decl, "export declare function inline(): void;");
  assert.throws(() => runtimeRoot(ts.createProgram([decl], options)), /implementation/);
});

test("拒绝业务模块伪造的 inline marker", t => {
  const root = fixture(t);
  const file = path.join(root, "src/main.ts");
  fs.writeFileSync(file, "function inline() {} class Fake { @inline static fn(){return 1;} }");
  const program = ts.createProgram([file], options);
  assert.throws(() => require("../inline")(program, { target: "roblox" }, { ts }), /public.*inline/);
});

test("编译入口经 JS preset 后在 Node 和 Vite 中使用同一个 seed", async t => {
  const root = fixture(t);
  const file = path.join(root, "src/main.ts");
  const entry = path.join(root, "main.mjs");
  fs.writeFileSync(file, [
    'import { FlattenClass, FlattenCreate, FlattenEmptyObject } from "@clock-p/runtime/flatten-class";',
    '@FlattenClass class Item extends FlattenEmptyObject {',
    '  value = 2;',
    '  static Create(seed: {value:number}) { return FlattenCreate(Item, seed); }',
    '}',
    'export const result = Item.Create({value:7}).value;',
  ].join("\n"));
  const program = ts.createProgram([file], options);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => d.messageText), []);
  const before = preset(program, { target: "js", projectRoot: root }, { ts });
  program.emit(program.getSourceFile(file), (_, text) => fs.writeFileSync(entry, text), undefined, false, { before });
  assert.doesNotMatch(fs.readFileSync(entry, "utf8"), /__decorate|FlattenCreate\(/);
  assert.equal((await import(entry)).result, 7);
  const { build } = await import("vite");
  const output = await build({ configFile: false, root, logLevel: "silent", build: {
    write: false, lib: { entry, formats: ["es"] },
  } });
  const js = output[0].output[0].code;
  assert.equal((await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"))).result, 7);
});

test("语句内联保留调用方的导出声明", t => {
  const root = fixture(t);
  const file = path.join(root, "src/main.ts");
  fs.writeFileSync(file, [
    'import { inline } from "@clock-p/runtime/inline";',
    'class Helper { @inline() static add(x: number) { return x + 4; } }',
    'declare function read(): number;',
    'export const answer = Helper.add(read());',
  ].join("\n"));
  const program = ts.createProgram([file], options);
  const before = [require("../inline")(program, { target: "roblox" }, { ts })];
  let js;
  program.emit(program.getSourceFile(file), (_, text) => js = text, undefined, false, { before });
  assert.match(js, /export (?:const|let) answer/);
  assert.doesNotMatch(js, /Helper\.add\(/);
});
