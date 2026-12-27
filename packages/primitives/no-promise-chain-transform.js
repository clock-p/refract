"use strict";

// 禁止绕过 async/await 约束直接扩散 Promise chain。

const BANNED_NAMES = new Set([
    "then",
    "catch",
    "finally",
    "cancel",
    "andThen",
    "andThenCall",
    "timeout",
    "race",
    "tap",
    "promisify",
]);

const PRIVATE_NAMES = new Set([
    "__awaitValue",
    "__runAsync",
    "__defer",
    "__observe",
    "fromYielding",
]);

const ALLOWED_STATIC_NAMES = new Set([
    "resolve",
    "reject",
    "is",
    "all",
]);

function createNoPromiseChainTransform(program, config, extras) {
    const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
    const checker = program.getTypeChecker();

    function createUnsupportedError(sourceFile, node, message) {
        const start = node.getStart(sourceFile, false);
        const location = start >= 0
            ? sourceFile.getLineAndCharacterOfPosition(start)
            : { line: 0, character: 0 };
        return new Error(
            `${sourceFile.fileName}:${location.line + 1}:${location.character + 1} `
            + message,
        );
    }

    function stringLiteralText(node) {
        return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
    }

    function getBindingNameText(node) {
        if (ts.isIdentifier(node.name)) {
            return node.name.text;
        }
        if (node.propertyName !== undefined) {
            if (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName)) {
                return node.propertyName.text;
            }
        }
        return undefined;
    }

    function isPromiseType(type) {
        const text = checker.typeToString(type);
        if (text === "PromiseConstructor" || text.startsWith("Promise<") || text.includes(".Promise<")) {
            return true;
        }

        const symbol = type.aliasSymbol || type.getSymbol();
        if (symbol !== undefined && symbol.escapedName === "Promise") {
            return true;
        }

        return false;
    }

    function isThenableLeakType(type) {
        const text = checker.typeToString(type);
        if (text.includes("PromiseLike") || text.includes("Thenable")) {
            return true;
        }
        if (type.isUnion()) {
            return type.types.some(isThenableLeakType);
        }
        return checker.getPropertyOfType(type, "then") !== undefined;
    }

    function unwrapExpression(node) {
        let current = node;
        while (
            ts.isParenthesizedExpression(current)
            || ts.isAsExpression(current)
            || ts.isTypeAssertionExpression(current)
            || ts.isNonNullExpression(current)
            || ts.isSatisfiesExpression?.(current)
        ) {
            current = current.expression;
        }
        return current;
    }

    function isPromiseConstructorExpression(node) {
        const expression = unwrapExpression(node);
        return ts.isIdentifier(expression) && expression.text === "Promise";
    }

    function isPromiseExpression(node) {
        if (isPromiseConstructorExpression(node)) {
            return true;
        }

        const unwrapped = unwrapExpression(node);
        if (unwrapped !== node && isPromiseExpression(unwrapped)) {
            return true;
        }

        const type = checker.getTypeAtLocation(node);
        if (isPromiseType(type)) {
            return true;
        }

        if (type.isUnion()) {
            return type.types.some(isPromiseType);
        }

        return false;
    }

    function getBindingInitializer(node) {
        let current = node.parent;
        while (current !== undefined && !ts.isVariableDeclaration(current) && !ts.isParameter(current)) {
            current = current.parent;
        }
        return current !== undefined && "initializer" in current ? current.initializer : undefined;
    }

    function createChainApiError(sourceFile, node, name) {
        return createUnsupportedError(
            sourceFile,
            node,
            `Promise chain API '${name}' is disabled; use async/await or internal observer helpers.`,
        );
    }

    function createPrivateApiError(sourceFile, node, name) {
        return createUnsupportedError(
            sourceFile,
            node,
            `Promise private runtime API '${name}' is disabled in source; let the async transform or platform glue emit it.`,
        );
    }

    function createDynamicApiError(sourceFile, node) {
        return createUnsupportedError(
            sourceFile,
            node,
            "Dynamic Promise property access is disabled; use supported static helpers or async/await.",
        );
    }

    function createPromiseLikeLeakError(sourceFile, node) {
        return createUnsupportedError(
            sourceFile,
            node,
            "Passing Promise to PromiseLike/thenable parameters is disabled; keep Promise values inside async/await or generated glue.",
        );
    }

    function createPlatformImportError(sourceFile, node) {
        return createUnsupportedError(
            sourceFile,
            node,
            "Importing private PromiseRuntime is disabled.",
        );
    }

    function checkPromiseLikeArguments(sourceFile, node) {
        if (
            ts.isPropertyAccessExpression(node.expression)
            && isPromiseConstructorExpression(node.expression.expression)
            && ALLOWED_STATIC_NAMES.has(node.expression.name.text)
        ) {
            return;
        }

        const signature = checker.getResolvedSignature(node)
            || checker.getSignaturesOfType(checker.getTypeAtLocation(node.expression), ts.SignatureKind.Call)[0];
        if (signature === undefined) {
            return;
        }

        const parameters = signature.getParameters();
        for (let index = 0; index < node.arguments.length; index += 1) {
            const argument = node.arguments[index];
            if (!isPromiseExpression(argument)) {
                continue;
            }

            const parameter = parameters[Math.min(index, parameters.length - 1)];
            if (parameter === undefined) {
                continue;
            }
            const parameterType = checker.getTypeOfSymbolAtLocation(parameter, argument);
            if (isThenableLeakType(parameterType) && !isPromiseType(parameterType)) {
                throw createPromiseLikeLeakError(sourceFile, argument);
            }
        }
    }

    return (context) => {
        function visitSourceFile(sourceFile) {
            function visit(node) {
                if (
                    ts.isImportDeclaration(node)
                    && ts.isStringLiteral(node.moduleSpecifier)
                    && node.moduleSpecifier.text.endsWith("/PromiseRuntime")
                    && !extras?.allowPrivateImport?.(sourceFile, node.moduleSpecifier.text)
                ) {
                    throw createPlatformImportError(sourceFile, node.moduleSpecifier);
                }

                if (ts.isPropertyAccessExpression(node) && BANNED_NAMES.has(node.name.text) && isPromiseExpression(node.expression)) {
                    throw createChainApiError(sourceFile, node.name, node.name.text);
                }

                if (ts.isPropertyAccessExpression(node) && PRIVATE_NAMES.has(node.name.text) && isPromiseConstructorExpression(node.expression)) {
                    throw createPrivateApiError(sourceFile, node.name, node.name.text);
                }

                if (ts.isElementAccessExpression(node) && node.argumentExpression !== undefined) {
                    const text = stringLiteralText(node.argumentExpression);
                    if (text !== undefined && BANNED_NAMES.has(text) && isPromiseExpression(node.expression)) {
                        throw createChainApiError(sourceFile, node.argumentExpression, text);
                    }
                    if (text !== undefined && PRIVATE_NAMES.has(text) && isPromiseConstructorExpression(node.expression)) {
                        throw createPrivateApiError(sourceFile, node.argumentExpression, text);
                    }
                    if (text === undefined && isPromiseExpression(node.expression)) {
                        throw createDynamicApiError(sourceFile, node.argumentExpression);
                    }
                }

                if (ts.isBindingElement(node)) {
                    const text = getBindingNameText(node);
                    const initializer = getBindingInitializer(node);
                    if (text !== undefined && BANNED_NAMES.has(text) && initializer !== undefined && isPromiseExpression(initializer)) {
                        throw createChainApiError(sourceFile, node, text);
                    }
                }

                if (ts.isCallExpression(node)) {
                    checkPromiseLikeArguments(sourceFile, node);
                }

                return ts.visitEachChild(node, visit, context);
            }

            return ts.visitNode(sourceFile, visit);
        }

        return (sourceFile) => sourceFile.isDeclarationFile ? sourceFile : visitSourceFile(sourceFile);
    };
}

module.exports = createNoPromiseChainTransform;
