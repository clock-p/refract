"use strict";
const { nativeMath, nativeNumber, helpers } = require("./members.cjs");
const packageName = "@clock-p/platform-math";
const webModule = packageName + "/web";
const { checkNativeAccess, roundMessage } = require("./native-access.cjs");
const { createCompatVisitor, checkRobloxCompat, compatLib, declarations, needsCompatTypes } = require("./roblox-compat.cjs");
const fs = require("node:fs");
const path = require("node:path");
const spatial = require("./spatial-transform.cjs");
const robloxHelpers = Symbol.for("@clock-p/primitives/roblox-helpers");

// 直接解构或索引时让 rbxtsc 消费原生多返回值。作为普通 TS 值时固定为二元组，
// 否则 rbxtsc 会把 return math.frexp(x) 推断成可向外传递的 Luau 多返回值。
function directlyConsumesTuple(ts, member) {
    const call = member.parent;
    if (!ts.isCallExpression(call) || call.expression !== member) return false;
    const parent = call.parent;
    return (ts.isVariableDeclaration(parent) && ts.isArrayBindingPattern(parent.name))
        || (ts.isElementAccessExpression(parent) && parent.expression === call)
        || (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && parent.right === call && ts.isArrayLiteralExpression(parent.left))
        || ts.isExpressionStatement(parent);
}

function createTupleHelpers(ts, f, helpers) {
    const numberType = () => f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword);
    const pairType = () => f.createTupleTypeNode([numberType(), numberType()]);
    return Array.from(helpers, ([member, name]) => {
        const call = f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier("math"), member),
            undefined, [f.createIdentifier("n")]);
        const pair = f.createVariableStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration("pair", undefined, pairType(), call),
        ], ts.NodeFlags.Const));
        const helper = f.createFunctionDeclaration(undefined, undefined, name, undefined,
            [f.createParameterDeclaration(undefined, undefined, "n", undefined, numberType())],
            pairType(), f.createBlock([pair, f.createReturnStatement(f.createIdentifier("pair"))], true));
        helper[robloxHelpers] = true;
        return helper;
    });
}

function syntaxError(file, node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    throw new Error(`[Platform Math] ${file.fileName}:${line + 1}:${character + 1} ${message}`);
}

