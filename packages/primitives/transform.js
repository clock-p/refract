"use strict";
const math = require("@clock-p/platform-math/transform");
const buffer = require("@clock-p/buffer/transform");
const skeleton = require("@clock-p/skeleton/transform");
const runtime = require("@clock-p/runtime/transform");

// rbxtsc 会把加载工厂时抛出的错误记为警告。编译诊断从 context 初始化开始生效。
function platformPrimitives(program, options = {}, extras = {}) {
    const config = { ...options, robloxCompat: options.robloxCompat ?? true };
    let factories;
    return context => {
        factories ??= [math, buffer, skeleton, runtime].map(create => create(program, config, extras));
        const visitors = factories.map(create => create(context));
        return file => {
            for (const visit of visitors) file = visit(file);
            return file;
        };
    };
}

module.exports = platformPrimitives;
module.exports.default = platformPrimitives;
module.exports.rewriteSource = require("./rewrite.cjs");
