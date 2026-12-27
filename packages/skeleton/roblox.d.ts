type EngineBone = Bone;

interface RobloxSkeletonHostShape {
    readonly bones: readonly EngineBone[];
    readonly roots: readonly EngineBone[];
    readonly parentIndices: readonly number[];
    readonly boneIndex: ReadonlyMap<EngineBone, number>;
    readonly byName: ReadonlyMap<string, EngineBone | false>;
    readonly childrenByIndex: readonly (readonly EngineBone[])[];
    readonly carriers: readonly BasePart[];
    readonly anchor: Model | BasePart;
}

import "./index";
declare module "./index" {
    interface SkeletonHost {
        readonly bone: EngineBone;
        readonly skeleton: RobloxSkeletonHostShape;
    }
}