function inspect(ts, checker, file, target, enforce, options = {}, singleFile = false) {
    const nativeAccess = options.nativeAccess;
    const compat = enforce && target === "web" && options.robloxCompat
        ? createCompatVisitor(ts, checker, file, syntaxError, singleFile) : undefined;
    if (enforce) checkNativeAccess(ts, checker, file, syntaxError, nativeAccess);
    const imports = new Set();
    const bindings = new Set();
    const bindingNames = new Set();
    const replacements = new Map();
    const tupleHelpers = new Map();
    let needsWeb = false;
    const webBinding = ts.factory.createUniqueName("__platformMath");
    for (const statement of file.statements) {
        if (ts.isExportDeclaration(statement) && statement.moduleSpecifier?.text === packageName)
            syntaxError(file, statement, "请在调用点从 @clock-p/platform-math 显式导入 Math");
        if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== packageName) continue;
        const clause = statement.importClause;
        if (clause?.isTypeOnly) continue;
        const named = clause?.namedBindings;
        if (clause?.name || !named || !ts.isNamedImports(named)) syntaxError(file, statement, "请显式导入 { Math }");
        for (const spec of named.elements) {
            if ((spec.propertyName ?? spec.name).text !== "Math") syntaxError(file, spec, "未知的 Math 导出");
            bindingNames.add(spec.name.text);
            bindings.add(checker.getSymbolAtLocation(spec.name));
        }
        imports.add(statement);
    }
    if (!imports.size && !enforce && !file.text.includes(packageName)) return undefined;

    function symbol(id) {
        return ts.isShorthandPropertyAssignment(id.parent)
            ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    }
    function local(sym) {
        return sym?.declarations?.some(decl => !decl.getSourceFile().isDeclarationFile
            && !(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient));
    }
    function compatOnly(node) {
        compat(node);
        ts.forEachChild(node, compatOnly);
    }
    function visit(node) {
        if (compat) compat(node);
        if (ts.isExportSpecifier(node)) {
            const localName = node.propertyName ?? node.name;
            if (bindings.has(checker.resolveName(localName.text, node, ts.SymbolFlags.Alias, false))) {
                syntaxError(file, node, "Math 只在调用点导入");
            }
        }
        if (ts.isCallExpression(node) && node.arguments[0]?.text === packageName
            && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")) {
            syntaxError(file, node, "请在调用点显式导入 { Math }");
        }
        if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
            && node.initializer && ts.isIdentifier(node.initializer) && node.initializer.text === "globalThis"
            && !local(symbol(node.initializer))
            && node.name.elements.some(element => (element.propertyName ?? element.name).text === "Math")) {
            syntaxError(file, node, "共享源码请从 @clock-p/platform-math 导入 Math");
        }
        if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) {
            if (compat) ts.forEachChild(node, compatOnly);
            return;
        }
        if (ts.isIdentifier(node)) {
            const parent = node.parent;
            if (parent.name === node && !ts.isShorthandPropertyAssignment(parent)) return;
            if (!bindingNames.has(node.text) && node.text !== "math" && node.text !== "Math" && node.text !== "globalThis") return;
            const sym = symbol(node);
            if (sym && bindings.has(sym)) {
                if ((parent.name?.text ?? parent.argumentExpression?.text) === "round") syntaxError(file, parent, roundMessage);
                if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node) syntaxError(file, node, "Math 需要静态成员名");
                const key = parent.name.text;
                let path;
                if (target === "roblox") path = ["math", key];
                else if (Object.hasOwn(nativeMath, key)) path = ["globalThis", "Math", nativeMath[key]];
                else if (Object.hasOwn(nativeNumber, key)) path = ["globalThis", "Number", nativeNumber[key]];
                else path = [webBinding, key];
                if (!Object.hasOwn(nativeMath, key) && !Object.hasOwn(nativeNumber, key) && !helpers.has(key))
                    syntaxError(file, parent, `未知成员 ${key}`);
                if (path[0] === webBinding) needsWeb = true;
                else if (local(checker.resolveName(path[0], node, ts.SymbolFlags.Value, false)))
                    syntaxError(file, node, `局部名称遮蔽了目标全局 ${path[0]}`);
                if (target === "roblox" && (key === "frexp" || key === "modf") && !directlyConsumesTuple(ts, parent)) {
                    if (!tupleHelpers.has(key)) {
                        let name = "__platformMath_" + key;
                        while (file.text.includes(name)) name += "_";
                        tupleHelpers.set(key, name);
                    }
                    path = [tupleHelpers.get(key)];
                }
                replacements.set(parent, path);
            } else if ((enforce || imports.size > 0) && !local(sym) && (node.text === "math" || node.text === "Math"
                || (node.text === "globalThis" && (parent.name?.text === "Math" || parent.argumentExpression?.text === "Math")))) {
                const member = node.text === "globalThis" ? parent.parent : parent;
                if ((member.name?.text ?? member.argumentExpression?.text) === "round") syntaxError(file, member, roundMessage);
                syntaxError(file, node, "共享源码请从 @clock-p/platform-math 导入 Math");
            }
        }
        ts.forEachChild(node, visit);
    }
    // With no scalar spelling or escape, this file can only contribute spatial operations.
    // The author checks still visit all original syntax even when the scalar visitor can skip it.
    if (imports.size || /math|Math|\\/.test(file.text)) visit(file);
    else if (compat) compatOnly(file);
    const spatialPlans = spatial.apis.map(api => spatial.inspectSpatial(ts, checker, file, target, enforce, syntaxError, api));
    return { imports, replacements, needsWeb, webBinding, tupleHelpers, spatialPlans };
}

