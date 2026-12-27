"use strict";
const { numbers, vectors, members, utf8Members } = require("./members.cjs");
const packageName = "@clock-p/buffer";
const webModule = packageName + "/web";
const utf8PackageName = packageName + "/utf8";
const utf8WebModule = packageName + "/utf8-web";

function dependency(name) {
    return require(require.resolve(name, { paths: [__dirname, ...(require.main?.paths ?? []), process.cwd()] }));
}

function fail(file, node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    throw new Error(`[Buffer] ${file.fileName}:${line + 1}:${character + 1} ${message}`);
}

// 字节对齐的常量位窗口有完全等价的 DataView 原语。
function alignedBitAccess(ts, call, name) {
    if (name !== "readBits" && name !== "writeBits") return;
    const offsetArg = call.arguments[1], countArg = call.arguments[2];
    if (!offsetArg || !countArg || !ts.isNumericLiteral(offsetArg) || !ts.isNumericLiteral(countArg)) return;
    const offset = Number(offsetArg.text), count = Number(countArg.text);
    if (offset % 8 !== 0 || (count !== 8 && count !== 16 && count !== 32)) return;
    return { name: (name === "readBits" ? "readU" : "writeU") + count, byteOffset: offset / 8 };
}

function checkUtf8Arity(file, call, name) {
    const count = call.arguments.length;
    if (name === "fromCodePoint") return;
    if (name === "decode") {
        if (count !== 1 && count !== 3) fail(file, call, "Utf8.decode 需要 1 或 3 个参数");
        return;
    }
    const expected = name === "writeBuffer" ? 3 : 1;
    if (count !== expected) fail(file, call, `Utf8.${name} 需要 ${expected} 个参数`);
}

