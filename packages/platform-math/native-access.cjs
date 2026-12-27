// 检查作者写下的源码。只有共享目录启用；平台适配器和 transform 产物可直接访问宿主。
const { asyncSyntax } = require("./roblox-compat.cjs");
const coreGlobals = new Map();
function register(names, replacement) {
    for (const name of names.split(" ")) coreGlobals.set(name, replacement);
}
register("math Math MathUtils Infinity NaN isNaN isFinite", "Math");
register("Vector2", "Vec2");
register("vector Vector3", "Vec3");
register("CFrame Matrix4", "CFrame");
register("Color3", "Color3");
register("Random", "Rng");
register("utf8 TextEncoder TextDecoder", "Utf8");
register("JSON", "Json");
register("console print warn", "Log");
register("tick", "Clock");
const asyncHost = "异步宿主适配层";
register("Promise PromiseLike PromiseConstructor task coroutine spawn delay wait", asyncHost);
register("Bone", "Bone");
register("Skeleton", "Skeleton");
register("buffer Buffer DataView ArrayBuffer SharedArrayBuffer ArrayBufferLike ArrayBufferView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array", "Buffer");
for (const name of [...coreGlobals.keys()]) {
    if (coreGlobals.get(name) === "Buffer" && /^[A-Z]/.test(name)) coreGlobals.set(name + "Constructor", "Buffer");
}
const coreThree = new Map([["Vector2", "Vec2"], ["Vector3", "Vec3"], ["Matrix4", "CFrame"], ["MathUtils", "Math"], ["Color", "Color3"], ["Bone", "Bone"], ["Skeleton", "Skeleton"]]);
const hostNames = new Set(["globalThis", "window", "self", "global", "_G"]);
const hostReferences = new RegExp("\\b(?:" + [...hostNames, "debug", "HttpService", "profilebegin", "profileend", "JSONEncode", "JSONDecode",
    "os", "performance", "Performance", "perf_hooks"].join("|") + ")\\b|\\\\u");
const roundMessage = "共享源码禁用 math.round / Math.round。按取整方向使用 Math.floor(x + 0.5)、Math.floor(x) 或 Math.ceil(x)。向零截断用 Math.modf(x)[0]，Web 宿主可用 Math.trunc(x)。";
const numberMath = new Set(["NaN", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "isFinite", "isNaN"]);
const backend = /^@clock-p\/(?:buffer\/(?:web|web-host|utf8-web|roblox)|platform-math\/(?:web|vec[23]-web|cframe-web|color3-web|rng-web|roblox))(?:\.(?:d\.)?[cm]?[jt]s)?$/;

