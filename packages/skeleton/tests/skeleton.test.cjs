const test = require("node:test");
const assert = require("node:assert/strict");
const { rewriteSource } = require("../transform.cjs");

function approx(a, b, eps = 1e-4) {
    assert.ok(Math.abs(a - b) <= eps, `expected ${a} ≈ ${b} (diff=${Math.abs(a - b)})`);
}

test("Web 宿主边界：解绑幂等、matrixAutoUpdate=false 刷新、剪切拦截、pivot、锚点隔离、闭合与重名", async () => {
    const THREE = await import("three");
    const CFrame = await import("@clock-p/platform-math/cframe-web");
    const web = await import("../web.mjs");

    // 1. unbind(s0) -> rebind s1 -> unbind(s0) 幂等且不破坏 s1
    {
        const root = new THREE.Group();
        const b = new THREE.Bone();
        b.name = "Root";
        b.position.set(1, 2, 3);
        root.add(b);

        const s0 = web.bindThreeSkeleton({ anchor: root, root, restPose: "current" });
        // 重复绑定同一根骨必须失败
        assert.throws(() => web.bindThreeSkeleton({ anchor: root, root, restPose: "current" }), /already bound/);

        web.unbindThreeSkeleton(s0);
        assert.throws(() => web.skeletonGetBones(s0), /unbound/);
        assert.throws(() => web.boneGetRestLocal(b), /not bound/);

        const s1 = web.bindThreeSkeleton({ anchor: root, root, restPose: "current" });
        // 再次 unbind 旧 s0 不得删掉 s1 的元数据
        web.unbindThreeSkeleton(s0);
        assert.equal(web.skeletonGetBones(s1).length, 1);
        approx(CFrame.x(web.boneGetRestLocal(b)), 1);
        web.unbindThreeSkeleton(s1);
    }

    // 2. matrixAutoUpdate=false 中间节点：祖父移动 +10 后叶骨世界 X 必须读到 15
    {
        const gp = new THREE.Group();
        const mid = new THREE.Group();
        const leaf = new THREE.Bone();
        leaf.name = "Leaf";
        leaf.position.set(5, 0, 0);
        gp.add(mid);
        mid.add(leaf);
        gp.updateMatrixWorld(true);
        mid.matrixAutoUpdate = false;

        const skel = web.bindThreeSkeleton({ anchor: gp, root: gp, restPose: "current" });
        approx(CFrame.x(web.boneGetPoseWorld(leaf)), 5);

        gp.position.set(10, 0, 0);
        approx(CFrame.x(web.boneGetPoseWorld(leaf)), 15);
        web.unbindThreeSkeleton(skel);
    }

    // 3. matrixWorldAutoUpdate=false 手写带剪切的世界矩阵必须被拒绝
    {
        const anchor = new THREE.Group();
        const carrier = new THREE.Group();
        const b = new THREE.Bone();
        b.name = "Root";
        b.position.set(1, 0, 0);
        carrier.add(b);
        carrier.matrixWorldAutoUpdate = false;
        // 构造 X/Y 列点积 = 1 的剪切矩阵
        carrier.matrixWorld.set(
            1, 1, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1,
        );
        assert.throws(
            () => web.bindThreeSkeleton({ anchor, root: carrier, restPose: "current" }),
            /shear|non-uniform/,
        );
    }

    // 4. 32 层累积近似均匀缩放漂移（每层 5e-7）通过慢路径校验并被容差放行；真实非均匀与镜像被拒绝
    {
        const anchor = new THREE.Group();
        let cur = anchor;
        for (let i = 0; i < 32; i += 1) {
            const g = new THREE.Group();
            g.scale.set(1, 1 + 5e-7, 1);
            cur.add(g);
            cur = g;
        }
        const b = new THREE.Bone();
        b.name = "Tip";
        b.scale.set(1 + 7.75e-7, 1 - 7.75e-7, 1); // 模拟实测 GLB scale 轨道尾差
        b.position.set(2, 0, 0);
        cur.add(b);
        const skel = web.bindThreeSkeleton({ anchor, root: anchor, restPose: "current" });
        approx(CFrame.x(web.boneGetPoseLocal(b)), 2, 1e-3);
        web.unbindThreeSkeleton(skel);

        // 真实非均匀缩放被拒
        const badScale = new THREE.Group();
        badScale.scale.set(1, 1.05, 1);
        const b2 = new THREE.Bone();
        badScale.add(b2);
        assert.throws(() => web.bindThreeSkeleton({ anchor, root: badScale, restPose: "current" }), /non-uniform/);

        // 负缩放镜像被拒
        const mirrored = new THREE.Group();
        mirrored.scale.set(-1, 1, 1);
        const b3 = new THREE.Bone();
        mirrored.add(b3);
        assert.throws(() => web.bindThreeSkeleton({ anchor, root: mirrored, restPose: "current" }), /mirrored/);
    }

    // 5. Object3D.pivot：骨自身非零 pivot 被拒；载体非零 pivot 世界姿态计入实际平移
    {
        const anchor = new THREE.Group();
        const bBad = new THREE.Bone();
        bBad.name = "BadPivot";
        if ("pivot" in bBad) {
            bBad.pivot = new THREE.Vector3(1, 0, 0);
            anchor.add(bBad);
            assert.throws(() => web.bindThreeSkeleton({ anchor, root: anchor, restPose: "current" }), /pivot/);
        }
        const carrier = new THREE.Group();
        if ("pivot" in carrier) {
            carrier.pivot = new THREE.Vector3(1, 0, 0);
            carrier.rotation.set(0, 0, Math.PI);
            const bOk = new THREE.Bone();
            bOk.name = "Ok";
            carrier.add(bOk);
            const s = web.bindThreeSkeleton({ anchor: new THREE.Group(), root: carrier, restPose: "current" });
            approx(CFrame.x(web.boneGetPoseWorld(bOk)), 2, 1e-4);
            web.unbindThreeSkeleton(s);
        }
    }

    // 6. 锚点不得是已绑定骨自身或其后代；禁止半截子树与中间 Group 夹层
    {
        const root = new THREE.Group();
        const a = new THREE.Bone(); a.name = "A";
        const b = new THREE.Bone(); b.name = "B";
        const socket = new THREE.Group(); socket.name = "Socket"; socket.position.set(1, 0, 0);
        root.add(a);
        a.add(b);
        b.add(socket);

        assert.throws(() => web.bindThreeSkeleton({ anchor: socket, root, restPose: "current" }), /anchor.*descendant/);
        assert.throws(() => web.bindThreeSkeleton({ anchor: a, root, restPose: "current" }), /non-Bone/);
        assert.throws(() => web.bindThreeSkeleton({ anchor: root, bones: [b], restPose: "current" }), /outside the bound set/);

        // BoneA -> Group -> BoneC 夹层拒绝
        const c = new THREE.Bone(); c.name = "C";
        socket.add(c);
        assert.throws(() => web.bindThreeSkeleton({ anchor: root, bones: [a, b, c], restPose: "current" }), /non-Bone gap/);
    }

    // 7. 重名骨：bind 放行，findBone 对重名抛错，对唯一名正常返回，对外来骨抛错
    {
        const root = new THREE.Group();
        const r = new THREE.Bone(); r.name = "Root";
        const end1 = new THREE.Bone(); end1.name = "End";
        const end2 = new THREE.Bone(); end2.name = "End";
        root.add(r); r.add(end1); r.add(end2);
        const outsider = new THREE.Bone(); outsider.name = "Outsider";

        const s = web.bindThreeSkeleton({ anchor: root, root, restPose: "current" });
        assert.equal(web.skeletonFindBone(s, "Root"), r);
        assert.equal(web.skeletonFindBone(s, "Missing"), undefined);
        assert.throws(() => web.skeletonFindBone(s, "End"), /ambiguous/);
        assert.equal(web.skeletonGetBoneIndex(s, outsider), -1);
        assert.throws(() => web.skeletonGetChildren(s, outsider), /does not belong/);
        assert.throws(() => web.skeletonGetPoseInSkeleton(s, outsider), /does not belong/);
        assert.throws(() => web.skeletonSetPoseInSkeleton(s, outsider, CFrame.identity), /does not belong/);
        assert.throws(() => web.skeletonGetRestInSkeleton(s, outsider), /does not belong/);
        web.unbindThreeSkeleton(s);
    }

    // 8. restPose Map 按绑定时当前 studs 传入，切换缩放后 resetPose 恢复按新缩放的骨长
    {
        const root = new THREE.Group();
        root.scale.setScalar(0.5);
        const b = new THREE.Bone();
        b.name = "Spine";
        b.position.set(9, 9, 9); // 模拟已经播放动画的脏姿态
        root.add(b);

        // 绑定时模型缩放 0.5，传入 studs 下的参考偏移 (0, 1, 0) -> 对应原生局部 (0, 2, 0)
        const invalidRest = CFrame.create(0, NaN, 0);
        assert.throws(() => web.bindThreeSkeleton({ anchor: root, root, restPose: new Map([[b, invalidRest]]) }), /restPose.*non-finite/);
        const restMap = new Map([[b, CFrame.create(0, 1, 0)]]);
        const s = web.bindThreeSkeleton({ anchor: root, root, restPose: restMap });
        web.boneResetPose(b);
        approx(b.position.y, 2);
        approx(CFrame.y(web.boneGetPoseLocal(b)), 1);

        root.scale.setScalar(2.0);
        web.skeletonResetPose(s);
        approx(b.position.y, 2);
        approx(CFrame.y(web.boneGetRestLocal(b)), 4);
        approx(CFrame.y(web.boneGetPoseLocal(b)), 4);
        web.unbindThreeSkeleton(s);
    }

    // 9. 读取世界姿态不得吞掉祖先 matrixWorldNeedsUpdate，保证兄弟静态节点继续更新
    {
        const root = new THREE.Group();
        const siblingMesh = new THREE.Mesh();
        siblingMesh.position.set(3, 0, 0);
        siblingMesh.updateMatrix();
        siblingMesh.matrixAutoUpdate = false;
        const b = new THREE.Bone();
        b.name = "Root";
        root.add(siblingMesh);
        root.add(b);
        root.updateMatrixWorld(true);
        root.matrixAutoUpdate = false;

        const s = web.bindThreeSkeleton({ anchor: root, root, restPose: "current" });
        root.matrix.makeTranslation(10, 0, 0);
        root.matrixWorldNeedsUpdate = true;
        approx(CFrame.x(web.boneGetPoseWorld(b)), 10);
        approx(CFrame.x(web.skeletonGetAnchorWorld(s)), 10);
        root.updateMatrixWorld(false);
        approx(siblingMesh.matrixWorld.elements[12], 13);
        web.unbindThreeSkeleton(s);
    }

    // 10. 绑定时拦截自管世界矩阵的骨骼
    {
        const root = new THREE.Group();
        const b = new THREE.Bone();
        b.name = "ManualWorld";
        b.matrixWorldAutoUpdate = false;
        root.add(b);
        assert.throws(
            () => web.bindThreeSkeleton({ anchor: root, root, restPose: "current" }),
            /matrixWorldAutoUpdate/,
        );
    }

    // 11. 骨骼自身 matrixAutoUpdate=false 手写 bone.matrix 时，绑定/读写/重置全部一致，非单位缩放矩阵被拒
    {
        const root = new THREE.Group();
        const b = new THREE.Bone();
        b.name = "ManualLocal";
        b.matrixAutoUpdate = false;
        b.matrix.makeTranslation(5, 0, 0); // TRS position 仍为 (0,0,0)
        root.add(b);

        const s = web.bindThreeSkeleton({ anchor: root, root, restPose: "current" });
        approx(CFrame.x(web.boneGetRestLocal(b)), 5);
        approx(CFrame.x(web.boneGetPoseLocal(b)), 5);
        approx(CFrame.x(web.boneGetPoseWorld(b)), 5);
        approx(CFrame.x(web.boneGetPoseOffset(b)), 0);

        web.boneSetPoseOffset(b, CFrame.create(2, 0, 0));
        approx(CFrame.x(web.boneGetPoseLocal(b)), 7);
        approx(CFrame.x(web.boneGetPoseWorld(b)), 7);

        web.boneResetPose(b);
        approx(CFrame.x(web.boneGetPoseLocal(b)), 5);
        approx(CFrame.x(web.boneGetPoseWorld(b)), 5);

        web.unbindThreeSkeleton(s);
        b.matrix.makeScale(2, 2, 2);
        assert.throws(() => web.bindThreeSkeleton({ anchor: root, root, restPose: "current" }), /unit scale/);
    }
});

