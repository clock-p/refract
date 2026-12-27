"use strict";
const math = require("@clock-p/platform-math/transform");
const buffer = require("@clock-p/buffer/transform");
const skeleton = require("@clock-p/skeleton/transform");
const runtime = require("@clock-p/runtime/transform");
const robloxHelpers = Symbol.for("@clock-p/primitives/roblox-helpers");

function rewriteSource(source, fileName, target, options = {}) {
    const shared = options.enforce === true || options.shared?.(fileName)
        || (typeof options.enforce === "function" && options.enforce(fileName));
    const mathEdits = math.rewriteSource(source, fileName, target, shared, { ...options, robloxCompat: options.robloxCompat ?? true });
    const afterMath = mathEdits?.toString() ?? source;
    const lowerBuffer = options.postprocess ?? buffer.rewriteSource;
    const afterBuffer = lowerBuffer(afterMath, fileName, target)?.toString() ?? afterMath;
    const skeletonEdits = skeleton.rewriteSource(afterBuffer, fileName, target);
    const afterSkeleton = skeletonEdits?.toString() ?? afterBuffer;
    let generated;
    if (target === "roblox" && (options.stripInfo || options.profiler === false))
        generated = new Set([...(mathEdits?.[robloxHelpers] ?? []), ...(skeletonEdits?.[robloxHelpers] ?? [])]);
    const output = runtime.rewriteSource(afterSkeleton, fileName, target, options, source, generated)?.toString() ?? afterSkeleton;
    return output === source ? undefined : output;
}

module.exports = rewriteSource;
module.exports.rewriteSource = rewriteSource;
