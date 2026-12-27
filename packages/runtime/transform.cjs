const path = require("node:path");
const MagicString = require("magic-string");

const entries = new Map([
    ["@clock-p/runtime/clock", "Clock"],
    ["@clock-p/runtime/profiler", "Profiler"],
    ["@clock-p/runtime/json", "Json"],
    ["@clock-p/runtime/log", "Log"],
]);
const methods = {
    Clock: { nowSeconds: 0, nowMs: 0 },
    Profiler: { begin: 1, end: 0 },
    Json: { encode: 1, decode: 1 },
    Log: { info: undefined, warn: undefined },
};

function fail(file, node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    throw new Error("[runtime] " + file.fileName + ":" + (line + 1) + ":" + (character + 1) + " " + message);
}

function expressionStatement(ts, call) {
    let n = call;
    while (ts.isParenthesizedExpression(n.parent)) n = n.parent;
    return ts.isExpressionStatement(n.parent) ? n.parent : undefined;
}

function arraySpread(ts, checker, type) {
    if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
    if (type.isUnion()) return type.types.every(part => arraySpread(ts, checker, part));
    if (type.isIntersection()) return type.types.some(part => arraySpread(ts, checker, part));
    if (type.isTypeParameter()) {
        const constraint = checker.getBaseConstraintOfType(type);
        return !!constraint && constraint !== type && arraySpread(ts, checker, constraint);
    }
    return !!(type.objectFlags & ts.ObjectFlags.ClassOrInterface)
        && (checker.getBaseTypes(type) ?? []).some(base => arraySpread(ts, checker, base));
}

function inInlineFunction(ts, checker, node) {
    return ts.findAncestor(node, owner => {
        if (!ts.isFunctionLike(owner)) return false;
        if (ts.getJSDocTags(owner).some(tag => tag.tagName.text === "inline")) return true;
        return ts.canHaveDecorators(owner) && ts.getDecorators(owner)?.some(decorator => {
            const name = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
            if (ts.isPropertyAccessExpression(name) && name.name.text === "inline" && ts.isIdentifier(name.expression)) {
                const ns = checker.getSymbolAtLocation(name.expression)?.declarations?.[0];
                return !!ns && ts.isNamespaceImport(ns) && ns.parent.parent.moduleSpecifier.text === "@clock-p/runtime/inline";
            }
            if (!ts.isIdentifier(name)) return false;
            const decl = checker.getSymbolAtLocation(name)?.declarations?.[0];
            if (decl && ts.isImportSpecifier(decl)) {
                return (decl.propertyName ?? decl.name).text === "inline"
                    && decl.parent.parent.parent.moduleSpecifier.text === "@clock-p/runtime/inline";
            }
            return !decl && name.text === "inline";
        });
    });
}

