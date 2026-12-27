"use strict";

const fs = require("node:fs");
const path = require("node:path");
const names = ["counted-runtime", "flatten-class", "inline"];
const roots = new WeakMap();

// 从消费方 Program 确认作者身份。编译器可能安装在另一个依赖树中。
function runtimeRoot(program) {
  if (!program?.getSourceFiles) return "";
  if (roots.has(program)) return roots.get(program);
  let root;
  for (const file of program.getSourceFiles()) {
    const name = path.basename(file.fileName).replace(/(?:\.d)?\.ts$/, "");
    if (!names.includes(name)) continue;
    const directory = path.dirname(path.resolve(file.fileName));
    const manifest = path.join(directory, "package.json");
    if (!fs.existsSync(manifest)) continue;
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (pkg.name !== "@clock-p/runtime") continue;
    const entry = pkg.exports?.["./" + name];
    if (file.isDeclarationFile || (entry?.types ?? entry) !== "./" + name + ".ts") {
      throw new Error("Expected public @clock-p/runtime author .ts implementation: " + file.fileName);
    }
    if (root && root !== directory) {
      throw new Error("Multiple @clock-p/runtime author roots: " + root + ", " + directory);
    }
    root = directory;
  }
  roots.set(program, root ?? "");
  return roots.get(program);
}

// 供 rootDir 受限的 Roblox 工程使用。只同步这三个模块及其公开来源。
function syncRuntime(target, project = process.cwd()) {
  const source = path.dirname(require.resolve("@clock-p/runtime/package.json", { paths: [project] }));
  fs.mkdirSync(target, { recursive: true });
  const exports = {};
  for (const name of names) {
    const file = name + ".ts";
    exports["./" + name] = "./" + file;
    fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "@clock-p/runtime", exports }));
}

module.exports = { runtimeRoot, syncRuntime };
