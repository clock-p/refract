"use strict";

const globals = new Set(("Date RegExp BigInt Symbol Proxy Reflect WeakRef FinalizationRegistry arguments globalThis " +
    "window self global _G eval Function Promise PromiseLike PromiseConstructor " +
    "setTimeout clearTimeout setInterval clearInterval queueMicrotask fetch URL URLSearchParams Intl document navigator " +
    "location localStorage sessionStorage requestAnimationFrame cancelAnimationFrame HTMLElement Element EventTarget " +
    "WebSocket Worker crypto structuredClone atob btoa process").split(" "));
const mutations = new Set(["set", "add", "clear", "delete"]);
const facadeMembers = ["size", "get", "has", "forEach", ...mutations];
const memberNames = new Set(["prototype", "length", "size", "apply", "call", "bind", ...mutations]);
const builtinConstructors = new Set("Object Function Boolean Number String Array Map ReadonlyMap Set ReadonlySet WeakMap WeakSet Promise Error".split(" "));
const promiseTypes = new Set(["Promise", "PromiseLike", "PromiseConstructor"]);
const functionMembers = new Set(["apply", "call", "bind"]);
const builtinTypes = new Set(["Map", "Set", "ReadonlyMap", "ReadonlySet", "Array", "ReadonlyArray", "Promise", "PromiseLike", "PromiseConstructor", "String", "Function"]);
const compatLib = "/__clockp_roblox_compat__.d.ts";
// Only the types required for single-file inference. Never add DOM or load the consumer's project.
const declarations = `
interface Function {}
interface Array<T> extends ReadonlyArray<T> { [n:number]:T; }
interface ArrayConstructor { new<T>(...args:T[]):T[]; isArray(x:unknown):x is unknown[]; }
declare const Array:ArrayConstructor;
interface ReadonlyArray<T> { readonly length:number; readonly [n:number]:T;
    slice(start?:number,end?:number):T[]; filter(f:(v:T)=>unknown):T[]; map<U>(f:(v:T)=>U):U[]; }
interface String { readonly length:number; }
declare function String(x?: unknown):string;
interface ReadonlyMap<K,V> { get(key:K):V|undefined; has(key:K):boolean; readonly size:number; }
interface Map<K,V> extends ReadonlyMap<K,V> { set(key:K,value:V):this; delete(key:K):boolean; clear():void; }
interface ReadonlySet<T> { has(value:T):boolean; readonly size:number; }
interface Set<T> extends ReadonlySet<T> { add(value:T):this; delete(value:T):boolean; clear():void; }
declare const Map:{ new<K,V>(entries?:readonly (readonly [K,V])[]):Map<K,V> };
declare const Set:{ new<T>(values?:readonly T[]):Set<T> };
`;

// Read-only length is legal without type information. Allocate the single-file builtins
// only if resolving a container/function receiver can actually change the decision.
function needsCompatTypes(ts, file) {
    if (/\b(?:size|Function)\b|\\/.test(file.text) ||
        file.text.includes("@clock-p/runtime/containers")) return true;
    if (!file.text.includes("length")) return false;
    function findWrite(n) {
        if ((ts.isPropertyAccessExpression(n) && n.name.text === "length" ||
            ts.isElementAccessExpression(n)) &&
            (ts.isAssignmentTarget(n) || ts.isDeleteExpression(n.parent))) return true;
        return ts.forEachChild(n, findWrite);
    }
    return !!findWrite(file);
}

