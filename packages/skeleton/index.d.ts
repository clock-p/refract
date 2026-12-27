import type { CFrame } from "@clock-p/platform-math/cframe";

/** 骨骼与骨架句柄。宿主类型由目标编译器替换，身份比较直接使用 ===。 */
declare const boneBrand: unique symbol;
declare const skeletonBrand: unique symbol;

export interface SkeletonHost {}

export type Bone = SkeletonHost extends { readonly bone: infer B }
    ? B
    : { readonly [boneBrand]: true };

export type Skeleton = SkeletonHost extends { readonly skeleton: infer S }
    ? S
    : { readonly [skeletonBrand]: true };

export declare namespace Bone {
    /** 骨骼名称（Roblox 为 b.Name，Web 为 b.name）。 */
    function getName(b: Bone): string;
    /** 直接父骨骼；根骨骼返回 undefined，与 Skeleton 父索引 -1 等价。 */
    function getParent(b: Bone): Bone | undefined;

    /** 相对直接宿主父节点的参考局部姿态 R（只读，平移为当前模型尺寸下的 studs）。 */
    function getRestLocal(b: Bone): CFrame;

    /** 相对参考姿态 R 的局部偏移 D（满足 L = R * D，平移为 studs，沿参考骨局部轴）。 */
    function getPoseOffset(b: Bone): CFrame;
    /** 覆盖写入局部偏移 D；写入 CFrame.identity 恢复参考姿态。 */
    function setPoseOffset(b: Bone, offset: CFrame): void;

    /** 相对直接宿主父节点的当前完整局部姿态 L（L = R * D，平移为 studs）。 */
    function getPoseLocal(b: Bone): CFrame;
    /** 覆盖写入完整局部姿态 L；写入 CFrame.identity 将骨骼移至直接父原点。 */
    function setPoseLocal(b: Bone, pose: CFrame): void;

    /** 写一次 identity offset，将单根骨骼恢复到参考姿态。 */
    function resetPose(b: Bone): void;

    /** 采样当前动画后的世界刚体姿态 W（平移为 studs，旋转正交归一，读到本次写入）。 */
    function getPoseWorld(b: Bone): CFrame;
    /** 覆盖设置目标世界刚体姿态 W（按直接父节点当前刚体世界姿态 P 反算 L = P⁻¹ * W）。 */
    function setPoseWorld(b: Bone, worldPose: CFrame): void;
}

export declare namespace Skeleton {
    /** 拓扑序只读骨骼列表（0 基，父索引严格小于子索引，绑定期间稳定）。 */
    function getBones(s: Skeleton): readonly Bone[];
    /** 顶层根骨骼只读列表（支持多根，按拓扑序）。 */
    function getRoots(s: Skeleton): readonly Bone[];
    /** 与 getBones 对齐的父索引只读数组（0 基，根骨为 -1）。 */
    function getParentIndices(s: Skeleton): readonly number[];
    /** 返回骨骼在 s 中的 0 基索引；不属于 s 返回 -1。 */
    function getBoneIndex(s: Skeleton, bone: Bone): number;
    /** 按名查找：唯一命中返回 Bone，不存在返回 undefined，重名歧义抛错。 */
    function findBone(s: Skeleton, name: string): Bone | undefined;
    /** 预缓存的直接子骨骼只读列表（零分配，按 getBones 顺序，叶骨返回稳定空列表）；外来骨抛错。 */
    function getChildren(s: Skeleton, bone: Bone): readonly Bone[];

    /** 将骨架全部骨骼恢复至参考姿态。 */
    function resetPose(s: Skeleton): void;

    /** 骨架显式锚点的世界刚体姿态 A（平移为 studs，旋转正交归一）。 */
    function getAnchorWorld(s: Skeleton): CFrame;
    /** 骨骼当前姿态在骨架锚点空间下的表示 X = A⁻¹ * W；外来骨抛错。 */
    function getPoseInSkeleton(s: Skeleton, bone: Bone): CFrame;
    /** 覆盖设置骨骼在骨架锚点空间下的姿态（等价于 setPoseWorld(bone, A * pose)）；外来骨抛错。 */
    function setPoseInSkeleton(s: Skeleton, bone: Bone, pose: CFrame): void;
    /** 保持当前锚点、载体与模型尺度，将链上所有 D 取 identity 得到的骨架空间参考姿态；外来骨抛错。 */
    function getRestInSkeleton(s: Skeleton, bone: Bone): CFrame;
}
