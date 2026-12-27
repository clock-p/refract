"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const pluginInit = require("../container-plugin");
const createArrayLengthTransform = require("../containers");

const TRANSFORM_PATH = path.resolve(__dirname, "..", "containers.js");
const RBXTSC_CLI_PATH = require.resolve("roblox-ts/out/CLI/cli.js");

function linkRepoNodeModules(nodeModulesPath) {
  const repoNodeModules = path.resolve(__dirname, "..", "node_modules");
  fs.symlinkSync(repoNodeModules, nodeModulesPath, process.platform === "win32" ? "junction" : "dir");
}

const SUPPORT_TYPES = [
  "interface Array<T> { size(): number; }",
  "interface ReadonlyArray<T> { size(): number; }",
  "interface ArrayLike<T> { size(): number; }",
  "interface String { size(): number; }",
  "interface Map<K, V> { size(): number; get(key: K): V | undefined; set(key: K, value: V): this; has(key: K): boolean; delete(key: K): boolean; clear(): void; }",
  "interface ReadonlyMap<K, V> { size(): number; get(key: K): V | undefined; has(key: K): boolean; }",
  "interface Set<T> { size(): number; add(value: T): this; has(value: T): boolean; delete(value: T): boolean; clear(): void; }",
  "interface ReadonlySet<T> { size(): number; has(value: T): boolean; }",
  'declare module "@clock-p/runtime/containers" {',
  "  export interface CountedMap<K,V> { readonly size:number; get(k:K):V|undefined; set(k:K,v:V):this; delete(k:K):boolean; clear():void; }",
  "  export const CountedMap: { new <K,V>(entries?:readonly (readonly [K,V])[]):CountedMap<K,V> };",
  "  export interface CountedSet<T> { readonly size:number; add(v:T):this; delete(v:T):boolean; clear():void; }",
  "  export const CountedSet: { new <T>(values?:readonly T[]):CountedSet<T> };",
  "}",
].join("\n");

const countedImport = 'import {CountedMap, CountedSet} from "@clock-p/runtime/containers";';
function importCounted(source) {
  return /\bCounted(Map|Set)\b/.test(source) && !source.includes("@clock-p/runtime/containers") && !source.includes("class Counted")
    ? countedImport + "\n" + source : source;
}

function createLanguageService(files) {
  const normalizedFiles = new Map();
  for (const [fileName, content] of Object.entries(files)) {
    normalizedFiles.set(path.resolve(fileName), content);
  }

  const compilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    noLib: true,
    skipLibCheck: true,
  };

  const host = {
    getCompilationSettings() {
      return compilerOptions;
    },
    getScriptFileNames() {
      return [...normalizedFiles.keys()];
    },
    getScriptVersion() {
      return "0";
    },
    getScriptSnapshot(fileName) {
      const normalized = path.resolve(fileName);
      const content = normalizedFiles.get(normalized);
      return content !== undefined ? ts.ScriptSnapshot.fromString(content) : undefined;
    },
    getCurrentDirectory() {
      return process.cwd();
    },
    getDefaultLibFileName() {
      return "lib.d.ts";
    },
    fileExists(fileName) {
      return normalizedFiles.has(path.resolve(fileName));
    },
    readFile(fileName) {
      return normalizedFiles.get(path.resolve(fileName));
    },
    readDirectory() {
      return [];
    },
    directoryExists() {
      return true;
    },
    getDirectories() {
      return [];
    },
    useCaseSensitiveFileNames() {
      return true;
    },
    getNewLine() {
      return "\n";
    },
  };

  return ts.createLanguageService(host);
}

function getWrappedDiagnostics(samplePath, sourceText, pluginConfig) {
  const typesPath = path.resolve("support.d.ts");
  const languageService = createLanguageService({
    [typesPath]: SUPPORT_TYPES,
    [samplePath]: importCounted(sourceText),
  });
  const plugin = pluginInit({ typescript: ts });
  const wrapped = plugin.create({
    languageService,
    config: pluginConfig ?? {},
    project: {
      getCurrentDirectory() {
        return process.cwd();
      },
      getProjectName() {
        return path.resolve("tsconfig.json");
      },
    },
  });

  return {
    baseDiagnostics: languageService.getSemanticDiagnostics(samplePath),
    wrappedDiagnostics: wrapped.getSemanticDiagnostics(samplePath),
  };
}