function inspect(ts, checker, file, target, options) {
    if (target !== "roblox" && target !== "web") throw new Error("[runtime] 未知编译目标 " + target);
    const profiler = options.profiler ?? (target === "roblox");
    const backend = typeof profiler === "object" ? profiler.module : undefined;
    if (typeof profiler !== "boolean" && (typeof backend !== "string" || !backend.trim()))
        fail(file, file, "profiler 应为布尔值或指定统计模块的 { module: string }");
    const remove = new Set(), bindings = new Map(), operations = new Map(), names = new Set();
    for (const stmt of file.statements) {
        const api = entries.get(stmt.moduleSpecifier?.text);
        if (!api) continue;
        const clause = stmt.importClause, named = clause?.namedBindings;
        if (!ts.isImportDeclaration(stmt) || !named || !ts.isNamedImports(named) || !named.elements.length
            || clause.name || clause.isTypeOnly) fail(file, stmt, api + " 需要在调用点具名导入");
        for (const spec of named.elements) {
            if ((spec.propertyName ?? spec.name).text !== api || spec.isTypeOnly)
                fail(file, spec, "仅支持具名值导入 " + api);
            bindings.set(checker.getSymbolAtLocation(spec.name), api);
        }
        remove.add(stmt);
    }

    function inspectCall(id, api) {
        const member = id.parent, call = member.parent;
        if (!ts.isPropertyAccessExpression(member) || member.expression !== id || !ts.isCallExpression(call)
            || call.expression !== member || member.questionDotToken || call.questionDotToken || call.typeArguments)
            fail(file, id, api + " 只支持直接静态方法调用");
        const key = member.name.text;
        if (!Object.hasOwn(methods[api], key)) fail(file, member, api + " 未知成员 " + key);
        const args = call.arguments, arity = methods[api][key];
        for (const argument of args) {
            if (!ts.isSpreadElement(argument)) continue;
            if (api !== "Log") fail(file, argument, api + " 禁止 spread 展开实参");
            if (argument !== args[args.length - 1] || !arraySpread(ts, checker, checker.getTypeAtLocation(argument.expression)))
                fail(file, argument, "Log 只允许一个末位数组或元组 spread 展开");
        }
        if (arity !== undefined && args.length !== arity) fail(file, call, api + "." + key + " 需要 " + arity + " 个实参");
        if ((api === "Profiler" && key === "begin" || api === "Json" && key === "decode")
            && !checker.isTypeAssignableTo(checker.getTypeAtLocation(args[0]), checker.getStringType()))
            fail(file, args[0], api + "." + key + " 需要 string 实参");
        const statement = expressionStatement(ts, call);
        if (api === "Profiler" && !statement) fail(file, call, "Profiler 只允许出现在独立语句位置");
        if (api === "Json" && target === "roblox" && inInlineFunction(ts, checker, call))
            fail(file, call, "Roblox @inline 方法中不支持 Json 的模块私有 HttpService 缓存");
        operations.set(call, { api, key, statement });
    }

    function validate(node) {
        if (ts.isIdentifier(node)) {
            names.add(node.text);
            if (!ts.isImportSpecifier(node.parent) && !ts.isExportSpecifier(node.parent)) {
                const sym = ts.isShorthandPropertyAssignment(node.parent)
                    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
                const api = bindings.get(sym);
                if (api) inspectCall(node, api);
            }
        }
        if (ts.isExportSpecifier(node) && bindings.has(checker.getExportSpecifierLocalTargetSymbol(node)))
            fail(file, node, "runtime 原语须在调用点具名导入，禁止重导出");
        if (ts.isExportDeclaration(node) && entries.has(node.moduleSpecifier?.text))
            fail(file, node, "runtime 原语须在调用点具名导入，禁止重导出");
        if ((ts.isImportEqualsDeclaration(node) && entries.has(node.moduleReference.expression?.text))
            || (ts.isImportTypeNode(node) && entries.has(node.argument.literal?.text))
            || (ts.isCallExpression(node) && entries.has(node.arguments[0]?.text) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
                || (node.expression.text === "require" && !checker.getSymbolAtLocation(node.expression)?.declarations?.some(
                    d => !d.getSourceFile().isDeclarationFile))))) fail(file, node, "runtime 原语须在调用点具名导入");
        ts.forEachChild(node, validate);
    }
    validate(file);

    function guard(name, at) {
        const sym = checker.resolveName(name, at, ts.SymbolFlags.Value, false);
        if (sym && (name === "undefined" ? !checker.isUndefinedSymbol(sym)
            : sym.declarations?.some(d => !d.getSourceFile().isDeclarationFile)))
            fail(file, at, "局部值遮蔽了目标全局 " + name);
    }
    function fresh(base) {
        let name = base;
        for (let i = 1; names.has(name) || checker.resolveName(name, file, ts.SymbolFlags.Value, false); i++)
            name = base + "_" + i;
        return name;
    }

    const calls = new Map(), erased = new Set();
    const hooks = new Map();
    let service, profileNamespace;
    function retain(node) {
        const op = operations.get(node);
        if (op) {
            const { api, key, statement } = op;
            if ((api === "Profiler" && !profiler) || (api === "Log" && key === "info" && options.stripInfo)) {
                erased.add(statement ?? node);
                if (statement) remove.add(statement);
                else if (target === "roblox") guard("undefined", node);
                return;
            }
            let callee, scale;
            if (api === "Clock") {
                callee = target === "web" ? ["globalThis", "performance", "now"] : ["os", "clock"];
                guard(callee[0], node);
                scale = target === "web" ? (key === "nowSeconds" ? 0.001 : 1) : (key === "nowMs" ? 1000 : 1);
            } else if (api === "Profiler" && backend && target === "web") {
                // TypeScript 降级 CommonJS 时无法重绑 before 阶段合成的命名导入。
                profileNamespace ??= fresh("__runtimeProfile");
                callee = [profileNamespace, key === "begin" ? "profileBegin" : "profileEnd"];
            } else if (api === "Profiler" && (target === "web" || backend)) {
                const method = backend ? (key === "begin" ? "profileBegin" : "profileEnd") : key;
                if (!hooks.has(method)) hooks.set(method, fresh(key === "begin" ? "__runtimeProfileBegin" : "__runtimeProfileEnd"));
                callee = [hooks.get(method)];
            } else if (target === "web") {
                guard("globalThis", node);
                callee = api === "Json" ? ["globalThis", "JSON", key === "encode" ? "stringify" : "parse"]
                    : ["globalThis", "console", key === "info" ? "log" : "warn"];
            } else if (api === "Json") {
                if (!service) {
                    guard("game", file);
                    service = fresh("__runtimeHttpService");
                }
                callee = [service, key === "encode" ? "JSONEncode" : "JSONDecode"];
            } else {
                callee = api === "Profiler" ? ["debug", key === "begin" ? "profilebegin" : "profileend"]
                    : [key === "info" ? "print" : "warn"];
                guard(callee[0], node);
            }
            calls.set(node, { callee, scale });
        }
        ts.forEachChild(node, retain);
    }
    retain(file);
    return { remove, erased, calls, service, hooks, backend, profileNamespace };
}