// rbxtsc 重新打印 TS 后，只提升最前面连续的 //! 注释。用独立的注释节点承接被删除或后移的文件头，
// 避免下一条 import 自带的注释抢先打印，也避免把业务声明的 JSDoc 挂到生成的 helper 上。
function preserveFileHeader(ts, f, original, statements, removedFirst) {
    const first = original.statements[0];
    if (!first) return;
    const markerIndex = statements.findIndex(stmt => ts.isNotEmittedStatement(stmt)
        && ts.getSyntheticLeadingComments(stmt)?.some(comment => comment.text.startsWith("!")));
    if (markerIndex >= 0) {
        const [marker] = statements.splice(markerIndex, 1);
        statements.unshift(marker);
        if (removedFirst && ts.getOriginalNode(removedFirst) !== first) {
            const comments = ts.getLeadingCommentRanges(original.text, removedFirst.pos) ?? [];
            if (comments.length) {
                const clone = f.cloneNode(marker);
                ts.setSyntheticLeadingComments(clone, [...ts.getSyntheticLeadingComments(marker)]);
                for (const c of comments) {
                    const end = c.kind === ts.SyntaxKind.SingleLineCommentTrivia ? c.end : c.end - 2;
                    ts.addSyntheticLeadingComment(clone, c.kind, original.text.slice(c.pos + 2, end), c.hasTrailingNewLine);
                }
                statements[0] = clone;
            }
        }
        return;
    }
    const index = statements.findIndex(stmt => ts.getOriginalNode(stmt) === first);
    if (index === 0) return;
    const ranges = ts.getLeadingCommentRanges(original.text, first.pos) ?? [];
    // Math 可能已删掉原始首条 import，同时保留本轮要删除的首条 import 上的注释。
    if (removedFirst && ts.getOriginalNode(removedFirst) !== first) {
        ranges.push(...(ts.getLeadingCommentRanges(original.text, ts.getOriginalNode(removedFirst).pos) ?? []));
    }
    const leading = ranges.map(range => {
        const singleLine = range.kind === ts.SyntaxKind.SingleLineCommentTrivia;
        const text = original.text.slice(range.pos + 2, singleLine ? range.end : range.end - 2);
        return { ...range, pos: -1, end: -1, text };
    });
    const stmt = statements[index] ?? removedFirst;
    if (stmt) {
        for (const comment of ts.getSyntheticLeadingComments(stmt) ?? []) {
            if (!leading.some(c => c.kind === comment.kind && c.text === comment.text)) leading.push(comment);
        }
    }
    const isDirective = c => c.kind === ts.SyntaxKind.SingleLineCommentTrivia && c.text.startsWith("!");
    const header = leading.filter(isDirective);
    const metadata = leading.filter(c => !isDirective(c));
    if (index < 0) header.push(...metadata);
    if (!header.length) return;
    if (index >= 0) {
        const clone = ts.setTextRange(f.cloneNode(stmt), stmt);
        ts.setEmitFlags(clone, ts.getEmitFlags(stmt) | ts.EmitFlags.NoLeadingComments);
        ts.setSyntheticLeadingComments(clone, metadata);
        statements[index] = clone;
    }
    const marker = f.createNotEmittedStatement(original);
    ts.setEmitFlags(marker, ts.EmitFlags.NoLeadingComments);
    statements.unshift(ts.setSyntheticLeadingComments(marker, header));
}

function sharedRngImports(decl) {
    return decl.importClause.namedBindings.elements.filter(e => (e.propertyName ?? e.name).text === "DeterministicRng");
}

