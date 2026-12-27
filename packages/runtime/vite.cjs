const { rewriteSource } = require("./transform.cjs");

module.exports = function platformRuntime(options = {}) {
    return {
        name: "clock-p-runtime",
        enforce: "pre",
        transform(code, id) {
            const file = id.split("?")[0];
            if (!/\.[cm]?[jt]sx?$/.test(file) || !code.includes("@clock-p/runtime/")) return;
            // 也支持 Vite 虚拟源码。已有后端 import 时用原始 source map 区分作者导入与插件合成导入。
            const map = code.includes("-web") || code.includes("/web") ? this.getCombinedSourcemap?.() : undefined;
            const original = map?.sourcesContent?.length === 1 ? map.sourcesContent[0] : undefined;
            const output = rewriteSource(code, file, "web", options, original);
            if (output) return { code: output.toString(), map: output.generateMap({ source: file, hires: true }) };
        },
    };
};
