/** Roblox 工程通过 roblox.d.ts 接入引擎值类型；Web 暴露只读分量。 */
export interface Vec3Host {}
export type Vec3 = Vec3Host extends { readonly vector: infer V }
    ? V : { readonly X: number; readonly Y: number; readonly Z: number };

export declare namespace Vec3 {
    function create(x?: number, y?: number, z?: number): Vec3;
    const zero: Vec3;
    const one: Vec3;
    const xAxis: Vec3;
    const yAxis: Vec3;
    const zAxis: Vec3;
    function fromAxis(axis: "X" | "Y" | "Z"): Vec3;
    function fromNormalId(face: "Right" | "Top" | "Back" | "Left" | "Bottom" | "Front"): Vec3;
    function x(v: Vec3): number;
    function y(v: Vec3): number;
    function z(v: Vec3): number;
    function magnitude(v: Vec3): number;
    function unit(v: Vec3): Vec3;
    function abs(v: Vec3): Vec3;
    function ceil(v: Vec3): Vec3;
    function floor(v: Vec3): Vec3;
    function sign(v: Vec3): Vec3;
    function lerp(v: Vec3, goal: Vec3, alpha: number): Vec3;
    function dot(v: Vec3, other: Vec3): number;
    function cross(v: Vec3, other: Vec3): Vec3;
    function angle(v: Vec3, other: Vec3, axis?: Vec3): number;
    function fuzzyEq(v: Vec3, other: Vec3, epsilon?: number): boolean;
    function equals(v: Vec3, other: Vec3): boolean;
    function min(v: Vec3, ...others: Vec3[]): Vec3;
    function max(v: Vec3, ...others: Vec3[]): Vec3;
    function add(v: Vec3, other: Vec3): Vec3;
    function sub(v: Vec3, other: Vec3): Vec3;
    function mul(v: Vec3, other: Vec3 | number): Vec3;
    function div(v: Vec3, other: Vec3 | number): Vec3;
    function idiv(v: Vec3, other: Vec3 | number): Vec3;
}