function transformSource(sourceText, config, before = []) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-"));
  const samplePath = path.join(tempDir, "sample.ts");
  const typesPath = path.join(tempDir, "support.d.ts");

  fs.writeFileSync(samplePath, importCounted(sourceText), "utf8");
  fs.writeFileSync(typesPath, SUPPORT_TYPES, "utf8");

  const program = ts.createProgram([samplePath, typesPath], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    noLib: true,
    skipLibCheck: true,
  });
  const sourceFile = program.getSourceFile(samplePath);
  assert.ok(sourceFile !== undefined);

  const transformerFactory = createArrayLengthTransform(program, {
    projectRoot: tempDir,
    include: ["**/*.ts"],
    ...(config ?? {}),
  }, { ts });
  const transformed = ts.transform(sourceFile, [...before, transformerFactory]);
  const printer = ts.createPrinter();
  const output = printer.printFile(transformed.transformed[0]);
  transformed.dispose();
  fs.rmSync(tempDir, { recursive: true, force: true });
  return output;
}

test("transform 在 receiver 被前序 transform 重建后仍从原节点识别数组和字符串", () => {
  const replaceReceiver = (context) => {
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        return context.factory.updatePropertyAccessExpression(node,
          context.factory.createIdentifier("expanded_" + node.expression.text), node.name);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return (file) => ts.visitNode(file, visit);
  };
  const output = transformSource([
    "declare const values: number[];",
    "declare const text: string;",
    "declare const object: { length: number };",
    "const a = values.length; const b = text.length; const c = object.length;",
    "object.length = 4;",
  ].join("\n"), undefined, [replaceReceiver]);
  assert.match(output, /expanded_values\.size\(\)/);
  assert.match(output, /expanded_text\.size\(\)/);
  assert.match(output, /expanded_object\.length/);
  assert.doesNotMatch(output, /expanded_object\.size\(/);
});

test("插件允许只读 Array.length，并屏蔽基础类型错误", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = ["declare const values: Array<number>;", "const count = values.length;"].join("\n");
  const { baseDiagnostics, wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.ok(baseDiagnostics.some((diagnostic) => diagnostic.code === 2339));
  assert.ok(!wrappedDiagnostics.some((diagnostic) => diagnostic.code === 2339));
  assert.ok(!wrappedDiagnostics.some((diagnostic) => diagnostic.code === pluginInit.DIAGNOSTIC_CODES.arrayLengthWrite));
});

test("插件会把相对 projectRoot 解析到项目目录", () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-project-root-"));
  const projectDir = path.join(workspaceDir, "game1");
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });

  const samplePath = path.join(projectDir, "src", "sample.ts");
  const typesPath = path.join(workspaceDir, "support.d.ts");
  const sourceText = ["declare const values: Array<number>;", "const count = values.length;"].join("\n");
  const languageService = createLanguageService({
    [typesPath]: SUPPORT_TYPES,
    [samplePath]: importCounted(sourceText),
  });
  const plugin = pluginInit({ typescript: ts });
  const wrapped = plugin.create({
    languageService,
    config: {
      projectRoot: ".",
      include: ["src/**/*"],
    },
    project: {
      getCurrentDirectory() {
        return projectDir;
      },
      getProjectName() {
        return path.join(projectDir, "tsconfig.json");
      },
    },
  });

  const wrappedDiagnostics = wrapped.getSemanticDiagnostics(samplePath);
  assert.ok(!wrappedDiagnostics.some((diagnostic) => diagnostic.code === 2339 || diagnostic.code === 2551));

  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

test("插件禁止 Array.size()", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = ["declare const values: Array<number>;", "const count = values.size();"].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.ok(wrappedDiagnostics.some((diagnostic) => diagnostic.code === pluginInit.DIAGNOSTIC_CODES.arraySizeMethod));
});

test("插件禁止原生 Map/Set 的 size 与 size()", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = [
    "declare const map: Map<string, number>;",
    "declare const set: Set<number>;",
    "const a = map.size;",
    "const b = map.size();",
    "const c = set.size;",
    "const d = set.size();",
  ].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  const failures = wrappedDiagnostics.filter((diagnostic) => diagnostic.code === pluginInit.DIAGNOSTIC_CODES.mapSetSizeAccess);
  assert.equal(failures.length, 4);
});

