"use strict";

const { getMathOperation, lowerRobloxMathOperation, lowerRobloxMathType } = require("@clock-p/platform-math/transform");
const path = require("node:path");
const {
  getSourceDefinitionKey,
  registerTsCompilerModule: registerSourceIdentityTsCompilerModule,
  resolveSourceDefinition,
  resolveSourceDefinitionFromSymbol,
} = require("./source-identity.js");
const {
  getPackageBoundaryForFile,
  registerTsCompilerModule: registerPublicAccessTsCompilerModule,
  resolvePublicImportProvenance,
  resolveUniquePublicAccessPath,
} = require("./public-access.js");
const {
  createFreshAllocator: createSharedFreshAllocator,
  createNamespaceImportManager,
} = require("./import-manager.js");
const { runtimeRoot } = require("./runtime-source.js");

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function createInlineTransform(program, config, extras) {
  if (config?.target !== "roblox") {
    return () => (sourceFile) => sourceFile;
  }
  const DEFAULT_MAX_INLINE_STATEMENTS = 10;
  const MIN_ALLOWED_INLINE_STATEMENTS = 1;
  const MAX_ALLOWED_INLINE_STATEMENTS = 200;
  const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
  registerSourceIdentityTsCompilerModule(ts);
  registerPublicAccessTsCompilerModule(ts);
  const checker = program !== undefined && typeof program.getTypeChecker === "function" ? program.getTypeChecker() : undefined;
  if (checker === undefined) {
    throw new Error("[inline] inline transform requires a program type checker.");
  }
  const sourceFileByName = new Map();
  const inlineInfoByKey = new Map();
  const inlineMethodNames = new Set();
  const inlineSummaryByKey = new Map();
  const sourceDeclarationByKey = new Map();
  const inlineParameterFactsByKey = new Map();
  const mayContainInlineCallByNode = new WeakMap();
  const markerRoot = runtimeRoot(program);
  const canonicalInlineSourceKey = getSourceDefinitionKey({
    filePath: normalizePath(path.join(markerRoot, "inline.ts")),
    pathFromModuleRoot: ["inline"],
  });
  const canonicalFlattenClassSourceKey = getSourceDefinitionKey({
    filePath: normalizePath(path.join(markerRoot, "flatten-class.ts")),
    pathFromModuleRoot: ["FlattenClass"],
  });
  for (const sourceFile of program.getSourceFiles()) {
    sourceFileByName.set(normalizePath(sourceFile.fileName), sourceFile);
  }

  function formatNodeLocation(node) {
    const sourceFile = typeof node.getSourceFile === "function" ? node.getSourceFile() : undefined;
    if (sourceFile === undefined) {
      return "<unknown>";
    }
    const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile, false));
    const relativePath = normalizePath(path.relative(process.cwd(), sourceFile.fileName));
    return relativePath + ":" + (position.line + 1) + ":" + (position.character + 1);
  }

  function throwInlineError(node, message) {
    throw new Error("[inline] " + formatNodeLocation(node) + " " + message);
  }

  function createInvalidSummary(kind, message) {
    return {
      classification: "invalid",
      hasThrow: false,
      inlineCalls: [],
      parameterCount: 0,
      baseCost: 0,
      recursiveBaseCostLowerBound: 0,
      maxStatements: DEFAULT_MAX_INLINE_STATEMENTS,
      runtimeDependencies: [],
      ambientGlobalDependencies: [],
      invalidReason: message,
      expressionShape: false,
      finalized: true,
    };
  }

  function getDecorators(node) {
    if (typeof ts.canHaveDecorators === "function" && ts.canHaveDecorators(node)) {
      return ts.getDecorators(node) ?? [];
    }
    return node.decorators ?? [];
  }

  function getAliasedSymbol(symbol) {
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      return checker.getAliasedSymbol(symbol);
    }
    return symbol;
  }

  function getImportLikeModuleSpecifier(declaration) {
    if (declaration === undefined) {
      return undefined;
    }
    if (ts.isImportSpecifier(declaration)) {
      const importDeclaration = declaration.parent.parent.parent;
      return ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier
        : undefined;
    }
    if (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) {
      const importDeclaration = declaration.parent.parent;
      return ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier
        : undefined;
    }
    return undefined;
  }

  function createPackageModuleSpecifier(packageName, accessPath) {
    return accessPath === "." ? packageName : packageName + "/" + accessPath.slice(2);
  }

  function isCanonicalInlineMarkerExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol === undefined || aliasedSymbol.getName() !== "inline") {
      return false;
    }
    const rawDeclaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    const importModuleSpecifier = getImportLikeModuleSpecifier(rawDeclaration);
    if (importModuleSpecifier !== undefined) {
      const provenance = resolvePublicImportProvenance(program, targetExpression.getSourceFile().fileName, importModuleSpecifier.text, "inline");
      return provenance !== undefined && provenance.sourceKey === canonicalInlineSourceKey;
    }
    const sourceDefinition = tryResolveSourceDefinitionFromSymbol(aliasedSymbol);
    return sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalInlineSourceKey;
  }

  function isInlineLikeDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol !== undefined && aliasedSymbol.getName() === "inline") {
      return true;
    }
    return ts.isIdentifier(targetExpression) && targetExpression.text === "inline";
  }

  function isFlattenClassDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol === undefined || aliasedSymbol.getName() !== "FlattenClass") {
      return false;
    }
    const rawDeclaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    const importModuleSpecifier = getImportLikeModuleSpecifier(rawDeclaration);
    if (importModuleSpecifier !== undefined) {
      const provenance = resolvePublicImportProvenance(program, targetExpression.getSourceFile().fileName, importModuleSpecifier.text, "FlattenClass");
      return provenance !== undefined && provenance.sourceKey === canonicalFlattenClassSourceKey;
    }
    const sourceDefinition = tryResolveSourceDefinitionFromSymbol(aliasedSymbol);
    return sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalFlattenClassSourceKey;
  }

  function classifyInlineDecorator(decorator) {
    if (isCanonicalInlineMarkerExpression(decorator.expression)) {
      return "canonical";
    }
    if (isInlineLikeDecoratorExpression(decorator.expression)) {
      return "invalid-inline";
    }
    return "other";
  }

  function hasInlineDecorator(node) {
    return getDecorators(node).some((decorator) => classifyInlineDecorator(decorator) === "canonical");
  }

  function getCanonicalInlineDecorator(node) {
    return getDecorators(node).find((decorator) => classifyInlineDecorator(decorator) === "canonical");
  }

  function getModifiersWithoutInlineDecorator(node) {
    const modifiers = node.modifiers;
    if (modifiers === undefined) {
      return undefined;
    }
    const nonDecoratorModifiers = modifiers.filter((modifier) => modifier.kind !== ts.SyntaxKind.Decorator);
    return nonDecoratorModifiers.length > 0 ? nonDecoratorModifiers : undefined;
  }

  function getCanonicalClassSymbol(identifier) {
    const raw = checker.getSymbolAtLocation(identifier);
    const symbol = getAliasedSymbol(raw);
    if (symbol === undefined) {
      return undefined;
    }
    if ((symbol.flags & ts.SymbolFlags.Class) === 0) {
      return undefined;
    }
    return symbol;
  }

  function isTopLevelClassDeclaration(node) {
    return ts.isClassDeclaration(node) && ts.isSourceFile(node.parent);
  }

  function isInlineMarkerSymbol(symbol) {
    const resolved = getAliasedSymbol(symbol);
    const sourceDefinition = resolved !== undefined ? tryResolveSourceDefinitionFromSymbol(resolved) : undefined;
    return resolved !== undefined && resolved.getName() === "inline" && sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalInlineSourceKey;
  }

  function removeCanonicalInlineImport(node, factory) {
    const importClause = node.importClause;
    if (importClause === undefined || importClause.namedBindings === undefined) {
      return node;
    }
    if (ts.isNamespaceImport(importClause.namedBindings)) {
      return isInlineMarkerOnlyImport(node) ? undefined : node;
    }
    if (!ts.isNamedImports(importClause.namedBindings)) {
      return node;
    }
    const keptElements = importClause.namedBindings.elements.filter((element) => {
      const symbol = checker.getSymbolAtLocation(element.name);
      return !isInlineMarkerSymbol(symbol);
    });
    if (keptElements.length === importClause.namedBindings.elements.length) {
      return node;
    }
    const nextImportClause = keptElements.length > 0 || importClause.name !== undefined
      ? factory.updateImportClause(importClause, importClause.isTypeOnly, importClause.name, keptElements.length > 0 ? factory.updateNamedImports(importClause.namedBindings, keptElements) : undefined)
      : undefined;
    if (nextImportClause === undefined) {
      return undefined;
    }
    return factory.updateImportDeclaration(node, node.modifiers, nextImportClause, node.moduleSpecifier, node.assertClause);
  }

  function getMemberNameText(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return name.text;
    }
    return undefined;
  }

  function isIdentifierParameter(parameter) {
    return ts.isIdentifier(parameter.name) && parameter.dotDotDotToken === undefined && parameter.initializer === undefined;
  }

  function isTopLevelConstVariableDeclaration(node) {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) {
      return false;
    }
    const declarationList = node.parent;
    const statement = declarationList !== undefined ? declarationList.parent : undefined;
    return ts.isVariableDeclarationList(declarationList)
      && ts.isVariableStatement(statement)
      && ts.isSourceFile(statement.parent)
      && (declarationList.flags & ts.NodeFlags.Const) !== 0;
  }

  function hasExportModifier(node) {
    return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
  }

  function getExportedRuntimeDeclarationInfo(declaration) {
    if (declaration === undefined) {
      return undefined;
    }
    if (ts.isFunctionDeclaration(declaration) && declaration.name !== undefined && ts.isSourceFile(declaration.parent) && hasExportModifier(declaration) && !declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
    }
    if ((ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)) && declaration.name !== undefined && ts.isSourceFile(declaration.parent) && hasExportModifier(declaration) && !declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
    }
    if (isTopLevelConstVariableDeclaration(declaration)) {
      const statement = declaration.parent.parent;
      if (hasExportModifier(statement)) {
        return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
      }
    }
    const declarationName = (ts.isFunctionDeclaration(declaration)
      || ts.isClassDeclaration(declaration)
      || ts.isEnumDeclaration(declaration)
      || ts.isVariableDeclaration(declaration))
      && declaration.name !== undefined
      && ts.isIdentifier(declaration.name)
      ? declaration.name
      : undefined;
    if (declarationName === undefined) {
      return undefined;
    }
    const declarationSymbol = getAliasedSymbol(checker.getSymbolAtLocation(declarationName));
    if (declarationSymbol === undefined) {
      return undefined;
    }
    const namedExports = [];
    for (const statement of declaration.getSourceFile().statements) {
      if (!ts.isExportDeclaration(statement)
        || statement.moduleSpecifier !== undefined
        || statement.exportClause === undefined
        || !ts.isNamedExports(statement.exportClause)) {
        continue;
      }
      for (const element of statement.exportClause.elements) {
        const exportSymbol = getAliasedSymbol(checker.getSymbolAtLocation(element.name));
        if (exportSymbol === declarationSymbol) {
          namedExports.push(element.name.text);
        }
      }
    }
    const preferredExportName = namedExports.includes(declarationName.text)
      ? declarationName.text
      : namedExports.length === 1
        ? namedExports[0]
        : undefined;
    if (preferredExportName !== undefined) {
      return { sourceFile: declaration.getSourceFile(), exportName: preferredExportName };
    }
    return undefined;
  }

  function isStaticPropertyDeclaration(node) {
    return ts.isPropertyDeclaration(node) && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
  }

  function isStaticRuntimePropertyAccess(node) {
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    const ownerSymbol = getCanonicalClassSymbol(node.expression);
    if (ownerSymbol === undefined) {
      return false;
    }
    const memberSymbol = checker.getSymbolAtLocation(node.name);
    const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
    return declaration !== undefined && isStaticPropertyDeclaration(declaration);
  }

  function isEnumMemberAccess(node) {
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    const memberSymbol = checker.getSymbolAtLocation(node.name);
    const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
    return declaration !== undefined && ts.isEnumMember(declaration);
  }

  function isAllowedRuntimePropertyAccess(node) {
    return isStaticRuntimePropertyAccess(node) || isEnumMemberAccess(node);
  }

  const forbiddenAmbientGlobalRoots = new Set([
    "script",
    "plugin",
    "require",
    "module",
    "exports",
    "__dirname",
    "__filename",
    "eval",
    "getfenv",
    "setfenv",
    "load",
    "loadstring",
    "globalThis",
    "window",
    "self",
    "global",
    "_G",
    "shared",
  ]);
  const forbiddenAmbientGlobalMembers = new Map([
    ["debug", new Set(["info", "traceback"])],
    ["Error", new Set(["captureStackTrace"])],
    ["console", new Set(["trace"])],
  ]);
  const ambientGlobalInfoBySymbol = new Map();
  const hygienicAmbientGlobalNames = new Set(["buffer"]);
  const bindingMayBeReassignedBySymbol = new Map();
  const writtenValueSymbolsBySourceFile = new WeakMap();

  function getIdentifierValueSymbol(identifier) {
    if (identifier.parent !== undefined
      && ts.isShorthandPropertyAssignment(identifier.parent)
      && identifier.parent.name === identifier) {
      return checker.getShorthandAssignmentValueSymbol(identifier.parent) ?? checker.getSymbolAtLocation(identifier);
    }
    return checker.getSymbolAtLocation(identifier);
  }

  function isRuntimeValueDeclaration(node) {
    return ts.isVariableDeclaration(node)
      || ts.isFunctionDeclaration(node)
      || ts.isClassDeclaration(node)
      || ts.isEnumDeclaration(node)
      || ts.isModuleDeclaration(node);
  }

  function isAmbientDeclarationNode(node) {
    if (node.getSourceFile().isDeclarationFile) {
      return true;
    }
    if ((ts.getCombinedNodeFlags(node) & ts.NodeFlags.Ambient) !== 0) {
      return true;
    }
    return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true;
  }

  function getTopLevelDeclarationStatement(node) {
    let current = node;
    while (current.parent !== undefined
      && (ts.isVariableDeclarationList(current.parent)
        || ts.isVariableStatement(current.parent)
        || ts.isExportAssignment(current.parent))) {
      current = current.parent;
    }
    return current;
  }

  function isDeclarationInAmbientGlobalScope(node) {
    const topLevel = getTopLevelDeclarationStatement(node);
    const parent = topLevel.parent;
    if (ts.isSourceFile(parent)) {
      return !ts.isExternalModule(parent) && isAmbientDeclarationNode(topLevel);
    }
    if (ts.isModuleBlock(parent)
      && ts.isModuleDeclaration(parent.parent)
      && (parent.parent.flags & ts.NodeFlags.GlobalAugmentation) !== 0) {
      return isAmbientDeclarationNode(topLevel) || isAmbientDeclarationNode(parent.parent);
    }
    return false;
  }

  function getAmbientGlobalInfo(identifier) {
    const rawSymbol = getIdentifierValueSymbol(identifier);
    if (rawSymbol === undefined || (rawSymbol.flags & ts.SymbolFlags.Alias) !== 0 || (rawSymbol.flags & ts.SymbolFlags.Value) === 0) {
      return undefined;
    }
    if (ambientGlobalInfoBySymbol.has(rawSymbol)) {
      return ambientGlobalInfoBySymbol.get(rawSymbol);
    }
    const declarations = rawSymbol.declarations ?? [];
    const valueDeclarations = declarations.filter(isRuntimeValueDeclaration);
    const declarationlessLanguageGlobal = declarations.length === 0
      && (identifier.text === "undefined" || forbiddenAmbientGlobalRoots.has(identifier.text));
    if (!declarationlessLanguageGlobal
      && (valueDeclarations.length === 0 || !valueDeclarations.every(isDeclarationInAmbientGlobalScope))) {
      ambientGlobalInfoBySymbol.set(rawSymbol, undefined);
      return undefined;
    }
    const info = {
      name: identifier.text,
      symbol: rawSymbol,
      originalNode: identifier,
      declarationFiles: valueDeclarations.map((declaration) => normalizePath(declaration.getSourceFile().fileName)),
    };
    ambientGlobalInfoBySymbol.set(rawSymbol, info);
    return info;
  }

  function isUnsafeDynamicType(type) {
    return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 || type.intrinsicName === "error";
  }

  function assertKnownAmbientType(node, purpose) {
    const type = checker.getTypeAtLocation(node);
    if (isUnsafeDynamicType(type)) {
      throwInlineError(node, "ambient global " + purpose + " cannot use any, unknown, or an unresolved error type.");
    }
    return type;
  }

  function assertNonCallableAmbientValue(node) {
    const type = assertKnownAmbientType(node, "value read");
    function mayContainCallableOrConstructable(current, seen = new Set()) {
      if (seen.has(current)) {
        return false;
      }
      seen.add(current);
      if (current.getCallSignatures().length > 0 || current.getConstructSignatures().length > 0) {
        return true;
      }
      if ((current.flags & (ts.TypeFlags.Union | ts.TypeFlags.Intersection)) !== 0) {
        return current.types.some((constituent) => mayContainCallableOrConstructable(constituent, seen));
      }
      return false;
    }
    if (mayContainCallableOrConstructable(type)) {
      throwInlineError(node, "ambient global callable or constructable values cannot be extracted.");
    }
  }

  function isAssignmentOperator(kind) {
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
  }

  const inlineCompoundBinaryOperatorByAssignmentOperator = new Map([
    [ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.PlusToken],
    [ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.MinusToken],
    [ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.AsteriskToken],
    [ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.AsteriskAsteriskToken],
    [ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.SlashToken],
    [ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.PercentToken],
    [ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.LessThanLessThanToken],
    [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanToken],
    [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken],
    [ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.AmpersandToken],
    [ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.BarToken],
    [ts.SyntaxKind.CaretEqualsToken, ts.SyntaxKind.CaretToken],
  ]);

  function isSupportedInlineAssignmentOperator(kind) {
    return kind === ts.SyntaxKind.EqualsToken || inlineCompoundBinaryOperatorByAssignmentOperator.has(kind);
  }

  function isWriteTarget(node) {
    let current = node;
    while (current.parent !== undefined) {
      const parent = current.parent;
      if (ts.isBinaryExpression(parent) && parent.left === current && isAssignmentOperator(parent.operatorToken.kind)) {
        return true;
      }
      if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
        && parent.operand === current
        && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) {
        return true;
      }
      if (ts.isDeleteExpression(parent) && parent.expression === current) {
        return true;
      }
      if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === current) {
        return true;
      }
      if (ts.isParenthesizedExpression(parent)
        || ts.isAsExpression(parent)
        || ts.isTypeAssertionExpression(parent)
        || ts.isNonNullExpression(parent)
        || ts.isSatisfiesExpression?.(parent)
        || ts.isArrayLiteralExpression(parent)
        || ts.isObjectLiteralExpression(parent)
        || ts.isPropertyAssignment(parent)
        || ts.isShorthandPropertyAssignment(parent)
        || ts.isSpreadElement(parent)) {
        current = parent;
        continue;
      }
      return false;
    }
    return false;
  }

  function isConstBindingDeclaration(node) {
    let current = node;
    while (current.parent !== undefined && !ts.isVariableDeclarationList(current.parent)) {
      if (!ts.isVariableDeclaration(current.parent) && !ts.isBindingElement(current.parent)) {
        break;
      }
      current = current.parent;
    }
    return current.parent !== undefined
      && ts.isVariableDeclarationList(current.parent)
      && (current.parent.flags & ts.NodeFlags.Const) !== 0;
  }

  function identifierBindingMayBeReassigned(identifier) {
    const rawSymbol = getIdentifierValueSymbol(identifier);
    const symbol = getAliasedSymbol(rawSymbol) ?? rawSymbol;
    if (symbol === undefined) {
      return false;
    }
    const cached = bindingMayBeReassignedBySymbol.get(symbol);
    if (cached !== undefined) {
      return cached;
    }
    const declarations = symbol.declarations ?? [];
    if (declarations.some((declaration) => declaration.getSourceFile().isDeclarationFile
      && (ts.isParameter(declaration)
        || (ts.isVariableDeclaration(declaration) && !isConstBindingDeclaration(declaration))
        || (ts.isBindingElement(declaration) && !isConstBindingDeclaration(declaration))))) {
      bindingMayBeReassignedBySymbol.set(symbol, true);
      return true;
    }
    const sourceFiles = new Set(declarations.map((declaration) => declaration.getSourceFile()));
    const written = [...sourceFiles].some((sourceFile) => {
      let writtenSymbols = writtenValueSymbolsBySourceFile.get(sourceFile);
      if (writtenSymbols === undefined) {
        writtenSymbols = new Set();
        function scan(node) {
          if (ts.isIdentifier(node) && isWriteTarget(node)) {
            const candidateRawSymbol = getIdentifierValueSymbol(node);
            const candidateSymbol = getAliasedSymbol(candidateRawSymbol) ?? candidateRawSymbol;
            if (candidateSymbol !== undefined) {
              writtenSymbols.add(candidateSymbol);
            }
          }
          ts.forEachChild(node, scan);
        }
        scan(sourceFile);
        writtenValueSymbolsBySourceFile.set(sourceFile, writtenSymbols);
      }
      return writtenSymbols.has(symbol);
    });
    bindingMayBeReassignedBySymbol.set(symbol, written);
    return written;
  }

  function getAmbientPropertyChain(identifier) {
    const properties = [];
    let terminal = identifier;
    while (terminal.parent !== undefined && ts.isPropertyAccessExpression(terminal.parent) && terminal.parent.expression === terminal) {
      if (terminal.parent.questionDotToken !== undefined) {
        throwInlineError(terminal.parent, "ambient global optional property access is not supported.");
      }
      const memberSymbol = checker.getSymbolAtLocation(terminal.parent.name);
      if (memberSymbol === undefined) {
        throwInlineError(terminal.parent.name, "ambient global property access must resolve to a declared member symbol.");
      }
      assertKnownAmbientType(terminal.parent, "property access");
      properties.push(terminal.parent);
      terminal = terminal.parent;
    }
    if (terminal.parent !== undefined && ts.isElementAccessExpression(terminal.parent) && terminal.parent.expression === terminal) {
      throwInlineError(terminal.parent, "ambient global element access is not supported.");
    }
    return { properties, terminal };
  }

  function assertAmbientGlobalNotForbidden(info, properties, node) {
    if (forbiddenAmbientGlobalRoots.has(info.name)) {
      throwInlineError(node, "ambient global '" + info.name + "' is context-dependent or an unsupported global aggregate.");
    }
    if (properties.length > 0) {
      const memberName = properties[0].name.text;
      if (forbiddenAmbientGlobalMembers.get(info.name)?.has(memberName)) {
        throwInlineError(properties[0], "ambient global member '" + info.name + "." + memberName + "' observes stack or source identity and cannot be inlined.");
      }
    }
  }

  function classifyAmbientGlobalUse(identifier, info) {
    const { properties, terminal } = getAmbientPropertyChain(identifier);
    assertAmbientGlobalNotForbidden(info, properties, identifier);
    if (isWriteTarget(terminal)) {
      throwInlineError(terminal, "ambient global values cannot be assignment, update, or delete targets.");
    }
    const parent = terminal.parent;
    if (parent !== undefined && ts.isTaggedTemplateExpression(parent) && parent.tag === terminal) {
      throwInlineError(parent, "ambient global tagged-template calls are not supported.");
    }
    if (parent !== undefined && ts.isCallExpression(parent) && parent.expression === terminal) {
      if (parent.questionDotToken !== undefined) {
        throwInlineError(parent, "ambient global optional calls are not supported.");
      }
      if (properties.length > 1) {
        throwInlineError(terminal, "ambient global member calls only support a direct one-hop receiver.");
      }
      const calleeType = assertKnownAmbientType(terminal, "call");
      if (calleeType.getCallSignatures().length === 0 || checker.getResolvedSignature(parent) === undefined) {
        throwInlineError(terminal, "ambient global calls must resolve to a callable signature.");
      }
      return { kind: properties.length === 0 ? "call" : "member-call", info };
    }
    if (parent !== undefined && ts.isNewExpression(parent) && parent.expression === terminal) {
      if (properties.length > 0) {
        throwInlineError(terminal, "ambient global construction only supports a direct global constructor.");
      }
      const constructorType = assertKnownAmbientType(terminal, "constructor");
      if (constructorType.getConstructSignatures().length === 0) {
        throwInlineError(terminal, "ambient global construction must resolve to a construct signature.");
      }
      return { kind: "construct", info };
    }
    assertNonCallableAmbientValue(terminal);
    return { kind: properties.length === 0 ? "value" : "property-read", info };
  }

  function tryClassifyAmbientGlobalCall(callExpression) {
    let root;
    if (ts.isIdentifier(callExpression.expression)) {
      root = callExpression.expression;
    } else if (ts.isPropertyAccessExpression(callExpression.expression)
      && ts.isIdentifier(callExpression.expression.expression)) {
      root = callExpression.expression.expression;
    } else {
      return undefined;
    }
    const info = getAmbientGlobalInfo(root);
    if (info === undefined) {
      return undefined;
    }
    return classifyAmbientGlobalUse(root, info);
  }

  function addAmbientGlobalDependency(target, descriptor) {
    if (!target.some((existing) => existing.symbol === descriptor.symbol && existing.name === descriptor.name)) {
      target.push(descriptor);
    }
  }

  function isCaptureStableInlineArgument(node) {
    if (ts.isLiteralExpression(node)) {
      return true;
    }
    return node.kind === ts.SyntaxKind.TrueKeyword
      || node.kind === ts.SyntaxKind.FalseKeyword
      || node.kind === ts.SyntaxKind.NullKeyword
      || node.kind === ts.SyntaxKind.ThisKeyword
      || (ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression));
  }

  function getInlineConstantValue(node) {
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
      return undefined;
    }
    const directValue = checker.getConstantValue(node);
    if (directValue !== undefined) {
      return directValue;
    }
    const memberNode = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
    const memberSymbol = memberNode !== undefined ? checker.getSymbolAtLocation(memberNode) : undefined;
    const declaration = memberSymbol?.declarations?.find((candidate) => ts.isEnumMember(candidate));
    return declaration !== undefined ? checker.getConstantValue(declaration) : undefined;
  }

  function isPureSingleUseInlineArgument(node) {
    if (isCaptureStableInlineArgument(node) || ts.isIdentifier(node)) {
      return true;
    }
    if (getInlineConstantValue(node) !== undefined) {
      return true;
    }
    if (ts.isParenthesizedExpression(node)
      || ts.isNonNullExpression(node)
      || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node)
      || ts.isSatisfiesExpression?.(node)) {
      return isPureSingleUseInlineArgument(node.expression);
    }
    if (ts.isPropertyAccessExpression(node)) {
      return node.questionDotToken === undefined && isPureSingleUseInlineArgument(node.expression);
    }
    if (ts.isElementAccessExpression(node)) {
      return node.questionDotToken === undefined
        && node.argumentExpression !== undefined
        && isPureSingleUseInlineArgument(node.expression)
        && isPureSingleUseInlineArgument(node.argumentExpression);
    }
    return false;
  }

  function getIdentifierReplacement(identifier, expansion) {
    if (expansion === undefined) {
      return undefined;
    }
    const rawSymbol = checker.getSymbolAtLocation(identifier);
    const resolvedSymbol = getAliasedSymbol(rawSymbol);
    return (resolvedSymbol !== undefined ? expansion.renameBySymbol.get(resolvedSymbol) : undefined)
      ?? (rawSymbol !== undefined ? expansion.renameBySymbol.get(rawSymbol) : undefined)
      ?? expansion.renameByName.get(identifier.text);
  }

  function getInlineParameterFacts(info) {
    const cached = inlineParameterFactsByKey.get(info.key);
    if (cached !== undefined) {
      return cached;
    }
    const facts = info.node.parameters.map(() => ({
      reads: 0,
      written: false,
      firstReadPrecedesEffects: undefined,
    }));
    const parameterIndexBySymbol = new Map();
    for (let index = 0; index < info.node.parameters.length; index++) {
      const parameter = info.node.parameters[index];
      const rawSymbol = checker.getSymbolAtLocation(parameter.name);
      const symbol = getAliasedSymbol(rawSymbol) ?? rawSymbol;
      if (symbol !== undefined) {
        parameterIndexBySymbol.set(symbol, index);
      }
    }
    function visit(node) {
      if (ts.isIdentifier(node)) {
        const rawSymbol = checker.getSymbolAtLocation(node);
        const symbol = getAliasedSymbol(rawSymbol) ?? rawSymbol;
        const parameterIndex = symbol !== undefined ? parameterIndexBySymbol.get(symbol) : undefined;
        if (parameterIndex !== undefined) {
          facts[parameterIndex].reads += 1;
          if (isWriteTarget(node)) {
            facts[parameterIndex].written = true;
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(info.node.body);
    inlineParameterFactsByKey.set(info.key, facts);
    return facts;
  }

  function getInlineParameterFirstReadPrecedesEffects(info, parameterIndex) {
    const parameterFacts = getInlineParameterFacts(info)[parameterIndex];
    if (parameterFacts.firstReadPrecedesEffects !== undefined) {
      return parameterFacts.firstReadPrecedesEffects;
    }
    const parameter = info.node.parameters[parameterIndex];
    const rawParameterSymbol = checker.getSymbolAtLocation(parameter.name);
    const parameterSymbol = getAliasedSymbol(rawParameterSymbol) ?? rawParameterSymbol;
    function scan(node) {
      if (ts.isIdentifier(node)) {
        const rawSymbol = checker.getSymbolAtLocation(node);
        const symbol = getAliasedSymbol(rawSymbol) ?? rawSymbol;
        if (symbol !== undefined && symbol === parameterSymbol) {
          return "read";
        }
      }
      if (ts.isForStatement(node)
        || ts.isForInStatement(node)
        || ts.isForOfStatement(node)
        || ts.isWhileStatement(node)
        || ts.isDoStatement(node)) {
        return "effect";
      }
      let childResult;
      ts.forEachChild(node, (child) => {
        if (childResult === undefined) {
          childResult = scan(child);
        }
      });
      if (childResult !== undefined) {
        return childResult;
      }
      if (ts.isCallExpression(node)
        || ts.isNewExpression(node)
        || ts.isTaggedTemplateExpression(node)
        || ts.isAwaitExpression(node)
        || ts.isYieldExpression(node)
        || ts.isDeleteExpression(node)
        || (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind))
        || ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
          && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))) {
        return "effect";
      }
      return undefined;
    }
    const result = scan(info.node.body) === "read";
    parameterFacts.firstReadPrecedesEffects = result;
    return result;
  }

  function getEffectiveInlineArgument(argument, parentExpansion) {
    if (!ts.isIdentifier(argument)) {
      return argument;
    }
    const replacement = getIdentifierReplacement(argument, parentExpansion);
    if (replacement === undefined) {
      return argument;
    }
    return typeof replacement === "string" ? argument : replacement;
  }

  function canDirectlySubstituteEffectiveInlineArgument(
    info,
    parameterIndex,
    effectiveArgument,
    suffixParentExpansion,
    callExpression,
  ) {
    if (parameterIndex >= info.node.parameters.length) {
      return false;
    }
    const parameterFacts = getInlineParameterFacts(info)[parameterIndex];
    if (parameterFacts.written) {
      return false;
    }
    if (isCaptureStableInlineArgument(effectiveArgument)) {
      return true;
    }
    if (ts.isIdentifier(effectiveArgument)) {
      if (!identifierBindingMayBeReassigned(effectiveArgument)) {
        return true;
      }
      for (let index = parameterIndex + 1; index < callExpression.arguments.length; index++) {
        if (!isPureSingleUseInlineArgument(getEffectiveInlineArgument(callExpression.arguments[index], suffixParentExpansion))) {
          return false;
        }
      }
      return true;
    }
    if (getInlineConstantValue(effectiveArgument) !== undefined) {
      return true;
    }
    if (parameterFacts.reads !== 1
      || !isPureSingleUseInlineArgument(effectiveArgument)
      || (!ts.isPropertyAccessExpression(effectiveArgument) && !ts.isElementAccessExpression(effectiveArgument))) {
      return false;
    }
    for (let index = parameterIndex + 1; index < callExpression.arguments.length; index++) {
      if (!isPureSingleUseInlineArgument(getEffectiveInlineArgument(callExpression.arguments[index], suffixParentExpansion))) {
        return false;
      }
    }
    return getInlineParameterFirstReadPrecedesEffects(info, parameterIndex);
  }

  function canDirectlySubstituteInlineArgument(info, parameterIndex, argument, parentExpansion, callExpression) {
    return canDirectlySubstituteEffectiveInlineArgument(
      info,
      parameterIndex,
      getEffectiveInlineArgument(argument, parentExpansion),
      parentExpansion,
      callExpression,
    );
  }

  function inlineParameterIsWritten(info, parameterIndex) {
    return getInlineParameterFacts(info)[parameterIndex].written;
  }

  function isStatementListContainer(node) {
    return ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node);
  }

  function getMethodQualifiedName(info) {
    return info.className + "." + info.methodName;
  }

  function tryResolveSourceDefinition(node) {
    try {
      return resolveSourceDefinition(program, node);
    } catch {
      return undefined;
    }
  }

  function tryResolveSourceDefinitionFromSymbol(symbol) {
    try {
      return resolveSourceDefinitionFromSymbol(program, symbol);
    } catch {
      return undefined;
    }
  }

  function getOriginalNodeIfDistinct(node) {
    if (typeof ts.getOriginalNode !== "function") {
      return undefined;
    }
    const original = ts.getOriginalNode(node);
    return original !== undefined && original !== node ? original : undefined;
  }

  function tryResolveSourceDefinitionWithOriginal(node) {
    const direct = tryResolveSourceDefinition(node);
    if (direct !== undefined) {
      return direct;
    }
    const original = getOriginalNodeIfDistinct(node);
    return original !== undefined ? tryResolveSourceDefinition(original) : undefined;
  }

  function isSynthesizedNode(node) {
    return node.pos < 0 || node.end < 0;
  }

  function setRenameEntry(renameBySymbol, renameByName, symbol, nameText, value) {
    if (symbol === undefined) {
      if (nameText !== undefined) {
        renameByName.set(nameText, value);
      }
      return;
    }
    renameBySymbol.set(symbol, value);
    const aliased = getAliasedSymbol(symbol);
    if (aliased !== undefined) {
      renameBySymbol.set(aliased, value);
    }
    if (nameText !== undefined) {
      renameByName.set(nameText, value);
    }
  }

  function getSourceDeclaration(sourceDefinition) {
    const key = getSourceDefinitionKey(sourceDefinition);
    const cached = sourceDeclarationByKey.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const sourceFile = sourceFileByName.get(sourceDefinition.filePath) ?? program.getSourceFile(sourceDefinition.filePath);
    if (sourceFile === undefined) {
      throw new Error("[inline] missing source file for source definition: " + key);
    }
    const [rootName, memberName] = sourceDefinition.pathFromModuleRoot;
    for (const statement of sourceFile.statements) {
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
        && statement.name !== undefined
        && ts.isIdentifier(statement.name)
        && statement.name.text === rootName) {
        if (memberName === undefined) {
          sourceDeclarationByKey.set(key, statement);
          return statement;
        }
        if (ts.isClassDeclaration(statement)) {
          for (const member of statement.members) {
            if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member))
              && ts.isIdentifier(member.name)
              && member.name.text === memberName) {
              sourceDeclarationByKey.set(key, member);
              return member;
            }
          }
        }
        if (ts.isEnumDeclaration(statement)) {
          for (const member of statement.members) {
            if (ts.isIdentifier(member.name) && member.name.text === memberName) {
              sourceDeclarationByKey.set(key, member);
              return member;
            }
          }
        }
      }
      if (memberName === undefined && ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === rootName) {
            sourceDeclarationByKey.set(key, declaration);
            return declaration;
          }
        }
      }
    }
    throw new Error("[inline] missing source declaration for source definition: " + key);
  }

  function getInlineInfoBySourceDefinition(sourceDefinition) {
    return inlineInfoByKey.get(getSourceDefinitionKey(sourceDefinition));
  }

  function getInlineInfoByKey(key) {
    return inlineInfoByKey.get(key);
  }

  function getFunctionLikeOwner(node) {
    let current = node.parent;
    while (current !== undefined) {
      if (ts.isFunctionLike(current)) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  function isDeclarationNameIdentifier(node) {
    const parent = node.parent;
    return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isBindingElement(parent) || ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name === node;
  }

  function collectInlineInfos() {
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) {
        continue;
      }
      for (const statement of sourceFile.statements) {
        if (!ts.isClassDeclaration(statement)) {
          continue;
        }
        for (const member of statement.members) {
          if (!ts.isMethodDeclaration(member)) {
            continue;
          }
          const invalidInlineDecorator = getDecorators(member).find((decorator) => classifyInlineDecorator(decorator) === "invalid-inline");
          if (invalidInlineDecorator !== undefined) {
            throwInlineError(invalidInlineDecorator, "@inline marker must use the public @clock-p/runtime/inline export. Use `import { inline } from \"@clock-p/runtime/inline\"`.");
          }
          if (!hasInlineDecorator(member)) {
            continue;
          }
          const inlineDecorator = getCanonicalInlineDecorator(member);
          const inlineOptions = validateInlineDeclarationShape(statement, member, inlineDecorator);
          const classSourceDefinition = resolveSourceDefinition(program, statement.name);
          const methodSourceDefinition = resolveSourceDefinition(program, member.name);
          const key = getSourceDefinitionKey(methodSourceDefinition);
          inlineInfoByKey.set(key, {
            key,
            node: member,
            classNode: statement,
            classKey: getSourceDefinitionKey(classSourceDefinition),
            methodName: member.name.text,
            className: statement.name.text,
            sourceFile,
            inlineCalls: [],
            inlineOptions,
          });
          inlineMethodNames.add(member.name.text);
        }
      }
    }
  }

  function validateInlineDecoratorConfig(decorator) {
    if (decorator === undefined) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    const expression = decorator.expression;
    if (!ts.isCallExpression(expression)) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    if (expression.arguments.length === 0) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    if (expression.arguments.length !== 1) {
      throwInlineError(expression, "@inline(...) only supports a single options object with maxStatements.");
    }
    const optionsArgument = expression.arguments[0];
    if (!ts.isObjectLiteralExpression(optionsArgument)) {
      throwInlineError(optionsArgument, "@inline(...) only supports an object literal options argument.");
    }
    if (optionsArgument.properties.length !== 1) {
      throwInlineError(optionsArgument, "@inline(...) only supports the maxStatements option.");
    }
    const property = optionsArgument.properties[0];
    if (!ts.isPropertyAssignment(property) || property.name === undefined || getMemberNameText(property.name) !== "maxStatements") {
      throwInlineError(property, "@inline(...) only supports the maxStatements option.");
    }
    if (!ts.isIdentifier(property.name)) {
      throwInlineError(property.name, "@inline(...) only supports the identifier key maxStatements.");
    }
    if (!ts.isNumericLiteral(property.initializer)) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) requires an integer numeric literal.");
    }
    const rawValue = Number(property.initializer.text);
    if (!Number.isInteger(rawValue)) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) requires an integer numeric literal.");
    }
    if (rawValue < MIN_ALLOWED_INLINE_STATEMENTS || rawValue > MAX_ALLOWED_INLINE_STATEMENTS) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) must be between 1 and 200.");
    }
    return { maxStatements: rawValue };
  }

  function validateInlineDeclarationShape(classNode, member, inlineDecorator) {
    if (!isTopLevelClassDeclaration(classNode) || classNode.name === undefined) {
      throwInlineError(member, "@inline only supports top-level named class static methods.");
    }
    if (member.body === undefined) {
      throwInlineError(member, "@inline method must declare a body.");
    }
    if (!member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)) {
      throwInlineError(member, "@inline only supports static methods.");
    }
    const classRuntimeDecorator = getDecorators(classNode).find((decorator) => !isFlattenClassDecoratorExpression(decorator.expression));
    if (classRuntimeDecorator !== undefined) {
      throwInlineError(classRuntimeDecorator, "@inline candidate classes cannot use runtime decorators.");
    }
    for (const classMember of classNode.members) {
      if (ts.isClassStaticBlockDeclaration(classMember)) {
        throwInlineError(classMember, "@inline candidate classes cannot use static blocks.");
      }
      const memberRuntimeDecorator = getDecorators(classMember).find((decorator) => classifyInlineDecorator(decorator) !== "canonical");
      if (memberRuntimeDecorator !== undefined) {
        throwInlineError(memberRuntimeDecorator, "@inline candidate classes cannot use runtime member decorators.");
      }
    }
    const memberNameText = getMemberNameText(member.name);
    const siblingOverloads = classNode.members.filter((candidate) => {
      return ts.isMethodDeclaration(candidate)
        && candidate !== member
        && candidate.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        && getMemberNameText(candidate.name) === memberNameText;
    });
    if (siblingOverloads.length > 0) {
      throwInlineError(member, "@inline does not support overload authoring.");
    }
    if (member.asteriskToken !== undefined) {
      throwInlineError(member, "@inline does not support generators.");
    }
    if (member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
      throwInlineError(member, "@inline does not support async methods.");
    }
    if (member.typeParameters !== undefined && member.typeParameters.length > 0) {
      throwInlineError(member, "@inline does not support type parameters.");
    }
    if (ts.isPrivateIdentifier(member.name)) {
      throwInlineError(member.name, "@inline does not support private identifiers.");
    }
    for (const parameter of member.parameters) {
      if (!isIdentifierParameter(parameter)) {
        throwInlineError(parameter, "@inline only supports identifier parameters without defaults, rest, or destructuring.");
      }
    }
    return validateInlineDecoratorConfig(inlineDecorator);
  }

  function isInlineMarkerOnlyImport(statement) {
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly || clause.name !== undefined || clause.namedBindings === undefined) {
      return false;
    }
    if (ts.isNamespaceImport(clause.namedBindings)) {
      const namespaceBinding = clause.namedBindings.name;
      const namespaceSymbol = checker.getSymbolAtLocation(namespaceBinding);
      if (namespaceSymbol === undefined) {
        return false;
      }
      const resolvedNamespaceSymbol = getAliasedSymbol(namespaceSymbol) ?? namespaceSymbol;
      const provenance = resolvePublicImportProvenance(program, statement.getSourceFile().fileName, statement.moduleSpecifier.text, "inline");
      if (provenance === undefined || provenance.sourceKey !== canonicalInlineSourceKey) {
        return false;
      }
      let sawUsage = false;
      let validUsage = true;
      function visit(node) {
        if (!validUsage) {
          return;
        }
        if (ts.isIdentifier(node) && node !== namespaceBinding) {
          const nodeSymbol = checker.getSymbolAtLocation(node);
          const resolvedNodeSymbol = nodeSymbol !== undefined ? (getAliasedSymbol(nodeSymbol) ?? nodeSymbol) : undefined;
          if (nodeSymbol === namespaceSymbol || resolvedNodeSymbol === resolvedNamespaceSymbol) {
            sawUsage = true;
            const propertyAccess = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
            const decoratorExpression = propertyAccess !== undefined && propertyAccess.name.text === "inline"
              ? (ts.isCallExpression(propertyAccess.parent) && propertyAccess.parent.expression === propertyAccess ? propertyAccess.parent : propertyAccess)
              : undefined;
            const decorator = decoratorExpression !== undefined && ts.isDecorator(decoratorExpression.parent) && decoratorExpression.parent.expression === decoratorExpression
              ? decoratorExpression.parent
              : undefined;
            if (decorator === undefined) {
              validUsage = false;
              return;
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(statement.getSourceFile());
      return sawUsage && validUsage;
    }
    if (!ts.isNamedImports(clause.namedBindings)) {
      return false;
    }
    if (clause.namedBindings.elements.length === 0) {
      return false;
    }
    return clause.namedBindings.elements.every((element) => {
      const symbol = checker.getSymbolAtLocation(element.name);
      return symbol !== undefined && isInlineMarkerSymbol(symbol);
    });
  }

  function validateNoForbiddenTypeQuery(node) {
    function visit(current) {
      if (ts.isTypeQueryNode(current)) {
        throwInlineError(current, "@inline does not support value-dependent type queries.");
      }
      ts.forEachChild(current, visit);
    }
    if (node !== undefined) {
      visit(node);
    }
  }

  function collectLocalSymbols(info) {
    const localSymbols = new Set();
    for (const parameter of info.node.parameters) {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      if (symbol !== undefined) {
        localSymbols.add(symbol);
      }
    }
    function visit(current) {
      if (ts.isVariableDeclaration(current) || ts.isBindingElement(current)) {
        if (!ts.isIdentifier(current.name)) {
          throwInlineError(current, "@inline only supports identifier locals.");
        }
        const symbol = checker.getSymbolAtLocation(current.name);
        if (symbol !== undefined) {
          localSymbols.add(symbol);
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(info.node.body);
    return localSymbols;
  }

  function unwrapLocalMemberReceiver(node) {
    let current = node;
    while (ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
      || ts.isSatisfiesExpression?.(current)) {
      current = current.expression;
    }
    return current;
  }

  function getLocalMemberReceiverRoot(node) {
    let current = unwrapLocalMemberReceiver(node);
    while (ts.isPropertyAccessExpression(current)) {
      if (current.questionDotToken !== undefined) {
        return undefined;
      }
      current = unwrapLocalMemberReceiver(current.expression);
    }
    return ts.isIdentifier(current) ? current : undefined;
  }

  function tryValidateMemberCall(callExpression, localSymbols) {
    if (!ts.isPropertyAccessExpression(callExpression.expression)) {
      return false;
    }
    const memberAccess = callExpression.expression;
    const root = getLocalMemberReceiverRoot(memberAccess.expression);
    if (root === undefined) {
      // 直接在宿主调用的返回值上调用方法，如 game.GetService("Workspace").GetServerTimeNow()。
      if (!ts.isCallExpression(memberAccess.expression) || tryClassifyAmbientGlobalCall(memberAccess.expression) === undefined) {
        return false;
      }
    } else {
      const rootSymbol = checker.getSymbolAtLocation(root);
      if (!localSymbols.has(rootSymbol) && !localSymbols.has(getAliasedSymbol(rootSymbol))) {
        return false;
      }
    }
    if (callExpression.questionDotToken !== undefined || memberAccess.questionDotToken !== undefined) {
      throwInlineError(callExpression, "@inline member calls do not support optional calls.");
    }
    if (memberAccess.name.text === "call" || memberAccess.name.text === "apply" || memberAccess.name.text === "bind") {
      throwInlineError(memberAccess, "@inline member calls do not support call, apply, or bind.");
    }
    const receiverType = checker.getTypeAtLocation(memberAccess.expression);
    const calleeType = checker.getTypeAtLocation(memberAccess);
    if (isUnsafeDynamicType(receiverType) || isUnsafeDynamicType(calleeType)) {
      throwInlineError(memberAccess, "@inline member calls require known receiver and callee types.");
    }
    if (checker.getSymbolAtLocation(memberAccess.name) === undefined
      || calleeType.getCallSignatures().length === 0
      || checker.getResolvedSignature(callExpression) === undefined) {
      throwInlineError(memberAccess, "@inline member calls must resolve to a declared callable member.");
    }
    return true;
  }

  function getInlineCallContext(callExpression) {
    function isRewritableStatementHost(statement) {
      if (isStatementListContainer(statement.parent)) {
        return true;
      }
      const statementParent = statement.parent;
      if (ts.isIfStatement(statementParent)) {
        return statementParent.thenStatement === statement || statementParent.elseStatement === statement;
      }
      return (ts.isForStatement(statementParent)
        || ts.isForInStatement(statementParent)
        || ts.isForOfStatement(statementParent)
        || ts.isWhileStatement(statementParent)
        || ts.isDoStatement(statementParent))
        && statementParent.statement === statement;
    }

    const parent = callExpression.parent;
    if (parent === undefined) {
      return "expression";
    }
    if (ts.isReturnStatement(parent) && parent.expression === callExpression && isRewritableStatementHost(parent)) {
      return "statement";
    }
    if (ts.isVariableDeclaration(parent)
      && parent.initializer === callExpression
      && ts.isVariableDeclarationList(parent.parent)
      && parent.parent.declarations.length === 1
      && ts.isVariableStatement(parent.parent.parent)
      && isRewritableStatementHost(parent.parent.parent)) {
      return "statement";
    }
    if (ts.isBinaryExpression(parent)
      && isSupportedInlineAssignmentOperator(parent.operatorToken.kind)
      && parent.right === callExpression
      && (ts.isIdentifier(parent.left) || ts.isPropertyAccessExpression(parent.left) || ts.isElementAccessExpression(parent.left))
      && ts.isExpressionStatement(parent.parent)
      && isRewritableStatementHost(parent.parent)) {
      return "statement";
    }
    let conditionNode = callExpression;
    while (conditionNode.parent !== undefined) {
      const conditionParent = conditionNode.parent;
      if (ts.isIfStatement(conditionParent) && conditionParent.expression === conditionNode) {
        return "statement";
      }
      if ((ts.isParenthesizedExpression(conditionParent)
          || ts.isAsExpression(conditionParent)
          || ts.isTypeAssertionExpression(conditionParent)
          || ts.isNonNullExpression(conditionParent)
          || ts.isSatisfiesExpression?.(conditionParent))
        && conditionParent.expression === conditionNode) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isPrefixUnaryExpression(conditionParent) && conditionParent.operand === conditionNode) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isBinaryExpression(conditionParent)
        && !isAssignmentOperator(conditionParent.operatorToken.kind)
        && (conditionParent.left === conditionNode || conditionParent.right === conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isConditionalExpression(conditionParent)
        && (conditionParent.condition === conditionNode
          || conditionParent.whenTrue === conditionNode
          || conditionParent.whenFalse === conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isCallExpression(conditionParent)
        && conditionParent.questionDotToken === undefined
        && !conditionParent.arguments.some((argument) => ts.isSpreadElement(argument))
        && conditionParent.arguments.includes(conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      break;
    }
    if (ts.isExpressionStatement(parent) && parent.expression === callExpression && isRewritableStatementHost(parent)) {
      return "statement";
    }
    return "expression";
  }

  function inspectInlineMethod(info) {
    validateNoForbiddenTypeQuery(info.node.type);
    for (const parameter of info.node.parameters) {
      validateNoForbiddenTypeQuery(parameter.type);
    }
    const localSymbols = collectLocalSymbols(info);
    const inlineCalls = [];
    const runtimeDependencies = new Map();
    const ambientGlobalDependencies = [];
    let hasThrow = false;
    let expressionShape = info.node.body.statements.length === 1
      && ts.isReturnStatement(info.node.body.statements[0])
      && info.node.body.statements[0].expression !== undefined;

    function visit(current) {
      if (getMathOperation(ts, checker, current)) {
        // 命名导入在展开处生成宿主表达式，只有实参贡献运行时依赖。
        current.arguments?.forEach(visit);
        return;
      }
      if (ts.isTypeNode(current)) {
        validateNoForbiddenTypeQuery(current);
        return;
      }
      if (ts.isThis(current)) {
        throwInlineError(current, "@inline does not support this.");
      }
      if (ts.isPrivateIdentifier(current)) {
        throwInlineError(current, "@inline does not support private identifiers.");
      }
      if (current.kind === ts.SyntaxKind.SuperKeyword) {
        throwInlineError(current, "@inline does not support super.");
      }
      if (ts.isIdentifier(current) && current.text === "arguments" && !isDeclarationNameIdentifier(current)) {
        throwInlineError(current, "@inline does not support arguments.");
      }
      if (ts.isMetaProperty(current) && current.keywordToken === ts.SyntaxKind.NewKeyword && current.name.text === "target") {
        throwInlineError(current, "@inline does not support new.target.");
      }
      if (ts.isMetaProperty(current) && current.keywordToken === ts.SyntaxKind.ImportKeyword) {
        throwInlineError(current, "@inline does not support import.meta.");
      }
      if (ts.isVariableDeclarationList(current) && (current.flags & ts.NodeFlags.Var) !== 0) {
        throwInlineError(current, "@inline does not support var.");
      }
      if (ts.isTryStatement(current)) {
        throwInlineError(current, "@inline does not support try.");
      }
      if (ts.isWithStatement(current)) {
        throwInlineError(current, "@inline does not support with.");
      }
      if (ts.isLabeledStatement(current)) {
        throwInlineError(current, "@inline does not support labels.");
      }
      if ((ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current)) && current !== info.node) {
        throwInlineError(current, "@inline does not support nested functions.");
      }
      if ((ts.isClassDeclaration(current) || ts.isClassExpression(current)) && current !== info.classNode) {
        throwInlineError(current, "@inline does not support nested classes.");
      }
      if (ts.isAwaitExpression(current)) {
        throwInlineError(current, "@inline does not support await.");
      }
      if (ts.isYieldExpression(current)) {
        throwInlineError(current, "@inline does not support yield.");
      }
      if (ts.isPropertyAccessExpression(current)) {
        const ownerSourceDefinition = tryResolveSourceDefinition(current.expression);
        if (ownerSourceDefinition !== undefined && getSourceDeclaration(ownerSourceDefinition) !== undefined && ts.isClassDeclaration(getSourceDeclaration(ownerSourceDefinition))) {
          const parent = current.parent;
          const inlineInfo = resolveInlineInfoFromReference(current);
          const directInlineCall = inlineInfo !== undefined
            && ts.isCallExpression(parent)
            && parent.expression === current
            && getSourceDefinitionKey(ownerSourceDefinition) === inlineInfo.classKey;
          if (!directInlineCall && !isAllowedRuntimePropertyAccess(current)) {
            throwInlineError(current, "@inline only allows direct inline static method calls on class values.");
          }
        } else if (!isAllowedRuntimePropertyAccess(current)) {
          const memberSymbol = checker.getSymbolAtLocation(current.name);
          const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
          if (declaration !== undefined && ts.isEnumMember(declaration)) {
            throwInlineError(current, "inline enum member access must resolve statically.");
          }
        }
      }
      if (ts.isElementAccessExpression(current)) {
        const ownerSourceDefinition = tryResolveSourceDefinition(current.expression);
        if (ownerSourceDefinition !== undefined && ts.isClassDeclaration(getSourceDeclaration(ownerSourceDefinition))) {
          throwInlineError(current, "@inline does not support computed runtime members on class values.");
        }
      }
      if (ts.isCallExpression(current)) {
        const inlineInfo = resolveInlineCallInfo(current);
        if (inlineInfo !== undefined) {
          inlineCalls.push({ calleeKey: inlineInfo.key, callExpression: current, context: getInlineCallContext(current) });
        } else if (tryClassifyAmbientGlobalCall(current) !== undefined) {
          // Ambient globals are tracked by the root identifier visit below.
        } else if (tryValidateMemberCall(current, localSymbols)) {
          // 保留局部值或宿主调用结果的 receiver。
        } else {
          if (!ts.isIdentifier(current.expression)) {
            throwInlineError(current.expression, "@inline only allows direct calls to exported function declarations or inline static methods.");
          }
          const callSourceDefinition = resolveSourceDefinition(program, current.expression);
          const callDeclaration = getSourceDeclaration(callSourceDefinition);
          if (callDeclaration === undefined || !ts.isFunctionDeclaration(callDeclaration) || callDeclaration.name === undefined || !ts.isSourceFile(callDeclaration.parent)) {
            throwInlineError(current.expression, "@inline only allows direct calls to top-level function declarations or inline static methods.");
          }
        }
      }
      if (ts.isIdentifier(current) && !isDeclarationNameIdentifier(current)) {
        const symbol = getIdentifierValueSymbol(current);
        const resolved = getAliasedSymbol(symbol);
        if (resolved === undefined) {
          throwInlineError(current, "inline body must not depend on unresolved runtime values.");
        }
        if (localSymbols.has(resolved)) {
          return;
        }
        const owner = getFunctionLikeOwner(current);
        if (owner !== info.node) {
          return;
        }
        const parent = current.parent;
        if (ts.isPropertyAccessExpression(parent) && parent.name === current) {
          return;
        }
        if (ts.isPropertyAssignment(parent) && parent.name === current) {
          return;
        }
        const ambientGlobalInfo = getAmbientGlobalInfo(current);
        if (ambientGlobalInfo !== undefined) {
          classifyAmbientGlobalUse(current, ambientGlobalInfo);
          addAmbientGlobalDependency(ambientGlobalDependencies, ambientGlobalInfo);
          return;
        }
        if (ts.isPropertyAccessExpression(parent) && parent.expression === current && isAllowedRuntimePropertyAccess(parent)) {
          const dependency = validateIdentifierDependency(symbol, current, info.sourceFile);
          if (dependency !== undefined) {
            runtimeDependencies.set(getSourceDefinitionKey(dependency.sourceDefinition), dependency.sourceDefinition);
            return;
          }
        }
        if (ts.isPropertyAccessExpression(parent) && parent.expression === current && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
          const inlineInfo = resolveInlineInfoFromReference(parent);
          const resolvedSourceDefinition = tryResolveSourceDefinitionFromSymbol(resolved);
          if (inlineInfo !== undefined && resolvedSourceDefinition !== undefined && getSourceDefinitionKey(resolvedSourceDefinition) === inlineInfo.classKey) {
            return;
          }
        }
        const dependency = validateIdentifierDependency(symbol, current, info.sourceFile);
        if (dependency !== undefined) {
          runtimeDependencies.set(getSourceDefinitionKey(dependency.sourceDefinition), dependency.sourceDefinition);
          return;
        }
        throwInlineError(current, "inline body cannot capture module-local values or mutable state.");
      }
      if (ts.isThrowStatement(current)) {
        hasThrow = true;
      }
      validateNoForbiddenTypeQuery(ts.isVariableDeclaration(current) ? current.type : undefined);
      ts.forEachChild(current, visit);
    }
    visit(info.node.body);
    return {
      classification: "statement",
      hasThrow,
      inlineCalls,
      parameterCount: info.node.parameters.length,
      baseCost: countMethodBaseCost(info.node.body.statements),
      recursiveBaseCostLowerBound: 0,
      maxStatements: info.inlineOptions.maxStatements,
      runtimeDependencies: [...runtimeDependencies.values()].sort((left, right) => getSourceDefinitionKey(left).localeCompare(getSourceDefinitionKey(right))),
      ambientGlobalDependencies,
      invalidReason: undefined,
      expressionShape,
      finalized: false,
    };
  }

  function countMethodBaseCost(statements) {
    let count = 0;
    function visitStatement(statement) {
      count += 1;
      if (ts.isBlock(statement)) {
        for (const nested of statement.statements) {
          visitStatement(nested);
        }
      } else if (ts.isIfStatement(statement)) {
        visitStatement(statement.thenStatement);
        if (statement.elseStatement !== undefined) {
          visitStatement(statement.elseStatement);
        }
      } else if (ts.isForStatement(statement)
        || ts.isForInStatement(statement)
        || ts.isForOfStatement(statement)
        || ts.isWhileStatement(statement)
        || ts.isDoStatement(statement)) {
        visitStatement(statement.statement);
      } else if (ts.isSwitchStatement(statement)) {
        for (const clause of statement.caseBlock.clauses) {
          count += 1;
          for (const clauseStatement of clause.statements) {
            visitStatement(clauseStatement);
          }
        }
      }
    }
    for (const statement of statements) {
      visitStatement(statement);
    }
    return count;
  }

  function validateIdentifierDependency(symbol, node, currentSourceFile) {
    const rawSymbol = symbol;
    const declaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    if (declaration !== undefined && ts.isImportClause(declaration) && declaration.name !== undefined) {
      throwInlineError(node, "@inline does not support default-import runtime dependencies.");
    }
    const sourceDefinition = resolveSourceDefinition(program, node);
    const sourceDeclaration = getSourceDeclaration(sourceDefinition);
    if (ts.isFunctionDeclaration(sourceDeclaration)) {
      return sourceDeclaration.name !== undefined && ts.isSourceFile(sourceDeclaration.parent)
        ? { sourceDefinition }
        : undefined;
    }
    if (ts.isClassDeclaration(sourceDeclaration) || ts.isEnumDeclaration(sourceDeclaration) || ts.isEnumMember(sourceDeclaration) || isTopLevelConstVariableDeclaration(sourceDeclaration) || ts.isMethodDeclaration(sourceDeclaration) || ts.isPropertyDeclaration(sourceDeclaration)) {
      return { sourceDefinition };
    }
    return undefined;
  }

  function resolveInlineCallInfo(callExpression) {
    if (ts.isElementAccessExpression(callExpression.expression)) {
      const elementInlineInfo = resolveInlineInfoFromReference(callExpression.expression);
      if (elementInlineInfo !== undefined) {
        throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls; element access is forbidden.");
      }
      return undefined;
    }
    if (!ts.isPropertyAccessExpression(callExpression.expression)) {
      return undefined;
    }
    const inlineInfo = resolveInlineInfoFromReference(callExpression.expression);
    if (inlineInfo === undefined) {
      return undefined;
    }
    if (callExpression.questionDotToken !== undefined || callExpression.expression.questionDotToken !== undefined) {
      throwInlineError(callExpression, "@inline external usage does not support optional calls.");
    }
    const receiver = callExpression.expression.expression;
    if (!ts.isIdentifier(receiver)) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    }
    const receiverSourceDefinition = tryResolveSourceDefinitionWithOriginal(receiver);
    if (receiverSourceDefinition === undefined) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    } else if (getSourceDefinitionKey(receiverSourceDefinition) !== inlineInfo.classKey) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    }
    return inlineInfo;
  }

  function resolveInlineInfoFromElementAccess(node) {
    if (node.argumentExpression === undefined || !ts.isStringLiteralLike(node.argumentExpression)) {
      return undefined;
    }
    const receiverType = checker.getTypeAtLocation(node.expression);
    const propertySymbol = receiverType.getProperty(node.argumentExpression.text);
    const sourceDefinition = propertySymbol !== undefined ? tryResolveSourceDefinitionFromSymbol(propertySymbol) : undefined;
    return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
  }

  function getPossibleInlineMethodName(node) {
    if (ts.isPropertyAccessExpression(node)) {
      return node.name.text;
    }
    if (ts.isElementAccessExpression(node)) {
      return node.argumentExpression !== undefined && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : undefined;
    }
    if (ts.isQualifiedName(node)) {
      return node.right.text;
    }
    return undefined;
  }

  function resolveInlineInfoFromReference(node) {
    const methodName = getPossibleInlineMethodName(node);
    if (methodName === undefined || !inlineMethodNames.has(methodName)) {
      return undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const sourceDefinition = tryResolveSourceDefinition(node);
      return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
    }
    if (ts.isElementAccessExpression(node)) {
      return resolveInlineInfoFromElementAccess(node);
    }
    if (ts.isQualifiedName(node)) {
      const methodSymbol = checker.getSymbolAtLocation(node.right);
      const sourceDefinition = methodSymbol !== undefined ? tryResolveSourceDefinitionFromSymbol(methodSymbol) : undefined;
      return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
    }
    return undefined;
  }

  function mayContainInlineCall(node) {
    const cached = mayContainInlineCallByNode.get(node);
    if (cached !== undefined) {
      return cached;
    }
    if (ts.isCallExpression(node)) {
      const methodName = getPossibleInlineMethodName(node.expression);
      if (methodName !== undefined && inlineMethodNames.has(methodName)) {
        mayContainInlineCallByNode.set(node, true);
        return true;
      }
    }
    let result = false;
    ts.forEachChild(node, (child) => {
      if (!result && mayContainInlineCall(child)) {
        result = true;
      }
    });
    mayContainInlineCallByNode.set(node, result);
    return result;
  }

  function buildInitialInlineSummaries() {
    for (const info of inlineInfoByKey.values()) {
      try {
        const summary = inspectInlineMethod(info);
        info.inlineCalls = summary.inlineCalls;
        info.summary = summary;
        inlineSummaryByKey.set(info.key, summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const summary = createInvalidSummary("invalid", message);
        info.inlineCalls = [];
        info.summary = summary;
        inlineSummaryByKey.set(info.key, summary);
      }
    }
  }

  function finalizeInlineSummary(info, stack) {
    const cached = inlineSummaryByKey.get(info.key);
    if (cached !== undefined && cached.finalized) {
      return cached;
    }
    if (stack.includes(info.key)) {
      const cycleStart = stack.indexOf(info.key);
      const cyclePath = stack.slice(cycleStart).concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
      const message = "[inline] " + formatNodeLocation(info.node.name) + " inline cycle detected: " + cyclePath.join(" -> ");
      const invalidSummary = createInvalidSummary("invalid", message);
      inlineSummaryByKey.set(info.key, invalidSummary);
      info.summary = invalidSummary;
      return invalidSummary;
    }
    const baseSummary = inlineSummaryByKey.get(info.key);
    if (baseSummary === undefined || baseSummary.invalidReason !== undefined) {
      return baseSummary;
    }
    stack.push(info.key);
    for (const call of baseSummary.inlineCalls) {
      const calleeInfo = getInlineInfoByKey(call.calleeKey);
      const calleeSummary = finalizeInlineSummary(calleeInfo, stack);
      if (calleeSummary.invalidReason !== undefined) {
        const invalidSummary = createInvalidSummary("invalid", calleeSummary.invalidReason);
        inlineSummaryByKey.set(info.key, invalidSummary);
        info.summary = invalidSummary;
        stack.pop();
        return invalidSummary;
      }
      if (call.context === "expression" && calleeSummary.classification !== "expression") {
        const message = "[inline] " + formatNodeLocation(call.callExpression) + " inline callee used in expression position must be expression-expandable.";
        const invalidSummary = createInvalidSummary("invalid", message);
        inlineSummaryByKey.set(info.key, invalidSummary);
        info.summary = invalidSummary;
        stack.pop();
        return invalidSummary;
      }
      for (const dependency of calleeSummary.ambientGlobalDependencies) {
        addAmbientGlobalDependency(baseSummary.ambientGlobalDependencies, dependency);
      }
    }
    baseSummary.recursiveBaseCostLowerBound = computeRecursiveBaseCostLowerBound(baseSummary);
    baseSummary.classification = canInlineMethodExpandAsExpression(info, stack)
      ? "expression"
      : "statement";
    baseSummary.finalized = true;
    stack.pop();
    return baseSummary;
  }

  function computeRecursiveBaseCostLowerBound(summary) {
    let total = summary.baseCost;
    for (const call of summary.inlineCalls) {
      if (call.context !== "statement") {
        continue;
      }
      const calleeSummary = getInlineSummary(getInlineInfoByKey(call.calleeKey), call.callExpression);
      if (calleeSummary.classification !== "expression") {
        total += calleeSummary.recursiveBaseCostLowerBound;
      }
    }
    return total;
  }

  function canInlineMethodExpandAsExpression(info, stack) {
    if (!info.summary.expressionShape || info.summary.hasThrow) {
      return false;
    }
    const returnStatement = info.node.body.statements[0];
    if (!ts.isReturnStatement(returnStatement) || returnStatement.expression === undefined) {
      return false;
    }
    return expressionSupportsExpressionInline(returnStatement.expression, stack);
  }

  function expressionSupportsExpressionInline(expression, stack) {
    let supported = true;
    function visit(node) {
      if (!supported) {
        return;
      }
      if (ts.isCallExpression(node)) {
        const inlineInfo = resolveInlineCallInfo(node);
        if (inlineInfo !== undefined) {
          const calleeSummary = finalizeInlineSummary(inlineInfo, stack);
          if (calleeSummary.invalidReason !== undefined || calleeSummary.classification !== "expression") {
            supported = false;
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(expression);
    return supported;
  }

  function finalizeValidation() {
    buildInitialInlineSummaries();
    for (const info of inlineInfoByKey.values()) {
      finalizeInlineSummary(info, []);
    }
    for (const info of inlineInfoByKey.values()) {
      const summary = inlineSummaryByKey.get(info.key);
      if (summary !== undefined && summary.invalidReason !== undefined) {
        throw new Error(summary.invalidReason);
      }
    }
  }

  function getInlineSummary(info, useSiteNode) {
    const summary = info.summary ?? inlineSummaryByKey.get(info.key);
    if (summary === undefined) {
      throwInlineError(useSiteNode, "inline summary is missing.");
    }
    if (summary.invalidReason !== undefined) {
      throw new Error(summary.invalidReason);
    }
    return summary;
  }

  collectInlineInfos();
  finalizeValidation();

  if (inlineInfoByKey.size === 0) {
    return () => (sourceFile) => sourceFile;
  }

  return (context) => {
    const pass = extras?.createPass?.({ ts, context, checker, getAmbientGlobalInfo });
    const { factory } = context;

    function statementArraysEqual(left, right) {
      if (left.length !== right.length) {
        return false;
      }
      for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) {
          return false;
        }
      }
      return true;
    }

    function createRelativeModuleSpecifier(fromSourceFile, toSourceFile) {
      const relative = normalizePath(path.relative(path.dirname(fromSourceFile.fileName), toSourceFile.fileName)).replace(/\.[^/.]+$/, "");
      return relative.startsWith(".") ? relative : "./" + relative;
    }

    function countStatementFragments(statements) {
      let count = 0;
      function visitStatement(statement) {
        count += 1;
        if (ts.isBlock(statement)) {
          for (const nested of statement.statements) {
            visitStatement(nested);
          }
        } else if (ts.isLabeledStatement(statement)) {
          visitStatement(statement.statement);
        } else if (ts.isIfStatement(statement)) {
          visitStatement(statement.thenStatement);
          if (statement.elseStatement !== undefined) {
            visitStatement(statement.elseStatement);
          }
        } else if (ts.isForStatement(statement)
          || ts.isForInStatement(statement)
          || ts.isForOfStatement(statement)
          || ts.isWhileStatement(statement)
          || ts.isDoStatement(statement)) {
          visitStatement(statement.statement);
        } else if (ts.isSwitchStatement(statement)) {
          for (const clause of statement.caseBlock.clauses) {
            count += 1;
            for (const clauseStatement of clause.statements) {
              visitStatement(clauseStatement);
            }
          }
        }
      }
      for (const statement of statements) {
        visitStatement(statement);
      }
      return count;
    }

    function createTransformState(sourceFile) {
      const nextFreshName = createSharedFreshAllocator(ts, sourceFile, "__bloxweb_inline");
      return {
        sourceFile,
        nextFreshName,
        ambientAliasBySymbol: new Map(),
        ambientAliasStatements: [],
        importManager: createNamespaceImportManager(ts, factory, sourceFile, {
          nextFreshName,
          prefix: "__bloxweb_inline",
        }),
      };
    }

    function assertRuntimeDependencyTracked(summary, sourceDefinition, node) {
      const dependencyKey = getSourceDefinitionKey(sourceDefinition);
      if (!summary.runtimeDependencies.some((dependency) => getSourceDefinitionKey(dependency) === dependencyKey)) {
        throwInlineError(node, "inline runtime dependency escaped declared summary closure.");
      }
    }

    function getOriginalNamedImportProvenance(node) {
      const symbol = ts.isIdentifier(node) ? getIdentifierValueSymbol(node) : checker.getSymbolAtLocation(node);
      const declaration = symbol !== undefined && symbol.declarations !== undefined ? symbol.declarations[0] : undefined;
      if (declaration === undefined || !ts.isImportSpecifier(declaration)) {
        return undefined;
      }
      const importDeclaration = declaration.parent.parent.parent;
      if (!ts.isImportDeclaration(importDeclaration) || !ts.isStringLiteral(importDeclaration.moduleSpecifier)) {
        return undefined;
      }
      return {
        importedName: declaration.propertyName?.text ?? declaration.name.text,
        moduleSpecifier: importDeclaration.moduleSpecifier.text,
      };
    }

    function ensureHygienicAmbientAlias(state, dependency, ultimateUseSite) {
      const existing = state.ambientAliasBySymbol.get(dependency.symbol);
      if (existing !== undefined) {
        return existing;
      }
      const moduleBinding = checker.resolveName(dependency.name, state.sourceFile, ts.SymbolFlags.Value, false);
      if (moduleBinding !== dependency.symbol) {
        throwInlineError(ultimateUseSite, "ambient global '" + dependency.name + "' is shadowed at module scope and cannot be captured hygienically.");
      }
      const aliasName = state.nextFreshName("ambient_" + dependency.name);
      const initializer = preserveOriginalNode(factory.createIdentifier(dependency.name), dependency.originalNode);
      initializer.__bloxwebAmbientGlobalOriginal = dependency.originalNode;
      state.ambientAliasBySymbol.set(dependency.symbol, aliasName);
      state.ambientAliasStatements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(factory.createIdentifier(aliasName), undefined, undefined, initializer),
        ], ts.NodeFlags.Const),
      ));
      return aliasName;
    }

    function validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state) {
      for (const dependency of summary.ambientGlobalDependencies) {
        const callerBinding = checker.resolveName(dependency.name, ultimateUseSite, ts.SymbolFlags.Value, false);
        if (callerBinding !== dependency.symbol) {
          if (hygienicAmbientGlobalNames.has(dependency.name)) {
            ensureHygienicAmbientAlias(state, dependency, ultimateUseSite);
            continue;
          }
          throwInlineError(ultimateUseSite, "ambient global '" + dependency.name + "' is shadowed or resolves to a different binding at the final expansion site.");
        }
      }
    }

    function preserveOriginalNode(node, original) {
      if (typeof ts.setOriginalNode === "function") {
        ts.setOriginalNode(node, original);
      }
      if (typeof ts.setTextRange === "function") {
        ts.setTextRange(node, original);
      }
      return node;
    }

    function createUndefinedValue() {
      return factory.createVoidExpression(factory.createNumericLiteral("0"));
    }

    function createInlineConstantExpression(value) {
      if (typeof value === "string") {
        return factory.createStringLiteral(value);
      }
      if (value < 0) {
        return factory.createPrefixUnaryExpression(
          ts.SyntaxKind.MinusToken,
          factory.createNumericLiteral(String(-value)),
        );
      }
      return factory.createNumericLiteral(String(value));
    }

    function tryCreateInlineConstantExpression(node) {
      const value = getInlineConstantValue(node);
      return value === undefined ? undefined : createInlineConstantExpression(value);
    }

    function createExpressionTypeNode(node, enclosingNode = node) {
      const typeNode = checker.typeToTypeNode(
        checker.getTypeAtLocation(node),
        enclosingNode,
        ts.NodeBuilderFlags.NoTruncation,
      );
      if (typeNode === undefined) {
        throwInlineError(node, "inline transform could not materialize the generated result type.");
      }
      return lowerRobloxMathType(ts, checker, context, typeNode, enclosingNode);
    }

    function materializeInlineTypeNode(typeNode, ultimateUseSite) {
      const materialized = checker.typeToTypeNode(
        checker.getTypeFromTypeNode(typeNode),
        ultimateUseSite,
        ts.NodeBuilderFlags.NoTruncation,
      );
      if (materialized === undefined) {
        throwInlineError(typeNode, "inline transform could not materialize a type at the final expansion site.");
      }
      return lowerRobloxMathType(ts, checker, context, materialized, ultimateUseSite);
    }

    function cloneIdentifierWithOriginal(node, expansion) {
      const ambientInfo = getAmbientGlobalInfo(node);
      if (ambientInfo !== undefined) {
        const aliasName = expansion.state.ambientAliasBySymbol.get(ambientInfo.symbol);
        if (aliasName !== undefined) {
          return factory.createIdentifier(aliasName);
        }
      }
      const clone = preserveOriginalNode(factory.createIdentifier(node.text), node);
      clone.__bloxwebAmbientGlobalOriginal = node;
      return clone;
    }

    function getStatementTargetCost(target) {
      return (target.kind === "variable" ? 1 : 0) + (target.prefixStatements?.length ?? 0);
    }

    function createTargetAssignment(target, value) {
      const assignmentTarget = target.expression ?? factory.createIdentifier(target.name);
      const assignedValue = target.compoundOperator === undefined
        ? value
        : factory.createBinaryExpression(
          factory.createIdentifier(target.previousValueName),
          target.compoundOperator,
          value,
        );
      return factory.createExpressionStatement(factory.createAssignment(assignmentTarget, assignedValue));
    }

    function captureInlineHostExpression(expression, state, baseName) {
      const tempName = state.nextFreshName(baseName);
      return {
        name: tempName,
        statement: factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(factory.createIdentifier(tempName), undefined, undefined, expression),
          ], ts.NodeFlags.Const),
        ),
      };
    }

    function lowerInlineExpressionForStatementHost(node, state, stack, parentExpansion) {
      const constantExpression = tryCreateInlineConstantExpression(node);
      if (constantExpression !== undefined) {
        return { statements: [], expression: constantExpression };
      }
      const cloneFallback = (expression) => parentExpansion === undefined
        ? ts.visitNode(expression, visitNode)
        : cloneExpression(expression, parentExpansion);
      const cloneTypeNode = (typeNode) => parentExpansion === undefined
        ? ts.factory.cloneNode(typeNode)
        : materializeInlineTypeNode(typeNode, parentExpansion.ultimateUseSite);
      if (ts.isCallExpression(node)) {
        const inlineInfo = resolveInlineCallInfo(node);
        if (inlineInfo !== undefined) {
          const summary = getInlineSummary(inlineInfo, node);
          const argumentPlans = summary.classification === "expression"
            ? createInlineExpressionArgumentPlans(node, inlineInfo, parentExpansion)
            : undefined;
          if (argumentPlans !== undefined) {
            return {
              statements: [],
              expression: expandInlineExpression(
                node,
                inlineInfo,
                state,
                stack.slice(),
                parentExpansion?.ultimateUseSite ?? node,
                parentExpansion,
                argumentPlans,
              ),
            };
          }
          const resultName = state.nextFreshName("nested_result");
          return {
            statements: expandInlineStatement(
              node,
              inlineInfo,
              state,
              stack.slice(),
              { kind: "variable", name: resultName, flags: ts.NodeFlags.Const },
              parentExpansion,
            ),
            expression: factory.createIdentifier(resultName),
          };
        }
        if (ts.isIdentifier(node.expression) && node.questionDotToken === undefined) {
          const loweredArguments = node.arguments.map((argument) => {
            const expression = ts.isSpreadElement(argument) ? argument.expression : argument;
            return {
              lowered: lowerInlineExpressionForStatementHost(expression, state, stack, parentExpansion),
              spread: ts.isSpreadElement(argument),
            };
          });
          if (loweredArguments.some(({ lowered }) => lowered.statements.length > 0)) {
            if (loweredArguments.some(({ spread }) => spread)) {
              throwInlineError(node, "inline expression hoisting does not support spread arguments because spread iteration timing cannot be preserved.");
            }
            const callee = captureInlineHostExpression(cloneFallback(node.expression), state, "callee");
            const statements = [callee.statement];
            const finalArguments = [];
            for (const { lowered, spread } of loweredArguments) {
              statements.push(...lowered.statements);
              const argument = captureInlineHostExpression(lowered.expression, state, "call_arg");
              statements.push(argument.statement);
              const argumentExpression = factory.createIdentifier(argument.name);
              finalArguments.push(spread ? factory.createSpreadElement(argumentExpression) : argumentExpression);
            }
            return {
              statements,
              expression: factory.createCallExpression(
                factory.createIdentifier(callee.name),
                node.typeArguments?.map((typeArgument) => ts.factory.cloneNode(typeArgument)),
                finalArguments,
              ),
            };
          }
        }
        return { statements: [], expression: cloneFallback(node) };
      }
      if (ts.isParenthesizedExpression(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return { statements: lowered.statements, expression: factory.createParenthesizedExpression(lowered.expression) };
      }
      if (ts.isNonNullExpression(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return { statements: lowered.statements, expression: factory.createNonNullExpression(lowered.expression) };
      }
      if (ts.isAsExpression(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return { statements: lowered.statements, expression: factory.createAsExpression(lowered.expression, cloneTypeNode(node.type)) };
      }
      if (ts.isTypeAssertionExpression(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return { statements: lowered.statements, expression: factory.createTypeAssertion(cloneTypeNode(node.type), lowered.expression) };
      }
      if (ts.isSatisfiesExpression?.(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return { statements: lowered.statements, expression: factory.createSatisfiesExpression(lowered.expression, cloneTypeNode(node.type)) };
      }
      if (ts.isPropertyAccessExpression(node)) {
        const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        return {
          statements: lowered.statements,
          // 保留实参访问的类型来源，后续容器 transform 才能识别数组/字符串长度。
          expression: preserveOriginalNode(factory.createPropertyAccessExpression(lowered.expression, factory.createIdentifier(node.name.text)), node),
        };
      }
      if (ts.isElementAccessExpression(node) && node.argumentExpression !== undefined) {
        const receiver = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
        const key = lowerInlineExpressionForStatementHost(node.argumentExpression, state, stack, parentExpansion);
        const statements = [...receiver.statements];
        let receiverExpression = receiver.expression;
        if (key.statements.length > 0) {
          const capturedReceiver = captureInlineHostExpression(receiverExpression, state, "element_receiver");
          statements.push(capturedReceiver.statement);
          receiverExpression = factory.createIdentifier(capturedReceiver.name);
        }
        statements.push(...key.statements);
        return {
          statements,
          expression: preserveOriginalNode(factory.createElementAccessExpression(receiverExpression, key.expression), node),
        };
      }
      if (ts.isPrefixUnaryExpression(node)
        && node.operator !== ts.SyntaxKind.PlusPlusToken
        && node.operator !== ts.SyntaxKind.MinusMinusToken) {
        const lowered = lowerInlineExpressionForStatementHost(node.operand, state, stack, parentExpansion);
        return {
          statements: lowered.statements,
          expression: factory.createPrefixUnaryExpression(node.operator, lowered.expression),
        };
      }
      if (ts.isConditionalExpression(node)) {
        const condition = lowerInlineExpressionForStatementHost(node.condition, state, stack, parentExpansion);
        const whenTrue = lowerInlineExpressionForStatementHost(node.whenTrue, state, stack, parentExpansion);
        const whenFalse = lowerInlineExpressionForStatementHost(node.whenFalse, state, stack, parentExpansion);
        if (whenTrue.statements.length === 0 && whenFalse.statements.length === 0) {
          return {
            statements: condition.statements,
            expression: factory.createConditionalExpression(
              condition.expression,
              factory.createToken(ts.SyntaxKind.QuestionToken),
              whenTrue.expression,
              factory.createToken(ts.SyntaxKind.ColonToken),
              whenFalse.expression,
            ),
          };
        }
        const resultName = state.nextFreshName("conditional_result");
        const resultDeclaration = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(resultName),
              factory.createToken(ts.SyntaxKind.ExclamationToken),
              createExpressionTypeNode(node, parentExpansion?.ultimateUseSite ?? node),
              undefined,
            ),
          ], ts.NodeFlags.Let),
        );
        const assignResult = (lowered) => factory.createBlock([
          ...lowered.statements,
          factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), lowered.expression)),
        ], true);
        return {
          statements: [
            ...condition.statements,
            resultDeclaration,
            factory.createIfStatement(condition.expression, assignResult(whenTrue), assignResult(whenFalse)),
          ],
          expression: factory.createIdentifier(resultName),
        };
      }
      if (ts.isBinaryExpression(node)) {
        const left = lowerInlineExpressionForStatementHost(node.left, state, stack, parentExpansion);
        const right = lowerInlineExpressionForStatementHost(node.right, state, stack, parentExpansion);
        const shortCircuit = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          || node.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
        if (shortCircuit && right.statements.length > 0) {
          const capturedLeft = captureInlineHostExpression(left.expression, state, "short_circuit_left");
          const resultName = state.nextFreshName("short_circuit_result");
          const resultDeclaration = factory.createVariableStatement(
            undefined,
            factory.createVariableDeclarationList([
              factory.createVariableDeclaration(
                factory.createIdentifier(resultName),
                undefined,
                undefined,
                factory.createIdentifier(capturedLeft.name),
              ),
            ], ts.NodeFlags.Let),
          );
          let evaluateRightCondition;
          if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
            evaluateRightCondition = factory.createIdentifier(capturedLeft.name);
          } else if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
            evaluateRightCondition = factory.createPrefixUnaryExpression(
              ts.SyntaxKind.ExclamationToken,
              factory.createIdentifier(capturedLeft.name),
            );
          } else {
            evaluateRightCondition = factory.createBinaryExpression(
              factory.createBinaryExpression(
                factory.createIdentifier(capturedLeft.name),
                ts.SyntaxKind.EqualsEqualsEqualsToken,
                createUndefinedValue(),
              ),
              ts.SyntaxKind.BarBarToken,
              factory.createBinaryExpression(
                factory.createIdentifier(capturedLeft.name),
                ts.SyntaxKind.EqualsEqualsEqualsToken,
                factory.createNull(),
              ),
            );
          }
          return {
            statements: [
              ...left.statements,
              capturedLeft.statement,
              resultDeclaration,
              factory.createIfStatement(
                evaluateRightCondition,
                factory.createBlock([
                  ...right.statements,
                  factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), right.expression)),
                ], true),
              ),
            ],
            expression: factory.createIdentifier(resultName),
          };
        }
        if (isAssignmentOperator(node.operatorToken.kind) && (left.statements.length > 0 || right.statements.length > 0)) {
          throwInlineError(node, "inline expression hoisting does not support assignment expressions.");
        }
        const statements = [...left.statements];
        let leftExpression = left.expression;
        if (right.statements.length > 0) {
          const capturedLeft = captureInlineHostExpression(leftExpression, state, "binary_left");
          statements.push(capturedLeft.statement);
          leftExpression = factory.createIdentifier(capturedLeft.name);
        }
        statements.push(...right.statements);
        return {
          statements,
          expression: factory.createBinaryExpression(leftExpression, node.operatorToken.kind, right.expression),
        };
      }
      return { statements: [], expression: cloneFallback(node) };
    }

    function estimateInlineStatementLowerBound(callExpression, info, target) {
      const summary = getInlineSummary(info, callExpression);
      let parameterCaptureCount = 0;
      for (let index = 0; index < callExpression.arguments.length; index++) {
        const argument = callExpression.arguments[index];
        if (!canDirectlySubstituteInlineArgument(info, index, argument, undefined, callExpression)) {
          parameterCaptureCount += 1;
        }
      }
      for (let index = callExpression.arguments.length; index < summary.parameterCount; index++) {
        if (inlineParameterIsWritten(info, index)) {
          parameterCaptureCount += 1;
        }
      }
      return parameterCaptureCount
        + summary.recursiveBaseCostLowerBound
        + 1
        + getStatementTargetCost(target);
    }

    function createInlineStatementArgumentPlans(callExpression, info, state, parentExpansion) {
      const summary = getInlineSummary(info, callExpression);
      const typeEnclosingNode = parentExpansion?.ultimateUseSite ?? callExpression;
      const actual = [];
      for (let index = 0; index < callExpression.arguments.length; index++) {
        const argument = callExpression.arguments[index];
        if (ts.isSpreadElement(argument)) {
          throwInlineError(argument, "@inline does not support spread arguments.");
        }
        const reservedTempName = state.nextFreshName(index < summary.parameterCount ? "arg" : "extra_arg");
        const loweredArgument = lowerInlineExpressionForStatementHost(
          argument,
          state,
          parentExpansion?.stack ?? [],
          parentExpansion,
        );
        const parameter = info.node.parameters[index];
        let mode = "evaluate-only";
        if (parameter !== undefined) {
          mode = loweredArgument.statements.length === 0
            && canDirectlySubstituteEffectiveInlineArgument(
              info,
              index,
              loweredArgument.expression,
              undefined,
              callExpression,
            )
            ? "direct"
            : "capture";
        }
        const written = mode === "capture" && inlineParameterIsWritten(info, index);
        actual.push({
          parameter,
          loweredExpression: loweredArgument.expression,
          prefixStatements: loweredArgument.statements,
          mode,
          reservedTempName,
          declarationFlags: written ? ts.NodeFlags.Let : ts.NodeFlags.Const,
          typeNode: written ? createExpressionTypeNode(parameter.name, typeEnclosingNode) : undefined,
        });
      }
      const missing = [];
      for (let index = callExpression.arguments.length; index < summary.parameterCount; index++) {
        const parameter = info.node.parameters[index];
        const written = inlineParameterIsWritten(info, index);
        missing.push({
          parameter,
          mode: written ? "capture-undefined" : "direct-undefined",
          declarationFlags: written ? ts.NodeFlags.Let : undefined,
          typeNode: written ? createExpressionTypeNode(parameter.name, typeEnclosingNode) : undefined,
        });
      }
      return { actual, missing };
    }

    function assertInlineStatementBudgetNotObviouslyExceeded(callExpression, info, target) {
      const summary = getInlineSummary(info, callExpression);
      const estimatedLowerBound = estimateInlineStatementLowerBound(callExpression, info, target);
      if (estimatedLowerBound > summary.maxStatements) {
        throwInlineError(callExpression, "inline expansion obviously exceeds the configured statement/fragment limit.");
      }
    }

    function createRuntimeReference(info, currentSourceFile, importManager, node, ultimateUseSite) {
      const summary = getInlineSummary(info, node);
      const valueSymbol = ts.isIdentifier(node) ? getIdentifierValueSymbol(node) : undefined;
      const sourceDefinition = valueSymbol !== undefined
        ? resolveSourceDefinitionFromSymbol(program, valueSymbol)
        : resolveSourceDefinition(program, node);
      assertRuntimeDependencyTracked(summary, sourceDefinition, node);
      const resolvedDeclaration = getSourceDeclaration(sourceDefinition);
      const originalSource = sourceFileByName.get(sourceDefinition.filePath) ?? program.getSourceFile(sourceDefinition.filePath);
      if (originalSource === undefined) {
        return factory.createIdentifier(node.text);
      }
      if (normalizePath(currentSourceFile.fileName) === normalizePath(originalSource.fileName)) {
        const originalSymbol = checker.getSymbolAtLocation(node);
        const resolvedOriginalSymbol = getAliasedSymbol(originalSymbol);
        const originalUseSite = getOriginalNodeIfDistinct(ultimateUseSite);
        if (originalUseSite === undefined && isSynthesizedNode(ultimateUseSite)) {
          return factory.createIdentifier(node.text);
        }
        const lexicalUseSite = originalUseSite ?? ultimateUseSite;
        const hostSymbol = checker.resolveName(node.text, lexicalUseSite, ts.SymbolFlags.Value, false);
        const resolvedHostSymbol = getAliasedSymbol(hostSymbol);
        if (hostSymbol !== originalSymbol && resolvedHostSymbol !== resolvedOriginalSymbol) {
          throwInlineError(ultimateUseSite, "inline same-file runtime dependency '" + node.text + "' is shadowed at the final expansion site.");
        }
        return factory.createIdentifier(node.text);
      }
      const currentPackage = getPackageBoundaryForFile(program, currentSourceFile.fileName);
      const dependencyPackage = getPackageBoundaryForFile(program, originalSource.fileName);
      const isCrossPackage = (currentPackage === undefined) !== (dependencyPackage === undefined)
        || (currentPackage !== undefined && dependencyPackage !== undefined && currentPackage.rootPath !== dependencyPackage.rootPath);
      if (isCrossPackage) {
        const originalImport = getOriginalNamedImportProvenance(node);
        if (originalImport !== undefined && !originalImport.moduleSpecifier.startsWith(".") && !originalImport.moduleSpecifier.startsWith("/")) {
          const provenance = resolvePublicImportProvenance(program, node.getSourceFile().fileName, originalImport.moduleSpecifier, originalImport.importedName);
          if (provenance !== undefined && provenance.sourceKey === getSourceDefinitionKey(sourceDefinition)) {
            const hostProvenance = resolvePublicImportProvenance(
              program,
              currentSourceFile.fileName,
              originalImport.moduleSpecifier,
              originalImport.importedName,
            );
            if (hostProvenance === undefined || hostProvenance.sourceKey !== getSourceDefinitionKey(sourceDefinition)) {
              throwInlineError(node, "inline original public provenance resolves to a different source identity at the final host.");
            }
            const namespaceName = importManager.ensureNamespaceImport(originalImport.moduleSpecifier);
            return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(originalImport.importedName)), node);
          }
        }
        const publicAccess = resolveUniquePublicAccessPath(program, sourceDefinition);
        if (publicAccess.moduleFilePaths.some((moduleFilePath) => normalizePath(moduleFilePath) !== normalizePath(sourceDefinition.filePath))) {
          throwInlineError(node, "inline cross-package dependency has no original public provenance and its public access path would add a wrapper module evaluation edge.");
        }
        const publicModuleSpecifier = createPackageModuleSpecifier(publicAccess.packageName, publicAccess.accessPath);
        const hostProvenance = resolvePublicImportProvenance(
          program,
          currentSourceFile.fileName,
          publicModuleSpecifier,
          publicAccess.exportName,
        );
        if (hostProvenance === undefined || hostProvenance.sourceKey !== getSourceDefinitionKey(sourceDefinition)) {
          throwInlineError(node, "inline conditional public fallback resolves to a different source identity at the final host.");
        }
        const namespaceName = importManager.ensureNamespaceImport(publicModuleSpecifier);
        return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(publicAccess.exportName)), node);
      }
      const exportedInfo = getExportedRuntimeDeclarationInfo(resolvedDeclaration);
      if (exportedInfo !== undefined) {
        const moduleSpecifier = createRelativeModuleSpecifier(currentSourceFile, exportedInfo.sourceFile);
        const namespaceName = importManager.ensureNamespaceImport(moduleSpecifier);
        return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(exportedInfo.exportName)), node);
      }
      throwInlineError(node, "inline import hauling only supports exported runtime value dependencies.");
    }

    function getNonPublicMemberDeclaration(node) {
      const symbol = ts.isPropertyAccessExpression(node)
        ? checker.getSymbolAtLocation(node.name)
        : ts.isElementAccessExpression(node)
          && node.argumentExpression !== undefined
          && ts.isStringLiteralLike(node.argumentExpression)
          ? checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text)
          : undefined;
      const declaration = symbol !== undefined && symbol.declarations !== undefined ? symbol.declarations[0] : undefined;
      if (declaration === undefined
        || declaration.modifiers === undefined
        || !declaration.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)) {
        return undefined;
      }
      return declaration;
    }

    function getEnclosingClass(node) {
      let current = node;
      while (current !== undefined) {
        if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) {
          return current;
        }
        current = current.parent;
      }
      return undefined;
    }

    function assertResidualMemberVisibleAtUseSite(node, ultimateUseSite) {
      const declaration = getNonPublicMemberDeclaration(node);
      if (declaration === undefined) {
        return;
      }
      const declaringClass = getEnclosingClass(declaration);
      const originalUseSite = getOriginalNodeIfDistinct(ultimateUseSite) ?? ultimateUseSite;
      const useSiteClass = getEnclosingClass(originalUseSite);
      if (declaringClass !== undefined && useSiteClass === declaringClass) {
        return;
      }
      throwInlineError(node, "inline expansion leaves a private/protected member that is not visible at the final expansion site.");
    }

    function cloneExpression(node, expansion) {
      const operation = getMathOperation(ts, checker, node);
      if (operation) {
        const lowered = lowerRobloxMathOperation(ts, checker, factory, operation, node, child => cloneExpression(child, expansion), expansion.ultimateUseSite);
        // 平台数学 lowering 产生的原生 math 调用已无源码 symbol。
        if (ts.isCallExpression(lowered)) pass?.noteLoweredMath?.(lowered);
        return lowered;
      }
      const constantExpression = tryCreateInlineConstantExpression(node);
      if (constantExpression !== undefined) {
        return constantExpression;
      }
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        if (parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.name === node) {
          return factory.createIdentifier(node.text);
        }
        if (parent !== undefined && ts.isPropertyAssignment(parent) && parent.name === node) {
          return factory.createIdentifier(node.text);
        }
        const rawSymbol = getIdentifierValueSymbol(node);
        const symbol = getAliasedSymbol(rawSymbol);
        const replacement = (symbol !== undefined && expansion.renameBySymbol.has(symbol))
          ? expansion.renameBySymbol.get(symbol)
          : ((rawSymbol !== undefined && expansion.renameBySymbol.has(rawSymbol))
            ? expansion.renameBySymbol.get(rawSymbol)
            : expansion.renameByName.get(node.text));
        if (replacement !== undefined) {
          if (typeof replacement === "string") {
            return factory.createIdentifier(replacement);
          }
          if (ts.isIdentifier(replacement)) {
            return factory.createIdentifier(replacement.text);
          }
          return ts.visitNode(replacement, visitNode);
        }
        if (getAmbientGlobalInfo(node) !== undefined) {
          return cloneIdentifierWithOriginal(node, expansion);
        }
        const declaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
        if (declaration !== undefined
          && (ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) || ts.isBindingElement(declaration))
          && getFunctionLikeOwner(declaration) === expansion.info.node) {
          return factory.createIdentifier(node.text);
        }
        if (rawSymbol === undefined && isSynthesizedNode(node)) {
          return factory.createIdentifier(node.text);
        }
        return createRuntimeReference(expansion.info, expansion.state.sourceFile, expansion.state.importManager, node, expansion.ultimateUseSite);
      }
      if (ts.isShorthandPropertyAssignment(node)) {
        const ambientInfo = getAmbientGlobalInfo(node.name);
        const clonedValue = cloneExpression(node.name, expansion);
        const clonedInitializer = node.objectAssignmentInitializer !== undefined
          ? cloneExpression(node.objectAssignmentInitializer, expansion)
          : undefined;
        if (ambientInfo !== undefined && ts.isIdentifier(clonedValue) && clonedValue.text === node.name.text) {
          const cloned = factory.createShorthandPropertyAssignment(clonedValue, clonedInitializer);
          cloned.__bloxwebAmbientGlobalOriginal = node.name;
          return cloned;
        }
        if (ambientInfo === undefined && ts.isIdentifier(clonedValue) && clonedValue.text === node.name.text) {
          return factory.createShorthandPropertyAssignment(clonedValue, clonedInitializer);
        }
        if (clonedInitializer !== undefined) {
          throwInlineError(node, "inline cannot rename a shorthand property with an object assignment initializer.");
        }
        return factory.createPropertyAssignment(factory.createIdentifier(node.name.text), clonedValue);
      }
      if (ts.isNumericLiteral(node)) {
        return factory.createNumericLiteral(node.text);
      }
      if (ts.isStringLiteral(node)) {
        return factory.createStringLiteral(node.text);
      }
      if (ts.isNoSubstitutionTemplateLiteral(node)) {
        return factory.createNoSubstitutionTemplateLiteral(node.text, node.rawText, node.templateFlags);
      }
      if (ts.isTemplateExpression(node)) {
        return factory.createTemplateExpression(
          factory.createTemplateHead(node.head.text, node.head.rawText, node.head.templateFlags),
          node.templateSpans.map((span) => {
            const literal = span.literal;
            const clonedLiteral = ts.isTemplateMiddle(literal)
              ? factory.createTemplateMiddle(literal.text, literal.rawText, literal.templateFlags)
              : factory.createTemplateTail(literal.text, literal.rawText, literal.templateFlags);
            return factory.createTemplateSpan(cloneExpression(span.expression, expansion), clonedLiteral);
          }),
        );
      }
      if (node.kind === ts.SyntaxKind.TrueKeyword) {
        return factory.createTrue();
      }
      if (node.kind === ts.SyntaxKind.FalseKeyword) {
        return factory.createFalse();
      }
      if (node.kind === ts.SyntaxKind.NullKeyword) {
        return factory.createNull();
      }
      if (ts.isCallExpression(node)) {
        const inlineInfo = resolveInlineCallInfo(node);
        if (inlineInfo !== undefined) {
          const summary = getInlineSummary(inlineInfo, node);
          if (summary.classification !== "expression") {
            throwInlineError(node, "inline callee cannot be expanded in expression position.");
          }
          return expandInlineExpression(node, inlineInfo, expansion.state, expansion.stack.slice(), expansion.ultimateUseSite, expansion);
        }
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        assertResidualMemberVisibleAtUseSite(node, expansion.ultimateUseSite);
      }
      if (ts.isParenthesizedExpression(node)) {
        return factory.createParenthesizedExpression(cloneExpression(node.expression, expansion));
      }
      if (ts.isNonNullExpression(node)) {
        return factory.createNonNullExpression(cloneExpression(node.expression, expansion));
      }
      if (ts.isAsExpression(node)) {
        return factory.createAsExpression(
          cloneExpression(node.expression, expansion),
          materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
        );
      }
      if (ts.isTypeAssertionExpression(node)) {
        return factory.createTypeAssertion(
          materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
          cloneExpression(node.expression, expansion),
        );
      }
      if (ts.isSatisfiesExpression?.(node)) {
        return factory.createSatisfiesExpression(
          cloneExpression(node.expression, expansion),
          materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
        );
      }
      return ts.visitEachChild(
        node,
        (child) => ts.isTypeNode(child)
          ? materializeInlineTypeNode(child, expansion.ultimateUseSite)
          : cloneExpression(child, expansion),
        context,
      );
    }

    function createRenameMap(info, state) {
      const renameBySymbol = new Map();
      const renameByName = new Map();
      for (const parameter of info.node.parameters) {
        setRenameEntry(renameBySymbol, renameByName, checker.getSymbolAtLocation(parameter.name), parameter.name.text, state.nextFreshName(parameter.name.text));
      }
      function visit(current) {
        if (ts.isVariableDeclaration(current) || ts.isBindingElement(current)) {
          const symbol = checker.getSymbolAtLocation(current.name);
          const resolvedSymbol = getAliasedSymbol(symbol);
          if ((resolvedSymbol !== undefined && !renameBySymbol.has(resolvedSymbol)) || (symbol !== undefined && !renameBySymbol.has(symbol))) {
            const baseName = ts.isIdentifier(current.name) ? current.name.text : "local";
            setRenameEntry(renameBySymbol, renameByName, symbol, baseName, state.nextFreshName(baseName));
          }
        }
        ts.forEachChild(current, visit);
      }
      visit(info.node.body);
      return { renameBySymbol, renameByName };
    }

    function createInlineExpressionArgumentPlans(callExpression, info, parentExpansion) {
      if (callExpression.arguments.length > info.node.parameters.length) {
        return undefined;
      }
      const plans = [];
      for (let index = 0; index < callExpression.arguments.length; index++) {
        const argument = callExpression.arguments[index];
        const effectiveArgument = getEffectiveInlineArgument(argument, parentExpansion);
        if (!canDirectlySubstituteEffectiveInlineArgument(
          info,
          index,
          effectiveArgument,
          parentExpansion,
          callExpression,
        )) {
          return undefined;
        }
        plans.push({
          emitExpression: parentExpansion === undefined ? argument : cloneExpression(argument, parentExpansion),
        });
      }
      return plans;
    }

    function expandInlineExpression(
      callExpression,
      info,
      state,
      stack,
      ultimateUseSite = callExpression,
      parentExpansion,
      plannedArguments,
    ) {
      const summary = getInlineSummary(info, callExpression);
      validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state);
      if (stack.includes(info.key)) {
        const cyclePath = stack.concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
        throwInlineError(callExpression, "inline cycle detected: " + cyclePath.join(" -> "));
      }
      if (summary.classification !== "expression") {
        throwInlineError(callExpression, "inline callee cannot be expanded in expression position.");
      }
      const argumentPlans = plannedArguments ?? createInlineExpressionArgumentPlans(callExpression, info, parentExpansion);
      if (argumentPlans === undefined) {
        throwInlineError(callExpression, "expression-level inline only supports simple arguments without temporary evaluation.");
      }
      stack.push(info.key);
      const renameBySymbol = new Map();
      const renameByName = new Map();
      for (let index = 0; index < summary.parameterCount; index++) {
        const parameter = info.node.parameters[index];
        const argumentPlan = argumentPlans[index];
        const effectiveArgument = argumentPlan === undefined ? createUndefinedValue() : argumentPlan.emitExpression;
        setRenameEntry(renameBySymbol, renameByName, checker.getSymbolAtLocation(parameter.name), parameter.name.text, effectiveArgument);
      }
      const expansion = { info, state, stack, renameBySymbol, renameByName, ultimateUseSite };
      const bodyReturn = info.node.body.statements[0];
      const expression = bodyReturn.expression;
      const result = cloneExpression(expression, expansion);
      stack.pop();
      return result;
    }

    function cloneBindingName(name, renameBySymbol) {
      if (!ts.isIdentifier(name)) {
        throw new Error("inline binding clone only supports identifiers.");
      }
      const rawSymbol = checker.getSymbolAtLocation(name);
      const symbol = getAliasedSymbol(rawSymbol);
      const renamed = (symbol !== undefined ? renameBySymbol.get(symbol) : undefined) ?? (rawSymbol !== undefined ? renameBySymbol.get(rawSymbol) : undefined);
      return factory.createIdentifier(renamed ?? name.text);
    }

    function cloneVariableDeclarationList(declarationList, expansion) {
      const declarations = declarationList.declarations.map((declaration) => factory.createVariableDeclaration(
        cloneBindingName(declaration.name, expansion.renameBySymbol),
        declaration.exclamationToken,
        declaration.type !== undefined
          ? materializeInlineTypeNode(declaration.type, expansion.ultimateUseSite)
          : undefined,
        declaration.initializer !== undefined ? cloneExpression(declaration.initializer, expansion) : undefined,
      ));
      return factory.createVariableDeclarationList(declarations, declarationList.flags);
    }

    function cloneVariableStatement(statement, expansion) {
      return factory.createVariableStatement(undefined, cloneVariableDeclarationList(statement.declarationList, expansion));
    }

    function cloneStatementList(statements, expansion, resultTarget, didReturnName) {
      const out = [];
      for (const statement of statements) {
        const replacement = rewriteStatement(statement, expansion, resultTarget, didReturnName);
        for (const nextStatement of replacement) {
          out.push(nextStatement);
        }
      }
      return out;
    }

    function statementContainsReturn(statement) {
      if (ts.isReturnStatement(statement)) {
        return true;
      }
      if (ts.isBlock(statement)) {
        return statement.statements.some(statementContainsReturn);
      }
      if (ts.isIfStatement(statement)) {
        return statementContainsReturn(statement.thenStatement)
          || (statement.elseStatement !== undefined && statementContainsReturn(statement.elseStatement));
      }
      if (ts.isForStatement(statement)
        || ts.isForInStatement(statement)
        || ts.isForOfStatement(statement)
        || ts.isWhileStatement(statement)
        || ts.isDoStatement(statement)) {
        return statementContainsReturn(statement.statement);
      }
      if (ts.isSwitchStatement(statement)) {
        return statement.caseBlock.clauses.some((clause) => clause.statements.some(statementContainsReturn));
      }
      return false;
    }

    function statementListContainsReturn(statements) {
      return statements.some(statementContainsReturn);
    }

    function canLowerTrailingReturnWithoutLabel(statements) {
      if (statements.length === 0) {
        return false;
      }
      const trailing = statements[statements.length - 1];
      if (!ts.isReturnStatement(trailing)) {
        return false;
      }
      for (let index = 0; index < statements.length - 1; index++) {
        if (statementContainsReturn(statements[index])) {
          return false;
        }
      }
      if (trailing.expression !== undefined && ts.isCallExpression(trailing.expression)) {
        const inlineInfo = resolveInlineCallInfo(trailing.expression);
        if (inlineInfo !== undefined && getInlineSummary(inlineInfo, trailing.expression).classification !== "expression") {
          return false;
        }
      }
      return true;
    }

    function wrapRewrittenStatement(statements) {
      return statements.length === 1 ? statements[0] : factory.createBlock(statements, true);
    }

    function createDidReturnWrite(didReturnName) {
      if (didReturnName === undefined) {
        throw new Error("inline structured return requires a didReturn target.");
      }
      return factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(didReturnName), factory.createTrue()));
    }

    function createDidReturnPropagation(didReturnName) {
      if (didReturnName === undefined) {
        throw new Error("inline structured return propagation requires a didReturn target.");
      }
      return factory.createIfStatement(
        factory.createIdentifier(didReturnName),
        factory.createBreakStatement(),
        undefined,
      );
    }

    function cloneLoopBody(statement, expansion, resultTarget, didReturnName) {
      return ts.isBlock(statement)
        ? factory.createBlock(cloneStatementList(statement.statements, expansion, resultTarget, didReturnName), true)
        : wrapRewrittenStatement(rewriteStatement(statement, expansion, resultTarget, didReturnName));
    }

    function cloneForInitializer(initializer, expansion) {
      if (initializer === undefined) {
        return undefined;
      }
      return ts.isVariableDeclarationList(initializer)
        ? cloneVariableDeclarationList(initializer, expansion)
        : cloneExpression(initializer, expansion);
    }

    function rewriteStatement(statement, expansion, resultTarget, didReturnName) {
      if (ts.isReturnStatement(statement)) {
        if (statement.expression !== undefined && ts.isCallExpression(statement.expression)) {
          const inlineInfo = resolveInlineCallInfo(statement.expression);
          const inlineSummary = inlineInfo !== undefined ? getInlineSummary(inlineInfo, statement.expression) : undefined;
          if (inlineInfo !== undefined && inlineSummary !== undefined && inlineSummary.classification !== "expression") {
            const nestedTarget = resultTarget !== undefined
              ? { kind: "assign", name: resultTarget }
              : { kind: "void" };
            return [
              ...expandInlineStatement(statement.expression, inlineInfo, expansion.state, expansion.stack.slice(), nestedTarget, expansion),
              createDidReturnWrite(didReturnName),
              factory.createBreakStatement(),
            ];
          }
        }
        if (statement.expression !== undefined) {
          const clonedExpression = cloneExpression(statement.expression, expansion);
          return [
            resultTarget === undefined
              ? factory.createExpressionStatement(clonedExpression)
              : factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultTarget), clonedExpression)),
            createDidReturnWrite(didReturnName),
            factory.createBreakStatement(),
          ];
        }
        return [createDidReturnWrite(didReturnName), factory.createBreakStatement()];
      }
      if (ts.isThrowStatement(statement)) {
        return [factory.createThrowStatement(statement.expression !== undefined ? cloneExpression(statement.expression, expansion) : undefined)];
      }
      if (ts.isVariableStatement(statement)) {
        const nested = tryExpandStatementInline(statement, expansion.state, expansion.stack, expansion);
        if (nested !== undefined) {
          return nested;
        }
        return [cloneVariableStatement(statement, expansion)];
      }
      if (ts.isExpressionStatement(statement)) {
        const nested = tryExpandStatementInline(statement, expansion.state, expansion.stack, expansion);
        if (nested !== undefined) {
          return nested;
        }
        return [factory.createExpressionStatement(cloneExpression(statement.expression, expansion))];
      }
      if (ts.isIfStatement(statement)) {
        const nested = tryExpandIfConditionInline(
          statement,
          expansion.state,
          expansion.stack,
          expansion,
          resultTarget,
          didReturnName,
        );
        if (nested !== undefined) {
          return [nested];
        }
        return [factory.createIfStatement(
          cloneExpression(statement.expression, expansion),
          ts.isBlock(statement.thenStatement)
            ? factory.createBlock(cloneStatementList(statement.thenStatement.statements, expansion, resultTarget, didReturnName), true)
            : wrapRewrittenStatement(rewriteStatement(statement.thenStatement, expansion, resultTarget, didReturnName)),
          statement.elseStatement === undefined
            ? undefined
            : ts.isBlock(statement.elseStatement)
              ? factory.createBlock(cloneStatementList(statement.elseStatement.statements, expansion, resultTarget, didReturnName), true)
              : wrapRewrittenStatement(rewriteStatement(statement.elseStatement, expansion, resultTarget, didReturnName)),
        )];
      }
      if (ts.isBlock(statement)) {
        return [factory.createBlock(cloneStatementList(statement.statements, expansion, resultTarget, didReturnName), true)];
      }
      if (ts.isForStatement(statement)) {
        const loop = factory.createForStatement(
          cloneForInitializer(statement.initializer, expansion),
          statement.condition !== undefined ? cloneExpression(statement.condition, expansion) : undefined,
          statement.incrementor !== undefined ? cloneExpression(statement.incrementor, expansion) : undefined,
          cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
        );
        return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
      }
      if (ts.isForInStatement(statement)) {
        const loop = factory.createForInStatement(
          cloneForInitializer(statement.initializer, expansion),
          cloneExpression(statement.expression, expansion),
          cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
        );
        return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
      }
      if (ts.isForOfStatement(statement)) {
        const loop = factory.createForOfStatement(
          statement.awaitModifier,
          cloneForInitializer(statement.initializer, expansion),
          cloneExpression(statement.expression, expansion),
          cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
        );
        return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
      }
      if (ts.isWhileStatement(statement)) {
        const loop = factory.createWhileStatement(
          cloneExpression(statement.expression, expansion),
          cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
        );
        return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
      }
      if (ts.isDoStatement(statement)) {
        const loop = factory.createDoStatement(
          cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
          cloneExpression(statement.expression, expansion),
        );
        return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
      }
      if (ts.isSwitchStatement(statement)) {
        const clauses = statement.caseBlock.clauses.map((clause) => ts.isCaseClause(clause)
          ? factory.createCaseClause(
            cloneExpression(clause.expression, expansion),
            cloneStatementList(clause.statements, expansion, resultTarget, didReturnName),
          )
          : factory.createDefaultClause(cloneStatementList(clause.statements, expansion, resultTarget, didReturnName)));
        const switchStatement = factory.createSwitchStatement(
          cloneExpression(statement.expression, expansion),
          factory.createCaseBlock(clauses),
        );
        return statementContainsReturn(statement) ? [switchStatement, createDidReturnPropagation(didReturnName)] : [switchStatement];
      }
      if (ts.isBreakStatement(statement)) {
        return [factory.createBreakStatement()];
      }
      if (ts.isContinueStatement(statement)) {
        return [factory.createContinueStatement()];
      }
      throwInlineError(statement, "inline body contains an unsupported statement kind.");
    }

    function expandInlineStatement(callExpression, info, state, stack, target, parentExpansion) {
      const summary = getInlineSummary(info, callExpression);
      const ultimateUseSite = parentExpansion?.ultimateUseSite ?? callExpression;
      validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state);
      if (stack.includes(info.key)) {
        const cyclePath = stack.concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
        throwInlineError(callExpression, "inline cycle detected: " + cyclePath.join(" -> "));
      }
      let expressionArgumentPlans;
      if (parentExpansion === undefined
        && summary.classification === "expression"
        && (target.prefixStatements?.length ?? 0) === 0) {
        expressionArgumentPlans = createInlineExpressionArgumentPlans(callExpression, info, undefined);
      }
      if (expressionArgumentPlans !== undefined) {
        const result = expandInlineExpression(
          callExpression,
          info,
          state,
          stack.slice(),
          ultimateUseSite,
          undefined,
          expressionArgumentPlans,
        );
        if (target.kind === "return") {
          return [factory.createReturnStatement(result)];
        }
        if (target.kind === "variable") {
          return [factory.createVariableStatement(
            target.modifiers,
            factory.createVariableDeclarationList([
              factory.createVariableDeclaration(factory.createIdentifier(target.name), undefined, undefined, result),
            ], target.flags),
          )];
        }
        if (target.kind === "assign") {
          return [createTargetAssignment(target, result)];
        }
        return [factory.createExpressionStatement(result)];
      }
      assertInlineStatementBudgetNotObviouslyExceeded(callExpression, info, target);
      stack.push(info.key);
      const renameState = createRenameMap(info, state);
      const renameBySymbol = renameState.renameBySymbol;
      const renameByName = renameState.renameByName;
      const statements = [...(target.prefixStatements ?? [])];
      const argumentPlans = createInlineStatementArgumentPlans(callExpression, info, state, parentExpansion);
      for (const argumentPlan of argumentPlans.actual) {
        statements.push(...argumentPlan.prefixStatements);
        if (argumentPlan.mode === "direct") {
          const parameter = argumentPlan.parameter;
          setRenameEntry(
            renameBySymbol,
            renameByName,
            checker.getSymbolAtLocation(parameter.name),
            parameter.name.text,
            argumentPlan.loweredExpression,
          );
          continue;
        }
        statements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(argumentPlan.reservedTempName),
              undefined,
              argumentPlan.typeNode,
              argumentPlan.loweredExpression,
            ),
          ], argumentPlan.declarationFlags),
        ));
        if (argumentPlan.mode === "capture") {
          const parameter = argumentPlan.parameter;
          setRenameEntry(
            renameBySymbol,
            renameByName,
            checker.getSymbolAtLocation(parameter.name),
            parameter.name.text,
            argumentPlan.reservedTempName,
          );
        }
      }
      for (const missingPlan of argumentPlans.missing) {
        const parameter = missingPlan.parameter;
        const parameterSymbol = checker.getSymbolAtLocation(parameter.name);
        if (missingPlan.mode === "direct-undefined") {
          setRenameEntry(renameBySymbol, renameByName, parameterSymbol, parameter.name.text, createUndefinedValue());
          continue;
        }
        const parameterName = renameBySymbol.get(parameterSymbol) ?? renameByName.get(parameter.name.text);
        statements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(parameterName),
              factory.createToken(ts.SyntaxKind.ExclamationToken),
              missingPlan.typeNode,
              undefined,
            ),
          ], missingPlan.declarationFlags),
        ));
      }
      const expansion = { info, state, stack, renameBySymbol, renameByName, ultimateUseSite };
      const sourceBodyStatements = info.node.body.statements;
      const lowersTrailingReturn = canLowerTrailingReturnWithoutLabel(sourceBodyStatements);
      const writesTrailingReturnDirectly = lowersTrailingReturn
        && (target.kind === "return" || target.kind === "assign");
      const resultName = target.kind === "variable"
        ? target.name
        : target.kind === "void" || writesTrailingReturnDirectly
          ? undefined
          : state.nextFreshName("result");
      if (target.kind === "variable") {
        statements.push(factory.createVariableStatement(
          target.modifiers,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(target.name),
              factory.createToken(ts.SyntaxKind.ExclamationToken),
              createExpressionTypeNode(callExpression, ultimateUseSite),
              undefined,
            ),
          ], ts.NodeFlags.Let),
        ));
      } else if (resultName !== undefined) {
        statements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(resultName),
              factory.createToken(ts.SyntaxKind.ExclamationToken),
              createExpressionTypeNode(callExpression, ultimateUseSite),
              undefined,
            ),
          ], ts.NodeFlags.Let),
        ));
      }
      if (lowersTrailingReturn) {
        const trailingReturn = sourceBodyStatements[sourceBodyStatements.length - 1];
        const bodyStatements = cloneStatementList(sourceBodyStatements.slice(0, -1), expansion, resultName, undefined);
        const trailingExpression = trailingReturn.expression === undefined
          ? createUndefinedValue()
          : cloneExpression(trailingReturn.expression, expansion);
        if (target.kind === "return") {
          bodyStatements.push(factory.createReturnStatement(trailingReturn.expression === undefined ? undefined : trailingExpression));
        } else if (target.kind === "assign") {
          bodyStatements.push(createTargetAssignment(target, trailingExpression));
        } else if (resultName === undefined) {
          if (trailingReturn.expression !== undefined) {
            bodyStatements.push(factory.createExpressionStatement(trailingExpression));
          }
        } else {
          bodyStatements.push(factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), trailingExpression)));
        }
        statements.push(factory.createBlock(bodyStatements, true));
      } else if (statementListContainsReturn(sourceBodyStatements)) {
        const didReturnName = state.nextFreshName("did_return");
        statements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(factory.createIdentifier(didReturnName), undefined, undefined, factory.createFalse()),
          ], ts.NodeFlags.Let),
        ));
        const bodyStatements = cloneStatementList(sourceBodyStatements, expansion, resultName, didReturnName);
        statements.push(factory.createDoStatement(factory.createBlock(bodyStatements, true), factory.createFalse()));
      } else {
        const bodyStatements = cloneStatementList(sourceBodyStatements, expansion, resultName, undefined);
        statements.push(factory.createBlock(bodyStatements, true));
      }
      if (target.kind === "return" && !writesTrailingReturnDirectly) {
        statements.push(factory.createReturnStatement(resultName !== undefined ? factory.createIdentifier(resultName) : undefined));
      } else if (target.kind === "assign" && !writesTrailingReturnDirectly) {
        statements.push(createTargetAssignment(target, resultName !== undefined ? factory.createIdentifier(resultName) : createUndefinedValue()));
      }
      if (countStatementFragments(statements) > summary.maxStatements) {
        throwInlineError(callExpression, "inline expansion exceeds the configured statement/fragment limit.");
      }
      pass?.noteExpansion?.(info, statements, state);
      stack.pop();
      return statements;
    }

    function finishInlineAssignmentTarget(target, assignmentOperator, state) {
      if (assignmentOperator === ts.SyntaxKind.EqualsToken) {
        return target;
      }
      const compoundOperator = inlineCompoundBinaryOperatorByAssignmentOperator.get(assignmentOperator);
      if (compoundOperator === undefined) {
        return undefined;
      }
      const previousValueName = state.nextFreshName("assign_previous");
      const assignmentTarget = target.expression ?? factory.createIdentifier(target.name);
      const prefixStatements = target.prefixStatements ?? [];
      prefixStatements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(previousValueName),
            undefined,
            undefined,
            ts.factory.cloneNode(assignmentTarget),
          ),
        ], ts.NodeFlags.Const),
      ));
      return { ...target, compoundOperator, previousValueName, prefixStatements };
    }

    function inlineAssignmentRhsMayHaveEffects(callExpression, inlineInfo) {
      const summary = getInlineSummary(inlineInfo, callExpression);
      if (summary.classification !== "expression") {
        return true;
      }
      function expressionMayHaveEffects(node, activeInlineKeys) {
        if (ts.isCallExpression(node)
          && node.questionDotToken === undefined
          && node.expression.questionDotToken === undefined) {
          const nestedInfo = resolveInlineCallInfo(node);
          if (nestedInfo !== undefined) {
            const nestedSummary = getInlineSummary(nestedInfo, node);
            if (nestedSummary.classification !== "expression" || activeInlineKeys.has(nestedInfo.key)) {
              return true;
            }
            for (const argument of node.arguments) {
              if (ts.isSpreadElement(argument) || expressionMayHaveEffects(argument, activeInlineKeys)) {
                return true;
              }
            }
            const nestedReturn = nestedInfo.node.body.statements[0];
            if (!ts.isReturnStatement(nestedReturn) || nestedReturn.expression === undefined) {
              return true;
            }
            const nestedKeys = new Set(activeInlineKeys);
            nestedKeys.add(nestedInfo.key);
            return expressionMayHaveEffects(nestedReturn.expression, nestedKeys);
          }
          return true;
        }
        if (ts.isCallExpression(node)
          || ts.isNewExpression(node)
          || ts.isTaggedTemplateExpression(node)
          || ts.isAwaitExpression(node)
          || ts.isYieldExpression(node)
          || ts.isDeleteExpression(node)
          || (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind))
          || ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
            && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))) {
          return true;
        }
        let hasEffects = false;
        ts.forEachChild(node, (child) => {
          if (!hasEffects && expressionMayHaveEffects(child, activeInlineKeys)) {
            hasEffects = true;
          }
        });
        return hasEffects;
      }
      for (const argument of callExpression.arguments) {
        if (ts.isSpreadElement(argument) || expressionMayHaveEffects(argument, new Set([inlineInfo.key]))) {
          return true;
        }
      }
      const returnStatement = inlineInfo.node.body.statements[0];
      return !ts.isReturnStatement(returnStatement)
        || returnStatement.expression === undefined
        || expressionMayHaveEffects(returnStatement.expression, new Set([inlineInfo.key]));
    }

    function createInlineAssignmentTarget(node, state, parentExpansion, assignmentOperator, captureMutableBindings) {
      function originalIdentifierBindingMayBeReassigned(identifier) {
        if (parentExpansion === undefined) {
          return identifierBindingMayBeReassigned(identifier);
        }
        const replacement = getIdentifierReplacement(identifier, parentExpansion);
        if (replacement === undefined) {
          return identifierBindingMayBeReassigned(identifier);
        }
        if (typeof replacement === "string") {
          return false;
        }
        return ts.isIdentifier(replacement) && identifierBindingMayBeReassigned(replacement);
      }

      let target;
      if (ts.isIdentifier(node)) {
        const targetIdentifier = parentExpansion === undefined
          ? factory.createIdentifier(node.text)
          : cloneExpression(node, parentExpansion);
        if (!ts.isIdentifier(targetIdentifier)) {
          return undefined;
        }
        target = { kind: "assign", name: targetIdentifier.text };
        return finishInlineAssignmentTarget(target, assignmentOperator, state);
      }
      if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
        return undefined;
      }
      const cloneHostExpression = (expression) => parentExpansion === undefined
        ? ts.visitNode(expression, visitNode)
        : cloneExpression(expression, parentExpansion);
      const clonedReceiver = cloneHostExpression(node.expression);
      const prefixStatements = [];
      let receiverExpression = clonedReceiver;
      if ((!ts.isIdentifier(clonedReceiver) && clonedReceiver.kind !== ts.SyntaxKind.ThisKeyword)
        || (captureMutableBindings
          && ts.isIdentifier(clonedReceiver)
          && ts.isIdentifier(node.expression)
          && originalIdentifierBindingMayBeReassigned(node.expression))) {
        const receiverName = state.nextFreshName("assign_receiver");
        prefixStatements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(receiverName),
              undefined,
              undefined,
              clonedReceiver,
            ),
          ], ts.NodeFlags.Const),
        ));
        receiverExpression = factory.createIdentifier(receiverName);
      }
      if (ts.isPropertyAccessExpression(node)) {
        if (!ts.isIdentifier(node.name)) {
          return undefined;
        }
        target = {
          kind: "assign",
          expression: factory.createPropertyAccessExpression(receiverExpression, factory.createIdentifier(node.name.text)),
          prefixStatements,
        };
      } else {
        if (node.argumentExpression === undefined) {
          return undefined;
        }
        const clonedKey = cloneHostExpression(node.argumentExpression);
        let keyExpression = clonedKey;
        if ((!ts.isIdentifier(clonedKey) && !isCaptureStableInlineArgument(clonedKey))
          || (captureMutableBindings
            && ts.isIdentifier(clonedKey)
            && ts.isIdentifier(node.argumentExpression)
            && originalIdentifierBindingMayBeReassigned(node.argumentExpression))) {
          const keyName = state.nextFreshName("assign_key");
          prefixStatements.push(factory.createVariableStatement(
            undefined,
            factory.createVariableDeclarationList([
              factory.createVariableDeclaration(
                factory.createIdentifier(keyName),
                undefined,
                undefined,
                clonedKey,
              ),
            ], ts.NodeFlags.Const),
          ));
          keyExpression = factory.createIdentifier(keyName);
        }
        target = {
          kind: "assign",
          expression: factory.createElementAccessExpression(receiverExpression, keyExpression),
          prefixStatements,
        };
      }
      return finishInlineAssignmentTarget(target, assignmentOperator, state);
    }

    function tryExpandStatementInline(statement, state, stack, parentExpansion) {
      let callExpression;
      let target;
      let assignmentTargetNode;
      let assignmentOperator;
      if (ts.isReturnStatement(statement) && statement.expression !== undefined && ts.isCallExpression(statement.expression)) {
        callExpression = statement.expression;
        target = { kind: "return" };
      } else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
        const declaration = statement.declarationList.declarations[0];
        if (declaration.initializer !== undefined && ts.isCallExpression(declaration.initializer) && ts.isIdentifier(declaration.name)) {
          callExpression = declaration.initializer;
          const targetName = parentExpansion === undefined
            ? declaration.name.text
            : cloneBindingName(declaration.name, parentExpansion.renameBySymbol).text;
          target = { kind: "variable", name: targetName, flags: statement.declarationList.flags, modifiers: statement.modifiers };
        }
      } else if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
        callExpression = statement.expression;
        target = { kind: "void" };
      } else if (ts.isExpressionStatement(statement)
        && ts.isBinaryExpression(statement.expression)
        && isAssignmentOperator(statement.expression.operatorToken.kind)
        && ts.isCallExpression(statement.expression.right)) {
        callExpression = statement.expression.right;
        assignmentTargetNode = statement.expression.left;
        assignmentOperator = statement.expression.operatorToken.kind;
      }
      if (callExpression === undefined) {
        return undefined;
      }
      const inlineInfo = resolveInlineCallInfo(callExpression);
      if (inlineInfo === undefined) {
        return undefined;
      }
      if (assignmentTargetNode !== undefined && assignmentOperator !== undefined) {
        target = createInlineAssignmentTarget(
          assignmentTargetNode,
          state,
          parentExpansion,
          assignmentOperator,
          inlineAssignmentRhsMayHaveEffects(callExpression, inlineInfo),
        );
      }
      if (target === undefined) {
        return undefined;
      }
      return expandInlineStatement(callExpression, inlineInfo, state, stack.slice(), target, parentExpansion);
    }

    function tryExpandIfConditionInline(statement, state, stack, parentExpansion, resultTarget, didReturnName) {
      const cloneHostExpression = (expression) => parentExpansion === undefined
        ? ts.visitNode(expression, visitNode)
        : cloneExpression(expression, parentExpansion);
      const transformBranch = (branch) => {
        if (parentExpansion === undefined) {
          return ts.visitNode(branch, visitNode);
        }
        if (ts.isBlock(branch)) {
          return factory.createBlock(
            cloneStatementList(branch.statements, parentExpansion, resultTarget, didReturnName),
            true,
          );
        }
        return wrapRewrittenStatement(rewriteStatement(branch, parentExpansion, resultTarget, didReturnName));
      };
      let callExpression;
      let guardExpression;
      let negateResult = false;
      const condition = statement.expression;
      if (ts.isCallExpression(condition)) {
        callExpression = condition;
      } else if (ts.isPrefixUnaryExpression(condition)
        && condition.operator === ts.SyntaxKind.ExclamationToken
        && ts.isCallExpression(condition.operand)) {
        callExpression = condition.operand;
        negateResult = true;
      }
      if (callExpression === undefined) {
        if (!mayContainInlineCall(condition)) {
          return undefined;
        }
        const loweredCondition = lowerInlineExpressionForStatementHost(condition, state, stack, parentExpansion);
        if (loweredCondition.statements.length === 0) {
          return undefined;
        }
        return factory.createBlock([
          ...loweredCondition.statements,
          factory.updateIfStatement(
            statement,
            loweredCondition.expression,
            transformBranch(statement.thenStatement),
            statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
          ),
        ], true);
      }
      const inlineInfo = resolveInlineCallInfo(callExpression);
      if (inlineInfo === undefined) {
        return undefined;
      }
      const argumentPlans = createInlineExpressionArgumentPlans(callExpression, inlineInfo, parentExpansion);
      if (argumentPlans !== undefined) {
        const summary = getInlineSummary(inlineInfo, callExpression);
        if (summary.classification === "expression") {
          const visitedGuardExpression = guardExpression !== undefined
            ? cloneHostExpression(guardExpression)
            : undefined;
          const expandedCondition = expandInlineExpression(
            callExpression,
            inlineInfo,
            state,
            stack.slice(),
            parentExpansion?.ultimateUseSite ?? callExpression,
            parentExpansion,
            argumentPlans,
          );
          const finalCondition = visitedGuardExpression !== undefined
            ? factory.updateBinaryExpression(
              condition,
              visitedGuardExpression,
              condition.operatorToken,
              expandedCondition,
            )
            : negateResult
              ? factory.updatePrefixUnaryExpression(condition, expandedCondition)
              : expandedCondition;
          return factory.updateIfStatement(
            statement,
            finalCondition,
            transformBranch(statement.thenStatement),
            statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
          );
        }
      }
      const conditionName = state.nextFreshName("condition");
      const expanded = expandInlineStatement(
        callExpression,
        inlineInfo,
        state,
        stack.slice(),
        { kind: "assign", name: conditionName },
        parentExpansion,
      );
      const statements = [factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(factory.createIdentifier(conditionName), undefined, undefined, factory.createFalse()),
        ], ts.NodeFlags.Let),
      )];
      if (guardExpression === undefined) {
        statements.push(...expanded);
      } else {
        statements.push(factory.createIfStatement(
          cloneHostExpression(guardExpression),
          factory.createBlock(expanded, true),
        ));
      }
      const finalCondition = negateResult
        ? factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, factory.createIdentifier(conditionName))
        : factory.createIdentifier(conditionName);
      statements.push(factory.updateIfStatement(
        statement,
        finalCondition,
        transformBranch(statement.thenStatement),
        statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
      ));
      return factory.createBlock(statements, true);
    }

    function tryLowerStatementHostExpression(statement, state, stack) {
      if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
        if (!mayContainInlineCall(statement.expression)) {
          return undefined;
        }
        const lowered = lowerInlineExpressionForStatementHost(statement.expression, state, stack, undefined);
        return lowered.statements.length === 0
          ? undefined
          : [...lowered.statements, factory.updateReturnStatement(statement, lowered.expression)];
      }
      if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
        const declaration = statement.declarationList.declarations[0];
        if (declaration.initializer === undefined || !ts.isIdentifier(declaration.name)) {
          return undefined;
        }
        if (!mayContainInlineCall(declaration.initializer)) {
          return undefined;
        }
        const lowered = lowerInlineExpressionForStatementHost(declaration.initializer, state, stack, undefined);
        if (lowered.statements.length === 0) {
          return undefined;
        }
        const updatedDeclaration = factory.updateVariableDeclaration(
          declaration,
          declaration.name,
          declaration.exclamationToken,
          declaration.type,
          lowered.expression,
        );
        return [
          ...lowered.statements,
          factory.updateVariableStatement(
            statement,
            statement.modifiers,
            factory.updateVariableDeclarationList(statement.declarationList, [updatedDeclaration]),
          ),
        ];
      }
      if (ts.isExpressionStatement(statement)) {
        if (!mayContainInlineCall(statement.expression)) {
          return undefined;
        }
        const lowered = lowerInlineExpressionForStatementHost(statement.expression, state, stack, undefined);
        return lowered.statements.length === 0
          ? undefined
          : [...lowered.statements, factory.updateExpressionStatement(statement, lowered.expression)];
      }
      return undefined;
    }

    function validateInlineUsage(node) {
      if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
        return;
      }
      const inlineInfo = resolveInlineInfoFromReference(node);
      if (inlineInfo === undefined) {
        return;
      }
      if (!ts.isPropertyAccessExpression(node)) {
        throwInlineError(node, "@inline method can only be used as a direct property-access call.");
      }
      if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) {
        throwInlineError(node, "@inline method can only be used as a direct property-access call.");
      }
      resolveInlineCallInfo(node.parent);
    }

    function validateInlineTypeQueryUsage(node) {
      if (!ts.isTypeQueryNode(node)) {
        return;
      }
      const inlineInfo = resolveInlineInfoFromReference(node.exprName);
      if (inlineInfo !== undefined) {
        throwInlineError(node, "@inline method cannot be used in typeof type query.");
      }
    }

    function transformStatementList(statements, state, stack) {
      const out = [];
      for (const statement of statements) {
        const expanded = tryExpandStatementInline(statement, state, stack);
        if (expanded !== undefined) {
          out.push(...expanded);
          continue;
        }
        const lowered = tryLowerStatementHostExpression(statement, state, stack);
        if (lowered !== undefined) {
          out.push(...lowered);
          continue;
        }
        const visited = ts.visitNode(statement, visitNode);
        if (visited !== undefined) {
          out.push(visited);
        }
      }
      return out;
    }

    let currentState = undefined;

    function visitNode(node) {
      validateInlineUsage(node);
      validateInlineTypeQueryUsage(node);
      if (ts.isClassDeclaration(node)) {
        const hasInlineMember = node.members.some((member) => ts.isMethodDeclaration(member) && hasInlineDecorator(member));
        if (!hasInlineMember) {
          return ts.visitEachChild(node, visitNode, context);
        }
        const members = node.members.map((member) => {
          if (!ts.isMethodDeclaration(member) || !hasInlineDecorator(member)) {
            return ts.visitEachChild(member, visitNode, context);
          }
          return factory.updateMethodDeclaration(
            member,
            getModifiersWithoutInlineDecorator(member),
            member.asteriskToken,
            member.name,
            member.questionToken,
            member.typeParameters,
            member.parameters,
            member.type,
            member.body,
          );
        });
        return factory.updateClassDeclaration(
          node,
          getModifiersWithoutInlineDecorator(node),
          node.name,
          node.typeParameters,
          node.heritageClauses,
          members,
        );
      }
      if (ts.isSourceFile(node)) {
        const state = createTransformState(node);
        const previousState = currentState;
        currentState = state;
        const statements = transformStatementList(node.statements, state, []);
        const transformedStatements = pass?.finishSource?.(statements, state) ?? statements;
        currentState = previousState;
        if (!state.importManager.hasPendingImports()
          && state.ambientAliasStatements.length === 0
          && statementArraysEqual(node.statements, transformedStatements)) {
          return node;
        }
        const injectedStatements = state.importManager.inject(transformedStatements);
        if (state.ambientAliasStatements.length === 0) {
          return factory.updateSourceFile(node, injectedStatements);
        }
        let aliasInsertIndex = 0;
        while (aliasInsertIndex < injectedStatements.length && ts.isImportDeclaration(injectedStatements[aliasInsertIndex])) {
          aliasInsertIndex += 1;
        }
        return factory.updateSourceFile(node, [
          ...injectedStatements.slice(0, aliasInsertIndex),
          ...state.ambientAliasStatements,
          ...injectedStatements.slice(aliasInsertIndex),
        ]);
      }
      if (ts.isImportDeclaration(node)) {
        return removeCanonicalInlineImport(node, factory);
      }
      if (pass?.afterMethod && ts.isMethodDeclaration(node) && node.body !== undefined) {
        const method = ts.visitEachChild(node, visitNode, context);
        return pass.afterMethod(method);
      }
      if (ts.isBlock(node)) {
        const transformedStatements = transformStatementList(node.statements, currentState, []);
        if (statementArraysEqual(node.statements, transformedStatements)) {
          return node;
        }
        return factory.updateBlock(node, transformedStatements);
      }
      if (ts.isCaseClause(node)) {
        const transformedStatements = transformStatementList(node.statements, currentState, []);
        if (statementArraysEqual(node.statements, transformedStatements)) {
          return node;
        }
        return factory.updateCaseClause(node, node.expression, transformedStatements);
      }
      if (ts.isDefaultClause(node)) {
        const transformedStatements = transformStatementList(node.statements, currentState, []);
        if (statementArraysEqual(node.statements, transformedStatements)) {
          return node;
        }
        return factory.updateDefaultClause(node, transformedStatements);
      }
      if (ts.isIfStatement(node)) {
        const expanded = tryExpandIfConditionInline(node, currentState, []);
        if (expanded !== undefined) {
          return expanded;
        }
      }
      if (ts.isCallExpression(node)) {
        const inlineInfo = resolveInlineCallInfo(node);
        if (inlineInfo !== undefined) {
          const summary = getInlineSummary(inlineInfo, node);
          if (summary.classification !== "expression") {
            throwInlineError(node, "inline call requires a statement-level host context.");
          }
          return expandInlineExpression(node, inlineInfo, currentState, []);
        }
      }
      return ts.visitEachChild(node, visitNode, context);
    }

    return (sourceFile) => {
      if (sourceFile.isDeclarationFile) {
        return sourceFile;
      }
      return ts.visitNode(sourceFile, visitNode);
    };
  };
}

function tsJestFactory(compiler, opts) {
  const ts = compiler.configSet !== undefined ? compiler.configSet.compilerModule : undefined;
  return createInlineTransform(compiler.program, opts, { ts });
}

module.exports = createInlineTransform;
module.exports.createInlineTransform = createInlineTransform;
module.exports.factory = tsJestFactory;
module.exports.version = 1;
Object.defineProperty(module.exports, "name", {
  value: "ts-bloxweb-inline-transform",
});