test("子骨读写使用宿主自管的载体和锚点世界矩阵，返回姿态保留读取时的值", async () => {
    const THREE = await import("three");
    const web = await import("../web.mjs");
    const anchor = new THREE.Group();
    const carrier = new THREE.Group();
    anchor.matrixWorldAutoUpdate = carrier.matrixWorldAutoUpdate = false;
    anchor.matrixWorld.makeTranslation(-2, 0, 0);
    carrier.matrixWorld.makeTranslation(5, 0, 0);
    const grandparent = new THREE.Bone(), parent = new THREE.Bone(), child = new THREE.Bone();
    grandparent.name = "Grandparent";
    parent.name = "Parent";
    carrier.add(grandparent);
    grandparent.add(parent);
    parent.add(child);
    grandparent.position.x = 1;
    parent.position.x = 2;
    child.position.x = 3;
    const s = web.bindThreeSkeleton({ anchor, root: carrier, restPose: "current" });
    const target = new THREE.Matrix4().makeTranslation(15, 0, 0);
    const initialWorld = web.boneGetPoseWorld(child);
    const initialInSkeleton = web.skeletonGetPoseInSkeleton(s, child);
    approx(initialWorld.elements[12], 11);
    approx(initialInSkeleton.elements[12], 13);
    web.boneSetPoseWorld(child, target);
    approx(child.position.x, 7);

    // 宿主改写载体尺度后，局部、世界与骨架空间必须取到新 σ。
    carrier.matrixWorld.makeScale(2, 2, 2).setPosition(5, 0, 0);
    approx(web.boneGetPoseLocal(child).elements[12], 14);
    approx(web.boneGetPoseWorld(child).elements[12], 25);
    web.skeletonSetPoseInSkeleton(s, child, target);
    approx(child.position.x, 1);
    approx(web.skeletonGetPoseInSkeleton(s, child).elements[12], 15);
    approx(web.skeletonGetRestInSkeleton(s, child).elements[12], 19);

    // 后续刷新和 scratch 复用不会改写已返回的姿态。
    approx(initialWorld.elements[12], 11);
    approx(initialInSkeleton.elements[12], 13);
    web.unbindThreeSkeleton(s);
});

