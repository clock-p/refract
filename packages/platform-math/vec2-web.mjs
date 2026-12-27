// 二维输入值保持只读，交叉积返回垂直于平面的有符号标量。
export function create(X = 0, Y = 0) { return { X, Y }; }
export const zero = Object.freeze(create()), one = Object.freeze(create(1, 1));
export const xAxis = Object.freeze(create(1, 0)), yAxis = Object.freeze(create(0, 1));
export function x(v) { return v.X; }
export function y(v) { return v.Y; }
export function magnitude(v) { return Math.hypot(v.X, v.Y); }
export function unit(v) { return div(v, magnitude(v)); }
export function abs(v) { return create(Math.abs(v.X), Math.abs(v.Y)); }
export function ceil(v) { return create(Math.ceil(v.X), Math.ceil(v.Y)); }
export function floor(v) { return create(Math.floor(v.X), Math.floor(v.Y)); }
export function sign(v) { return create(Math.sign(v.X), Math.sign(v.Y)); }
export function dot(a, b) { return a.X * b.X + a.Y * b.Y; }
export function cross(a, b) { return a.X * b.Y - a.Y * b.X; }
export function angle(a, b, signed = false) {
    const determinant = cross(a, b);
    const radians = Math.atan2(Math.abs(determinant), dot(a, b));
    return signed && determinant < 0 ? -radians : radians;
}
export function lerp(a, b, t) { return create(a.X + (b.X-a.X)*t, a.Y + (b.Y-a.Y)*t); }
export function equals(a, b) { return a.X === b.X && a.Y === b.Y; }
export function fuzzyEq(a, b, epsilon = 1e-5) {
    return Math.abs(a.X-b.X) <= epsilon * (1+Math.abs(a.X)) && Math.abs(a.Y-b.Y) <= epsilon * (1+Math.abs(a.Y));
}
function extrema(v, others, compare) {
    let { X, Y } = v;
    for (const other of others) { X = compare(X, other.X); Y = compare(Y, other.Y); }
    return create(X, Y);
}
export function min(v, ...others) { return extrema(v, others, Math.min); }
export function max(v, ...others) { return extrema(v, others, Math.max); }
export function add(a, b) { return create(a.X + b.X, a.Y + b.Y); }
export function sub(a, b) { return create(a.X - b.X, a.Y - b.Y); }
export function mul(a, b) {
    return typeof b === "number" ? create(a.X*b, a.Y*b) : create(a.X*b.X, a.Y*b.Y);
}
export function div(a, b) {
    return typeof b === "number" ? create(a.X/b, a.Y/b) : create(a.X/b.X, a.Y/b.Y);
}
export function idiv(a, b) {
    return typeof b === "number" ? create(Math.floor(a.X/b), Math.floor(a.Y/b)) : create(Math.floor(a.X/b.X), Math.floor(a.Y/b.Y));
}
