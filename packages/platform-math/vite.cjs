const { rewriteSource } = require("./transform.cjs");

module.exports = function platformMath(options = {}) {
    return {
        name: "refract-platform-math",
        enforce: "pre",
        transform: {
            // 先检查共享 TS，再让 Buffer 等普通 pre 插件产生宿主原语。
            order: "pre",
            handler(source, id) {
                if (id.startsWith("\0")) return;
                const file = id.split("?")[0];
                if (!/\.[cm]?[jt]sx?$/.test(file)) return;
                const normalized = file.replaceAll("\\", "/");
                const shared = options.shared?.(file) === true;
                if (!shared && normalized.includes("/node_modules/")) return;
                if (!shared && /\.[cm]?jsx?$/.test(file)) return;
                const result = rewriteSource(source, file, "web", shared, options);
                if (result) return { code: result.toString(), map: result.generateMap({ source: file, hires: true }) };
            },
        },
    };
};