function transform(program, config = {}, extras = {}) {
    const ts = extras.ts ?? require("typescript");
    const checker = program.getTypeChecker();
    const target = config.target ?? "roblox";
    if (target !== "roblox" && target !== "web") throw new Error("未知的 Platform Math 编译目标");
    const shared = name => config.shared?.(name) || (typeof config.enforce === "function" && config.enforce(name));
    // 普通 emitter 不访问 .d.ts；共享目录里手写的声明也要在项目构建时检查。
    const sourceRoot = program.getCompilerOptions().rootDir;
    let checkedDeclarations = false;
    return context => file => {
        if (!checkedDeclarations) {
            for (const declaration of program.getSourceFiles()) {
                const inRoot = sourceRoot && path.resolve(declaration.fileName).startsWith(path.resolve(sourceRoot) + path.sep)
                    && !declaration.fileName.replaceAll("\\", "/").includes("/node_modules/");
                if (!declaration.isDeclarationFile) continue;
                const enforce = shared(declaration.fileName) || (config.enforce === true && inRoot);
                if (!program.isSourceFileFromExternalLibrary(declaration) && declaration.text.includes(packageName))
                    inspect(ts, checker, declaration, target, enforce, config);
                else if (enforce) {
                    if (target === "web" && config.robloxCompat) checkRobloxCompat(ts, checker, declaration, syntaxError, config.allowPrivateImport);
                    checkNativeAccess(ts, checker, declaration, syntaxError, config.nativeAccess);
                }
            }
            checkedDeclarations = true;
        }
        if (file.isDeclarationFile) return file;
        const plan = inspect(ts, checker, ts.getOriginalNode(file), target, shared(file.fileName) || config.enforce === true, config);
        if (!plan) return file;
        const f = context.factory;
        function visit(node) {
            const original = ts.getOriginalNode(node);
            if (plan.imports.has(original)) return undefined;
            for (const module of plan.spatialPlans) {
                if (module.imports.has(original)) {
                    const keep = sharedRngImports(original);
                    if (!keep.length) return undefined;
                    const clause = node.importClause;
                    return f.updateImportDeclaration(node, node.modifiers, f.updateImportClause(clause,
                        clause.isTypeOnly, clause.name, f.updateNamedImports(clause.namedBindings, keep)),
                        node.moduleSpecifier, node.attributes);
                }
                const edit = module.edits.get(original);
                if (edit) return spatial.lowerSpatial(ts, f, target, module, edit, node, visit);
            }
            const path = plan.replacements.get(ts.getOriginalNode(node));
            if (path) {
                const root = typeof path[0] === "string" ? f.createIdentifier(path[0]) : path[0];
                return path.slice(1).reduce((expr, name) => f.createPropertyAccessExpression(expr, name), root);
            }
            return ts.visitEachChild(node, visit, context);
        }
        let result = ts.visitNode(file, visit);
        for (const module of plan.spatialPlans) {
            if (!module.needsWeb) continue;
            const decl = f.createImportDeclaration(undefined, f.createImportClause(false, undefined,
                f.createNamespaceImport(f.createIdentifier(module.webName))), f.createStringLiteral(module.webModule));
            result = f.updateSourceFile(result, [decl, ...result.statements]);
        }
        if (plan.tupleHelpers.size) {
            const declarations = createTupleHelpers(ts, f, plan.tupleHelpers);
            result = f.updateSourceFile(result, [...declarations, ...result.statements]);
        }
        if (target === "roblox" && result !== file) {
            const statements = [...result.statements];
            const first = file.statements.find(stmt => !ts.isNotEmittedStatement(stmt));
            const removedFirst = first && !statements.some(s => ts.getOriginalNode(s) === ts.getOriginalNode(first)) ? first : undefined;
            preserveFileHeader(ts, f, ts.getOriginalNode(file), statements, removedFirst);
            return f.updateSourceFile(result, statements);
        }
        if (!plan.needsWeb) return result;
        const helperImport = f.createImportDeclaration(undefined, f.createImportClause(false, undefined,
            f.createNamespaceImport(plan.webBinding)), f.createStringLiteral(webModule));
        return f.updateSourceFile(result, [helperImport, ...result.statements]);
    };
}

