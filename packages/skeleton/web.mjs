import { Matrix4 } from "three/src/math/Matrix4.js";
import { Quaternion } from "three/src/math/Quaternion.js";

// 刚体与均匀缩放相对容差；兼容 Blender/glTF 导出轨约 1e-6 级浮点尾差，同时拦截真实非均匀缩放与剪切。
const RIGID_TOL = 1e-4;
const MIN_SCALE = 1e-8;

const EMPTY_BONES = Object.freeze([]);

// 私有绑定登记：单骨最多一个活跃绑定，WeakMap 避免泄漏且不污染原生 THREE.Bone。
// 使用 Symbol.for 跨打包分块共享同一对 WeakMap，避免 lib chunk 与宿主重复实例化后互相不可见。
const REGISTRY_KEY = Symbol.for("@clock-p/skeleton/web/registries");
const registries = globalThis[REGISTRY_KEY] ?? (globalThis[REGISTRY_KEY] = {
    boneMeta: new WeakMap(),
    skeletonState: new WeakMap(),
});
const { boneMeta, skeletonState } = registries;

// 模块级复用对象，仅用于内部中间计算，绝不作为公共 getter 返回值泄露。
const _mA = new Matrix4();
const _mB = new Matrix4();
const _mInv = new Matrix4();
const _mChain = new Matrix4();
const _mAnchor = new Matrix4();
const _mParent = new Matrix4();
const _qScratch = new Quaternion();

function freezeCFrame(m) {
    Object.freeze(m.elements);
    return Object.freeze(m);
}

function setRigidInverse(out, src) {
    const e = src.elements;
    const px = e[12], py = e[13], pz = e[14];
    const tx = -(e[0] * px + e[1] * py + e[2] * pz);
    const ty = -(e[4] * px + e[5] * py + e[6] * pz);
    const tz = -(e[8] * px + e[9] * py + e[10] * pz);
    return out.set(
        e[0], e[1], e[2], tx,
        e[4], e[5], e[6], ty,
        e[8], e[9], e[10], tz,
        0, 0, 0, 1,
    );
}

function toObjectSpace(frameWorld, targetWorld) {
    setRigidInverse(_mInv, frameWorld);
    return new Matrix4().multiplyMatrices(_mInv, targetWorld);
}

// 从已知有效的顶层祖先沿链向下刷新，避免 Object3D.updateWorldMatrix(true, false) 在中间节点
// matrixAutoUpdate=false 时丢失父级脏传播。保留 matrixWorldNeedsUpdate 不清位，
// 避免吞掉祖先对其余兄弟/子节点的脏传播；外部节点可保留宿主自管世界矩阵。
function refreshWorldMatrixTopDown(node) {
    if (node == null) return;
    refreshWorldMatrixTopDown(node.parent);
    if (node.matrixAutoUpdate) node.updateMatrix();
    if (node.matrixWorldAutoUpdate) {
        if (node.parent === null) node.matrixWorld.copy(node.matrix);
        else node.matrixWorld.multiplyMatrices(node.parent.matrixWorld, node.matrix);
    }
}

function hasUnitScale(x, y, z) {
    return Math.abs(x - 1) <= RIGID_TOL && Math.abs(y - 1) <= RIGID_TOL && Math.abs(z - 1) <= RIGID_TOL;
}

