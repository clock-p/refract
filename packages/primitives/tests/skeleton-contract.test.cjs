const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const skeletonDir = path.dirname(require.resolve("@clock-p/skeleton/transform"));
const { boneMembers, skeletonMembers } = require(path.join(skeletonDir, "members.cjs"));

const root = path.resolve(__dirname, "..");
const { createRequire } = require("node:module");
const skeletonRequire = createRequire(path.join(skeletonDir, "package.json"));
const rewrite = require("../rewrite.cjs");

function copyRobloxSource(source, destination) {
    const text = fs.readFileSync(source, "utf8");
    fs.writeFileSync(destination, rewrite(text, source, "roblox") ?? text);
}

function approx(a, b, eps = 1e-4) {
    assert.ok(Math.abs(a - b) <= eps, `expected ${a} ≈ ${b} (diff=${Math.abs(a - b)})`);
}

function approxVec3(actual, expected, eps = 1e-4) {
    for (let i = 0; i < 3; i += 1) approx(actual[i], expected[i], eps);
}

test("声明、members 映射与共享样例覆盖全部 Bone / Skeleton 成员", () => {
    const ts = require("typescript");
    const host = require.resolve("@clock-p/skeleton/roblox");
    for (const moduleResolution of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Bundler]) {
        const resolved = ts.resolveModuleName("@clock-p/skeleton/roblox", __filename, { moduleResolution }, ts.sys);
        assert.equal(fs.realpathSync(resolved.resolvedModule.resolvedFileName), fs.realpathSync(host));
    }
    const dts = fs.readFileSync(path.join(skeletonDir, "index.d.ts"), "utf8");
    const sample = fs.readFileSync(path.join(__dirname, "skeleton-sample.ts"), "utf8");

    const boneBlock = dts.split("export declare namespace Bone")[1].split("export declare namespace Skeleton")[0];
    const skelBlock = dts.split("export declare namespace Skeleton")[1];

    const declaredBone = new Set([...boneBlock.matchAll(/function (\w+)\(/g)].map(m => m[1]));
    const declaredSkel = new Set([...skelBlock.matchAll(/function (\w+)\(/g)].map(m => m[1]));

    assert.deepEqual(declaredBone, boneMembers);
    assert.deepEqual(declaredSkel, skeletonMembers);

    const usedBone = new Set([...sample.matchAll(/\bB\.(\w+)/g)].map(m => m[1]));
    const usedSkel = new Set([...sample.matchAll(/\bS\.(\w+)/g)].map(m => m[1]));
    assert.deepEqual(usedBone, declaredBone);
    assert.deepEqual(usedSkel, declaredSkel);
});

test("同一份共享样例在 Web Vite、直接 rbxtsc transform 与 copyRobloxSource 下全部通过", async (t) => {
    const sampleSource = fs.readFileSync(path.join(__dirname, "skeleton-sample.ts"), "utf8");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skeleton-check-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "src"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"skeleton-test","private":true}');

    const entry = path.join(dir, "src/sample.ts");
    fs.writeFileSync(entry, sampleSource);
    fs.writeFileSync(path.join(dir, "src/types-neg.ts"), [
        'import type { CFrame } from "@clock-p/platform-math/cframe";',
        'import { Bone, Skeleton } from "@clock-p/skeleton";',
        'export function bad(s: Skeleton, b: Bone, cf: CFrame) {',
        '    // @ts-expect-error Bone 与 Skeleton 不可互换',
        '    Bone.getName(s);',
        '    // @ts-expect-error CFrame 不可当作 Bone',
        '    Bone.getPoseOffset(cf);',
        '    // @ts-expect-error Bone 不可当作 Skeleton',
        '    Skeleton.getBones(b);',
        '}',
    ].join("\n"));

    fs.writeFileSync(path.join(dir, "web.json"), JSON.stringify({
        compilerOptions: {
            strict: true,
            skipLibCheck: false,
            noEmit: true,
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            types: [],
        },
        files: ["src/sample.ts", "src/types-neg.ts"],
    }));
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", path.join(dir, "web.json")], { stdio: "inherit" });
    fs.unlinkSync(path.join(dir, "src/types-neg.ts"));

    const { build } = await import("vite");
    await build({
        root: dir,
        configFile: false,
        logLevel: "silent",
        plugins: [
            require("@clock-p/platform-math/vite")({ shared: file => file === entry }),
            require("@clock-p/skeleton/vite")(),
        ],
        build: {
            target: "es2022",
            minify: false,
            lib: { entry, formats: ["es"], fileName: () => "sample.mjs" },
        },
    });

    const bundledJs = fs.readFileSync(path.join(dir, "dist/sample.mjs"), "utf8");
    assert.doesNotMatch(bundledJs, /@clock-p\/skeleton["']/);

    const { runSkeletonSample } = await import(pathToFileURL(path.join(dir, "dist/sample.mjs")).href);
    const THREE = skeletonRequire("three");
    const webSkel = await import("@clock-p/skeleton/web");

    function buildThreeRig({ modelScale = 1, armatureRotX = 0, armatureScale = 1, studsPerUnit = 1 } = {}) {
        const scene = new THREE.Scene();
        const modelRoot = new THREE.Group();
        modelRoot.name = "ModelRoot";
        modelRoot.position.set(10 / studsPerUnit, 20 / studsPerUnit, 30 / studsPerUnit);
        modelRoot.rotation.set(0.3, -0.7, 0.2, "XYZ");
        modelRoot.scale.setScalar(modelScale);
        scene.add(modelRoot);

        const armature = new THREE.Group();
        armature.name = "Armature";
        armature.rotation.set(armatureRotX, 0, 0, "XYZ");
        armature.scale.setScalar(armatureScale);
        modelRoot.add(armature);

        const invUnit = 1 / (studsPerUnit * armatureScale);

        const rootBone = new THREE.Bone();
        rootBone.name = "Root";
        rootBone.position.set(0 * invUnit, 1 * invUnit, 0 * invUnit);
        rootBone.rotation.set(0.1, 0.2, -0.15, "XYZ");
        armature.add(rootBone);

        const spine = new THREE.Bone();
        spine.name = "Spine";
        spine.position.set(0.5 * invUnit, 2 * invUnit, -0.3 * invUnit);
        spine.rotation.set(-0.25, 0.4, 0.1, "XYZ");
        rootBone.add(spine);

        const hand = new THREE.Bone();
        hand.name = "Hand";
        hand.position.set(-0.4 * invUnit, 1.5 * invUnit, 0.6 * invUnit);
        hand.rotation.set(0.35, -0.2, 0.5, "XYZ");
        spine.add(hand);

        const wingRoot = new THREE.Bone();
        wingRoot.name = "WingRoot";
        wingRoot.position.set(1.2 * invUnit, 1.8 * invUnit, 0.1 * invUnit);
        wingRoot.rotation.set(0.05, -0.1, 0.2, "XYZ");
        armature.add(wingRoot);

        const foreign = new THREE.Bone();
        foreign.name = "Foreign";

        const skeleton = webSkel.bindThreeSkeleton({
            anchor: modelRoot,
            root: modelRoot,
            restPose: "current",
            studsPerUnit,
        });
        return { scene, modelRoot, armature, rootBone, spine, hand, wingRoot, foreign, skeleton };
    }

    // 场景 A：标准 1:1 刚体骨架
    const rigA = buildThreeRig();
    const resA = runSkeletonSample(rigA.skeleton, rigA.foreign);
    resA.checks.forEach((ok, i) => assert.ok(ok, `Web rigA check #${i + 1}`));
    assert.equal(resA.ok, true);

    // 场景 B：旋转 Armature + 0.01 导入尺度 + 米制世界 (1/0.28) + 动态切换 modelRoot.scale (1 -> 0.5 -> 2)
    const rigB = buildThreeRig({ modelScale: 1, armatureRotX: 0, armatureScale: 0.01, studsPerUnit: 1 / 0.28 });
    const resB1 = runSkeletonSample(rigB.skeleton, rigB.foreign);
    assert.equal(resB1.ok, true);
    approxVec3(resB1.handWorldAfterSeq, resA.handWorldAfterSeq, 1e-3);
    approxVec3(resB1.handRestInSkel, resA.handRestInSkel, 1e-3);

    rigB.modelRoot.scale.setScalar(0.5);
    const resBHalf = runSkeletonSample(rigB.skeleton, rigB.foreign);
    assert.equal(resBHalf.ok, true);
    approxVec3(resBHalf.handRestInSkel, resA.handRestInSkel.map(v => v * 0.5), 1e-3);

    rigB.modelRoot.scale.setScalar(2.0);
    const resBDouble = runSkeletonSample(rigB.skeleton, rigB.foreign);
    assert.equal(resBDouble.ok, true);
    approxVec3(resBDouble.handRestInSkel, resA.handRestInSkel.map(v => v * 2.0), 1e-3);

    // 场景 C：旋转 Armature（不等于 anchor 朝向），骨架空间依然自洽
    const rigC = buildThreeRig({ modelScale: 0.75, armatureRotX: Math.PI / 2, armatureScale: 0.01, studsPerUnit: 1 / 0.28 });
    const resC = runSkeletonSample(rigC.skeleton, rigC.foreign);
    assert.equal(resC.ok, true);

    webSkel.unbindThreeSkeleton(rigA.skeleton);
    webSkel.unbindThreeSkeleton(rigB.skeleton);
    webSkel.unbindThreeSkeleton(rigC.skeleton);

    // Roblox 两条编译路径：直接 rbxtsc transform 与 copyRobloxSource 同步源码 + bindRobloxSkeleton 宿主源码
    copyRobloxSource(entry, path.join(dir, "src/synced.ts"));
    copyRobloxSource(require.resolve("@clock-p/skeleton/roblox"), path.join(dir, "src/robloxHost.ts"));

    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            noLib: true,
            strict: true,
            skipLibCheck: true,
            target: "ESNext",
            module: "commonjs",
            moduleResolution: "Node",
            moduleDetection: "force",
            allowSyntheticDefaultImports: true,
            rootDir: "src",
            outDir: "out",
            typeRoots: ["node_modules/@rbxts"],
            plugins: [
                { transform: path.resolve(__dirname, "../../platform-math/transform.cjs"), type: "program" },
                { transform: require.resolve("@clock-p/skeleton/transform"), type: "program" },
                {
                    transform: require.resolve("@clock-p/compiler/containers"),
                    type: "program",
                    projectRoot: dir,
                    include: ["src/**/*"],
                },
            ],
        },
        include: ["src"],
        rbxts: { luau: true },
    }));

    execFileSync(process.execPath, [require.resolve("roblox-ts/out/CLI/cli.js"), "-p", dir, "--type", "package"], {
        cwd: dir,
        stdio: "inherit",
    });

    const hostLuau = fs.readFileSync(path.join(dir, "out/robloxHost.luau"), "utf8");
    const sampleScripts = [];
    for (const name of ["sample", "synced"]) {
        const code = fs.readFileSync(path.join(dir, "out", name + ".luau"), "utf8");
        assert.doesNotMatch(code, /@clock-p\/skeleton|__skeletonWeb|platform-math|TS\.import/);
        assert.match(code, /\.TransformedWorldCFrame/);
        assert.match(code, /\.WorldCFrame:ToObjectSpace\(/);
        assert.match(code, /\.Transform\s*=/);
        assert.match(code, /\.bones/);
        sampleScripts.push(`local ${name}Mod = (function()\n${code}\nend)()`);
    }

    if (process.env.SKELETON_STUDIO_PROBE) {
        const probeLuau = [
            'local HttpService = game:GetService("HttpService")',
            `local hostMod = (function()\n${hostLuau}\nend)()`,
            ...sampleScripts,
            `local webRef1 = HttpService:JSONDecode([==[${JSON.stringify({
                handWorldAfterSeq: resA.handWorldAfterSeq,
                handSkelAfterSetSkel: resA.handSkelAfterSetSkel,
                handRestInSkel: resA.handRestInSkel,
            })}]==])`,
            `local webRefHalf = HttpService:JSONDecode([==[${JSON.stringify({
                handRestInSkel: resBHalf.handRestInSkel,
            })}]==])`,
            `local function makeRobloxRig()
    local model = Instance.new("Model")
    model.Name = "__PlatformSkeletonStudioProbe"
    local part = Instance.new("Part")
    part.Name = "Body"
    part.Size = Vector3.new(2, 2, 2)
    part.Anchored = true
    part.CanCollide = false
    part.CFrame = CFrame.new(10, 20, 30) * CFrame.Angles(0.3, -0.7, 0.2)
    part.Parent = model
    model.PrimaryPart = part

    local rootBone = Instance.new("Bone")
    rootBone.Name = "Root"
    rootBone.CFrame = CFrame.new(0, 1, 0) * CFrame.Angles(0.1, 0.2, -0.15)
    rootBone.Parent = part

    local spine = Instance.new("Bone")
    spine.Name = "Spine"
    spine.CFrame = CFrame.new(0.5, 2, -0.3) * CFrame.Angles(-0.25, 0.4, 0.1)
    spine.Parent = rootBone

    local hand = Instance.new("Bone")
    hand.Name = "Hand"
    hand.CFrame = CFrame.new(-0.4, 1.5, 0.6) * CFrame.Angles(0.35, -0.2, 0.5)
    hand.Parent = spine

    local wingRoot = Instance.new("Bone")
    wingRoot.Name = "WingRoot"
    wingRoot.CFrame = CFrame.new(1.2, 1.8, 0.1) * CFrame.Angles(0.05, -0.1, 0.2)
    wingRoot.Parent = part

    local foreignPart = Instance.new("Part")
    foreignPart.Anchored = true
    local foreignBone = Instance.new("Bone")
    foreignBone.Name = "Foreign"
    foreignBone.Parent = foreignPart

    model.Parent = workspace
    return model, foreignPart, foreignBone
end

local function vecDiff(a, b)
    return math.max(math.abs(a[1] - b[1]), math.abs(a[2] - b[2]), math.abs(a[3] - b[3]))
end

local results = {}
for _, pair in ipairs({ { "sample", sampleMod }, { "synced", syncedMod } }) do
    local label, mod = pair[1], pair[2]
    local model, foreignPart, foreignBone = makeRobloxRig()
    local ok, err = pcall(function()
        local skel = hostMod.bindRobloxSkeleton(model)
        local r1 = mod.runSkeletonSample(skel, foreignBone)
        assert(r1.ok, label .. " scale=1 failed")
        local dWorld = vecDiff(r1.handWorldAfterSeq, webRef1.handWorldAfterSeq)
        local dSkel = vecDiff(r1.handSkelAfterSetSkel, webRef1.handSkelAfterSetSkel)
        local dRest = vecDiff(r1.handRestInSkel, webRef1.handRestInSkel)
        assert(dWorld < 1e-3, label .. " world parity err=" .. tostring(dWorld))
        assert(dSkel < 1e-3, label .. " skel parity err=" .. tostring(dSkel))
        assert(dRest < 1e-3, label .. " rest parity err=" .. tostring(dRest))

        model:ScaleTo(0.5)
        local rHalf = mod.runSkeletonSample(skel, foreignBone)
        assert(rHalf.ok, label .. " scale=0.5 failed")
        local dRestHalf = vecDiff(rHalf.handRestInSkel, webRefHalf.handRestInSkel)
        assert(dRestHalf < 1e-3, label .. " half rest parity err=" .. tostring(dRestHalf))

        results[label] = {
            checks = #r1.checks,
            dWorld = dWorld,
            dSkel = dSkel,
            dRest = dRest,
            dRestHalf = dRestHalf,
        }
    end)
    model:Destroy()
    foreignPart:Destroy()
    if not ok then error(err) end
end
return HttpService:JSONEncode({ ok = true, results = results })`,
        ].join("\n");
        fs.writeFileSync(process.env.SKELETON_STUDIO_PROBE, probeLuau);
    }
});

