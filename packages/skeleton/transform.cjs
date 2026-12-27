"use strict";
const { preserveFileHeader } = require("@clock-p/platform-math/transform");
const { boneArity, skeletonArity } = require("./members.cjs");
const packageName = "@clock-p/skeleton";
const webModule = packageName + "/web";
const robloxHelpers = Symbol.for("@clock-p/primitives/roblox-helpers");

function fail(file, node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    throw new Error(`[Skeleton] ${file.fileName}:${line + 1}:${character + 1} ${message}`);
}

function capitalize(name) {
    return name[0].toUpperCase() + name.slice(1);
}

// 仅可证明无副作用的简单实参才允许直接内联（普通属性访问可能触发 metatable 或顺序变化，一律走 helper）。
function isSimpleArg(ts, node) {
    if (ts.isParenthesizedExpression(node)) return isSimpleArg(ts, node.expression);
    if (ts.isIdentifier(node)) return true;
    return ts.isNumericLiteral(node) || ts.isStringLiteral(node)
        || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword
        || node.kind === ts.SyntaxKind.UndefinedKeyword;
}

const SKELETON_TYPE_SOURCE = `interface __PlatformSkeleton {
    readonly bones: readonly Bone[];
    readonly roots: readonly Bone[];
    readonly parentIndices: readonly number[];
    readonly boneIndex: ReadonlyMap<Bone, number>;
    readonly byName: ReadonlyMap<string, Bone | false>;
    readonly childrenByIndex: readonly (readonly Bone[])[];
    readonly carriers: readonly globalThis.BasePart[];
    readonly anchor: globalThis.Model | globalThis.BasePart;
}`;

const ROBLOX_HELPER_SOURCES = {
    getParent: (name) => `function ${name}(b: Bone): Bone | undefined {
    const p = b.Parent;
    return p !== undefined && p.IsA("Bone") ? p : undefined;
}`,
    setPoseOffset: (name) => `function ${name}(b: Bone, offset: CFrame): void {
    b.Transform = offset;
}`,
    resetPose: (name) => `function ${name}(b: Bone): void {
    b.Transform = CFrame.identity;
}`,
    setPoseLocal: (name) => `function ${name}(b: Bone, pose: CFrame): void {
    b.Transform = b.CFrame.Inverse().mul(pose);
}`,
    setPoseWorld: (name) => `function ${name}(b: Bone, worldPose: CFrame): void {
    b.Transform = b.WorldCFrame.ToObjectSpace(worldPose);
}`,
    getBoneIndex: (name, skelType) => `function ${name}(s: ${skelType}, b: Bone): number {
    const idx = s.boneIndex.get(b);
    return idx === undefined ? -1 : idx;
}`,
    findBone: (name, skelType) => `function ${name}(s: ${skelType}, boneName: string): Bone | undefined {
    const hit = s.byName.get(boneName);
    if (hit === false) {
        error("[Skeleton] ambiguous bone name: " + boneName);
    }
    return hit;
}`,
    getChildren: (name, skelType) => `function ${name}(s: ${skelType}, b: Bone): readonly Bone[] {
    const idx = s.boneIndex.get(b);
    if (idx === undefined) {
        error("[Skeleton] bone does not belong to this skeleton");
    }
    return s.childrenByIndex[idx];
}`,
    skeletonResetPose: (name, skelType) => `function ${name}(s: ${skelType}): void {
    for (const b of s.bones) {
        b.Transform = CFrame.identity;
    }
}`,
    getAnchorWorld: (name, skelType) => `function ${name}(s: ${skelType}): CFrame {
    return s.anchor.IsA("Model") ? s.anchor.GetPivot() : s.anchor.CFrame;
}`,
    getPoseInSkeleton: (name, skelType) => `function ${name}(s: ${skelType}, b: Bone): CFrame {
    if (s.boneIndex.get(b) === undefined) {
        error("[Skeleton] bone does not belong to this skeleton");
    }
    const anchorWorld = s.anchor.IsA("Model") ? s.anchor.GetPivot() : s.anchor.CFrame;
    return anchorWorld.ToObjectSpace(b.TransformedWorldCFrame);
}`,
    setPoseInSkeleton: (name, skelType) => `function ${name}(s: ${skelType}, b: Bone, pose: CFrame): void {
    if (s.boneIndex.get(b) === undefined) {
        error("[Skeleton] bone does not belong to this skeleton");
    }
    const anchorWorld = s.anchor.IsA("Model") ? s.anchor.GetPivot() : s.anchor.CFrame;
    b.Transform = b.WorldCFrame.ToObjectSpace(anchorWorld.mul(pose));
}`,
    getRestInSkeleton: (name, skelType) => `function ${name}(s: ${skelType}, b: Bone): CFrame {
    const idx = s.boneIndex.get(b);
    if (idx === undefined) {
        error("[Skeleton] bone does not belong to this skeleton");
    }
    const anchorWorld = s.anchor.IsA("Model") ? s.anchor.GetPivot() : s.anchor.CFrame;
    let localChain = b.CFrame;
    let cur = s.parentIndices[idx];
    while (cur >= 0) {
        localChain = s.bones[cur].CFrame.mul(localChain);
        cur = s.parentIndices[cur];
    }
    return anchorWorld.ToObjectSpace(s.carriers[idx].CFrame.mul(localChain));
}`,
};

