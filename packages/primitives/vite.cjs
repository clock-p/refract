const platformMath = require("@clock-p/platform-math/vite");
const platformBuffer = require("@clock-p/buffer/vite");
const platformSkeleton = require("@clock-p/skeleton/vite");
const platformRuntime = require("@clock-p/runtime/vite");

const ts = require("typescript");
const { checkPortableImports, sharedRulesHint } = require("./portable-imports.cjs");

function platformPrimitives(options = {}) {
    const importGate = {
        name: "clock-p-portable-imports",
        enforce: "pre",
        transform: {
            order: "pre",
            handler(source, id) {
                const file = id.split("?")[0];
                if (file.startsWith("\0") || !/\.[cm]?[jt]sx?$/.test(file) || !options.shared?.(file)) return;
                checkPortableImports(ts, ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
            },
        },
    };
    const shared = file => options.shared?.(file) && !options.importsOnly?.(file);
    const math = platformMath({ shared, robloxCompat: options.robloxCompat ?? true });
    const transform = math.transform.handler;
    math.transform.handler = function (source, id) {
        try {
            return transform.call(this, source, id);
        } catch (error) {
            if (error instanceof Error && shared(id.split("?")[0])) error.message += sharedRulesHint;
            throw error;
        }
    };
    return [importGate, math, platformBuffer(), platformSkeleton(),
        platformRuntime({ profiler: options.profiler, stripInfo: options.stripInfo })];
}

module.exports = platformPrimitives;