// 只考虑编译器生成的模块/绑定组合，同时核对作者导入和本次擦除的引用。
const helperBindings = new Map([
    ["@clock-p/platform-math/web", "__platformMath"],
    ["@clock-p/buffer/web", "__bufferWeb"],
    ["@clock-p/skeleton/web", "__skeletonWeb"],
    ["@clock-p/buffer/utf8-web", "__utf8Web"],
    ...["Vec2", "Vec3", "CFrame", "Color3", "Rng"].map(api =>
        ["@clock-p/platform-math/" + api.toLowerCase() + "-web", "__platform" + api]),
]);
const robloxHelpers = Symbol.for("@clock-p/primitives/roblox-helpers");
const robloxHelperName = /^__(?:platformMath_(?:modf|frexp)|platformSkeleton_(?:getParent|setPoseOffset|resetPose|setPoseLocal|setPoseWorld|getBoneIndex|findBone|getChildren|skeletonResetPose|getAnchorWorld|getPoseInSkeleton|setPoseInSkeleton|getRestInSkeleton))_*$/;
function helper(ts, stmt, generated) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && !stmt.modifiers?.length) {
        if (stmt[robloxHelpers] || (stmt.pos >= 0 && (generated ? generated.has(stmt.name.text) : robloxHelperName.test(stmt.name.text))))
            return stmt.name;
        return;
    }
    if (!ts.isImportDeclaration(stmt)) return;
    const base = helperBindings.get(stmt.moduleSpecifier.text), clause = stmt.importClause;
    const binding = clause?.namedBindings;
    if (!base || !clause || clause.name || clause.isTypeOnly || !binding || !ts.isNamespaceImport(binding)) return;
    if (binding.name.text.replace(/_+$/, "") === base) return binding.name;
}