const SKELETON_HELPER_KEYS = new Set([
    "getBoneIndex",
    "findBone",
    "getChildren",
    "skeletonResetPose",
    "getAnchorWorld",
    "getPoseInSkeleton",
    "setPoseInSkeleton",
    "getRestInSkeleton",
]);

function uniqueName(sourceText, base) {
    let name = base;
    while (sourceText.includes(name)) name += "_";
    return name;
}

function inspect(ts, checker, file, target) {
    if (target !== "web" && target !== "roblox") throw new Error("未知的 Skeleton 编译目标");
    const imports = new Set();
    const bindings = new Map();
    const edits = new Map();
    const helpers = new Map();
    const webName = uniqueName(file.text, "__skeletonWeb");
    const skelTypeName = uniqueName(file.text, "__PlatformSkeleton");
    let needsWeb = false;
    let needsSkeletonType = false;

    for (const stmt of file.statements) {
        if (stmt.moduleSpecifier?.text !== packageName) continue;
        if (!ts.isImportDeclaration(stmt)) fail(file, stmt, "请在调用点显式导入 Bone / Skeleton");
        const clause = stmt.importClause;
        const named = clause?.namedBindings;
        if (!named || !ts.isNamedImports(named) || clause.name) {
            fail(file, stmt, "需要具名导入 Bone / Skeleton");
        }
        for (const spec of named.elements) {
            const exported = (spec.propertyName ?? spec.name).text;
            if (exported !== "Bone" && exported !== "Skeleton") {
                fail(file, spec, "未知的 Skeleton 导出 " + exported);
            }
            bindings.set(checker.getSymbolAtLocation(spec.name), exported);
        }
        imports.add(stmt);
    }

    function isRemovedImport(decl) {
        if (!ts.isImportSpecifier(decl)) return false;
        const importDecl = decl.parent?.parent?.parent;
        if (!importDecl || !ts.isImportDeclaration(importDecl)) return false;
        if (imports.has(importDecl)) return true;
        const mod = importDecl.moduleSpecifier?.text;
        const exported = (decl.propertyName ?? decl.name).text;
        // Math 先降低 CFrame 导入（包括 CFrame as Bone）；checker 仍指向原始源码。
        return mod === "@clock-p/platform-math/cframe" && exported === "CFrame";
    }

    function guardGlobal(name, node, meaning) {
        const sym = checker.resolveName(name, node, meaning, false);
        if (sym?.declarations?.some(d => !d.getSourceFile().isDeclarationFile && !isRemovedImport(d))) {
            fail(file, node, "局部名称遮蔽了目标全局 " + name);
        }
    }

    function needHelper(key) {
        if (!helpers.has(key)) {
            helpers.set(key, uniqueName(file.text, "__platformSkeleton_" + key));
        }
        if (SKELETON_HELPER_KEYS.has(key)) needsSkeletonType = true;
        return helpers.get(key);
    }

    function visit(node) {
        if (ts.isImportDeclaration(node)) return;
        if ((ts.isImportTypeNode(node) && node.argument.literal?.text === packageName)
            || (ts.isImportEqualsDeclaration(node) && node.moduleReference.expression?.text === packageName)) {
            fail(file, node, "请在调用点具名导入 Bone / Skeleton");
        }
        if (ts.isCallExpression(node) && node.arguments[0]?.text === packageName
            && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")) {
            fail(file, node, "请在调用点显式导入 Bone / Skeleton");
        }
        if (ts.isExportSpecifier(node) && bindings.has(checker.getExportSpecifierLocalTargetSymbol(node))) {
            fail(file, node, "请在调用点显式导入 Bone / Skeleton");
        }
        if (ts.isIdentifier(node)) {
            const parent = node.parent;
            if (parent.name === node && !ts.isShorthandPropertyAssignment(parent)) return;
            const sym = ts.isShorthandPropertyAssignment(parent)
                ? checker.getShorthandAssignmentValueSymbol(parent)
                : checker.getSymbolAtLocation(node);
            const binding = bindings.get(sym);
            if (binding) {
                if (ts.isTypeReferenceNode(parent) && parent.typeName === node) {
                    if (target === "roblox") {
                        if (binding === "Bone") {
                            guardGlobal("Bone", node, ts.SymbolFlags.Type);
                            edits.set(parent, { kind: "type", name: "Bone" });
                        } else {
                            needsSkeletonType = true;
                            edits.set(parent, { kind: "type", name: skelTypeName });
                        }
                    }
                } else {
                    const call = parent.parent;
                    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node
                        || !ts.isCallExpression(call) || call.expression !== parent
                        || call.questionDotToken || parent.questionDotToken) {
                        fail(file, node, binding + " 需要静态方法调用或类型标注");
                    }
                    const member = parent.name.text;
                    const arityMap = binding === "Bone" ? boneArity : skeletonArity;
                    const expectedArity = arityMap.get(member);
                    if (expectedArity === undefined) fail(file, parent, "未知 " + binding + " 成员 " + member);
                    if (call.arguments.some(ts.isSpreadElement)) fail(file, call, binding + " 需要显式参数");
                    if (call.arguments.length !== expectedArity) {
                        fail(file, call, `${binding}.${member} 需要 ${expectedArity} 个参数，实际传入 ${call.arguments.length} 个`);
                    }

                    if (target === "web") {
                        if (binding === "Bone" && member === "getName") {
                            edits.set(call, { kind: "webNameProp" });
                        } else {
                            needsWeb = true;
                            edits.set(call, {
                                kind: "webCall",
                                fn: (binding === "Bone" ? "bone" : "skeleton") + capitalize(member),
                            });
                        }
                    } else {
                        // Roblox 目标降低
                        const inStatement = ts.isExpressionStatement(call.parent);
                        if (binding === "Bone") {
                            if (member === "getName") edits.set(call, { kind: "prop", prop: "Name" });
                            else if (member === "getRestLocal") edits.set(call, { kind: "prop", prop: "CFrame" });
                            else if (member === "getPoseOffset") edits.set(call, { kind: "prop", prop: "Transform" });
                            else if (member === "getPoseLocal") edits.set(call, { kind: "prop", prop: "TransformedCFrame" });
                            else if (member === "getPoseWorld") edits.set(call, { kind: "prop", prop: "TransformedWorldCFrame" });
                            else if (member === "setPoseOffset") {
                                if (inStatement && ts.isIdentifier(call.arguments[0]) && isSimpleArg(ts, call.arguments[1])) {
                                    edits.set(call, { kind: "assignTransform" });
                                } else {
                                    edits.set(call, { kind: "helper", helper: needHelper("setPoseOffset") });
                                }
                            } else if (member === "resetPose") {
                                if (inStatement && ts.isIdentifier(call.arguments[0])) {
                                    guardGlobal("CFrame", node, ts.SymbolFlags.Value);
                                    edits.set(call, { kind: "assignIdentity" });
                                } else {
                                    edits.set(call, { kind: "helper", helper: needHelper("resetPose") });
                                }
                            } else if (member === "setPoseLocal") {
                                if (inStatement && ts.isIdentifier(call.arguments[0]) && isSimpleArg(ts, call.arguments[1])) {
                                    edits.set(call, { kind: "inlineSetPoseLocal" });
                                } else {
                                    edits.set(call, { kind: "helper", helper: needHelper("setPoseLocal") });
                                }
                            } else if (member === "setPoseWorld") {
                                if (inStatement && ts.isIdentifier(call.arguments[0]) && isSimpleArg(ts, call.arguments[1])) {
                                    edits.set(call, { kind: "inlineSetPoseWorld" });
                                } else {
                                    edits.set(call, { kind: "helper", helper: needHelper("setPoseWorld") });
                                }
                            } else if (member === "getParent") {
                                edits.set(call, { kind: "helper", helper: needHelper("getParent") });
                            }
                        } else {
                            // Skeleton.*
                            if (member === "getBones") edits.set(call, { kind: "prop", prop: "bones" });
                            else if (member === "getRoots") edits.set(call, { kind: "prop", prop: "roots" });
                            else if (member === "getParentIndices") edits.set(call, { kind: "prop", prop: "parentIndices" });
                            else {
                                const key = member === "resetPose" ? "skeletonResetPose" : member;
                                edits.set(call, { kind: "helper", helper: needHelper(key) });
                            }
                        }
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    }

    visit(file);
    // 这些类型与函数都声明在文件顶层，只有其实际引用的全局名称需要在这里解析。
    if (needsSkeletonType || helpers.size) guardGlobal("Bone", file, ts.SymbolFlags.Type);
    if (["setPoseLocal", "setPoseOffset", "setPoseWorld", "getAnchorWorld", "getPoseInSkeleton",
        "setPoseInSkeleton", "getRestInSkeleton"].some(key => helpers.has(key))) {
        guardGlobal("CFrame", file, ts.SymbolFlags.Type);
    }
    if (helpers.has("resetPose") || helpers.has("skeletonResetPose")) {
        guardGlobal("CFrame", file, ts.SymbolFlags.Value);
    }
    return imports.size ? { imports, edits, helpers, webName, skelTypeName, needsWeb, needsSkeletonType } : undefined;
}

function buildRobloxPreludeText(plan) {
    const parts = [];
    if (plan.needsSkeletonType) {
        parts.push(SKELETON_TYPE_SOURCE.replace("__PlatformSkeleton", plan.skelTypeName));
    }
    for (const [key, name] of plan.helpers) {
        parts.push(ROBLOX_HELPER_SOURCES[key](name, plan.skelTypeName));
    }
    return parts.join("\n");
}

function buildRobloxPreludeNodes(ts, f, plan) {
    const out = [];
    const id = (name) => f.createIdentifier(name);
    const ref = (name, typeArgs) => f.createTypeReferenceNode(name, typeArgs);
    const kw = (kind) => f.createKeywordTypeNode(kind);
    const roArr = (elem) => f.createTypeOperatorNode(ts.SyntaxKind.ReadonlyKeyword, f.createArrayTypeNode(elem));
    const prop = (expr, name) => f.createPropertyAccessExpression(expr, name);
    const call = (callee, args = []) => f.createCallExpression(callee, undefined, args);
    const str = (text) => f.createStringLiteral(text);
    const num = (value) => value < 0
        ? f.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, f.createNumericLiteral(-value))
        : f.createNumericLiteral(value);
    const param = (name, type) => f.createParameterDeclaration(undefined, undefined, name, undefined, type);
    const constDecl = (name, init) => f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList([f.createVariableDeclaration(name, undefined, undefined, init)], ts.NodeFlags.Const),
    );
    const letDecl = (name, init) => f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList([f.createVariableDeclaration(name, undefined, undefined, init)], ts.NodeFlags.Let),
    );
    const bin = (left, op, right) => f.createBinaryExpression(left, op, right);
    const eq3 = (left, right) => bin(left, ts.SyntaxKind.EqualsEqualsEqualsToken, right);
    const neq3 = (left, right) => bin(left, ts.SyntaxKind.ExclamationEqualsEqualsToken, right);
    const assign = (left, right) => f.createExpressionStatement(bin(left, ts.SyntaxKind.EqualsToken, right));
    const errorCall = (msgExpr) => f.createExpressionStatement(call(id("error"), [msgExpr]));
    const fnDecl = (name, params, retType, stmts) =>
        f.createFunctionDeclaration(undefined, undefined, name, undefined, params, retType, f.createBlock(stmts, true));

    const boneType = () => ref("Bone");
    const cframeType = () => ref("CFrame");
    const skelType = () => ref(plan.skelTypeName);
    const undefType = () => kw(ts.SyntaxKind.UndefinedKeyword);
    const voidType = () => kw(ts.SyntaxKind.VoidKeyword);
    const numType = () => kw(ts.SyntaxKind.NumberKeyword);
    const strType = () => kw(ts.SyntaxKind.StringKeyword);
    const anchorWorldExpr = (sId) => f.createConditionalExpression(
        call(prop(prop(sId, "anchor"), "IsA"), [str("Model")]),
        f.createToken(ts.SyntaxKind.QuestionToken),
        call(prop(prop(sId, "anchor"), "GetPivot")),
        f.createToken(ts.SyntaxKind.ColonToken),
        prop(prop(sId, "anchor"), "CFrame"),
    );

    if (plan.needsSkeletonType) {
        const roMod = [f.createModifier(ts.SyntaxKind.ReadonlyKeyword)];
        const propSig = (name, type) => f.createPropertySignature(roMod, name, undefined, type);
        const globalRef = (name) => f.createTypeReferenceNode(f.createQualifiedName(id("globalThis"), name));
        out.push(f.createInterfaceDeclaration(undefined, plan.skelTypeName, undefined, undefined, [
            propSig("bones", roArr(boneType())),
            propSig("roots", roArr(boneType())),
            propSig("parentIndices", roArr(numType())),
            propSig("boneIndex", ref("ReadonlyMap", [boneType(), numType()])),
            propSig("byName", ref("ReadonlyMap", [strType(), f.createUnionTypeNode([boneType(), f.createLiteralTypeNode(f.createFalse())])])),
            propSig("childrenByIndex", roArr(roArr(boneType()))),
            propSig("carriers", roArr(globalRef("BasePart"))),
            propSig("anchor", f.createUnionTypeNode([globalRef("Model"), globalRef("BasePart")])),
        ]));
    }

    for (const [key, name] of plan.helpers) {
        if (key === "getParent") {
            out.push(fnDecl(name, [param("b", boneType())], f.createUnionTypeNode([boneType(), undefType()]), [
                constDecl("p", prop(id("b"), "Parent")),
                f.createReturnStatement(f.createConditionalExpression(
                    bin(neq3(id("p"), id("undefined")), ts.SyntaxKind.AmpersandAmpersandToken, call(prop(id("p"), "IsA"), [str("Bone")])),
                    f.createToken(ts.SyntaxKind.QuestionToken),
                    id("p"),
                    f.createToken(ts.SyntaxKind.ColonToken),
                    id("undefined"),
                )),
            ]));
        } else if (key === "setPoseOffset") {
            out.push(fnDecl(name, [param("b", boneType()), param("offset", cframeType())], voidType(), [
                assign(prop(id("b"), "Transform"), id("offset")),
            ]));
        } else if (key === "resetPose") {
            out.push(fnDecl(name, [param("b", boneType())], voidType(), [
                assign(prop(id("b"), "Transform"), prop(id("CFrame"), "identity")),
            ]));
        } else if (key === "setPoseLocal") {
            out.push(fnDecl(name, [param("b", boneType()), param("pose", cframeType())], voidType(), [
                assign(
                    prop(id("b"), "Transform"),
                    call(prop(call(prop(prop(id("b"), "CFrame"), "Inverse")), "mul"), [id("pose")]),
                ),
            ]));
        } else if (key === "setPoseWorld") {
            out.push(fnDecl(name, [param("b", boneType()), param("worldPose", cframeType())], voidType(), [
                assign(
                    prop(id("b"), "Transform"),
                    call(prop(prop(id("b"), "WorldCFrame"), "ToObjectSpace"), [id("worldPose")]),
                ),
            ]));
        } else if (key === "getBoneIndex") {
            out.push(fnDecl(name, [param("s", skelType()), param("b", boneType())], numType(), [
                constDecl("idx", call(prop(prop(id("s"), "boneIndex"), "get"), [id("b")])),
                f.createReturnStatement(f.createConditionalExpression(
                    eq3(id("idx"), id("undefined")),
                    f.createToken(ts.SyntaxKind.QuestionToken),
                    num(-1),
                    f.createToken(ts.SyntaxKind.ColonToken),
                    id("idx"),
                )),
            ]));
        } else if (key === "findBone") {
            out.push(fnDecl(name, [param("s", skelType()), param("boneName", strType())], f.createUnionTypeNode([boneType(), undefType()]), [
                constDecl("hit", call(prop(prop(id("s"), "byName"), "get"), [id("boneName")])),
                f.createIfStatement(
                    eq3(id("hit"), f.createFalse()),
                    f.createBlock([errorCall(bin(str("[Skeleton] ambiguous bone name: "), ts.SyntaxKind.PlusToken, id("boneName")))], true),
                ),
                f.createReturnStatement(id("hit")),
            ]));
        } else if (key === "getChildren") {
            out.push(fnDecl(name, [param("s", skelType()), param("b", boneType())], roArr(boneType()), [
                constDecl("idx", call(prop(prop(id("s"), "boneIndex"), "get"), [id("b")])),
                f.createIfStatement(
                    eq3(id("idx"), id("undefined")),
                    f.createBlock([errorCall(str("[Skeleton] bone does not belong to this skeleton"))], true),
                ),
                f.createReturnStatement(f.createElementAccessExpression(prop(id("s"), "childrenByIndex"), id("idx"))),
            ]));
        } else if (key === "skeletonResetPose") {
            out.push(fnDecl(name, [param("s", skelType())], voidType(), [
                f.createForOfStatement(
                    undefined,
                    f.createVariableDeclarationList([f.createVariableDeclaration("b")], ts.NodeFlags.Const),
                    prop(id("s"), "bones"),
                    f.createBlock([assign(prop(id("b"), "Transform"), prop(id("CFrame"), "identity"))], true),
                ),
            ]));
        } else if (key === "getAnchorWorld") {
            out.push(fnDecl(name, [param("s", skelType())], cframeType(), [
                f.createReturnStatement(anchorWorldExpr(id("s"))),
            ]));
        } else if (key === "getPoseInSkeleton") {
            out.push(fnDecl(name, [param("s", skelType()), param("b", boneType())], cframeType(), [
                f.createIfStatement(
                    eq3(call(prop(prop(id("s"), "boneIndex"), "get"), [id("b")]), id("undefined")),
                    f.createBlock([errorCall(str("[Skeleton] bone does not belong to this skeleton"))], true),
                ),
                constDecl("anchorWorld", anchorWorldExpr(id("s"))),
                f.createReturnStatement(call(prop(id("anchorWorld"), "ToObjectSpace"), [prop(id("b"), "TransformedWorldCFrame")])),
            ]));
        } else if (key === "setPoseInSkeleton") {
            out.push(fnDecl(name, [param("s", skelType()), param("b", boneType()), param("pose", cframeType())], voidType(), [
                f.createIfStatement(
                    eq3(call(prop(prop(id("s"), "boneIndex"), "get"), [id("b")]), id("undefined")),
                    f.createBlock([errorCall(str("[Skeleton] bone does not belong to this skeleton"))], true),
                ),
                constDecl("anchorWorld", anchorWorldExpr(id("s"))),
                assign(
                    prop(id("b"), "Transform"),
                    call(prop(prop(id("b"), "WorldCFrame"), "ToObjectSpace"), [call(prop(id("anchorWorld"), "mul"), [id("pose")])]),
                ),
            ]));
        } else if (key === "getRestInSkeleton") {
            out.push(fnDecl(name, [param("s", skelType()), param("b", boneType())], cframeType(), [
                constDecl("idx", call(prop(prop(id("s"), "boneIndex"), "get"), [id("b")])),
                f.createIfStatement(
                    eq3(id("idx"), id("undefined")),
                    f.createBlock([errorCall(str("[Skeleton] bone does not belong to this skeleton"))], true),
                ),
                constDecl("anchorWorld", anchorWorldExpr(id("s"))),
                letDecl("localChain", prop(id("b"), "CFrame")),
                letDecl("cur", f.createElementAccessExpression(prop(id("s"), "parentIndices"), id("idx"))),
                f.createWhileStatement(
                    bin(id("cur"), ts.SyntaxKind.GreaterThanEqualsToken, num(0)),
                    f.createBlock([
                        assign(
                            id("localChain"),
                            call(prop(prop(f.createElementAccessExpression(prop(id("s"), "bones"), id("cur")), "CFrame"), "mul"), [id("localChain")]),
                        ),
                        assign(id("cur"), f.createElementAccessExpression(prop(id("s"), "parentIndices"), id("cur"))),
                    ], true),
                ),
                f.createReturnStatement(call(prop(id("anchorWorld"), "ToObjectSpace"), [
                    call(prop(prop(f.createElementAccessExpression(prop(id("s"), "carriers"), id("idx")), "CFrame"), "mul"), [id("localChain")]),
                ])),
            ]));
        }
    }
    return out;
}