// 绑定期验证仿射矩阵的线性部分满足 A^T A ≈ σ^2 I 且 det(A) > 0。
function validateRigidMatrix(mat4, label, requireUnitScale = false) {
    const e = mat4.elements;
    for (let i = 0; i < 16; i += 1) {
        if (!Number.isFinite(e[i])) {
            throw new RangeError(`[Skeleton] ${label} matrix contains non-finite values`);
        }
    }
    if (Math.abs(e[3]) > RIGID_TOL || Math.abs(e[7]) > RIGID_TOL
        || Math.abs(e[11]) > RIGID_TOL || Math.abs(e[15] - 1) > RIGID_TOL) {
        throw new RangeError(`[Skeleton] ${label} matrix is not affine`);
    }
    const c0x = e[0], c0y = e[1], c0z = e[2];
    const c1x = e[4], c1y = e[5], c1z = e[6];
    const c2x = e[8], c2y = e[9], c2z = e[10];
    const s0 = Math.hypot(c0x, c0y, c0z);
    const s1 = Math.hypot(c1x, c1y, c1z);
    const s2 = Math.hypot(c2x, c2y, c2z);
    if (!(s0 > MIN_SCALE && s1 > MIN_SCALE && s2 > MIN_SCALE)) {
        throw new RangeError(`[Skeleton] ${label} has degenerate or zero scale`);
    }
    const sigma = (s0 + s1 + s2) / 3;
    const scaleBound = sigma * RIGID_TOL;
    if (requireUnitScale) {
        if (!hasUnitScale(s0, s1, s2)) {
            throw new RangeError(`[Skeleton] ${label} must keep unit scale within tolerance (got ${s0}, ${s1}, ${s2})`);
        }
    } else if (Math.abs(s0 - sigma) > scaleBound || Math.abs(s1 - sigma) > scaleBound || Math.abs(s2 - sigma) > scaleBound) {
        throw new RangeError(`[Skeleton] ${label} has non-uniform scale (${s0}, ${s1}, ${s2})`);
    }
    const u0x = c0x / s0, u0y = c0y / s0, u0z = c0z / s0;
    const u1x = c1x / s1, u1y = c1y / s1, u1z = c1z / s1;
    const u2x = c2x / s2, u2y = c2y / s2, u2z = c2z / s2;

    const d01 = u0x * u1x + u0y * u1y + u0z * u1z;
    const d02 = u0x * u2x + u0y * u2y + u0z * u2z;
    const d12 = u1x * u2x + u1y * u2y + u1z * u2z;
    if (Math.abs(d01) > RIGID_TOL || Math.abs(d02) > RIGID_TOL || Math.abs(d12) > RIGID_TOL) {
        throw new RangeError(`[Skeleton] ${label} matrix contains shear`);
    }
    // 右手系校验：det > 0，拒绝负缩放/镜像。
    const cx = u0y * u1z - u0z * u1y;
    const cy = u0z * u1x - u0x * u1z;
    const cz = u0x * u1y - u0y * u1x;
    const det = cx * u2x + cy * u2y + cz * u2z;
    if (!(det > 1 - RIGID_TOL)) {
        throw new RangeError(`[Skeleton] ${label} matrix is mirrored or degenerate (det=${det})`);
    }

    return s0;
}

function firstColumnLength(matrix) {
    const e = matrix.elements;
    return Math.hypot(e[0], e[1], e[2]);
}

// 宿主保持正均匀缩放，直接从基向量消去 σ。平移按 Three 世界单位换算为 studs。
function extractRigidInto(matrix, out, studsPerUnit) {
    const e = matrix.elements;
    const sigma = firstColumnLength(matrix);
    const invSigma = 1 / sigma;
    out.set(
        e[0] * invSigma, e[4] * invSigma, e[8] * invSigma, e[12] * studsPerUnit,
        e[1] * invSigma, e[5] * invSigma, e[9] * invSigma, e[13] * studsPerUnit,
        e[2] * invSigma, e[6] * invSigma, e[10] * invSigma, e[14] * studsPerUnit,
        0, 0, 0, 1,
    );
    return sigma;
}

function validateBoundBone(bone) {
    if (bone.matrixWorldAutoUpdate !== true) {
        throw new RangeError(`[Skeleton] bound bone "${bone.name}" requires matrixWorldAutoUpdate=true`);
    }
    const p = bone.pivot;
    if (p !== null && p !== undefined && (p.x !== 0 || p.y !== 0 || p.z !== 0)) {
        throw new RangeError(`[Skeleton] bone "${bone.name}" must have zero pivot`);
    }
    if (bone.matrixAutoUpdate) {
        const s = bone.scale;
        if (!hasUnitScale(s.x, s.y, s.z)) {
            throw new RangeError(`[Skeleton] bone "${bone.name}" must keep unit positive scale within tolerance (got ${s.x}, ${s.y}, ${s.z})`);
        }
        bone.updateMatrix();
    }
    validateRigidMatrix(bone.matrix, `bone "${bone.name}" local`, true);
}

// 自动更新的骨骼以 TRS 为准，手写局部矩阵的骨骼以 bone.matrix 为准。
function readBoneLocalInto(bone, out, k) {
    if (bone.matrixAutoUpdate) {
        const p = bone.position;
        out.makeRotationFromQuaternion(bone.quaternion).setPosition(p.x * k, p.y * k, p.z * k);
    } else {
        extractRigidInto(bone.matrix, out, k);
    }
    return out;
}

