// Three 使用列主序存储。公共构造和 getComponents 按 Roblox 的行主序。
import { Matrix4 } from "three/src/math/Matrix4.js";
import { Quaternion } from "three/src/math/Quaternion.js";
import { Euler } from "three/src/math/Euler.js";
import * as V from "./vec3-web.mjs";

function fromQuaternion(q, X, Y, Z) {
    return new Matrix4().makeRotationFromQuaternion(q).setPosition(X, Y, Z);
}
export const identity = new Matrix4();
Object.freeze(identity.elements);
Object.freeze(identity);
export function create(...args) {
    if (args.length === 0) return identity;
    const [a, b, c] = args;
    if (typeof a !== "number") {
        if (b === undefined) return create(a.X, a.Y, a.Z);
        // 两向量构造在接近竖直时以 X 轴作 up；lookAt 单独处理平行输入。
        const direction = V.unit(V.sub(b, a));
        return lookAlong(a, direction, Math.abs(direction.Y) > .99 ? V.xAxis : V.yAxis);
    }
    if (args.length === 3) return new Matrix4().makeTranslation(a, b, c);
    if (args.length === 7) return fromQuaternion(new Quaternion(args[3], args[4], args[5], args[6]).normalize(), a, b, c);
    const [, , , xx, xy, xz, yx, yy, yz, zx, zy, zz] = args;
    return new Matrix4().set(xx, xy, xz, a, yx, yy, yz, b, zx, zy, zz, c, 0, 0, 0, 1);
}
export function x(p) { return p.elements[12]; }
export function y(p) { return p.elements[13]; }
export function z(p) { return p.elements[14]; }
function column(p, i) { const e = p.elements; return V.create(e[i], e[i+1], e[i+2]); }
export function position(p) { return column(p, 12); }
export function rotation(p) { return p.clone().setPosition(0, 0, 0); }
export function xVector(p) { return column(p, 0); }
export function yVector(p) { return column(p, 4); }
export function zVector(p) { return column(p, 8); }
export const rightVector = xVector, upVector = yVector;
export function lookVector(p) { return V.mul(zVector(p), -1); }
export function fromMatrix(p, vx, vy, vz = V.unit(V.cross(vx, vy))) {
    return create(p.X, p.Y, p.Z, vx.X, vy.X, vz.X, vx.Y, vy.Y, vz.Y, vx.Z, vy.Z, vz.Z);
}
export function lookAlong(at, direction, up = V.yAxis) {
    const back = V.unit(V.mul(direction, -1));
    let right = V.cross(V.unit(up), back);
    if (V.magnitude(right) < 5e-7) {
        right = V.cross(V.xAxis, back);
        if (V.magnitude(right) < 5e-7) right = V.cross(V.yAxis, back);
    }
    right = V.unit(right);
    return fromMatrix(at, right, V.cross(back, right), back);
}
export function lookAt(at, target, up) { return lookAlong(at, V.sub(target, at), up); }
export function fromEulerAngles(rx, ry, rz, order = "XYZ") {
    return new Matrix4().makeRotationFromEuler(new Euler(rx, ry, rz, order));
}
export function fromEulerAnglesXYZ(rx, ry, rz) { return fromEulerAngles(rx, ry, rz, "XYZ"); }
export function fromEulerAnglesYXZ(rx, ry, rz) { return fromEulerAngles(rx, ry, rz, "YXZ"); }
export const angles = fromEulerAnglesXYZ, fromOrientation = fromEulerAnglesYXZ;
export function fromAxisAngle(axis, radians) {
    const n = V.unit(axis), s = Math.sin(radians / 2);
    return fromQuaternion(new Quaternion(n.X*s, n.Y*s, n.Z*s, Math.cos(radians/2)), 0, 0, 0);
}
export function vectorToWorldSpace(p, v) {
    const e = p.elements;
    return V.create(e[0]*v.X + e[4]*v.Y + e[8]*v.Z, e[1]*v.X + e[5]*v.Y + e[9]*v.Z, e[2]*v.X + e[6]*v.Y + e[10]*v.Z);
}
export function vectorToObjectSpace(p, v) {
    const e = p.elements;
    return V.create(e[0]*v.X + e[1]*v.Y + e[2]*v.Z, e[4]*v.X + e[5]*v.Y + e[6]*v.Z, e[8]*v.X + e[9]*v.Y + e[10]*v.Z);
}
export function pointToWorldSpace(p, v) { return V.add(vectorToWorldSpace(p, v), position(p)); }
export function pointToObjectSpace(p, v) { return vectorToObjectSpace(p, V.sub(v, position(p))); }
export function inverse(p) {
    const e = p.elements, t = V.mul(vectorToObjectSpace(p, position(p)), -1);
    return create(t.X,t.Y,t.Z,e[0],e[1],e[2],e[4],e[5],e[6],e[8],e[9],e[10]);
}
export function toWorldSpace(p, local) { return new Matrix4().multiplyMatrices(p, local); }
export function toObjectSpace(p, world) { return toWorldSpace(inverse(p), world); }
export function mul(p, other) { return other.isMatrix4 ? toWorldSpace(p, other) : pointToWorldSpace(p, other); }
export function add(p, v) { return p.clone().setPosition(x(p)+v.X, y(p)+v.Y, z(p)+v.Z); }
export function sub(p, v) { return p.clone().setPosition(x(p)-v.X, y(p)-v.Y, z(p)-v.Z); }
export function lerp(p, goal, alpha) {
    if (alpha === 0) return p;
    if (alpha === 1) return goal;
    const q = new Quaternion().setFromRotationMatrix(p);
    q.slerp(new Quaternion().setFromRotationMatrix(goal), alpha);
    const t = V.lerp(position(p), position(goal), alpha);
    return fromQuaternion(q, t.X, t.Y, t.Z);
}
export function orthonormalize(p) {
    const vx = V.unit(xVector(p)), yInput = yVector(p), zInput = zVector(p);
    const vy = V.unit(V.sub(yInput, V.mul(vx, V.dot(vx, yInput))));
    const vz = V.unit(V.sub(V.sub(zInput, V.mul(vx, V.dot(vx, zInput))), V.mul(vy, V.dot(vy, zInput))));
    return fromMatrix(position(p), vx, vy, vz);
}
export function getComponents(p) {
    const e = p.elements;
    return [e[12],e[13],e[14],e[0],e[4],e[8],e[1],e[5],e[9],e[2],e[6],e[10]];
}
function euler(p, order) {
    const r = new Euler().setFromRotationMatrix(p, order);
    return [r.x, r.y, r.z];
}
export function toEulerAnglesXYZ(p) { return euler(p, "XYZ"); }
export function toEulerAnglesYXZ(p) { return euler(p, "YXZ"); }
export const toOrientation = toEulerAnglesYXZ;
export function toAxisAngle(p) {
    const q = new Quaternion().setFromRotationMatrix(p);
    const length = Math.hypot(q.x, q.y, q.z);
    if (length === 0) return [V.xAxis, 0];
    const k = (q.w < 0 ? -1 : 1) / length;
    return [V.create(q.x*k, q.y*k, q.z*k), 2*Math.atan2(length, Math.abs(q.w))];
}
export function equals(p, other) { return p.equals(other); }
export function fuzzyEq(p, other, epsilon = 1e-5) {
    return V.fuzzyEq(position(p), position(other), epsilon)
        && V.fuzzyEq(xVector(p), xVector(other), epsilon)
        && V.fuzzyEq(yVector(p), yVector(other), epsilon)
        && V.fuzzyEq(zVector(p), zVector(other), epsilon);
}