function removeUnusedHelpers(ts, checker, file, authored, plan, generated) {
    if (!plan.erased.size) return;
    // createUniqueName 的数字 ID 在克隆后不变，且与作者标识符的字符串键独立。
    function bindingKey(id) {
        return ts.isGeneratedIdentifier(id) ? ts.getIdentifierAutoGenerate(id).id : id.text;
    }
    const candidates = new Map();
    for (const stmt of file.statements) {
        const id = helper(ts, stmt, generated);
        if (!id) continue;
        if (stmt.pos >= 0 && (!authored || authored.statements.some(s =>
            s.moduleSpecifier?.text === stmt.moduleSpecifier?.text && helper(ts, s)?.text === id.text))) continue;
        const key = bindingKey(id);
        const symbol = typeof key === "string" ? checker.getSymbolAtLocation(id) : undefined;
        candidates.set(key, { stmt, symbol, dead: false, live: false });
    }
    if (!candidates.size) return;
    function visit(node, dead) {
        if (ts.isImportDeclaration(node)) return;
        dead ||= plan.erased.has(ts.getOriginalNode(node));
        if (ts.isIdentifier(node)) {
            const candidate = candidates.get(bindingKey(node));
            if (candidate && candidate.stmt.name !== node) {
                const parent = node.parent;
                const sym = candidate.symbol && (parent && ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent)
                    : parent && ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) : checker.getSymbolAtLocation(node));
                if (!sym || sym === candidate.symbol) candidate[dead ? "dead" : "live"] = true;
            }
        }
        ts.forEachChild(node, child => visit(child, dead));
    }
    visit(file, false);
    for (const { stmt, dead, live } of candidates.values())
        if (dead && !live) plan.remove.add(ts.getOriginalNode(stmt));
}

function protectsASI(ts, file, previous, next) {
    if (!previous || !next) return false;
    const right = next.getText(file);
    if (!/^[([+\x60/<-]/.test(right)) return false;
    const left = previous.getText(file);
    if (left.endsWith(";")) return false;
    // 声明或块的结尾可能是 }，也可能是可继续调用的对象/箭头表达式，用同一 TS 解析器裁决。
    const seam = ts.createSourceFile(file.fileName, left + "\n" + right, ts.ScriptTarget.Latest, false, file.scriptKind);
    return seam.statements[0]?.end > left.length;
}

function statementGuards(ts, file, remove) {
    const keep = new Set();
    function visit(node) {
        if (remove.has(node)) {
            if (!node.parent.statements) keep.add(node);
            return;
        }
        if (node.statements) {
            let previous, firstRemoved;
            let prologue = ts.isSourceFile(node) || (ts.isBlock(node) && ts.isFunctionLike(node.parent) && node.parent.body === node);
            for (const statement of node.statements) {
                if (remove.has(statement)) {
                    firstRemoved ??= statement;
                    continue;
                }
                if (firstRemoved && ((prologue && ts.isPrologueDirective(statement)) || protectsASI(ts, file, previous, statement))) {
                    keep.add(firstRemoved);
                    prologue = false;
                }
                firstRemoved = undefined;
                prologue &&= ts.isPrologueDirective(statement);
                previous = statement;
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    return keep;
}

function prefixLength(ts, statements) {
    let i = 0;
    while (i < statements.length && ts.isNotEmittedStatement(statements[i])) i++;
    while (i < statements.length && ts.isPrologueDirective(statements[i])) i++;
    while (i < statements.length && (ts.isImportDeclaration(statements[i]) || ts.isImportEqualsDeclaration(statements[i]))) i++;
    return i;
}

function directiveComments(ts, file) {
    const comments = ts.getLeadingCommentRanges(file.text, 0) ?? [];
    const last = comments.findLastIndex(c => file.text.startsWith("//!", c.pos));
    return comments.slice(0, last + 1);
}

function needsVoidParens(ts, node) {
    const p = node.parent;
    return ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p)
        || ts.isNewExpression(p) || ts.isNonNullExpression(p) || ts.isExpressionWithTypeArguments(p)) && p.expression === node)
        || (ts.isTaggedTemplateExpression(p) && p.tag === node)
        || (ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken);
}

function needsClockParens(ts, node) {
    const p = node.parent;
    if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        return op === ts.SyntaxKind.AsteriskAsteriskToken || (p.right === node
            && [ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken].includes(op));
    }
    return needsVoidParens(ts, node) || ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)
        || ts.isTypeOfExpression(p) || ts.isDeleteExpression(p) || ts.isVoidExpression(p) || ts.isAwaitExpression(p);
}

