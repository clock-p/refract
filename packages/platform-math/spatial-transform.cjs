const vector = {
    name: "Vec3", native: "Vector3", moduleName: "@clock-p/platform-math/vec3",
    constants: new Set(["zero", "one", "xAxis", "yAxis", "zAxis"]),
    properties: { x: "X", y: "Y", z: "Z", magnitude: "Magnitude", unit: "Unit" },
    methods: { abs: "Abs", ceil: "Ceil", floor: "Floor", sign: "Sign", lerp: "Lerp", dot: "Dot",
        cross: "Cross", angle: "Angle", fuzzyEq: "FuzzyEq", min: "Min", max: "Max",
        add: "add", sub: "sub", mul: "mul", div: "div", idiv: "idiv" },
    statics: { fromAxis: "FromAxis", fromNormalId: "FromNormalId" },
};

const vector2 = {
    name: "Vec2", native: "Vector2", moduleName: "@clock-p/platform-math/vec2",
    constants: new Set(["zero", "one", "xAxis", "yAxis"]),
    properties: { x: "X", y: "Y", magnitude: "Magnitude", unit: "Unit" },
    methods: vector.methods,
    statics: {},
};
function memberNames(names) {
    return Object.fromEntries(names.split(" ").map(name => [name, name[0].toUpperCase() + name.slice(1)]));
}
const frame = {
    name: "CFrame", native: "CFrame", moduleName: "@clock-p/platform-math/cframe",
    constants: new Set(["identity"]),
    properties: memberNames("x y z position rotation lookVector rightVector upVector xVector yVector zVector"),
    methods: { ...memberNames("inverse lerp orthonormalize toWorldSpace toObjectSpace pointToWorldSpace pointToObjectSpace vectorToWorldSpace vectorToObjectSpace getComponents toEulerAnglesXYZ toEulerAnglesYXZ toOrientation toAxisAngle fuzzyEq"), add: "add", sub: "sub", mul: "mul" },
    statics: Object.fromEntries("angles fromAxisAngle fromEulerAngles fromEulerAnglesXYZ fromEulerAnglesYXZ fromMatrix fromOrientation lookAt lookAlong".split(" ").map(name => [name, name === "angles" ? "Angles" : name])),
};
const color = {
    name: "Color3", native: "Color3", moduleName: "@clock-p/platform-math/color3",
    constants: new Set(),
    properties: { r: "R", g: "G", b: "B" },
    methods: { lerp: "Lerp", toHSV: "ToHSV", toHex: "ToHex" },
    statics: { fromRGB: "fromRGB", fromHSV: "fromHSV", fromHex: "fromHex" },
};
const rng = {
    name: "Rng", native: "Random", moduleName: "@clock-p/platform-math/rng",
    handle: true,
    constants: new Set(),
    properties: {},
    methods: { nextInteger: "NextInteger", nextNumber: "NextNumber", nextUnitVector: "NextUnitVector", shuffle: "Shuffle", clone: "Clone" },
    statics: {},
};
const apis = [vector2, vector, frame, color, rng];
const tuples = { toHSV: 3, getComponents: 12, toEulerAnglesXYZ: 3, toEulerAnglesYXZ: 3, toOrientation: 3, toAxisAngle: 2 };

function checkRngArguments(ts, call, key, fail) {
    const spread = call.arguments.find(ts.isSpreadElement);
    if (spread) fail(call.getSourceFile(), spread, "Rng." + key + " 不支持展开实参");
    if (key === "create" && call.arguments.length > 1)
        fail(call.getSourceFile(), call, "Rng.create 只接受 0 或 1 个实参");
}

function directlyConsumesTuple(ts, node) {
    const original = ts.getOriginalNode(node);
    const parent = original.parent;
    return parent && ((ts.isVariableDeclaration(parent) && ts.isArrayBindingPattern(parent.name)) ||
        (ts.isElementAccessExpression(parent) && parent.expression === original)
        || (ts.isBinaryExpression(parent) && parent.right === original && ts.isArrayLiteralExpression(parent.left)
            && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken));
}

function assertRobloxName(ts, checker, useSite, name, flags, fail) {
    const symbol = checker.resolveName(name, useSite, flags, false);
    const spec = symbol?.declarations?.find(ts.isImportSpecifier);
    if (spec && apis.some(api => api.native === name && api.moduleName === spec.parent.parent.parent.moduleSpecifier.text
        && api.name === (spec.propertyName ?? spec.name).text)) return;
    if (symbol?.declarations?.some(d => !d.getSourceFile().isDeclarationFile
        && !(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Ambient)))
        fail(useSite.getSourceFile(), useSite, "局部名称遮蔽了目标全局 " + name);
}