function syncBoneManualMatrix(bone) {
    if (!bone.matrixAutoUpdate) {
        bone.matrix.makeRotationFromQuaternion(bone.quaternion).setPosition(bone.position);
    }
    bone.matrixWorldNeedsUpdate = true;
}

// 自动 TRS 的正均匀缩放沿链相乘；手写矩阵或三轴有尾差时读取实际世界矩阵。
function resolveCarrierScale(carrier) {
    let sigma = 1;
    for (let cur = carrier; cur != null; cur = cur.parent) {
        const s = cur.scale;
        if (!cur.matrixAutoUpdate || !cur.matrixWorldAutoUpdate || s.x !== s.y || s.x !== s.z) {
            refreshWorldMatrixTopDown(carrier);
            return firstColumnLength(carrier.matrixWorld);
        }
        sigma *= s.x;
    }
    return sigma;
}

function requireBoneMeta(bone) {
    const meta = boneMeta.get(bone);
    if (!meta) {
        throw new Error(`[Skeleton] bone "${bone?.name ?? ""}" is not bound to an active Skeleton`);
    }
    return meta;
}

function requireSkeletonState(skeleton) {
    const state = skeletonState.get(skeleton);
    if (!state || !state.active) {
        throw new Error("[Skeleton] skeleton is invalid or has been unbound");
    }
    return state;
}

function requireBoneIndexInSkeleton(state, bone) {
    const idx = state.boneIndex.get(bone);
    if (idx === undefined) {
        throw new Error(`[Skeleton] bone "${bone?.name ?? ""}" does not belong to this Skeleton`);
    }
    return idx;
}

function resolveScaleFactor(meta) {
    return meta.studsPerUnit * resolveCarrierScale(meta.carrier);
}

function collectCandidateBones(options) {
    if (options.bones !== undefined) {
        const list = [];
        const seen = new Set();
        for (const b of options.bones) {
            if (!b || !b.isBone) {
                throw new TypeError("[Skeleton] options.bones must contain only THREE.Bone instances");
            }
            if (seen.has(b)) {
                throw new Error(`[Skeleton] duplicate bone reference "${b.name}" in options.bones`);
            }
            seen.add(b);
            list.push(b);
        }
        return list;
    }
    if (!options.root || !options.root.isObject3D) {
        throw new TypeError("[Skeleton] bindThreeSkeleton requires either options.bones or options.root");
    }
    const list = [];
    options.root.traverse((node) => {
        if (node.isBone) list.push(node);
    });
    return list;
}