function generatedDeclarations(ts, f, plan) {
    const declarations = [];
    if (plan.profileNamespace || plan.hooks.size) {
        const bindings = plan.profileNamespace
            ? f.createNamespaceImport(f.createIdentifier(plan.profileNamespace))
            : f.createNamedImports([...plan.hooks].map(([method, name]) =>
                f.createImportSpecifier(false, f.createIdentifier(method), f.createIdentifier(name))));
        declarations.push(f.createImportDeclaration(undefined, f.createImportClause(false, undefined, bindings),
            f.createStringLiteral(plan.backend ?? "@clock-p/runtime/profiler-web")));
    }
    if (plan.service) {
        const get = f.createPropertyAccessExpression(f.createIdentifier("game"), "GetService");
        const service = f.createCallExpression(get, undefined, [f.createStringLiteral("HttpService")]);
        declarations.push(f.createVariableStatement(undefined, f.createVariableDeclarationList(
            [f.createVariableDeclaration(plan.service, undefined, undefined, service)], ts.NodeFlags.Const)));
    }
    return declarations;
}

function programTransform(program, options = {}, extras = {}) {
    const ts = extras.ts ?? require("typescript"), checker = program.getTypeChecker();
    const target = options.target ?? "roblox";
    let checkedDeclarations = false;
    return context => file => {
        if (!checkedDeclarations) {
            for (const declaration of program.getSourceFiles()) {
                if (declaration.isDeclarationFile && !program.isSourceFileFromExternalLibrary(declaration)
                    && declaration.text.includes("@clock-p/runtime/")) inspect(ts, checker, declaration, target, options);
            }
            checkedDeclarations = true;
        }
        const author = ts.getOriginalNode(file);
        if (file.isDeclarationFile || !author.text.includes("@clock-p/runtime/")) return file;
        const plan = inspect(ts, checker, author, target, options);
        if (!plan.remove.size) return file;
        removeUnusedHelpers(ts, checker, file, author, plan);
        const keep = statementGuards(ts, author, plan.remove);
        const f = context.factory;
        function visit(node) {
            const original = ts.getOriginalNode(node);
            if (plan.remove.has(original)) return keep.has(original) ? f.createEmptyStatement() : undefined;
            if (plan.erased.has(original)) {
                if (target === "roblox") return f.createIdentifier("undefined");
                const value = f.createVoidZero();
                return needsVoidParens(ts, original) ? f.createParenthesizedExpression(value) : value;
            }
            const operation = plan.calls.get(original);
            if (operation) {
                const { callee, scale } = operation;
                const expr = callee.slice(1).reduce((receiver, key) => f.createPropertyAccessExpression(receiver, key), f.createIdentifier(callee[0]));
                if (scale !== undefined) {
                    const call = f.createCallExpression(expr, undefined, []);
                    if (scale === 1) return call;
                    const product = f.createBinaryExpression(call, ts.SyntaxKind.AsteriskToken, f.createNumericLiteral(scale));
                    return needsClockParens(ts, original) ? f.createParenthesizedExpression(product) : product;
                }
                return f.updateCallExpression(node, expr, undefined, ts.visitNodes(node.arguments, visit));
            }
            return ts.visitEachChild(node, visit, context);
        }
        const result = ts.visitNode(file, visit);
        const statements = [...result.statements];
        statements.splice(prefixLength(ts, statements), 0, ...generatedDeclarations(ts, f, plan));
        // rbxtsc 用 TS printer 打印后重新 typecheck。移除第一条 import 时也要传递其 Luau 文件指令。
        const hasHeader = statements[0] && ts.isNotEmittedStatement(statements[0])
            && ts.getSyntheticLeadingComments(statements[0])?.some(c => c.text.startsWith("!"));
        if (!hasHeader && author.statements.length && ts.getOriginalNode(statements[0] ?? file) !== author.statements[0]) {
            const comments = directiveComments(ts, author);
            if (comments.length) {
                const header = f.createNotEmittedStatement(file);
                for (const c of comments) {
                    const end = c.kind === ts.SyntaxKind.MultiLineCommentTrivia ? c.end - 2 : c.end;
                    ts.addSyntheticLeadingComment(header, c.kind, author.text.slice(c.pos + 2, end), c.hasTrailingNewLine);
                }
                // 插在首条作者语句前时只移动文件头。保留原语句的 JSDoc、内部注释及源码位置。
                const index = statements.findIndex(s => ts.getOriginalNode(s) === author.statements[0]);
                if (index >= 0) {
                    const oldStart = author.statements[0].pos, newStart = comments[comments.length - 1].end;
                    function afterHeader(n) {
                        if (n.pos !== oldStart) return n;
                        const visited = ts.visitEachChild(n, afterHeader, context);
                        return ts.setTextRange(visited === n ? f.cloneNode(n) : visited, { pos: newStart, end: n.end });
                    }
                    statements[index] = afterHeader(statements[index]);
                }
                statements.unshift(header);
            }
        }
        const output = f.updateSourceFile(result, statements);
        if (plan.erased.size && file.statements.some(s => ts.isImportDeclaration(s)
            && !s.importClause?.isTypeOnly && (helperBindings.has(s.moduleSpecifier.text + "-web")
                || helperBindings.has(s.moduleSpecifier.text + "/web")))) {
            // 后续 program 插件按 getOriginalNode(file) 建 plan。只暴露仍存在的作者子树，
            // 并沿用所有活调用、导入的原始节点与 checker 绑定，避免在后续 pass 又生成孤立 helper。
            function survivingAuthor(node) {
                if (plan.erased.has(node)) {
                    if (ts.isExpressionStatement(node)) return keep.has(node) ? f.createEmptyStatement() : undefined;
                    return target === "roblox" ? f.createIdentifier("undefined") : f.createVoidZero();
                }
                return ts.visitEachChild(node, survivingAuthor, context);
            }
            const authoredView = ts.visitNode(author, survivingAuthor);
            ts.setOriginalNode(output, ts.setOriginalNode(authoredView, undefined));
        }
        return output;
    };
}

