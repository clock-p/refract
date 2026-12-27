/** Roblox 侧骨架绑定结构；字段布局与 @clock-p/skeleton 编译降低合同严格一致。 */
export interface RobloxSkeleton {
    readonly bones: readonly Bone[];
    readonly roots: readonly Bone[];
    readonly parentIndices: readonly number[];
    readonly boneIndex: ReadonlyMap<Bone, number>;
    readonly byName: ReadonlyMap<string, Bone | false>;
    readonly childrenByIndex: readonly (readonly Bone[])[];
    readonly carriers: readonly BasePart[];
    readonly anchor: Model | BasePart;
}

export interface BindRobloxSkeletonOptions {
    /** 显式骨架锚点；省略时取 root。不得为已绑定骨自身或其后代。 */
    readonly anchor?: Model | BasePart;
    /** 显式骨骼集合；省略时遍历 root（默认不穿透嵌套子 Model）。 */
    readonly bones?: readonly Bone[];
    /** 自动遍历 root 时是否穿透嵌套子 Model；默认 false，避免吞入骑手等外挂模型。 */
    readonly traverseNestedModels?: boolean;
}

const EMPTY_BONES: readonly Bone[] = [];

function collectBonesUnder(root: Instance, traverseNestedModels: boolean, out: Bone[]): void {
    for (const child of root.GetChildren()) {
        if (child.IsA("Bone")) {
            out.push(child);
            collectBonesUnder(child, traverseNestedModels, out);
        } else if (child.IsA("Model")) {
            if (traverseNestedModels) {
                collectBonesUnder(child, traverseNestedModels, out);
            }
        } else {
            collectBonesUnder(child, traverseNestedModels, out);
        }
    }
}

export function bindRobloxSkeleton(root: Model | BasePart, options?: BindRobloxSkeletonOptions): RobloxSkeleton {
    const anchor = options !== undefined && options.anchor !== undefined ? options.anchor : root;
    const traverseNestedModels = options !== undefined && options.traverseNestedModels === true;

    const candidates: Bone[] = [];
    const candidateSet = new Set<Bone>();
    const explicitBones = options !== undefined ? options.bones : undefined;
    if (explicitBones !== undefined) {
        for (const bone of explicitBones) {
            if (candidateSet.has(bone)) {
                error(`[Skeleton] duplicate bone reference "${bone.Name}" in options.bones`);
            }
            candidateSet.add(bone);
            candidates.push(bone);
        }
    } else {
        collectBonesUnder(root, traverseNestedModels, candidates);
        for (const bone of candidates) {
            candidateSet.add(bone);
        }
    }

    // 校验：父骨闭合（禁止半截子树）、根骨载体必为 BasePart、锚点不受已绑定骨驱动。
    const childMap = new Map<Bone, Bone[]>();
    const rawRoots: Bone[] = [];
    for (const bone of candidates) {
        childMap.set(bone, []);
    }
    for (const bone of candidates) {
        const parent = bone.Parent;
        if (parent !== undefined && parent.IsA("Bone")) {
            if (!candidateSet.has(parent)) {
                error(`[Skeleton] bone "${bone.Name}" has parent bone "${parent.Name}" outside the bound set`);
            }
            const list = childMap.get(parent);
            if (list !== undefined) {
                list.push(bone);
            }
        } else {
            if (parent === undefined || !parent.IsA("BasePart")) {
                error(`[Skeleton] root bone "${bone.Name}" requires a BasePart parent`);
            }
            let anc: Instance | undefined = parent;
            while (anc !== undefined) {
                if (anc.IsA("Bone") && candidateSet.has(anc)) {
                    error(`[Skeleton] unsupported non-Bone gap between "${anc.Name}" and "${bone.Name}"`);
                }
                anc = anc.Parent;
            }
            rawRoots.push(bone);
        }
    }

    let anchorWalk: Instance | undefined = anchor;
    while (anchorWalk !== undefined) {
        if (anchorWalk.IsA("Bone") && candidateSet.has(anchorWalk)) {
            error(`[Skeleton] anchor "${anchor.Name}" cannot be a bound bone or descendant of "${anchorWalk.Name}"`);
        }
        anchorWalk = anchorWalk.Parent;
    }

    const bones: Bone[] = [];
    const roots: Bone[] = [];
    const parentIndices: number[] = [];
    const boneIndex = new Map<Bone, number>();
    const byName = new Map<string, Bone | false>();
    const carriers: BasePart[] = [];
    const childrenByIndex: (readonly Bone[])[] = [];
    let nextIndex = 0;

    function visitTopo(bone: Bone, parentIdx: number, carrier: BasePart): void {
        const idx = nextIndex;
        nextIndex += 1;
        bones.push(bone);
        parentIndices.push(parentIdx);
        boneIndex.set(bone, idx);
        carriers.push(carrier);
        if (parentIdx === -1) {
            roots.push(bone);
        }

        const name = bone.Name;
        if (!byName.has(name)) {
            byName.set(name, bone);
        } else {
            byName.set(name, false);
        }

        const rawChildren = childMap.get(bone);
        let hasChild = false;
        if (rawChildren !== undefined) {
            for (const _ of rawChildren) {
                hasChild = true;
                break;
            }
        }
        childrenByIndex.push(hasChild && rawChildren !== undefined ? rawChildren : EMPTY_BONES);

        if (rawChildren !== undefined) {
            for (const child of rawChildren) {
                visitTopo(child, idx, carrier);
            }
        }
    }

    for (const rootBone of rawRoots) {
        const carrier = rootBone.Parent as BasePart;
        visitTopo(rootBone, -1, carrier);
    }

    return {
        bones,
        roots,
        parentIndices,
        boneIndex,
        byName,
        childrenByIndex,
        carriers,
        anchor,
    };
}
