"use strict";

const sharedRulesHint = "（共享源码规则速查见 @clock-p/primitives/README.md#共享源码速查表）";
const hostPackage = /^@clock-p\/roblox-|^@roblox-|^@clock-p\/[^/]+\/(?:roblox|web|node|rapier)(?:\/|$)/;

// Inspect the author's syntax before type-only imports disappear or a transform inserts backend imports.
function checkPortableImports(ts, file) {
    function visit(node) {
        let specifier;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            specifier = node.moduleSpecifier;
        } else if (ts.isExternalModuleReference(node)) {
            specifier = node.expression;
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            specifier = node.argument.literal;
        } else if (ts.isCallExpression(node)) {
            const callee = ts.skipOuterExpressions(node.expression);
            if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
                const arg = node.arguments[0];
                if (arg) specifier = ts.skipOuterExpressions(arg);
            }
        }
        if (specifier && ts.isStringLiteralLike(specifier) && hostPackage.test(specifier.text)) {
            const { line, character } = file.getLineAndCharacterOfPosition(specifier.getStart(file));
            throw Error(`${file.fileName}:${line + 1}:${character + 1} 跨端源码禁止导入单端模块 ${specifier.text}。请使用跨端入口，单端适配留在 src/roblox/、web/ 或 server/。${sharedRulesHint}`);
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
}

module.exports = { checkPortableImports, sharedRulesHint };
