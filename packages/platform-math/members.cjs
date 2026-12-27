// 编译器与 JS 入口共用这张表。左侧固定为 Platform 的公共成员名。
const nativeMath = Object.fromEntries(
    "abs acos asin atan atan2 ceil cos cosh exp floor log10 max min pow sign sin sinh sqrt tan tanh".split(" ").map(name => [name, name])
);
Object.assign(nativeMath, { pi: "PI", e: "E", sqrt2: "SQRT2" });
const nativeNumber = { isfinite: "isFinite", isnan: "isNaN", huge: "POSITIVE_INFINITY", nan: "NaN" };
const helpers = new Set("phi tau clamp isinf deg rad fmod lerp map log modf frexp ldexp random randomseed noise".split(" "));
module.exports = { nativeMath, nativeNumber, helpers };