test("直接 rbxtsc 与源码同步都保留文件头指令、注释顺序和合法的同名绑定", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skeleton-reg-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "src"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"skeleton-reg","private":true}');

    const skeletonImport = 'import { Bone, Skeleton } from "@clock-p/skeleton";';
    const frameImport = 'import { CFrame } from "@clock-p/platform-math/cframe";';
    const cases = {
        skeletonFirst: [
            skeletonImport, frameImport,
            "interface Model { id: number }",
            "interface BasePart { tag: string }",
            "export function runReg(s: Skeleton, b: Bone, m: Model, bp: BasePart) {",
            "    const id = m.id + bp.tag.length;",
            "    Bone.resetPose(b);",
            "    const d = CFrame.identity;",
            "    Bone.setPoseLocal(b, d);",
            "    Bone.setPoseWorld(b, d);",
            "    const a = Skeleton.getAnchorWorld(s);",
            "    const r = Skeleton.getRestInSkeleton(s, b);",
            "    return [id, a, r];",
            "}",
        ],
        mathFirstInline: [frameImport, skeletonImport,
            "export function f(b: Bone, p: CFrame) { Bone.setPoseOffset(b, p); }"],
        mathFirstInterface: [frameImport, skeletonImport,
            "export function f(s: Skeleton, p: CFrame) { return Skeleton.getBones(s); }"],
        mathFirstHelper: [frameImport, "// helper metadata", skeletonImport,
            "export function f(b: Bone, p: CFrame) { return Bone.setPoseOffset(b, p); }"],
        lateImportInterface: ["interface Tag { id: number }", skeletonImport,
            "export function f(b: Bone, t: Tag) { return Bone.getParent(b); }"],
        lateImportValue: ["// marker metadata", "export const marker = 3;", skeletonImport,
            "export function f(b: Bone) { return Bone.getParent(b); }"],
        importMetadata: [skeletonImport, "// metadata", 'import { value } from "./dep";',
            "export function f(b: Bone) { return [value, Bone.getName(b)]; }"],
        localScopes: ['import { CFrame as CF } from "@clock-p/platform-math/cframe";',
            'import { Bone as B, Skeleton as S } from "@clock-p/skeleton";',
            "type Handle = B;", "type Pose = CF;",
            "export function f<Bone>(s: S, b: Handle, CFrame: Pose) {",
            "    B.setPoseLocal(b, CFrame); B.setPoseWorld(b, CFrame); B.setPoseOffset(b, CFrame);",
            "    B.getParent(b); S.resetPose(s); return B.setPoseOffset(b, CFrame);",
            "}"],
        erasedAlias: ['import { CFrame as Bone } from "@clock-p/platform-math/cframe";',
            'import { Bone as B, Skeleton as S } from "@clock-p/skeleton";',
            "export function f(s: S, b: B, pose: Bone) { B.setPoseLocal(b, pose); return S.getAnchorWorld(s); }"],
    };
    fs.writeFileSync(path.join(dir, "src/dep.ts"), "export const value = 42;");
    for (const [name, lines] of Object.entries(cases)) {
        const direct = path.join(dir, "src", name + ".ts");
        fs.writeFileSync(direct, ["//!native", "//!optimize 2", ...lines].join("\n"));
        copyRobloxSource(direct, path.join(dir, "src", name + "Synced.ts"));
    }

    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            noLib: true,
            strict: true,
            skipLibCheck: true,
            target: "ESNext",
            module: "commonjs",
            moduleResolution: "Node",
            moduleDetection: "force",
            allowSyntheticDefaultImports: true,
            rootDir: "src",
            outDir: "out",
            typeRoots: ["node_modules/@rbxts"],
            plugins: [
                { transform: path.resolve(__dirname, "../../platform-math/transform.cjs"), type: "program" },
                { transform: require.resolve("@clock-p/skeleton/transform"), type: "program" },
                {
                    transform: require.resolve("@clock-p/compiler/containers"),
                    type: "program",
                    projectRoot: dir,
                    include: ["src/**/*"],
                },
            ],
        },
        include: ["src"],
        rbxts: { luau: true },
    }));
    execFileSync(process.execPath, [require.resolve("roblox-ts/out/CLI/cli.js"), "-p", dir, "--type", "package"], {
        cwd: dir,
        stdio: "inherit",
    });

    for (const name of Object.keys(cases)) {
        const outputs = ["", "Synced"].map(suffix => {
            const fileName = name + suffix + ".luau";
            const luau = fs.readFileSync(path.join(dir, "out", fileName), "utf8");
            assert.match(luau, /^--!native\r?\n--!optimize 2\r?\n-- Compiled with roblox-ts/, fileName);
            assert.equal(luau.match(/^--!/gm).length, 2, fileName);
            assert.doesNotMatch(luau, /@clock-p\/skeleton|@clock-p\/platform-math/);
            if (name === "importMetadata") assert.equal(luau.match(/-- metadata/g)?.length, 1, fileName);
            if (name === "mathFirstHelper") assert.equal(luau.match(/-- helper metadata/g)?.length, 1, fileName);
            if (name === "lateImportValue") assert.match(luau, /-- marker metadata\r?\nlocal marker = 3/, fileName);
            return luau;
        });
        if (name === "localScopes" || name === "erasedAlias") assert.equal(outputs[0], outputs[1], name);
    }
});
