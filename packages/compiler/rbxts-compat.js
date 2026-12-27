"use strict";

const path = require("node:path");

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function escapeRegExp(text) {
  return text.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegExp(pattern) {
  const normalized = normalizePath(pattern);
  let out = "^";

  for (let index = 0; index < normalized.length;) {
    const char = normalized[index];
    if (char === "*") {
      const next = normalized[index + 1];
      const afterNext = normalized[index + 2];
      if (next === "*" && afterNext === "/") {
        out += "(?:.*/)?";
        index += 3;
        continue;
      }
      if (next === "*") {
        out += ".*";
        index += 2;
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }

    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }

    out += escapeRegExp(char);
    index += 1;
  }

  out += "$";
  return new RegExp(out);
}

function createFileMatcher(config) {
  const projectRoot = config !== undefined && typeof config.projectRoot === "string" && config.projectRoot.length > 0
    ? path.resolve(config.projectRoot)
    : process.cwd();
  const includePatterns = Array.isArray(config?.include) && config.include.length > 0 ? config.include : ["src/**/*", "packages/**/*"];
  const excludePatterns = ["**/node_modules/**", "**/*.d.ts"].concat(Array.isArray(config?.exclude) ? config.exclude : []);
  const includeMatchers = includePatterns.map(globToRegExp);
  const excludeMatchers = excludePatterns.map(globToRegExp);

  return (fileName) => {
    const relativePath = normalizePath(path.relative(projectRoot, path.resolve(fileName)));
    if (relativePath === ".." || relativePath.startsWith("../")) {
      return false;
    }
    if (excludeMatchers.some((matcher) => matcher.test(relativePath))) {
      return false;
    }
    return includeMatchers.some((matcher) => matcher.test(relativePath));
  };
}

function createRobloxCompatTransform(program, config, extras) {
  const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
  const checker = program !== undefined && typeof program.getTypeChecker === "function" ? program.getTypeChecker() : undefined;
  if (checker === undefined) {
    throw new Error("[rbxts-compat] transform requires a program type checker.");
  }
  const fileMatcher = createFileMatcher(config ?? {});
  const visitMacro = extras?.createMacroVisitor?.({ ts, checker });

  return (context) => {
    const { factory } = context;

    function isScopeBoundary(node) {
      return ts.isSourceFile(node)
        || ts.isBlock(node)
        || ts.isModuleBlock(node)
        || ts.isFunctionLike(node)
        || ts.isCatchClause(node)
        || ts.isForStatement(node)
        || ts.isForInStatement(node)
        || ts.isForOfStatement(node);
    }

    function collectBindingNames(name, target) {
      if (ts.isIdentifier(name)) {
        target.add(name.text);
        return;
      }

      if (ts.isArrayBindingPattern(name) || ts.isObjectBindingPattern(name)) {
        for (const element of name.elements) {
          if (ts.isBindingElement(element)) {
            collectBindingNames(element.name, target);
          }
        }
      }
    }

    function collectScopeBindings(node, target) {
      function scan(current) {
        if (current !== node && isScopeBoundary(current)) {
          return;
        }

        if (ts.isVariableDeclaration(current) || ts.isParameter(current) || ts.isBindingElement(current)) {
          collectBindingNames(current.name, target);
        } else if ((ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)) && current.name) {
          target.add(current.name.text);
        } else if (ts.isCatchClause(current) && current.variableDeclaration) {
          collectBindingNames(current.variableDeclaration.name, target);
        }

        ts.forEachChild(current, scan);
      }

      ts.forEachChild(node, scan);
    }

    function createScope(parent) {
      return { parent, bindings: new Set() };
    }

    function isShadowed(scope, name) {
      let current = scope;
      while (current !== undefined) {
        if (current.bindings.has(name)) {
          return true;
        }
        current = current.parent;
      }
      return false;
    }

    function createStringIndexSignatureType() {
      return factory.createTypeLiteralNode([
        factory.createIndexSignature(
          undefined,
          [
            factory.createParameterDeclaration(
              undefined,
              undefined,
              factory.createIdentifier("key"),
              undefined,
              factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
              undefined,
            ),
          ],
          factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
        ),
      ]);
    }

    function createPrototypeSlotAccess(classExpr, memberExpr) {
      const castTarget = factory.createAsExpression(
        factory.createAsExpression(classExpr, factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
        createStringIndexSignatureType(),
      );
      return factory.createElementAccessExpression(castTarget, memberExpr);
    }

    function getPrototypeMemberAccess(node) {
      if (ts.isPropertyAccessExpression(node)) {
        const protoExpr = node.expression;
        if (ts.isPropertyAccessExpression(protoExpr) && ts.isIdentifier(protoExpr.name) && protoExpr.name.text === "prototype") {
          return {
            classExpr: protoExpr.expression,
            memberExpr: factory.createStringLiteral(node.name.text),
          };
        }
        return undefined;
      }

      if (!ts.isElementAccessExpression(node)) {
        return undefined;
      }

      const protoExpr = node.expression;
      if (!ts.isPropertyAccessExpression(protoExpr) || !ts.isIdentifier(protoExpr.name) || protoExpr.name.text !== "prototype") {
        return undefined;
      }
      if (node.argumentExpression === undefined) {
        return undefined;
      }

      return {
        classExpr: protoExpr.expression,
        memberExpr: node.argumentExpression,
      };
    }

    function transformPrototypeAssignment(node, scope) {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
        return undefined;
      }

      const left = getPrototypeMemberAccess(node.left);
      const right = getPrototypeMemberAccess(node.right);
      if (left === undefined || right === undefined) {
        return undefined;
      }

      const leftClassExpr = ts.visitNode(left.classExpr, (child) => visitNode(child, scope, node));
      const leftMemberExpr = ts.visitNode(left.memberExpr, (child) => visitNode(child, scope, node));
      const rightClassExpr = ts.visitNode(right.classExpr, (child) => visitNode(child, scope, node));
      const rightMemberExpr = ts.visitNode(right.memberExpr, (child) => visitNode(child, scope, node));

      return factory.createBinaryExpression(
        createPrototypeSlotAccess(leftClassExpr, leftMemberExpr),
        node.operatorToken,
        createPrototypeSlotAccess(rightClassExpr, rightMemberExpr),
      );
    }

    function visitNode(node, scope, parentNode) {
      const nextScope = isScopeBoundary(node) ? createScope(scope) : scope;
      if (nextScope !== scope) {
        collectScopeBindings(node, nextScope.bindings);
      }

      const prototypeAssignment = transformPrototypeAssignment(node, nextScope);
      if (prototypeAssignment !== undefined) {
        return prototypeAssignment;
      }

      const replacement = visitMacro?.(node, parentNode);
      if (replacement !== undefined) return replacement;

      if (ts.isThrowStatement(node) && node.expression && ts.isNewExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        if (!isShadowed(nextScope, node.expression.expression.text) && node.expression.expression.text === "Error") {
          const message = node.expression.arguments && node.expression.arguments.length > 0
            ? ts.visitNode(node.expression.arguments[0], (child) => visitNode(child, nextScope, node))
            : factory.createStringLiteral("");
          return factory.updateThrowStatement(node, message);
        }
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (!isShadowed(nextScope, node.expression.text) && node.expression.text === "String" && node.arguments.length === 1) {
          const arg = ts.visitNode(node.arguments[0], (child) => visitNode(child, nextScope, node));
          return factory.createCallExpression(factory.createIdentifier("tostring"), undefined, [arg]);
        }
      }

      return ts.visitEachChild(node, (child) => visitNode(child, nextScope, node), context);
    }

    return (sourceFile) => {
      if (sourceFile.isDeclarationFile || !fileMatcher(sourceFile.fileName)) {
        return sourceFile;
      }

      return ts.visitNode(sourceFile, (node) => visitNode(node, undefined, undefined));
    };
  };
}

module.exports = createRobloxCompatTransform;
module.exports.createRobloxCompatTransform = createRobloxCompatTransform;
module.exports.version = 1;
