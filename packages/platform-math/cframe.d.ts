import type { Vec3 } from "./vec3";

export interface CFrameHost {}
declare const webPose: unique symbol;
export type CFrame = CFrameHost extends { readonly pose: infer T } ? T : { readonly [webPose]: true };
export type RotationOrder = "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX";

export declare namespace CFrame {
    const identity: CFrame;
    function create(): CFrame;
    function create(position: Vec3): CFrame;
    function create(position: Vec3, lookAt: Vec3): CFrame;
    function create(x: number, y: number, z: number): CFrame;
    function create(x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): CFrame;
    function create(x: number, y: number, z: number, r00: number, r01: number, r02: number,
        r10: number, r11: number, r12: number, r20: number, r21: number, r22: number): CFrame;
    function angles(rx: number, ry: number, rz: number): CFrame;
    function fromAxisAngle(axis: Vec3, radians: number): CFrame;
    function fromEulerAngles(rx: number, ry: number, rz: number, order?: RotationOrder): CFrame;
    function fromEulerAnglesXYZ(rx: number, ry: number, rz: number): CFrame;
    function fromEulerAnglesYXZ(rx: number, ry: number, rz: number): CFrame;
    function fromOrientation(rx: number, ry: number, rz: number): CFrame;
    function fromMatrix(position: Vec3, vx: Vec3, vy: Vec3, vz?: Vec3): CFrame;
    function lookAt(at: Vec3, target: Vec3, up?: Vec3): CFrame;
    function lookAlong(at: Vec3, direction: Vec3, up?: Vec3): CFrame;
    function position(pose: CFrame): Vec3;
    function rotation(pose: CFrame): CFrame;
    function x(pose: CFrame): number;
    function y(pose: CFrame): number;
    function z(pose: CFrame): number;
    function lookVector(pose: CFrame): Vec3;
    function rightVector(pose: CFrame): Vec3;
    function upVector(pose: CFrame): Vec3;
    function xVector(pose: CFrame): Vec3;
    function yVector(pose: CFrame): Vec3;
    function zVector(pose: CFrame): Vec3;
    function inverse(pose: CFrame): CFrame;
    function lerp(pose: CFrame, goal: CFrame, alpha: number): CFrame;
    function orthonormalize(pose: CFrame): CFrame;
    function toWorldSpace(pose: CFrame, local: CFrame): CFrame;
    function toObjectSpace(pose: CFrame, world: CFrame): CFrame;
    function pointToWorldSpace(pose: CFrame, local: Vec3): Vec3;
    function pointToObjectSpace(pose: CFrame, world: Vec3): Vec3;
    function vectorToWorldSpace(pose: CFrame, local: Vec3): Vec3;
    function vectorToObjectSpace(pose: CFrame, world: Vec3): Vec3;
    function getComponents(pose: CFrame): [number, number, number, number, number, number, number, number, number, number, number, number];
    function toEulerAnglesXYZ(pose: CFrame): [number, number, number];
    function toEulerAnglesYXZ(pose: CFrame): [number, number, number];
    function toOrientation(pose: CFrame): [number, number, number];
    function toAxisAngle(pose: CFrame): [Vec3, number];
    function fuzzyEq(pose: CFrame, other: CFrame, epsilon?: number): boolean;
    function equals(pose: CFrame, other: CFrame): boolean;
    function add(pose: CFrame, offset: Vec3): CFrame;
    function sub(pose: CFrame, offset: Vec3): CFrame;
    function mul(pose: CFrame, other: CFrame): CFrame;
    function mul(pose: CFrame, other: Vec3): Vec3;
    function mul(pose: CFrame, other: CFrame | Vec3): CFrame | Vec3;
}