test("载体的 updateMatrix 重入另一副骨架时，局部、世界和锚点空间姿态仍准确", async () => {
    const THREE = await import("three");
    const web = await import("../web.mjs");
    const anchor = new THREE.Group(), carrier = new THREE.Group(), ancestor = new THREE.Group();
    ancestor.matrixAutoUpdate = false; // 让局部姿态的尺度解析也实际刷新载体
    ancestor.add(carrier);
    anchor.position.x = 4;
    carrier.position.x = 10;
    const b = new THREE.Bone();
    carrier.add(b);
    b.position.x = 1;
    const s = web.bindThreeSkeleton({ anchor, root: carrier, restPose: "current" });
    b.position.x = 3;
    b.rotation.z = Math.PI / 2;

    const otherAnchor = new THREE.Group(), otherBone = new THREE.Bone();
    otherAnchor.position.x = 50;
    otherAnchor.add(otherBone);
    const other = web.bindThreeSkeleton({ anchor: otherAnchor, root: otherAnchor, restPose: "current" });
    otherBone.position.x = 30;
    otherBone.rotation.x = 0.7;
    let calls = 0;
    carrier.updateMatrix = function () {
        THREE.Object3D.prototype.updateMatrix.call(this);
        ++calls;
        web.skeletonGetPoseInSkeleton(other, otherBone);
        web.boneGetPoseOffset(otherBone);
    };
    function reenter(op) {
        const before = calls;
        const result = op();
        assert.ok(calls > before, "本次操作必须经过宿主 updateMatrix");
        return result;
    }
    const frame = (x, angle = 0) => new THREE.Matrix4().makeRotationZ(angle).setPosition(x, 0, 0);
    function checkFrame(actual, expected) {
        actual.elements.forEach((v, i) => approx(v, expected.elements[i], 1e-9));
    }
    // 载体、锚点、参考骨分别在 x=10、4、1；姿态读数直接按这些已知量核对。
    checkFrame(reenter(() => web.boneGetPoseLocal(b)), frame(3, Math.PI / 2));
    checkFrame(reenter(() => web.boneGetPoseOffset(b)), frame(2, Math.PI / 2));
    checkFrame(reenter(() => web.boneGetPoseWorld(b)), frame(13, Math.PI / 2));
    checkFrame(reenter(() => web.skeletonGetPoseInSkeleton(s, b)), frame(9, Math.PI / 2));
    checkFrame(reenter(() => web.skeletonGetRestInSkeleton(s, b)), frame(7));
    for (const [write, expected] of [
        [() => web.boneSetPoseOffset(b, frame(5, 0.1)), frame(6, 0.1)],
        [() => web.boneSetPoseWorld(b, frame(24, 0.2)), frame(14, 0.2)],
        [() => web.skeletonSetPoseInSkeleton(s, b, frame(21, 0.3)), frame(15, 0.3)],
    ]) {
        reenter(write);
        b.updateMatrix();
        checkFrame(b.matrix, expected);
    }
    web.unbindThreeSkeleton(s);
    web.unbindThreeSkeleton(other);
});

