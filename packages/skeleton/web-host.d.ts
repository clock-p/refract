import type { Bone as ThreeBone } from "three";
import type { WebSkeleton } from "./web";
import "./index";

declare module "./index" {
    interface SkeletonHost {
        readonly bone: ThreeBone;
        readonly skeleton: WebSkeleton;
    }
}