function checkRobloxNames(ts, checker, api, edit, node, useSite, fail) {
    const check = (name, flags) => assertRobloxName(ts, checker, useSite, name, flags, fail);
    const { kind, key } = edit;
    if (kind === "type" || (api === vector2 && key === "fuzzyEq")) check(api.native, ts.SymbolFlags.Type);
    if (kind === "constant" || key === "create" || Object.hasOwn(api.statics, key)) check(api.native, ts.SymbolFlags.Value);
    if (key === "fromAxis" || key === "fromNormalId" || (key === "fromEulerAngles" && node.arguments.length === 4))
        check("Enum", ts.SymbolFlags.Value);
    if (key === "toAxisAngle" && !directlyConsumesTuple(ts, node)) check("Vector3", ts.SymbolFlags.Type);
}

function inspectSpatial(ts, checker, file, target, enforce, fail, api) {
    const { constants, properties, methods, statics, moduleName } = api;
    const imports = new Set(), bindings = new Set(), orderBindings = new Set(), edits = new Map();
    let webName = "__platform" + api.name;
    while (file.text.includes(webName)) webName += "_";
    for (const statement of file.statements) {
        if (statement.moduleSpecifier?.text !== moduleName) continue;
        const clause = statement.importClause;
        if (!ts.isImportDeclaration(statement) || clause?.name || !clause?.namedBindings
            || !ts.isNamedImports(clause.namedBindings)) fail(file, statement, "请在调用点显式导入 " + api.name);
        let lower = false;
        for (const element of clause.namedBindings.elements) {
            const exported = (element.propertyName ?? element.name).text;
            // 同入口的共享类保留普通导入。只有宿主句柄需要原语降级。
            if (api === rng && exported === "DeterministicRng") continue;
            lower = true;
            if (api === frame && exported === "RotationOrder") {
                orderBindings.add(checker.getSymbolAtLocation(element.name));
                continue;
            }
            if (exported !== api.name) fail(file, element, "未知的 " + api.name + " 导出");
            bindings.add(checker.getSymbolAtLocation(element.name));
        }
        if (lower) imports.add(statement);
    }
    function platformValue(node) {
        const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
        if (type.getProperty("_nominal_" + api.native)) return true;
        // 源码同步只解析本文件；类型标注仍然可按 import binding 识别。
        const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
        const annotation = declaration?.type;
        if (annotation && ts.isTypeReferenceNode(annotation)
            && bindings.has(checker.getSymbolAtLocation(annotation.typeName))) return true;
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const key = node.expression.name.text;
            if (bindings.has(checker.getSymbolAtLocation(node.expression.expression))) {
                if (key === "create" || Object.hasOwn(statics, key)) return true;
            }
        }
        return false;
    }
    function visit(node) {
        if (ts.isImportDeclaration(node)) return;
        if (enforce && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
            const receiver = node.expression;
            const member = node.name?.text ?? node.argumentExpression?.text;
            if (ts.isIdentifier(receiver) && receiver.text === "globalThis" && member === api.native
                && !checker.getSymbolAtLocation(receiver)?.declarations?.some(d => !d.getSourceFile().isDeclarationFile)) {
                fail(file, node, "共享源码请使用 " + api.name);
            }
            if (platformValue(receiver)) fail(file, node, "共享源码请用 " + api.name + " 访问空间值");
        }
        if (enforce && !api.handle && ts.isBinaryExpression(node)
            && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)
            && platformValue(node.left) && platformValue(node.right)) {
            fail(file, node, "空间值比较请使用 " + api.name + ".equals");
        }
        if (ts.isIdentifier(node)) {
            const parent = node.parent;
            const sym = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent)
                : checker.getSymbolAtLocation(node);
            if (sym && orderBindings.has(sym) && ts.isTypeReferenceNode(parent)) {
                if (target === "roblox") edits.set(parent, {kind: "orderType"});
            } else if (sym && bindings.has(sym)) {
                let editNode, edit;
                if (ts.isTypeReferenceNode(parent) && parent.typeName === node) {
                    if (target !== "roblox") return;
                    editNode = node;
                    edit = { kind: "type" };
                } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
                    const key = parent.name.text;
                    if (constants.has(key)) {
                        editNode = parent;
                        edit = {kind: "constant", key};
                    } else {
                        const call = parent.parent;
                        if (!ts.isCallExpression(call) || call.expression !== parent)
                            fail(file, parent, api.name + " 操作需要在调用点直接调用");
                        if (!Object.hasOwn(properties, key) && !Object.hasOwn(methods, key)
                            && !Object.hasOwn(statics, key) && key !== "create" && (api.handle || key !== "equals"))
                            fail(file, parent, "未知 " + api.name + " 成员 " + key);
                        if (api.handle) checkRngArguments(ts, call, key, fail);
                        editNode = call;
                        edit = {kind: "call", key};
                    }
                } else fail(file, node, api.name + " 需要静态成员或类型标注");
                edits.set(editNode, edit);
                if (target === "roblox") checkRobloxNames(ts, checker, api, edit, editNode, node, fail);
            } else if (enforce && node.text === api.native && parent.name !== node && !ts.isImportSpecifier(parent) && !sym?.declarations?.some(d =>
                !d.getSourceFile().isDeclarationFile && !(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Ambient))) {
                fail(file, node, "共享源码请使用 " + api.name);
            }
        }
        ts.forEachChild(node, visit);
    }
    if (bindings.size || orderBindings.size || (enforce && file.text.includes(api.native))) visit(file);
    return {api, imports, edits, webName, webModule: moduleName + "-web", needsWeb: target === "web" && edits.size > 0};
}