test("绑定期对自动 TRS 与手写局部矩阵使用相同的逐轴单位尺度容差", async () => {
    const THREE = await import("three");
    const web = await import("../web.mjs");
    const anchor = new THREE.Group();
    const b = new THREE.Bone();
    anchor.add(b);
    const bind = () => web.bindThreeSkeleton({ anchor, root: anchor, restPose: "current" });
    for (const [axes, valid] of [
        [[1.0001, 0.9999, 0.9999], true],
        [[1, 0.99988, 1], false],
        [[1, 1, 1.00012], false],
    ]) {
        for (const auto of [true, false]) {
            b.matrixAutoUpdate = auto;
            if (auto) {
                b.scale.set(...axes);
                b.matrix.identity();
            } else {
                b.scale.setScalar(1);
                b.matrix.makeScale(...axes);
            }
            if (valid) web.unbindThreeSkeleton(bind());
            else assert.throws(bind, /unit/);
        }
    }
});

test("transform 语法校验拒绝非法调用并正确降低语句与表达式位置", () => {
    const file = "/sample/test.ts";
    assert.throws(() => rewriteSource('import * as Sk from "@clock-p/skeleton";', file, "roblox"), /具名导入/);
    assert.throws(() => rewriteSource('export { Bone } from "@clock-p/skeleton";', file, "roblox"), /显式导入/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; Bone.unknown(x);', file, "roblox"), /未知 Bone 成员/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; Bone.setPoseOffset(...args);', file, "roblox"), /显式参数/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; const f = Bone.getName;', file, "roblox"), /静态方法调用/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; Bone.getName();', file, "roblox"), /需要 1 个参数/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; Bone.setPoseOffset(b);', file, "roblox"), /需要 2 个参数/);
    assert.throws(() => rewriteSource('import { Bone } from "@clock-p/skeleton"; Bone.getName(b, extra());', file, "web"), /需要 1 个参数/);

    // 简单标识符语句直降赋值；带函数调用或属性链的 setter 走 helper，避免求值顺序与副作用改骨
    const robloxOut = rewriteSource(
        'import { Bone } from "@clock-p/skeleton";\n'
        + 'function f(b: Bone, d: any, arg: any) {\n'
        + '    Bone.setPoseOffset(b, d);\n'
        + '    Bone.setPoseOffset(b, arg.pose);\n'
        + '    Bone.setPoseOffset(b, nextPose());\n'
        + '    Bone.setPoseWorld(b, arg.pose);\n'
        + '    Bone.setPoseWorld(b, d);\n'
        + '    return Bone.setPoseOffset(b, d);\n'
        + '}',
        file,
        "roblox",
    ).toString();
    assert.match(robloxOut, /b\.Transform = d;/);
    assert.match(robloxOut, /__platformSkeleton_setPoseOffset\(b, arg\.pose\);/);
    assert.match(robloxOut, /__platformSkeleton_setPoseOffset\(b, nextPose\(\)\);/);
    assert.match(robloxOut, /__platformSkeleton_setPoseWorld\(b, arg\.pose\);/);
    assert.match(robloxOut, /b\.Transform = b\.WorldCFrame\.ToObjectSpace\(d\);/);
    assert.match(robloxOut, /return __platformSkeleton_setPoseOffset\(b, d\);/);

    // Web 只用 Bone.getName 时不注入 @clock-p/skeleton/web 运行时导入
    const webNameOnly = rewriteSource(
        'import { Bone } from "@clock-p/skeleton";\nexport function n(b: Bone) { return Bone.getName(b); }',
        file,
        "web",
    ).toString();
    assert.match(webNameOnly, /b\.name/);
    assert.doesNotMatch(webNameOnly, /@clock-p\/skeleton\/web/);

    for (const [body, shadow] of [
        ["function f<Bone>(b: B) { return b; }", "Bone"],
        ["function f(b: B, CFrame: number) { B.resetPose(b); }", "CFrame"],
        ["interface Bone { id: number } export type Rig = S;", "Bone"],
        ["const CFrame = 1; function f(b: B) { return B.resetPose(b); }", "CFrame"],
    ]) {
        const source = 'import { Bone as B, Skeleton as S } from "@clock-p/skeleton";\n' + body;
        assert.throws(() => rewriteSource(source, file, "roblox"), new RegExp("遮蔽了目标全局 " + shadow));
    }
});
