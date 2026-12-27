// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 分析环境绑定、写入与实参求值顺序，为直接替换和捕获提供依据。
 * @param {ReturnType<typeof import("./declarations.js")>} declarations
 */
function createBindings(declarations) {
  const {
    normalizePath, ts, checker, inlineParameterFactsByKey, throwInlineError, getAliasedSymbol,
  } = declarations;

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
  /** @type {Map<TS.Symbol, Types.AmbientGlobal | undefined>} */
  const ambientGlobalInfoBySymbol = new Map();
  const hygienicAmbientGlobalNames = new Set(["buffer"]);
  /** @type {Map<TS.Symbol, boolean>} */
  const bindingMayBeReassignedBySymbol = new Map();
  /** @type {WeakMap<TS.SourceFile, Set<TS.Symbol>>} */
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

  /**
   * @param {TS.Identifier} identifier
   * @returns {Types.AmbientGlobal | undefined}
   */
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

  /**
   * @param {Types.InlineInfo} info
   * @returns {Types.ParameterFacts[]}
   */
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
    /** @type {Map<TS.Symbol, number>} */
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

  return {
    hygienicAmbientGlobalNames, getIdentifierValueSymbol, getAmbientGlobalInfo, isUnsafeDynamicType,
    isAssignmentOperator, inlineCompoundBinaryOperatorByAssignmentOperator,
    isSupportedInlineAssignmentOperator, identifierBindingMayBeReassigned, classifyAmbientGlobalUse,
    tryClassifyAmbientGlobalCall, addAmbientGlobalDependency, isCaptureStableInlineArgument,
    getInlineConstantValue, getIdentifierReplacement, getEffectiveInlineArgument,
    canDirectlySubstituteEffectiveInlineArgument, canDirectlySubstituteInlineArgument,
    inlineParameterIsWritten,
  };
}

module.exports = createBindings;