// 两端都要求共享业务同步执行。由现有作者源码遍历调用，宿主文件不进入此门禁。
function asyncSyntax(ts, n) {
    const K = ts.SyntaxKind;
    switch (n.kind) {
    case K.AsyncKeyword: return "async";
    case K.AwaitExpression: return "await";
    case K.ForOfStatement: if (n.awaitModifier) return "for await"; break;
    case K.VariableDeclarationList:
        if ((n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing) return "await using";
        break;
    case K.CallExpression: if (n.expression.kind === K.ImportKeyword) return "dynamic import() returns a Promise"; break;
    }
}

function hostSymbol(sym) {
    return !sym?.declarations?.length || sym.declarations.every(d => {
        const file = d.getSourceFile();
        return file.fileName === compatLib || file.hasNoDefaultLib ||
            /[/\\]node_modules[/\\](?:typescript[/\\]lib[/\\]lib\.|@rbxts[/\\](?:types|compiler-types)[/\\])/.test(file.fileName);
    });
}

function hasContextualDestination(ts, node, parent) {
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.arguments?.includes(node);
    if (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyDeclaration(parent))
        return parent.type && parent.initializer === node;
    if (ts.isArrowFunction(parent)) return parent.body === node;
    if (ts.isConditionalExpression(parent)) return node === parent.whenTrue || node === parent.whenFalse;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node;
    if (ts.isPropertyAssignment(parent)) return parent.initializer === node;
    return ts.isReturnStatement(parent) || ts.isArrayLiteralExpression(parent) || ts.isShorthandPropertyAssignment(parent) && parent.name === node;
}

// A satisfies clause supplies a contextual type to its literal's children, but the
// literal keeps its inferred type. An outer destination can still erase that type.
function satisfiesKeepsType(ts, checker, node) {
    let child = node;
    for (let parent = node.parent; parent; parent = child.parent) {
        if (ts.isSatisfiesExpression(parent)) {
            const outside = checker.getContextualType(parent);
            if (!outside || checker.isTypeAssignableTo(checker.getNonNullableType(outside), checker.getTypeAtLocation(parent)))
                return true;
        } else if (ts.isReturnStatement(parent)) {
            child = ts.getContainingFunction(parent);
            if (!child || child.type) return false;
            continue;
        } else if (!(ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) ||
            ts.isObjectLiteralExpression(parent) || ts.isShorthandPropertyAssignment(parent) ||
            ts.isPropertyAssignment(parent) || ts.isConditionalExpression(parent) ||
            ts.isArrowFunction(parent) && parent.body === child && !parent.type)) {
            return false;
        }
        child = parent;
    }
    return false;
}

