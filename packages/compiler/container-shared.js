"use strict";

const path = require("node:path");

const DEFAULT_INCLUDES = ["src/**/*", "packages/**/*"];
const DEFAULT_EXCLUDES = ["**/node_modules/**", "**/*.d.ts", "**/.ts-out/**", "**/out/**"];
const CONTAINER_TYPE_NAMES = new Set(["Map", "ReadonlyMap", "Set", "ReadonlySet"]);
const MAP_TYPE_NAMES = new Set(["Map", "ReadonlyMap"]);
const SET_TYPE_NAMES = new Set(["Set", "ReadonlySet"]);
const ARRAY_TYPE_NAMES = new Set(["Array", "ReadonlyArray"]);
const STRING_TYPE_NAMES = new Set(["String"]);

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function escapeRegExp(text) {
  return text.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegExp(pattern) {
  const normalized = normalizePath(pattern);
  let out = "^";

  for (let index = 0; index < normalized.length; ) {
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

function getProjectRoot(options) {
  if (options !== undefined && typeof options.projectRoot === "string" && options.projectRoot.length > 0) {
    return path.resolve(options.projectRoot);
  }

  return process.cwd();
}

function toRelativeProjectPath(projectRoot, fileName) {
  const relativePath = normalizePath(path.relative(projectRoot, path.resolve(fileName)));
  return relativePath.length > 0 ? relativePath : ".";
}

function compilePatterns(patterns) {
  return patterns.map((pattern) => globToRegExp(pattern));
}

function matchesAny(patterns, value) {
  return patterns.some((pattern) => pattern.test(value));
}

function createFileMatcher(config, options) {
  const projectRoot = getProjectRoot(options);
  const includePatterns = Array.isArray(config.include) && config.include.length > 0 ? config.include : DEFAULT_INCLUDES;
  const excludePatterns = DEFAULT_EXCLUDES.concat(Array.isArray(config.exclude) ? config.exclude : []);
  const includeMatchers = compilePatterns(includePatterns);
  const excludeMatchers = compilePatterns(excludePatterns);

  return (fileName) => {
    if (typeof fileName !== "string" || fileName.length === 0) {
      return false;
    }

    const relativePath = toRelativeProjectPath(projectRoot, fileName);
    if (relativePath === ".." || relativePath.startsWith("../")) {
      return false;
    }

    if (matchesAny(excludeMatchers, relativePath)) {
      return false;
    }

    return matchesAny(includeMatchers, relativePath);
  };
}

function getTypeNames(type) {
  const names = new Set();

  const pushSymbol = (symbol) => {
    if (symbol !== undefined && typeof symbol.getName === "function") {
      names.add(symbol.getName());
    }
  };

  const collect = (current) => {
    if (current === undefined || current === null) {
      return;
    }

    pushSymbol(current.aliasSymbol);
    pushSymbol(current.symbol);

    if (Array.isArray(current.types)) {
      for (const nested of current.types) {
        collect(nested);
      }
    }
  };

  collect(type);
  return names;
}

function hasTypeName(typeNames, expectedNames) {
  for (const typeName of typeNames) {
    if (expectedNames.has(typeName)) {
      return true;
    }
  }
  return false;
}

function isArrayType(ts, checker, type) {
  type = checker.getNonNullableType(type);
  const apparentType = checker.getApparentType(type);
  if (typeof checker.isArrayType === "function" && checker.isArrayType(apparentType)) {
    return true;
  }

  if (typeof checker.isTupleType === "function" && checker.isTupleType(apparentType)) {
    return true;
  }

  return builtinSymbol(apparentType.symbol, ARRAY_TYPE_NAMES) ||
    (type.isUnion() && type.types.every(part => isArrayType(ts, checker, part)));
}

function isStringType(ts, checker, type) {
  type = checker.getNonNullableType(type);
  const apparentType = checker.getApparentType(type);
  if (((type.flags | apparentType.flags) & ts.TypeFlags.StringLike) !== 0) {
    return true;
  }

  return builtinSymbol(apparentType.symbol, STRING_TYPE_NAMES) ||
    (type.isUnion() && type.types.every(part => isStringType(ts, checker, part)));
}

function builtinSymbol(symbol, names) {
  return symbol && names.has(symbol.getName()) && symbol.declarations?.some(d => {
    const file = d.getSourceFile();
    return file.isDeclarationFile && (!file.externalModuleIndicator || file.hasNoDefaultLib);
  });
}

function isMapType(checker, type) {
  return builtinSymbol(checker.getApparentType(type).symbol, MAP_TYPE_NAMES);
}

function isSetType(checker, type) {
  return builtinSymbol(checker.getApparentType(type).symbol, SET_TYPE_NAMES);
}

const publicModule = "@clock-p/runtime/containers";

function countedSymbolKind(ts, checker, symbol) {
  // Import/export aliases resolve to the declaration shared by the type and constructor.
  if (!symbol) return;
  if (symbol.flags & ts.SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  const name = symbol.getName();
  if (name !== "CountedMap" && name !== "CountedSet") return;
  for (const decl of symbol.declarations ?? []) {
    const file = normalizePath(decl.getSourceFile().fileName);
    const module = ts.findAncestor(decl, ts.isModuleDeclaration);
    if (module?.name?.text === publicModule ||
        /(?:^|\/)(?:@clock-p|packages)\/runtime\/containers\.d\.ts$/.test(file) ||
        (ts.getJSDocTags(decl).some(tag => tag.tagName.text === "countedContainer") &&
          path.basename(file).replace(/(?:\.roblox)?\.ts$/, "") === name)) {
      return name === "CountedMap" ? "counted-map" : "counted-set";
    }
  }
}

function countedTypeKind(ts, checker, type) {
  if (!type) return;
  return countedSymbolKind(ts, checker, type.aliasSymbol) ?? countedSymbolKind(ts, checker, type.symbol)
    ?? (type.isTypeParameter() ? countedTypeKind(ts, checker, checker.getBaseConstraintOfType(type)) : undefined);
}

function isContainerType(checker, type) {
  return hasTypeName(getTypeNames(checker.getApparentType(type)), CONTAINER_TYPE_NAMES);
}

function getDirectContainerKind(ts, checker, type) {
  if (isArrayType(ts, checker, type)) {
    return "array";
  }

  if (isStringType(ts, checker, type)) {
    return "string";
  }

  const counted = countedTypeKind(ts, checker, type);
  if (counted) return counted;

  if (isMapType(checker, type)) {
    return "map";
  }

  if (isSetType(checker, type)) {
    return "set";
  }

  return undefined;
}

function unwrapExpression(ts, expression) {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    (typeof ts.isSatisfiesExpression === "function" && ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function getDeclaredContainerKindFromTypeNode(ts, checker, typeNode) {
  if (typeNode === undefined || typeNode === null) {
    return undefined;
  }

  if (ts.isParenthesizedTypeNode(typeNode) || ts.isTypeOperatorNode(typeNode)) {
    return getDeclaredContainerKindFromTypeNode(ts, checker, typeNode.type);
  }

  if (ts.isTypeReferenceNode(typeNode)) {
    const counted = countedSymbolKind(ts, checker, checker.getSymbolAtLocation(typeNode.typeName));
    if (counted) return counted;

    const symbol = checker.getSymbolAtLocation(typeNode.typeName);
    if (builtinSymbol(symbol, MAP_TYPE_NAMES)) {
      return "map";
    }

    if (builtinSymbol(symbol, SET_TYPE_NAMES)) {
      return "set";
    }
  }

  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    for (const nested of typeNode.types) {
      const nestedKind = getDeclaredContainerKindFromTypeNode(ts, checker, nested);
      if (nestedKind !== undefined) {
        return nestedKind;
      }
    }
  }

  return undefined;
}

function resolveContainerKindFromExpression(ts, checker, expression, seenDeclarations, depth) {
  if (depth > 4) {
    return undefined;
  }

  const unwrappedExpression = unwrapExpression(ts, expression);
  const directKind = getDirectContainerKind(ts, checker, checker.getTypeAtLocation(unwrappedExpression));

  if (ts.isIdentifier(unwrappedExpression)) {
    const symbol = checker.getSymbolAtLocation(unwrappedExpression);
    const declaration = symbol !== undefined ? symbol.valueDeclaration : undefined;
    if (declaration !== undefined && !seenDeclarations.has(declaration)) {
      seenDeclarations.add(declaration);
      const declaredKind = getDeclaredContainerKindFromTypeNode(ts, checker, declaration.type);
      if (declaredKind !== undefined) {
        if (declaredKind === "counted-map" || declaredKind === "counted-set") {
          return declaredKind;
        }

        if (directKind === undefined) {
          return declaredKind;
        }
      }
      if ((ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) && declaration.initializer !== undefined) {
        const resolvedKind = resolveContainerKindFromExpression(ts, checker, declaration.initializer, seenDeclarations, depth + 1);
        if (resolvedKind !== undefined) {
          return resolvedKind;
        }
      }
    }
  }

  if (ts.isPropertyAccessExpression(unwrappedExpression)) {
    const symbol = checker.getSymbolAtLocation(unwrappedExpression.name);
    const declaration = symbol !== undefined ? symbol.valueDeclaration : undefined;
    if (declaration !== undefined && !seenDeclarations.has(declaration)) {
      seenDeclarations.add(declaration);
      const declaredKind = getDeclaredContainerKindFromTypeNode(ts, checker, declaration.type);
      if (declaredKind !== undefined) {
        if (declaredKind === "counted-map" || declaredKind === "counted-set") {
          return declaredKind;
        }

        if (directKind === undefined) {
          return declaredKind;
        }
      }
    }
  }

  return directKind;
}

function getContainerKindFromExpression(ts, checker, expression) {
  return resolveContainerKindFromExpression(ts, checker, expression, new Set(), 0);
}

function isWriteAccess(ts, node) {
  const parent = node.parent;
  if (parent === undefined) {
    return false;
  }

  if (ts.isBinaryExpression(parent) && parent.left === node) {
    const operator = parent.operatorToken.kind;
    return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
  }

  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operand === node && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
  }

  if (ts.isDeleteExpression(parent)) {
    return parent.expression === node;
  }

  return false;
}

function publicCounted(type) {
  return type?.symbol?.declarations?.some(d => {
    const file = normalizePath(d.getSourceFile().fileName);
    return /(?:^|\/)(?:@clock-p|packages)\/runtime\/containers\.d\.ts$/.test(file)
      && ["CountedMap", "CountedSet"].includes(type.symbol.getName());
  });
}

const mutations = new Set(["set", "add", "delete", "clear"]);
const facadeMembers = ["size", "get", "has", "forEach", ...mutations];
function erasesFacade(ts, checker, target) {
  if (target) target = checker.getNonNullableType(target);
  return target && !countedTypeKind(ts, checker, target) &&
    facadeMembers.some(name => checker.getPropertyOfType(target, name));
}

function hasContextualDestination(ts, node, p) {
  if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.arguments?.includes(node);
  if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyDeclaration(p))
    return p.type && p.initializer === node;
  if (ts.isArrowFunction(p)) return p.body === node;
  if (ts.isConditionalExpression(p)) return node === p.whenTrue || node === p.whenFalse;
  if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === node;
  if (ts.isPropertyAssignment(p)) return p.initializer === node;
  return ts.isReturnStatement(p) || ts.isArrayLiteralExpression(p) || ts.isShorthandPropertyAssignment(p) && p.name === node;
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

function countedUsageError(ts, checker, node) {
  const p = node.parent;
  if (!p) return;
  function counted(expression) {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(expression));
    return countedTypeKind(ts, checker, type) || type.types?.some(part => countedTypeKind(ts, checker, part));
  }
  if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === publicModule) {
    if (!node.importClause?.namedBindings || !ts.isNamedImports(node.importClause.namedBindings) || node.importClause.name)
      return "use named CountedMap / CountedSet imports";
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier?.text === publicModule)
    return "Counted constructors cannot be re-exported";
  if (ts.isTypeQueryNode(node) && countedSymbolKind(ts, checker, checker.getSymbolAtLocation(node.exprName)))
    return "Counted constructors cannot escape through a type query";
  if (ts.isExportSpecifier(node) && countedSymbolKind(ts, checker, checker.getExportSpecifierLocalTargetSymbol(node)))
    return "Counted constructors cannot be re-exported";
  if (ts.isIdentifier(node) && ts.isInExpressionContext(node) && !ts.isDeclarationName(node)) {
    const symbol = checker.getSymbolAtLocation(node);
    if (countedSymbolKind(ts, checker, symbol) && !(ts.isNewExpression(p) && p.expression === node))
      return "use the Counted constructor directly with new";
  }
  // A brand prevents assigning a raw Map to the facade; the reverse structural assignment
  // to an interface exposing set/add/delete would discard the counting contract.
  if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      publicCounted(checker.getNonNullableType(checker.getTypeFromTypeNode(node.type))) &&
      !publicCounted(checker.getNonNullableType(checker.getTypeAtLocation(node.expression))))
    return "cannot assert an unregistered value to a Counted container";
  const assertion = ts.isAssertionExpression(p) && p.expression === node;
  if (assertion || hasContextualDestination(ts, node, p)) {
    const source = checker.getNonNullableType(checker.getTypeAtLocation(node));
    if (publicCounted(source)) {
      const target = assertion ? checker.getTypeFromTypeNode(p.type) : checker.getContextualType(node);
      if (erasesFacade(ts, checker, target) && !satisfiesKeepsType(ts, checker, node) || assertion &&
          !countedTypeKind(ts, checker, checker.getNonNullableType(target)))
        return "cannot widen a Counted container and lose its count or table operations";
    }
  }
  if (ts.isShorthandPropertyAssignment(node) && countedSymbolKind(ts, checker, checker.getShorthandAssignmentValueSymbol(node)))
    return "Counted constructors cannot escape";
  if (ts.isCallExpression(node) && node.arguments.length && (ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "forEach" || ts.isElementAccessExpression(node.expression) &&
      ts.isStringLiteralLike(node.expression.argumentExpression) && node.expression.argumentExpression.text === "forEach") &&
      publicCounted(checker.getTypeAtLocation(node.expression.expression))) {
    const callback = checker.getTypeAtLocation(node.arguments[0]);
    for (const signature of callback.getCallSignatures()) {
      const self = signature.getParameters()[2];
      if (!self) continue;
      const type = checker.getTypeOfSymbolAtLocation(self, node.arguments[0]);
      if (erasesFacade(ts, checker, type))
        return "cannot widen a Counted forEach receiver to a mutable interface";
    }
  }
  if (ts.isElementAccessExpression(node) && counted(node.expression)) {
    const key = node.argumentExpression;
    if (!ts.isStringLiteralLike(key) || !["get", "has", "forEach"].includes(key.text) ||
        !ts.isCallExpression(p) || p.expression !== node || ts.isOptionalChain(node) || ts.isOptionalChain(p))
      return "indexed Counted access cannot maintain the count; use a direct method or .size";
  }
  if (ts.isPropertyAccessExpression(node) && (node.name.text === "size" || mutations.has(node.name.text)) && counted(node.expression)) {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
    if (type.isUnion() && type.types.some(part => !countedTypeKind(ts, checker, part)))
      return "narrow a mixed Counted and native receiver before use";
    if (ts.isOptionalChain(node) || ts.isCallExpression(p) && p.expression === node && ts.isOptionalChain(p))
      return "optional Counted access is unsupported; narrow the receiver first";
    if (node.name.text === "size") {
      if (isWriteAccess(ts, node) || ts.isCallExpression(p) && p.expression === node) return "Counted size is a read-only number";
    } else if (!ts.isCallExpression(p) || p.expression !== node) return "call the Counted mutation directly";
  }
  if ((ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) && counted(node) ||
      (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) && ts.isAssignmentTarget(node) &&
        countedTypeKind(ts, checker, checker.getNonNullableType(checker.getTypeOfAssignmentPattern(node))) ||
      ts.isSpreadAssignment(node) && counted(node.expression))
    return "Counted containers cannot be destructured or spread into objects";
}

function makeSpanKey(start, length) {
  return `${start}:${length}`;
}

module.exports = {
  DEFAULT_INCLUDES,
  DEFAULT_EXCLUDES,
  createFileMatcher,
  getContainerKindFromExpression,
  getDirectContainerKind,
  getProjectRoot,
  isArrayType,
  publicCounted,
  countedUsageError,
  countedSymbolKind,
  countedTypeKind,
  publicModule,
  isCountedMapType: (checker, type) => countedTypeKind(require("typescript"), checker, type) === "counted-map",
  isCountedSetType: (checker, type) => countedTypeKind(require("typescript"), checker, type) === "counted-set",
  isMapType,
  isSetType,
  isStringType,
  isContainerType,
  isWriteAccess,
  makeSpanKey,
  normalizePath,
  toRelativeProjectPath,
};