function lower(ts, f, plan, target, edit, node, visit) {
    if (edit.kind === "type") return f.createTypeReferenceNode(edit.name);
    const args = node.arguments.map(visit);
    const access = (expr, prop) => f.createPropertyAccessExpression(expr, prop);
    const call = (callee, params) => f.createCallExpression(callee, undefined, params);

    if (target === "web") {
        if (edit.kind === "webNameProp") return access(args[0], "name");
        return call(access(f.createIdentifier(plan.webName), edit.fn), args);
    }

    if (edit.kind === "prop") return access(args[0], edit.prop);
    if (edit.kind === "assignTransform") {
        return f.createBinaryExpression(access(args[0], "Transform"), ts.SyntaxKind.EqualsToken, args[1]);
    }
    if (edit.kind === "assignIdentity") {
        return f.createBinaryExpression(
            access(args[0], "Transform"),
            ts.SyntaxKind.EqualsToken,
            access(f.createIdentifier("CFrame"), "identity"),
        );
    }
    if (edit.kind === "inlineSetPoseLocal") {
        const inv = call(access(access(args[0], "CFrame"), "Inverse"), []);
        const rhs = call(access(inv, "mul"), [args[1]]);
        return f.createBinaryExpression(access(args[0], "Transform"), ts.SyntaxKind.EqualsToken, rhs);
    }
    if (edit.kind === "inlineSetPoseWorld") {
        const rhs = call(access(access(args[0], "WorldCFrame"), "ToObjectSpace"), [args[1]]);
        return f.createBinaryExpression(access(args[0], "Transform"), ts.SyntaxKind.EqualsToken, rhs);
    }
    if (edit.kind === "helper") {
        return call(f.createIdentifier(edit.helper), args);
    }
    throw new Error("[Skeleton] 未知的降低类型 " + edit.kind);
}