test("插件不误报自定义 size 字段", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = ["declare const counter: { size: number };", "const count = counter.size;"].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.equal(wrappedDiagnostics.filter((diagnostic) => diagnostic.source === "@clock-p/compiler/containers").length, 0);
});

test("插件允许 CountedMap/CountedSet 的 .size", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = [
    "const map = new CountedMap<string, number>();",
    "const set = new CountedSet<number>();",
    "const a = map.size;",
    "const b = set.size;",
  ].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.equal(wrappedDiagnostics.filter((diagnostic) => diagnostic.source === "@clock-p/compiler/containers").length, 0);
});

test("插件允许通过属性声明拿到 CountedMap/CountedSet 的 .size", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = [
    "interface Holder {",
    "  readonly map: CountedMap<string, number>;",
    "  readonly set: CountedSet<number>;",
    "}",
    "declare const holder: Holder;",
    "const a = holder.map.size;",
    "const b = holder.set.size;",
  ].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.equal(wrappedDiagnostics.filter((diagnostic) => diagnostic.source === "@clock-p/compiler/containers").length, 0);
});

test("插件支持按路径排除文件", () => {
  const samplePath = path.resolve("src/generated/sample.ts");
  const sourceText = ["declare const map: Map<string, number>;", "const size = map.size;"].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
    exclude: ["src/generated/**/*"],
  });

  assert.equal(wrappedDiagnostics.filter((diagnostic) => diagnostic.source === "@clock-p/compiler/containers").length, 0);
});

test("插件会拦截通过结构类型伪装后的 Map.size", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = [
    "declare const map: Map<string, number>;",
    "const disguised = map as { size: number };",
    "const count = disguised.size;",
  ].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.ok(wrappedDiagnostics.some((diagnostic) => diagnostic.code === pluginInit.DIAGNOSTIC_CODES.mapSetSizeAccess));
});

test("插件默认只纳管 src 与 packages，不扫描其他目录", () => {
  const samplePath = path.resolve("tools/sample.ts");
  const sourceText = ["declare const map: Map<string, number>;", "const size = map.size;"].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText);

  assert.equal(wrappedDiagnostics.filter((diagnostic) => diagnostic.source === "@clock-p/compiler/containers").length, 0);
});

test("插件不会把 ArrayLike.length 当成受支持的数组长度", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = ["declare const values: ArrayLike<number>;", "const count = values.length;"].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.ok(wrappedDiagnostics.some((diagnostic) => diagnostic.code === 2339));
});

test("插件允许只读 String.length，并屏蔽基础类型错误", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = ["declare const label: string;", "const count = label.length;"].join("\n");
  const { baseDiagnostics, wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  assert.ok(baseDiagnostics.some((diagnostic) => diagnostic.code === 2339));
  assert.ok(!wrappedDiagnostics.some((diagnostic) => diagnostic.code === 2339));
});

test("插件禁止 String.size 与 String.size()", () => {
  const samplePath = path.resolve("src/sample.ts");
  const sourceText = [
    "declare const label: string;",
    "const a = label.size;",
    "const b = label.size();",
  ].join("\n");
  const { wrappedDiagnostics } = getWrappedDiagnostics(samplePath, sourceText, {
    include: ["src/**/*"],
  });

  const failures = wrappedDiagnostics.filter((diagnostic) => diagnostic.code === pluginInit.DIAGNOSTIC_CODES.stringSizeAccess);
  assert.equal(failures.length, 2);
});

test("transform 会把只读 Array.length 改成 size()", () => {
  const output = transformSource(["declare const values: Array<number>;", "const count = values.length;"].join("\n"));
  assert.match(output, /values\.size\(\)/);
});

test("transform 保留 optional Array.length 的同一 chain", () => {
  const output = transformSource([
    "declare const state: { values: Array<number> } | undefined;",
    "const count = state?.values.length ?? 0;",
  ].join("\n"));
  assert.match(output, /state\?\.values\.size\(\)/);
  assert.ok(!output.includes("(state?.values).size()"));
});

test("transform 不改写 Array.length 写访问", () => {
  const output = transformSource(["declare const values: Array<number>;", "values.length = 0;"].join("\n"));
  assert.match(output, /values\.length = 0/);
  assert.ok(!output.includes("values.size() = 0"));
});