function createCompatVisitor(ts, checker, file, fail, singleFile = false, allowPrivateImport) {
    const K = ts.SyntaxKind;
    function reject(node, message) { fail(file, node, "[roblox-compat] " + message); }
    const pragma = file.commentDirectives?.[0]?.range ?? file.pragmas?.get("ts-nocheck")?.range;
    if (pragma) reject({getStart: () => pragma.pos}, "TypeScript suppression directive");
    if (file.parseDiagnostics?.length) {
        const d = file.parseDiagnostics[0];
        reject({getStart: () => d.start}, ts.flattenDiagnosticMessageText(d.messageText, " "));
    }

    const publicImports = new Set();
    for (const statement of file.statements) {
        if (statement.moduleSpecifier?.text !== "@clock-p/runtime/containers") continue;
        if (ts.isExportDeclaration(statement)) reject(statement, "Counted constructors cannot be re-exported");
        if (!ts.isImportDeclaration(statement)) continue;
        const names = statement.importClause?.namedBindings;
        if (!names || !ts.isNamedImports(names) || statement.importClause.name) reject(statement, "use named Counted imports");
        for (const spec of names.elements) publicImports.add(checker.getSymbolAtLocation(spec.name));
    }
    const checkCounted = !singleFile || publicImports.size > 0;
    const typeKinds = new Map();
    function typeKind(type) {
        if (!type || typeKinds.has(type)) return typeKinds.get(type);
        typeKinds.set(type, undefined);
        let kind;
        if (type.flags & ts.TypeFlags.StringLike) kind = "String";
        else if (checker.isArrayType(type) || checker.isTupleType(type)) kind = "Array";
        else if (type.isUnion()) {
            const parts = type.types.filter(t => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
            const kinds = parts.map(typeKind);
            if (kinds.length && kinds.every(k => k === kinds[0])) kind = kinds[0];
            else if (kinds.length && kinds.every(k => k === "Map" || k === "Set")) kind = "Map";
        } else if (type.isTypeParameter()) kind = typeKind(checker.getBaseConstraintOfType(type));
        else {
            const sym = type.symbol;
            const name = sym?.getName();
            if (name && builtinTypes.has(name) && hostSymbol(sym)) kind = name.replace(/^Readonly/, "");
            else if ((name === "CountedMap" || name === "CountedSet") && sym.declarations?.some(d =>
                /\/(?:packages|@clock-p)\/runtime\/containers\.d\.ts$/.test(d.getSourceFile().fileName.replaceAll("\\", "/"))))
                kind = name;
            else if (type.getCallSignatures().length) kind = "Function";
        }
        typeKinds.set(type, kind);
        return kind;
    }
    function globalId(n, name) {
        return ts.isIdentifier(n) && n.text === name && hostSymbol(checker.getSymbolAtLocation(n));
    }
    function kindOf(n) {
        return typeKind(checker.getTypeAtLocation(n));
    }
    function usesPromise(type) {
        if (type.isUnionOrIntersection()) return type.types.some(usesPromise);
        return promiseTypes.has(typeKind(type));
    }
    function written(n) {
        return ts.isAssignmentTarget(n) || ts.isDeleteExpression(n.parent);
    }
    function countedType(type) {
        const kind = type && typeKind(checker.getNonNullableType(type));
        return kind === "CountedMap" || kind === "CountedSet";
    }
    function erasesFacade(target) {
        if (!target) return false;
        target = checker.getNonNullableType(target);
        return !countedType(target) && facadeMembers.some(name => checker.getPropertyOfType(target, name));
    }
    function checkCountedValue(node, parent) {
        if (ts.isAssertionExpression(node) && countedType(checker.getTypeFromTypeNode(node.type)) &&
            !countedType(checker.getTypeAtLocation(node.expression)))
            reject(node, "cannot assert an unregistered value to a Counted container");
        const assertion = ts.isAssertionExpression(parent) && parent.expression === node;
        if ((assertion || hasContextualDestination(ts, node, parent)) && countedType(checker.getTypeAtLocation(node))) {
            const target = assertion ? checker.getTypeFromTypeNode(parent.type) : checker.getContextualType(node);
            if (assertion ? !countedType(target) : erasesFacade(target) && !satisfiesKeepsType(ts, checker, node))
                reject(node, "cannot widen a Counted container and lose its count or table operations");
        }
    }
    function checkMember(node, receiver, name, computed, call) {
        if (name === "forEach" && call && checkCounted && node.parent.arguments.length && countedType(checker.getTypeAtLocation(receiver))) {
            const callback = node.parent.arguments[0];
            for (const signature of checker.getTypeAtLocation(callback).getCallSignatures()) {
                const self = signature.getParameters()[2];
                if (self && erasesFacade(checker.getTypeOfSymbolAtLocation(self, callback)))
                    reject(callback, "cannot widen a Counted forEach receiver");
            }
        }
        if (name === "prototype") reject(node, ".prototype");
        if (computed && checkCounted && ["CountedMap", "CountedSet"].includes(kindOf(receiver)) &&
            (!ts.isStringLiteralLike(node.argumentExpression) || !["get", "has", "forEach"].includes(name) ||
                !call || ts.isOptionalChain(node) || ts.isOptionalChain(node.parent)))
            reject(node, "unsupported indexed Counted container access");
        if (name !== undefined && !memberNames.has(name)) return;
        if (name === "length" && !written(node)) return;
        if (mutations.has(name) && !checkCounted) return;
        if (name === undefined && !checkCounted) return;
        const kind = kindOf(receiver);
        if (kind === "Function" && functionMembers.has(name)) reject(node, "Function." + name);
        if (name === "size" && (kind === "Map" || kind === "Set")) reject(node, "native Map/Set.size; use CountedMap/CountedSet");
        if (name === "size" && (kind === "String" || kind === "Array" && call)) reject(node, kind + ".size; use .length");
        if (name === "length" && (kind === "Array" || kind === "String")) reject(node, "write to " + kind + ".length");
        if (kind === "CountedMap" || kind === "CountedSet") {
            if (computed || ts.isOptionalChain(node) || call && ts.isOptionalChain(node.parent) ||
                name === "size" && (written(node) || call) || mutations.has(name) && !call)
                reject(node, "unsupported Counted container access");
        }
    }

    function checkChain(node) {
        let child = node, p = node.parent, parens = false;
        if (node.expression?.kind === K.SuperKeyword || ts.isNewExpression(node.expression) && !node.expression.arguments)
            reject(node, "unsupported optional chain root");
        while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) ||
            ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p))) {
            parens ||= ts.isParenthesizedExpression(p);
            child = p; p = p.parent;
        }
        if (!p) return;
        const continued = (ts.isAccessExpression(p) || ts.isCallExpression(p)) && p.expression === child;
        if (continued && (parens || ts.isCallExpression(node)) || ts.isAssignmentTarget(child) ||
            (ts.isDeleteExpression(p) || ts.isNewExpression(p)) && p.expression === child ||
            ts.isTaggedTemplateExpression(p) && p.tag === child)
            reject(node, "unsupported optional chain continuation or target");
    }
    function checkArguments(n) {
        if (!n.arguments?.length) return;
        for (let i=0; i<n.arguments.length-1; i++) {
            if (ts.isSpreadElement(n.arguments[i])) reject(n, "spread must be last");
        }
    }
    const collisions = new WeakMap();
    function mayCollide(method) {
        const owner = method.parent;
        if (owner.heritageClauses?.some(c => c.token === K.ExtendsKeyword)) return true;
        let names = collisions.get(owner);
        if (!names) {
            names = [new Set(), new Set()];
            for (const member of owner.members) {
                if (member.name) names[Number(ts.hasStaticModifier(member))].add(member.name.text);
            }
            collisions.set(owner, names);
        }
        return names[Number(!ts.hasStaticModifier(method))].has(method.name.text);
    }
    function inspect(n) {
        const p = n.parent;
        // 完整 Program 可辨认从宿主声明导入的别名、返回值和字段；Vite 仅检查作者写下的引用。
        if (!singleFile && (ts.isTypeReferenceNode(n) || ts.isCallExpression(n) || ts.isNewExpression(n) ||
            ts.isAccessExpression(n) || ts.isIdentifier(n) && ts.isExpressionNode(n)) &&
            usesPromise(checker.getTypeAtLocation(n)))
            reject(n, "shared code cannot use a host Promise or PromiseLike");
        if (checkCounted && p) checkCountedValue(n, p);
        switch (n.kind) {
        case K.AnyKeyword: case K.ForInStatement: case K.LabeledStatement: case K.DebuggerStatement: case K.WithStatement:
        case K.PrivateIdentifier: case K.TypeOfExpression: case K.RegularExpressionLiteral: case K.BigIntLiteral:
        case K.GetAccessor: case K.SetAccessor: case K.AccessorKeyword:
            reject(n, K[n.kind]); break;
        case K.NullKeyword: if (!ts.isLiteralTypeNode(p)) reject(n, "null literal"); break;
        case K.VariableDeclarationList: if (!(n.flags & ts.NodeFlags.BlockScoped)) reject(n, "var"); break;
        case K.BinaryExpression:
            if (n.operatorToken.kind === K.EqualsEqualsToken || n.operatorToken.kind === K.ExclamationEqualsToken) reject(n, "loose equality");
            if (n.operatorToken.kind === K.InstanceOfKeyword) {
                const type = checker.getTypeAtLocation(n.right);
                if (hostSymbol(type.symbol) && (type.getConstructSignatures().length || ts.isIdentifier(n.right) &&
                    builtinConstructors.has(n.right.text) && globalId(n.right,n.right.text)) ||
                    !type.getConstructSignatures().length && !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)))
                    reject(n, "instanceof needs a class");
            }
            break;
        case K.PrefixUnaryExpression: if (n.operator === K.PlusToken) reject(n, "unary +"); break;
        case K.FunctionExpression: if (n.name) reject(n, "named function expression");
            // fall through
        case K.FunctionDeclaration: case K.MethodDeclaration:
            if (ts.isMethodDeclaration(n) && ts.isClassLike(p) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && mayCollide(n)) {
                const owner = p.symbol ?? checker.getSymbolAtLocation(p.name ?? p);
                if (owner) {
                    const other = ts.hasStaticModifier(n) ? checker.getDeclaredTypeOfSymbol(owner) : checker.getTypeOfSymbolAtLocation(owner,p);
                    if (other.getProperty(n.name.text)) reject(n, "instance/static method collision");
                }
            }
            break;
        case K.BindingElement: if (n.dotDotDotToken) reject(n, "destructuring rest");
            if (p.parent.initializer && ts.isObjectBindingPattern(p))
                checkMember(n, p.parent.initializer, (n.propertyName ?? n.name).text, false, false);
            break;
        case K.SpreadElement: case K.SpreadAssignment:
            if (n.kind === K.SpreadAssignment && checkCounted && ["CountedMap", "CountedSet"].includes(kindOf(n.expression)))
                reject(n, "Counted object spread");
            if ((ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)) && ts.isAssignmentTarget(p)) reject(n, "destructuring rest");
            break;
        case K.EnumDeclaration: case K.ModuleDeclaration:
            if (checker.getSymbolAtLocation(n.name)?.declarations?.length > 1) reject(n, "merged enum/namespace");
            break;
        case K.NewExpression: case K.CallExpression: checkArguments(n); break;
        case K.ElementAccessExpression: case K.PropertyAccessExpression: {
            const indexed = ts.isElementAccessExpression(n);
            const key = indexed ? n.argumentExpression : n.name;
            const call = ts.isCallExpression(p) && p.expression === n;
            if (!indexed || ts.isStringLiteralLike(key)) {
                checkMember(n, n.expression, key.text, indexed, call);
            } else {
                const type = checker.getTypeAtLocation(key);
                for (const part of type.isUnion() ? type.types : [type])
                    checkMember(n, n.expression, part.isStringLiteral() ? part.value : undefined, true, call);
            }
            break;
        }
        case K.ImportDeclaration:
            if (n.moduleSpecifier.text.endsWith("/PromiseRuntime") && !allowPrivateImport?.(file, n.moduleSpecifier.text)) reject(n, "private PromiseRuntime");
            break;
        case K.ObjectLiteralExpression: case K.ArrayLiteralExpression:
            if (checkCounted && ts.isAssignmentTarget(n) &&
                ["CountedMap", "CountedSet"].includes(typeKind(checker.getTypeOfAssignmentPattern(n))))
                reject(n, "Counted destructuring assignment");
            break;
        case K.ObjectBindingPattern: case K.ArrayBindingPattern:
            if (checkCounted && ["CountedMap", "CountedSet"].includes(kindOf(n))) reject(n, "Counted destructuring");
            break;
        case K.ExportSpecifier:
            if (publicImports.has(checker.getExportSpecifierLocalTargetSymbol(n))) reject(n, "Counted constructor cannot escape");
            break;
        case K.Identifier:
            if (publicImports.size && !ts.isImportSpecifier(p) && !ts.isTypeReferenceNode(p) &&
                !(ts.isNewExpression(p) && p.expression === n)) {
                const sym = ts.isShorthandPropertyAssignment(p) ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(n);
                if (publicImports.has(sym)) reject(n, "use the Counted constructor directly with new");
            }
            if (globals.has(n.text) && !(n.text === "Function" && ts.isPartOfTypeNode(n)) &&
                !(p.name === n && !ts.isShorthandPropertyAssignment(p)) && p.propertyName !== n &&
                !(ts.isQualifiedName(p) && p.right === n) && !ts.isImportSpecifier(p) && !ts.isExportSpecifier(p)) {
                const sym = ts.isShorthandPropertyAssignment(p) ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(n);
                const iterator = n.text === "Symbol" && (ts.isPropertyAccessExpression(p) && p.name.text === "iterator" ||
                    ts.isQualifiedName(p) && p.right.text === "iterator" ||
                    ts.isElementAccessExpression(p) && ts.isStringLiteralLike(p.argumentExpression) && p.argumentExpression.text === "iterator");
                if (!iterator && hostSymbol(sym)) reject(n, "host global " + n.text);
            }
            break;
        }
        if (n.flags & ts.NodeFlags.OptionalChain && ts.isOptionalChain(n)) checkChain(n);
    }
    return inspect;
}

function checkRobloxCompat(ts, checker, file, fail, allowPrivateImport) {
    const inspect = createCompatVisitor(ts, checker, file, fail, false, allowPrivateImport);
    function visit(node) {
        const syntax = asyncSyntax(ts, node);
        if (syntax) fail(file, node, "[roblox-compat] shared code cannot use " + syntax);
        inspect(node);
        ts.forEachChild(node, visit);
    }
    visit(file);
}

module.exports = { asyncSyntax, createCompatVisitor, checkRobloxCompat, compatLib, declarations, needsCompatTypes };
