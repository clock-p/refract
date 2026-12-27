const { rewriteSource } = require("./transform.cjs");

module.exports = function platformSkeleton() {
    return {
        name: "clock-p-skeleton",
        enforce: "pre",
        transform(code, id) {
            const file = id.split("?")[0];
            if (!/\.[cm]?[jt]sx?$/.test(file)) return;
            const output = rewriteSource(code, file, "web");
            if (output) return { code: output.toString(), map: output.generateMap({ source: file, hires: true }) };
        },
    };
};
