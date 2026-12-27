import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

test("TaskId 品牌在 TypeScript 消费端阻止裸 number 和不相容结果类型", () => {
  const program = ts.createProgram(["tests/brand.ts"], {
    module: ts.ModuleKind.NodeNext, strict: true, noEmit: true, types: [], target: ts.ScriptTarget.ES2022,
  });
  const errors = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), []);
});

test("真实 rbxtsc 产物将 Clock 直接降为毫秒，通道、缓存与适配器保持宿主边界", () => {
  const read = path => readFileSync(path, "utf8");
  const core = readdirSync("out/shared").filter(name => name.endsWith(".luau"))
    .map(name => read("out/shared/" + name)).join("\n");
  assert.match(core, /os\.clock\(\) \* 1000/);
  assert.doesNotMatch(core, /\b(?:Promise|PromiseLike|Clock|CountedMap|CountedSet)\b|\b(?:task|coroutine)\s*[.:]|\.size\b/);
  assert.deepEqual([...new Set(core.match(/TS\.\w+/g))].sort(), ["TS.import", "TS.try"]);
  assert.match(read("out/shared/hub.luau"), /self\.running -= 1/);
  assert.match(read("out/roblox/init.luau"), /task\.spawn\(function\(\)/);
  assert.match(read("out/roblox/init.luau"), /pcall\(run, req\)/);
});