function rotationOrderType(f) {
    return f.createParenthesizedType(f.createUnionTypeNode(["XYZ","XZY","YXZ","YZX","ZXY","ZYX"]
        .map(order => f.createLiteralTypeNode(f.createStringLiteral(order)))));
}

function lowerSpatial(ts, f, target, plan, edit, node, visit) {
    const {kind, key} = edit;
    const native = f.createIdentifier(plan.api.native);
    const web = target === "web" ? f.createIdentifier(plan.webName) : undefined;
    const {properties, methods, statics} = plan.api;
    if (kind === "orderType") return rotationOrderType(f);
    if (kind === "type") return native;
    if (kind === "constant") return f.createPropertyAccessExpression(target === "web" ? web : native, key);
    const args = node.arguments.map(visit);
    if (target === "web") {
        if (plan.api === frame && ["x", "y", "z"].includes(key)) {
            return f.createElementAccessExpression(f.createPropertyAccessExpression(args[0], "elements"),
                f.createNumericLiteral({x:12, y:13, z:14}[key]));
        }
        if (plan.api !== frame && ["x", "y", "z", "r", "g", "b"].includes(key)) return f.createPropertyAccessExpression(args[0], properties[key]);
        return f.createCallExpression(f.createPropertyAccessExpression(web, key), undefined, args);
    }
    if (key === "create") return f.createNewExpression(native, undefined, args);
    if (key === "equals") return f.createParenthesizedExpression(f.createStrictEquality(args[0], args[1]));
    if (key === "fromAxis" || key === "fromNormalId") {
        const enumeration = key === "fromAxis" ? "Axis" : "NormalId";
        const group = f.createPropertyAccessExpression(f.createIdentifier("Enum"), enumeration);
        const item = ts.isStringLiteral(args[0]) ? f.createPropertyAccessExpression(group, args[0].text)
            : f.createElementAccessExpression(group, args[0]);
        return f.createCallExpression(f.createPropertyAccessExpression(native, "From" + enumeration), undefined, [item]);
    }
    if (Object.hasOwn(statics, key)) {
        if (key === "fromEulerAngles" && args.length === 4) {
            const group = f.createPropertyAccessExpression(f.createIdentifier("Enum"), "RotationOrder");
            const order = args[3];
            // 可选参数只求值一次；undefined 等价于默认的 XYZ。
            args[3] = ts.isStringLiteral(order) ? f.createPropertyAccessExpression(group, order.text)
                : f.createElementAccessExpression(group, f.createBinaryExpression(order, ts.SyntaxKind.QuestionQuestionToken, f.createStringLiteral("XYZ")));
        }
        return f.createCallExpression(f.createPropertyAccessExpression(native, statics[key]), undefined, args);
    }
    if (Object.hasOwn(properties, key)) return f.createPropertyAccessExpression(args[0], properties[key]);
    let receiver = args[0];
    if (plan.api === vector2 && key === "fuzzyEq") {
        // Studio 提供此方法，但 @rbxts/types 1.0.963 漏了声明；仅补擦除的调用签名。
        const params = [f.createParameterDeclaration(undefined, undefined, "other", undefined, f.createTypeReferenceNode("Vector2")),
            f.createParameterDeclaration(undefined, undefined, "epsilon", f.createToken(ts.SyntaxKind.QuestionToken),
                f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword))];
        const method = f.createMethodSignature(undefined, "FuzzyEq", undefined, undefined, params,
            f.createKeywordTypeNode(ts.SyntaxKind.BooleanKeyword));
        const type = f.createIntersectionTypeNode([f.createTypeReferenceNode("Vector2"), f.createTypeLiteralNode([method])]);
        receiver = f.createParenthesizedExpression(f.createAsExpression(receiver, type));
    }
    const call = f.createCallExpression(f.createPropertyAccessExpression(receiver, methods[key]), undefined, args.slice(1));
    if (!Object.hasOwn(tuples, key)) return call;
    if (directlyConsumesTuple(ts, node)) return call;
    // 将会逃逸出表达式的 Lua 多返回值封装成公开 TS 二元组/数组。
    const types = Array.from({length: tuples[key]}, (_, i) => key === "toAxisAngle" && i === 0
        ? f.createTypeReferenceNode("Vector3") : f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword));
    return f.createParenthesizedExpression(f.createAsExpression(f.createArrayLiteralExpression([f.createSpreadElement(call)]), f.createTupleTypeNode(types)));
}

module.exports = {apis, inspectSpatial, lowerSpatial, rotationOrderType, assertRobloxName, checkRobloxNames, checkRngArguments};