export function bindThreeSkeleton(options) {
    if (!options || typeof options !== "object") {
        throw new TypeError("[Skeleton] bindThreeSkeleton requires an options object");
    }
    const anchor = options.anchor;
    if (!anchor || !anchor.isObject3D || anchor.isBone) {
        throw new TypeError("[Skeleton] options.anchor must be a non-Bone THREE.Object3D");
    }
    const studsPerUnit = options.studsPerUnit === undefined ? 1 : options.studsPerUnit;
    if (!(typeof studsPerUnit === "number" && studsPerUnit > MIN_SCALE && Number.isFinite(studsPerUnit))) {
        throw new RangeError("[Skeleton] options.studsPerUnit must be a finite positive number");
    }
    const restPose = options.restPose;
    const isCurrentRest = restPose === "current";
    const isMapRest = !isCurrentRest && restPose !== null && restPose !== undefined && typeof restPose.get === "function";
    if (!isCurrentRest && !isMapRest) {
        throw new TypeError('[Skeleton] options.restPose is required and must be "current" or a ReadonlyMap<Bone, CFrame>');
    }

    const candidates = collectCandidateBones(options);
    const candidateSet = new Set(candidates);

    // 校验：单骨不可重复绑定；父骨闭合（禁止半截子树）；骨自身刚体且零 pivot；链内无非骨夹层。
    for (const b of candidates) {
        if (boneMeta.has(b)) {
            throw new Error(`[Skeleton] bone "${b.name}" is already bound to an active Skeleton`);
        }
        validateBoundBone(b);
        const parent = b.parent;
        if (parent !== null && parent.isBone) {
            if (!candidateSet.has(parent)) {
                throw new Error(`[Skeleton] bone "${b.name}" has parent bone "${parent.name}" outside the bound set`);
            }
        } else {
            // 根骨的非骨祖先链上不允许再出现集合内的其他骨（拦截 BoneA -> Group -> BoneB）。
            let anc = parent;
            while (anc !== null && anc !== undefined) {
                if (candidateSet.has(anc)) {
                    throw new Error(`[Skeleton] unsupported non-Bone gap between "${anc.name}" and "${b.name}"`);
                }
                anc = anc.parent;
            }
        }
    }

    // 校验：锚点不得位于任何已绑定骨自身或其后代中（禁止骨骼驱动锚点）。
    let anchorWalk = anchor;
    while (anchorWalk !== null && anchorWalk !== undefined) {
        if (candidateSet.has(anchorWalk)) {
            throw new Error(`[Skeleton] anchor "${anchor.name}" cannot be a bound bone or descendant of "${anchorWalk.name}"`);
        }
        anchorWalk = anchorWalk.parent;
    }

    // 校验锚点当前世界矩阵满足刚体正均匀尺度。
    refreshWorldMatrixTopDown(anchor);
    const anchorScale = validateRigidMatrix(anchor.matrixWorld, `anchor "${anchor.name}"`);

    // 拓扑排序（保持输入/遍历顺序，父索引严格小于子索引）。
    const childMap = new Map();
    const rawRoots = [];
    for (const b of candidates) {
        childMap.set(b, []);
    }
    for (const b of candidates) {
        if (b.parent !== null && b.parent.isBone) {
            childMap.get(b.parent).push(b);
        } else {
            rawRoots.push(b);
        }
    }

    const bones = [];
    const roots = [];
    const parentIndices = [];
    const boneIndex = new Map();
    const byName = new Map();
    const rootCarrierByIndex = [];
    const pendingMeta = [];

    // 先校验所有根骨载体并缓存本次绑定时的载体尺度 σ_bind。
    const carrierScaleCache = new Map([[anchor, anchorScale]]);
    function getBindCarrierScale(carrier) {
        if (carrier === null || carrier === undefined) return 1;
        if (!carrierScaleCache.has(carrier)) {
            refreshWorldMatrixTopDown(carrier);
            carrierScaleCache.set(carrier, validateRigidMatrix(carrier.matrixWorld, `carrier "${carrier.name}"`));
        }
        return carrierScaleCache.get(carrier);
    }

    function visitTopo(bone, parentIdx, carrier) {
        const idx = bones.length;
        bones.push(bone);
        parentIndices.push(parentIdx);
        boneIndex.set(bone, idx);
        rootCarrierByIndex.push(carrier);
        if (parentIdx === -1) roots.push(bone);

        const name = bone.name;
        if (!byName.has(name)) {
            byName.set(name, bone);
        } else {
            byName.set(name, false);
        }

        const restLocalMat = new Matrix4();
        let restQuat;
        if (isCurrentRest) {
            readBoneLocalInto(bone, restLocalMat, 1);
            restQuat = bone.matrixAutoUpdate ? bone.quaternion : _qScratch.setFromRotationMatrix(restLocalMat);
        } else {
            const restCf = restPose.get(bone);
            if (!restCf) {
                throw new Error(`[Skeleton] options.restPose map is missing bone "${bone.name}"`);
            }
            const label = `restPose("${bone.name}")`;
            if (!restCf.isMatrix4) throw new TypeError(`[Skeleton] ${label} expected a CFrame`);
            validateRigidMatrix(restCf, label);
            const kBind = studsPerUnit * getBindCarrierScale(carrier);
            extractRigidInto(restCf, restLocalMat, 1 / kBind);
            restQuat = _qScratch.setFromRotationMatrix(restLocalMat);
        }
        const e = restLocalMat.elements;
        pendingMeta.push({
            bone,
            parent: parentIdx >= 0 ? bones[parentIdx] : undefined,
            carrier,
            restPos: [e[12], e[13], e[14]],
            restQuat: [restQuat.x, restQuat.y, restQuat.z, restQuat.w],
            restLocalMat: freezeCFrame(restLocalMat),
            studsPerUnit,
        });

        for (const child of childMap.get(bone)) {
            visitTopo(child, idx, carrier);
        }
    }

    for (const rootBone of rawRoots) {
        const carrier = rootBone.parent ?? null;
        getBindCarrierScale(carrier);
        visitTopo(rootBone, -1, carrier);
    }

    const childrenByIndex = bones.map((b) => {
        const list = childMap.get(b);
        return list.length === 0 ? EMPTY_BONES : Object.freeze(list.slice());
    });

    const frozenBones = Object.freeze(bones);
    const frozenRoots = Object.freeze(roots);
    const frozenParentIndices = Object.freeze(parentIndices);
    const skeleton = Object.freeze({
        bones: frozenBones,
        roots: frozenRoots,
        parentIndices: frozenParentIndices,
    });

    const state = {
        active: true,
        anchor,
        studsPerUnit,
        bones: frozenBones,
        roots: frozenRoots,
        parentIndices: frozenParentIndices,
        boneIndex,
        byName,
        childrenByIndex,
        rootCarrierByIndex,
    };

    // 全部校验通过后再原子写入登记表，避免失败留下脏状态。
    skeletonState.set(skeleton, state);
    for (const meta of pendingMeta) {
        meta.skeleton = skeleton;
        boneMeta.set(meta.bone, meta);
    }
    return skeleton;
}