test("transform 不改写 ArrayLike.length", () => {
  const output = transformSource(["declare const values: ArrayLike<number>;", "const count = values.length;"].join("\n"));
  assert.match(output, /values\.length/);
  assert.ok(!output.includes("values.size()"));
});

test("transform 会把只读 String.length 改成 size()", () => {
  const output = transformSource(["declare const label: string;", "const count = label.length;"].join("\n"));
  assert.match(output, /label\.size\(\)/);
});

test("transform 会改写 CountedMap/CountedSet 的构造、写操作与 .size", () => {
  const output = transformSource([
    "const map = new CountedMap<string, number>();",
    "const set = new CountedSet<number>();",
    "map.set('hp', 100);",
    "set.add(1);",
    "const a = map.size;",
    "const b = set.size;",
  ].join("\n"));

  assert.match(output, /import \* as __refractCountedRuntime(?:_\d+)? from "@clock-p\/runtime\/counted-runtime"/);
  assert.match(output, /const __refractCountedMapSizes(?:_\d+)? = __refractCountedRuntime(?:_\d+)?\.countedMapSizes/);
  assert.match(output, /const __refractCountedSetSizes(?:_\d+)? = __refractCountedRuntime(?:_\d+)?\.countedSetSizes/);
  assert.match(output, /const map = __refractCountedRuntime(?:_\d+)?\.createCountedMap/);
  assert.match(output, /__refractCountedMapSizes(?:_\d+)?\.set\(/);
  assert.match(output, /__refractCountedSetSizes(?:_\d+)?\.set\(/);
  assert.ok(!/countedMapSet\(/.test(output));
  assert.ok(!/countedSetAdd\(/.test(output));
  assert.match(output, /const a = __refractCountedMapSizes(?:_\d+)?\.get\(map\) as number/);
  assert.match(output, /const b = __refractCountedSetSizes(?:_\d+)?\.get\(set\) as number/);
});

test("transform 能处理前序 transform 生成的无 parent .size 访问", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-parentless-"));
  const samplePath = path.join(tempDir, "sample.ts");
  const typesPath = path.join(tempDir, "support.d.ts");

  fs.writeFileSync(samplePath, [countedImport, "const map = new CountedMap<string, number>();", "const a = map.size;"].join("\n"), "utf8");
  fs.writeFileSync(typesPath, SUPPORT_TYPES, "utf8");

  const program = ts.createProgram([samplePath, typesPath], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    noLib: true,
    skipLibCheck: true,
  });
  const sourceFile = program.getSourceFile(samplePath);
  assert.ok(sourceFile !== undefined);

  function synthesizeSizeAccess(context) {
    const { factory } = context;
    function visit(node) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "size") {
        return factory.createPropertyAccessExpression(node.expression, "size");
      }
      return ts.visitEachChild(node, visit, context);
    }
    return (file) => ts.visitNode(file, visit);
  }

  const transformed = ts.transform(sourceFile, [
    synthesizeSizeAccess,
    createArrayLengthTransform(program, {
      projectRoot: tempDir,
      include: ["**/*.ts"],
    }, { ts }),
  ]);
  const output = ts.createPrinter().printFile(transformed.transformed[0]);
  transformed.dispose();

  assert.match(output, /__refractCountedMapSizes(?:_\d+)?\.get\(map\) as number/);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("transform 会正确保留 CountedMap.set 参数求值顺序", () => {
  const output = transformSource([
    "declare function somefunc(v: number): number;",
    "const map = new CountedMap<string, number>();",
    "map.set('123', 1 + 2 + somefunc(1));",
  ].join("\n"));

  const callMatches = output.match(/somefunc\(1\)/g) ?? [];
  assert.equal(callMatches.length, 1);
  assert.ok(!/countedMapSet\(/.test(output));
  assert.match(output, /__refractCountedMapSizes(?:_\d+)?\.set\(/);
});

test("transform 会在表达式上下文内联改写 CountedMap/CountedSet 写操作", () => {
  const output = transformSource([
    "declare function wrap<T>(value: T): T;",
    "const map = new CountedMap<string, number>();",
    "const set = new CountedSet<number>();",
    "const a = wrap(map.set('hp', 1));",
    "const b = wrap(set.add(1));",
    "const c = wrap(map.delete('hp'));",
    "const d = wrap(set.delete(1));",
    "const e = wrap(map.clear());",
    "const f = wrap(set.clear());",
  ].join("\n"));

  assert.ok(!/countedMapSet\(/.test(output));
  assert.ok(!/countedMapDelete\(/.test(output));
  assert.ok(!/countedMapClear\(/.test(output));
  assert.ok(!/countedSetAdd\(/.test(output));
  assert.ok(!/countedSetDelete\(/.test(output));
  assert.ok(!/countedSetClear\(/.test(output));
  assert.match(output, /wrap\(\(function \(\)/);
  assert.match(output, /__refractCountedMapSizes(?:_\d+)?\.set\(/);
  assert.match(output, /__refractCountedSetSizes(?:_\d+)?\.set\(/);
});

test("transform 不改写 String.length 写访问", () => {
  const output = transformSource(["declare let label: string;", "label.length = 0;"].join("\n"));
  assert.match(output, /label\.length = 0/);
  assert.ok(!output.includes("label.size()"));
});

test("transform 支持按路径排除文件", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-exclude-"));
  const sampleDir = path.join(tempDir, "src", "generated");
  const samplePath = path.join(sampleDir, "sample.ts");
  const typesPath = path.join(tempDir, "support.d.ts");

  fs.mkdirSync(sampleDir, { recursive: true });
  fs.writeFileSync(samplePath, ["declare const values: Array<number>;", "const count = values.length;"].join("\n"), "utf8");
  fs.writeFileSync(typesPath, SUPPORT_TYPES, "utf8");

  const program = ts.createProgram([samplePath, typesPath], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    noLib: true,
    skipLibCheck: true,
  });
  const sourceFile = program.getSourceFile(samplePath);
  assert.ok(sourceFile !== undefined);

  const transformed = ts.transform(sourceFile, [createArrayLengthTransform(program, {
    projectRoot: tempDir,
    include: ["src/**/*"],
    exclude: ["src/generated/**/*"],
  }, { ts })]);
  const printer = ts.createPrinter();
  const output = printer.printFile(transformed.transformed[0]);
  transformed.dispose();

  assert.match(output, /values\.length/);
  assert.ok(!output.includes("values.size()"));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("rbxtsc 集成编译会把 String.length lowering 成 Luau 长度", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-rbxtsc-"));
  const srcDir = path.join(tempDir, "src");
  const outDir = path.join(tempDir, "out");
  const sourcePath = path.join(srcDir, "main.ts");
  const tsconfigPath = path.join(tempDir, "tsconfig.json");
  const packageJsonPath = path.join(tempDir, "package.json");
  const nodeModulesPath = path.join(tempDir, "node_modules");

  fs.mkdirSync(srcDir, { recursive: true });
  linkRepoNodeModules(nodeModulesPath);

  fs.writeFileSync(
    packageJsonPath,
    JSON.stringify({
      name: "compiler-containers-rbxtsc-test",
      private: true,
    }, undefined, 2),
    "utf8",
  );

  fs.writeFileSync(
    sourcePath,
    ["const label = \"abc\";", "export const len = label.length;"].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          allowSyntheticDefaultImports: true,
          downlevelIteration: true,
          module: "commonjs",
          moduleResolution: "Node",
          moduleDetection: "force",
          noLib: true,
          skipLibCheck: true,
          target: "ESNext",
          strict: true,
          rootDir: "src",
          outDir: "out",
          typeRoots: ["node_modules/@rbxts"],
          types: ["compiler-types"],
          plugins: [
            {
              transform: TRANSFORM_PATH,
              type: "program",
              projectRoot: tempDir,
              include: ["src/**/*"],
            },
          ],
        },
        include: ["src/**/*.ts"],
        rbxts: {
          luau: true,
        },
      },
      undefined,
      2,
    ),
    "utf8",
  );

  const result = childProcess.spawnSync(
    process.execPath,
    [RBXTSC_CLI_PATH, "build", "-p", tsconfigPath, "--type", "package"],
    {
      cwd: tempDir,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);

  const outputPath = path.join(outDir, "main.luau");
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /#label/);
  assert.ok(!output.includes(".length"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("rbxtsc 集成编译会改写 CountedMap/CountedSet 全套操作", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "compiler-containers-rbxtsc-counted-"));
  const srcDir = path.join(tempDir, "src");
  const outDir = path.join(tempDir, "out");
  const sourcePath = path.join(srcDir, "main.ts");
  const runtimePath = path.join(srcDir, "counted-runtime.ts");
  const tsconfigPath = path.join(tempDir, "tsconfig.json");
  const packageJsonPath = path.join(tempDir, "package.json");
  const nodeModulesPath = path.join(tempDir, "node_modules");

  fs.mkdirSync(srcDir, { recursive: true });
  linkRepoNodeModules(nodeModulesPath);

  fs.writeFileSync(
    packageJsonPath,
    JSON.stringify(
      {
        name: "compiler-containers-rbxtsc-counted-test",
        private: true,
      },
      undefined,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(path.join(srcDir, "containers.d.ts"), SUPPORT_TYPES.slice(SUPPORT_TYPES.indexOf("declare module")));
  fs.writeFileSync(
    sourcePath,
    [
      'import {CountedMap as C, CountedSet} from "@clock-p/runtime/containers";',
      'import {readSize} from "./reader";',
      "",
      "const map = new C<string, number>([[\"hp\", 1], [\"hp\", 2], [\"mp\", 3]]);",
      "const set = new CountedSet<number>([1, 1, 2]);",
      "",
      "const before = readSize(map) + set.size;",
      "",
      "map.set(\"hp\", 10);",
      "map.set(\"sp\", 5);",
      "const dropMp = map.delete(\"mp\");",
      "const dropMissing = map.delete(\"missing\");",
      "",
      "set.add(2);",
      "set.add(3);",
      "const dropOne = set.delete(1);",
      "const dropMissingSet = set.delete(999);",
      "",
      "const middle = map.size + set.size;",
      "",
      "map.clear();",
      "set.clear();",
      "",
      "export const summary = before + middle + map.size + set.size + (dropMp ? 1 : 0) + (dropMissing ? 1 : 0) + (dropOne ? 1 : 0) + (dropMissingSet ? 1 : 0);",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(path.join(srcDir, "reader.ts"),
    'import type {CountedMap as C} from "@clock-p/runtime/containers"; export function readSize(m:C<string,number>){return m.size}');
  fs.copyFileSync(path.resolve(path.dirname(require.resolve("@clock-p/runtime/package.json")), "counted-runtime.ts"), runtimePath);
  fs.writeFileSync(path.join(srcDir, "plain.ts"), 'export function countFree(m:Map<string,number>,s:Set<number>){m.set("x",1);s.add(1)}');
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          allowSyntheticDefaultImports: true,
          downlevelIteration: true,
          module: "commonjs",
          moduleResolution: "Node",
          moduleDetection: "force",
          noLib: true,
          skipLibCheck: true,
          target: "ESNext",
          strict: true,
          rootDir: "src",
          outDir: "out",
          baseUrl: ".",
          paths: {
            "@clock-p/runtime/counted-runtime": ["src/counted-runtime"],
          },
          typeRoots: ["node_modules/@rbxts"],
          types: ["compiler-types"],
          plugins: [
            {
              transform: TRANSFORM_PATH,
              type: "program",
              projectRoot: tempDir,
              include: ["src/**/*"],
            },
          ],
        },
        include: ["src/**/*.ts"],
        rbxts: {
          luau: true,
        },
      },
      undefined,
      2,
    ),
    "utf8",
  );

  const result = childProcess.spawnSync(
    process.execPath,
    [RBXTSC_CLI_PATH, "build", "-p", tsconfigPath, "--type", "package"],
    {
      cwd: tempDir,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);

  const outputPath = path.join(outDir, "main.luau");
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /createCountedMap/);
  assert.match(output, /createCountedSet/);
  assert.ok(!output.includes("countedMapSet"));
  assert.ok(!output.includes("countedMapDelete"));
  assert.match(output, /countedMapSizes/);
  assert.ok(!output.includes("countedMapClear"));
  assert.ok(!output.includes("countedSetAdd"));
  assert.ok(!output.includes("countedSetDelete"));
  assert.match(output, /countedSetSizes/);
  assert.ok(!output.includes("countedSetClear"));

  assert.doesNotMatch(output, /@clock-p|runtime\/containers/);
  const plain = fs.readFileSync(path.join(outDir, "plain.luau"), "utf8");
  assert.doesNotMatch(plain, /counted|WeakMap|TS\.import/i);
  const runtime = fs.readFileSync(path.join(outDir, "counted-runtime.luau"), "utf8");
  const reader = fs.readFileSync(path.join(outDir, "reader.luau"), "utf8");
  assert.match(reader, /countedMapSizes/);
  const harness = [
    "local script = { Parent = {} }; local TS = {}; local _G = {[script]=TS}",
    "local function runtime()",runtime,"end","local store=runtime()",
    "TS.import=function() return store end", "local function readModule()", reader, "end",
    "local reader=readModule()", 'TS.import=function(_, _, name) return if name == "reader" then reader else store end',
    "local function sample()",output,"end",
    "assert(sample().summary == 10)", 'print("counted summary=10")'
  ].join("\n");
  const run = childProcess.spawnSync("lune", ["run", "-"], { input:harness, encoding:"utf8" });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  assert.match(run.stdout, /summary=10/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Counted identity follows imports, business names remain ordinary, unsupported accesses fail before emit", () => {
  const header = 'import {CountedMap as C} from "@clock-p/runtime/containers"; ';
  const positive = transformSource(header + 'function f(m:C<string,number>){m.set("x", 1);return m.size}');
  assert.match(positive, /m: Map<string, number>/);
  assert.doesNotMatch(positive, /@clock-p\/runtime\/containers/);
  const business = transformSource("class CountedMap { size=3; set(){} } const m=new CountedMap();m.set();const n=m.size;");
  assert.doesNotMatch(business, /countedRuntime|createCountedMap/i);
  for (const body of [
    'const F=C', 'sink(C)', 'export {C}', 'C()', 'const holder={C}',
    'const m=new C<string,number>();m["set"]("x",1)', 'declare const k:string;const m=new C();m[k]()',
    'function f(m:C<string,number>|undefined){return m?.size}', 'const m=new C();m?.set("x",1)',
    'const m=new C();m.set?.("x",1)', 'const m=new C();const {size}=m',
    'const m=new C();let size;({size}=m)', 'const m=new C();const { ...rest }=m',
  ]) {
    assert.throws(() => transformSource(header + body), /Counted/, body);
    const result = getWrappedDiagnostics(path.resolve("src/sample.ts"), header+body);
    assert.ok(result.wrappedDiagnostics.some(d=>d.code===92005), body);
  }
});

test("public Counted values preserve their facade in contextual initializers and returns", () => {
  const file = path.resolve("src/sample.ts");
  const declarations = path.resolve("packages/runtime/containers.d.ts");
  const types = SUPPORT_TYPES + "\ninterface Array<T> { [i:number]:T; }";
  function check(body, invalid) {
    const source = countedImport + "type M=CountedMap<string,number>;type View={size:number};" +
      "declare const m:M;declare const s:CountedSet<number>;declare const cond:boolean;" + body;
    const service = createLanguageService({[declarations]: types, [file]: source});
    try {
      const program = service.getProgram();
      const author = program.getSourceFile(file);
      const diagnostics = pluginInit.collectContainerDiagnostics(ts, author, program.getTypeChecker()).diagnostics;
      const emit = () => ts.transform(author, [createArrayLengthTransform(program, {
        projectRoot:process.cwd(), include:["src/**/*.ts"],
      }, { ts })]).dispose();
      if (invalid) {
        assert.ok(diagnostics.some(d => d.code === 92005 && /widen/.test(d.messageText)), body);
        assert.throws(emit, /cannot widen/, body);
      } else {
        assert.deepEqual(diagnostics, []);
        assert.doesNotThrow(emit);
      }
    } finally {
      service.dispose();
    }
  }
  for (const body of [
    "const f=():View=>m", "const arr:View[]=[m]", "const box:{m:View}={m}",
    "function f(x:View=m){return x.size}", "class Box{x:View=m}", "const w:View=cond?m:{size:0}",
    "const box:{s:View}={s}", "const arr:View[]=([m] satisfies View[])",
    "const f=(():View=>m) satisfies (()=>View)",
  ]) check(body, true);
  check("const f=():M=>m;const arr:M[]=[m];const box:{m:M}={m};function f2(x:M=m){return x.size}" +
    "class Box{x:M=m}const same:M=cond?m:m;const ok=m satisfies View;ok.size;" +
    "const list=[m] satisfies View[]; const checkedBox={m} satisfies {m:View};" +
    "const make=(()=>{return m}) satisfies (()=>View);", false);
});
