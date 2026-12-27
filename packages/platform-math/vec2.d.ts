/** Roblox 工程通过 roblox.d.ts 接入引擎值类型；Web 暴露只读分量。 */
export interface Vec2Host {}
declare const webVec2: unique symbol;
export type Vec2 = Vec2Host extends { readonly vector: infer V }
    ? V : { readonly [webVec2]: true; readonly X: number; readonly Y: number };

export declare namespace Vec2 {
    function create(x?: number, y?: number): Vec2;
    const zero: Vec2;
    const one: Vec2;
    const xAxis: Vec2;
    const yAxis: Vec2;
    function x(v: Vec2): number;
    function y(v: Vec2): number;
    function magnitude(v: Vec2): number;
    function unit(v: Vec2): Vec2;
    function abs(v: Vec2): Vec2;
    function ceil(v: Vec2): Vec2;
    function floor(v: Vec2): Vec2;
    function sign(v: Vec2): Vec2;
    function lerp(v: Vec2, goal: Vec2, alpha: number): Vec2;
    function dot(v: Vec2, other: Vec2): number;
    function cross(v: Vec2, other: Vec2): number;
    function angle(v: Vec2, other: Vec2, signed?: boolean): number;
    function fuzzyEq(v: Vec2, other: Vec2, epsilon?: number): boolean;
    function equals(v: Vec2, other: Vec2): boolean;
    function min(v: Vec2, ...others: Vec2[]): Vec2;
    function max(v: Vec2, ...others: Vec2[]): Vec2;
    function add(v: Vec2, other: Vec2): Vec2;
    function sub(v: Vec2, other: Vec2): Vec2;
    function mul(v: Vec2, other: Vec2 | number): Vec2;
    function div(v: Vec2, other: Vec2 | number): Vec2;
    function idiv(v: Vec2, other: Vec2 | number): Vec2;
}