// Vite 和 source-sync 只改已经按 TS 绑定解析的标识符，保留其余源码与 Luau 指令注释。
function rewriteSource(source, fileName, target, enforce = false, options = {}) {
    if (!enforce && !source.includes(packageName)) return undefined;
    const ts = require("typescript");
    fileName = fileName.replaceAll("\\", "/");
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    // 单文件构建也解析公共 API 的声明：由调用或局部变量推断出的 Vec / Buffer
    // 和显式标注使用同一套检查，同时避免把整个 consumer 工程加载到 Vite。
    const useCompat = enforce && target === "web" && options.robloxCompat;
    const compilerOptions = { noLib: true, types: [], strictNullChecks: true, allowJs: true };
    const host = ts.createCompilerHost(compilerOptions);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...args) => name === fileName ? file : name === compatLib
        ? ts.createSourceFile(name, declarations, ts.ScriptTarget.Latest, true) : read(name, ...args);
    host.resolveModuleNames = (names, containingFile) => names.map(name => {
        let resolved;
        if (name === packageName) resolved = path.join(__dirname, "index.d.ts");
        const api = spatial.apis.find(api => api.moduleName === name);
        if (api) resolved = path.join(__dirname, name.split("/").pop() + ".d.ts");
        if (name === "./vec3" && path.dirname(containingFile) === __dirname) resolved = path.join(__dirname, "vec3.d.ts");
        if ((name === "./dist/rng" || name === "./rng-host") && containingFile === path.join(__dirname, "rng.d.ts"))
            resolved = path.join(__dirname, name + ".d.ts");
        if (name === "../rng-host" && containingFile === path.join(__dirname, "dist/rng.d.ts"))
            resolved = path.join(__dirname, "rng-host.d.ts");
        if (name === "@clock-p/buffer" || name === "@clock-p/buffer/utf8") {
            let bufferDir;
            try {
                bufferDir = path.dirname(require.resolve("@clock-p/buffer/transform", { paths: [path.dirname(fileName), __dirname, process.cwd()] }));
            } catch {
                const sibling = path.resolve(__dirname, "../buffer");
                if (fs.existsSync(path.join(sibling, "index.d.ts"))) bufferDir = sibling;
            }
            if (bufferDir) resolved = path.join(bufferDir, name === "@clock-p/buffer" ? "index.d.ts" : "utf8.d.ts");
        }
        if (name === "@clock-p/runtime/containers") {
            try {
                resolved = path.join(path.dirname(require.resolve("@clock-p/runtime/transform", {paths:[path.dirname(fileName)]})), "containers.d.ts");
            } catch { resolved = path.join(__dirname, "../runtime/containers.d.ts"); }
        }
        if (name === "@clock-p/skeleton") {
            try {
                resolved = path.join(path.dirname(require.resolve("@clock-p/skeleton/transform", {
                    paths: [path.dirname(fileName)],
                })), "index.d.ts");
            } catch {
                const sibling = path.resolve(__dirname, "../skeleton/index.d.ts");
                if (fs.existsSync(sibling)) resolved = sibling;
            }
        }
        if (name === "./index" && ["buffer", "skeleton"].includes(path.basename(path.dirname(containingFile)))) {
            resolved = path.join(path.dirname(containingFile), "index.d.ts");
        }
        resolved ??= options.resolveType?.(name, containingFile);
        return resolved && { resolvedFileName: resolved, extension: ts.Extension.Dts };
    });
    const roots = useCompat && needsCompatTypes(ts, file) ? [fileName, compatLib] : [fileName];
    const checker = ts.createProgram(roots, compilerOptions, host).getTypeChecker();
    const plan = inspect(ts, checker, file, target, enforce, options, true);
    if (!plan || !(plan.imports.size || plan.spatialPlans.some(module => module.imports.size))) return undefined;
    const MagicString = require("magic-string");
    const result = new MagicString(source);
    let name = "__platformMath";
    while (source.includes(name)) name += "_";
    for (const decl of plan.imports) result.remove(decl.getStart(file), decl.end);
    if (plan.tupleHelpers.size) {
        result[robloxHelpers] = [...plan.tupleHelpers.values()];
        const printer = ts.createPrinter();
        const declarations = createTupleHelpers(ts, ts.factory, plan.tupleHelpers)
            .map(decl => printer.printNode(ts.EmitHint.Unspecified, decl, file));
        result.appendLeft(plan.imports.values().next().value.getStart(file), declarations.join("\n") + "\n");
    }
    for (const [node, path] of plan.replacements) {
        result.overwrite(node.getStart(file), node.end, path.map(part => part === plan.webBinding ? name : part).join("."));
    }
    for (const decl of plan.spatialPlans.flatMap(module => [...module.imports])) {
        const keep = sharedRngImports(decl);
        if (keep.length) {
            const bindings = decl.importClause.namedBindings;
            const keepTypes = target === "web" && !/\.[cm]?jsx?$/.test(fileName);
            const names = bindings.elements.flatMap(e => {
                if (keep.includes(e)) return [e.getText(file)];
                if (!keepTypes) return [];
                return [(decl.importClause.isTypeOnly || e.isTypeOnly ? "" : "type ") + e.getText(file)];
            });
            result.overwrite(bindings.getStart(file), bindings.end, "{ " + names.join(", ") + " }");
            continue;
        }
        if (target === "web" && /\.[cm]?jsx?$/.test(fileName)) {
            result.remove(decl.getStart(file), decl.end);
            continue;
        }
        if (target === "web" && !decl.importClause.isTypeOnly) {
            const names = decl.importClause.namedBindings.elements.map(e => e.propertyName
                ? e.propertyName.text + " as " + e.name.text : e.name.text);
            result.overwrite(decl.importClause.getStart(file), decl.importClause.end, "type { " + names.join(", ") + " }");
        }
        if (target === "roblox") result.remove(decl.getStart(file), decl.end);
    }
    if (plan.spatialPlans.some(module => module.edits.size)) {
        // 对最外层 Vec3 表达式打印一次，嵌套 Math / Vec3 按绑定递归降低。
        const printer = ts.createPrinter();
        const roots = [];
        function collect(node) {
            if (plan.spatialPlans.some(module => module.edits.has(node))) roots.push(node);
            else ts.forEachChild(node, collect);
        }
        collect(file);
        for (const root of roots) {
            const rewritten = ts.transform(root, [context => {
                const f = context.factory;
                function visit(node) {
                    for (const module of plan.spatialPlans) {
                        const edit = module.edits.get(node);
                        if (edit) return spatial.lowerSpatial(ts, f, target, module, edit, node, visit);
                    }
                    const path = plan.replacements.get(node);
                    if (path) return path.slice(1).reduce((expr, part) => f.createPropertyAccessExpression(expr, part),
                        f.createIdentifier(path[0] === plan.webBinding ? name : path[0]));
                    return ts.visitEachChild(node, visit, context);
                }
                return visit;
            }]);
            result.overwrite(root.getStart(file), root.end, printer.printNode(ts.EmitHint.Unspecified, rewritten.transformed[0], file));
            rewritten.dispose();
        }
    }
    for (const module of plan.spatialPlans) {
        if (module.needsWeb) result.prepend(`import * as ${module.webName} from "${module.webModule}";\n`);
    }
    if (plan.needsWeb) result.prepend(`import * as ${name} from "${webModule}";\n`);
    return result;
}
// flatten 与 inline 会在其他源码位置复制表达式。按原节点的命名导入识别操作，
// 参数交给调用方 visitor，保留 inline 的实参替换、求值顺序和嵌套展开。
function getMathOperation(ts, checker, node) {
    if (!checker || !(ts.isCallExpression(node) || ts.isPropertyAccessExpression(node))) return;
    const original = ts.getOriginalNode(node);
    const call = ts.isCallExpression(original);
    const member = call ? original.expression : original;
    if (!ts.isPropertyAccessExpression(member) || !ts.isIdentifier(member.expression)) return;
    const spec = checker.getSymbolAtLocation(member.expression)?.declarations?.[0];
    if (!spec || !ts.isImportSpecifier(spec)) return;
    const moduleName = spec.parent.parent.parent.moduleSpecifier.text;
    const imported = (spec.propertyName ?? spec.name).text;
    const key = member.name.text;
    if (moduleName === packageName && imported === "Math") {
        if (key === "round") syntaxError(original.getSourceFile(), member, roundMessage);
        if (Object.hasOwn(nativeMath, key) || Object.hasOwn(nativeNumber, key) || helpers.has(key))
            return { key, kind: call ? "call" : "member" };
        return;
    }
    const api = spatial.apis.find(api => api.moduleName === moduleName && api.name === imported);
    if (!api) return;
    if (call && api.handle) spatial.checkRngArguments(ts, original, key, syntaxError);
    if (!call && api.constants.has(key)) return { api, key, kind: "constant" };
    if (call && (key === "create" || (!api.handle && key === "equals") || Object.hasOwn(api.properties, key)
        || Object.hasOwn(api.methods, key) || Object.hasOwn(api.statics, key))) return { api, key, kind: "call" };
}

