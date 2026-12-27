export interface Color3Host {}
export type Color3 = Color3Host extends { readonly color: infer C }
    ? C : { readonly R: number; readonly G: number; readonly B: number };

export declare namespace Color3 {
    function create(r?: number, g?: number, b?: number): Color3;
    function fromRGB(r?: number, g?: number, b?: number): Color3;
    function fromHSV(h: number, s: number, v: number): Color3;
    function fromHex(hex: string): Color3;
    function r(color: Color3): number;
    function g(color: Color3): number;
    function b(color: Color3): number;
    function lerp(color: Color3, goal: Color3, alpha: number): Color3;
    function toHSV(color: Color3): [number, number, number];
    function toHex(color: Color3): string;
    function equals(a: Color3, b: Color3): boolean;
}
