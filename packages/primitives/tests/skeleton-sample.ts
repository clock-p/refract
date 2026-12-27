import { CFrame as F } from "@clock-p/platform-math/cframe";
import { Vec3 as V } from "@clock-p/platform-math/vec3";
import { Bone as B, Skeleton as S } from "@clock-p/skeleton";

function near(a: F, b: F, eps = 2e-4): boolean {
    return F.fuzzyEq(a, b, eps);
}

export interface SkeletonSampleMetrics {
    readonly ok: boolean;
    readonly checks: readonly boolean[];
    readonly handWorldAfterSeq: readonly [number, number, number];
    readonly handSkelAfterSetSkel: readonly [number, number, number];
    readonly handRestInSkel: readonly [number, number, number];
}

export function runSkeletonSample(skeleton: S, foreignBone?: B): SkeletonSampleMetrics {
    const checks: boolean[] = [];

    const bones = S.getBones(skeleton);
    const roots = S.getRoots(skeleton);
    const parents = S.getParentIndices(skeleton);
    checks.push(bones.length === 4);
    checks.push(roots.length === 2);
    checks.push(parents.length === 4);

    // 拓扑序：所有非根骨父索引严格小于自身索引
    let topoOk = true;
    for (let i = 0; i < bones.length; i += 1) {
        const pIdx = parents[i];
        if (pIdx >= i) topoOk = false;
        const pBone = B.getParent(bones[i]);
        if (pIdx === -1 ? pBone !== undefined : pBone !== bones[pIdx]) topoOk = false;
    }
    checks.push(topoOk);

    const root = S.findBone(skeleton, "Root");
    const spine = S.findBone(skeleton, "Spine");
    const hand = S.findBone(skeleton, "Hand");
    const wing = S.findBone(skeleton, "WingRoot");
    const missing = S.findBone(skeleton, "DoesNotExist");
    checks.push(root !== undefined && spine !== undefined && hand !== undefined && wing !== undefined && missing === undefined);
    if (root === undefined || spine === undefined || hand === undefined || wing === undefined) {
        return { ok: false, checks, handWorldAfterSeq: [0, 0, 0], handSkelAfterSetSkel: [0, 0, 0], handRestInSkel: [0, 0, 0] };
    }

    checks.push(B.getName(root) === "Root" && B.getName(hand) === "Hand" && B.getName(wing) === "WingRoot");
    checks.push(S.getBoneIndex(skeleton, root) >= 0 && S.getBoneIndex(skeleton, hand) > S.getBoneIndex(skeleton, spine));
    if (foreignBone !== undefined) {
        checks.push(S.getBoneIndex(skeleton, foreignBone) === -1);
    }

    const rootChildren = S.getChildren(skeleton, root);
    const handChildren = S.getChildren(skeleton, hand);
    checks.push(rootChildren.length === 1 && rootChildren[0] === spine && handChildren.length === 0);

    // 初始参考态：PoseOffset == identity, PoseLocal == RestLocal
    S.resetPose(skeleton);
    const rRoot = B.getRestLocal(root);
    const rSpine = B.getRestLocal(spine);
    const rHand = B.getRestLocal(hand);
    checks.push(near(B.getPoseOffset(root), F.identity));
    checks.push(near(B.getPoseLocal(spine), rSpine));
    checks.push(near(B.getPoseWorld(hand), F.mul(B.getPoseWorld(spine), B.getPoseLocal(hand))));

    // 记录静止态的骨架空间参考姿态
    const restHandSkelBefore = S.getRestInSkeleton(skeleton, hand);
    checks.push(near(S.getPoseInSkeleton(skeleton, hand), restHandSkelBefore));

    // 连续写入 PoseOffset / PoseLocal 并校验 L = R * D 与父子 FK 恒等式
    const d1 = F.mul(F.create(0.2, -0.3, 0.4), F.angles(0.4, -0.5, 0.25));
    const d2 = F.mul(F.create(-0.5, 0.15, 0.35), F.angles(-0.3, 0.6, -0.2));
    const d3 = F.mul(F.create(0.1, 0.25, -0.45), F.angles(0.2, 0.3, 0.4));

    B.setPoseOffset(root, d1);
    B.setPoseOffset(spine, d2);
    B.setPoseLocal(hand, F.mul(rHand, d3));

    checks.push(near(B.getPoseOffset(root), d1));
    checks.push(near(B.getPoseLocal(root), F.mul(rRoot, d1)));
    checks.push(near(B.getPoseOffset(spine), d2));
    checks.push(near(B.getPoseLocal(spine), F.mul(rSpine, d2)));
    checks.push(near(B.getPoseOffset(hand), d3));
    checks.push(near(B.getPoseLocal(hand), F.mul(rHand, d3)));

    const wRoot = B.getPoseWorld(root);
    const wSpine = B.getPoseWorld(spine);
    const wHand = B.getPoseWorld(hand);
    checks.push(near(wSpine, F.mul(wRoot, B.getPoseLocal(spine))));
    checks.push(near(wHand, F.mul(wSpine, B.getPoseLocal(hand))));

    const handWorldPos = F.position(wHand);
    const handWorldAfterSeq: [number, number, number] = [V.x(handWorldPos), V.y(handWorldPos), V.z(handWorldPos)];

    // 动画态下 getRestInSkeleton 必须不受祖先偏移影响！
    const restHandSkelAnimated = S.getRestInSkeleton(skeleton, hand);
    checks.push(near(restHandSkelAnimated, restHandSkelBefore));

    // 锚点与骨架空间换算：X == A⁻¹ * W
    const anchorW = S.getAnchorWorld(skeleton);
    checks.push(near(S.getPoseInSkeleton(skeleton, hand), F.toObjectSpace(anchorW, wHand)));

    // 连续 setPoseWorld（覆盖根骨 + 子骨）
    const targetW1 = F.mul(F.create(3, 4, 5), F.angles(0.5, -0.3, 0.2));
    const targetW2 = F.mul(F.create(3.5, 6.2, 4.8), F.angles(-0.2, 0.7, 0.1));
    const targetW3 = F.mul(F.create(2.9, 7.8, 5.4), F.angles(0.1, -0.6, -0.4));
    B.setPoseWorld(root, targetW1);
    B.setPoseWorld(spine, targetW2);
    B.setPoseWorld(hand, targetW3);
    checks.push(near(B.getPoseWorld(root), targetW1));
    checks.push(near(B.getPoseWorld(spine), targetW2));
    checks.push(near(B.getPoseWorld(hand), targetW3));

    // 骨架空间写入 setPoseInSkeleton
    const targetSkel = F.mul(F.create(1.25, 2.5, -0.75), F.angles(-0.35, 0.45, 0.15));
    S.setPoseInSkeleton(skeleton, hand, targetSkel);
    const readBackSkel = S.getPoseInSkeleton(skeleton, hand);
    checks.push(near(readBackSkel, targetSkel));
    checks.push(near(B.getPoseWorld(hand), F.mul(anchorW, targetSkel)));

    const skelPos = F.position(readBackSkel);
    const handSkelAfterSetSkel: [number, number, number] = [V.x(skelPos), V.y(skelPos), V.z(skelPos)];

    // 复杂实参与表达式位置（验证左到右单次求值与 void 返回）
    let evalCount = 0;
    const pickHand = (): B => {
        evalCount += 1;
        return hand;
    };
    const makeOffset = (): F => {
        evalCount += 10;
        return d3;
    };
    const voidResult1 = ((): unknown => B.setPoseOffset(pickHand(), makeOffset()))();
    const voidResult2 = ((): unknown => B.setPoseLocal(pickHand(), F.mul(rHand, makeOffset())))();
    const voidResult3 = ((): unknown => B.setPoseWorld(pickHand(), targetW3))();
    const voidResult4 = ((): unknown => B.resetPose(pickHand()))();
    checks.push(evalCount === 24);
    checks.push(voidResult1 === undefined && voidResult2 === undefined && voidResult3 === undefined && voidResult4 === undefined);
    checks.push(near(B.getPoseOffset(hand), F.identity));

    // 单骨 resetPose 与整骨架 resetPose
    B.setPoseOffset(wing, d1);
    checks.push(near(B.getPoseOffset(wing), d1));
    B.resetPose(wing);
    checks.push(near(B.getPoseOffset(wing), F.identity));

    S.resetPose(skeleton);
    checks.push(near(B.getPoseOffset(root), F.identity));
    checks.push(near(B.getPoseOffset(spine), F.identity));
    checks.push(near(B.getPoseOffset(hand), F.identity));
    checks.push(near(S.getPoseInSkeleton(skeleton, hand), restHandSkelBefore));

    const restPos = F.position(restHandSkelBefore);
    const handRestInSkel: [number, number, number] = [V.x(restPos), V.y(restPos), V.z(restPos)];

    let ok = true;
    for (let i = 0; i < checks.length; i += 1) {
        if (!checks[i]) ok = false;
    }
    return { ok, checks, handWorldAfterSeq, handSkelAfterSetSkel, handRestInSkel };
}
