import type { Bone as ThreeBone, Object3D } from "three";
import type { CFrame } from "@clock-p/platform-math/cframe";

export interface WebSkeleton {
    readonly bones: readonly ThreeBone[];
    readonly roots: readonly ThreeBone[];
    readonly parentIndices: readonly number[];
}

export interface BindThreeSkeletonOptions {
    readonly anchor: Object3D;
    readonly root?: Object3D;
    readonly bones?: readonly ThreeBone[];
    readonly restPose: "current" | ReadonlyMap<ThreeBone, CFrame>;
    readonly studsPerUnit?: number;
}

export function bindThreeSkeleton(options: BindThreeSkeletonOptions): WebSkeleton;
export function unbindThreeSkeleton(skeleton: WebSkeleton): void;

export function boneGetParent(b: ThreeBone): ThreeBone | undefined;
export function boneGetRestLocal(b: ThreeBone): CFrame;
export function boneGetPoseOffset(b: ThreeBone): CFrame;
export function boneSetPoseOffset(b: ThreeBone, offset: CFrame): void;
export function boneGetPoseLocal(b: ThreeBone): CFrame;
export function boneSetPoseLocal(b: ThreeBone, pose: CFrame): void;
export function boneResetPose(b: ThreeBone): void;
export function boneGetPoseWorld(b: ThreeBone): CFrame;
export function boneSetPoseWorld(b: ThreeBone, worldPose: CFrame): void;

export function skeletonGetBones(s: WebSkeleton): readonly ThreeBone[];
export function skeletonGetRoots(s: WebSkeleton): readonly ThreeBone[];
export function skeletonGetParentIndices(s: WebSkeleton): readonly number[];
export function skeletonGetBoneIndex(s: WebSkeleton, bone: ThreeBone): number;
export function skeletonFindBone(s: WebSkeleton, name: string): ThreeBone | undefined;
export function skeletonGetChildren(s: WebSkeleton, bone: ThreeBone): readonly ThreeBone[];
export function skeletonResetPose(s: WebSkeleton): void;
export function skeletonGetAnchorWorld(s: WebSkeleton): CFrame;
export function skeletonGetPoseInSkeleton(s: WebSkeleton, bone: ThreeBone): CFrame;
export function skeletonSetPoseInSkeleton(s: WebSkeleton, bone: ThreeBone, pose: CFrame): void;
export function skeletonGetRestInSkeleton(s: WebSkeleton, bone: ThreeBone): CFrame;