function makeVisitor(ts, context, plan, target) {
    function visit(node) {
        const edit = plan.edits.get(ts.getOriginalNode(node));
        if (edit) return lower(ts, context.factory, plan, target, edit, node, visit);
        return ts.visitEachChild(node, visit, context);
    }
    return visit;
}

function transform(program, config = {}, extras = {}) {
    const ts = extras.ts ?? require("typescript");
    const target = config.target ?? "roblox";
    let checkedDeclarations = false;
    return context => file => {
        if (!checkedDeclarations) {
            for (const declaration of program.getSourceFiles()) {
                if (declaration.isDeclarationFile && !program.isSourceFileFromExternalLibrary(declaration)
                    && declaration.text.includes(packageName)) inspect(ts, program.getTypeChecker(), declaration, target);
            }
            checkedDeclarations = true;
        }
        if (file.isDeclarationFile || !file.text.includes(packageName)) return file;
        const origFile = ts.getOriginalNode(file);
        const plan = inspect(ts, program.getTypeChecker(), origFile, target);
        if (!plan) return file;
        const visit = makeVisitor(ts, context, plan, target);
        const f = context.factory;
        const statements = file.statements
            .filter(stmt => !plan.imports.has(ts.getOriginalNode(stmt)))
            .map(visit);
        if (target === "web" && plan.needsWeb) {
            statements.unshift(f.createImportDeclaration(
                undefined,
                f.createImportClause(false, undefined, f.createNamespaceImport(f.createIdentifier(plan.webName))),
                f.createStringLiteral(webModule),
            ));
        } else if (target === "roblox") {
            const prelude = buildRobloxPreludeNodes(ts, f, plan);
            if (prelude.length) {
                for (const declaration of prelude) {
                    if (ts.isFunctionDeclaration(declaration)) declaration[robloxHelpers] = true;
                }
                let insertAt = 0;
                while (insertAt < statements.length && (ts.isImportDeclaration(statements[insertAt]) || ts.isNotEmittedStatement(statements[insertAt]))) {
                    insertAt += 1;
                }
                statements.splice(insertAt, 0, ...prelude);
            }
            const first = file.statements.find(stmt => !ts.isNotEmittedStatement(stmt));
            const removedFirst = first && plan.imports.has(ts.getOriginalNode(first)) ? first : undefined;
            preserveFileHeader(ts, f, origFile, statements, removedFirst);
        }
        return f.updateSourceFile(file, statements);
    };
}

