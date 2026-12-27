// 只读值；场景宿主可以直接读取三分量，运算总是保留输入。
export function create(X = 0, Y = 0, Z = 0) { return { X, Y, Z }; }
export const zero = Object.freeze(create()), one = Object.freeze(create(1, 1, 1));
export const xAxis = Object.freeze(create(1, 0, 0)), yAxis = Object.freeze(create(0, 1, 0)), zAxis = Object.freeze(create(0, 0, 1));
const axes = { X: xAxis, Y: yAxis, Z: zAxis };
const faces = {
    Right: xAxis, Top: yAxis, Back: zAxis,
    Left: Object.freeze(create(-1)), Bottom: Object.freeze(create(0, -1)), Front: Object.freeze(create(0, 0, -1)),
};
export function fromAxis(axis) { return axes[axis]; }
export function fromNormalId(face) { return faces[face]; }
export function x(v) { return v.X; }
export function y(v) { return v.Y; }
export function z(v) { return v.Z; }
export function magnitude(v) { return Math.hypot(v.X, v.Y, v.Z); }
export function unit(v) { return div(v, magnitude(v)); }
export function abs(v) { return create(Math.abs(v.X), Math.abs(v.Y), Math.abs(v.Z)); }
export function ceil(v) { return create(Math.ceil(v.X), Math.ceil(v.Y), Math.ceil(v.Z)); }
export function floor(v) { return create(Math.floor(v.X), Math.floor(v.Y), Math.floor(v.Z)); }
export function sign(v) { return create(Math.sign(v.X), Math.sign(v.Y), Math.sign(v.Z)); }
export function dot(a, b) { return a.X * b.X + a.Y * b.Y + a.Z * b.Z; }
export function cross(a, b) { return create(a.Y * b.Z - a.Z * b.Y, a.Z * b.X - a.X * b.Z, a.X * b.Y - a.Y * b.X); }
export function angle(a, b, axis) {
    const normal = cross(a, b);
    const radians = Math.atan2(magnitude(normal), dot(a, b));
    return axis !== undefined && dot(normal, axis) < 0 ? -radians : radians;
}
export function lerp(a, b, t) {
    return create(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t, a.Z + (b.Z - a.Z) * t);
}
export function equals(a, b) { return a.X === b.X && a.Y === b.Y && a.Z === b.Z; }
function close(a, b, epsilon) { return Math.abs(a - b) <= epsilon * (1 + Math.abs(a)); }
export function fuzzyEq(a, b, epsilon = 1e-5) {
    return close(a.X, b.X, epsilon) && close(a.Y, b.Y, epsilon) && close(a.Z, b.Z, epsilon);
}
function extrema(v, others, compare) {
    let { X, Y, Z } = v;
    for (const other of others) {
        X = compare(X, other.X); Y = compare(Y, other.Y); Z = compare(Z, other.Z);
    }
    return create(X, Y, Z);
}
export function min(v, ...others) { return extrema(v, others, Math.min); }
export function max(v, ...others) { return extrema(v, others, Math.max); }
export function add(a, b) { return create(a.X + b.X, a.Y + b.Y, a.Z + b.Z); }
export function sub(a, b) { return create(a.X - b.X, a.Y - b.Y, a.Z - b.Z); }
export function mul(a, b) {
    return typeof b === "number" ? create(a.X * b, a.Y * b, a.Z * b) : create(a.X * b.X, a.Y * b.Y, a.Z * b.Z);
}
export function div(a, b) {
    return typeof b === "number" ? create(a.X / b, a.Y / b, a.Z / b) : create(a.X / b.X, a.Y / b.Y, a.Z / b.Z);
}
export function idiv(a, b) {
    return typeof b === "number"
        ? create(Math.floor(a.X / b), Math.floor(a.Y / b), Math.floor(a.Z / b))
        : create(Math.floor(a.X / b.X), Math.floor(a.Y / b.Y), Math.floor(a.Z / b.Z));
}