function needsLogSpreadTypes(ts, checker, file) {
    const bindings = new Set();
    for (const stmt of file.statements) {
        if (!ts.isImportDeclaration(stmt) || stmt.moduleSpecifier.text !== "@clock-p/runtime/log") continue;
        const clause = stmt.importClause, named = clause?.namedBindings;
        if (!named || !ts.isNamedImports(named) || clause.name || clause.isTypeOnly) continue;
        for (const spec of named.elements) {
            if (!spec.isTypeOnly && (spec.propertyName ?? spec.name).text === "Log") bindings.add(checker.getSymbolAtLocation(spec.name));
        }
    }
    if (!bindings.size) return false;
    function visit(node) {
        if (ts.isSpreadElement(node) && ts.isCallExpression(node.parent)) {
            const call = node.parent, member = call.expression;
            if (call.arguments.at(-1) === node && call.arguments.find(ts.isSpreadElement) === node
                && !call.questionDotToken && !call.typeArguments && ts.isPropertyAccessExpression(member)
                && !member.questionDotToken && ts.isIdentifier(member.expression) && Object.hasOwn(methods.Log, member.name.text)
                && bindings.has(checker.getSymbolAtLocation(member.expression))) return true;
        }
        return ts.forEachChild(node, visit);
    }
    return !!ts.forEachChild(file, visit);
}