function rewriteSource(source, fileName, target) {
    if (!source.includes(packageName)) return;
    const ts = require("typescript");
    const options = { noLib: true, noResolve: true, allowJs: true };
    fileName = fileName.replaceAll("\\", "/");
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const host = ts.createCompilerHost(options);
    host.getSourceFile = n => n === fileName ? file : undefined;
    const plan = inspect(ts, ts.createProgram([fileName], options, host).getTypeChecker(), file, target);
    if (!plan) return;
    const MagicString = require("magic-string");
    const result = new MagicString(source);
    const isJs = /\.[cm]?jsx?$/.test(fileName);
    const firstImport = [...plan.imports][0];

    for (const decl of plan.imports) {
        if (target === "web" && !isJs) {
            const names = decl.importClause.namedBindings.elements.map(e => e.propertyName
                ? e.propertyName.text + " as " + e.name.text : e.name.text);
            result.overwrite(decl.importClause.getStart(file), decl.importClause.end, `type { ${names.join(", ")} }`);
        } else {
            result.remove(decl.getStart(file), decl.end);
        }
    }

    if (target === "web" && plan.needsWeb) {
        result.appendLeft(firstImport.getStart(file), `import * as ${plan.webName} from "${webModule}";\n`);
    } else if (target === "roblox") {
        const prelude = buildRobloxPreludeText(plan);
        if (plan.helpers.size) result[robloxHelpers] = [...plan.helpers.values()];
        if (prelude) result.appendLeft(firstImport.getStart(file), prelude + "\n");
    }

    const printer = ts.createPrinter();
    function emit(node) {
        if (!plan.edits.has(node)) return ts.forEachChild(node, emit);
        const output = ts.transform(node, [context => makeVisitor(ts, context, plan, target)]);
        result.overwrite(node.getStart(file), node.end, printer.printNode(ts.EmitHint.Unspecified, output.transformed[0], file));
        output.dispose();
    }
    emit(file);
    return result;
}

module.exports = transform;
module.exports.rewriteSource = rewriteSource;
