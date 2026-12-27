const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const { checkNativeAccess, rewriteSource } = require("../transform.cjs");

test("直线与分支合流后连续读取同一变量时，宿主检查复用可达写点", () => {
    const count = 128;
    const fileName = "accumulate.ts";
    const source = [
        "export function accumulate(sample: { x: number }, flag: boolean) {",
        "performance.mark('start');",
        "let total = 0;",
        "total += sample.x;\n".repeat(count),
        "if (flag) sample = { x: 1 }; else sample = { x: 2 };",
        "if (flag) { total += sample.x; } else { total -= sample.x; }\n".repeat(count),
        "return total;",
        "}",
    ].join("\n");
    const options = { noLib: true, noResolve: true, types: [] };
    const host = ts.createCompilerHost(options);
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    host.getSourceFile = name => name === fileName ? file : undefined;
    const checker = ts.createProgram([fileName], options, host).getTypeChecker();

    // 回溯经过 total 的写点时需查询其符号，按次数断言可避免计时波动。
    let lookups = 0;
    const counted = {
        ...checker,
        getSymbolAtLocation(node) {
            if (node.text === "total") lookups++;
            return checker.getSymbolAtLocation(node);
        },
    };
    checkNativeAccess(ts, counted, file, (_, __, message) => assert.fail(message));
    const assignments = 3 * count;
    assert.ok(lookups <= 4 * assignments, `${assignments} 条赋值触发了 ${lookups} 次 total 符号查询`);
});

test("同一控制流位置区分不同绑定，循环回边的宿主写入可达，后续覆盖生效", () => {
    const source = `
        export function f(flag: boolean) {
            const local = { now() {}, mark() {} };
            let clock = local;
            let other = local;
            while (flag) {
                clock.mark;
                other.now;
                if (flag) clock = performance;
            }
            clock.mark;
            other.now;
    `;
    const check = end => rewriteSource(source + end + "}", "loop.ts", "roblox", true);
    assert.doesNotThrow(() => check("clock = local; return clock.now();"));
    assert.throws(() => check("return clock.now();"), /共享源码.*公共 Clock/);
});