function rewriteSource(source, fileName, target, options = {}, originalSource, generatedFunctions) {
    if (!source.includes("@clock-p/runtime/")) return;
    const ts = require("typescript");
    fileName = path.resolve(fileName);
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const compilerOptions = { target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Node10,
        types: [], allowJs: true, strict: true, noLib: true, noResolve: true };
    function sourceChecker() {
        const host = ts.createCompilerHost(compilerOptions);
        const get = host.getSourceFile.bind(host);
        host.getSourceFile = (name, ...args) => name === fileName ? file : get(name, ...args);
        return ts.createProgram([fileName], compilerOptions, host).getTypeChecker();
    }
    let checker = sourceChecker();
    if (needsLogSpreadTypes(ts, checker, file)) {
        // 只有绑定到 Log 的合法末位展开才需要解析数组类型及项目路径别名。
        compilerOptions.noLib = false;
        compilerOptions.noResolve = false;
        const config = ts.findConfigFile(path.dirname(fileName), ts.sys.fileExists);
        if (config) {
            const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, readDirectory: () => [],
                onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); } });
            if (parsed) Object.assign(compilerOptions, parsed.options, { allowJs: true, noResolve: false });
        }
        checker = sourceChecker();
    }
    const plan = inspect(ts, checker, file, target, options);
    if (!plan.remove.size) return;
    if (plan.erased.size && file.statements.some(s => helper(ts, s, generatedFunctions))) {
        const raw = originalSource ?? ts.sys.readFile(fileName);
        const authored = raw === source ? file : raw === undefined ? undefined : ts.createSourceFile(fileName, raw, ts.ScriptTarget.Latest);
        removeUnusedHelpers(ts, checker, file, authored, plan, generatedFunctions);
    }
    const keep = statementGuards(ts, file, plan.remove), out = new MagicString(source);
    for (const stmt of plan.remove) {
        if (keep.has(stmt)) out.overwrite(stmt.getStart(file), stmt.end, ";");
        else out.remove(stmt.getStart(file), stmt.end);
    }
    for (const node of plan.erased) {
        if (!plan.remove.has(node)) out.overwrite(node.getStart(file), node.end,
            target === "roblox" ? "undefined" : needsVoidParens(ts, node) ? "(void 0)" : "void 0");
    }
    for (const [node, { callee, scale }] of plan.calls) {
        const name = callee.join(".");
        if (scale === undefined) out.overwrite(node.expression.getStart(file), node.expression.end, name);
        else {
            const product = scale === 1 ? name + "()" : name + "() * " + scale;
            out.overwrite(node.getStart(file), node.end, scale !== 1 && needsClockParens(ts, node) ? "(" + product + ")" : product);
        }
    }
    const generated = generatedDeclarations(ts, ts.factory, plan);
    if (generated.length) {
        const prefix = prefixLength(ts, file.statements);
        const last = file.statements[prefix - 1];
        const offset = last ? ts.getTrailingCommentRanges(source, last.end)?.at(-1)?.end ?? last.end
            : directiveComments(ts, file).at(-1)?.end ?? ts.getShebang(source)?.length ?? (source.charCodeAt(0) === 0xfeff ? 1 : 0);
        const printer = ts.createPrinter();
        out.appendLeft(offset, "\n" + generated.map(d => printer.printNode(ts.EmitHint.Unspecified, d, file)).join("\n") + "\n");
    }
    return out;
}

module.exports = programTransform;
module.exports.default = programTransform;
module.exports.rewriteSource = rewriteSource;