function inspect(ts, checker, file, target) {
    if (target !== "web" && target !== "roblox") throw new Error("未知的 Buffer 编译目标");
    const imports = new Set(), bindings = new Map(), edits = new Map();
    let webName = "__bufferWeb", utf8WebName = "__utf8Web";
    while (file.text.includes(webName)) webName += "_";
    while (file.text.includes(utf8WebName)) utf8WebName += "_";
    let needsWeb = false, needsUtf8Web = false;
    for (const stmt of file.statements) {
        const specText = stmt.moduleSpecifier?.text;
        if (specText !== packageName && specText !== utf8PackageName) continue;
        const label = specText === utf8PackageName ? "Utf8" : "Buffer";
        if (!ts.isImportDeclaration(stmt)) fail(file, stmt, `请在调用点显式导入 ${label}`);
        const clause = stmt.importClause, named = clause?.namedBindings;
        if (!named || !ts.isNamedImports(named) || clause.name) fail(file, stmt, `需要具名导入 ${label}`);
        for (const spec of named.elements) {
            const name = (spec.propertyName ?? spec.name).text;
            if (specText === packageName) {
                if (name !== "Buffer" && name !== "BufferVector") fail(file, spec, "未知的 Buffer 导出");
            } else if (name !== "Utf8") {
                fail(file, spec, "未知的 Utf8 导出");
            }
            bindings.set(checker.getSymbolAtLocation(spec.name), name);
        }
        imports.add(stmt);
    }
    function guardGlobal(name, node) {
        const sym = checker.resolveName(name, node, ts.SymbolFlags.Value | ts.SymbolFlags.Type, false);
        if (sym?.declarations?.some(d => !d.getSourceFile().isDeclarationFile && !imports.has(d.parent?.parent?.parent)))
            fail(file, node, "局部名称遮蔽了目标全局 " + name);
    }
    function isTargetModule(name) {
        return name === packageName || name === utf8PackageName;
    }
    function visit(node) {
        if (ts.isImportDeclaration(node)) return;
        if ((ts.isImportTypeNode(node) && isTargetModule(node.argument.literal?.text))
            || (ts.isImportEqualsDeclaration(node) && isTargetModule(node.moduleReference.expression?.text)))
            fail(file, node, "请在调用点具名导入 Buffer / Utf8 类型与方法");
        if (ts.isCallExpression(node) && isTargetModule(node.arguments[0]?.text)
            && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require"))
            fail(file, node, "请在调用点显式导入 Buffer / Utf8");
        if (ts.isExportSpecifier(node) && bindings.has(checker.getExportSpecifierLocalTargetSymbol(node)))
            fail(file, node, "请在调用点显式导入 Buffer / Utf8");
        if (ts.isIdentifier(node)) {
            const parent = node.parent;
            if (parent.name === node && !ts.isShorthandPropertyAssignment(parent)) return;
            const symbol = ts.isShorthandPropertyAssignment(parent)
                ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
            const binding = bindings.get(symbol);
            if (binding) {
                if (ts.isTypeReferenceNode(parent) && parent.typeName === node) {
                    if (binding === "Utf8") fail(file, node, "Utf8 不是类型，需要静态方法调用");
                    if (target === "roblox" || binding === "Buffer") {
                        const name = target === "web" ? "DataView" : binding === "Buffer" ? "buffer" : "Vector3";
                        guardGlobal(name, node);
                        edits.set(parent, { type: name });
                    }
                } else {
                    const call = parent.parent;
                    if ((binding !== "Buffer" && binding !== "Utf8") || !ts.isPropertyAccessExpression(parent) || parent.expression !== node
                        || !ts.isCallExpression(call) || call.expression !== parent || call.questionDotToken || parent.questionDotToken)
                        fail(file, node, `${binding} 需要静态方法调用`);
                    const name = parent.name.text;
                    if (binding === "Utf8") {
                        if (!utf8Members.has(name)) fail(file, parent, "未知成员 " + name);
                        if (name !== "fromCodePoint" && call.arguments.some(ts.isSpreadElement))
                            fail(file, call, "Utf8 需要显式参数");
                        checkUtf8Arity(file, call, name);
                        if (target === "roblox") {
                            if (name === "encode" || name === "decode" || name === "writeBuffer") guardGlobal("buffer", node);
                            else if (name === "isValid" || name === "codePointCount" || name === "fromCodePoint") guardGlobal("utf8", node);
                        } else if (name === "fromCodePoint") {
                            guardGlobal("globalThis", node);
                        } else {
                            needsUtf8Web = true;
                        }
                        edits.set(call, { kind: "utf8", name });
                    } else {
                        if (!members.has(name)) fail(file, parent, "未知成员 " + name);
                        if (call.arguments.some(ts.isSpreadElement)) fail(file, call, "Buffer 需要显式参数");
                        const edit = (target === "web" && alignedBitAccess(ts, call, name)) || { name };
                        if (target === "roblox") {
                            guardGlobal("buffer", node);
                            if (vectors.has(name)) guardGlobal("Vector3", node);
                        }
                        else if (name === "create") guardGlobal("globalThis", node);
                        else if (name !== "len" && !Object.hasOwn(numbers, edit.name)) needsWeb = true;
                        edits.set(call, edit);
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    return imports.size ? { imports, edits, webName, utf8WebName, needsWeb, needsUtf8Web } : undefined;
}

// rbxts 当前缺少四个向量签名。类型断言在 Luau 产物中完全擦除。
function vectorLibrary(ts, f, name) {
    const ref = n => f.createTypeReferenceNode(n);
    const arg = (n, t) => f.createParameterDeclaration(undefined, undefined, n, undefined, t);
    const kw = k => f.createKeywordTypeNode(k);
    const write = name.startsWith("write");
    const args = [arg("this", kw(ts.SyntaxKind.VoidKeyword)), arg("b", ref("buffer")), arg("offset", kw(ts.SyntaxKind.NumberKeyword))];
    if (write) args.push(arg("v", ref("Vector3")));
    const signature = f.createFunctionTypeNode(undefined, args, write ? kw(ts.SyntaxKind.VoidKeyword) : ref("Vector3"));
    const type = f.createIntersectionTypeNode([f.createTypeQueryNode(f.createIdentifier("buffer")),
        f.createTypeLiteralNode([f.createPropertySignature(undefined, name.toLowerCase(), undefined, signature)])]);
    return f.createParenthesizedExpression(f.createAsExpression(f.createIdentifier("buffer"), type));
}

function asCallTarget(ts, f, expr) {
    if (ts.isIdentifier(expr) || ts.isStringLiteralLike(expr) || ts.isPropertyAccessExpression(expr)
        || ts.isElementAccessExpression(expr) || ts.isCallExpression(expr) || ts.isParenthesizedExpression(expr)) {
        return expr;
    }
    return f.createParenthesizedExpression(expr);
}

function lowerUtf8(ts, f, plan, target, name, args) {
    const access = (expr, key) => f.createPropertyAccessExpression(expr, key);
    const call = (host, key, params) => f.createCallExpression(access(host, key), undefined, params);
    if (target === "web") {
        if (name === "fromCodePoint") {
            return call(access(f.createIdentifier("globalThis"), "String"), "fromCodePoint", args);
        }
        return call(f.createIdentifier(plan.utf8WebName), name, args);
    }
    if (name === "byteLength") return call(asCallTarget(ts, f, args[0]), "size", []);
    if (name === "encode") return call(f.createIdentifier("buffer"), "fromstring", args);
    if (name === "decode") {
        return call(f.createIdentifier("buffer"), args.length === 1 ? "tostring" : "readstring", args);
    }
    if (name === "writeBuffer") return call(f.createIdentifier("buffer"), "writestring", args);
    if (name === "fromCodePoint") return call(f.createIdentifier("utf8"), "char", args);
    // @rbxts/types 将 utf8.len 失败项标为 false，Luau 实际返回 nil；擦除断言保证同步源码可过严格类型检查。
    const lenFirst = f.createElementAccessExpression(call(f.createIdentifier("utf8"), "len", args), f.createNumericLiteral(0));
    const optionalCount = f.createAsExpression(
        lenFirst,
        f.createUnionTypeNode([
            f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword),
            f.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword),
        ]),
    );
    if (name === "codePointCount") return f.createParenthesizedExpression(optionalCount);
    return f.createParenthesizedExpression(f.createBinaryExpression(
        optionalCount,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        f.createIdentifier("undefined"),
    ));
}

function lower(ts, f, plan, target, edit, node, visit) {
    if (edit.type) return f.createTypeReferenceNode(edit.type);
    const name = edit.name, args = node.arguments.map(visit);
    if (edit.kind === "utf8") return lowerUtf8(ts, f, plan, target, name, args);
    const access = (expr, key) => f.createPropertyAccessExpression(expr, key);
    const call = (host, key, params) => f.createCallExpression(access(host, key), undefined, params);
    if (target === "roblox") {
        const host = vectors.has(name) ? vectorLibrary(ts, f, name) : f.createIdentifier("buffer");
        return call(host, name.toLowerCase(), args);
    }
    if (name === "create") {
        const ctor = (key, params) => f.createNewExpression(access(f.createIdentifier("globalThis"), key), undefined, params);
        return ctor("DataView", [ctor("ArrayBuffer", args)]);
    }
    if (name === "len") return access(args[0], "byteLength");
    if (Object.hasOwn(numbers, name)) {
        const params = edit.byteOffset === undefined ? args.slice(1)
            : [f.createNumericLiteral(edit.byteOffset), ...args.slice(3)];
        if (!name.endsWith("8")) params.push(f.createTrue());
        return call(args[0], numbers[name], params);
    }
    return call(f.createIdentifier(plan.webName), name, args);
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
    const ts = extras.ts ?? dependency("typescript"), target = config.target ?? "roblox";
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
        const plan = inspect(ts, program.getTypeChecker(), ts.getOriginalNode(file), target);
        if (!plan) return file;
        const visit = makeVisitor(ts, context, plan, target), f = context.factory;
        const statements = file.statements.filter(stmt => !plan.imports.has(ts.getOriginalNode(stmt))).map(visit);
        const first = file.statements[0];
        if (target === "roblox" && first && plan.imports.has(ts.getOriginalNode(first))) {
            const comments = ts.getLeadingCommentRanges(file.text, first.pos) ?? [];
            if (comments.length) {
                const marker = f.createNotEmittedStatement(file);
                ts.setEmitFlags(marker, ts.EmitFlags.NoLeadingComments);
                for (const c of comments) {
                    const end = c.kind === ts.SyntaxKind.SingleLineCommentTrivia ? c.end : c.end - 2;
                    ts.addSyntheticLeadingComment(marker, c.kind, file.text.slice(c.pos + 2, end), c.hasTrailingNewLine);
                }
                statements.unshift(marker);
            }
        }
        if (plan.needsUtf8Web) statements.unshift(f.createImportDeclaration(undefined, f.createImportClause(false, undefined,
            f.createNamespaceImport(f.createIdentifier(plan.utf8WebName))), f.createStringLiteral(utf8WebModule)));
        if (plan.needsWeb) statements.unshift(f.createImportDeclaration(undefined, f.createImportClause(false, undefined,
            f.createNamespaceImport(f.createIdentifier(plan.webName))), f.createStringLiteral(webModule)));
        return f.updateSourceFile(file, statements);
    };
}

function rewriteSource(source, fileName, target) {
    if (!source.includes(packageName)) return;
    const ts = dependency("typescript"), options = { noLib: true, noResolve: true, allowJs: true };
    fileName = fileName.replaceAll("\\", "/");
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const host = ts.createCompilerHost(options);
    host.getSourceFile = n => n === fileName ? file : undefined;
    const plan = inspect(ts, ts.createProgram([fileName], options, host).getTypeChecker(), file, target);
    if (!plan) return;
    const MagicString = dependency("magic-string"), result = new MagicString(source);
    for (const decl of plan.imports) {
        result.remove(decl.getStart(file), decl.end);
        if (target === "web" && decl.moduleSpecifier.text === packageName) {
            const vectors = decl.importClause.namedBindings.elements.filter(e => (e.propertyName ?? e.name).text === "BufferVector");
            if (vectors.length) result.appendLeft(decl.getStart(file),
                `import type { ${vectors.map(e => (e.propertyName ? e.propertyName.text + " as " : "") + e.name.text).join(", ")} } from "${packageName}";\n`);
        }
    }
    const firstImportPos = [...plan.imports][0].getStart(file);
    if (plan.needsWeb) result.appendLeft(firstImportPos, `import * as ${plan.webName} from "${webModule}";\n`);
    if (plan.needsUtf8Web) result.appendLeft(firstImportPos, `import * as ${plan.utf8WebName} from "${utf8WebModule}";\n`);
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