export function unbindThreeSkeleton(skeleton) {
    const state = skeletonState.get(skeleton);
    if (!state || !state.active) return;
    state.active = false;
    for (const b of state.bones) {
        const meta = boneMeta.get(b);
        if (meta && meta.skeleton === skeleton) {
            boneMeta.delete(b);
        }
    }
}

export function boneGetParent(b) {
    return requireBoneMeta(b).parent;
}

export function boneGetRestLocal(b) {
    const meta = requireBoneMeta(b);
    const k = resolveScaleFactor(meta);
    if (k === 1) return meta.restLocalMat;
    const [rx, ry, rz] = meta.restPos;
    return meta.restLocalMat.clone().setPosition(rx * k, ry * k, rz * k);
}

export function boneGetPoseLocal(b) {
    const meta = requireBoneMeta(b);
    const k = resolveScaleFactor(meta);
    return readBoneLocalInto(b, new Matrix4(), k);
}

export function boneSetPoseLocal(b, pose) {
    const meta = requireBoneMeta(b);
    const invK = 1 / resolveScaleFactor(meta);
    const e = pose.elements;
    b.position.set(e[12] * invK, e[13] * invK, e[14] * invK);
    b.quaternion.setFromRotationMatrix(pose);
    syncBoneManualMatrix(b);
}

export function boneGetPoseOffset(b) {
    const meta = requireBoneMeta(b);
    const k = resolveScaleFactor(meta);
    readBoneLocalInto(b, _mA, 1);
    setRigidInverse(_mInv, meta.restLocalMat);
    const offset = new Matrix4().multiplyMatrices(_mInv, _mA);
    const e = offset.elements;
    return offset.setPosition(e[12] * k, e[13] * k, e[14] * k);
}

export function boneSetPoseOffset(b, offset) {
    const meta = requireBoneMeta(b);
    const invK = 1 / resolveScaleFactor(meta);
    const oe = offset.elements;
    _mA.copy(offset).setPosition(oe[12] * invK, oe[13] * invK, oe[14] * invK);
    _mB.multiplyMatrices(meta.restLocalMat, _mA);
    const e = _mB.elements;
    b.position.set(e[12], e[13], e[14]);
    b.quaternion.setFromRotationMatrix(_mB);
    syncBoneManualMatrix(b);
}

export function boneResetPose(b) {
    const meta = requireBoneMeta(b);
    const [rx, ry, rz] = meta.restPos;
    const [qx, qy, qz, qw] = meta.restQuat;
    b.position.set(rx, ry, rz);
    b.quaternion.set(qx, qy, qz, qw);
    syncBoneManualMatrix(b);
}

export function boneGetPoseWorld(b) {
    const meta = requireBoneMeta(b);
    refreshWorldMatrixTopDown(b);
    const pose = new Matrix4();
    extractRigidInto(b.matrixWorld, pose, meta.studsPerUnit);
    return pose;
}