// typeToTypeNode 按展开点选择名字。重建的类型可能是本地 alias、import("…").Vec3，
// 或者嵌在匿名对象和 union 里面。类型也要随值一起离开中立包的导入作用域。
function lowerRobloxMathType(ts, checker, context, typeNode, useSite) {
    function visit(node) {
        let moduleName, typeName;
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
            const symbol = checker.resolveName(node.typeName.text, useSite, ts.SymbolFlags.Type, false);
            const spec = symbol?.declarations?.find(ts.isImportSpecifier);
            if (spec) {
                moduleName = spec.parent.parent.parent.moduleSpecifier.text;
                typeName = (spec.propertyName ?? spec.name).text;
            }
        } else if (ts.isImportTypeNode(node) && node.qualifier && ts.isIdentifier(node.qualifier)
            && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
            moduleName = node.argument.literal.text.replaceAll("\\", "/");
            typeName = node.qualifier.text;
        }
        if (moduleName) {
            const api = spatial.apis.find(api => moduleName === api.moduleName || moduleName.endsWith("/" + api.moduleName)
                || moduleName === path.join(__dirname, api.name.toLowerCase()).replaceAll("\\", "/"));
            if (api?.name === "CFrame" && typeName === "RotationOrder")
                return spatial.rotationOrderType(context.factory);
            if (api && typeName === api.name) {
                spatial.assertRobloxName(ts, checker, useSite, api.native, ts.SymbolFlags.Type, syntaxError);
                return context.factory.createTypeReferenceNode(api.native);
            }
        }
        return ts.visitEachChild(node, visit, context);
    }
    return visit(typeNode);
}