function checkNativeAccess(ts, checker, file, fail, extension = {}) {
    const globals = extension.globals ? new Map([...coreGlobals, ...extension.globals]) : coreGlobals;
    const three = extension.three ? new Map([...coreThree, ...extension.three]) : coreThree;
    function reject(node, native, replacement) {
        fail(file, node, `共享源码请使用公共 ${replacement}，禁止宿主 API 或类型 ${native}`);
    }
    function symbol(id) {
        if (ts.isExportSpecifier(id.parent)) return checker.getExportSpecifierLocalTargetSymbol(id.parent);
        return ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
            ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    }
    function local(sym) {
        return sym?.declarations?.some(d => ts.isImportSpecifier(d) || ts.isNamespaceImport(d)
            || ts.isImportClause(d) || ts.isImportEqualsDeclaration(d)
            || (!d.getSourceFile().isDeclarationFile && !(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Ambient))
            || (d.getSourceFile() === file && ts.isExternalModule(file)
                && !ts.findAncestor(d, ts.isGlobalScopeAugmentation)));
    }
    function moduleGroup(name, at) {
        if (typeof name !== "string") return;
        if (/^@clock-p\/runtime\/profiler-web(?:\.(?:d\.)?[cm]?[jt]s)?$/.test(name))
            reject(at, name, "Profiler");
        if (name === "@rbxts/services") return "services";
        if (/^@clock-p\/skeleton\/(?:web|web-host|roblox)(?:\.(?:d\.)?[cm]?[jt]s)?$/.test(name))
            reject(at, name, "Bone / Skeleton");
        if (name === "node:perf_hooks" || name === "perf_hooks") return "node:perf_hooks";
        const replacement = extension.backend?.(name);
        if (replacement) reject(at, name, replacement);
        if (backend.test(name)) {
            const replacement = name.includes("buffer/utf8") ? "Utf8"
                : name.includes("buffer/") ? "Buffer"
                : name.includes("rng-web") ? "Rng"
                : "Math / Vec2 / Vec3 / CFrame / Color3";
            reject(at, name, replacement);
        }
        if (name === "buffer" || name === "node:buffer") return "node:buffer";
        if (name === "util" || name === "node:util") return "node:util";
        if (name === "three" || name.startsWith("three/")) {
            const leaf = name.split("/").pop().replace(/\.js$/, "");
            if (three.has(leaf)) reject(at, name, three.get(leaf));
            return "three";
        }
    }
    function mergeGroups(first, second) {
        if (!first) return second;
        if (!second || first === second) return first;
        return new Set([...(first instanceof Set ? first : [first]), ...(second instanceof Set ? second : [second])]);
    }
    function checkMember(group, name, at) {
        if (!group) return;
        if (group instanceof Set) {
            for (const part of group) checkMember(part, name, at);
            return;
        }
        if (group === "HttpService" && (name === undefined || name === "JSONEncode" || name === "JSONDecode"))
            reject(at, "HttpService." + (name ?? "[]"), "Json");
        if (group === "debug" && (name === undefined || name === "profilebegin" || name === "profileend"))
            reject(at, "debug." + (name ?? "[]"), "Profiler");
        if ((group === "os" && (name === undefined || name === "clock"))
            || (group === "performance" && (name === undefined || name === "now"))
            || ((group === "node:perf_hooks" || group === "global") && name === undefined))
            reject(at, group + "." + (name ?? "[]"), "Clock");
        if (name === undefined) return;
        if ((group === "math" || group === "Math") && name === "round") fail(file, at, roundMessage);
        const replacement = group === "global" ? globals.get(name)
            : group === "three" ? three.get(name)
            : group === "Number" && numberMath.has(name) ? "Math"
            : group === "Enum" && name === "RotationOrder" ? "RotationOrder"
            : group === "node:buffer" && (name === "Buffer" || name === "SlowBuffer") ? "Buffer"
            : group === "node:util" && (name === "TextEncoder" || name === "TextDecoder") ? "Utf8" : undefined;
        if (replacement) reject(at, name, replacement);
    }
    function staticKey(n) {
        if (!n) return;
        if (ts.isStringLiteralLike(n)) return n.text;
        const type = checker.getTypeAtLocation(n);
        return type.isStringLiteral() ? type.value : undefined;
    }
    function checkKey(group, name, computed, at) {
        if (!group) return;
        if (!computed) return checkMember(group, name, at);
        const type = checker.getTypeAtLocation(computed);
        for (const key of type.isUnion() ? type.types : [type])
            checkMember(group, key.isStringLiteral() ? key.value : undefined, at);
    }
    function memberGroup(group, key) {
        if (group instanceof Set) {
            let result;
            for (const part of group) result = mergeGroups(result, memberGroup(part, key));
            return result;
        }
        if (group === "global") return hostGroup(key);
        if (group === "Performance" && key === "prototype") return "performance";
        if (group === "node:perf_hooks") {
            if (key === "performance") return "performance";
            if (key === "Performance") return "Performance";
            if (key === "default") return group;
        }
        if (group === "services" && key === "HttpService") return "HttpService";
    }
    function accessedGroup(group, name, computed) {
        if (!group || name !== undefined || !computed) return memberGroup(group, name);
        const type = checker.getTypeAtLocation(computed);
        let found;
        for (const key of type.isUnion() ? type.types : [type])
            if (key.isStringLiteral()) found = mergeGroups(found, memberGroup(group, key.value));
        return found;
    }
    function hostGroup(name) {
        if (hostNames.has(name)) return "global";
        if (["Number", "Enum", "math", "Math", "debug", "game", "os", "performance", "Performance"].includes(name)) return name;
        if (name === "THREE") return "three";
    }
    // noLib 下未绑定的显式 HttpService 注解保存在 aliasSymbol，完整 Program 按声明来源判别。
    const restrictedTypes = new Map();
    function restrictedType(type, at = file) {
        const name = type?.aliasSymbol?.name;
        if (name === "HttpService" && !type.aliasSymbol.declarations?.length) {
            // 未加载的业务包也会产生同名 error type，调用处可见的 import/type 绑定仍属于作者。
            if (!checker.resolveName(name, at, ts.SymbolFlags.Type, false)?.declarations?.length)
                return name;
            return;
        }
        if (!type || restrictedTypes.has(type)) return restrictedTypes.get(type);
        restrictedTypes.set(type, undefined);
        const group = resolveRestrictedType(type);
        restrictedTypes.set(type, group);
        return group;
    }
    function fromRobloxTypes(declaration) {
        return /\/@rbxts\/types\/include\//.test(declaration.getSourceFile().fileName.replaceAll("\\", "/"));
    }
    function resolveRestrictedType(type) {
        if (type.isUnionOrIntersection()) {
            let group;
            for (const part of type.types) group = mergeGroups(group, restrictedType(part));
            if (group) return group;
        } else if (type.isTypeParameter()) return restrictedType(checker.getBaseConstraintOfType(type));
        const sym = type.getSymbol();
        if (["HttpService", "debug", "os"].includes(sym?.name) && sym.declarations?.some(fromRobloxTypes)) return sym.name;
        if (sym?.name === "Performance" && sym.declarations?.some(d =>
            /\/(?:typescript\/lib\/lib\.(?:dom|webworker)|@types\/node\/perf_hooks)\.d\.ts$/.test(d.getSourceFile().fileName.replaceAll("\\", "/"))))
            return "performance";
        if (type.flags & ts.TypeFlags.Object) {
            for (const key of ["JSONEncode", "JSONDecode"]) {
                if (type.getProperty(key)?.declarations?.some(d => d.parent.name?.text === "HttpService" && fromRobloxTypes(d)))
                    return "HttpService";
            }
        }
    }
    function childSource(source, key, seen = new Set()) {
        if (!source || key === undefined || seen.has(source)) return;
        seen.add(source);
        if (ts.isIdentifier(source)) return childSource(symbol(source)?.valueDeclaration?.initializer, key, seen);
        if (ts.isParenthesizedExpression(source) || ts.isAsExpression(source) || ts.isSatisfiesExpression(source))
            return childSource(source.expression, key, seen);
        if (ts.isArrayLiteralExpression(source)) return source.elements[key];
        if (ts.isObjectLiteralExpression(source)) {
            const p = source.properties.find(p => (p.name?.text ?? staticKey(p.name?.expression)) === key);
            if (p && ts.isShorthandPropertyAssignment(p)) return p.name;
            return p?.initializer;
        }
    }
    function bindingSource(decl) {
        if (!ts.isBindingElement(decl)) return decl.initializer;
        const pattern = decl.parent;
        const key = ts.isArrayBindingPattern(pattern) ? pattern.elements.indexOf(decl)
            : (decl.propertyName ?? decl.name).text ?? staticKey(decl.propertyName?.expression);
        return childSource(bindingSource(pattern.parent), key);
    }
    const namespaceCache = new Map();
    const receiverCache = new Map();
    const assignedGroups = new Map();
    const hasHostMembers = hostReferences.test(file.text);
    const writesBySymbol = hasHostMembers ? new Map() : undefined;
    let cachedWriteCount = 0;
    function reachingWrites(start, sym, decl) {
        // noLib 对未标注的 let 常只给出 any。每条可达路径在第一次碰到该绑定的写点时停止。
        let byFlow = writesBySymbol.get(sym);
        const known = byFlow?.get(start);
        if (known) return known;
        const writes = new Set(), visited = new Set();
        const pending = [start];
        while (pending.length) {
            const flow = pending.pop();
            if (visited.has(flow) || flow.flags & ts.FlowFlags.Unreachable) continue;
            visited.add(flow);
            const prior = byFlow?.get(flow);
            if (prior) {
                if (!pending.length && !writes.size) {
                    byFlow.set(start, prior);
                    return prior;
                }
                for (const write of prior) writes.add(write);
                continue;
            }
            if (flow.flags & ts.FlowFlags.Assignment) {
                const target = flow.node;
                if (target === decl || (ts.isIdentifier(target) && symbol(target) === sym)) {
                    writes.add(target);
                    continue;
                }
            }
            const before = flow.antecedent;
            if (!before) writes.add(decl);
            else if (Array.isArray(before)) {
                for (const branch of before) pending.push(branch);
            } else pending.push(before);
        }
        // 只缓存已查完的起点。连续分支的写点集合可能逐渐变大，按文件长度限制缓存的写点引用总数。
        if (cachedWriteCount + writes.size > file.text.length) {
            writesBySymbol.clear();
            byFlow = undefined;
            cachedWriteCount = 0;
        }
        if (!byFlow) {
            byFlow = new WeakMap();
            writesBySymbol.set(sym, byFlow);
        }
        cachedWriteCount += writes.size;
        byFlow.set(start, writes);
        return writes;
    }
    function writtenGroup(write) {
        if (assignedGroups.has(write)) return assignedGroups.get(write);
        const parent = write.parent;
        if (ts.isBinaryExpression(parent) && parent.left === write && !ts.isAssignmentTarget(parent)
            && (parent.operatorToken.kind === ts.SyntaxKind.EqualsToken || ts.isLogicalOrCoalescingAssignmentOperator(parent.operatorToken.kind)))
            return groupOf(parent.right);
        const assignment = ts.findAncestor(parent, n => {
            if (ts.isStatement(n) || ts.isFunctionLike(n)) return "quit";
            return ts.isDestructuringAssignment(n) && !ts.isAssignmentTarget(n) && write.end <= n.left.end;
        });
        if (assignment) {
            // 循环回边可先访问读点，再访问该写点的源码。按需解析解构来源。
            assignedGroups.set(write, undefined);
            checkAssignmentPattern(assignment.left, undefined, 0, groupOf(assignment.right), assignment.right);
            return assignedGroups.get(write);
        }
        return restrictedType(checker.getTypeAtLocation(write), write);
    }
    function groupOf(n) {
        if (!n) return;
        if (receiverCache.has(n)) return receiverCache.get(n);
        receiverCache.set(n, undefined);
        const group = resolveGroup(n);
        receiverCache.set(n, group);
        return group;
    }
    function resolveGroup(n) {
        if (ts.isConditionalExpression(n)) {
            const condition = ts.skipOuterExpressions(n.condition);
            if (condition.kind === ts.SyntaxKind.TrueKeyword) return groupOf(n.whenTrue);
            if (condition.kind === ts.SyntaxKind.FalseKeyword) return groupOf(n.whenFalse);
            return mergeGroups(groupOf(n.whenTrue), groupOf(n.whenFalse));
        }
        if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) return groupOf(n.expression) ?? indexedGroup(n.type);
        if (ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n)
            || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) return groupOf(n.expression);
        if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (n.expression.text === "require" && !local(symbol(n.expression))))) return moduleGroup(n.arguments[0]?.text, n);
        if (ts.isCallExpression(n)) {
            const method = n.expression;
            if (ts.isPropertyAccessExpression(method) || ts.isElementAccessExpression(method)) {
                const key = method.name?.text ?? staticKey(method.argumentExpression);
                if ((key === "GetService" || key === "FindService") && staticKey(n.arguments[0]) === "HttpService") {
                    const receiver = groupOf(method.expression);
                    if (receiver === "game" || (receiver instanceof Set && receiver.has("game"))) return "HttpService";
                }
            }
            const result = checker.getTypeAtLocation(n);
            const group = restrictedType(result, n);
            if (group || !hasHostMembers || !(result.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return group;
            const declared = checker.getResolvedSignature(n)?.declaration?.type;
            return declared && indexedGroup(declared);
        }
        if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isQualifiedName(n)) {
            const key = n.name?.text ?? n.right?.text ?? staticKey(n.argumentExpression);
            const receiver = n.expression ?? n.left;
            const type = checker.getTypeAtLocation(n);
            const group = accessedGroup(groupOf(receiver), key, n.argumentExpression) ?? restrictedType(type, n);
            if (group) return group;
            const property = n.name ?? n.right;
            const annotation = (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) &&
                (property ? checker.getSymbolAtLocation(property) : key !== undefined && checker.getTypeAtLocation(receiver).getProperty(key))?.valueDeclaration?.type;
            return (annotation && indexedGroup(annotation)) || groupOf(childSource(receiver, key));
        }
        if (!ts.isIdentifier(n)) return restrictedType(checker.getTypeAtLocation(n), n);
        const sym = symbol(n);
        if (!local(sym)) {
            const intrinsic = hostGroup(n.text);
            if (intrinsic || !sym) return intrinsic;
            const annotation = sym.valueDeclaration?.type;
            return restrictedType(checker.getTypeAtLocation(n), n) ?? (annotation && indexedGroup(annotation));
        }
        const decl = sym.declarations[0];
        if (hasHostMembers && n.flowNode && (ts.isParameter(decl) || (ts.isVariableDeclaration(decl) && !(decl.parent.flags & ts.NodeFlags.Const)))) {
            const writes = reachingWrites(n.flowNode, sym, decl);
            if (writes.size && !(writes.size === 1 && writes.has(decl))) {
                let group;
                for (const write of writes) {
                    if (write === decl) {
                        let initial = groupOf(decl.initializer);
                        if (!decl.initializer || ts.isParameter(decl)) {
                            const declared = (decl.type && indexedGroup(decl.type)) ?? restrictedType(checker.getTypeAtLocation(decl), decl);
                            initial = mergeGroups(initial, declared);
                        }
                        group = mergeGroups(group, initial);
                    } else {
                        group = mergeGroups(group, writtenGroup(write));
                    }
                }
                return group;
            }
        }
        if (namespaceCache.has(sym)) return namespaceCache.get(sym);
        namespaceCache.set(sym, undefined);
        let group;
        if (ts.isImportSpecifier(decl))
            group = memberGroup(moduleGroup(decl.parent.parent.parent.moduleSpecifier.text, decl), (decl.propertyName ?? decl.name).text);
        else if (ts.isNamespaceImport(decl) || ts.isImportClause(decl))
            group = moduleGroup((ts.isNamespaceImport(decl) ? decl.parent.parent : decl.parent).moduleSpecifier?.text, decl);
        else if (ts.isImportEqualsDeclaration(decl)) group = moduleGroup(decl.moduleReference.expression?.text, decl);
        else if (ts.isVariableDeclaration(decl)) group = groupOf(decl.initializer);
        else if (ts.isBindingElement(decl)) {
            const key = ts.isArrayBindingPattern(decl.parent) ? decl.parent.elements.indexOf(decl)
                : (decl.propertyName ?? decl.name).text ?? staticKey(decl.propertyName?.expression);
            group = memberGroup(groupOf(bindingSource(decl.parent.parent)), key) ?? groupOf(bindingSource(decl));
            const annotation = checker.getTypeAtLocation(decl.parent).getProperty(String(key))?.valueDeclaration?.type
                ?? (ts.isArrayBindingPattern(decl.parent) && decl.parent.parent.type?.elements?.[key]);
            if (!group && annotation) group = indexedGroup(annotation);
        }
        const type = checker.getTypeAtLocation(n);
        group ??= restrictedType(type, n);
        if (!group && decl.type && (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter))) group = indexedGroup(decl.type);
        namespaceCache.set(sym, group);
        return group;
    }
    // 按值类型的声明来源判断；同名业务字段与宿主对象上的 Part.CFrame 合法。
    const storageTypes = new Map([["Vec2", "Vec2"], ["Vec3", "Vec3"], ["CFrame", "CFrame"], ["Buffer", "Buffer"], ["BufferVector", "Vec3"], ["Color3", "Color3"], ["Rng", "Rng"]]);
    function typeAPI(type, seen) {
        if (seen.has(type)) return;
        seen.add(type);
        if (type.isUnionOrIntersection()) {
            for (const part of type.types) {
                const api = typeAPI(part, seen);
                if (api) return api;
            }
            return;
        }
        if (type.isTypeParameter()) {
            const constraint = checker.getBaseConstraintOfType(type);
            return constraint && typeAPI(constraint, seen);
        }
        const sym = type.getSymbol();
        const decl = sym?.declarations?.[0];
        if (!decl) return;
        const origin = decl.getSourceFile().fileName.replaceAll("\\", "/");
        const extra = extension.typeAPI?.(ts, decl, origin);
        if (extra) return extra;
        if (/\/(?:packages|@clock-p)\/skeleton\/[^/]+\.d\.ts$/.test(origin)) {
            if (ts.isTypeLiteralNode(decl)) {
                const alias = ts.findAncestor(decl, ts.isTypeAliasDeclaration)?.name.text;
                if (alias === "Bone" || alias === "Skeleton") return alias;
            }
            if (decl.name?.text === "RobloxSkeletonHostShape" || decl.name?.text === "WebSkeleton") return "Skeleton";
        }
        if (ts.isTypeLiteralNode(decl) && /\/(?:platform-math|(?:@clock-p|packages)\/buffer)\/[^/]+\.d\.ts$/.test(origin)) {
            let parent = decl.parent;
            while (parent && !ts.isTypeAliasDeclaration(parent)) parent = parent.parent;
            return storageTypes.get(parent?.name.text);
        }
        if (ts.isInterfaceDeclaration(decl) || ts.isClassDeclaration(decl)) {
            if (/\/(?:typescript\/lib\/lib\.[^/]+|@rbxts\/types\/include\/(?:[^/]+\/)*[^/]+|@types\/node\/(?:[^/]+\/)?buffer[^/]*)\.d\.ts$/.test(origin)
                && globals.has(sym.name)) return globals.get(sym.name);
            if (/\/(?:@types\/)?three\//.test(origin) && three.has(sym.name)) return three.get(sym.name);
        }
    }
    function valueAPI(receiver) {
        const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
        return typeAPI(type, new Set());
    }
    function checkBinding(pattern, group, source) {
        if (!ts.isBindingPattern(pattern)) return;
        group ??= restrictedType(checker.getTypeAtLocation(pattern), pattern);
        for (const [i, e] of pattern.elements.entries()) {
            if (!ts.isBindingElement(e)) continue;
            const name = e.propertyName ?? e.name;
            const key = ts.isArrayBindingPattern(pattern) ? i : name.text ?? staticKey(name.expression);
            if (e.dotDotDotToken) checkMember(group, undefined, e);
            else checkKey(group, key, name.expression, e);
            if (ts.isBindingPattern(e.name)) {
                const child = childSource(source, key);
                const decl = checker.getTypeAtLocation(pattern).getProperty(String(key))?.valueDeclaration;
                checkBinding(e.name, memberGroup(group, key) ?? groupOf(child) ?? (decl?.type && indexedGroup(decl.type)), child);
            }
        }
    }
    function indexedGroup(object, seen = new Set()) {
        object = ts.skipTypeParentheses(object);
        if (seen.has(object)) return;
        seen.add(object);
        if (ts.isUnionTypeNode(object) || ts.isIntersectionTypeNode(object)) {
            let group;
            for (const part of object.types) group = mergeGroups(group, indexedGroup(part, seen));
            return group;
        }
        if (ts.isTypeQueryNode(object)) return groupOf(object.exprName);
        if (ts.isIndexedAccessTypeNode(object)) {
            const key = staticKey(object.indexType);
            const annotation = key && checker.getTypeAtLocation(object.objectType).getProperty(key)?.valueDeclaration?.type;
            return accessedGroup(indexedGroup(object.objectType, seen), key, object.indexType) ?? restrictedType(checker.getTypeAtLocation(object), object)
                ?? (annotation && indexedGroup(annotation, seen));
        }
        if (ts.isImportTypeNode(object)) return importTypeGroup(object);
        if (ts.isTypeReferenceNode(object)) {
            const sym = checker.getSymbolAtLocation(object.typeName);
            if (object.typeName.text === "HttpService" && !sym?.declarations?.length) return "HttpService";
            if (object.typeName.text === "Performance" && !sym?.declarations?.length) return "performance";
            if (ts.isQualifiedName(object.typeName) && groupOf(object.typeName) === "Performance") return "performance";
            const binding = sym?.declarations?.find(ts.isImportSpecifier);
            if (binding && (binding.propertyName ?? binding.name).text === "Performance"
                && moduleGroup(binding.parent.parent.parent.moduleSpecifier.text, binding) === "node:perf_hooks") return "performance";
            const decl = sym?.declarations?.find(ts.isTypeAliasDeclaration);
            if (decl && !seen.has(decl)) {
                seen.add(decl);
                return indexedGroup(decl.type, seen);
            }
            const parameter = sym?.declarations?.find(ts.isTypeParameterDeclaration);
            if (parameter?.constraint) return indexedGroup(parameter.constraint, seen);
        }
        return restrictedType(checker.getTypeAtLocation(object), object);
    }
    function checkAssignmentPattern(pattern, source, firstIndex = 0, group, sourceExpression) {
        if (!ts.isAssignmentPattern(pattern)) return;
        const type = checker.getNonNullableType(source ?? checker.getTypeOfAssignmentPattern(pattern));
        group ??= restrictedType(type, pattern);
        const api = typeAPI(type, new Set());
        if (api) reject(pattern, "解构", api);
        function checkElement(target, key, defaultValue) {
            // TS 5.9 对带默认值的左侧返回默认表达式类型；赋入值仍来自外层字段。
            const hasDefault = ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken;
            const child = hasDefault ? target.left : target;
            if (hasHostMembers && ts.isIdentifier(child) && key !== undefined) {
                const member = type.getProperty(String(key))?.valueDeclaration;
                const memberType = checker.getTypeOfPropertyOfType(type, String(key));
                let from = memberGroup(group, key) ?? groupOf(childSource(sourceExpression, key))
                    ?? restrictedType(memberType, child)
                    ?? (member?.type && indexedGroup(member.type));
                const fallback = hasDefault ? target.right : defaultValue;
                if (fallback && (!memberType || (memberType.isUnion() ? memberType.types : [memberType]).some(t =>
                    t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.Undefined | ts.TypeFlags.Void)))) {
                    from = mergeGroups(from, groupOf(fallback));
                }
                assignedGroups.set(child, from);
            }
            if (!ts.isAssignmentPattern(child)) return;
            const expr = childSource(sourceExpression, key);
            const decl = type.getProperty(String(key))?.valueDeclaration;
            const childGroup = memberGroup(group, key) ?? groupOf(expr) ?? (decl?.type && indexedGroup(decl.type));
            if (!hasDefault && !source) return checkAssignmentPattern(child, undefined, 0, childGroup, expr);
            const member = (key !== undefined && checker.getTypeOfPropertyOfType(type, String(key)))
                || checker.getIndexTypeOfType(type, typeof key === "number" ? ts.IndexKind.Number : ts.IndexKind.String);
            checkAssignmentPattern(child, member, 0, childGroup, expr);
        }
        if (ts.isObjectLiteralExpression(pattern)) {
            for (const property of pattern.properties) {
                const key = property.name?.text ?? staticKey(property.name?.expression);
                checkKey(group, key, property.name?.expression, property);
                if (ts.isPropertyAssignment(property)) checkElement(property.initializer, key);
                else if (ts.isShorthandPropertyAssignment(property)) checkElement(property.name, key, property.objectAssignmentInitializer);
            }
        } else {
            for (const [i, element] of pattern.elements.entries()) {
                if (ts.isSpreadElement(element)) checkAssignmentPattern(element.expression, type, firstIndex + i);
                else checkElement(element, firstIndex + i);
            }
        }
    }
    function importTypeGroup(node) {
        const base = moduleGroup(node.argument.literal?.text, node);
        function qualified(name) {
            if (!name) return base;
            const group = ts.isQualifiedName(name) ? qualified(name.left) : base;
            const member = name.right?.text ?? name.text;
            checkMember(group, member, name);
            return memberGroup(group, member);
        }
        const group = qualified(node.qualifier);
        return !node.isTypeOf && group === "Performance" ? "performance" : group;
    }
    function checkClockExport(group, at) {
        if (group instanceof Set) {
            for (const part of group) checkClockExport(part, at);
        } else if (group === "node:perf_hooks" || group === "performance" || group === "Performance") {
            reject(at, group, "Clock");
        }
    }
    function visit(n) {
        if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.TildeToken)
            fail(file, n, "共享源码禁止 ~，请用 (x ^ 0xffffffff) >>> 0 做 u32 取反");
        if (ts.isBinaryExpression(n)) {
            const op = n.operatorToken;
            if (op.kind === ts.SyntaxKind.GreaterThanGreaterThanToken)
                fail(file, op, "共享源码禁止 >>，请用无符号右移 >>>");
            if (op.kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken)
                fail(file, op, "共享源码禁止 >>=，请用无符号右移赋值 >>>=");
        }
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
            const group = moduleGroup(n.moduleSpecifier?.text, n);
            const names = n.importClause?.namedBindings ?? n.exportClause;
            for (const spec of names?.elements ?? []) {
                const name = (spec.propertyName ?? spec.name).text;
                checkMember(group, name, spec);
                if (group === "node:util" && ts.isExportDeclaration(n) && name === "default")
                    reject(spec, n.moduleSpecifier.text, "Utf8");
                if (ts.isExportDeclaration(n)) {
                    if (!n.moduleSpecifier && globals.get(name) === asyncHost && !local(checker.getExportSpecifierLocalTargetSymbol(spec)))
                        reject(spec, name, asyncHost);
                    const exported = group ? memberGroup(group, name) : groupOf(spec.propertyName ?? spec.name);
                    checkClockExport(exported, spec);
                }
            }
            if (group && group !== "services" && ts.isExportDeclaration(n) && !names?.elements)
                reject(n, n.moduleSpecifier.text, group === "three" ? "Vec2 / Vec3 / CFrame / Color3 / Math"
                    : group === "node:util" ? "Utf8" : group === "node:perf_hooks" ? "Clock" : "Buffer");
            return;
        }
        if (ts.isExportAssignment(n)) checkClockExport(groupOf(n.expression), n);
        if (hasHostMembers && ts.isVariableDeclaration(n) && (ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export)) {
            function checkExportedBinding(name) {
                if (ts.isIdentifier(name)) checkClockExport(groupOf(name), name);
                else for (const element of name.elements) if (ts.isBindingElement(element)) checkExportedBinding(element.name);
            }
            checkExportedBinding(n.name);
        }
        if (ts.isExternalModuleReference(n)) moduleGroup(n.expression.text, n);
        if (ts.isCallExpression(n)) groupOf(n);
        const syntax = asyncSyntax(ts, n);
        if (syntax) fail(file, n, "[roblox-compat] shared code cannot use " + syntax);
        if (ts.isSpreadAssignment(n)) checkMember(groupOf(n.expression), undefined, n);
        if (ts.isImportTypeNode(n)) importTypeGroup(n);
        if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isQualifiedName(n)) {
            const key = n.name?.text ?? n.right?.text ?? staticKey(n.argumentExpression);
            const receiver = n.expression ?? n.left;
            checkKey(groupOf(receiver), key, n.argumentExpression, n);
            if (!ts.isQualifiedName(n)) {
                const api = valueAPI(receiver);
                if (api) reject(n, key ?? "[]", api);
            }
        }
        if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
            || n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
            const left = checker.getTypeAtLocation(n.left);
            const right = checker.getTypeAtLocation(n.right);
            if (!((left.flags | right.flags) & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) {
                const api = [left, right].map(type => typeAPI(checker.getNonNullableType(type), new Set()))
                    .find(value => ["Vec2", "Vec3", "CFrame", "Color3"].includes(value));
                if (api) fail(file, n, "空间值比较请使用 " + api + ".equals");
            }
        }
        if (ts.isIndexedAccessTypeNode(n)) {
            const key = n.indexType.literal?.text;
            const group = indexedGroup(n.objectType);
            checkKey(group, key, n.indexType, n);
            const api = valueAPI(n.objectType);
            if (api) reject(n, key ?? "[]", api);
        }
        if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
            if (ts.isBindingPattern(n.name))
                checkBinding(n.name, groupOf(n.initializer) ?? (n.type && indexedGroup(n.type)), n.initializer);
        }
        if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) {
            const api = valueAPI(n);
            if (api) reject(n, "解构", api);
        }
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            if (ts.isAssignmentPattern(n.left)) checkAssignmentPattern(n.left, undefined, 0, groupOf(n.right), n.right);
        }
        if (ts.isForOfStatement(n)) checkAssignmentPattern(n.initializer);
        if (ts.isIdentifier(n) && globals.has(n.text)) {
            const p = n.parent;
            if ((p.name === n && !ts.isShorthandPropertyAssignment(p)) || p.propertyName === n
                || (ts.isQualifiedName(p) && p.right === n) || ts.isImportTypeNode(p)) return;
            const sym = symbol(n);
            const replacement = globals.get(n.text);
            if (!local(sym) || (replacement === asyncHost && (sym.flags & ts.SymbolFlags.Alias) &&
                checker.getTypeOnlyAliasDeclaration(sym) && ts.isExpressionNode(n)))
                reject(n, n.text, replacement);
        }
        ts.forEachChild(n, visit);
    }
    // 三斜线引用由解析器存放在 SourceFile 上，不在 forEachChild 的语法树中。
    for (const ref of file.typeReferenceDirectives) moduleGroup(ref.fileName, { getStart: () => ref.pos });
    visit(file);
}
module.exports = { checkNativeAccess, roundMessage };