export function boneSetPoseWorld(b, worldPose) {
    const meta = requireBoneMeta(b);
    refreshWorldMatrixTopDown(b.parent);
    writePoseWorld(b, worldPose, meta.studsPerUnit);
}

// 两个世界空间写入口均先完成宿主刷新，再用 scratch 反算局部姿态。
function writePoseWorld(b, worldPose, u) {
    if (b.parent === null) {
        const invU = 1 / u;
        const e = worldPose.elements;
        b.position.set(e[12] * invU, e[13] * invU, e[14] * invU);
        b.quaternion.setFromRotationMatrix(worldPose);
        syncBoneManualMatrix(b);
        return;
    }
    const sigma = extractRigidInto(b.parent.matrixWorld, _mParent, u);
    setRigidInverse(_mInv, _mParent);
    _mA.multiplyMatrices(_mInv, worldPose);
    const invK = 1 / (u * sigma);
    const e = _mA.elements;
    b.position.set(e[12] * invK, e[13] * invK, e[14] * invK);
    b.quaternion.setFromRotationMatrix(_mA);
    syncBoneManualMatrix(b);
}

export function skeletonGetBones(s) {
    return requireSkeletonState(s).bones;
}

export function skeletonGetRoots(s) {
    return requireSkeletonState(s).roots;
}

export function skeletonGetParentIndices(s) {
    return requireSkeletonState(s).parentIndices;
}

export function skeletonGetBoneIndex(s, bone) {
    const idx = requireSkeletonState(s).boneIndex.get(bone);
    return idx === undefined ? -1 : idx;
}

export function skeletonFindBone(s, name) {
    const hit = requireSkeletonState(s).byName.get(name);
    if (hit === false) {
        throw new Error(`[Skeleton] ambiguous bone name "${name}"`);
    }
    return hit;
}

export function skeletonGetChildren(s, bone) {
    const state = requireSkeletonState(s);
    return state.childrenByIndex[requireBoneIndexInSkeleton(state, bone)];
}

export function skeletonResetPose(s) {
    const state = requireSkeletonState(s);
    for (const b of state.bones) {
        boneResetPose(b);
    }
}

export function skeletonGetAnchorWorld(s) {
    const state = requireSkeletonState(s);
    refreshWorldMatrixTopDown(state.anchor);
    const pose = new Matrix4();
    extractRigidInto(state.anchor.matrixWorld, pose, state.studsPerUnit);
    return pose;
}

export function skeletonGetPoseInSkeleton(s, bone) {
    const state = requireSkeletonState(s);
    requireBoneIndexInSkeleton(state, bone);
    refreshWorldMatrixTopDown(state.anchor);
    refreshWorldMatrixTopDown(bone);
    extractRigidInto(state.anchor.matrixWorld, _mAnchor, state.studsPerUnit);
    extractRigidInto(bone.matrixWorld, _mA, state.studsPerUnit);
    return toObjectSpace(_mAnchor, _mA);
}

export function skeletonSetPoseInSkeleton(s, bone, pose) {
    const state = requireSkeletonState(s);
    requireBoneIndexInSkeleton(state, bone);
    refreshWorldMatrixTopDown(state.anchor);
    refreshWorldMatrixTopDown(bone.parent);
    extractRigidInto(state.anchor.matrixWorld, _mAnchor, state.studsPerUnit);
    _mB.multiplyMatrices(_mAnchor, pose);
    writePoseWorld(bone, _mB, state.studsPerUnit);
}

export function skeletonGetRestInSkeleton(s, bone) {
    const state = requireSkeletonState(s);
    const idx = requireBoneIndexInSkeleton(state, bone);
    const carrier = state.rootCarrierByIndex[idx];
    refreshWorldMatrixTopDown(state.anchor);
    refreshWorldMatrixTopDown(carrier);
    extractRigidInto(state.anchor.matrixWorld, _mAnchor, state.studsPerUnit);
    _mChain.identity();
    for (let i = idx; i >= 0; i = state.parentIndices[i]) {
        _mChain.premultiply(requireBoneMeta(state.bones[i]).restLocalMat);
    }
    if (carrier !== null) _mChain.premultiply(carrier.matrixWorld);
    extractRigidInto(_mChain, _mA, state.studsPerUnit);
    return toObjectSpace(_mAnchor, _mA);
}