function lowerRobloxMathOperation(ts, checker, factory, operation, node, visit, useSite) {
    const { api, key } = operation;
    if (api) {
        spatial.checkRobloxNames(ts, checker, api, operation, node, useSite, syntaxError);
        return spatial.lowerSpatial(ts, factory, "roblox", operation, operation, node, visit);
    }
    spatial.assertRobloxName(ts, checker, useSite, "math", ts.SymbolFlags.Value, syntaxError);
    const member = factory.createPropertyAccessExpression(factory.createIdentifier("math"), operation.key);
    if (operation.kind !== "call") {
        if (key !== "frexp" && key !== "modf") return member;
        const helper = createTupleHelpers(ts, factory, [[key, key]])[0];
        return factory.createArrowFunction(undefined, undefined, helper.parameters, helper.type, undefined, helper.body);
    }
    const call = factory.createCallExpression(member, undefined, node.arguments.map(visit));
    if (!["frexp", "modf"].includes(operation.key) || directlyConsumesTuple(ts, ts.getOriginalNode(node).expression)) return call;
    const numbers = [0, 1].map(() => factory.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword));
    return factory.createAsExpression(factory.createArrayLiteralExpression([factory.createSpreadElement(call)]), factory.createTupleTypeNode(numbers));
}

module.exports = transform;
module.exports.lowerRobloxMathType = lowerRobloxMathType;
module.exports.getMathOperation = getMathOperation;
module.exports.preserveFileHeader = preserveFileHeader;
module.exports.lowerRobloxMathOperation = lowerRobloxMathOperation;
module.exports.rewriteSource = rewriteSource;
module.exports.checkRobloxCompat = checkRobloxCompat;
module.exports.checkNativeAccess = checkNativeAccess;
